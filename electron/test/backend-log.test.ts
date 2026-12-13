import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBackendLog, redactLogText } from "../src/backend-log.ts";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("桌面端后端日志", () => {
  it("超过上限轮转成 backend.1.log，只保留一份旧的", () => {
    dir = mkdtempSync(join(tmpdir(), "hob-backend-log-"));
    const log = openBackendLog(dir, 100);
    log.write("a".repeat(60));
    log.write("b".repeat(60));
    expect(readFileSync(join(dir, "backend.1.log"), "utf8")).toBe("a".repeat(60));
    expect(readFileSync(log.path, "utf8")).toBe("b".repeat(60));
    log.write("c".repeat(120));
    expect(readFileSync(join(dir, "backend.1.log"), "utf8")).toBe("b".repeat(60));
    expect(readFileSync(log.path, "utf8")).toBe("c".repeat(120));
  });

  it("启动时旧日志已经超限：先轮转再写，不把旧内容顶掉", () => {
    dir = mkdtempSync(join(tmpdir(), "hob-backend-log-"));
    writeFileSync(join(dir, "backend.log"), "old".repeat(50));
    const log = openBackendLog(dir, 100);
    expect(readFileSync(join(dir, "backend.1.log"), "utf8")).toBe("old".repeat(50));
    expect(existsSync(log.path)).toBe(false);
    log.write("new\n");
    expect(readFileSync(log.path, "utf8")).toBe("new\n");
  });

  it("凭据打码：Key、Bearer、password 字段不原样落盘", () => {
    const text = redactLogText('apiKey: "sk-abcdefgh12345678" Authorization: Bearer abcdefghijklmnop password=hunter2secret');
    expect(text).not.toContain("sk-abcdefgh12345678");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("hunter2secret");
    expect(text).toContain("[redacted]");
    // 普通日志照原样
    expect(redactLogText("Hob 1.24.1 backend starting · port 30148 · win32 x64")).toBe("Hob 1.24.1 backend starting · port 30148 · win32 x64");
  });

  it("目录不存在时自动创建", () => {
    dir = mkdtempSync(join(tmpdir(), "hob-backend-log-"));
    const log = openBackendLog(join(dir, "nested", "logs"));
    log.write("hello\n");
    expect(existsSync(log.path)).toBe(true);
  });
});
