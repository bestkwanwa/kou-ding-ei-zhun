import { Effect } from "effect";
import chalk from "chalk";
import {
  streamText,
  type ToolSet,
  type ModelMessage,
  type ToolCallPart,
  type ToolResultPart,
} from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ToolContext } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { SecurityManager } from "../security/index.js";
import type { Logger } from "../utils/logger.js";
import type { Tracer } from "../trace/index.js";
import { withRetry } from "../llm/retry.js";
import { LoopDetector } from "./loop-detector.js";
import { TokenBudgetDetector } from "./token-budget.js";
import { cleanupToolResults, compressMessages } from "../context/index.js";
import { executeToolCall } from "./execute-tool.js";
import { AgentError } from "./errors.js";
import type { ToolLanes } from "./lanes.js";

// ---------------------------------------------------------------------------
// 输出抽象：主循环 = 现状直写；子 agent = 行缓冲 + 色板前缀（subagents/render.ts）
// ---------------------------------------------------------------------------

export interface LoopWriter {
  /** 正文流式片段（text-delta） */
  write(text: string): void;
  /** 状态/诊断行（token 用量、工具结果行、警告） */
  status(line: string): void;
  /** 轮次/agent 结束时冲刷行缓冲 */
  flush(): void;
}

/** 现状等价的默认 writer：正文 → stdout，状态 → stderr */
export function createDefaultWriter(): LoopWriter {
  return {
    write: (text) => process.stdout.write(text),
    status: (line) => process.stderr.write(line),
    flush: () => {},
  };
}

// ---------------------------------------------------------------------------
// 循环依赖与结果
// ---------------------------------------------------------------------------

export interface ToolLoopDeps {
  /** 每次 runToolLoop 调用时解析一次（主循环经 modelSwitcher 跟随 /model；子 agent 固定） */
  getModel(): LanguageModelV3;
  registry: ToolRegistry;
  security: SecurityManager;
  toolCtx: ToolContext;
  log: Logger;
  /** 当前任务的 trace 写入器（主循环按任务赋值；子 agent 用自己的 child tracer） */
  trace?: Tracer;
  /** 可变快照：lazy 工具经 syncDiscovered 原地同步（子 agent 用排除 spawn 后的自己的快照） */
  toolDefs: ToolSet;
  /** 每轮循环体内调用（保持"prompt 每轮重建"的现行为）；主循环含 session/skills，子 agent 为精简版 */
  buildSystemPrompt(): { prompt: string; debug: string };
  maxIterations: number;
  verbose: boolean;
  keepToolResultRounds: number;
  /** 每次调用各自持有独立实例（主循环跨轮累计，子 agent 会话内累计） */
  detector: LoopDetector;
  tokenBudget: TokenBudgetDetector;
  /** 全局工具读写道（父与子 agent 共享同一实例） */
  lanes: ToolLanes;
  /** >0 时每次 LLM 调用挂 AbortController：超时 → abort → salvage 已流出文本，绝不重试 */
  llmTimeoutMs?: number;
  /** 非空时，到达 maxIterations 后注入该消息 + toolChoice:"none" 做一次总结调用（子 agent 专用） */
  forcedSummaryPrompt?: string;
  /** 缺省 = createDefaultWriter()（现状直写） */
  writer?: LoopWriter;
  /** 每轮工具执行完毕后回调（子 agent 向 registry 汇报进度） */
  onRoundEnd?(rounds: number): void;
}

export type LoopEndReason =
  | "done" // 模型不再调工具
  | "max-iterations" // 到顶静默停（主循环现状）
  | "forced-summary" // 到顶注入总结（子 agent）
  | "loop-detected"
  | "token-budget"
  | "timeout"; // LLM 超时 salvage（子 agent）

export interface LoopOutcome {
  messages: ModelMessage[];
  /** 已完成的工具轮数（总结调用不计入） */
  rounds: number;
  reason: LoopEndReason;
  /** reason === "timeout" 时的 salvage 文本（已作为最后一条 assistant 消息入历史） */
  timedOutText?: string;
}

interface LoopState {
  messages: ModelMessage[];
  iteration: number;
  done: boolean;
  reason?: LoopEndReason;
  timedOutText?: string;
}

// ---------------------------------------------------------------------------
// LLM 调用（含超时 salvage）
// ---------------------------------------------------------------------------

interface LlmCallResult {
  text: string;
  toolCalls: ToolCallPart[];
  timedOut: boolean;
}

