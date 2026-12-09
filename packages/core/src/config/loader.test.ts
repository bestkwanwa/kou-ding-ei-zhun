import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./index.js";
import { configFilePath } from "./file.js";

/** 优先级矩阵测试：CLI flags > config.json > env > 代码默认值（全部用显式 tmp cwd，不依赖包目录状态） */
describe("loadConfig with config file", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kda-loader-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeFile(content: unknown): void {
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(configFilePath(dir), JSON.stringify(content), "utf8");
  }

  it("no file → legacy env-only behavior with empty sections", () => {
    vi.stubEnv("ZHIPU_API_KEY", "env-key");
    const config = loadConfig({ cwd: dir });
    expect(config.provider).toBe("zhipu");
    expect(config.apiKey).toBe("env-key");
    expect(config.model).toBe("glm-5.1");
    expect(config.channels).toEqual({ web: {} });
    expect(config.agent).toEqual({});
  });

  it("file apiKey beats env key", () => {
    vi.stubEnv("ZHIPU_API_KEY", "env-key");
    writeFile({ llm: { apiKey: "file-key" } });
    expect(loadConfig({ cwd: dir }).apiKey).toBe("file-key");
  });

  it("file model beats DEFAULT_MODEL env", () => {
    vi.stubEnv("ZHIPU_API_KEY", "k");
    vi.stubEnv("DEFAULT_MODEL", "env-model");
    writeFile({ llm: { model: "file-model" } });
    expect(loadConfig({ cwd: dir }).model).toBe("file-model");
  });

  it("file provider participates in the chain (env DEFAULT_PROVIDER beats file)", () => {
    // 优先级：flag > file > env；此处 env 低于 file
    vi.stubEnv("ZHIPU_API_KEY", "zk");
    vi.stubEnv("OPENAI_API_KEY", "ok");
    vi.stubEnv("DEFAULT_PROVIDER", "zhipu");
    writeFile({ llm: { provider: "openai" } });
    expect(loadConfig({ cwd: dir }).provider).toBe("openai");
  });

  it("CLI overrides beat file (provider and model)", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "ak");
    writeFile({ llm: { provider: "zhipu", model: "file-model", apiKey: "file-key" } });
    const config = loadConfig({ cwd: dir, provider: "anthropic", model: "flag-model" });
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("flag-model");
    expect(config.apiKey).toBe("file-key"); // apiKey 无 flag，file 层生效（仍是 zhipu 节点内声明的 key）
  });

  it("file baseUrl beats provider env base url", () => {
    vi.stubEnv("ZHIPU_API_KEY", "k");
    vi.stubEnv("ZHIPU_BASE_URL", "https://env.test/v4");
    writeFile({ llm: { baseUrl: "https://file.test/v4" } });
    expect(loadConfig({ cwd: dir }).baseUrl).toBe("https://file.test/v4");
  });

  it("resolves ${VAR} references in the file against env", () => {
    vi.stubEnv("ZHIPU_API_KEY", "injected");
    writeFile({ llm: { apiKey: "${ZHIPU_API_KEY}" } });
    expect(loadConfig({ cwd: dir }).apiKey).toBe("injected");
  });

  it("sections pass through into AppConfig", () => {
    vi.stubEnv("ZHIPU_API_KEY", "k");
    writeFile({
      channels: { web: { port: 9000, host: "0.0.0.0" } },
      agent: { maxIterations: 7 },
      subagents: { maxRounds: 2 },
      cron: { maxRuns: 9 },
      rag: { model: "m" },
      webSearch: { provider: "serper" },
      trace: { enabled: false, retentionDays: 14 },
      tools: { previewPort: 8081 },
    });
    const config = loadConfig({ cwd: dir });
    expect(config.channels?.web.port).toBe(9000);
    expect(config.agent?.maxIterations).toBe(7);
    expect(config.subagents?.maxRounds).toBe(2);
    expect(config.cron?.maxRuns).toBe(9);
    expect(config.rag?.model).toBe("m");
    expect(config.webSearch?.provider).toBe("serper");
    expect(config.trace?.enabled).toBe(false);
    expect(config.trace?.retentionDays).toBe(14);
    expect(config.tools?.previewPort).toBe(8081);
  });

  it("prunes unresolved ${VAR} so env fallback still applies", () => {
    vi.stubEnv("ZHIPU_API_KEY", "env-key");
    writeFile({ llm: { apiKey: "${KDA_TEST_NEVER_SET}" } });
    expect(loadConfig({ cwd: dir }).apiKey).toBe("env-key");
  });

  it("missing key error mentions both config file and env", () => {
    vi.stubEnv("ZHIPU_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(() => loadConfig({ cwd: dir })).toThrow(/llm\.apiKey in \.kda\/config\.json/);
  });
});
