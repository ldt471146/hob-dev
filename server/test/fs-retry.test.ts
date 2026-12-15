import { existsSync, mkdtempSync, readFileSync, renameSync as rawRenameSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installRenameRetry,
  isRetryableFileOpError,
  linkSyncWithRetry,
  LOCK_HINT,
  renameSyncWithRetry,
  renameWithRetry,
  RENAME_RETRY_DELAYS,
  writeFileAtomicWithRetry,
} from "../src/fs-retry.ts";

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-fs-retry-"));
  dirs.push(dir);
  return dir;
}

describe("rename 容错", () => {
  it("前两次 EPERM/EBUSY、第三次成功：按 50/100ms 退避后完成", () => {
    const calls: Array<[string, string]> = [];
    const sleeps: number[] = [];
    let attempt = 0;
    renameSyncWithRetry("from.tmp", "to.json", {
      rename: (from, to) => {
        calls.push([from, to]);
        attempt += 1;
        if (attempt <= 2) throw errno(attempt === 1 ? "EPERM" : "EBUSY");
      },
      sleepSync: (ms) => sleeps.push(ms),
      log: false,
    });
    expect(calls).toEqual([["from.tmp", "to.json"], ["from.tmp", "to.json"], ["from.tmp", "to.json"]]);
    expect(sleeps).toEqual([50, 100]);
  });

  it("长时间被锁（前 5 次 EPERM）后第 6 次成功：按 50/100/200/400/800ms 退避", () => {
    const sleeps: number[] = [];
    let calls = 0;
    renameSyncWithRetry("from.tmp", "to.json", {
      rename: () => {
        calls += 1;
        if (calls <= 5) throw errno("EPERM");
      },
      sleepSync: (ms) => sleeps.push(ms),
      log: false,
    });
    expect(calls).toBe(6);
    expect(sleeps).toEqual([50, 100, 200, 400, 800]);
    // 重试窗口从 0.6 秒拉长到 3–5 秒，等杀软/Defender 放锁
    const total = RENAME_RETRY_DELAYS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThanOrEqual(3000);
    expect(total).toBeLessThanOrEqual(5000);
  });

  it("一直 EPERM 时重试耗尽后抛最后一次的错误", () => {
    const sleeps: number[] = [];
    let calls = 0;
    expect(() => renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; throw errno("EPERM"); },
      sleepSync: (ms) => sleeps.push(ms),
      log: false,
    })).toThrow(/EPERM/);
    expect(calls).toBe(1 + RENAME_RETRY_DELAYS.length);
    expect(sleeps).toEqual([...RENAME_RETRY_DELAYS]);
  });

  it("EACCES 也重试；ENOENT 这种非占用错误立刻抛出、不等待", () => {
    const sleeps: number[] = [];
    let calls = 0;
    renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; if (calls === 1) throw errno("EACCES"); },
      sleepSync: (ms) => sleeps.push(ms),
      log: false,
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([50]);

    calls = 0;
    expect(() => renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; throw errno("ENOENT"); },
      sleepSync: () => { throw new Error("不应该等待"); },
      log: false,
    })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });

  it("重试和最终失败默认写 console.warn：带 pid、错误码、重试次数和排查提示", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => renameSyncWithRetry("a", "b", {
        delays: [1, 2],
        rename: () => { throw errno("EPERM"); },
        sleepSync: () => {},
      })).toThrow(/EPERM/);
      const output = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(output).toContain("pid=");
      expect(output).toContain("EPERM");
      expect(output).toContain("1/2");
      expect(output).toContain("2/2");
      expect(output).toContain("已重试 2/2 次");
      expect(output).toContain(LOCK_HINT);
    } finally {
      warn.mockRestore();
    }
  });

  it("异步 rename 同样退避重试，失败时抛出", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await renameWithRetry("a", "b", {
      rename: async () => { calls += 1; if (calls <= 2) throw errno("EPERM"); },
      sleep: async (ms) => { sleeps.push(ms); },
      log: false,
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 100]);

    const failedSleeps: number[] = [];
    let failedCalls = 0;
    await expect(renameWithRetry("a", "b", {
      rename: async () => { failedCalls += 1; throw errno("EBUSY"); },
      sleep: async (ms) => { failedSleeps.push(ms); },
      log: false,
    })).rejects.toThrow(/EBUSY/);
    expect(failedCalls).toBe(1 + RENAME_RETRY_DELAYS.length);
    expect(failedSleeps).toEqual([...RENAME_RETRY_DELAYS]);
  });

  it("link 也支持同样的重试", () => {
    const sleeps: number[] = [];
    let calls = 0;
    linkSyncWithRetry("tmp", "target", {
      link: () => { calls += 1; if (calls <= 2) throw errno("EPERM"); },
      sleepSync: (ms) => sleeps.push(ms),
      log: false,
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 100]);
  });

  it("识别可重试的错误码", () => {
    expect(isRetryableFileOpError(errno("EPERM"))).toBe(true);
    expect(isRetryableFileOpError(errno("EACCES"))).toBe(true);
    expect(isRetryableFileOpError(errno("EBUSY"))).toBe(true);
    expect(isRetryableFileOpError(errno("ENOENT"))).toBe(false);
    expect(isRetryableFileOpError(new Error("plain"))).toBe(false);
    expect(isRetryableFileOpError(null)).toBe(false);
  });

  it("installRenameRetry 替换 fs.renameSync 与 fs.promises.rename，幂等且 ESM 绑定同步", async () => {
    const before = fs.renameSync;
    const beforeAsync = fs.promises.rename;
    installRenameRetry();
    const once = fs.renameSync;
    installRenameRetry();
    expect(fs.renameSync).toBe(once);
    expect(fs.renameSync).not.toBe(before);
    expect(fs.promises.rename).not.toBe(beforeAsync);
    const esm = await import("node:fs");
    expect(esm.renameSync).toBe(fs.renameSync);

    // 包装后的函数正常完成真实的 rename
    const dir = tempDir();
    const from = join(dir, "a.tmp");
    const to = join(dir, "a.json");
    writeFileSync(from, "ok");
    esm.renameSync(from, to);
    expect(readFileSync(to, "utf8")).toBe("ok");
    // 直接调用的 raw rename 不受影响（测试/工具里还可以自己绕开）
    const from2 = join(dir, "b.tmp");
    writeFileSync(from2, "ok2");
    rawRenameSync(from2, join(dir, "b.json"));
    expect(readFileSync(join(dir, "b.json"), "utf8")).toBe("ok2");
  });
});

