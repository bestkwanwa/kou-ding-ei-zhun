import {
  existsSync,
  readdirSync,
  statSync,
  readFileSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { basename, join } from "node:path";

// Trace file access for the viewer. The kda agent writes one JSONL file per
// task to <cwd>/.kda/traces/<traceId>.jsonl; each line is an envelope
// {ts, seq, traceId, parentTraceId?, type, ...payload}. Shapes are kept loose
// on purpose: the viewer must tolerate payload drift across kda versions
// (it does NOT import @kda/core — the package stays zero-dependency).

/** Loose envelope shape; payload fields ride along as extra keys. */
export type TraceEvent = Record<string, unknown> & {
  ts: string;
  seq: number;
  traceId: string;
  type: string;
};

export interface TraceSummary {
  traceId: string;
  kind: string;
  label?: string;
  inputPreview: string;
  sessionId?: string;
  parentTraceId?: string;
  startedTs?: string;
  ended: boolean;
  reason?: string;
  rounds?: number;
  totalTokens?: number;
  durationMs?: number;
  size: number;
  mtimeMs: number;
}

/** traceId format emitted by kda (tr_<epochms>_<hex>); also the path-traversal guard. */
export const TRACE_ID_RE = /^tr_[a-z0-9_]{1,64}$/;

const TAIL_CHUNK = 64 * 1024;

function readRange(path: string, start: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, start);
    return buf;
  } finally {
    closeSync(fd);
  }
}

function parseLine(line: string): TraceEvent | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as TraceEvent;
  } catch {
    return null;
  }
}

function inputPreview(input: unknown): string {
  const s = typeof input === "string" ? input : JSON.stringify(input);
  return (s ?? "").replace(/\s+/g, " ").slice(0, 120);
}

/**
 * Summary for one trace file without a full read: statSync + first line
 * (task_start) + last 64 KiB scanned for the task_end event.
 * Returns null when the file vanishes mid-scan (retention cleanup).
 */
function summarizeFile(path: string): TraceSummary | null {
  const traceId = basename(path, ".jsonl");
  try {
    const stat = statSync(path);

    // head: first 64 KiB (bytes) — carries task_start; for small files it is the whole file
    const head = readRange(path, 0, Math.min(stat.size, TAIL_CHUNK)).toString("utf-8");
    const first = parseLine(head.split("\n")[0] ?? "");

    // text scanned for task_end: the head for small files, the last 64 KiB for large ones
    // (chunk may begin mid-line — drop the fragment before the first newline)
    let scanText = head;
    if (stat.size > TAIL_CHUNK) {
      const tail = readRange(path, stat.size - TAIL_CHUNK, TAIL_CHUNK).toString("utf-8");
      scanText = tail.slice(tail.indexOf("\n") + 1);
    }

    let end: TraceEvent | null = null;
    for (const line of scanText.split("\n")) {
      const ev = parseLine(line);
      if (ev && ev.type === "task_end") end = ev;
    }

    const summary: TraceSummary = {
      traceId,
      kind: typeof first?.kind === "string" ? first.kind : "unknown",
      inputPreview: first ? inputPreview(first.input) : "",
      ended: end !== null,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    if (first) {
      if (typeof first.label === "string") summary.label = first.label;
      if (typeof first.sessionId === "string") summary.sessionId = first.sessionId;
      if (typeof first.parentTraceId === "string") summary.parentTraceId = first.parentTraceId;
      if (typeof first.ts === "string") summary.startedTs = first.ts;
    }
    if (end) {
      if (typeof end.reason === "string") summary.reason = end.reason;
      if (typeof end.rounds === "number") summary.rounds = end.rounds;
      if (typeof end.totalTokens === "number") summary.totalTokens = end.totalTokens;
      if (typeof end.durationMs === "number") summary.durationMs = end.durationMs;
    }
    return summary;
  } catch {
    return null;
  }
}

/** All trace summaries, newest first (traceId embeds epochms, so lexicographic = chronological). */
export function listTraceSummaries(tracesDir: string): TraceSummary[] {
  if (!existsSync(tracesDir)) return [];
  const summaries: TraceSummary[] = [];
  for (const name of readdirSync(tracesDir)) {
    if (!name.endsWith(".jsonl")) continue;
    const s = summarizeFile(join(tracesDir, name));
    if (s) summaries.push(s);
  }
  return summaries.sort((a, b) => (a.traceId < b.traceId ? 1 : -1));
}

/**
 * Full event list for one trace. Returns null when the file is missing.
 * (Caller rejects ids failing TRACE_ID_RE before calling.)
 */
export function readTraceEvents(tracesDir: string, traceId: string): TraceEvent[] | null {
  const path = join(tracesDir, `${traceId}.jsonl`);
  if (!existsSync(path)) return null;
  const events: TraceEvent[] = [];
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const ev = parseLine(line);
    if (ev) events.push(ev);
  }
  return events;
}

