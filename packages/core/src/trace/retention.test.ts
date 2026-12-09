import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOldTraces, DEFAULT_RETENTION_DAYS } from "./retention.js";

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kda-retention-"));
  dirs.push(d);
  return d;
}

function makeTraceFile(dir: string, name: string, ageDays: number): string {
  const traces = join(dir, ".kda", "traces");
  mkdirSync(traces, { recursive: true });
  const path = join(traces, name);
  writeFileSync(path, "{}\n");
  const t = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(path, t, t);
  return path;
}

describe("cleanupOldTraces", () => {
  it("超龄删除、新文件保留、非 .jsonl 不动", () => {
    const dir = makeDir();
    const old1 = makeTraceFile(dir, "tr_old1.jsonl", DEFAULT_RETENTION_DAYS + 1);
    const old2 = makeTraceFile(dir, "tr_old2.jsonl", 30);
    const fresh = makeTraceFile(dir, "tr_fresh.jsonl", 1);
    const note = makeTraceFile(dir, "notes.txt", 30);

    const removed = cleanupOldTraces(dir);
    expect(removed).toBe(2);
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(note)).toBe(true);
  });

  it("目录不存在静默返回 0", () => {
    const dir = makeDir();
    expect(cleanupOldTraces(dir)).toBe(0);
  });

  it("可注入 now 与 maxAgeMs（严格大于才删：恰好在期内的不删）", () => {
    const dir = makeDir();
    const boundary = makeTraceFile(dir, "tr_boundary.jsonl", 6.9);
    let nowMs = Date.now();
    const removed = cleanupOldTraces(dir, {
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      now: () => nowMs,
    });
    expect(removed).toBe(0); // 6.9 天 < 7 天保留期
    expect(existsSync(boundary)).toBe(true);

    nowMs += 0.2 * 24 * 60 * 60 * 1000; // 推进后年龄 ≈ 7.1 天 > 保留期
    expect(cleanupOldTraces(dir, { maxAgeMs: 7 * 24 * 60 * 60 * 1000, now: () => nowMs })).toBe(1);
    expect(existsSync(boundary)).toBe(false);
  });
});
