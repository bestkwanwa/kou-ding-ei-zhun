import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";
import { readConfigFile } from "../config/index.js";

// ---------------------------------------------------------------------------
// Secret 收集：env + .kda/config.json 两个来源（惰性读取、按 cwd 缓存）
// ---------------------------------------------------------------------------

/** 变量名命中即视为机密值的 env 键名（值本身长度 ≥8 才收集，避免误收短开关值） */
const SECRET_ENV_NAME = /(_KEY|_TOKEN|_SECRET|_PASSWORD)$/i;
/** config 文件里携带密钥的字段（readConfigFile 已做 ${ENV} 占位符替换，取到即真实值） */
const SECRET_CONFIG_FIELDS = (c: ReturnType<typeof readConfigFile>["config"]) => [
  c.llm.apiKey,
  c.webSearch.tavilyApiKey,
  c.webSearch.serperApiKey,
  c.rag.apiKey,
];

const secretsCache = new Map<string, string[]>();

/**
 * 收集当前已知的机密字面量（用于字符串内整段替换）。
 * dotenv 不覆盖已设变量：进程 cwd 的 .env 由 config/index.ts 顶部副作用加载，
 * 这里补读 --cwd 目录的 .env（与 loadConfig 同做法）。
 */
export function collectSecrets(cwd = process.cwd()): string[] {
  const cached = secretsCache.get(cwd);
  if (cached) return cached;

  loadDotenv({ path: resolve(cwd, ".env"), quiet: true });

  const secrets: string[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || !SECRET_ENV_NAME.test(name)) continue;
    if (value.length >= 8) secrets.push(value);
  }
  try {
    const { config } = readConfigFile(cwd);
    for (const v of SECRET_CONFIG_FIELDS(config)) {
      if (typeof v === "string" && v.length >= 8) secrets.push(v);
    }
  } catch {
    // 配置文件损坏等场景：仅用 env 侧密钥，不让脱敏初始化失败
  }

  // 去重 + 长度降序（一个 secret 是另一个前缀时先匹配长者）
  const deduped = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  secretsCache.set(cwd, deduped);
  return deduped;
}

// ---------------------------------------------------------------------------
// Redactor：递归遍历 + 单一咽喉（Tracer.emit 一律经过这里，埋点无法绕过）
// ---------------------------------------------------------------------------

export const REDACTED = "[REDACTED]";
const CYCLE_MARK = "[CYCLE]";
const DEPTH_MARK = "[DEPTH]";
const MAX_DEPTH = 16;
const MAX_STRING_CHARS = 256 * 1024;

/** 键名命中即整值替换（不限类型）；token 单独处理（见 TOKEN_QUANTITY） */
const SENSITIVE_WORD = /(api[-_]?key|secret|pass(word|wd)?|credentials?|authorization)/i;
/**
 * token 计量形态不算机密（否则 usage 统计字段全军覆没）：
 * inputTokens / totalTokens / maxTokens / tokens / tokenCount / tokenUsage …；
 * 裸 "token" 与 accessToken / bot_token 等凭证形态仍然脱敏
 */
const TOKEN_QUANTITY =
  /^(input|output|total|max|prompt|completion|cached|reasoning|estimated|context|accumulated)[_-]?tokens?$|^tokens$|^token[_-]?(count|usage|limit|budget|stats?)$/i;
/** 字符串内已知密钥形态：OpenAI 风格 sk- 前缀 */
const SK_KEY = /\bsk-[A-Za-z0-9_-]{8,}/g;
/** Authorization: Bearer xxx */
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** JWT（三段 base64url，头以 eyJ 开头） */
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 从任务输入等原始值里收割凭证形态的裸值（Bearer xxx / sk-xxx / JWT 的 token 部分）。
 * 用户把密钥粘进提示词时，模型可能在回复里复述裸值（无前缀无键名）——
 * 收进字面量表后，复述形态也能被替换（键名/前缀规则之外的补充防线）。
 */
export function harvestSecretLiterals(values: unknown[]): string[] {
  const found: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(/Bearer\s+([A-Za-z0-9._~+/=-]{8,})/gi)) found.push(m[1]!);
      for (const m of v.matchAll(/\bsk-([A-Za-z0-9_-]{8,})/g)) found.push(m[1]!);
      for (const m of v.matchAll(/\b(eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})\b/g)) found.push(m[1]!);
    } else if (Array.isArray(v)) {
      v.forEach(visit);
    } else if (v !== null && typeof v === "object") {
      Object.values(v).forEach(visit);
    }
  };
  values.forEach(visit);
  return [...new Set(found)];
}

export type Redactor = (value: unknown) => unknown;

/** 基于已知 secret 字面量构造脱敏函数（Tracer 构造时调用一次，规则复用） */
export function createRedactor(secrets: string[]): Redactor {
  // 长度降序：alternation 左优先，一个 secret 是另一个前缀时必须先匹配长者
  const sorted = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  const literalRe = sorted.length > 0
    ? new RegExp(sorted.map(escapeRegExp).join("|"), "g")
    : null;

  return function redact(value: unknown): unknown {
    return walk(value, 0, new WeakSet());
  };

  function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return value; // number/boolean/undefined/bigint
    if (depth >= MAX_DEPTH) return DEPTH_MARK;
    if (seen.has(value)) return CYCLE_MARK;
    seen.add(value);

    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1, seen));

    // 只深走普通对象；Date/Error/Map 等其余对象降级为字符串（比 JSON.stringify 的 "{}" 保留更多信息）
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return redactString(String(value));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? REDACTED : walk(v, depth + 1, seen);
    }
    return out;
  }

  function isSensitiveKey(k: string): boolean {
    if (SENSITIVE_WORD.test(k)) return true;
    if (/token/i.test(k)) return !TOKEN_QUANTITY.test(k);
    return false;
  }

  function redactString(s: string): string {
    let out = s.replace(SK_KEY, REDACTED);
    out = out.replace(BEARER, `Bearer ${REDACTED}`);
    out = out.replace(JWT, REDACTED);
    if (literalRe) out = out.replace(literalRe, () => REDACTED); // 函数形式避免替换串里 $ 序列
    if (out.length > MAX_STRING_CHARS) {
      out = out.slice(0, MAX_STRING_CHARS) + `…[${out.length - MAX_STRING_CHARS}c truncated]`;
    }
    return out;
  }
}
