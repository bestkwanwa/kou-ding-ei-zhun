import { readConfigFile, ConfigError, formatConfigIssues } from "./file.js";
import { configSchema, PROVIDER_NAMES, PROVIDER_DEFAULTS } from "./schema.js";
import type { ConfigFile, ConfigFileInput, ProviderName } from "./schema.js";

/** init 向导收集的用户回答（CLI readline 层产出；纯数据，可在无 TTY 环境单测） */
export interface InitAnswers {
  provider: ProviderName;
  model: string;
  /** 用户输入/确认保留的真实 key；空串/undefined = 回退现有文件值（buildInitDraft 内合并） */
  apiKey: string;
  baseUrl?: string;
  /** none = 省略 webSearch 分节（恢复 env 自动探测） */
  webSearchProvider: "none" | "tavily" | "serper";
  tavilyApiKey?: string;
  serperApiKey?: string;
  ragApiKey?: string;
  webPort: number;
  logRequests: boolean;
}

/** buildInitDraft 的产物：草稿（密钥一律占位符）+ 需写入 .env 的真值集 */
export interface InitDraft {
  draft: ConfigFileInput;
  /** env 变量名 → 真实密钥（调用方经 updateDotenvFile 落 .env；空 = 无需写） */
  envUpdates: Record<string, string>;
}

/** 每个提问的默认值来源标注（决定"回车保留"的语义：file 值会写回，env 值不搬运） */
export type SecretSource = "file" | "env" | null;

export interface InitDefaults {
  provider: ProviderName;
  model: string;
  /** 现有生效 key（file 优先于 env；两者皆无为 null） */
  apiKey: string | null;
  apiKeySource: SecretSource;
  baseUrl?: string;
  webSearchProvider: "none" | "tavily" | "serper";
  tavilyApiKey: string | null;
  serperApiKey: string | null;
  ragApiKey: string | null;
  webPort: number;
  logRequests: boolean;
}

export interface InitContext {
  defaults: InitDefaults;
  /** 现有配置文件（不存在时为全默认空分节） */
  existing: ConfigFile;
  fileExists: boolean;
}

/** 宽松解析 provider：非法值（如过期的 DEFAULT_PROVIDER）回退 zhipu 而非抛错——向导不应崩 */
function looseProvider(name: string | undefined): ProviderName | null {
  return name && (PROVIDER_NAMES as readonly string[]).includes(name) ? (name as ProviderName) : null;
}

/** 按已配置的 API key 自动探测（PROVIDER_DEFAULTS 声明序；与 loadConfig 同策略） */
function detectProviderFromEnv(): ProviderName | null {
  for (const name of PROVIDER_NAMES) {
    if (process.env[PROVIDER_DEFAULTS[name].envKey]) return name;
  }
  return null;
}

/**
 * 计算 init 向导各提问的默认值：现有 config.json > env > 内置默认。
 * 纯读不写；幂等重跑时 Enter-through 即可复现同一份文件。
 */
export function resolveInitDefaults(cwd: string): InitContext {
  const { exists, config: existing } = readConfigFile(cwd);

  const provider =
    looseProvider(existing.llm.provider) ??
    looseProvider(process.env.DEFAULT_PROVIDER) ??
    detectProviderFromEnv() ??
    "zhipu";
  const model = existing.llm.model || process.env.DEFAULT_MODEL || PROVIDER_DEFAULTS[provider].model;

  const envKey = process.env[PROVIDER_DEFAULTS[provider].envKey] || null;
  const apiKey = existing.llm.apiKey || envKey;
  const apiKeySource: SecretSource = existing.llm.apiKey ? "file" : envKey ? "env" : null;

  const baseUrl = existing.llm.baseUrl || process.env[PROVIDER_DEFAULTS[provider].baseEnvKey] || undefined;

  const webSearchProvider =
    existing.webSearch.provider ??
    (process.env.TAVILY_API_KEY ? "tavily" : process.env.SERPER_API_KEY ? "serper" : "none");

  return {
    fileExists: exists,
    existing,
    defaults: {
      provider,
      model,
      apiKey,
      apiKeySource,
      baseUrl,
      webSearchProvider,
      tavilyApiKey: existing.webSearch.tavilyApiKey || process.env.TAVILY_API_KEY || null,
      serperApiKey: existing.webSearch.serperApiKey || process.env.SERPER_API_KEY || null,
      ragApiKey: existing.rag.apiKey || process.env.DASHSCOPE_API_KEY || null,
      webPort: existing.channels.web.port || Number(process.env.KDA_CHANNEL_PORT) || 8787,
      logRequests: existing.logging.logRequests ?? true,
    },
  };
}

