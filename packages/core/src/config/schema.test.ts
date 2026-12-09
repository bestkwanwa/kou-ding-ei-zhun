import { describe, it, expect } from "vitest";
import { configSchema } from "./schema.js";

describe("configSchema", () => {
  it("accepts an empty object and defaults every section to {}", () => {
    const parsed = configSchema.parse({});
    expect(parsed).toEqual({
      llm: {},
      channels: { web: {} },
      tools: {},
      agent: {},
      subagents: {},
      cron: {},
      rag: {},
      webSearch: {},
      trace: {},
    });
  });

  it("accepts a fully populated config", () => {
    const parsed = configSchema.parse({
      llm: { provider: "zhipu", model: "glm-5.1", apiKey: "k", baseUrl: "https://x.test" },
      channels: { web: { port: 9000, host: "0.0.0.0" } },
      tools: { previewPort: 8081 },
      agent: { maxIterations: 10, maxTotalTokens: 1000, compressThreshold: 0.5, keepToolResultRounds: 1 },
      subagents: { maxRounds: 5, llmTimeoutMs: 5000, maxConcurrent: 1, maxDepth: 0, historyLimit: 2 },
      cron: { maxConsecutiveFailures: 2, maxRuns: 10, maxOutputChars: 200 },
      rag: { apiKey: "k", endpoint: "https://e.test", model: "m", dbFilename: "d.db" },
      webSearch: { provider: "serper", serperApiKey: "k" },
      trace: { enabled: false, retentionDays: 14 },
    });
    expect(parsed.channels.web.port).toBe(9000);
    expect(parsed.trace.enabled).toBe(false);
    expect(parsed.trace.retentionDays).toBe(14);
  });

  it("rejects unknown top-level sections", () => {
    expect(configSchema.safeParse({ lmn: {} }).success).toBe(false);
  });

  it("rejects typo'd field names (strictObject)", () => {
    expect(configSchema.safeParse({ agent: { maxIteration: 10 } }).success).toBe(false);
    expect(configSchema.safeParse({ channels: { web: { prot: 1 } } }).success).toBe(false);
  });

  it("validates port range", () => {
    expect(configSchema.safeParse({ channels: { web: { port: 0 } } }).success).toBe(false);
    expect(configSchema.safeParse({ channels: { web: { port: 65536 } } }).success).toBe(false);
    expect(configSchema.safeParse({ channels: { web: { port: 8787.5 } } }).success).toBe(false);
    expect(configSchema.safeParse({ channels: { web: { port: "8787" } } }).success).toBe(false);
  });

  it("validates enums and numeric bounds", () => {
    expect(configSchema.safeParse({ llm: { provider: "gemini" } }).success).toBe(false);
    expect(configSchema.safeParse({ webSearch: { provider: "google" } }).success).toBe(false);
    expect(configSchema.safeParse({ agent: { compressThreshold: 1.5 } }).success).toBe(false);
    expect(configSchema.safeParse({ agent: { maxTotalTokens: 100 } }).success).toBe(false);
    expect(configSchema.safeParse({ trace: { enabled: "yes" } }).success).toBe(false);
    expect(configSchema.safeParse({ trace: { retentionDays: 0 } }).success).toBe(false);
  });

  it("rejects empty strings for min(1) fields", () => {
    expect(configSchema.safeParse({ llm: { apiKey: "" } }).success).toBe(false);
  });
});
