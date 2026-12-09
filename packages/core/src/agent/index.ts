import { Effect, Console } from "effect";
import chalk from "chalk";
import {
  type ToolSet,
  type ModelMessage,
} from "ai";
import type { ModelFactory } from "../llm/index.js";
import type { ToolContext } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import { LoopDetector, type LoopDetectorConfig } from "./loop-detector.js";
import { TokenBudgetDetector, type TokenBudgetConfig } from "./token-budget.js";
import { SessionStore, type SessionData } from "../session/index.js";
import { SkillManager } from "../skills/index.js";
import type { PluginManager } from "../plugins/index.js";
import { createSystemPromptBuilder } from "../prompt/index.js";
import { DEFAULT_KEEP_TOOL_RESULT_ROUNDS } from "../context/index.js";
import { createDefaultCommandDispatcher } from "../commands/index.js";
import { shouldRunMaintenance } from "../memory/maintenance.js";
import { createLogger } from "../utils/logger.js";
import type { ChannelGateway, InboundMessage } from "../channels/index.js";
import type { SecurityManager } from "../security/index.js";
import { createSecurityManager, SHELL_TOOL_NAME } from "../security/index.js";
import type { CronManager, CronTrigger } from "../cron/index.js";
import { createSubAgentRunner } from "../subagents/index.js";
import type { SubAgentLimits } from "../subagents/index.js";
import { createSubAgentTool } from "../tools/subagent.js";
import { createAgentInput } from "./input.js";
import { extractReply } from "./reply.js";
import { executeToolCall } from "./execute-tool.js";
import { runToolLoop, type ToolLoopDeps } from "./tool-loop.js";
import { ToolLanes } from "./lanes.js";
import { AgentError } from "./errors.js";
import { startTaskTrace, cleanupOldTraces, DEFAULT_RETENTION_DAYS } from "../trace/index.js";
import type { Tracer, TaskKind, TraceEventPayload } from "../trace/index.js";
import type { TraceSection } from "../config/index.js";

export interface AgentOptions {
  cwd: string;
  verbose: boolean;
  /** 初始模型 id（每轮经 modelFactory 解析；/model 命令可运行中切换） */
  model: string;
  /** 展示用供应商名（banner / /model 输出） */
  provider?: string;
  maxIterations?: number;
  loopDetector?: Partial<LoopDetectorConfig>;
  tokenBudget?: Partial<TokenBudgetConfig>;
  session?: SessionData;
  keepToolResultRounds?: number;
  /** Plugin 管理器（/plugin 命令依赖；由 CLI 层加载完成后再传入） */
  plugins?: PluginManager;
  /** Channel 网关（/channel 命令与渠道消息处理依赖；由 CLI 层创建后传入，退出时 finally stopAll） */
  channels?: ChannelGateway;
  /** 安全子系统（角色/风险/钩子防线 + /security 命令依赖；缺省时自建默认实例，绝不裸跑） */
  security?: SecurityManager;
  /** Cron 调度器（/cron 命令与定时触发依赖；由 CLI 层创建后传入，退出时 finally stop） */
  cron?: CronManager;
  /** 子 agent 可配限制（来源 .kda/config.json subagents 分节；缺省回退模块常量） */
  subagentLimits?: Partial<SubAgentLimits>;
  /** 任务 trace 开关与保留期（来源 .kda/config.json trace 分节；缺省 enabled=true / 7 天） */
  trace?: TraceSection;
}

export { AgentError } from "./errors.js";