describe("writeFileAtomicWithRetry 配置写兜底", () => {
  it("前两次 EPERM、第三次成功：不降级、目标更新、tmp 清掉、重试写日志", () => {
    const dir = tempDir();
    const target = join(dir, "models.json");
    writeFileSync(target, "old");
    const logs: string[] = [];
    const renames: string[] = [];
    let calls = 0;
    writeFileAtomicWithRetry(target, "new", {
      delays: [1, 2, 3],
      rename: (from) => {
        renames.push(from);
        calls += 1;
        if (calls <= 2) throw errno("EPERM");
        rawRenameSync(from, target);
      },
      sleepSync: () => {},
      logger: (message) => logs.push(message),
    });
    expect(calls).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(renames[0]!)).toBe(false);
    expect(logs.filter((line) => line.includes("次重试")).length).toBe(2);
    expect(logs.some((line) => line.includes("降级"))).toBe(false);
    expect(logs.join("\n")).toContain("pid=");
    expect(logs.join("\n")).toContain("EPERM");
  });

  it("一直 EPERM：重试耗尽后降级覆盖写目标并清掉 tmp", () => {
    const dir = tempDir();
    const target = join(dir, "models.json");
    writeFileSync(target, "old");
    const logs: string[] = [];
    const renames: string[] = [];
    const writes: string[] = [];
    writeFileAtomicWithRetry(target, "new", {
      delays: [1, 2],
      rename: (from) => { renames.push(from); throw errno("EPERM"); },
      writeFile: (path, data) => { writes.push(path); writeFileSync(path, data); },
      sleepSync: () => {},
      logger: (message) => logs.push(message),
    });
    expect(renames.length).toBe(3); // 1 次初始 + 2 次重试
    expect(writes).toEqual([renames[0], target]);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(renames[0]!)).toBe(false);
    const text = logs.join("\n");
    expect(text).toContain("pid=");
    expect(text).toContain("EPERM");
    expect(text).toContain("降级");
    expect(text).toContain("已降级覆盖写成功");
    expect(text).toContain(LOCK_HINT);
  });

  it("覆盖写也失败：恢复旧内容、清掉 tmp 并抛带提示的错误", () => {
    const dir = tempDir();
    const target = join(dir, "models.json");
    writeFileSync(target, "old-content");
    const logs: string[] = [];
    let targetWrites = 0;
    let tmpPath = "";
    expect(() => writeFileAtomicWithRetry(target, "new-content", {
      delays: [1, 2],
      rename: (from) => { tmpPath = from; throw errno("EPERM"); },
      writeFile: (path, data) => {
        if (path === target) {
          targetWrites += 1;
          if (data === "new-content") {
            writeFileSync(path, "half"); // 模拟覆盖写写了一半失败
            throw errno("EACCES");
          }
          writeFileSync(path, data); // 恢复旧内容
          return;
        }
        writeFileSync(path, data);
      },
      sleepSync: () => {},
      logger: (message) => logs.push(message),
    })).toThrow(/EPERM/);
    expect(targetWrites).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("old-content");
    expect(existsSync(tmpPath)).toBe(false);
    const text = logs.join("\n");
    expect(text).toContain("覆盖写也失败");
    expect(text).toContain("已恢复");
    expect(text).toContain(LOCK_HINT);
  });

  it("每次调用的 tmp 名唯一（含 pid、时间戳、随机后缀）", () => {
    const dir = tempDir();
    const target = join(dir, "models.json");
    const tmps: string[] = [];
    const options = {
      writeFile: (path: string, data: string) => {
        if (path !== target) tmps.push(path);
        writeFileSync(path, data);
      },
      sleepSync: () => {},
    };
    writeFileAtomicWithRetry(target, "one", options);
    writeFileAtomicWithRetry(target, "two", options);
    expect(tmps.length).toBe(2);
    expect(new Set(tmps).size).toBe(2);
    for (const tmp of tmps) {
      expect(tmp.startsWith(`${target}.${process.pid}.`)).toBe(true);
      expect(tmp.endsWith(".tmp")).toBe(true);
      expect(existsSync(tmp)).toBe(false);
    }
    expect(readFileSync(target, "utf8")).toBe("two");
  });
});
