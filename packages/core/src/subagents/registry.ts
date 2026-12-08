import {
  SUBAGENT_MAX_CONCURRENT,
  SUBAGENT_MAX_DEPTH,
  SUBAGENT_HISTORY_LIMIT,
  SUBAGENT_MAX_ROUNDS,
  SUBAGENT_LLM_TIMEOUT_MS,
  type SubAgentLimits,
  type SubAgentRecord,
  type SubAgentStatus,
} from "./types.js";

/**
 * 子 agent 注册表：追踪本会话内所有子 agent（准入 / 进度 / 终态），纯内存不持久化
 * （重启即失，与 cron 的持久化需求不同）。仿 CronManager 的 `结果 | string` 风格：
 * 拒绝时返回原因字符串，调用方原样回传给模型。
 */
export class SubAgentRegistry {
  private records = new Map<string, SubAgentRecord>();
  private colorCounter = 0;
  /** 生效限制（回填默认后恒全量；runner / spawn 工具描述据此插值） */
  readonly limits: SubAgentLimits;

  constructor(limits?: Partial<SubAgentLimits>) {
    this.limits = {
      maxRounds: limits?.maxRounds ?? SUBAGENT_MAX_ROUNDS,
      llmTimeoutMs: limits?.llmTimeoutMs ?? SUBAGENT_LLM_TIMEOUT_MS,
      maxConcurrent: limits?.maxConcurrent ?? SUBAGENT_MAX_CONCURRENT,
      maxDepth: limits?.maxDepth ?? SUBAGENT_MAX_DEPTH,
      historyLimit: limits?.historyLimit ?? SUBAGENT_HISTORY_LIMIT,
    };
  }

  /**
   * 准入：深度与并发校验通过 → 建 running 记录；拒绝 → 返回原因字符串
   * （以 "Error:" 开头，executeToolCall 据此判 isError，模型下一轮可重试）
   */
  admit(spec: { label: string; task: string; depth: number }): SubAgentRecord | string {
    if (spec.depth > this.limits.maxDepth) {
      return `Error: max sub-agent depth (${this.limits.maxDepth}) reached. Sub-agents cannot spawn further sub-agents.`;
    }
    if (this.runningCount() >= this.limits.maxConcurrent) {
      return `Error: ${this.limits.maxConcurrent} sub-agents already running (max ${this.limits.maxConcurrent}). Wait for the current ones to finish before spawning another.`;
    }
    const rec: SubAgentRecord = {
      id: `sa_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      label: spec.label,
      status: "running",
      depth: spec.depth,
      task: spec.task,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      rounds: 0,
      tokens: 0,
      result: null,
      colorIndex: this.colorCounter++,
    };
    this.records.set(rec.id, rec);
    this.prune();
    return rec;
  }

  /** 终态落账（幂等：非 running 记录忽略） */
  finish(id: string, outcome: { status: SubAgentStatus; result: string; rounds: number; tokens: number }): void {
    const rec = this.records.get(id);
    if (!rec || rec.status !== "running") return;
    rec.status = outcome.status;
    rec.result = outcome.result;
    rec.rounds = outcome.rounds;
    rec.tokens = outcome.tokens;
    rec.finishedAt = new Date().toISOString();
    this.prune();
  }

  /** 运行中进度落账（onRoundEnd 回调驱动） */
  updateProgress(id: string, rounds: number): void {
    const rec = this.records.get(id);
    if (!rec || rec.status !== "running") return;
    rec.rounds = rounds;
  }

  get(id: string): SubAgentRecord | undefined {
    return this.records.get(id);
  }

  /** running 在前，其余按 startedAt 倒序，完成记录封顶 historyLimit */
  list(): SubAgentRecord[] {
    const running = [...this.records.values()].filter((r) => r.status === "running");
    const finished = [...this.records.values()]
      .filter((r) => r.status !== "running")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, this.limits.historyLimit);
    return [...running, ...finished];
  }

  runningCount(): number {
    let n = 0;
    for (const r of this.records.values()) if (r.status === "running") n++;
    return n;
  }

  /** 完成记录超出 historyLimit 时淘汰最旧的（running 恒保留） */
  private prune(): void {
    const finished = [...this.records.values()]
      .filter((r) => r.status !== "running")
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const excess = finished.length - this.limits.historyLimit;
    for (let i = 0; i < excess; i++) this.records.delete(finished[i]!.id);
  }
}
