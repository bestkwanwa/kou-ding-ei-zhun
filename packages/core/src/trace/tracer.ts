import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { TaskKind, TraceEventPayload, TraceEventType } from "./types.js";
import { collectSecrets, createRedactor, harvestSecretLiterals, type Redactor } from "./redact.js";

export interface TracerOptions {
  cwd: string;
  kind: TaskKind;
  /** 父任务关联（sub-agent 独立 trace 文件回链父 trace） */
  parent?: { traceId: string; toolCallId?: string };
  sessionId?: string;
  /** 由调用方（runAgent）按 config trace.enabled 解析后传入，默认 true；false 时全 no-op */
  enabled?: boolean;
  /** 默认 collectSecrets(cwd) */
  secrets?: string[];
  /** 测试注入 */
  now?: () => Date;
  idFactory?: () => string;
}

/** task_end 的 durationMs 缺省由 Tracer 按任务起止自动计算 */
export type TaskEndInput = Omit<TraceEventPayload["task_end"], "durationMs"> & {
  durationMs?: number;
};

/**
 * 单个任务的 JSONL trace 写入器（普通 TS class，符合"Effect 只用于主循环编排"的约定）。
 * 一次顶层任务执行（终端 turn / 渠道消息 / cron run / sub-agent）= 一个 traceId + 一个文件，
 * 写入 `<cwd>/.kda/traces/<traceId>.jsonl`，payload 先过脱敏再平铺进信封。
 */
export class Tracer {
  readonly traceId: string;
  readonly parentTraceId?: string;
  readonly parentToolCallId?: string;
  readonly enabled: boolean;

  private readonly cwd: string;
  private readonly filePath: string;
  private readonly redactor: Redactor;
  private readonly now: () => Date;
  private readonly startedMs: number;
  private readonly sessionId?: string;
  private readonly idFactory: () => string;
  private readonly secretValues: string[];
  private seq = 0;
  private ended = false;
  private broken = false;
  private dirReady = false;

  constructor(opts: TracerOptions) {
    this.traceId = (opts.idFactory ?? defaultTraceId)();
    this.parentTraceId = opts.parent?.traceId;
    this.parentToolCallId = opts.parent?.toolCallId;
    this.enabled = opts.enabled !== false;
    this.cwd = opts.cwd;
    this.filePath = resolve(opts.cwd, ".kda", "traces", `${this.traceId}.jsonl`);
    this.secretValues = opts.secrets ?? collectSecrets(opts.cwd);
    this.redactor = createRedactor(this.secretValues);
    this.now = opts.now ?? (() => new Date());
    this.startedMs = this.now().getTime();
    this.sessionId = opts.sessionId;
    this.idFactory = opts.idFactory ?? defaultTraceId;
  }

  /** 发一条事件（脱敏 → 平铺信封 → 追加一行 JSON）；禁用或写坏后静默 no-op */
  emit<T extends TraceEventType>(type: T, payload: TraceEventPayload[T]): void {
    if (!this.enabled || this.broken) return;
    const envelope: Record<string, unknown> = {
      ts: this.now().toISOString(),
      seq: ++this.seq,
      traceId: this.traceId,
      ...(this.parentTraceId ? { parentTraceId: this.parentTraceId } : {}),
      ...(this.parentToolCallId ? { parentToolCallId: this.parentToolCallId } : {}),
      type,
    };
    // payload 平铺（grep/jq 友好）；sessionId 挂进每行便于跨文件检索
    const safe = this.redactor(payload) as Record<string, unknown>;
    for (const [k, v] of Object.entries(safe)) envelope[k] = v;
    if (this.sessionId) envelope.sessionId ??= this.sessionId;
    this.write(`${JSON.stringify(envelope)}\n`);
  }

  /**
   * 派生 sub-agent 子 trace（独立文件，parentTraceId 回链父任务）。
   * start 即发子文件的 task_start（kind 固定 "subagent"）。
   */
  child(
    start: Omit<TraceEventPayload["task_start"], "kind">,
    link?: { toolCallId?: string },
  ): Tracer {
    const child = new Tracer({
      cwd: this.cwd,
      kind: "subagent",
      parent: { traceId: this.traceId, toolCallId: link?.toolCallId },
      sessionId: this.sessionId,
      enabled: this.enabled, // 父任务关了 trace，子任务一并关
      // 任务输入里的凭证裸值一并继承（子任务描述可能携带密钥）
      secrets: [...this.secretValues, ...harvestSecretLiterals([start.input])],
      now: this.now,
      idFactory: this.idFactory,
    });
    child.emit("task_start", { ...start, kind: "subagent" });
    return child;
  }

  /** 任务终态（幂等：二次调用 no-op）；durationMs 缺省按任务起止自动计算 */
  endTask(end: TaskEndInput): void {
    if (this.ended) return;
    this.ended = true;
    this.emit("task_end", {
      ...end,
      durationMs: end.durationMs ?? this.now().getTime() - this.startedMs,
    });
  }

  private write(line: string): void {
    if (this.broken) return;
    try {
      if (!this.dirReady) {
        mkdirSync(resolve(this.cwd, ".kda", "traces"), { recursive: true });
        this.dirReady = true;
      }
      appendFileSync(this.filePath, line, "utf-8");
    } catch (e) {
      // 写失败只警告一次并停写：trace 永不干扰任务本体（同 cron/plugins 的容错风格）
      this.broken = true;
      console.warn(`[trace] write failed (${this.filePath}): ${(e as Error).message} — tracing disabled for this task`);
    }
  }
}

/** tr_<epochms>_<rand4>（对齐 sa_/r_ 的 id 命名惯例，自带时间戳可排序） */
function defaultTraceId(): string {
  return `tr_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
}

/** 开一个顶层任务 trace 并发 task_start（任务属主调用；循环内部事件由各埋点发） */
export function startTaskTrace(
  opts: TracerOptions,
  start: TraceEventPayload["task_start"],
): Tracer {
  // 任务输入里出现过的凭证裸值收进字面量表：模型在回复中复述该裸值时也能被替换
  const secrets = [...(opts.secrets ?? collectSecrets(opts.cwd)), ...harvestSecretLiterals([start.input])];
  const tracer = new Tracer({ ...opts, kind: opts.kind, secrets });
  tracer.emit("task_start", start);
  return tracer;
}
