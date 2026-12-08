import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const NEW_FILE_HEADER = "# 由 kda init 写入（密钥唯一来源；本文件不应提交）";

/** `KEY=value` 行（容忍 `export ` 前缀与 key 前的空白） */
const ENV_LINE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/**
 * 把 entries 合并进 <dir>/.env：已有 KEY= 行原位替换，其余内容（注释/空行/别的变量）逐字节保留；
 * 文件不存在则带注释头新建。写入后同步注入 process.env —— 首次运行引导在同一进程内写完 .env
 * 后无需重启，loadConfig 重试即可解析 `${KEY}` 占位符（启动时的 dotenv 已执行过，看不到新值）。
 * 返回实际写入的 key 列表。
 */
export function updateDotenvFile(dir: string, entries: Record<string, string>): string[] {
  const keys = Object.keys(entries);
  if (keys.length === 0) return [];

  const path = resolve(dir, ".env");
  const raw = existsSync(path) ? readFileSync(path, "utf8") : NEW_FILE_HEADER;
  const lines = raw.split("\n");
  if (lines[lines.length - 1] === "") lines.pop(); // 结尾换行 split 出的空元素，join 后统一补回
  const pending = new Map<string, string>(Object.entries(entries));

  // 原位替换：保留行的位置与前缀风格，避免重排用户手写的 .env
  for (let i = 0; i < lines.length; i++) {
    const m = ENV_LINE.exec(lines[i]!);
    if (!m) continue;
    const [, prefix, key] = m;
    if (!pending.has(key)) continue;
    lines[i] = `${prefix}${key}=${pending.get(key)!}`;
    pending.delete(key);
  }

  // 新 key 追加到末尾；恒以换行结尾
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  writeFileSync(path, lines.join("\n") + "\n", "utf8");

  // 进程内同步注入（真实 env 优先级不变：dotenv 不覆盖已设变量，这里显式写回刚确认的值）
  for (const [key, value] of Object.entries(entries)) process.env[key] = value;

  return keys;
}
