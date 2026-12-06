import { describe, expect, it } from "vitest";
import { ToolLanes } from "./lanes.js";
import type { Tool } from "../tools/types.js";

function toolOf(flags: { parallelizable?: boolean; laneExempt?: boolean }): Tool {
  return {
    name: "t",
    description: "",
    parameters: {} as Tool["parameters"],
    execute: async () => "",
    ...flags,
  };
}

/** 区间记录器：并发用例断言 start/end 时间戳互不相交 */
function intervals() {
  const marks: Array<{ name: string; phase: "start" | "end"; at: number }> = [];
  return {
    marks,
    run(name: string, ms: number) {
      return async () => {
        marks.push({ name, phase: "start", at: Date.now() });
        await new Promise((r) => setTimeout(r, ms));
        marks.push({ name, phase: "end", at: Date.now() });
        return name;
      };
    },
    /** 断言两个名字的执行区间不相交（FIFO 下先提交者先完成或同时结束均可，但不得重叠） */
    disjoint(a: string, b: string) {
      const seg = (name: string) => {
        const s = marks.find((m) => m.name === name && m.phase === "start")!.at;
        const e = marks.find((m) => m.name === name && m.phase === "end")!.at;
        return [s, e] as const;
      };
      const [a1, a2] = seg(a);
      const [b1, b2] = seg(b);
      expect(a2 <= b1 || b2 <= a1, `(${a1},${a2}) vs (${b1},${b2}) should not overlap`).toBe(true);
    },
  };
}

describe("ToolLanes", () => {
  it("shared ∥ shared：并发执行（read 并行保留）", async () => {
    const lanes = new ToolLanes();
    const iv = intervals();
    const t0 = Date.now();
    await Promise.all([
      lanes.run("shared", iv.run("r1", 40)),
      lanes.run("shared", iv.run("r2", 40)),
    ]);
    // 并行完成：总耗时明显小于串行之和（40+40=80），即共享道允许并发
    expect(Date.now() - t0).toBeLessThan(70);
    expect(lanes.stats().activeShared).toBe(0);
  });

  it("shared × exclusive：同轮提交读写不重叠（缺陷修复）", async () => {
    const lanes = new ToolLanes();
    const iv = intervals();
    await Promise.all([
      lanes.run("shared", iv.run("read", 40)),
      lanes.run("exclusive", iv.run("write", 20)),
    ]);
    iv.disjoint("read", "write");
  });

  it("exclusive × exclusive：全序列化", async () => {
    const lanes = new ToolLanes();
    const iv = intervals();
    await Promise.all([
      lanes.run("exclusive", iv.run("w1", 30)),
      lanes.run("exclusive", iv.run("w2", 30)),
    ]);
    iv.disjoint("w1", "w2");
  });

  it("写者优先：写等待期间新来的读不得插队", async () => {
    const lanes = new ToolLanes();
    const iv = intervals();
    const gate = { open: false };
    // 读 r1 先拿到 shared；写 w 排队等 r1；随后提交的读 r2 必须排在 w 之后
    const p1 = lanes.run("shared", async () => {
      iv.marks.push({ name: "r1", phase: "start", at: Date.now() });
      while (!gate.open) await new Promise((r) => setTimeout(r, 5));
      iv.marks.push({ name: "r1", phase: "end", at: Date.now() });
    });
    await new Promise((r) => setTimeout(r, 10)); // 确保 r1 已持锁
    const pw = lanes.run("exclusive", iv.run("w", 20));
    await new Promise((r) => setTimeout(r, 10)); // 确保 w 已入队
    const p2 = lanes.run("shared", iv.run("r2", 10));
    await new Promise((r) => setTimeout(r, 10));
    gate.open = true;
    await Promise.all([p1, pw, p2]);
    // r2 排在 w 之后 → w.end <= r2.start
    const wEnd = iv.marks.find((m) => m.name === "w" && m.phase === "end")!.at;
    const r2Start = iv.marks.find((m) => m.name === "r2" && m.phase === "start")!.at;
    expect(r2Start).toBeGreaterThanOrEqual(wEnd);
  });

  it("run() 抛错也保证释放（不泄漏车道）", async () => {
    const lanes = new ToolLanes();
    await expect(
      lanes.run("exclusive", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lanes.stats()).toEqual({ activeShared: 0, activeExclusive: false, queued: 0 });
    // 车道仍可用
    await expect(lanes.run("exclusive", async () => "ok")).resolves.toBe("ok");
  });

  it("modeFor：laneExempt → none，parallelizable → shared，其余 → exclusive", () => {
    const lanes = new ToolLanes();
    expect(lanes.modeFor(toolOf({ laneExempt: true }))).toBe("none");
    expect(lanes.modeFor(toolOf({ parallelizable: true }))).toBe("shared");
    expect(lanes.modeFor(toolOf({}))).toBe("exclusive");
    // laneExempt 优先于 parallelizable
    expect(lanes.modeFor(toolOf({ laneExempt: true, parallelizable: true }))).toBe("none");
  });
});