export interface TraceTailResult {
  /** Files discovered this tick (streamed from offset 0 in `appended` too). */
  discovered: TraceSummary[];
  /** Files whose task_end was first observed this tick. */
  completed: TraceSummary[];
  /** New complete lines per file (batched). */
  appended: Array<{ traceId: string; events: TraceEvent[] }>;
}

interface TailState {
  offset: number;
  complete: boolean;
  /** Trailing bytes without a newline yet — appendFileSync can be caught mid-line by the poll. */
  remainder: string;
}

/**
 * Stateful directory scanner for live tailing. Call poll() on an interval;
 * it diffs readdirSync against known files and reads byte-range deltas,
 * mirroring the debug.log poller's truncation semantics per file.
 */
export function createTraceTail(tracesDir: string): { poll(): TraceTailResult } {
  const state = new Map<string, TailState>();

  return {
    poll(): TraceTailResult {
      const discovered: TraceSummary[] = [];
      const completed: TraceSummary[] = [];
      const appended: TraceTailResult["appended"] = [];

      if (!existsSync(tracesDir)) {
        state.clear(); // dir gone: drop offsets so files re-stream if it reappears
        return { discovered, completed, appended };
      }

      const names = readdirSync(tracesDir).filter((n) => n.endsWith(".jsonl"));
      const present = new Set(names.map((n) => basename(n, ".jsonl")));

      // New files → start streaming from the beginning
      for (const name of names) {
        const traceId = basename(name, ".jsonl");
        if (state.has(traceId)) continue;
        const summary = summarizeFile(join(tracesDir, name));
        if (!summary) continue;
        state.set(traceId, { offset: 0, complete: false, remainder: "" });
        discovered.push(summary);
      }

      // Deleted files (retention cleanup) → drop state, no event (client resyncs on refetch)
      for (const traceId of [...state.keys()]) {
        if (!present.has(traceId)) state.delete(traceId);
      }

      for (const name of names) {
        const traceId = basename(name, ".jsonl");
        const st = state.get(traceId);
        if (!st || st.complete) continue;
        try {
          const path = join(tracesDir, name);
          const stat = statSync(path);
          if (stat.size < st.offset) {
            st.offset = 0;
            st.remainder = "";
          }
          if (stat.size <= st.offset && st.remainder === "") continue;

          const delta = stat.size > st.offset
            ? readRange(path, st.offset, stat.size - st.offset).toString("utf-8")
            : "";
          st.offset = stat.size;

          const lines = (st.remainder + delta).split("\n");
          st.remainder = lines.pop() ?? ""; // hold back the trailing partial line
          const events: TraceEvent[] = [];
          for (const line of lines) {
            const ev = parseLine(line);
            if (ev) events.push(ev);
          }

          if (events.some((e) => e.type === "task_end")) {
            st.complete = true; // stop statting; later appends are ignored
            const summary = summarizeFile(path);
            if (summary) completed.push(summary);
          }
          if (events.length > 0) appended.push({ traceId, events });
        } catch {
          // vanished mid-poll; the deletion sweep handles it next tick
        }
      }

      return { discovered, completed, appended };
    },
  };
}
