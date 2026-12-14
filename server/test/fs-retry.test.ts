import { mkdtempSync, readFileSync, renameSync as rawRenameSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installRenameRetry,
  isRetryableFileOpError,
  linkSyncWithRetry,
  renameSyncWithRetry,
  renameWithRetry,
  RENAME_RETRY_DELAYS,
} from "../src/fs-retry.ts";

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("rename 容错", () => {
  it("前两次 EPERM、第三次成功：按 50/150ms 退避后完成", () => {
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
    });
    expect(calls).toEqual([["from.tmp", "to.json"], ["from.tmp", "to.json"], ["from.tmp", "to.json"]]);
    expect(sleeps).toEqual([50, 150]);
  });

  it("一直 EPERM 时重试 3 次后抛最后一次的错误", () => {
    const sleeps: number[] = [];
    let calls = 0;
    expect(() => renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; throw errno("EPERM"); },
      sleepSync: (ms) => sleeps.push(ms),
    })).toThrow(/EPERM/);
    expect(calls).toBe(4);
    expect(sleeps).toEqual([...RENAME_RETRY_DELAYS]);
  });

  it("EACCES 也重试；ENOENT 这种非占用错误立刻抛出、不等待", () => {
    const sleeps: number[] = [];
    let calls = 0;
    renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; if (calls === 1) throw errno("EACCES"); },
      sleepSync: (ms) => sleeps.push(ms),
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([50]);

    calls = 0;
    expect(() => renameSyncWithRetry("a", "b", {
      rename: () => { calls += 1; throw errno("ENOENT"); },
      sleepSync: () => { throw new Error("不应该等待"); },
    })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });

  it("异步 rename 同样退避重试，失败时抛出", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await renameWithRetry("a", "b", {
      rename: async () => { calls += 1; if (calls <= 2) throw errno("EPERM"); },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 150]);

    const failedSleeps: number[] = [];
    let failedCalls = 0;
    await expect(renameWithRetry("a", "b", {
      rename: async () => { failedCalls += 1; throw errno("EBUSY"); },
      sleep: async (ms) => { failedSleeps.push(ms); },
    })).rejects.toThrow(/EBUSY/);
    expect(failedCalls).toBe(4);
    expect(failedSleeps).toEqual([50, 150, 400]);
  });

  it("link 也支持同样的重试", () => {
    const sleeps: number[] = [];
    let calls = 0;
    linkSyncWithRetry("tmp", "target", {
      link: () => { calls += 1; if (calls <= 2) throw errno("EPERM"); },
      sleepSync: (ms) => sleeps.push(ms),
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 150]);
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
    const dir = mkdtempSync(join(tmpdir(), "hob-fs-retry-"));
    dirs.push(dir);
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
