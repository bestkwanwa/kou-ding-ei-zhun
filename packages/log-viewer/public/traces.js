/* Traces view for the kda log viewer.
 * Loaded by index.html before the inline script; communicates through
 * window.traces* hooks (init / onSSE / onSearch / switchView / refresh).
 * Holds only the selected trace's events in memory; the sidebar keeps summaries. */
(() => {
  "use strict";

  // --- state ---
  let traceList = [];        // TraceSummary[]
  let selectedId = null;
  let selectedEvents = [];   // TraceEvent[] of the selected trace only
  let navStack = [];         // previously viewed traceIds (parent/child navigation)
  let expandedSeq = null;    // one expanded event at a time (bounds DOM)
  let searchTerm = "";
  let initialized = false;

  const els = {
    list: document.getElementById("traceList"),
    area: document.getElementById("traceArea"),
    head: document.getElementById("traceHead"),
    timeline: document.getElementById("timeline"),
    autoscroll: document.getElementById("autoscroll"),
  };

  const TRACE_COLORS = {
    task_start: "#7aa2f7",
    task_end: "#9ece6a",
    dispatch: "#bb9af7",
    messages: "#565f89",
    llm_request: "#e0af68",
    llm_response: "#9d7cd8",
    llm_error: "#f7768e",
    compression: "#e0af68",
    tool_start: "#7dcfff",
    tool_end: "#7dcfff",
    subagent_spawn: "#ff9e64",
    subagent_end: "#ff9e64",
    cron_fire: "#73daca",
    cron_complete: "#73daca",
    channel_inbound: "#94e2d5",
    channel_reply: "#94e2d5",
  };
  const KIND_COLORS = {
    terminal: "#7aa2f7",
    channel: "#94e2d5",
    cron: "#73daca",
    subagent: "#ff9e64",
    unknown: "#565f89",
  };
  const ROLE_COLORS = {
    user: "#7aa2f7",
    assistant: "#9d7cd8",
    tool: "#7dcfff",
    system: "#565f89",
  };

  const TEXT_LIMIT = 10_000;
  const STALE_MS = 5 * 60 * 1000;

  function esc(s) {
    return String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function clip(s, n) {
    s = String(s ?? "");
    return s.length > n ? s.slice(0, n) + "…" : s;
  }
  function fmtMs(ms) {
    if (ms == null) return "";
    return ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
  }
  function fmtTokens(n) {
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  }

  // --- one-line summaries ---
  function summaryLine(ev) {
    switch (ev.type) {
      case "task_start":
        return `${ev.kind ?? "?"}${ev.label ? ` · ${clip(ev.label, 50)}` : ""} — ${clip(previewInput(ev.input), 100)}`;
      case "task_end":
        return [
          ev.reason ?? "?",
          ev.rounds != null ? `${ev.rounds} rounds` : "",
          ev.totalTokens != null ? `${fmtTokens(ev.totalTokens)} tok` : "",
          ev.durationMs != null ? fmtMs(ev.durationMs) : "",
        ].filter(Boolean).join(" · ");
      case "dispatch":
        return `${ev.outcome}: ${clip(ev.input, 90)}${ev.command ? ` (${ev.command})` : ""}`;
      case "messages":
        return `+${(ev.added ?? []).length} msgs (total ${ev.total ?? "?"})`;
      case "llm_request":
        return `r${ev.round} a${ev.attempt} → ${ev.model}`;
      case "llm_response":
        return `${fmtMs(ev.latencyMs)} · ${fmtTokens(ev.usage?.totalTokens ?? 0)} tok · ${ev.finishReason ?? "?"}${ev.text ? ` — ${clip(ev.text, 60)}` : ""}${ev.timedOut ? " [timeout]" : ""}`;
      case "llm_error":
        return `${ev.statusCode ?? "err"}: ${clip(ev.message, 100)}`;
      case "compression":
        return `−${ev.compressedCount} msgs → ${ev.summaryChars}c summary`;
      case "tool_start":
        return `${ev.toolName} ${clip(JSON.stringify(ev.args ?? {}), 80)}`;
      case "tool_end":
        return `${ev.toolName}${ev.summary ? `(${ev.summary})` : ""} · ${fmtMs(ev.latencyMs)}${ev.isError ? " ✗" : ""}`;
      case "subagent_spawn":
        return `→ ${ev.label}: ${clip(ev.task, 80)}`;
      case "subagent_end":
        return `${ev.status} · ${ev.rounds} rounds · ${fmtTokens(ev.tokens ?? 0)} tok · ${fmtMs(ev.elapsedMs)}`;
      case "cron_fire":
        return `${ev.name ?? ev.taskId} (${ev.kind}): ${clip(ev.payload, 70)}`;
      case "cron_complete":
        return ev.ok ? `ok: ${clip(ev.output, 80)}` : `failed: ${clip(ev.error, 80)}`;
      case "channel_inbound":
        return `${ev.sender} @${ev.channel}: ${clip(ev.text, 80)}`;
      case "channel_reply":
        return `→ ${ev.channel}: ${clip(ev.text, 80)}`;
      default:
        return clip(JSON.stringify(ev), 100);
    }
  }
  function previewInput(input) {
    const s = typeof input === "string" ? input : JSON.stringify(input);
    return (s ?? "").replace(/\s+/g, " ");
  }

  // --- detail bodies ---
  function chip(label, value, err) {
    return `<span class="chip${err ? " err" : ""}">${esc(label)}: ${esc(value)}</span>`;
  }
  function kvRow(k, v) {
    return `<div class="kv"><b>${esc(k)}:</b> ${esc(typeof v === "object" ? JSON.stringify(v) : String(v))}</div>`;
  }
  function rawJson(ev) {
    return `<details class="raw-json"><summary>raw JSON</summary><pre>${esc(JSON.stringify(ev, null, 2))}</pre></details>`;
  }
  function linkTrace(traceId, label) {
    return `<a class="ev-link" data-trace="${esc(traceId)}">${esc(label ?? traceId)}</a>`;
  }

  /** Chat bubbles for messages.added[] (AI SDK ModelMessage shape). */
  function bubbles(added) {
    if (!Array.isArray(added)) return "";
    return added.map((m) => {
      const roleColor = ROLE_COLORS[m.role] || "#a9b1d6";
      let body;
      if (typeof m.content === "string") {
        body = `<div class="body">${esc(clip(m.content, TEXT_LIMIT))}</div>`;
      } else if (Array.isArray(m.content)) {
        body = m.content.map((part) => {
          if (part.type === "text") {
            return `<div class="body">${esc(clip(part.text ?? "", TEXT_LIMIT))}</div>`;
          }
          if (part.type === "tool-call") {
            return `<div class="part">⚙ ${esc(part.toolName)}(${esc(part.toolCallId ?? "")}) ${esc(clip(JSON.stringify(part.input ?? {}), 300))}</div>`;
          }
          if (part.type === "tool-result") {
            const value = part.output?.type === "text" ? part.output.value : JSON.stringify(part.output);
            return `<div class="part">✓ ${esc(part.toolName)}: ${esc(clip(value ?? "", 2000))}</div>`;
          }
          return `<div class="part">[${esc(part.type ?? "part")}]</div>`;
        }).join("");
      } else {
        body = `<div class="body">${esc(clip(JSON.stringify(m.content), 2000))}</div>`;
      }
      return `<div class="bubble"><span class="role" style="color:${roleColor}">${esc(m.role ?? "?")}</span>${body}</div>`;
    }).join("");
  }

  function detailBody(ev) {
    const out = [];
    switch (ev.type) {
      case "task_start":
        out.push(`<div class="chips">${chip("kind", ev.kind)}${ev.sessionId ? chip("session", ev.sessionId) : ""}</div>`);
        if (ev.label) out.push(kvRow("label", ev.label));
        if (ev.actor) out.push(kvRow("actor", `${ev.actor.role} / ${ev.actor.source}`));
        out.push(`<div class="out-pre">${esc(clip(previewInput(ev.input), TEXT_LIMIT))}</div>`);
        break;
      case "messages":
        out.push(bubbles(ev.added));
        break;
      case "llm_request":
        out.push(`<div class="chips">${chip("model", ev.model)}${chip("provider", ev.provider)}${chip("msgs", ev.messageCount)}${chip("system", `${ev.systemPromptChars}c`)}</div>`);
        out.push(`<div class="kv"><b>tools:</b> ${esc((ev.toolNames ?? []).join(", ") || "—")}</div>`);
        break;
      case "llm_response": {
        const u = ev.usage ?? {};
        out.push(`<div class="chips">${chip("latency", fmtMs(ev.latencyMs))}${chip("in", u.inputTokens ?? "?")}${chip("out", u.outputTokens ?? "?")}${chip("total", fmtTokens(u.totalTokens ?? 0))}${chip("finish", ev.finishReason ?? "?")}${ev.timedOut ? chip("timedOut", "true", true) : ""}</div>`);
        if (ev.text) out.push(`<div class="out-pre">${esc(clip(ev.text, TEXT_LIMIT))}</div>`);
        for (const tc of ev.toolCalls ?? []) {
          out.push(`<div class="kv"><b>call:</b> ${esc(tc.toolName)}(${esc(tc.toolCallId)}) ${esc(clip(JSON.stringify(tc.input ?? {}), 500))}</div>`);
        }
        break;
      }
      case "llm_error":
        out.push(`<div class="err-block">${esc(ev.statusCode ? `HTTP ${ev.statusCode}: ` : "")}${esc(ev.message ?? "")}</div>`);
        break;
      case "compression":
        out.push(kvRow("compressed", `${ev.compressedCount} msgs`));
        out.push(`<div class="out-pre">${esc(clip(ev.summary ?? "", TEXT_LIMIT))}</div>`);
        break;
      case "tool_start":
        out.push(`<div class="out-pre">${esc(clip(JSON.stringify(ev.args ?? {}, null, 2), TEXT_LIMIT))}</div>`);
        break;
      case "tool_end": {
        const sec = ev.security ? chip(`security ${ev.security.action}`, ev.security.reason, ev.security.action === "deny") : "";
        out.push(`<div class="chips">${chip("latency", fmtMs(ev.latencyMs))}${ev.lane ? chip("lane", ev.lane) : ""}${sec}</div>`);
        out.push(`<div class="out-pre${ev.isError ? " is-err" : ""}">${esc(clip(ev.output ?? "", TEXT_LIMIT))}</div>`);
        if (ev.childTraceId) out.push(`<div class="kv"><b>child trace:</b> ${linkTrace(ev.childTraceId)}</div>`);
        break;
      }
      case "subagent_spawn":
        out.push(kvRow("subagent", ev.subagentId));
        out.push(`<div class="out-pre">${esc(clip(ev.task ?? "", TEXT_LIMIT))}</div>`);
        if (ev.childTraceId) out.push(`<div class="kv"><b>child trace:</b> ${linkTrace(ev.childTraceId)}</div>`);
        break;
      case "subagent_end":
        out.push(`<div class="chips">${chip("status", ev.status)}${chip("rounds", ev.rounds)}${chip("tokens", fmtTokens(ev.tokens ?? 0))}${chip("elapsed", fmtMs(ev.elapsedMs))}</div>`);
        if (ev.childTraceId) out.push(`<div class="kv"><b>child trace:</b> ${linkTrace(ev.childTraceId)}</div>`);
        break;
      case "task_end":
        if (ev.error) out.push(`<div class="err-block">${esc(ev.error)}</div>`);
        out.push(kvRow("reason", ev.reason));
        out.push(rawJson(ev));
        return out.join("");
      default:
        // uniform fallback for dispatch / cron_* / channel_* / unknown future types
        break;
    }
    out.push(rawJson(ev));
    return out.join("");
  }

  // --- sidebar list ---
  function renderList() {
    if (!els.list) return;
    const knownIds = new Set(traceList.map((s) => s.traceId));
    const html = traceList.map((s) => {
      const isChild = s.parentTraceId && knownIds.has(s.parentTraceId);
      const stale = !s.ended && Date.now() - s.mtimeMs > STALE_MS;
      const row2 = s.ended
        ? `<span>${esc(s.reason ?? "done")}${s.totalTokens != null ? ` · ${fmtTokens(s.totalTokens)}t` : ""}${s.durationMs != null ? ` · ${fmtMs(s.durationMs)}` : ""}</span>`
        : `<span class="dot"></span><span>${stale ? "stale" : "running"} · ${startedAt(s)}</span>`;
      return `<div class="trace-item${isChild ? " child" : ""}${stale ? " stale" : ""}${s.traceId === selectedId ? " selected" : ""}" data-trace="${esc(s.traceId)}">
        <div class="row1">
          <span class="kind" style="background:${KIND_COLORS[s.kind] || KIND_COLORS.unknown}22;color:${KIND_COLORS[s.kind] || KIND_COLORS.unknown}">${esc(s.kind)}</span>
          <span class="tlabel">${esc(clip(s.label || previewInput(s.inputPreview), 26))}</span>
        </div>
        <div class="row2">${row2}</div>
      </div>`;
    }).join("");
    els.list.innerHTML = html || '<div class="empty">No traces yet</div>';
  }
  function startedAt(s) {
    if (!s.startedTs) return "";
    return s.startedTs.split("T")[1]?.replace("Z", "").slice(0, 8) ?? "";
  }

  // --- timeline ---
  function eventMatches(ev) {
    return !searchTerm || JSON.stringify(ev).toLowerCase().includes(searchTerm);
  }
  function renderTimeline() {
    if (!els.timeline) return;
    const visible = selectedEvents.filter(eventMatches);
    if (visible.length === 0) {
      els.timeline.innerHTML = `<div class="empty">${selectedId ? "No matching events" : ""}</div>`;
      renderHead();
      return;
    }
    els.timeline.innerHTML = visible.map((ev) => {
      const color = evColor(ev);
      const ts = String(ev.ts ?? "").split("T")[1]?.replace("Z", "") ?? "";
      const row = `<div class="ev" data-seq="${ev.seq}">
        <div class="row1">
          <span class="seq">${ev.seq}</span>
          <span class="type" style="background:${color}22;color:${color}">${esc(ev.type)}</span>
          <span class="sum">${esc(summaryLine(ev))}</span>
          <span class="ts">${esc(ts)}</span>
        </div>
      </div>`;
      return expandedSeq === ev.seq
        ? row + `<div class="ev-detail">${detailBody(ev)}</div>`
        : row;
    }).join("");
    renderHead();
  }
  function evColor(ev) {
    if (ev.type === "task_end" || ev.type === "llm_error") return "#f7768e";
    if (ev.type === "tool_end" && ev.isError) return "#f7768e";
    if (ev.type === "cron_complete" && ev.ok === false) return "#f7768e";
    return TRACE_COLORS[ev.type] || "#a9b1d6";
  }
  function renderHead() {
    if (!els.head) return;
    const s = traceList.find((x) => x.traceId === selectedId);
    const back = s?.parentTraceId
      ? `${linkTrace(s.parentTraceId, "↑ parent")} · `
      : navStack.length > 0 ? `<a class="ev-link" data-trace="${esc(navStack[navStack.length - 1])}">↑ back</a> · `
      : "";
    const meta = s
      ? `${s.kind}${s.ended ? ` · ${s.reason}` : " · running"} · ${selectedEvents.length} events`
      : "select a trace";
    els.head.innerHTML = `<span>${back}</span><span class="tid">${esc(selectedId ?? "—")}</span><span class="meta">${esc(meta)}</span>`;
  }

  // --- actions ---
  async function openTrace(traceId, pushNav = true) {
    if (!traceId) return;
    if (pushNav && selectedId && selectedId !== traceId) navStack.push(selectedId);
    try {
      const res = await fetch(`/api/traces/${encodeURIComponent(traceId)}`);
      if (!res.ok) return;
      selectedEvents = await res.json();
    } catch {
      return;
    }
    selectedId = traceId;
    expandedSeq = null;
    renderList();
    renderTimeline();
    if (els.autoscroll?.checked && els.timeline) els.timeline.scrollTop = 0;
  }

  function upsertSummary(summary) {
    const i = traceList.findIndex((s) => s.traceId === summary.traceId);
    if (i >= 0) traceList[i] = summary;
    else traceList.push(summary);
    traceList.sort((a, b) => (a.traceId < b.traceId ? 1 : -1));
    renderList();
    if (selectedId) renderHead();
  }

  // --- public hooks ---
  function onSSE(msg) {
    if (msg.source === "trace-list") {
      upsertSummary(msg.summary);
      return;
    }
    if (msg.source === "trace" && msg.traceId === selectedId && Array.isArray(msg.events)) {
      const lastSeq = selectedEvents.length > 0 ? selectedEvents[selectedEvents.length - 1].seq : 0;
      const fresh = msg.events.filter((e) => e.seq > lastSeq); // dedupe after server truncation reset
      if (fresh.length === 0) return;
      const wasAtBottom = els.timeline
        && els.timeline.scrollTop + els.timeline.clientHeight >= els.timeline.scrollHeight - 30;
      selectedEvents.push(...fresh);
      if (selectedId === msg.traceId && expandedSeq == null) {
        // incremental append when no detail is open (a full rerender would close it)
        const html = fresh.filter(eventMatches).map((ev) => {
          const color = evColor(ev);
          const ts = String(ev.ts ?? "").split("T")[1]?.replace("Z", "") ?? "";
          return `<div class="ev" data-seq="${ev.seq}"><div class="row1">
            <span class="seq">${ev.seq}</span>
            <span class="type" style="background:${color}22;color:${color}">${esc(ev.type)}</span>
            <span class="sum">${esc(summaryLine(ev))}</span>
            <span class="ts">${esc(ts)}</span>
          </div></div>`;
        }).join("");
        if (html) {
          const emptyEl = els.timeline.querySelector(".empty");
          if (emptyEl) emptyEl.remove();
          els.timeline.insertAdjacentHTML("beforeend", html);
        }
      } else {
        renderTimeline();
      }
      if (els.autoscroll?.checked && wasAtBottom && els.timeline) {
        els.timeline.scrollTop = els.timeline.scrollHeight;
      }
      renderHead();
    }
  }

  function onSearch(term) {
    searchTerm = term;
    renderTimeline();
  }

  function switchView(active) {
    if (active && !initialized) {
      initialized = true;
      refresh();
    }
  }

  async function refresh() {
    try {
      const res = await fetch("/api/traces");
      if (res.ok) traceList = await res.json();
    } catch {
      // server unreachable; SSE reconnect will call refresh again
    }
    renderList();
    if (selectedId) {
      const stillThere = traceList.some((s) => s.traceId === selectedId);
      if (stillThere) await openTrace(selectedId, false);
      else { selectedId = null; selectedEvents = []; navStack = []; renderTimeline(); }
    }
  }

  // --- event delegation (list rows, timeline rows, trace links) ---
  els.list?.addEventListener("click", (e) => {
    const item = e.target.closest("[data-trace]");
    if (item) openTrace(item.dataset.trace);
  });
  els.timeline?.addEventListener("click", (e) => {
    const link = e.target.closest("a.ev-link[data-trace]");
    if (link) {
      e.stopPropagation();
      openTrace(link.dataset.trace);
      return;
    }
    const row = e.target.closest(".ev[data-seq]");
    if (row) {
      const seq = Number(row.dataset.seq);
      expandedSeq = expandedSeq === seq ? null : seq;
      renderTimeline();
    }
  });

  window.tracesInit = refresh;
  window.tracesOnSSE = onSSE;
  window.tracesOnSearch = onSearch;
  window.tracesSwitchView = switchView;
  window.tracesRefresh = refresh;
})();
