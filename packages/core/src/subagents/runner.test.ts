import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonSchema } from "ai";
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { createSubAgentRunner } from "./runner.js";
import type { SubAgentLimits } from "./types.js";
import { ToolLanes } from "../agent/lanes.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/types.js";
import { createSecurityManager } from "../security/index.js";
import { createLogger } from "../utils/logger.js";
import { startTaskTrace, type Tracer } from "../trace/index.js";

// 复用 tool-loop.test.ts 的脚本化 stub 模型思路（colocated 测试各自维护轻量副本）
interface ScriptedStep {
  text?: string;
  toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>;
  hangAfterText?: string;
  /** 流中途 error（controller.error → for-await 抛出 → AgentError → failed 路径） */
  streamError?: Error;
}

interface RecordedCall {
  toolNames: string[];
  toolChoice?: unknown;
}

/** provider 层 tools 是数组形态，取 name 列表 */
function toolNamesOf(tools: unknown): string[] {
  return Array.isArray(tools) ? tools.map((t) => (t as { name: string }).name) : Object.keys((tools as Record<string, unknown>) ?? {});
}

function scriptedModel(steps: ScriptedStep[], beforeStream?: () => Promise<void>) {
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
      // 记录须在闸门之前：并发测试依赖"已进入模型调用"的观测
      calls.push({
        toolNames: toolNamesOf(opts.tools),
        toolChoice: opts.toolChoice,
      });
      await beforeStream?.();
      const step = steps[Math.min(i++, steps.length - 1)]!;
      return { stream: makeStream(step, opts.abortSignal) };
    },
  } as unknown as LanguageModelV3;
  return { model, calls };
}

function makeStream(step: ScriptedStep, signal?: AbortSignal): ReadableStream<unknown> {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step.hangAfterText !== undefined) {
        controller.enqueue({ type: "text-start", id: "t0" });
        controller.enqueue({ type: "text-delta", id: "t0", delta: step.hangAfterText });
        signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
        return;
      }
      if (step.streamError) {
        controller.enqueue({ type: "text-start", id: "t0" });
        controller.error(step.streamError);
        return;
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
        // v3 provider 契约：嵌套 usage + 对象式 finishReason（扁平形态会被 SDK 校验丢弃）
        usage: {
          inputTokens: { total: 10, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
          raw: {},
        },
        finishReason: {
          unified: step.toolCalls?.length ? "tool-calls" : "stop",
          raw: step.toolCalls?.length ? "tool-calls" : "stop",
        },
      });
      controller.close();
    },
  });
}

function fakeTool(name: string): Tool {
  return {
    name,
    description: name,
    parameters: jsonSchema({ type: "object", properties: {}, required: [] }),
    execute: async () => `${name}-ok`,
    readOnly: name.startsWith("read"),
    parallelizable: name.startsWith("read"),
  };
}

