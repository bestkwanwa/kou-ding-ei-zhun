import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tracer, startTaskTrace } from "./tracer.js";
import { REDACTED } from "./redact.js";

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kda-tracer-"));
  dirs.push(d);
  return d;
}

/** 固定 id / 固定时钟，读回文件解析为对象数组（idFactory 全局计数避免同 cwd 文件名撞车） */
let tracerSeq = 0;
function makeTracer(cwd: string, opts?: { enabled?: boolean }) {
  let t = 1_700_000_000_000;
  const tracer = new Tracer({
    cwd,
    kind: "terminal",
    enabled: opts?.enabled,
    secrets: [],
    idFactory: () => `tr_fixed_${++tracerSeq}`,
    now: () => new Date((t += 1000)),
  });
  return { tracer, traceId: tracer.traceId };
}

function readEvents(cwd: string, traceId: string): Array<Record<string, unknown>> {
  const path = join(cwd, ".kda", "traces", `${traceId}.jsonl`);
  return readFileSync(path, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("Tracer", () => {
  it("startTaskTrace 落盘 task_start，信封字段齐全且 seq 单调", () => {
    const cwd = makeDir();
    let t = 0;
    const { traceId } = (() => {
      const tracer = startTaskTrace(
        { cwd, kind: "terminal", secrets: [], idFactory: () => `tr_env_${++tracerSeq}`, now: () => new Date((t += 5)) },
        { kind: "terminal", input: "hello", sessionId: "abcd1234" },
      );
      return { traceId: tracer.traceId };
    })();

    expect(existsSync(join(cwd, ".kda", "traces", `${traceId}.jsonl`))).toBe(true);
    const events = readEvents(cwd, traceId);
    expect(events).toHaveLength(1);
    const first = events[0]!;
    expect(first.type).toBe("task_start");
    // now() 首次在构造器（startedMs）、再次在 emit —— 第二次调用即 ts
    expect(first.ts).toBe(new Date(10).toISOString());
    expect(first.seq).toBe(1);
    expect(first.traceId).toBe(traceId);
    expect(first.input).toBe("hello");
    expect(first.sessionId).toBe("abcd1234");
  });

  it("emit 过脱敏：payload 里的 secret 键名/字面量在磁盘上被替换", () => {
    const cwd = makeDir();
    // makeTracer 传 secrets: [] → 只靠键名与形态规则
    const { tracer, traceId } = makeTracer(cwd);
    tracer.emit("tool_start", {
      toolCallId: "tc1",
      toolName: "web_search",
      args: { query: "hi", api_key: "tvly-secret-abcdef" },
    });
    tracer.emit("llm_response", {
      round: 1, attempt: 1, latencyMs: 10, text: "uses sk-abcdefghijklmnop here",
      toolCalls: [], timedOut: false,
    });

    const events = readEvents(cwd, traceId);
    const start = events[0] as { args: Record<string, unknown> };
    expect(start.args.api_key).toBe(REDACTED);
    expect(start.args.query).toBe("hi");
    const resp = events[1] as { text: string };
    expect(resp.text).not.toContain("sk-abcdefghijklmnop");
  });

  it("child() 独立文件并携带 parentTraceId / parentToolCallId；父任务禁用则子任务一并禁用", () => {
    const cwd = makeDir();
    const { tracer } = makeTracer(cwd);
    const child = tracer.child({ input: "sub task", label: "l" }, { toolCallId: "tc_spawn" });
    expect(child.traceId).not.toBe(tracer.traceId);
    expect(child.parentTraceId).toBe(tracer.traceId);
    expect(child.parentToolCallId).toBe("tc_spawn");

    const childEvents = readEvents(cwd, child.traceId);
    expect(childEvents[0]!.type).toBe("task_start");
    expect(childEvents[0]!.parentTraceId).toBe(tracer.traceId);
    expect(childEvents[0]!.kind).toBe("subagent");

    // 禁用路径
    const { tracer: off } = makeTracer(cwd, { enabled: false });
    const childOff = off.child({ input: "x" });
    expect(childOff.enabled).toBe(false);
    expect(existsSync(join(cwd, ".kda", "traces", `${childOff.traceId}.jsonl`))).toBe(false);
  });

  it("endTask 自动补 durationMs 且幂等", () => {
    const cwd = makeDir();
    const { tracer, traceId } = makeTracer(cwd);
    tracer.endTask({ reason: "done", rounds: 2 });
    tracer.endTask({ reason: "again" }); // 幂等：忽略
    const events = readEvents(cwd, traceId);
    expect(events.filter((e) => e.type === "task_end")).toHaveLength(1);
    expect(events[0]!.durationMs).toBe(1000); // now 每次调用 +1000ms
  });

  it("startTaskTrace 收割输入里的凭证裸值：模型复述裸值也能被替换", () => {
    const cwd = makeDir();
    let seq = 0;
    const tracer = startTaskTrace(
      {
        cwd, kind: "channel", secrets: [],
        idFactory: () => `tr_harv_${++seq}`,
        now: () => new Date(0),
      },
      { kind: "channel", input: "存一下：Authorization: Bearer aBCdefGHijkLMNop 以及 sk-abcdEFGH12345678" },
    );
    // 模型复述裸值（无 Bearer 前缀、无 sk- 前缀）
    tracer.emit("llm_response", {
      round: 1, attempt: 1, latencyMs: 1,
      text: "令牌为 aBCdefGHijkLMNop，密钥尾 abcdEFGH12345678",
      toolCalls: [], timedOut: false,
    });
    const events = readEvents(cwd, tracer.traceId);
    const resp = events[1] as { text: string };
    expect(resp.text).not.toContain("aBCdefGHijkLMNop");
    expect(resp.text).not.toContain("abcdEFGH12345678");
    expect(resp.text).toContain("[REDACTED]");
  });

  it("enabled=false 零写入（目录都不创建）", () => {
    const cwd = makeDir();
    const { tracer, traceId } = makeTracer(cwd, { enabled: false });
    tracer.emit("messages", { added: [], total: 0 });
    tracer.endTask({ reason: "done" });
    expect(existsSync(join(cwd, ".kda", "traces", `${traceId}.jsonl`))).toBe(false);
    expect(existsSync(join(cwd, ".kda", "traces"))).toBe(false);
  });

  it("写失败（traces 被同名文件占据）只警告一次并停写，不再抛错", () => {
    const cwd = makeDir();
    // 预放同名文件占位 mkdirSync 的路径 → 首次写失败
    writeFileSync(join(cwd, ".kda"), "occupied");
    let seq = 0;
    const tracer = new Tracer({
      cwd, kind: "terminal", secrets: [],
      idFactory: () => `tr_broken_${++seq}`,
    });
    expect(() => {
      tracer.emit("messages", { added: [], total: 0 });
      tracer.emit("messages", { added: [], total: 1 });
    }).not.toThrow();
    expect(tracer.enabled).toBe(true); // 逻辑上仍 enabled，只是 broken 停写
  });
});
