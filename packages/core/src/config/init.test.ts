import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitDefaults, buildInitDraft } from "./init.js";
import { readConfigFile, writeConfigFile, configFilePath, ConfigError } from "./file.js";
import type { ConfigFile } from "./schema.js";

const EMPTY_FILE: ConfigFile = {
  llm: {},
  channels: { web: {} },
  tools: {},
  agent: {},
  subagents: {},
  cron: {},
  rag: {},
  webSearch: {},
  logging: {},
};

const BASE_ANSWERS = {
  provider: "zhipu" as const,
  model: "glm-5.1",
  apiKey: "sk-typed",
  webSearchProvider: "none" as const,
  webPort: 8787,
  logRequests: true,
};

describe("resolveInitDefaults", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kda-init-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("no file, no env → builtin defaults", () => {
    for (const k of ["DEFAULT_PROVIDER", "ZHIPU_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) vi.stubEnv(k, "");
    const { defaults, fileExists } = resolveInitDefaults(dir);
    expect(fileExists).toBe(false);
    expect(defaults.provider).toBe("zhipu");
    expect(defaults.model).toBe("glm-5.1");
    expect(defaults.apiKey).toBeNull();
    expect(defaults.apiKeySource).toBeNull();
    expect(defaults.webSearchProvider).toBe("none");
    expect(defaults.webPort).toBe(8787);
    expect(defaults.logRequests).toBe(true);
  });

  it("env wins when file absent: provider by DEFAULT_PROVIDER, key by provider env", () => {
    vi.stubEnv("DEFAULT_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "env-openai-key");
    const { defaults } = resolveInitDefaults(dir);
    expect(defaults.provider).toBe("openai");
    expect(defaults.model).toBe("gpt-5.1"); // 跟随 provider 的默认模型
    expect(defaults.apiKey).toBe("env-openai-key");
    expect(defaults.apiKeySource).toBe("env");
  });

  it("invalid DEFAULT_PROVIDER falls back instead of throwing", () => {
    vi.stubEnv("DEFAULT_PROVIDER", "gemini");
    expect(resolveInitDefaults(dir).defaults.provider).toBe("zhipu");
  });

  it("file values beat env and are marked source=file", () => {
    vi.stubEnv("ZHIPU_API_KEY", "env-key");
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(configFilePath(dir), JSON.stringify({
      llm: { provider: "anthropic", model: "file-model", apiKey: "file-key", baseUrl: "https://file.test" },
      channels: { web: { port: 9000, host: "0.0.0.0" } },
      logging: { logRequests: false },
      agent: { maxIterations: 7 },
    }), "utf8");
    const { defaults, existing, fileExists } = resolveInitDefaults(dir);
    expect(fileExists).toBe(true);
    expect(defaults.provider).toBe("anthropic");
    expect(defaults.model).toBe("file-model");
    expect(defaults.apiKey).toBe("file-key");
    expect(defaults.apiKeySource).toBe("file");
    expect(defaults.baseUrl).toBe("https://file.test");
    expect(defaults.webPort).toBe(9000);
    expect(defaults.logRequests).toBe(false);
    expect(existing.agent.maxIterations).toBe(7);
  });

  it("webSearch provider detected from env keys (tavily first)", () => {
    vi.stubEnv("SERPER_API_KEY", "sk-serper");
    expect(resolveInitDefaults(dir).defaults.webSearchProvider).toBe("serper");
    vi.stubEnv("TAVILY_API_KEY", "sk-tavily");
    expect(resolveInitDefaults(dir).defaults.webSearchProvider).toBe("tavily");
  });
});

describe("buildInitDraft (密钥只进 envUpdates，草稿放占位符)", () => {
  it("typed key → placeholder in draft + real value in envUpdates", () => {
    const { draft, envUpdates } = buildInitDraft(BASE_ANSWERS, EMPTY_FILE);
    expect(draft.llm).toEqual({ provider: "zhipu", model: "glm-5.1", apiKey: "${ZHIPU_API_KEY}" });
    expect(envUpdates).toEqual({ ZHIPU_API_KEY: "sk-typed" });
  });

  it("empty apiKey + empty existing → placeholder always written, no envUpdates", () => {
    const { draft, envUpdates } = buildInitDraft({ ...BASE_ANSWERS, apiKey: "" }, EMPTY_FILE);
    expect(draft.llm.apiKey).toBe("${ZHIPU_API_KEY}");
    expect(envUpdates).toEqual({});
  });

  it("empty apiKey falls back to existing file value (same provider) — 明文迁移", () => {
    const existing: ConfigFile = { ...EMPTY_FILE, llm: { provider: "zhipu", apiKey: "plaintext-old" } };
    const { draft, envUpdates } = buildInitDraft({ ...BASE_ANSWERS, apiKey: "" }, existing);
    expect(draft.llm.apiKey).toBe("${ZHIPU_API_KEY}");
    expect(envUpdates).toEqual({ ZHIPU_API_KEY: "plaintext-old" });
  });

  it("existing key of a DIFFERENT provider is not carried over on switch", () => {
    const existing: ConfigFile = { ...EMPTY_FILE, llm: { provider: "zhipu", apiKey: "zhipu-key" } };
    const { draft, envUpdates } = buildInitDraft(
      { ...BASE_ANSWERS, provider: "openai", model: "gpt-5.1", apiKey: "" },
      existing,
    );
    expect(draft.llm.apiKey).toBe("${OPENAI_API_KEY}");
    expect(envUpdates).toEqual({}); // 旧 zhipu key 不写进 OPENAI_API_KEY
  });

  it("baseUrl optional, still plain (非密钥)", () => {
    const { draft } = buildInitDraft({ ...BASE_ANSWERS, baseUrl: "https://b.test" }, EMPTY_FILE);
    expect(draft.llm).toEqual({
      provider: "zhipu", model: "glm-5.1", apiKey: "${ZHIPU_API_KEY}", baseUrl: "https://b.test",
    });
  });

  it("webSearch 'none' omits the section (restores env detection)", () => {
    const existing = { ...EMPTY_FILE, webSearch: { provider: "tavily" as const, tavilyApiKey: "old" } };
    const { draft, envUpdates } = buildInitDraft(BASE_ANSWERS, existing);
    expect(draft.webSearch).toBeUndefined();
    expect(envUpdates).toEqual({ ZHIPU_API_KEY: "sk-typed" }); // 被丢弃的 tavily key 不迁移
  });

  it("webSearch chosen + typed key → placeholder + envUpdates; skipped key migrates existing value", () => {
    const typed = buildInitDraft(
      { ...BASE_ANSWERS, webSearchProvider: "serper", serperApiKey: "sk-s" },
      EMPTY_FILE,
    );
    expect(typed.draft.webSearch).toEqual({ provider: "serper", serperApiKey: "${SERPER_API_KEY}" });
    expect(typed.envUpdates).toEqual({ ZHIPU_API_KEY: "sk-typed", SERPER_API_KEY: "sk-s" });

    // 跳过（undefined）但 existing 有明文 → 迁移
    const existing = { ...EMPTY_FILE, webSearch: { provider: "serper" as const, serperApiKey: "old-plain" } };
    const migrated = buildInitDraft({ ...BASE_ANSWERS, webSearchProvider: "serper" }, existing);
    expect(migrated.draft.webSearch).toEqual({ provider: "serper", serperApiKey: "${SERPER_API_KEY}" });
    expect(migrated.envUpdates).toEqual({ ZHIPU_API_KEY: "sk-typed", SERPER_API_KEY: "old-plain" });
  });

  it("rag key: typed → placeholder + envUpdates；skipped + 无 existing → 分节省略", () => {
    const typed = buildInitDraft({ ...BASE_ANSWERS, ragApiKey: "sk-r" }, EMPTY_FILE);
    expect(typed.draft.rag).toEqual({ apiKey: "${DASHSCOPE_API_KEY}" });
    expect(typed.envUpdates.DASHSCOPE_API_KEY).toBe("sk-r");

    const skipped = buildInitDraft(BASE_ANSWERS, EMPTY_FILE);
    expect(skipped.draft.rag).toBeUndefined();
    expect(skipped.envUpdates).toEqual({ ZHIPU_API_KEY: "sk-typed" });
  });

  it("unasked sections and fields survive (idempotent re-run)", () => {
    const existing: ConfigFile = {
      ...EMPTY_FILE,
      agent: { maxIterations: 7 },
      cron: { maxRuns: 9 },
      tools: { previewPort: 8081 },
      rag: { endpoint: "https://e.test", model: "m" },
      channels: { web: { host: "0.0.0.0" } },
    };
    const { draft } = buildInitDraft(BASE_ANSWERS, existing);
    expect(draft.agent).toEqual({ maxIterations: 7 });
    expect(draft.cron).toEqual({ maxRuns: 9 });
    expect(draft.tools).toEqual({ previewPort: 8081 });
    expect(draft.rag).toEqual({ endpoint: "https://e.test", model: "m" });
    expect(draft.channels).toEqual({ web: { host: "0.0.0.0", port: 8787 } });
  });

  it("rejects invalid answers (port out of range) with field path", () => {
    expect(() => buildInitDraft({ ...BASE_ANSWERS, webPort: 99999 }, EMPTY_FILE)).toThrow(ConfigError);
    expect(() => buildInitDraft({ ...BASE_ANSWERS, webPort: 99999 }, EMPTY_FILE)).toThrow(/channels\.web\.port/);
  });

  it("roundtrip: draft+envUpdates → write → read resolves placeholder from injected env", () => {
    const dir = mkdtempSync(join(tmpdir(), "kda-init-rt-"));
    try {
      vi.stubEnv("ZHIPU_API_KEY", "");
      const { draft, envUpdates } = buildInitDraft(
        { ...BASE_ANSWERS, webSearchProvider: "tavily", tavilyApiKey: "sk-t", ragApiKey: "sk-r" },
        EMPTY_FILE,
      );
      writeConfigFile(dir, draft);
      // 模拟 updateDotenvFile 的进程内注入（真实函数在 env-file.ts 另测）
      for (const [k, v] of Object.entries(envUpdates)) process.env[k] = v;
      const { config } = readConfigFile(dir);
      expect(config.llm.apiKey).toBe("sk-typed");
      expect(config.webSearch).toEqual({ provider: "tavily", tavilyApiKey: "sk-t" });
      expect(config.rag).toEqual({ apiKey: "sk-r" });
      expect(config.channels.web.port).toBe(8787);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
