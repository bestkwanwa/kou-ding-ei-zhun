import type { Schema } from "ai";

export interface ToolContext {
  cwd: string;
  /** 本次调用的 tool call id（executeToolCall 每次注入副本；工具可借此回链，如 spawn 关联父 trace） */
  toolCallId?: string;
}

/** 工具结果默认最大长度 */
export const DEFAULT_MAX_RESULT_LENGTH = 10_000;

export interface Tool {
  name: string;
  description: string;
  parameters: Schema<unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;

  /** 是否只读（无副作用），默认 false */
  readOnly?: boolean;
  /** 是否可安全并行执行，默认 false（并行工具走 ToolLanes 共享道） */
  parallelizable?: boolean;
  /**
   * 工具自身不触碰 ToolLanes 保护的资源（如 spawn 协调器），执行期间不占道。
   * 必须仅用于"协调型"工具：若工具读写 fs/workspace 却声明 laneExempt，
   * 会绕过全局读写互斥（见 agent/lanes.ts）。
   */
  laneExempt?: boolean;
  /** 工具结果最大长度（字符数），超出截断，默认 10000 */
  maxResultLength?: number;
  /** 是否延迟加载（不立即传给 LLM，需 search_tools 搜索后可见） */
  lazy?: boolean;
  /** 搜索提示词，用于 search_tools 匹配。lazy=true 时必填 */
  hint?: string;
  /** 工具结果是否可被上下文管理清理（旧轮次时替换为占位符） */
  cleanable?: boolean;
}
