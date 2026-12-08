import { describe, expect, it } from "vitest";
import { createSubAgentTool } from "./subagent.js";
import { SUBAGENT_TOOL_NAME } from "../subagents/types.js";
import { SubAgentRegistry } from "../subagents/registry.js";
import type { SubAgentRunner } from "../subagents/runner.js";
import type { CommandContext } from "../commands/types.js";

/** 假 runner：按脚本回放 spawn 结果（工具层只关心格式化）；limits 取默认值 */
function fakeRunner(
  result:
    | { kind: "ok"; status: "completed" | "failed" | "timed_out"; result: string; rounds: number; tokens: number; elapsedMs: number }
    | { kind: "reject"; error: string },
): SubAgentRunner {
  return {
    async spawn() {
      if (result.kind === "reject") return { ok: false, error: result.error };
      return {
        ok: true,
        id: "sa_1733201234_a1b2",
        label: "docs-search",
        status: result.status,
        result: result.result,
        rounds: result.rounds,
        tokens: result.tokens,
        elapsedMs: result.elapsedMs,
      };
    },
    list: () => [],
    limits: new SubAgentRegistry().limits,
  };
}

describe("createSubAgentTool", () => {
  it("工具名与 flags：并行 + 不占道 + 非 readOnly", () => {
    const tool = createSubAgentTool(fakeRunner({ kind: "ok", status: "completed", result: "r", rounds: 1, tokens: 10, elapsedMs: 1000 }));
    expect(tool.name).toBe(SUBAGENT_TOOL_NAME);
    expect(tool.parallelizable).toBe(true);
    expect(tool.laneExempt).toBe(true);
    expect(tool.readOnly).toBeFalsy();
  });

  it("缺 task 参数：返回 Error 提示", async () => {
    const tool = createSubAgentTool(fakeRunner({ kind: "ok", status: "completed", result: "r", rounds: 1, tokens: 1, elapsedMs: 1 }));
    const out = await tool.execute({}, { cwd: "/tmp" });
    expect(out).toMatch(/^Error: "task" is required/);
  });

  it("完成：头部带 label/id/rounds/tokens，正文带 final report", async () => {
    const tool = createSubAgentTool(fakeRunner({
      kind: "ok", status: "completed", result: "Found 12 usages", rounds: 9, tokens: 45_100, elapsedMs: 23_400,
    }));
    const out = await tool.execute({ task: "audit grep usage" }, { cwd: "/tmp" });
    expect(out).toContain('Sub-agent "docs-search" (sa_1733201234_a1b2) completed in 23.4s');
    expect(out).toContain("9 rounds");
    expect(out).toContain("45.1k tokens");
    expect(out).toContain("--- final report ---");
    expect(out).toContain("Found 12 usages");
  });

  it("超时：标注 timed out 与 partial output", async () => {
    const tool = createSubAgentTool(fakeRunner({
      kind: "ok", status: "timed_out", result: "partial findings...", rounds: 2, tokens: 8_000, elapsedMs: 60_000,
    }));
    const out = await tool.execute({ task: "t" }, { cwd: "/tmp" });
    expect(out).toContain("timed out after 60s");
    expect(out).toContain("--- partial output ---");
    expect(out).toContain("partial findings...");
  });

  it("准入被拒：原样返回 Error 字符串（isError 语义）", async () => {
    const tool = createSubAgentTool(fakeRunner({
      kind: "reject", error: "Error: 3 sub-agents already running (max 3). Wait for the current ones to finish before spawning another.",
    }));
    const out = await tool.execute({ task: "t" }, { cwd: "/tmp" });
    expect(out).toMatch(/^Error: 3 sub-agents already running/);
  });

  it("不进 CommandContext 类型即无副作用（占位：确保无循环依赖可 import）", () => {
    expect(typeof createSubAgentTool).toBe("function");
    const ctx: Partial<CommandContext> = {};
    expect(ctx.agents).toBeUndefined();
  });
});
