import "dotenv/config";
import { config as loadDotenv } from "dotenv";
import path from "node:path";
import { readConfigFile } from "./file.js";
import { PROVIDER_DEFAULTS } from "./schema.js";
import type {
  ProviderName,
  ChannelsSection,
  ToolsSection,
  AgentSection,
  SubagentsSection,
  CronSection,
  RagSection,
  WebSearchSection,
  LoggingSection,
} from "./schema.js";

export { CONFIG_FILENAME, PROVIDER_NAMES, PROVIDER_DEFAULTS, configSchema } from "./schema.js";
export type { ProviderName, ConfigFile, ConfigFileInput } from "./schema.js";
export type {
  LlmSection,
  ChannelsSection,
  ToolsSection,
  AgentSection,
  SubagentsSection,
  CronSection,
  RagSection,
  WebSearchSection,
  LoggingSection,
} from "./schema.js";
export {
  ConfigError,
  formatConfigIssues,
  readConfigFile,
  writeConfigFile,
  substituteEnvVars,
  pruneEmptyStrings,
  configFilePath,
} from "./file.js";
export { resolveInitDefaults, buildInitDraft } from "./init.js";
export type { InitAnswers, InitDefaults, InitContext, InitDraft, SecretSource } from "./init.js";
export { updateDotenvFile } from "./env-file.js";

export interface AppConfig {
  provider: ProviderName;
  model: string;
  apiKey: string;
  baseUrl?: string;
  cwd: string;
  // —— 配置文件分节（zod .default({}) 保证 loadConfig 返回时恒为对象；optional 兼容旧调用方字面量） ——
  channels?: ChannelsSection;
  tools?: ToolsSection;
  agent?: AgentSection;
  subagents?: SubagentsSection;
  cron?: CronSection;
  rag?: RagSection;
  webSearch?: WebSearchSection;
  logging?: LoggingSection;
}

export interface ConfigOverrides {
  provider?: string;
  model?: string;
  cwd?: string;
}

// 每家兜底默认模型与 env 键名见 schema.ts 的 PROVIDER_DEFAULTS

function resolveProvider(name: string): ProviderName {
  if (name in PROVIDER_DEFAULTS) return name as ProviderName;
  throw new Error(`Unknown provider "${name}". Supported: ${Object.keys(PROVIDER_DEFAULTS).join(", ")}`);
}

/** 无显式 provider 时，按已配置的 API key 自动探测（PROVIDER_DEFAULTS 声明序） */
function detectProviderFromEnv(): ProviderName | null {
  for (const name of Object.keys(PROVIDER_DEFAULTS) as ProviderName[]) {
    if (process.env[PROVIDER_DEFAULTS[name].envKey]) return name;
  }
  return null;
}

/**
 * 解析运行配置。优先级：CLI flags > .kda/config.json > 环境变量 > 代码默认值。
 * 配置文件不存在时（exists:false → 全空分节）行为与纯 env 时代完全一致。
 */
export function loadConfig(overrides: ConfigOverrides = {}): AppConfig {
  const cwd = overrides.cwd ? path.resolve(overrides.cwd) : process.cwd();
  // 顶部 `import "dotenv/config"` 只读进程 cwd 的 .env；这里补读 --cwd 目录的 .env，
  // 让占位符/密钥跟随项目目录解析（dotenv 不覆盖已设变量，进程 cwd 优先，现状语义不变）
  loadDotenv({ path: path.resolve(cwd, ".env"), quiet: true });
  const file = readConfigFile(cwd).config;

  const provider = resolveProvider(
    overrides.provider || file.llm.provider || process.env.DEFAULT_PROVIDER || detectProviderFromEnv() || "zhipu",
  );
  const defaults = PROVIDER_DEFAULTS[provider];
  const model = overrides.model || file.llm.model || process.env.DEFAULT_MODEL || defaults.model;
  const apiKey = file.llm.apiKey || process.env[defaults.envKey] || "";
  const baseUrl = file.llm.baseUrl || process.env[defaults.baseEnvKey] || undefined;

  if (!apiKey) {
    const allKeys = (Object.keys(PROVIDER_DEFAULTS) as ProviderName[])
      .map((n) => PROVIDER_DEFAULTS[n].envKey)
      .join(" / ");
    throw new Error(
      `Missing API key for provider "${provider}". Set ${defaults.envKey} in .env (or llm.apiKey in .kda/config.json), or use another provider (${allKeys}) with DEFAULT_PROVIDER.`,
    );
  }

  return {
    provider,
    model,
    apiKey,
    baseUrl,
    cwd,
    channels: file.channels,
    tools: file.tools,
    agent: file.agent,
    subagents: file.subagents,
    cron: file.cron,
    rag: file.rag,
    webSearch: file.webSearch,
    logging: file.logging,
  };
}
