import { jsonSchema } from "ai";
import type { Tool } from "./types.js";
import type { SubAgentRunner } from "../subagents/runner.js";
import { SUBAGENT_TOOL_NAME } from "../subagents/types.js";

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

/**
 * 创建 spawn 工具（工厂注入惯例，同 memory.ts）。
 * flags 说明：
 * - parallelizable: 同轮多个 spawn 并发起跑（并行子 agent 的入口）；
 *   并发上限由 SubAgentRegistry 把关，超出即拒绝（不排队）。
 * - laneExempt: 不占 ToolLanes 读写道 —— spawn 协调器自身不触碰 fs，
 *   占道会与子 agent 自己的 exclusive 工具互相等待死锁（见 lanes.ts 论证）。
 * - 不标 readOnly：guest 角色默认被策略矩阵拒绝派生子 agent。
 */
export function createSubAgentTool(runner: SubAgentRunner): Tool {
  const { maxConcurrent, maxRounds, llmTimeoutMs } = runner.limits;
  return {
    name: SUBAGENT_TOOL_NAME,
    description:
      "Spawn a sub-agent that runs one self-contained task with its own tool loop and returns a final report. " +
      "Use for parallelizable independent work (e.g. searching several areas at once, researching while you code). " +
      "The sub-agent starts with NO conversation history and cannot spawn further sub-agents. " +
      `Up to ${maxConcurrent} may run concurrently; each is limited to ${maxRounds} tool rounds and ${llmTimeoutMs / 1000}s per LLM call. ` +
      "Spawned agents share your working directory and permissions.",
    parameters: jsonSchema({
      type: "object",
      properties: {
        label: {
          type: "string",
          description:
            'Short name shown in terminal output and /agents (e.g. "docs-search"). Optional.',
        },
        task: {
          type: "string",
          description:
            "Fully self-contained task instructions: goal, scope, constraints, and exactly what to report back. " +
            "The sub-agent starts with NO conversation history — include every piece of context it needs.",
        },
      },
      required: ["task"],
    }),
    parallelizable: true,
    laneExempt: true,
    maxResultLength: 20_000,
    cleanable: true,
    async execute(args, ctx) {
      const task = ((args.task as string) ?? "").trim();
      if (!task) {
        return `Error: "task" is required — describe the self-contained task for the sub-agent (it sees nothing else).`;
      }
      const label = (args.label as string | undefined)?.trim();

      // ctx.toolCallId 由 executeToolCall 注入：trace 据此把子 trace 回链到父循环的 spawn 调用
      const res = await runner.spawn({ label, task, parentToolCallId: ctx.toolCallId });
      if (!res.ok) return res.error; // 准入拒绝（并发满/深度超限），模型下一轮重试

      const elapsed = `${(res.elapsedMs / 1000).toFixed(1)}s`;
      if (res.status === "timed_out") {
        return (
          `Sub-agent "${res.label}" (${res.id}) timed out after ${llmTimeoutMs / 1000}s — ` +
          `${res.rounds} rounds, ${fmtTokens(res.tokens)} tokens (${elapsed}).\n` +
          `--- partial output ---\n${res.result}`
        );
      }
      if (res.status === "failed") {
        return (
          `Sub-agent "${res.label}" (${res.id}) failed after ${elapsed} — ` +
          `${res.rounds} rounds, ${fmtTokens(res.tokens)} tokens.\n${res.result}`
        );
      }
      return (
        `Sub-agent "${res.label}" (${res.id}) completed in ${elapsed} — ` +
        `${res.rounds} rounds, ${fmtTokens(res.tokens)} tokens.\n` +
        `--- final report ---\n${res.result}`
      );
    },
  };
}
