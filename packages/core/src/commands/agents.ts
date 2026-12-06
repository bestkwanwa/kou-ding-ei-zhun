import chalk from "chalk";
import type { Command } from "./types.js";
import type { SubAgentRecord } from "../subagents/types.js";

const USAGE = `Usage: /agents [running]

List sub-agents spawned this session (running first, then recent completions).
Sub-agents are spawned by the model via the "agent" tool — up to 3 run concurrently,
each limited to 30 tool rounds and 60s per LLM call.`;

function statusMarker(r: SubAgentRecord): string {
  switch (r.status) {
    case "running": return chalk.yellow("[running]");
    case "completed": return chalk.green("[completed]");
    case "failed": return chalk.red("[failed]");
    case "timed_out": return chalk.magenta("[timed_out]");
  }
}

function fmtDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

function elapsedOf(r: SubAgentRecord): number {
  const end = r.finishedAt ? Date.parse(r.finishedAt) : Date.now();
  return Math.max(0, end - Date.parse(r.startedAt));
}

function renderRecord(r: SubAgentRecord): string {
  let line =
    `  ${chalk.yellow(r.id)}  ${chalk.bold(r.label)}  ${statusMarker(r)}  ` +
    `rounds ${r.rounds}  ${fmtTokens(r.tokens)} tok  ${fmtDuration(elapsedOf(r))}`;
  const detail = r.status === "running" ? `task: ${r.task}` : `result: ${r.result ?? ""}`;
  line += `\n      ${chalk.gray(detail.split("\n")[0]!.slice(0, 100))}`;
  return line;
}

export const agentsCommand: Command = {
  name: "agents",
  description: "List sub-agents spawned this session",
  usage: "/agents [running]",
  execute(args, ctx) {
    if (!ctx.agents) return "Sub-agents are not available.";
    const onlyRunning = args.trim() === "running";
    const all = ctx.agents.list();
    const records = onlyRunning ? all.filter((r) => r.status === "running") : all;
    if (records.length === 0) {
      return onlyRunning
        ? chalk.gray("No sub-agents currently running.")
        : chalk.gray('No sub-agents spawned this session. (model tool: "agent")');
    }
    const running = all.filter((r) => r.status === "running").length;
    const lines = records.map(renderRecord);
    return [`Sub-agents (${all.length} total, ${running} running):`, ...lines].join("\n");
  },
};

export { USAGE as AGENTS_USAGE };
