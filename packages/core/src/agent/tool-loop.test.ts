import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { jsonSchema, type ToolSet } from "ai";
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { runToolLoop, type LoopWriter, type ToolLoopDeps } from "./tool-loop.js";
import { LoopDetector } from "./loop-detector.js";
import { TokenBudgetDetector } from "./token-budget.js";
import { ToolLanes } from "./lanes.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/types.js";
import { createSecurityManager } from "../security/index.js";
import { createLogger } from "../utils/logger.js";

// ---------------------------------------------------------------------------
// 脚本化 stub 模型：doStream 按脚本出流，并记录每次调用选项（toolChoice/tools/prompt）
// ---------------------------------------------------------------------------

interface ScriptedStep {
  text?: string;
  toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>;
  /** 流出部分文本后挂起（配合 llmTimeoutMs 测超时 salvage） */
  hangAfterText?: string;
  /** doStream 本身抛错（测 failed 路径，非 APICallError 不重试） */
  error?: Error;
}

interface RecordedCall {
  toolChoice?: unknown;
  toolNames: string[];
  lastUserContent: string;
  prompt: unknown;
}

function scriptedModel(steps: ScriptedStep[]) {
  const calls: RecordedCall[] = [];
  let i = 0;
  const model = {
    specificationVersion: "v3",
    provider: "stub",
    modelId: "stub",
    doGenerate: async () => {
      throw new Error("not implemented");
    },
    doStream: async (opts: LanguageModelV3CallOptions) => {
      const promptMsgs = opts.prompt as Array<{ role: string; content: unknown }>;
      const lastUser = [...promptMsgs].reverse().find((m) => m.role === "user");
      calls.push({
        toolChoice: opts.toolChoice,
        toolNames: Object.keys((opts.tools as Record<string, unknown> | undefined) ?? {}),
        lastUserContent: userText(lastUser?.content),
        prompt: opts.prompt,
      });
      const step = steps[Math.min(i++, steps.length - 1)]!;
      if (step.error) throw step.error;
      return { stream: makeStream(step, opts.abortSignal) };
    },
  } as unknown as LanguageModelV3;
  return { model, calls };
}

/** provider 层 user content 兼容 string 与 parts 数组两种形态 */
function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "object" && p !== null && (p as { type?: string }).type === "text"
        ? (p as { text: string }).text
        : ""))
      .join("");
  }
  return "";
}

function makeStream(step: ScriptedStep, signal?: AbortSignal): ReadableStream<unknown> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step.hangAfterText !== undefined) {
        controller.enqueue({ type: "text-start", id: "t0" });
        controller.enqueue({ type: "text-delta", id: "t0", delta: step.hangAfterText });
        // 模拟真实 fetch 行为：abort 时流报错终止
        signal?.addEventListener(
          "abort",
          () => controller.error(new Error("Request was aborted")),
          { once: true },
        );
        return; // 永不 close
      }
      if (step.text) {
        controller.enqueue({ type: "text-start", id: "t0" });
        controller.enqueue({ type: "text-delta", id: "t0", delta: step.text });
        controller.enqueue({ type: "text-end", id: "t0" });
      }
      for (const tc of step.toolCalls ?? []) {
        controller.enqueue({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: JSON.stringify(tc.input),
        });
      }
      controller.enqueue({
        type: "finish",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        finishReason: step.toolCalls?.length ? "tool-calls" : "stop",
      });
      controller.close();
    },
  });
}

// ---------------------------------------------------------------------------
// 测试装置
// ---------------------------------------------------------------------------

function tmpCwd(): string {
  return mkdtempSync(join(tmpdir(), "kda-toolloop-"));
}

function fakeTool(
  name: string,
  flags: { parallelizable?: boolean },
  onRun?: () => Promise<void> | void,
): Tool {
  return {
    name,
    description: name,
    parameters: jsonSchema({ type: "object", properties: {}, required: [] }),
    async execute() {
      await onRun?.();
      return `${name}-done`;
    },
    readOnly: flags.parallelizable === true,
    parallelizable: flags.parallelizable === true,
    cleanable: true,
  };
}

