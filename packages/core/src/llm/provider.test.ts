import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelFactory } from "./provider.js";
import type { AppConfig, ProviderName } from "../config/index.js";

describe("createModelFactory", () => {
  let dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  it("constructs a model for every supported provider (offline, no request)", () => {
    for (const provider of ["zhipu", "openai", "anthropic"] as ProviderName[]) {
      const cwd = mkdtempSync(join(tmpdir(), `kda-provider-${provider}-`));
      dirs.push(cwd);
      const config: AppConfig = { provider, model: "test-model", apiKey: "test-key", cwd };
      const model = createModelFactory(config)("test-model");
      expect(model).toBeTruthy();
      expect(typeof model.doGenerate).toBe("function");
    }
  });

  it("default (logRequests unset): eagerly wires logging fetch (.kda/logs/ created)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "kda-provider-log-default-"));
    dirs.push(cwd);
    const config: AppConfig = { provider: "zhipu", model: "m", apiKey: "k", cwd };
    createModelFactory(config)("m");
    // mkdirSync 在 wrapper 构造时即执行（request.log 文件本身受模块级"新会话"标记控制，进程内只写一次）
    expect(existsSync(join(cwd, ".kda", "logs"))).toBe(true);
  });

  it("logging.logRequests=false: logging fetch not created at all", () => {
    const cwd = mkdtempSync(join(tmpdir(), "kda-provider-log-off-"));
    dirs.push(cwd);
    const config: AppConfig = {
      provider: "zhipu", model: "m", apiKey: "k", cwd,
      logging: { logRequests: false },
    };
    createModelFactory(config)("m");
    expect(existsSync(join(cwd, ".kda", "logs"))).toBe(false);
  });
});
