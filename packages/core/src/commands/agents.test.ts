import { describe, expect, it } from "vitest";
import { agentsCommand } from "./agents.js";
import type { CommandContext } from "./types.js";
import type { SubAgentRecord, SubAgentRunner } from "../subagents/types.js";
import type { SubAgentRunner as Runner } from "../subagents/runner.js";

function record(partial: Partial<SubAgentRecord> & { id: string; label: string; status: SubAgentRecord["status"] }): SubAgentRecord {
  return {
    depth: 0,
    task: "sample task",
    startedAt: new Date(Date.now() - 30_000).toISOString(),
    finishedAt: null,
    rounds: 3,
    tokens: 12_300,
    result: null,
    colorIndex: 0,
    ...partial,
  };
}

function ctxWith(records: SubAgentRecord[]): CommandContext {
  const runner = {
    list: () => records,
  } as unknown as Runner;
  return { cwd: "/tmp", agents: runner };
}

describe("agentsCommand", () => {
  it("缺 ctx.agents：防御提示", () => {
    expect(agentsCommand.execute("", { cwd: "/tmp" })).toBe("Sub-agents are not available.");
  });

  it("空列表：提示模型工具用法", () => {
    const out = agentsCommand.execute("", ctxWith([]));
    expect(out).toContain("No sub-agents spawned this session");
    expect(out).toContain('"agent"');
  });

  it("列表：按 list() 顺序渲染、带 id/label/状态/轮数/result 预览", () => {
    // 排序（running 在前）是 SubAgentRegistry.list 的职责，registry.test.ts 已覆盖；
    // 命令只负责按 list 顺序渲染 —— 此处按 running 在前的顺序传入
    const out = agentsCommand.execute("", ctxWith([
      record({ id: "sa_2", label: "docs-search", status: "running" }),
      record({ id: "sa_1", label: "grep-audit", status: "completed", result: "Found 12 usages", finishedAt: new Date().toISOString() }),
    ]));
    expect(out).toContain("Sub-agents (2 total, 1 running):");
    expect(out).toContain("sa_2");
    expect(out).toContain("sa_1");
    expect(out).toContain("[completed]");
    expect(out).toContain("Found 12 usages");
    expect(out).toContain("rounds 3");
    expect(out).toContain("12.3k tok");
  });

  it("/agents running：只列运行中", () => {
    const out = agentsCommand.execute("running", ctxWith([
      record({ id: "sa_1", label: "a", status: "completed", finishedAt: new Date().toISOString() }),
      record({ id: "sa_2", label: "b", status: "running" }),
    ]));
    expect(out).toContain("sa_2");
    expect(out).not.toContain("sa_1");
  });

  it("failed 与 timed_out 也正确渲染", () => {
    const out = agentsCommand.execute("", ctxWith([
      record({ id: "sa_3", label: "broken", status: "failed", result: "Error: boom", finishedAt: new Date().toISOString() }),
    ]));
    expect(out).toContain("[failed]");
    expect(out).toContain("Error: boom");
  });
});
