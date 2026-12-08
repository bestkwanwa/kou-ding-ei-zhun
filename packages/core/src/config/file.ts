import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { configSchema, CONFIG_FILENAME } from "./schema.js";
import type { ConfigFile, ConfigFileInput } from "./schema.js";

/** 配置加载/校验失败（普通 Error 子类：配置子系统不进 Effect） */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** 把 zod issues 排版成 CLI 友好的多行信息（`path: message` 每行一条） */
export function formatConfigIssues(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .map((i) => `  ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}

/** `${VAR}` / `${VAR:-fallback}`（bash `:-` 语义：unset 或空串取 fallback） */
const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * 递归替换字符串**值**中的环境变量引用（键不动）。
 * 未定义变量替换为空串 —— 由 pruneEmptyStrings 剪枝为"字段缺席"，落回 env/代码默认回退链
 * （对齐 docker-compose 行为，可选集成如 tavilyApiKey 不会因未配置而硬失败）。
 */
export function substituteEnvVars(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_REF, (_, name: string, fallback?: string) => {
      const v = process.env[name];
      return v !== undefined && v !== "" ? v : (fallback ?? "");
    });
  }
  if (Array.isArray(value)) return value.map(substituteEnvVars);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteEnvVars(v);
    return out;
  }
  return value;
}

/** 递归删除值为空串的对象键 / 数组项（配合 substituteEnvVars 实现"字段缺席"语义） */
export function pruneEmptyStrings(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((v) => v !== "").map(pruneEmptyStrings);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === "") continue;
      out[k] = pruneEmptyStrings(v);
    }
    return out;
  }
  return value;
}

export function configFilePath(cwd: string): string {
  return resolve(cwd, ".kda", CONFIG_FILENAME);
}

/**
 * 读取并解析 <cwd>/.kda/config.json。
 * 文件不存在 → { exists: false, config: 全默认 }（保持无配置时的旧行为）；
 * JSON 语法错误 / schema 校验失败 → ConfigError（消息含路径与逐字段原因）。
 */
export function readConfigFile(cwd: string): { exists: boolean; config: ConfigFile } {
  const path = configFilePath(cwd);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, config: configSchema.parse({}) };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Failed to parse config file ${path}: ${(err as Error).message}`);
  }

  const result = configSchema.safeParse(pruneEmptyStrings(substituteEnvVars(parsed)));
  if (!result.success) {
    throw new ConfigError(`Invalid config file ${path}:\n${formatConfigIssues(result.error)}`);
  }
  return { exists: true, config: result.data };
}

/**
 * 写入配置文件（写前 safeParse 纵深防御，调用方拿到的错误同样是 ConfigError）。
 * 只落非空分节，保持文件贴近用户手写的样子。
 */
export function writeConfigFile(cwd: string, input: ConfigFileInput): ConfigFile {
  const pruned = pruneEmptyStrings(input) as ConfigFileInput;
  const result = configSchema.safeParse(pruned);
  if (!result.success) {
    throw new ConfigError(`Refusing to write invalid config:\n${formatConfigIssues(result.error)}`);
  }
  const path = configFilePath(cwd);
  mkdirSync(resolve(cwd, ".kda"), { recursive: true });
  writeFileSync(path, JSON.stringify(pruned, null, 2) + "\n", "utf8");
  return result.data;
}
