import { readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** 默认保留天数（来源 .kda/config.json trace.retentionDays，缺省 7） */
export const DEFAULT_RETENTION_DAYS = 7;

/**
 * 清理超龄 trace 文件（runAgent 启动时调用一次；此量级无需周期扫描）。
 * 返回删除的文件数；目录不存在（从未开过 trace）静默返回 0。
 */
export function cleanupOldTraces(
  cwd: string,
  opts?: { maxAgeMs?: number; now?: () => number },
): number {
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const now = opts?.now ?? Date.now;
  const dir = resolve(cwd, ".kda", "traces");

  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (now() - st.mtimeMs > maxAgeMs) {
        rmSync(path);
        removed++;
      }
    } catch {
      // 单文件失败跳过，不影响其余清理
    }
  }
  return removed;
}
