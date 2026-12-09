import { z } from "zod";

/** 配置文件名（位于 <cwd>/.kda/ 下；该目录已 gitignore，允许明文密钥） */
export const CONFIG_FILENAME = "config.json";

/** 支持的 LLM 供应商（与 PROVIDER_DEFAULTS 声明序一致） */
export const PROVIDER_NAMES = ["zhipu", "openai", "anthropic"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** 每家兜底默认模型与 env 键名（仅当 config 文件 / DEFAULT_MODEL / -m 均未设置时使用；推荐 id 见 .env.example 注释） */
export const PROVIDER_DEFAULTS: Record<ProviderName, { model: string; envKey: string; baseEnvKey: string }> = {
  zhipu: { model: "glm-5.1", envKey: "ZHIPU_API_KEY", baseEnvKey: "ZHIPU_BASE_URL" },
  openai: { model: "gpt-5.1", envKey: "OPENAI_API_KEY", baseEnvKey: "OPENAI_BASE_URL" },
  anthropic: { model: "claude-sonnet-4-5", envKey: "ANTHROPIC_API_KEY", baseEnvKey: "ANTHROPIC_BASE_URL" },
};

/**
 * 配置文件 schema：全部字段 optional，默认值不放在这里 ——
 * 缺字段时由消费方走 `?? env ?? 代码常量` 回退链（保持无配置文件时的旧行为）。
 * strictObject：拼错的键名直接报错，而不是被静默忽略。
 */
const port = z.number().int().min(1).max(65535).optional();

export const configSchema = z.strictObject({
  llm: z
    .strictObject({
      provider: z.enum(PROVIDER_NAMES).optional(),
      model: z.string().min(1).optional(),
      apiKey: z.string().min(1).optional(),
      baseUrl: z.string().min(1).optional(),
    })
    .prefault({}),
  channels: z
    .strictObject({
      web: z.strictObject({ port, host: z.string().min(1).optional() }).prefault({}),
    })
    .prefault({}),
  tools: z
    .strictObject({
      /** preview 工具静态服务器端口（默认 8080） */
      previewPort: port,
    })
    .prefault({}),
  agent: z
    .strictObject({
      /** 主 agent 工具轮上限（默认 50） */
      maxIterations: z.number().int().min(1).optional(),
      /** 会话累计 token 预算（默认 200_000） */
      maxTotalTokens: z.number().int().min(1_000).optional(),
      /** 触发上下文压缩的预算占比（默认 0.8） */
      compressThreshold: z.number().min(0.05).max(1).optional(),
      /** 工具结果保留轮数（默认 3） */
      keepToolResultRounds: z.number().int().min(0).optional(),
    })
    .prefault({}),
  subagents: z
    .strictObject({
      maxRounds: z.number().int().min(1).optional(),
      llmTimeoutMs: z.number().int().min(1_000).optional(),
      maxConcurrent: z.number().int().min(1).optional(),
      maxDepth: z.number().int().min(0).optional(),
      historyLimit: z.number().int().min(1).optional(),
    })
    .prefault({}),
  cron: z
    .strictObject({
      maxConsecutiveFailures: z.number().int().min(1).optional(),
      maxRuns: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(100).optional(),
    })
    .prefault({}),
  rag: z
    .strictObject({
      /** DashScope embedding API key（默认回退 DASHSCOPE_API_KEY env） */
      apiKey: z.string().min(1).optional(),
      endpoint: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      dbFilename: z.string().min(1).optional(),
    })
    .prefault({}),
  webSearch: z
    .strictObject({
      provider: z.enum(["tavily", "serper"]).optional(),
      tavilyApiKey: z.string().min(1).optional(),
      serperApiKey: z.string().min(1).optional(),
    })
    .prefault({}),
  trace: z
    .strictObject({
      /** 是否写任务 trace 到 .kda/traces/（默认 true） */
      enabled: z.boolean().optional(),
      /** trace 文件保留天数（默认 7） */
      retentionDays: z.number().int().min(1).optional(),
    })
    .prefault({}),
});

/** 解析后的配置文件：分节恒存在（zod .prefault({}) 保证），节内字段可选 */
export type ConfigFile = z.output<typeof configSchema>;
/** 写入侧的输入形状：全 partial（init 向导 / 手写文件均可只写关心的字段） */
export type ConfigFileInput = z.input<typeof configSchema>;

export type LlmSection = ConfigFile["llm"];
export type ChannelsSection = ConfigFile["channels"];
export type ToolsSection = ConfigFile["tools"];
export type AgentSection = ConfigFile["agent"];
export type SubagentsSection = ConfigFile["subagents"];
export type CronSection = ConfigFile["cron"];
export type RagSection = ConfigFile["rag"];
export type WebSearchSection = ConfigFile["webSearch"];
export type TraceSection = ConfigFile["trace"];