export function runAgent(
  modelFactory: ModelFactory,
  registry: ToolRegistry,
  initialPrompt: string,
  options: AgentOptions,
): Effect.Effect<void, AgentError> {
  const toolCtx: ToolContext = { cwd: options.cwd };
  // 当前模型 id：轮次级解析（/model 切换后下一轮生效）
  let currentModel = options.model;

  // 安全子系统：缺省自建（绝不裸跑）；getModel 闭包捕获 currentModel，风险分类的 LLM 兜底跟随 /model 切换
  const security = options.security ?? createSecurityManager({
    cwd: options.cwd,
    getModel: () => modelFactory(currentModel),
  });

  // Restore discovered tools from session before building toolDefs
  if (options.session) {
    for (const name of options.session.discoveredTools) {
      registry.discover(name);
    }
  }

  const log = createLogger(options.cwd);
  const detector = new LoopDetector(options.loopDetector);
  const tokenBudget = new TokenBudgetDetector(options.tokenBudget);
  const maxIterations = options.maxIterations ?? 50;
  const keepToolResultRounds = options.keepToolResultRounds ?? DEFAULT_KEEP_TOOL_RESULT_ROUNDS;

  // Session context for prompt (set when session is restored)
  let sessionCtx: { summary: string; messageCount: number } | undefined;

  // Session store for persistence
  const sessionStore = new SessionStore(options.cwd);

  // 技能管理器：dispatcher（/skill 与 /<skill-name> 快捷执行）与 prompt 渲染共用同一实例
  //（sub-agent 的精简 prompt 也复用；须在 toolDefs 快照前创建）
  const skills = new SkillManager(options.cwd);
  if (options.session) {
    for (const slug of options.session.loadedSkills) {
      skills.load(slug); // skill 目录已删则 resolve 失败，静默跳过
    }
  }

  // 记忆维护触发判定：整个 runAgent 只算一次（SessionStore.list() 全量读盘，绝不进每轮 prompt 渲染）
  const memoryMaintenanceDue = shouldRunMaintenance(options.cwd, sessionStore.list());

  // 全局工具读写道：主 agent 与所有子 agent 共享同一实例 ——
  // 同轮内与跨 agent 的 read×write / write×write 互斥（见 lanes.ts）
  const lanes = new ToolLanes();

  // 任务 trace：一次顶层任务（turn / cron run / 渠道消息）= 一个 trace id + 一个 JSONL 文件。
  // currentTrace 由主循环按任务赋值，子 agent 经 getTrace 取父 tracer 派生 child（见 trace/）
  let currentTrace: Tracer | undefined;
  const traceEnabled = options.trace?.enabled !== false;
  const traceRetentionMs =
    (options.trace?.retentionDays ?? DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000;

  // 子 agent 运行器：getModel 闭包跟随 currentModel（/model 切换后新 spawn 的子 agent 生效）。
  // 共享 registry / security / lanes：子 agent 工具走同一条安全管线与读写道
  const subAgents = createSubAgentRunner({
    cwd: options.cwd,
    getModel: () => modelFactory(currentModel),
    registry,
    security,
    lanes,
    log,
    skills,
    verbose: options.verbose,
    limits: options.subagentLimits,
    getTrace: () => currentTrace,
  });
  // spawn 工具必须在 toolDefs 快照前注册（快照后注册对 LLM 不可见）
  registry.register(createSubAgentTool(subAgents));

  const toolDefs: ToolSet = registry.toAiSdkDefinitions();

  // 主循环 deps：runToolLoop 已提取至 tool-loop.ts（先例：execute-tool.ts）。
  // 主循环不传 forcedSummaryPrompt / llmTimeoutMs / writer —— 行为与提取前一致
  const loopDeps: ToolLoopDeps = {
    getModel: () => modelFactory(currentModel),
    registry,
    security,
    toolCtx,
    log,
    toolDefs,
    buildSystemPrompt: () => {
      const builder = createSystemPromptBuilder({
        cwd: options.cwd,
        registry,
        skills,
        session: sessionCtx,
        memoryMaintenanceDue,
      });
      return { prompt: builder.build(), debug: builder.debug() };
    },
    maxIterations,
    verbose: options.verbose,
    keepToolResultRounds,
    detector,
    tokenBudget,
    lanes,
  };

  // Slash command dispatcher ("/" 前缀输入在此拦截，不进 LLM；/<skill-name> 快捷执行返回转发文本)
  // /model 命令经 switcher 读写当前模型 id
  const modelSwitcher = {
    provider: options.provider ?? "unknown",
    get: () => currentModel,
    set: (id: string) => {
      currentModel = id;
    },
  };
  const dispatcher = createDefaultCommandDispatcher({
    cwd: options.cwd,
    skills,
    plugins: options.plugins,
    channels: options.channels,
    model: modelSwitcher,
    security,
    cron: options.cron,
    agents: subAgents,
  });

  // Main conversation loop: tool loop → read input → repeat
  return Effect.gen(function* () {
    log.clear();
    // 超龄 trace 清理（启动时一次；trace 关闭也执行 —— 存量文件照常过期）
    cleanupOldTraces(options.cwd, { maxAgeMs: traceRetentionMs });
    // 统一输入源：终端行与渠道消息进同一 FIFO，单消费者串行处理（见 input.ts）
    const input = createAgentInput(options.channels, options.cron);

    // Initialize session state
    let sessionId: string;
    let sessionCreatedAt: string;
    let sessionSummary: string;
    let history: ModelMessage[];

    if (options.session) {
      sessionId = options.session.id;
      sessionCreatedAt = options.session.createdAt;
      sessionSummary = options.session.summary;
      history = options.session.messages;
      sessionCtx = { summary: sessionSummary, messageCount: history.length };
      log.log(`[session] resumed id=${sessionId}, messages=${history.length}, discovered=${options.session.discoveredTools.length}`);
      // Visible feedback: show what was restored
      if (history.length > 0) {
        process.stderr.write(chalk.gray(`  ↳ Restored ${history.length} messages from session ${sessionId}\n`));
        process.stderr.write(chalk.gray(`  ↳ Topic: ${sessionSummary}\n`));
        // Print a compact preview of the conversation
        for (const msg of history) {
          if (msg.role === "user" && typeof msg.content === "string") {
            process.stderr.write(chalk.gray(`    [user] ${msg.content.slice(0, 100)}\n`));
          }
        }
      }
    } else {
      const newSession = sessionStore.create(initialPrompt);
      sessionId = newSession.id;
      sessionCreatedAt = newSession.createdAt;
      sessionSummary = newSession.summary;
      history = [];
      log.log(`[session] new id=${sessionId}`);
    }

    const saveSession = () => {
      sessionStore.save({
        id: sessionId,
        createdAt: sessionCreatedAt,
        updatedAt: new Date().toISOString(),
        summary: sessionSummary,
        messages: history,
        discoveredTools: registry.getDiscoveredTools(),
        loadedSkills: skills.getLoadedSkills(),
      });
    };

    /**
     * 开一个顶层任务 trace 并挂到循环 deps（loopDeps.trace 为可变字段：单消费者 FIFO
     * 串行化 turn，与 currentModel 闭包同一时序假设 —— 若将来并发化输入源需重审此处）。
     * enabled=false 时 Tracer 全 no-op，埋点处无需分支。
     */
    const newTaskTrace = (kind: TaskKind, start: Omit<TraceEventPayload["task_start"], "kind">) => {
      const actor = security.currentActor;
      const tracer = startTaskTrace(
        { cwd: options.cwd, kind, sessionId, enabled: traceEnabled },
        { ...start, kind, actor: { role: actor.role, source: actor.source } },
      );
      loopDeps.trace = tracer;
      currentTrace = tracer;
      return tracer;
    };

    // First message from initial prompt (skip if empty → go straight to interactive)
    if (initialPrompt.trim()) {
      log.log(`[conv] first prompt:`, initialPrompt);
      const tracer = newTaskTrace("terminal", { input: initialPrompt });
      const tokensBefore = tokenBudget.getAccumulated();
      const first = yield* runToolLoop([
        ...history,
        { role: "user" as const, content: initialPrompt },
      ], loopDeps);
      history = first.messages;
      tracer.endTask({
        reason: first.reason, rounds: first.rounds,
        totalTokens: tokenBudget.getAccumulated() - tokensBefore,
      });
      log.log(`[conv] first turn done, history=${history.length} messages`);
      saveSession();
    } else {
      log.log(`[conv] no initial prompt, entering interactive mode`);
    }

    // 渠道回复：唯一出站路径经 gateway.reply → channel.send；gateway 隔离错误，永不 reject。
    // tracer 可选参数：回信前记 channel_reply 事件（渠道任务的出站侧观测）
    const gateway = options.channels;
    const sendToChannel = (text: string, msg: InboundMessage, tracer?: Tracer) =>
      Effect.promise(() => {
        tracer?.emit("channel_reply", { channel: msg.channel, replyToId: msg.id, text });
        return gateway!.reply(text, msg);
      });

    // Continuous conversation: terminal lines and channel messages share one FIFO
    while (true) {
      console.log(""); // blank line
      input.prompt();
      const event = yield* Effect.tryPromise({
        try: () => input.next(),
        catch: (e) => new AgentError("Failed to read input", e),
      });

      let llmInput: string;
      // 本轮的"待回信"：终端轮次为 undefined（回复已流式进终端）；渠道轮次 = 触发本轮的入站消息对象，
      // LLM 期间攥着它，轮次结束时照它回信（channel 名路由回去、id 供页面对应气泡）
      let replyTo: InboundMessage | undefined;

      if (event.type === "terminal") {
        // actor 先行：本轮所有工具执行与命令分发都以 terminal owner 身份进行；
        // 同时清空意图记忆——用户再次输入 = 对此前被拒 dangerous 操作的重新授权
        security.roles.setTerminalActor();
        security.resetDeniedIntents();
        const trimmed = event.line.trim();

        if (!trimmed) {
          yield* Console.log(chalk.gray("Bye!"));
          input.close();
          return;
        }

        const tracer = newTaskTrace("terminal", { input: trimmed });

        // 斜杠命令：handled = 已处理跳过本轮；forward = 命令产生的 LLM 转发输入（/<skill-name> 快捷执行）
        const loadedSnapshot = skills.getLoadedSkills().join("\n");
        const result = dispatcher.dispatch(trimmed);
        tracer.emit("dispatch", {
          outcome: result.kind === "not-command" ? "llm" : result.kind,
          input: trimmed,
          ...(trimmed.startsWith("/") ? { command: trimmed.split(/\s+/)[0] } : {}),
        });
        if (result.kind === "handled") {
          if (result.output) console.log(result.output);
          // /skill load|unload 改变了激活集 → 立即持久化（命令本身不触发 saveSession）
          if (skills.getLoadedSkills().join("\n") !== loadedSnapshot) saveSession();
          tracer.endTask({ reason: "handled" });
          continue;
        }
        llmInput = result.kind === "forward" ? result.text : trimmed;
      } else if (event.type === "cron") {
        // cron 轮次：受限 actor（默认 collaborator，仅 safe shell）+ 清空意图记忆。
        // 不进交互 session 历史、不 saveSession；输出落 run 记录（/cron runs 可查）
        const t = event.trigger;
        const cron = options.cron;
        security.roles.setCronActor(t.taskId);
        security.resetDeniedIntents();
        process.stderr.write(
          chalk.blue(`[cron:${t.name ?? t.taskId}] firing (${t.kind}): ${t.payload.split("\n")[0].slice(0, 80)}\n`),
        );
        const tracer = newTaskTrace("cron", { input: t.payload, label: t.name ?? t.taskId });
        tracer.emit("cron_fire", {
          runId: t.runId, taskId: t.taskId, name: t.name, kind: t.kind, payload: t.payload,
        });
        if (t.kind === "prompt") {
          // 隔离轮次（独立历史）；AgentError 记 failed，不让定时任务崩掉交互进程
          const tokensBefore = tokenBudget.getAccumulated();
          const outcome = yield* runToolLoop([
            { role: "user" as const, content: t.payload },
          ], loopDeps).pipe(
            Effect.map((o) => ({
              ok: true as const, output: extractReply(0, o.messages),
              reason: o.reason, rounds: o.rounds,
            })),
            Effect.catchTag("AgentError", (e) =>
              Effect.succeed({ ok: false as const, error: e.message, reason: "error", rounds: 0 }),
            ),
          );
          cron?.completeRun(t.runId, outcome);
          tracer.emit("cron_complete", {
            runId: t.runId, ok: outcome.ok,
            ...(outcome.ok ? { output: outcome.output } : { error: outcome.error }),
          });
          tracer.endTask({
            reason: outcome.reason, rounds: outcome.rounds,
            totalTokens: tokenBudget.getAccumulated() - tokensBefore,
          });
        } else {
          // bash 任务：复用主循环同一条安全管线（角色×风险 → hooks → 执行 → hooks）；
          // 也走 lanes —— cron 轮次与子 agent 不会同时运行（单消费者 FIFO），但排道零成本且防将来并发化
          const res = yield* executeToolCall(
            {
              type: "tool-call",
              toolCallId: `cron_${t.runId}`,
              toolName: SHELL_TOOL_NAME,
              input: { command: t.payload },
            },
            { registry, security, toolCtx, log, lanes, trace: tracer },
          );
          // run_command 非零退出不抛错而是返回 "Exit code: non-zero" 开头的文本 → 同样判失败
          const failed = res.isError || res.output.startsWith("Exit code: non-zero");
          cron?.completeRun(
            t.runId,
            failed
              ? { ok: false, output: res.output, error: res.output.split("\n")[0] }
              : { ok: true, output: res.output },
          );
          tracer.emit("cron_complete", {
            runId: t.runId, ok: !failed, ...(failed ? { error: res.output.split("\n")[0] } : { output: res.output }),
          });
          tracer.endTask({ reason: failed ? "error" : "done" });
        }
        continue;
      } else {
        // 渠道轮次：与终端同一套分发语义（对称）；命令输出回发渠道
        // actor 先行（按渠道名解析角色，须在 dispatch 之前——/security set 需要 owner 门禁）；
        // 同 terminal：新用户输入清空意图记忆
        security.roles.setChannelActor(event.message);
        security.resetDeniedIntents();
        replyTo = event.message;
        process.stderr.write(chalk.magenta(`[channel:${replyTo.channel}] ${chalk.bold(replyTo.sender)}: ${replyTo.text}\n`));
        const tracer = newTaskTrace("channel", { input: replyTo.text });
        tracer.emit("channel_inbound", {
          id: replyTo.id, channel: replyTo.channel, sender: replyTo.sender, text: replyTo.text,
        });
        const result = dispatcher.dispatch(replyTo.text);
        tracer.emit("dispatch", {
          outcome: result.kind === "not-command" ? "llm" : result.kind,
          input: replyTo.text,
          ...(replyTo.text.startsWith("/") ? { command: replyTo.text.split(/\s+/)[0] } : {}),
        });
        if (result.kind === "handled") {
          // 命令输出即最终回信，当场结清：continue 跳过 LLM 轮与末尾的统一回信
          if (result.output) {
            console.log(chalk.gray(result.output));
            yield* sendToChannel(result.output, replyTo, tracer);
          }
          tracer.endTask({ reason: "handled" });
          continue; // "" = 静默成功，不回发
        }
        // forward 当场只发回执（"Skill activated."）；skill 执行结果由本轮 LLM 产出，末尾统一回信
        if (result.kind === "forward") yield* sendToChannel(result.notice, replyTo, tracer);
        llmInput = result.kind === "forward" ? result.text : replyTo.text;
      }

      const prevLen = history.length;
      log.log(`[conv] ${replyTo ? `channel:${replyTo.channel} input` : "user input"}:`, llmInput);
      log.log(`[conv] passing history=${history.length} messages`);
      const tokensBefore = tokenBudget.getAccumulated();
      const turn = yield* runToolLoop([
        ...history,
        { role: "user", content: llmInput },
      ], loopDeps);
      history = turn.messages;
      currentTrace?.endTask({
        reason: turn.reason, rounds: turn.rounds,
        totalTokens: tokenBudget.getAccumulated() - tokensBefore,
      });
      log.log(`[conv] turn done, history=${history.length} messages`);
      saveSession();

      // 统一回信：凡进了 LLM 的渠道轮次（not-command / forward），最终回复都在此发出。
      // extractReply 以 prevLen 为下界只取本轮新增的 assistant 文本——早停轮次（预算耗尽/循环检测）
      // 本轮无产出时不越过下界捞旧轮回复重发
      if (replyTo) {
        yield* sendToChannel(extractReply(prevLen, history), replyTo, currentTrace);
      }
    }
  });
}
