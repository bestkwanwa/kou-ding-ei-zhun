import { Effect } from "effect";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ToolRegistry } from "../tools/registry.js";
import type { SecurityManager } from "../security/index.js";
import type { SkillManager } from "../skills/index.js";
import type { Logger } from "../utils/logger.js";
import { DEFAULT_KEEP_TOOL_RESULT_ROUNDS } from "../context/index.js";
import { createSystemPromptBuilder } from "../prompt/index.js";
import { runToolLoop, type ToolLoopDeps } from "../agent/tool-loop.js";
import { LoopDetector } from "../agent/loop-detector.js";
import { TokenBudgetDetector } from "../agent/token-budget.js";
import { extractReply } from "../agent/reply.js";
import type { ToolLanes } from "../agent/lanes.js";
import type { Tracer } from "../trace/index.js";
import { SubAgentRegistry } from "./registry.js";
import { createPrefixWriter } from "./render.js";
import {
  SUBAGENT_TOOL_NAME,
  forcedSummaryPrompt,
  type SubAgentLimits,
  type SubAgentRecord,
  type SubAgentStatus,
} from "./types.js";

const SUBAGENT_PREAMBLE = `You are a focused sub-agent executing one self-contained task for the caller.
You start with NO conversation history — rely only on the task description and what you discover with tools.
When done, write a complete, self-contained final report: the caller cannot see your tool calls,
only your final message. You cannot spawn further sub-agents.`;

export interface SubAgentRunnerDeps {
  cwd: string;
  /** 跟随父 currentModel 的闭包（/model 切换对 spawn 之后的新子 agent 生效） */
  getModel(): LanguageModelV3;
  /** 共享工具注册表（子 toolDefs 快照后移除 spawn 工具） */
  registry: ToolRegistry;
  /**
   * 共享安全子系统：子 agent 的工具执行继承父 actor —— 主循环单消费者 FIFO 保证
   * spawn 运行期间无人改写 currentActor（这是时序保证而非类型保证，见 execute-tool.ts）。
   */
  security: SecurityManager;
  /** 共享全局读写道 —— 跨 agent 读写互斥的关键 */
  lanes: ToolLanes;
  log: Logger;
  /** 复用父技能管理器（prompt 索引段只读） */
  skills?: SkillManager;
  verbose: boolean;
  /** 可配限制（来源 .kda/config.json subagents 分节；缺省回退 types.ts 常量） */
  limits?: Partial<SubAgentLimits>;
  /** 取当前顶层任务的 tracer（spawn 时派生 child，独立 trace 文件回链 parentTraceId） */
  getTrace?: () => Tracer | undefined;
}

export interface SubAgentOutcome {
  ok: boolean;
  status: SubAgentStatus;
  result: string;
  rounds: number;
  tokens: number;
  elapsedMs: number;
}

export interface SubAgentRunner {
  /**
   * 同步 spawn：admit → 跑完整个子 agent 循环 → 终态落账，返回结果给 spawn 工具。
   * 准入被拒（并发满/深度超限）返回 error 字符串（"Error:" 开头）。
   */
  spawn(spec: {
    label?: string;
    task: string;
    /** 父循环里 spawn 工具调用的 toolCallId（trace 回链用） */
    parentToolCallId?: string;
  }): Promise<
    ({ ok: true; id: string; label: string } & SubAgentOutcome) | { ok: false; error: string }
  >;
  /** /agents 命令用 */
  list(): SubAgentRecord[];
  /** 生效限制（spawn 工具描述/超时消息插值用） */
  readonly limits: SubAgentLimits;
}

/**
 * 子 agent 运行器（普通 TS，符合"Effect 只用于主循环编排"的约定：
 * Effect 边界在 runToolLoop，本函数用 Effect.runPromise 桥接回 Promise 工具契约）。
 */