/**
 * 单次 streamText 调用：流消费 + token 记账 + 输出路由。
 * 超时机制：自管 AbortController（不用 Effect.race —— sleep 赢了取消不了底层 fetch；
 * 也不用 SDK 原生 timeout —— 它走异常路径会丢弃已流出的部分文本）。
 * 超时引发的失败就地返回 salvage 文本、不抛 → withRetry 看不到失败 → 绝不重试。
 */
async function callLlm(args: {
  model: LanguageModelV3;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  log: Logger;
  verbose: boolean;
  writer: LoopWriter;
  tokenBudget: TokenBudgetDetector;
  timeoutMs?: number;
  toolChoiceNone?: boolean;
  /** trace 上报：轮次号与本次尝试序号（withRetry 重试时 attempt 递增，每次尝试各得一行） */
  trace?: Tracer;
  round?: number;
  attempt?: number;
}): Promise<LlmCallResult> {
  const controller = args.timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller!.abort(), args.timeoutMs!) : null;
  const startedMs = Date.now();

  let collectedText = "";
  const collectedToolCalls: ToolCallPart[] = [];
  let lastUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
  let lastFinishReason: string | undefined;

  args.trace?.emit("llm_request", {
    round: args.round ?? 0,
    attempt: args.attempt ?? 1,
    model: args.model.modelId,
    provider: args.model.provider,
    messageCount: args.messages.length,
    systemPromptChars: args.system.length,
    toolNames: Object.keys(args.tools),
  });

  try {
    const result = streamText({
      model: args.model,
      system: args.system,
      messages: args.messages,
      tools: args.tools,
      maxRetries: 0, // retry 完全由 Effect 管理，不让 AI SDK 自行重试
      ...(controller ? { abortSignal: controller.signal } : {}),
      ...(args.toolChoiceNone ? { toolChoice: "none" as const } : {}),
    });

    for await (const event of result.fullStream) {
      switch (event.type) {
        // --- Text ---
        case "text-delta":
          args.writer.write(event.text);
          collectedText += event.text;
          break;
        case "text-start":
        case "text-end":
          break;

        // --- Reasoning ---
        case "reasoning-delta":
          if (args.verbose) args.writer.status(event.text);
          break;
        case "reasoning-start":
        case "reasoning-end":
          break;

        // --- Tool input streaming ---
        case "tool-input-start":
          if (args.verbose) args.writer.status(chalk.blue(`\n[tool-input-start] ${event.toolName}\n`));
          break;
        case "tool-input-delta":
          break;
        case "tool-input-end":
          break;

        // --- Tool call ---
        case "tool-call":
          collectedToolCalls.push({
            type: "tool-call",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
          });
          break;

        // --- Tool result/error (only when execute is defined) ---
        case "tool-result":
        case "tool-error":
        case "tool-output-denied":
          break;

        // --- Sources & Files ---
        case "source":
        case "file":
          break;

        // --- Step lifecycle ---
        case "start":
        case "start-step":
          break;
        case "finish-step":
          args.tokenBudget.recordUsage(event.usage);
          lastUsage = {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            totalTokens: event.usage.totalTokens,
          };
          lastFinishReason = event.finishReason;
          {
            const u = args.tokenBudget.getAccumulated();
            const step = event.usage;
            const inTok = step.inputTokens ?? 0;
            const outTok = step.outputTokens ?? 0;
            const budget = args.tokenBudget.check().budget;
            args.writer.status(chalk.gray(`\n[Tokens: ${u}/${budget} (+${inTok}↑ ${outTok}↓)]\n`));
            args.log.log(`[token-usage] accumulated=${u} budget=${budget} input=${inTok} output=${outTok}`);
          }
          if (args.verbose) {
            args.writer.status(chalk.gray(`[finish-step] reason=${event.finishReason}\n`));
          }
          break;
        case "finish":
          break;
        case "abort":
          args.log.log(`[abort]`, event.reason);
          break;

        // --- Error ---
        case "error":
          args.log.log(`[stream-error]`, event.error);
          break;

        default:
          args.log.log(`[stream-unknown]`, event);
          break;
      }
    }
  } catch (e) {
    // 非超时错误照常抛给 withRetry；超时（abort 触发的异常）落到下方 salvage 返回
    if (!controller?.signal.aborted) {
      args.trace?.emit("llm_error", {
        round: args.round ?? 0,
        attempt: args.attempt ?? 1,
        latencyMs: Date.now() - startedMs,
        message: (e as Error).message,
        ...(typeof (e as { statusCode?: number }).statusCode === "number"
          ? { statusCode: (e as { statusCode: number }).statusCode }
          : {}),
      });
      throw e;
    }
    args.log.log(`[llm-timeout] aborted after ${args.timeoutMs}ms, salvaging ${collectedText.length}c of text`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  // 两条返回路径（含超时 salvage）都发 llm_response
  args.trace?.emit("llm_response", {
    round: args.round ?? 0,
    attempt: args.attempt ?? 1,
    latencyMs: Date.now() - startedMs,
    ...(lastUsage ? { usage: lastUsage } : {}),
    ...(lastFinishReason !== undefined ? { finishReason: lastFinishReason } : {}),
    text: collectedText,
    toolCalls: collectedToolCalls.map((tc) => ({
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      input: tc.input,
    })),
    timedOut: controller?.signal.aborted === true,
  });

  if (controller?.signal.aborted) {
    // 被截断的 toolCalls 不完整不可信，一律丢弃；salvage 已收到的文本
    return { text: collectedText, toolCalls: [], timedOut: true };
  }
  return { text: collectedText, toolCalls: collectedToolCalls, timedOut: false };
}

// ---------------------------------------------------------------------------
// 工具循环
// ---------------------------------------------------------------------------

/**
 * 单轮次工具循环（LLM → 工具 → 回填 → 迭代），从 runAgent 提取为模块级函数
 * （先例：execute-tool.ts）。主循环与子 agent 共用：主循环不传 forcedSummary /
 * llmTimeoutMs，行为与提取前完全一致。
 */
export function runToolLoop(
  messages: ModelMessage[],
  deps: ToolLoopDeps,
): Effect.Effect<LoopOutcome, AgentError> {
  const writer = deps.writer ?? createDefaultWriter();
  // 轮次级解析模型：compressMessages 与 streamText 共用；/model 切换从下一轮生效
  const model = deps.getModel();
  let compressed = false;
  let compressAttempts = 0;
  const MAX_COMPRESS_ATTEMPTS = 3;

  // 消息增量记录：一次 runToolLoop == 一个 trace 文件，计数器生命周期与文件一致。
  // 首轮全量（含 resume 历史），后续只记新增；压缩替换历史后由下方置 0 重录
  let recordedMessages = 0;
  const emitMessageDelta = (msgs: ModelMessage[]) => {
    const added = msgs.slice(recordedMessages);
    if (added.length === 0) return;
    deps.trace?.emit("messages", { added, total: msgs.length });
    recordedMessages = msgs.length;
  };

  const loop = (state: LoopState): Effect.Effect<LoopState, AgentError> =>
    Effect.gen(function* () {
      deps.log.log(`[loop] iteration=${state.iteration}, messages=${state.messages.length}`);

      if (state.iteration >= deps.maxIterations) {
        if (deps.forcedSummaryPrompt) {
          // 子 agent 到顶：注入催收消息做一次无工具总结（toolChoice none），
          // 而非静默停 —— 第 30 轮的工具结果已回填，历史对总结调用有效
          const summaryMessages: ModelMessage[] = [
            ...state.messages,
            { role: "user" as const, content: deps.forcedSummaryPrompt },
          ];
          const promptInfo = deps.buildSystemPrompt();
          const { messages: cleaned } = cleanupToolResults(
            summaryMessages, deps.registry, deps.keepToolResultRounds,
          );
          deps.log.log(`[loop] max iterations reached, forcing summary (toolChoice=none)`);
          emitMessageDelta(cleaned);
          let summaryAttempt = 0;
          const llm = yield* withRetry(
            Effect.tryPromise({
              try: () => {
                summaryAttempt++;
                return callLlm({
                  model,
                  system: promptInfo.prompt,
                  messages: cleaned,
                  tools: deps.toolDefs,
                  log: deps.log,
                  verbose: deps.verbose,
                  writer,
                  tokenBudget: deps.tokenBudget,
                  timeoutMs: deps.llmTimeoutMs,
                  toolChoiceNone: true,
                  trace: deps.trace,
                  round: state.iteration + 1,
                  attempt: summaryAttempt,
                });
              },
              catch: (e) => new AgentError("LLM streaming failed", e),
            }),
            deps.log,
          );
          if (llm.timedOut) {
            return finishOnTimeout(state, summaryMessages, llm.text);
          }
          // 防御：provider 在 toolChoice none 下仍吐工具调用时丢弃（按无工具轮处理）
          if (llm.toolCalls.length > 0) {
            deps.log.log(`[loop] forced summary returned ${llm.toolCalls.length} tool calls despite toolChoice=none — discarded`);
          }
          const finalMessages = llm.text
            ? [...summaryMessages, { role: "assistant" as const, content: llm.text }]
            : summaryMessages;
          return { messages: finalMessages, iteration: state.iteration, done: true, reason: "forced-summary" };
        }
        deps.log.log(`[loop] max iterations reached`);
        return { ...state, done: true, reason: "max-iterations" };
      }

      // Pre-call budget check: stop before calling LLM if already exceeded
      const preCheck = deps.tokenBudget.check();
      if (preCheck.exceeded) {
        deps.log.log(`[token-budget] already exceeded, stopping before LLM call`);
        writer.status(chalk.yellow(`\n[Token budget exceeded: ${preCheck.message}]\n`));
        return { messages: state.messages, iteration: state.iteration, done: true, reason: "token-budget" };
      }

      // Compression: when accumulated tokens reach 80% of budget, summarize all messages
      if (!compressed && compressAttempts < MAX_COMPRESS_ATTEMPTS && deps.tokenBudget.shouldCompress()) {
        compressAttempts++;
        deps.log.log(`[summarizer] threshold reached (accumulated=${deps.tokenBudget.getAccumulated()}), compressing...`);
        const compressResult = yield* Effect.tryPromise({
          try: () => compressMessages(state.messages, model),
          catch: (e) => new AgentError("Compression failed", e),
        }).pipe(
          Effect.catchTag("AgentError", (e) => {
            deps.log.log(`[summarizer] failed: ${e.message}`);
            return Effect.succeed(null);
          }),
        );
        if (compressResult) {
          deps.log.log(`[summarizer] compressed ${compressResult.compressedCount} messages into ${compressResult.summary.length}c summary`);
          writer.status(chalk.yellow(`\n[Context compressed: ${compressResult.compressedCount} messages → summary]\n`));
          deps.trace?.emit("compression", {
            compressedCount: compressResult.compressedCount,
            summaryChars: compressResult.summary.length,
            summary: compressResult.summary,
          });
          state = { ...state, messages: compressResult.messages };
          compressed = true;
          deps.tokenBudget.reset();
          recordedMessages = 0; // 历史已被 summary 替换：下一轮从压缩结果重新全量记录
        }
      }

      // Log request: what we send to the model
      const promptInfo = deps.buildSystemPrompt();
      deps.log.log(`[prompt-segments]`, promptInfo.debug);

      // Context management: clean old tool results
      const { messages: cleanedMessages, cleanedCount, savedChars } = cleanupToolResults(
        state.messages, deps.registry, deps.keepToolResultRounds,
      );
      if (cleanedCount > 0) {
        const estToken = (chars: number) => Math.round(chars / 4);
        deps.log.log(`[context-manager] cleaned ${cleanedCount} results, saved ~${estToken(savedChars)} tokens (${savedChars} chars, kept ${deps.keepToolResultRounds} recent rounds)`);
      }

      const stats = deps.registry.getToolStats();
      const estToken = (chars: number) => Math.round(chars / 4);
      deps.log.log(`[tool-stats] total=${stats.total} | active=${stats.active} (~${estToken(stats.activeChars)} tokens) | inactive=${stats.inactive} (~${estToken(stats.inactiveChars)} tokens saved)`);
      deps.log.log(`[request] system prompt:\n${promptInfo.prompt}`);
      deps.log.log(`[request] tools:`, JSON.stringify(deps.toolDefs, null, 2));
      deps.log.log(`[request] messages:`, cleanedMessages);

      // Process fullStream events
      emitMessageDelta(cleanedMessages);
      let attempt = 0;
      const llm = yield* withRetry(
        Effect.tryPromise({
          try: () => {
            attempt++; // Effect.retry 重试时重新执行本闭包 → 每次尝试各得一条 request/response/error
            return callLlm({
              model,
              system: promptInfo.prompt,
              messages: cleanedMessages,
              tools: deps.toolDefs,
              log: deps.log,
              verbose: deps.verbose,
              writer,
              tokenBudget: deps.tokenBudget,
              timeoutMs: deps.llmTimeoutMs,
              trace: deps.trace,
              round: state.iteration + 1,
              attempt,
            });
          },
          catch: (e) => new AgentError("LLM streaming failed", e),
        }),
        deps.log,
      );

      if (llm.timedOut) {
        return finishOnTimeout(state, state.messages, llm.text);
      }
      const { text, toolCalls } = llm;

      deps.log.log(`[response] text length=${text.length}, toolCalls=${toolCalls.length}`);
      deps.log.log(`[response] text:`, text);
      deps.log.log(`[response] toolCalls:`, toolCalls);

      // No tool calls → done with this round
      if (!toolCalls || toolCalls.length === 0) {
        deps.log.log(`[loop] no tool calls, done`);
        const finalMessages = text
          ? [...state.messages, { role: "assistant" as const, content: text }]
          : state.messages;

        return { messages: finalMessages, iteration: state.iteration, done: true, reason: "done" };
      }

      for (const tc of toolCalls) {
        deps.log.log(`[tool-call] ${tc.toolName}`, tc.input);
      }

      // Execute tools — 不直接输出，执行完后统一按顺序打印
      // 安全管线本体在 execute-tool.ts（cron 的 bash 任务复用同一条防线）。
      // 单路径并发提交，互斥交给全局 ToolLanes（只读共享道 / 其余独占道，父与子共享）
      const executeTool = (tc: ToolCallPart) =>
        executeToolCall(tc, {
          registry: deps.registry, security: deps.security,
          toolCtx: deps.toolCtx, log: deps.log,
          lanes: deps.lanes, status: (line) => writer.status(line),
          trace: deps.trace,
        });

      deps.log.log(`[exec] ${toolCalls.length} tool calls (scheduling via lanes)`);

      const results = yield* Effect.all(toolCalls.map(executeTool), { concurrency: "unbounded" });

      // 按原始 toolCalls 顺序输出结果（单路径下结果天然同序）
      for (const r of results) {
        const tag = r.isError ? chalk.red(" ✗") : chalk.green(` ✓ ${r.output.length}c`);
        const body = r.isError ? chalk.red(r.output) : chalk.gray(r.output);
        writer.status(chalk.blue(`  ↳ ${r.tc.toolName}${r.summary ? `(${r.summary})` : ""}${tag}\n${body}\n`));
      }

      // Sync discovered lazy tools into toolDefs for next LLM request
      deps.registry.syncDiscovered(deps.toolDefs);
      deps.log.log(`[lazy-load] toolDefs now:`, Object.keys(deps.toolDefs));
      // 本轮工具已执行完毕（含早停路径）—— 子 agent 据此向 registry 落账进度
      deps.onRoundEnd?.(state.iteration + 1);
      const toolResults: ToolResultPart[] = results.map((r) => ({
        type: "tool-result" as const,
        toolCallId: r.tc.toolCallId,
        toolName: r.tc.toolName,
        output: { type: "text" as const, value: r.output },
      }));

      // Build assistant content: text + tool calls
      const assistantContent: Array<
        ToolCallPart | { type: "text"; text: string }
      > = [];
      if (text) {
        assistantContent.push({ type: "text", text });
      }
      for (const tc of toolCalls) {
        assistantContent.push({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: tc.input,
        });
      }

      const newMessages: ModelMessage[] = [
        ...state.messages,
        { role: "assistant", content: assistantContent },
        { role: "tool", content: toolResults },
      ];

      // Loop detection
      deps.detector.recordIteration(state.iteration, toolCalls, toolResults, text.length > 0);
      const loopResult = deps.detector.check();
      if (loopResult.detected) {
        deps.log.log(`[loop-detector] ${loopResult.kind}: ${loopResult.message}`);
        writer.status(chalk.yellow(`\n[Loop detected: ${loopResult.message}]\n`));
        return { messages: newMessages, iteration: state.iteration + 1, done: true, reason: "loop-detected" };
      }

      // Token budget check
      const budgetResult = deps.tokenBudget.check();
      if (budgetResult.exceeded) {
        deps.log.log(`[token-budget] exceeded: ${budgetResult.message}`);
        writer.status(chalk.yellow(`\n[Token budget exceeded: ${budgetResult.message}]\n`));
        return { messages: newMessages, iteration: state.iteration + 1, done: true, reason: "token-budget" };
      }

      deps.log.log(`[loop] tools executed, messages=${newMessages.length}, next iteration=${state.iteration + 1}`);

      return {
        messages: newMessages,
        iteration: state.iteration + 1,
        done: false,
      };
    });

  return Effect.gen(function* () {
    let state: LoopState = { messages, iteration: 0, done: false };
    while (!state.done) {
      state = yield* loop(state);
    }
    writer.flush();
    return {
      messages: state.messages,
      rounds: state.iteration,
      reason: state.reason ?? "done",
      timedOutText: state.timedOutText,
    };
  });
}

/** LLM 超时终态：salvage 文本作为最后一条 assistant 消息入历史后停止 */
function finishOnTimeout(
  state: LoopState,
  messages: ModelMessage[],
  salvageText: string,
): LoopState {
  const finalMessages = salvageText
    ? [...messages, { role: "assistant" as const, content: salvageText }]
    : messages;
  return {
    messages: finalMessages,
    iteration: state.iteration,
    done: true,
    reason: "timeout",
    timedOutText: salvageText,
  };
}
