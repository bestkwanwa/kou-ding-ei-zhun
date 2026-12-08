/** spawn 工具名（主 agent 可见；子 agent 的 toolDefs 结构性排除它 → 防嵌套） */
export const SUBAGENT_TOOL_NAME = "agent";

/** 子 agent 工具轮上限：第 30 轮后强制 toolChoice=none 总结 */
export const SUBAGENT_MAX_ROUNDS = 30;

/** 子 agent 每次 LLM 调用超时（毫秒）：超时中断请求并 salvage 已流出文本 */
export const SUBAGENT_LLM_TIMEOUT_MS = 60_000;

/** 同时运行的子 agent 上限（第 4 个 spawn 被拒，模型下一轮重试） */
export const SUBAGENT_MAX_CONCURRENT = 3;

/** 嵌套深度上限（v1 = 1：子 agent 不能再派生子 agent） */
export const SUBAGENT_MAX_DEPTH = 1;

/** /agents 展示的完成记录封顶条数 */
export const SUBAGENT_HISTORY_LIMIT = 20;

/** 到达轮数上限时注入的催收消息（配合 toolChoice=none 强制总结；轮数随配置插值） */
export function forcedSummaryPrompt(maxRounds: number): string {
  return [
    `[System] You have used all ${maxRounds} tool rounds — no more tool calls are allowed.`,
    `Using only what you have gathered above, write your final answer to the task now:`,
    `findings, conclusions, and any files you changed. Be complete but concise; this is`,
    `returned verbatim to the caller.`,
  ].join("\n");
}

export type SubAgentStatus = "running" | "completed" | "failed" | "timed_out";

export interface SubAgentRecord {
  /** "sa_<ts>_<rand4>"（cron id 风格） */
  id: string;
  /** 模型传入或 task 前 30 字符；终端前缀与 /agents 展示 */
  label: string;
  status: SubAgentStatus;
  /** v1 恒 0（只有主 agent 会 spawn）；字段为将来嵌套预留，registry 准入兜底用 */
  depth: number;
  task: string;
  /** ISO 时间戳 */
  startedAt: string;
  finishedAt: string | null;
  rounds: number;
  tokens: number;
  /** completed=最终总结；failed=错误消息；timed_out=salvage 部分输出 */
  result: string | null;
  /** render 色板槽位（registry 单调分配，避免并行子 agent 撞色） */
  colorIndex: number;
}

/** 子 agent 可配限制（缺省回退上方模块常量；来源 .kda/config.json subagents 分节） */
export interface SubAgentLimits {
  /** 工具轮上限（默认 SUBAGENT_MAX_ROUNDS） */
  maxRounds: number;
  /** 单次 LLM 调用超时毫秒（默认 SUBAGENT_LLM_TIMEOUT_MS） */
  llmTimeoutMs: number;
  maxConcurrent: number;
  maxDepth: number;
  historyLimit: number;
}