function collectingWriter() {
  const written: string[] = [];
  const status: string[] = [];
  const writer: LoopWriter = {
    write: (t) => written.push(t),
    status: (l) => status.push(l),
    flush: () => {},
  };
  return { writer, written, status, all: () => ({ written, status }) };
}

function makeDeps(
  model: LanguageModelV3,
  registry: ToolRegistry,
  cwd: string,
  extra: Partial<ToolLoopDeps> = {},
): ToolLoopDeps {
  return {
    getModel: () => model,
    registry,
    security: createSecurityManager({
      cwd,
      getModel: () => null as unknown as LanguageModelV3,
    }),
    toolCtx: { cwd },
    log: createLogger(cwd),
    toolDefs: registry.toAiSdkDefinitions() as ToolSet,
    buildSystemPrompt: () => ({ prompt: "test-system", debug: "" }),
    maxIterations: 10,
    verbose: false,
    keepToolResultRounds: 3,
    detector: new LoopDetector(),
    tokenBudget: new TokenBudgetDetector(),
    lanes: new ToolLanes(),
    ...extra,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 区间记录（重叠断言用） */
function recorder() {
  const marks: Array<[name: string, start: number, end: number]> = [];
  return {
    marks,
    async run(name: string, ms: number) {
      const start = Date.now();
      await sleep(ms);
      marks.push([name, start, Date.now()]);
    },
    disjoint(a: string, b: string) {
      const seg = (n: string) => marks.find((m) => m[0] === n)!;
      const [, as, ae] = seg(a);
      const [, bs, be] = seg(b);
      expect(ae <= bs || be <= as, `${a}(${as},${ae}) vs ${b}(${bs},${be}) should not overlap`).toBe(true);
    },
  };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

describe("runToolLoop", () => {
  it("纯文本一轮：done，assistant 文本入历史", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      const { model } = scriptedModel([{ text: "hello world" }]);
      const out = await Effect.runPromise(
        runToolLoop([{ role: "user", content: "hi" }], makeDeps(model, registry, cwd)),
      );
      expect(out.reason).toBe("done");
      expect(out.rounds).toBe(0);
      expect(out.messages).toHaveLength(2);
      expect(out.messages[1]).toMatchObject({ role: "assistant", content: "hello world" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("工具轮：执行 → 回填顺序 assistant(tool-call) + tool(result) → 终轮文本", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      registry.register(fakeTool("read_file", { parallelizable: true }));
      const { model } = scriptedModel([
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "final answer" },
      ]);
      const out = await Effect.runPromise(
        runToolLoop([{ role: "user", content: "read it" }], makeDeps(model, registry, cwd)),
      );
      expect(out.reason).toBe("done");
      expect(out.rounds).toBe(1);
      // [user, assistant(tool-call), tool(result), assistant(final)]
      expect(out.messages).toHaveLength(4);
      const assistant = out.messages[1]!;
      expect(assistant.role).toBe("assistant");
      expect(Array.isArray(assistant.content)).toBe(true);
      const toolMsg = out.messages[2]!;
      expect(toolMsg.role).toBe("tool");
      const parts = toolMsg.content as Array<{ type: string; output: { value: string } }>;
      expect(parts[0]!.output.value).toBe("read_file-done");
      expect(out.messages[3]).toMatchObject({ role: "assistant", content: "final answer" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("回归：同轮 read_file(共享道) 与 write_file(独占道) 不重叠", async () => {
    const cwd = tmpCwd();
    try {
      const rec = recorder();
      const registry = new ToolRegistry();
      registry.register(fakeTool("read_file", { parallelizable: true }, () => rec.run("read", 40)));
      registry.register(fakeTool("write_file", {}, () => rec.run("write", 20)));
      const { model } = scriptedModel([
        {
          toolCalls: [
            { toolCallId: "c1", toolName: "read_file", input: {} },
            { toolCallId: "c2", toolName: "write_file", input: {} },
          ],
        },
        { text: "done" },
      ]);
      await Effect.runPromise(
        runToolLoop([{ role: "user", content: "go" }], makeDeps(model, registry, cwd)),
      );
      expect(rec.marks).toHaveLength(2);
      rec.disjoint("read", "write");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("回归：跨 agent 并发两个循环共享 lanes，写区间不重叠", async () => {
    const cwd = tmpCwd();
    try {
      const rec = recorder();
      const registry = new ToolRegistry();
      // 两个 agent 各调一个独占道工具（模拟两个子 agent 同时写文件）
      registry.register(fakeTool("write_a", {}, () => rec.run("wa", 40)));
      registry.register(fakeTool("write_b", {}, () => rec.run("wb", 40)));
      const lanes = new ToolLanes();
      const mk = (toolName: string) => {
        const { model } = scriptedModel([
          { toolCalls: [{ toolCallId: "c1", toolName, input: {} }] },
          { text: "done" },
        ]);
        return runToolLoop([{ role: "user", content: toolName }], makeDeps(model, registry, cwd, { lanes }));
      };
      await Effect.runPromise(Effect.all([mk("write_a"), mk("write_b")], { concurrency: "unbounded" }));
      expect(rec.marks).toHaveLength(2);
      rec.disjoint("wa", "wb");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("forced summary：到顶注入提示 + toolChoice=none 总结一次", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      registry.register(fakeTool("read_file", { parallelizable: true }));
      const { model, calls } = scriptedModel([
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "the summary" },
      ]);
      const out = await Effect.runPromise(
        runToolLoop([{ role: "user", content: "task" }], makeDeps(model, registry, cwd, {
          maxIterations: 1,
          forcedSummaryPrompt: "wrap up now",
        })),
      );
      expect(out.reason).toBe("forced-summary");
      expect(out.rounds).toBe(1); // 总结调用不计入工具轮
      // 第二次调用：toolChoice none + 最后一条 user 是注入的催收消息
      expect(calls).toHaveLength(2);
      expect(calls[1]!.toolChoice).toEqual({ type: "none" });
      expect(calls[1]!.lastUserContent).toBe("wrap up now");
      expect(out.messages.at(-1)).toMatchObject({ role: "assistant", content: "the summary" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("主循环缺省：到顶静默停（max-iterations，无总结调用）", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      registry.register(fakeTool("read_file", { parallelizable: true }));
      const { model, calls } = scriptedModel([
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
      ]);
      const out = await Effect.runPromise(
        runToolLoop([{ role: "user", content: "task" }], makeDeps(model, registry, cwd, {
          maxIterations: 1,
        })),
      );
      expect(out.reason).toBe("max-iterations");
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("llmTimeoutMs：超时中断请求、salvage 部分文本、绝不重试", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      const { model, calls } = scriptedModel([{ hangAfterText: "partial output so far" }]);
      const out = await Effect.runPromise(
        runToolLoop([{ role: "user", content: "task" }], makeDeps(model, registry, cwd, {
          llmTimeoutMs: 50,
        })),
      );
      expect(out.reason).toBe("timeout");
      expect(out.timedOutText).toBe("partial output so far");
      expect(out.messages.at(-1)).toMatchObject({ role: "assistant", content: "partial output so far" });
      // salvage 就地返回不抛 → withRetry 看不到失败 → 只调用一次
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("writer 路由：正文走 write、状态行走 status", async () => {
    const cwd = tmpCwd();
    try {
      const registry = new ToolRegistry();
      const { model } = scriptedModel([{ text: "streamed body" }]);
      const w = collectingWriter();
      await Effect.runPromise(
        runToolLoop([{ role: "user", content: "hi" }], makeDeps(model, registry, cwd, { writer: w.writer })),
      );
      expect(w.written.join("")).toBe("streamed body");
      // token 状态行经 status 路由（含 [Tokens: 前缀）
      expect(w.status.some((l) => l.includes("[Tokens:"))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