function setup(
  steps: ScriptedStep[],
  beforeStream?: () => Promise<void>,
  limits?: Partial<SubAgentLimits>,
  getTrace?: () => Tracer | undefined,
) {
  const cwd = mkdtempSync(join(tmpdir(), "kda-subagent-"));
  const registry = new ToolRegistry();
  registry.register(fakeTool("read_file"));
  registry.register(fakeTool("write_file"));
  // 注册一个假 spawn 工具：证明子 agent 的 toolDefs 把它结构性排除（防嵌套）
  registry.register(fakeTool("agent"));
  const { model, calls } = scriptedModel(steps, beforeStream);
  const log = createLogger(cwd);
  const runner = createSubAgentRunner({
    cwd,
    getModel: () => model,
    registry,
    security: createSecurityManager({ cwd, getModel: () => null as unknown as LanguageModelV3 }),
    lanes: new ToolLanes(),
    log,
    verbose: false,
    limits,
    ...(getTrace ? { getTrace } : {}),
  });
  const waitForCalls = async (n: number, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (calls.length < n && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls.length, `expected >= ${n} model calls, got ${calls.length}`).toBeGreaterThanOrEqual(n);
  };
  return { cwd, runner, calls, waitForCalls, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

describe("createSubAgentRunner", () => {
  it("完成路径：spawn 返回报告，registry 落账 completed", async () => {
    const s = setup([{ text: "the report" }]);
    try {
      const res = await s.runner.spawn({ label: "finder", task: "find things" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.status).toBe("completed");
      expect(res.result).toBe("the report");
      expect(res.id).toMatch(/^sa_/);
      const rec = s.runner.list()[0]!;
      expect(rec.status).toBe("completed");
      expect(rec.label).toBe("finder");
      expect(rec.result).toBe("the report");
    } finally {
      s.cleanup();
    }
  });

  it("结构性防嵌套：子 agent 的 toolDefs 不含 spawn 工具（agent）", async () => {
    const s = setup([{ text: "ok" }]);
    try {
      await s.runner.spawn({ task: "anything" });
      expect(s.calls.length).toBeGreaterThanOrEqual(1);
      expect(s.calls[0]!.toolNames).toContain("read_file");
      expect(s.calls[0]!.toolNames).toContain("write_file");
      expect(s.calls[0]!.toolNames).not.toContain("agent");
    } finally {
      s.cleanup();
    }
  });

  it("label 缺省：从 task 首行派生", async () => {
    const s = setup([{ text: "ok" }]);
    try {
      const res = await s.runner.spawn({ task: "Search the whole repo for ToolRegistry\nmore detail" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.label).toBe("Search the whole repo for Tool"); // slice(0, 30)
    } finally {
      s.cleanup();
    }
  });

  it("工具轮 + 终轮：rounds 落账为完成的工具轮数", async () => {
    const s = setup([
      { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
      { toolCalls: [{ toolCallId: "c2", toolName: "read_file", input: {} }] },
      { text: "final" },
    ]);
    try {
      const res = await s.runner.spawn({ task: "t" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rounds).toBe(2);
      expect(s.runner.list()[0]!.rounds).toBe(2);
    } finally {
      s.cleanup();
    }
  });

  it("流中途抛错（非 abort）：status=failed，错误回传不传染", async () => {
    const s = setup([{ streamError: new Error("provider exploded") }]);
    try {
      const res = await s.runner.spawn({ task: "t" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.status).toBe("failed");
      // Effect 纤维边界剥掉根因原型：到 AgentError 层的 message（与 cron 分支同深度）
      expect(res.result).toBe("Error: sub-agent failed: LLM streaming failed");
      expect(s.runner.list()[0]!.status).toBe("failed");
    } finally {
      s.cleanup();
    }
  });

  it("并发上限：第 4 个 spawn 被拒（Error 前缀回传），完成后名额释放", async () => {
    // 闸门：doStream 挂起占坑（3 个 running），第 4 个 spawn 必被拒
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup([{ text: "ok" }], () => gate);
    try {
      const spawns = [
        s.runner.spawn({ task: "t1" }),
        s.runner.spawn({ task: "t2" }),
        s.runner.spawn({ task: "t3" }),
      ];
      await s.waitForCalls(3); // 三个都进入模型调用（running 态）
      const fourth = await s.runner.spawn({ task: "t4" });
      expect(fourth.ok).toBe(false);
      if (fourth.ok) return;
      expect(fourth.error).toMatch(/^Error: 3 sub-agents already running/);
      release!();
      for (const r of await Promise.all(spawns)) expect(r.ok).toBe(true);
      // 名额已释放，可再派
      const fifth = await s.runner.spawn({ task: "t5" });
      expect(fifth.ok).toBe(true);
    } finally {
      release?.();
      s.cleanup();
    }
  });
});

// --- trace 关联（子文件 parentTraceId 回链父任务） ---

function readTraceEvents(cwd: string, traceId: string): Array<Record<string, any>> {
  return readFileSync(join(cwd, ".kda", "traces", `${traceId}.jsonl`), "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("createSubAgentRunner trace linkage", () => {
  it("spawn 派生子 trace 文件：task_start 带 parentTraceId/parentToolCallId，父文件记 spawn/end", async () => {
    const parentHolder: { tracer?: Tracer } = {};
    const s = setup([{ text: "the report" }], undefined, undefined, () => parentHolder.tracer);
    try {
      parentHolder.tracer = startTaskTrace(
        { cwd: s.cwd, kind: "terminal", secrets: [] },
        { kind: "terminal", input: "go" },
      );
      const res = await s.runner.spawn({ task: "find things", parentToolCallId: "tc_spawn_1" });
      expect(res.ok).toBe(true);

      // 父文件：subagent_spawn 带 childTraceId + parentToolCallId；subagent_end 终态一致
      const parentEvents = readTraceEvents(s.cwd, parentHolder.tracer!.traceId);
      const spawn = parentEvents.find((e) => e.type === "subagent_spawn")!;
      expect(spawn).toMatchObject({ parentToolCallId: "tc_spawn_1", label: "find things" });
      expect(typeof spawn.childTraceId).toBe("string");
      const end = parentEvents.find((e) => e.type === "subagent_end")!;
      expect(end).toMatchObject({ status: "completed", childTraceId: spawn.childTraceId });

      // 子文件：task_start 回链父，task_end 收尾
      const childEvents = readTraceEvents(s.cwd, spawn.childTraceId);
      expect(childEvents[0]).toMatchObject({
        type: "task_start", kind: "subagent",
        parentTraceId: parentHolder.tracer!.traceId, parentToolCallId: "tc_spawn_1",
      });
      const last = childEvents.at(-1)!;
      expect(last).toMatchObject({ type: "task_end", reason: "done" });
      expect(last.totalTokens).toBeGreaterThan(0);
    } finally {
      s.cleanup();
    }
  });

  it("getTrace 缺省（无 trace 环境）：spawn 照常工作", async () => {
    const s = setup([{ text: "ok" }]);
    try {
      const res = await s.runner.spawn({ task: "t" });
      expect(res.ok).toBe(true);
    } finally {
      s.cleanup();
    }
  });
});

// --- 可配限制（来源 .kda/config.json subagents 分节） ---

describe("createSubAgentRunner configurable limits", () => {
  it("limits 透传：runner.limits 暴露回填默认后的全量限制", () => {
    const s = setup([{ text: "ok" }], undefined, { maxRounds: 5 });
    try {
      expect(s.runner.limits).toEqual({
        maxRounds: 5,
        llmTimeoutMs: 60_000,
        maxConcurrent: 3,
        maxDepth: 1,
        historyLimit: 20,
      });
    } finally {
      s.cleanup();
    }
  });

  it("maxRounds=1：第 1 轮工具调用后强制总结（toolChoice=none + 插值催收 prompt）", async () => {
    const s = setup(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "forced summary" },
      ],
      undefined,
      { maxRounds: 1 },
    );
    try {
      const res = await s.runner.spawn({ task: "t" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.rounds).toBe(1);
      expect(res.result).toBe("forced summary");
      // 第 2 次模型调用（总结轮）收到 toolChoice=none：不再允许工具
      expect(s.calls.length).toBeGreaterThanOrEqual(2);
      expect(s.calls[1]!.toolChoice).toEqual({ type: "none" });
    } finally {
      s.cleanup();
    }
  });

  it("maxConcurrent=1：第 2 个并发 spawn 被拒", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup([{ text: "ok" }], () => gate, { maxConcurrent: 1 });
    try {
      const first = s.runner.spawn({ task: "t1" });
      await s.waitForCalls(1);
      const second = await s.runner.spawn({ task: "t2" });
      expect(second.ok).toBe(false);
      if (!second.ok) expect(second.error).toMatch(/^Error: 1 sub-agents already running/);
      release!();
      expect((await first).ok).toBe(true);
    } finally {
      release?.();
      s.cleanup();
    }
  });
});
