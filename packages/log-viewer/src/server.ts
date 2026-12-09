import { createServer, type Server, type ServerResponse, type IncomingMessage } from "node:http";
import { readFileSync, statSync, openSync, readSync, closeSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { parseLog } from "./parser.js";
import { TRACE_ID_RE, createTraceTail, listTraceSummaries, readTraceEvents } from "./traces.js";

const POLL_INTERVAL_MS = 1000;
const PING_INTERVAL_MS = 30_000;

export interface ServerOptions {
  logPath: string;
  tracesDir: string;
  port: number;
}

// Extra static assets served from public/ (whitelist — no generic static serving)
const STATIC_FILES: Record<string, string> = {
  "/traces.js": "text/javascript; charset=utf-8",
  "/traces.css": "text/css; charset=utf-8",
};

export function startServer(opts: ServerOptions): Server {
  const { logPath, tracesDir, port } = opts;
  const sseClients = new Set<ServerResponse>();
  const traceTail = createTraceTail(tracesDir);
  let lastSize = existsSync(logPath) ? statSync(logPath).size : 0;

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const publicDir = resolve(__dirname, "..", "public");
  const htmlPath = resolve(publicDir, "index.html");

  const broadcast = (obj: unknown) => {
    const data = `data: ${JSON.stringify(obj)}\n\n`;
    for (const client of sseClients) client.write(data);
  };

  // Poll both data sources and push to SSE clients.
  // Every message is a JSON envelope {source: "log" | "trace-list" | "trace", ...}
  // on the default channel — one handler client-side, no named-event drops.
  setInterval(() => {
    try {
      if (existsSync(logPath)) {
        const stat = statSync(logPath);

        // Handle log truncation (file got smaller — log was cleared/recreated)
        if (stat.size < lastSize) {
          lastSize = 0;
        }
        if (stat.size > lastSize) {
          const fd = openSync(logPath, "r");
          const buf = Buffer.alloc(stat.size - lastSize);
          readSync(fd, buf, 0, buf.length, lastSize);
          closeSync(fd);
          lastSize = stat.size;

          for (const entry of parseLog(buf.toString("utf-8"))) {
            broadcast({ source: "log", entry });
          }
        }
      }
    } catch {
      // fs races (file replaced mid-read) — next tick retries
    }

    try {
      const r = traceTail.poll();
      for (const summary of r.discovered) broadcast({ source: "trace-list", summary });
      for (const summary of r.completed) broadcast({ source: "trace-list", summary });
      for (const batch of r.appended) {
        broadcast({ source: "trace", traceId: batch.traceId, events: batch.events });
      }
    } catch {
      // traces dir races — next tick retries
    }
  }, POLL_INTERVAL_MS);

  // Keep-alive comment line: proxies drop idle SSE connections; EventSource ignores comments
  setInterval(() => {
    for (const client of sseClients) client.write(": ping\n\n");
  }, PING_INTERVAL_MS);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);

    if (url.pathname === "/") {
      try {
        const html = readFileSync(htmlPath, "utf-8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch {
        res.writeHead(404);
        res.end("index.html not found");
      }
      return;
    }

    if (url.pathname === "/api/logs") {
      try {
        const content = existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
        const entries = parseLog(content);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(entries));
      } catch {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("[]");
      }
      return;
    }

    if (url.pathname === "/api/traces") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(listTraceSummaries(tracesDir)));
      return;
    }

    if (url.pathname.startsWith("/api/traces/")) {
      const traceId = decodeURIComponent(url.pathname.slice("/api/traces/".length));
      if (!TRACE_ID_RE.test(traceId)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("invalid trace id");
        return;
      }
      const events = readTraceEvents(tracesDir, traceId);
      if (events === null) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("trace not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(events));
      return;
    }

    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    const staticType = STATIC_FILES[url.pathname];
    if (staticType) {
      try {
        const content = readFileSync(resolve(publicDir, `.${url.pathname}`), "utf-8");
        res.writeHead(200, { "Content-Type": staticType });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end("not found");
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  server.listen(port, () => {
    console.log(`kda log viewer → http://localhost:${port}`);
    console.log(`watching: ${logPath}`);
    console.log(`traces:   ${tracesDir}`);
  });

  return server;
}
