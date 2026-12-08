import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateDotenvFile } from "./env-file.js";

describe("updateDotenvFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kda-envfile-"));
  });
  afterEach(() => {
    delete process.env.KDA_TEST_EF;
    delete process.env.KDA_TEST_EF2;
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates .env with header comment when missing", () => {
    const written = updateDotenvFile(dir, { KDA_TEST_EF: "v1" });
    expect(written).toEqual(["KDA_TEST_EF"]);
    const raw = readFileSync(join(dir, ".env"), "utf8");
    expect(raw).toBe("# 由 kda init 写入（密钥唯一来源；本文件不应提交）\nKDA_TEST_EF=v1\n");
    delete process.env.KDA_TEST_EF;
  });

  it("replaces existing KEY= in place, preserving everything else byte-for-byte", () => {
    const original = [
      "# comment",
      "",
      "OTHER_VAR=keep",
      "export KDA_TEST_EF=old",
      "TRAILING=1",
    ].join("\n") + "\n";
    writeFileSync(join(dir, ".env"), original, "utf8");

    updateDotenvFile(dir, { KDA_TEST_EF: "new" });

    const raw = readFileSync(join(dir, ".env"), "utf8");
    expect(raw).toBe("# comment\n\nOTHER_VAR=keep\nexport KDA_TEST_EF=new\nTRAILING=1\n");
    delete process.env.KDA_TEST_EF;
  });

  it("appends new keys at the end", () => {
    writeFileSync(join(dir, ".env"), "EXISTING=1\n", "utf8");
    updateDotenvFile(dir, { KDA_TEST_EF: "a", KDA_TEST_EF2: "b" });
    const raw = readFileSync(join(dir, ".env"), "utf8");
    expect(raw).toBe("EXISTING=1\nKDA_TEST_EF=a\nKDA_TEST_EF2=b\n");
    delete process.env.KDA_TEST_EF;
    delete process.env.KDA_TEST_EF2;
  });

  it("injects values into process.env (same-process visibility)", () => {
    updateDotenvFile(dir, { KDA_TEST_EF: "in-memory" });
    expect(process.env.KDA_TEST_EF).toBe("in-memory");
  });

  it("empty entries is a no-op (no file created)", () => {
    expect(updateDotenvFile(dir, {})).toEqual([]);
    expect(() => readFileSync(join(dir, ".env"), "utf8")).toThrow();
  });

  it("file without trailing newline gets one on append", () => {
    writeFileSync(join(dir, ".env"), "A=1", "utf8"); // 无结尾换行
    updateDotenvFile(dir, { KDA_TEST_EF: "v" });
    const raw = readFileSync(join(dir, ".env"), "utf8");
    expect(raw).toBe("A=1\nKDA_TEST_EF=v\n");
    delete process.env.KDA_TEST_EF;
  });
});
