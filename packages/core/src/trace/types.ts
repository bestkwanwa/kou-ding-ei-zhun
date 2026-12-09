// ---------------------------------------------------------------------------
// Trace 事件类型（普通 TS，符合"Effect 只用于主循环编排"的约定）
// ---------------------------------------------------------------------------

/** 顶层任务来源：终端 turn / 渠道消息 / cron run / sub-agent（独立 trace 文件） */
export type TaskKind = "terminal" | "channel" | "cron" | "subagent";

export type TraceEventType =
  | "task_start" // 任务开始（文件首事件，startTaskTrace 自动发）
  | "task_end" // 任务结束（reason/rounds/tokens/时长；endTask 自动发）
  | "dispatch" // 斜杠命令分发结果（handled | forward | 进 LLM）
  | "messages" // 发给模型的消息增量（首轮全量，后续只记新增）
  | "llm_request" // 单次 LLM 调用请求侧（含重试的每次 attempt）
  | "llm_response" // 单次 LLM 调用响应侧（usage/finishReason/延迟/文本/toolCalls）
  | "llm_error" // 单次 LLM 调用失败（重试前每次尝试）
  | "compression" // 上下文压缩（历史被 summary 替换）
  | "tool_start" // 工具执行开始
  | "tool_end" // 工具执行结束（含安全判定与耗时）
  | "subagent_spawn" // 父 trace 里记录 spawn 开始（带 childTraceId 关联）
  | "subagent_end" // 父 trace 里记录 spawn 终态
  | "cron_fire" // cron 触发
  | "cron_complete" // cron run 终态
  | "channel_inbound" // 渠道入站消息
  | "channel_reply"; // 渠道回信

export interface TraceEventPayload {
  task_start: {
    kind: TaskKind;
    input: unknown;
    sessionId?: string;
    actor?: { role: string; source: string };
    label?: string;
  };
  task_end: {
    reason: string;
    rounds?: number;
    totalTokens?: number;
    durationMs: number;
    error?: string;
  };
  dispatch: {
    outcome: "handled" | "forward" | "llm";
    input: string;
    command?: string;
  };
  messages: {
    added: unknown[];
    total: number;
  };
  llm_request: {
    round: number;
    attempt: number;
    model: string;
    provider: string;
    messageCount: number;
    systemPromptChars: number;
    toolNames: string[];
  };
  llm_response: {
    round: number;
    attempt: number;
    latencyMs: number;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    finishReason?: string;
    text: string;
    toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown }>;
    timedOut: boolean;
  };
  llm_error: {
    round: number;
    attempt: number;
    latencyMs: number;
    message: string;
    statusCode?: number;
  };
  compression: {
    compressedCount: number;
    summaryChars: number;
    summary: string;
  };
  tool_start: {
    toolCallId: string;
    toolName: string;
    args: unknown;
  };
  tool_end: {
    toolCallId: string;
    toolName: string;
    output: string;
    summary: string;
    isError: boolean;
    latencyMs: number;
    /** security.check 的判定（deny/warn 均记录；allow 也记 action） */
    security?: { action: string; reason: string };
    lane?: "shared" | "exclusive" | "none";
    childTraceId?: string;
  };
  subagent_spawn: {
    subagentId: string;
    label: string;
    task: string;
    childTraceId?: string;
    parentToolCallId?: string;
  };
  subagent_end: {
    subagentId: string;
    status: string;
    rounds: number;
    tokens: number;
    elapsedMs: number;
    childTraceId?: string;
  };
  cron_fire: {
    runId: string;
    taskId: string;
    name: string | null;
    kind: "prompt" | "bash";
    payload: string;
  };
  cron_complete: {
    runId: string;
    ok: boolean;
    output?: string;
    error?: string;
  };
  channel_inbound: {
    id: string;
    channel: string;
    sender: string;
    text: string;
  };
  channel_reply: {
    channel: string;
    replyToId: string;
    text: string;
  };
}

/** JSONL 行信封：payload 平铺进信封（grep/jq 友好） */
export interface TraceEventEnvelope extends Record<string, unknown> {
  ts: string;
  seq: number;
  traceId: string;
  parentTraceId?: string;
  type: TraceEventType;
}
