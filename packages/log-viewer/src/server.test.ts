import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { startServer } from "./server.js";

let dirs: string[] = [];
let servers: Server[] = [];

afterEach(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  servers = [];
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function boot(): Promise<{ server: Server; base: string; tracesDir: string; logPath: string }> {
  const d = mkdtempSync(join(tmpdir(), "kda-viewer-server-"));
  dirs.push(d);
  mkdirSync(join(d, ".kda", "logs"), { recursive: true });
  const tracesDir = join(d, ".kda", "traces");
  mkdirSync(tracesDir, { recursive: true });
  const logPath = join(d, ".kda", "logs", "debug.log");
  writeFileSync(logPath, "");

  const server = startServer({ logPath, tracesDir, port: 0 });
  servers.push(server);
  return new Promise((resolve) => {
    server.on("listening", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, base: `http://127.0.0.1:${port}`, tracesDir, logPath });
    });
  });
}

describe("startServer routes", () => {
  it("GET /api/traces lists summaries", async () => {
    const { base, tracesDir } = await boot();
    writeFileSync(join(tracesDir, "tr_1000_saaa.jsonl"),
      `${JSON.stringify({ ts: "2026-12-08T10:00:00Z", seq: 1, traceId: "tr_1000_saaa", type: "task_start", kind: "terminal", input: "hi" })}\n`);
    const res = await fetch(`${base}/api/traces`);
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ traceId: "tr_1000_saaa", kind: "terminal", ended: false });
  });

  it("GET /api/traces/:id — 200 / 400 (traversal) / 404 (missing)", async () => {
    const { base, tracesDir } = await boot();
    writeFileSync(join(tracesDir, "tr_1000_sbbb.jsonl"),
      `${JSON.stringify({ ts: "t", seq: 1, traceId: "tr_1000_sbbb", type: "task_start", kind: "cron", input: "x" })}\n`);

    const ok = await fetch(`${base}/api/traces/tr_1000_sbbb`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as unknown[]).length).toBe(1);

    expect((await fetch(`${base}/api/traces/${encodeURIComponent("../evil")}`)).status).toBe(400);
    expect((await fetch(`${base}/api/traces/foo`)).status).toBe(400);
    expect((await fetch(`${base}/api/traces/tr_9999_missing`)).status).toBe(404);
  });

  it("serves index.html and the whitelisted static assets", async () => {
    const { base } = await boot();
    const html = await fetch(`${base}/`);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("kda log viewer");

    const js = await fetch(`${base}/traces.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");

    const css = await fetch(`${base}/traces.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    expect((await fetch(`${base}/../etc/passwd`)).status).toBe(404);
  });

  it("GET /api/logs still works (legacy log view regression)", async () => {
    const { base, logPath } = await boot();
    writeFileSync(logPath, `[2026-12-08T10:00:00.000Z] [loop] iteration=0\n`);
    const res = await fetch(`${base}/api/logs`);
    expect(res.status).toBe(200);
    const entries = (await res.json()) as Array<Record<string, unknown>>;
    expect(entries[0]).toMatchObject({ category: "loop" });
    // trailing newline is pre-existing parser behavior (continuation of the final empty line)
    expect(String(entries[0].message).startsWith("iteration=0")).toBe(true);
  });
});