/** 分节有字段才保留（空分节不写入文件，保持文件贴近用户手写） */
function pick<T extends object>(section: T): T | undefined {
  return Object.keys(section).length > 0 ? section : undefined;
}

const placeholder = (envName: string): string => `\${${envName}}`;

/**
 * 把向导回答合并为待写产物。密钥策略：**config.json 只放 `${ENV_KEY}` 占位符，真实值进 envUpdates**
 * （调用方写入 .env，确立唯一来源；读取时 substituteEnvVars 解析，未设变量剪枝后落回 env 回退链）。
 *
 * 有效值合并：answers > 现有文件值。注意 existing 经 readConfigFile 读取时占位符已被替换成真值，
 * 因此"文件里是占位符"与"文件里是明文"在此收敛为同一处理 —— 真值搬 .env、草稿放占位符，
 * 老明文配置重跑 init 即自动迁移。llm key 跨 provider 不沿用（旧 provider 的 key 不写进新 provider 的 env 名）。
 * 只覆盖问到过的分节；未问到的分节原样保留 → 幂等。写前 safeParse 校验（writeConfigFile 还有第二道）。
 */
export function buildInitDraft(answers: InitAnswers, existing: ConfigFile): InitDraft {
  const envUpdates: Record<string, string> = {};

  const llmEnvKey = PROVIDER_DEFAULTS[answers.provider].envKey;
  const llmKeyValue =
    answers.apiKey || (existing.llm.provider === answers.provider ? existing.llm.apiKey : undefined);
  if (llmKeyValue) envUpdates[llmEnvKey] = llmKeyValue;

  // webSearch 密钥只在分节保留时参与（选 none = 整节丢弃，其 key 不迁移）
  const keepWebSearch = answers.webSearchProvider !== "none";
  const tavily = keepWebSearch ? (answers.tavilyApiKey ?? existing.webSearch.tavilyApiKey) : undefined;
  const serper = keepWebSearch ? (answers.serperApiKey ?? existing.webSearch.serperApiKey) : undefined;
  if (tavily) envUpdates.TAVILY_API_KEY = tavily;
  if (serper) envUpdates.SERPER_API_KEY = serper;

  const ragKeyValue = answers.ragApiKey ?? existing.rag.apiKey;
  if (ragKeyValue) envUpdates.DASHSCOPE_API_KEY = ragKeyValue;

  const rag = ragKeyValue ? { ...existing.rag, apiKey: placeholder("DASHSCOPE_API_KEY") } : existing.rag;

  const draft: ConfigFileInput = {
    llm: {
      provider: answers.provider,
      model: answers.model,
      // 恒写占位符：读取时未设变量会被剪枝，等价于"字段缺席"走 env 回退
      apiKey: placeholder(llmEnvKey),
      ...(answers.baseUrl ? { baseUrl: answers.baseUrl } : {}),
    },
    ...(answers.webSearchProvider !== "none"
      ? {
          webSearch: {
            provider: answers.webSearchProvider,
            ...(tavily ? { tavilyApiKey: placeholder("TAVILY_API_KEY") } : {}),
            ...(serper ? { serperApiKey: placeholder("SERPER_API_KEY") } : {}),
          },
        }
      : {}),
    ...(pick(rag) ? { rag } : {}),
    channels: { web: { ...existing.channels.web, port: answers.webPort } },
    logging: { logRequests: answers.logRequests },
    ...(pick(existing.tools) ? { tools: existing.tools } : {}),
    ...(pick(existing.agent) ? { agent: existing.agent } : {}),
    ...(pick(existing.subagents) ? { subagents: existing.subagents } : {}),
    ...(pick(existing.cron) ? { cron: existing.cron } : {}),
  };

  const result = configSchema.safeParse(draft);
  if (!result.success) {
    throw new ConfigError(`Invalid init answers:\n${formatConfigIssues(result.error)}`);
  }
  return { draft, envUpdates };
}
