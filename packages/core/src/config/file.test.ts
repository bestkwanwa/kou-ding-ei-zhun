import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  substituteEnvVars,
  pruneEmptyStrings,
  readConfigFile,
  writeConfigFile,
  configFilePath,
  ConfigError,
} from "./file.js";

describe("substituteEnvVars", () => {
  it("substitutes ${VAR} from process.env", () => {
    process.env.KDA_TEST_VAR = "hello";
    expect(substituteEnvVars("${KDA_TEST_VAR}")).toBe("hello");
    expect(substituteEnvVars("pre-${KDA_TEST_VAR}-post")).toBe("pre-hello-post");
    delete process.env.KDA_TEST_VAR;
  });

  it("supports ${VAR:-fallback} with bash :- semantics", () => {
    delete process.env.KDA_TEST_UNSET;
    expect(substituteEnvVars("${KDA_TEST_UNSET:-fb}")).toBe("fb");
    process.env.KDA_TEST_EMPTY = "";
    expect(substituteEnvVars("${KDA_TEST_EMPTY:-fb}")).toBe("fb");
    process.env.KDA_TEST_SET = "v";
    expect(substituteEnvVars("${KDA_TEST_SET:-fb}")).toBe("v");
    delete process.env.KDA_TEST_EMPTY;
    delete process.env.KDA_TEST_SET;
  });

  it("unresolved vars become empty strings", () => {
    delete process.env.KDA_TEST_UNSET;
    expect(substituteEnvVars("${KDA_TEST_UNSET}")).toBe("");
    expect(substituteEnvVars("${KDA_TEST_UNSET:-}")).toBe("");
  });

  it("walks nested objects and arrays, transforming values only (keys untouched)", () => {
    process.env.KDA_TEST_VAR = "x";
    const input = { "${KDA_TEST_VAR}": "${KDA_TEST_VAR}", nested: { a: "${KDA_TEST_VAR}" }, arr: ["${KDA_TEST_VAR}", 1] };
    const out = substituteEnvVars(input) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["${KDA_TEST_VAR}", "nested", "arr"]);
    expect(out.nested).toEqual({ a: "x" });
    expect(out.arr).toEqual(["x", 1]);
    delete process.env.KDA_TEST_VAR;
  });

  it("leaves non-strings alone", () => {
    expect(substituteEnvVars({ n: 1, b: true, z: null })).toEqual({ n: 1, b: true, z: null });
  });
});

describe("pruneEmptyStrings", () => {
  it("deletes empty-string entries recursively", () => {
    expect(pruneEmptyStrings({ a: "", b: { c: "", d: "x" }, e: ["", "y"] })).toEqual({ b: { d: "x" }, e: ["y"] });
  });

  it("keeps falsy-but-not-empty values", () => {
    expect(pruneEmptyStrings({ n: 0, b: false, z: null })).toEqual({ n: 0, b: false, z: null });
  });
});

describe("readConfigFile / writeConfigFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kda-config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("missing file → exists:false with all-default config", () => {
    const { exists, config } = readConfigFile(dir);
    expect(exists).toBe(false);
    expect(config.llm).toEqual({});
    expect(config.channels.web).toEqual({});
  });

  it("roundtrips write → read", () => {
    writeConfigFile(dir, { llm: { provider: "openai", model: "gpt-5.1", apiKey: "sk" }, channels: { web: { port: 9000 } } });
    const { exists, config } = readConfigFile(dir);
    expect(exists).toBe(true);
    expect(config.llm).toEqual({ provider: "openai", model: "gpt-5.1", apiKey: "sk" });
    expect(config.channels.web.port).toBe(9000);
  });

  it("written file is pretty JSON ending with newline", () => {
    writeConfigFile(dir, { logging: { logRequests: false } });
    const raw = readFileSync(configFilePath(dir), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual({ logging: { logRequests: false } });
  });

  it("writeConfigFile creates .kda/ if missing", () => {
    writeConfigFile(dir, {});
    expect(readConfigFile(dir).exists).toBe(true);
  });

  it("writeConfigFile validates before writing (ConfigError, nothing on disk)", () => {
    expect(() => writeConfigFile(dir, { channels: { web: { port: 99999 } } })).toThrow(ConfigError);
    expect(readConfigFile(dir).exists).toBe(false);
  });

  it("substitutes ${VAR} and prunes unresolved fields on read", () => {
    process.env.KDA_TEST_KEY = "resolved";
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(
      configFilePath(dir),
      JSON.stringify({ llm: { apiKey: "${KDA_TEST_KEY}", model: "${KDA_TEST_UNSET_VAR}" }, logging: { logRequests: false } }),
      "utf8",
    );
    const { config } = readConfigFile(dir);
    expect(config.llm.apiKey).toBe("resolved");
    expect(config.llm.model).toBeUndefined(); // 未设变量 → 剪枝 = 字段缺席
    expect(config.logging.logRequests).toBe(false);
    delete process.env.KDA_TEST_KEY;
  });

  it("invalid JSON → ConfigError naming the path", () => {
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(configFilePath(dir), "{not json", "utf8");
    expect(() => readConfigFile(dir)).toThrow(ConfigError);
    expect(() => readConfigFile(dir)).toThrow(/config\.json/);
  });

  it("schema-invalid file → ConfigError listing field paths", () => {
    mkdirSync(join(dir, ".kda"), { recursive: true });
    writeFileSync(configFilePath(dir), JSON.stringify({ channels: { web: { port: 0 } } }), "utf8");
    expect(() => readConfigFile(dir)).toThrow(/channels\.web\.port/);
  });
});
