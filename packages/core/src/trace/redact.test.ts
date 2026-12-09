import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSecrets, createRedactor, REDACTED } from "./redact.js";
import { configSchema } from "../config/schema.js";

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "kda-redact-"));
  dirs.push(d);
  return d;
}

/** 写一份只含密钥字段的 config 文件（直接用 schema 校验通过的形状手写 JSON） */
function writeConfig(dir: string, secrets: Record<string, unknown>) {
  mkdirSync(join(dir, ".kda"), { recursive: true });
  const file = { llm: { apiKey: secrets.llm }, webSearch: { tavilyApiKey: secrets.tavily }, rag: {} };
  writeFileSync(join(dir, ".kda", "config.json"), JSON.stringify(file));
  // sanity：写进文件的形状必须能过 schema（否则测试自身配置就错了）
  expect(configSchema.safeParse(file).success).toBe(true);
}

describe("createRedactor", () => {
  it("键名规则：命中敏感键名即整值替换（含嵌套与 Tavily POST body 形态）", () => {
    const redact = createRedactor([]);
    const out = redact({
      api_key: "tvly-secret-value",
      nested: { authorization: "Bearer abc", fine: "ok" },
      accessToken: "cred-xyz",
      tokenCount: 42,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }) as Record<string, unknown>;
    expect(out.api_key).toBe(REDACTED);
    expect((out.nested as Record<string, unknown>).authorization).toBe(REDACTED);
    expect((out.nested as Record<string, unknown>).fine).toBe("ok");
    expect(out.accessToken).toBe(REDACTED);
    // token 计量形态（usage 统计字段）不脱敏
    expect(out.tokenCount).toBe(42);
    expect(out.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });

  it("字符串规则：sk- / Bearer / JWT", () => {
    const redact = createRedactor([]);
    expect(redact("prefix sk-abcdefgh12345678 suffix")).toBe(`prefix ${REDACTED} suffix`);
    expect(redact("Authorization: Bearer abcdefghijklmn== end")).toBe(`Authorization: Bearer ${REDACTED} end`);
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV";
    expect(redact(`token=${jwt}`)).toBe(`token=${REDACTED}`);
  });

  it("secret 字面量：字符串内整段替换（长者优先）", () => {
    const redact = createRedactor(["short-secret", "short-secret-longer"]);
    expect(redact({ model: "glm-5.1", note: "uses short-secret-longer here" }))
      .toEqual({ model: "glm-5.1", note: `uses ${REDACTED} here` });
  });

  it("循环引用与深度上限", () => {
    const redact = createRedactor([]);
    const cyc: Record<string, unknown> = { name: "a" };
    cyc.self = cyc;
    const out = redact(cyc) as Record<string, unknown>;
    expect(out.self).toBe("[CYCLE]");

    let deep: unknown = { v: "x" };
    for (let i = 0; i < 20; i++) deep = { nested: deep };
    expect(redact(deep)).toMatchObject({}); // 不抛即过，具体截断层不敏感
    expect(JSON.stringify(redact(deep))).toContain("[DEPTH]");
  });

  it("超长字符串截断，且替换先于截断执行", () => {
    const redact = createRedactor(["the-secret"]);
    const huge = `${"x".repeat(300_000)} the-secret tail`;
    const out = redact(huge) as string;
    expect(out.length).toBeLessThan(300_000);
    expect(out).not.toContain("the-secret");
    expect(out).toContain("truncated");
  });

  it("非普通对象（Date/Error/Map）降级为字符串且过字符串规则", () => {
    const redact = createRedactor([]);
    const out = redact({ when: new Date(0), err: new Error("sk-abcdefghijklmnop") }) as Record<string, unknown>;
    expect(typeof out.when).toBe("string");
    expect(out.err).not.toContain("sk-abcdefghijklmnop");
  });

  it("原值不被改动（脱敏产出新对象）", () => {
    const redact = createRedactor(["k"]);
    const input = { apiKey: "k", list: ["k"] };
    redact(input);
    expect(input.apiKey).toBe("k");
    expect(input.list[0]).toBe("k");
  });
});

describe("collectSecrets", () => {
  it("env + config 文件两个来源，去重且长度降序", () => {
    const dir = makeDir();
    writeConfig(dir, { llm: "config-file-secret-key", tavily: "tvly-test-key-123456" });
    process.env.KDA_TEST_COLLECT_KEY = "env-secret-value-1";
    try {
      const secrets = collectSecrets(dir);
      expect(secrets).toContain("config-file-secret-key");
      expect(secrets).toContain("tvly-test-key-123456");
      expect(secrets).toContain("env-secret-value-1");
      for (let i = 1; i < secrets.length; i++) {
        expect(secrets[i - 1].length).toBeGreaterThanOrEqual(secrets[i].length);
      }
    } finally {
      delete process.env.KDA_TEST_COLLECT_KEY;
    }
  });

  it("config 文件损坏时静默回退 env 来源", () => {
    const dir = makeDir();
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(join(dir, ".kda", "config.json"), "{ not valid json");
    process.env.KDA_TEST_FALLBACK_KEY = "env-secret-value-2";
    try {
      expect(collectSecrets(dir)).toContain("env-secret-value-2");
    } finally {
      delete process.env.KDA_TEST_FALLBACK_KEY;
    }
  });
});
