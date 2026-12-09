import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRACE_ID_RE, listTraceSummaries, readTraceEvents, createTraceTail } from "./traces.js";

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeTracesDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kda-viewer-traces-"));
  dirs.push(d);
  const tracesDir = join(d, ".kda", "traces");
  mkdirSync(tracesDir, { recursive: true });
  return tracesDir;
}

function ev(seq: number, type: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ ts: `2026-12-08T10:00:${String(seq).padStart(2, "0")}.000Z`, seq, traceId: "tr_x", type, ...extra })}\n`;
}

const START = (seq: number, extra: Record<string, unknown> = {}) =>
  ev(seq, "task_start", { kind: "terminal", input: "do something", sessionId: "s1", ...extra });
const END = (seq: number, extra: Record<string, unknown> = {}) =>
  ev(seq, "task_end", { reason: "done", rounds: 2, totalTokens: 42, durationMs: 1234, ...extra });

describe("listTraceSummaries", () => {
  it("extracts task_start fields and finds task_end in the tail", () => {
    const dir = makeTracesDir();
    writeFileSync(join(dir, "tr_1000_aaaa.jsonl"), START(1) + ev(2, "llm_request") + END(3));
    writeFileSync(join(dir, "tr_2000_bbbb.jsonl"),
      START(1, { kind: "subagent", label: "finder", parentTraceId: "tr_1000_aaaa", input: { task: "x" } }));

    const summaries = listTraceSummaries(dir);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.traceId).toBe("tr_2000_bbbb"); // newest first
    expect(summaries[1]).toMatchObject({
      traceId: "tr_1000_aaaa", kind: "terminal", ended: true,
      reason: "done", rounds: 2, totalTokens: 42, durationMs: 1234, sessionId: "s1",
    });
    const running = summaries[0]!;
    expect(running.ended).toBe(false);
    expect(running.kind).toBe("subagent");
    expect(running.label).toBe("finder");
    expect(running.parentTraceId).toBe("tr_1000_aaaa");
  });

  it("missing dir → [], non-jsonl ignored", () => {
    expect(listTraceSummaries(join(makeTracesDir(), "does-not-exist"))).toEqual([]);
    const dir = makeTracesDir();
    writeFileSync(join(dir, "notes.txt"), "hello");
    expect(listTraceSummaries(dir)).toEqual([]);
  });

  it("task_end found even when the file is larger than the tail chunk window", () => {
    const dir = makeTracesDir();
    const filler = ev(2, "messages", { added: [{ big: "x".repeat(2048) }], total: 1 });
    writeFileSync(join(dir, "tr_3000_cccc.jsonl"), START(1) + filler.repeat(60) + END(500));
    const s = listTraceSummaries(dir)[0]!;
    expect(s.ended).toBe(true);
    expect(s.reason).toBe("done");
  });
});

describe("readTraceEvents", () => {
  it("parses all lines in order", () => {
    const dir = makeTracesDir();
    writeFileSync(join(dir, "tr_1000_dddd.jsonl"), START(1) + ev(2, "llm_request", { round: 1 }) + END(3));
    const events = readTraceEvents(dir, "tr_1000_dddd")!;
    expect(events.map((e) => e.type)).toEqual(["task_start", "llm_request", "task_end"]);
    expect(events[1]!.round).toBe(1);
  });

  it("skips corrupt lines; null for missing file", () => {
    const dir = makeTracesDir();
    writeFileSync(join(dir, "tr_1000_eeee.jsonl"), START(1) + "{broken json\n" + END(3));
    const events = readTraceEvents(dir, "tr_1000_eeee")!;
    expect(events).toHaveLength(2);
    expect(readTraceEvents(dir, "tr_9999_zzzz")).toBeNull();
  });

  it("TRACE_ID_RE rejects traversal and malformed ids", () => {
    expect(TRACE_ID_RE.test("../evil")).toBe(false);
    expect(TRACE_ID_RE.test("foo")).toBe(false);
    expect(TRACE_ID_RE.test("tr_1234_abcd")).toBe(true);
    expect(TRACE_ID_RE.test("tr_" + "a".repeat(65))).toBe(false);
  });
});

describe("createTraceTail", () => {
  it("discovers new files from offset 0, then streams appends", () => {
    const dir = makeTracesDir();
    const tail = createTraceTail(dir);

    writeFileSync(join(dir, "tr_1000_taaa.jsonl"), START(1));
    const r1 = tail.poll();
    expect(r1.discovered.map((s) => s.traceId)).toEqual(["tr_1000_taaa"]);
    expect(r1.appended[0]!.events.map((e) => e.type)).toEqual(["task_start"]);

    appendFileSync(join(dir, "tr_1000_taaa.jsonl"), ev(2, "llm_request"));
    const r2 = tail.poll();
    expect(r2.discovered).toHaveLength(0);
    expect(r2.appended[0]!.events.map((e) => e.type)).toEqual(["llm_request"]);
  });

  it("holds back a partial trailing line until the newline arrives", () => {
    const dir = makeTracesDir();
    const tail = createTraceTail(dir);
    writeFileSync(join(dir, "tr_1000_tbbb.jsonl"), START(1));
    tail.poll();

    appendFileSync(join(dir, "tr_1000_tbbb.jsonl"), ev(2, "llm_request").slice(0, 20)); // no newline yet
    const r = tail.poll();
    expect(r.appended).toHaveLength(0); // half a JSON line — not emitted

    appendFileSync(join(dir, "tr_1000_tbbb.jsonl"), ev(2, "llm_request").slice(20));
    const r2 = tail.poll();
    expect(r2.appended[0]!.events.map((e) => e.type)).toEqual(["llm_request"]);
  });

  it("truncation resets the offset and re-streams", () => {
    const dir = makeTracesDir();
    const path = join(dir, "tr_1000_tccc.jsonl");
    const tail = createTraceTail(dir);
    writeFileSync(path, START(1) + ev(2, "llm_request"));
    tail.poll();

    writeFileSync(path, START(1)); // file shrank (recreated)
    const r = tail.poll();
    expect(r.appended[0]!.events.map((e) => e.type)).toEqual(["task_start"]);
  });

  it("marks complete on task_end and ignores later appends; deletion drops state", () => {
    const dir = makeTracesDir();
    const path = join(dir, "tr_1000_tddd.jsonl");
    const tail = createTraceTail(dir);
    writeFileSync(path, START(1) + END(2));
    const r1 = tail.poll();
    expect(r1.completed).toHaveLength(1);
    expect(r1.completed[0]!.ended).toBe(true);

    appendFileSync(path, ev(3, "messages", { added: [], total: 2 })); // post-completion junk
    const r2 = tail.poll();
    expect(r2.appended).toHaveLength(0);

    unlinkSync(path); // retention cleanup
    const r3 = tail.poll();
    expect(r3.discovered).toHaveLength(0);
    expect(r3.appended).toHaveLength(0);

    writeFileSync(path, START(1)); // reappears → fresh discovery
    expect(tail.poll().discovered).toHaveLength(1);
  });

  it("missing dir is a no-op; files discovered when the dir appears later", () => {
    const parent = mkdtempSync(join(tmpdir(), "kda-viewer-empty-"));
    dirs.push(parent);
    const dir = join(parent, "traces"); // does not exist
    const tail = createTraceTail(dir);
    expect(tail.poll()).toEqual({ discovered: [], completed: [], appended: [] });

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tr_1000_teee.jsonl"), START(1));
    expect(tail.poll().discovered).toHaveLength(1);
  });
});