export function createSubAgentRunner(deps: SubAgentRunnerDeps): SubAgentRunner {
  const saRegistry = new SubAgentRegistry(deps.limits);

  return {
    list: () => saRegistry.list(),
    limits: saRegistry.limits,

    async spawn(spec) {
      const task = spec.task.trim();
      const label = (spec.label ?? "").trim() || task.split("\n")[0]!.slice(0, 30) || "sub-agent";
      const admitted = saRegistry.admit({ label, task, depth: 0 });
      if (typeof admitted === "string") return { ok: false, error: admitted };
      const rec = admitted;
      const startedMs = Date.now();

      // 子 trace：独立文件 + parentTraceId 回链（父任务关 trace 时 child 全 no-op）。
      // 父侧记 subagent_spawn、子侧 task_start 之后就进入自己的 runToolLoop 埋点
      const parentTrace = deps.getTrace?.();
      const childTrace = parentTrace?.child(
        { input: task, label },
        spec.parentToolCallId ? { toolCallId: spec.parentToolCallId } : undefined,
      );
      parentTrace?.emit("subagent_spawn", {
        subagentId: rec.id, label, task,
        ...(childTrace ? { childTraceId: childTrace.traceId } : {}),
        ...(spec.parentToolCallId ? { parentToolCallId: spec.parentToolCallId } : {}),
      });

      // 子 toolDefs：全量快照后移除 spawn 工具 —— 结构性防嵌套（A→B→C 断链）。
      // 深度上限另有 registry.admit 兜底（子 agent 循环内没有再调 spawn 的入口）
      const toolDefs = deps.registry.toAiSdkDefinitions();
      delete toolDefs[SUBAGENT_TOOL_NAME];

      const writer = createPrefixWriter(rec.colorIndex, label);
      const detector = new LoopDetector();
      const tokenBudget = new TokenBudgetDetector();
      let lastRounds = 0;

      const childDeps: ToolLoopDeps = {
        getModel: deps.getModel,
        registry: deps.registry,
        security: deps.security,
        toolCtx: { cwd: deps.cwd },
        log: deps.log,
        toolDefs,
        buildSystemPrompt: () => {
          const builder = createSystemPromptBuilder({
            cwd: deps.cwd,
            registry: deps.registry,
            skills: deps.skills,
            session: undefined,
            memoryMaintenanceDue: false,
          });
          return {
            prompt: `${SUBAGENT_PREAMBLE}\n\n${builder.build()}`,
            debug: builder.debug(),
          };
        },
        maxIterations: saRegistry.limits.maxRounds,
        verbose: deps.verbose,
        keepToolResultRounds: DEFAULT_KEEP_TOOL_RESULT_ROUNDS,
        detector,
        tokenBudget,
        lanes: deps.lanes,
        trace: childTrace,
        llmTimeoutMs: saRegistry.limits.llmTimeoutMs,
        forcedSummaryPrompt: forcedSummaryPrompt(saRegistry.limits.maxRounds),
        writer,
        onRoundEnd: (rounds) => {
          lastRounds = rounds;
          saRegistry.updateProgress(rec.id, rounds);
        },
      };

      try {
        // 隔离轮次（独立历史，不 saveSession —— 与 cron prompt 分支同策略）
        const outcome = await Effect.runPromise(
          runToolLoop([{ role: "user", content: task }], childDeps),
        );
        const reply = extractReply(0, outcome.messages);
        // 早停（循环检测/预算）仍算完成，但标注停因；超时是独立终态
        const status: SubAgentStatus = outcome.reason === "timeout" ? "timed_out" : "completed";
        const result =
          outcome.reason === "loop-detected" || outcome.reason === "token-budget"
            ? `(stopped early: ${outcome.reason}) ${reply}`
            : reply;
        const tokens = tokenBudget.getAccumulated();
        const elapsedMs = Date.now() - startedMs;
        saRegistry.finish(rec.id, { status, result, rounds: outcome.rounds, tokens });
        deps.log.log(`[subagent] ${rec.id} (${label}) ${status}: rounds=${outcome.rounds} tokens=${tokens} reason=${outcome.reason}`);
        childTrace?.endTask({ reason: outcome.reason, rounds: outcome.rounds, totalTokens: tokens, durationMs: elapsedMs });
        parentTrace?.emit("subagent_end", {
          subagentId: rec.id, status, rounds: outcome.rounds, tokens, elapsedMs,
          ...(childTrace ? { childTraceId: childTrace.traceId } : {}),
        });
        return { ok: true, id: rec.id, label, status, result, rounds: outcome.rounds, tokens, elapsedMs };
      } catch (e) {
        // AgentError → failed：子 agent 失败不传染父循环，错误作为 spawn 工具结果回传。
        // Effect.runPromise 的拒绝可能带 FiberFailure 包装，逐层挖到根因消息
        const message = rootErrorMessage(e);
        const tokens = tokenBudget.getAccumulated();
        const elapsedMs = Date.now() - startedMs;
        saRegistry.finish(rec.id, { status: "failed", result: message, rounds: lastRounds, tokens });
        deps.log.log(`[subagent] ${rec.id} (${label}) failed: ${message}`);
        childTrace?.endTask({ reason: "failed", rounds: lastRounds, totalTokens: tokens, durationMs: elapsedMs, error: message });
        parentTrace?.emit("subagent_end", {
          subagentId: rec.id, status: "failed", rounds: lastRounds, tokens, elapsedMs,
          ...(childTrace ? { childTraceId: childTrace.traceId } : {}),
        });
        return {
          ok: true, id: rec.id, label,
          status: "failed",
          result: `Error: sub-agent failed: ${message}`,
          rounds: lastRounds, tokens, elapsedMs,
        };
      }
    },
  };
}

/** 沿 cause 链挖根因消息。Effect 纤维边界会剥掉 Error 原型（失败值可能变成裸对象，
 *  FiberFailure 的 message 是失败值的 JSON dump），因此按"有 message 的对象"逐层下挖 */
function rootErrorMessage(e: unknown): string {
  let cur: unknown = e;
  let fallback: string | undefined;
  for (let depth = 0; depth < 4 && cur != null && typeof cur === "object"; depth++) {
    const c = cur as { message?: unknown; cause?: unknown };
    if (typeof c.message === "string" && c.message.trim().length > 0) {
      if (!c.message.startsWith("{")) return c.message; // 正常 Error message
      fallback ??= extractJsonMessage(c.message); // FiberFailure 的 JSON dump
    }
    cur = c.cause;
  }
  return fallback ?? String(e);
}

function extractJsonMessage(s: string): string | undefined {
  try {
    const parsed = JSON.parse(s) as { message?: unknown };
    return typeof parsed.message === "string" ? parsed.message : undefined;
  } catch {
    return undefined;
  }
}
