import { describe, expect, it } from "vitest";
import { SubAgentRegistry } from "./registry.js";

function admitOk(reg: SubAgentRegistry, label: string, depth = 0) {
  const r = reg.admit({ label, task: `task ${label}`, depth });
  expect(typeof r).not.toBe("string");
  return r as Exclude<typeof r, string>;
}

describe("SubAgentRegistry", () => {
  it("admit：并发满之前正常准入", () => {
    const reg = new SubAgentRegistry();
    const a = admitOk(reg, "a");
    expect(a.status).toBe("running");
    expect(a.id).toMatch(/^sa_\d+_[0-9a-f]{4}$/);
    expect(reg.runningCount()).toBe(1);
    expect(reg.get(a.id)).toBeDefined();
  });

  it("admit：第 4 个并发被拒（默认 max 3），返回 Error 前缀原因", () => {
    const reg = new SubAgentRegistry();
    admitOk(reg, "a");
    admitOk(reg, "b");
    admitOk(reg, "c");
    const rejected = reg.admit({ label: "d", task: "t", depth: 0 });
    expect(typeof rejected).toBe("string");
    expect(rejected).toMatch(/^Error: 3 sub-agents already running/);
    expect(reg.runningCount()).toBe(3);
  });

  it("admit：深度超限被拒（防 A→B→C 嵌套的兜底）", () => {
    const reg = new SubAgentRegistry();
    const rejected = reg.admit({ label: "nested", task: "t", depth: 2 });
    expect(typeof rejected).toBe("string");
    expect(rejected).toMatch(/^Error: max sub-agent depth/);
  });

  it("finish：状态迁移 + list 排序（running 在前）", () => {
    const reg = new SubAgentRegistry();
    const a = admitOk(reg, "a");
    const b = admitOk(reg, "b");
    reg.finish(a.id, { status: "completed", result: "done a", rounds: 5, tokens: 100 });
    // 幂等：非 running 记录忽略
    reg.finish(a.id, { status: "failed", result: "x", rounds: 0, tokens: 0 });
    const list = reg.list();
    expect(list[0]!.id).toBe(b.id); // running 在前
    expect(list[1]!.id).toBe(a.id);
    expect(list[1]!.status).toBe("completed");
    expect(list[1]!.result).toBe("done a");
    expect(list[1]!.rounds).toBe(5);
    expect(list[1]!.finishedAt).toBeTruthy();
  });

  it("updateProgress：运行中轮数落账", () => {
    const reg = new SubAgentRegistry();
    const a = admitOk(reg, "a");
    reg.updateProgress(a.id, 7);
    expect(reg.get(a.id)!.rounds).toBe(7);
  });

  it("history 封顶：完成记录淘汰最旧的", () => {
    const reg = new SubAgentRegistry({ historyLimit: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = admitOk(reg, `t${i}`);
      ids.push(r.id);
      reg.finish(r.id, { status: "completed", result: "x", rounds: 1, tokens: 1 });
    }
    const list = reg.list();
    expect(list).toHaveLength(2); // 只留最新 2 条
    expect(list.some((r) => r.id === ids[0])).toBe(false); // 最旧的被淘汰
    expect(list.some((r) => r.id === ids[3])).toBe(true);
  });

  it("colorIndex 单调分配（避免并行子 agent 撞色）", () => {
    const reg = new SubAgentRegistry();
    expect(admitOk(reg, "a").colorIndex).toBe(0);
    expect(admitOk(reg, "b").colorIndex).toBe(1);
  });
});
