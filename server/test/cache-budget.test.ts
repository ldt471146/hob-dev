import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearManagedCache, enforceCacheBudget, normalizeCacheMaxSizeMiB, readManagedCache, DEFAULT_CACHE_MAX_SIZE_MIB } from "../src/cache-budget.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

const homes: string[] = [];
function home() { const value = mkdtempSync(join(tmpdir(), "hob-cache-budget-")); homes.push(value); mkdirSync(join(value, "cache", "thumbs"), { recursive: true }); return value; }
afterEach(() => { for (const value of homes.splice(0)) rmSync(value, { recursive: true, force: true }); });

describe("managed cache budget", () => {
  it("uses 512 MiB by default and treats zero as disabled; malformed limits fall back", () => {
    expect(DEFAULT_CACHE_MAX_SIZE_MIB).toBe(512);
    expect(normalizeCacheMaxSizeMiB(undefined)).toBe(512);
    expect(normalizeCacheMaxSizeMiB(0)).toBe(0);
    for (const value of [-1, 1.5, "2", 65537, Number.NaN]) expect(normalizeCacheMaxSizeMiB(value)).toBe(512);
  });

  it("counts only explicit Hob-owned cache files and does not follow symlinks", () => {
    const dir = home();
    writeFileSync(join(dir, "cache", "thumbs", `${"a".repeat(40)}.jpg`), "12345");
    writeFileSync(join(dir, "cache", "other.bin"), "not managed");
    writeFileSync(join(dir, "important.txt"), "keep outside");
    symlinkSync(join(dir, "important.txt"), join(dir, "cache", "thumbs", `${"b".repeat(40)}.jpg`));
    expect(readManagedCache(dir)).toEqual({ bytes: 5, files: 1 });
  });

  it("evicts oldest managed cache entries until below the limit and leaves unrelated data intact", () => {
    const dir = home();
    const old = join(dir, "cache", "thumbs", `${"a".repeat(40)}.jpg`);
    const fresh = join(dir, "cache", "thumbs", `${"b".repeat(40)}.jpg`);
    writeFileSync(old, "o".repeat(700_000));
    writeFileSync(fresh, "n".repeat(400_000));
    const past = new Date(Date.now() - 20_000);
    utimesSync(old, past, past);
    const ignored = join(dir, "cache", "bun");
    mkdirSync(ignored);
    writeFileSync(join(ignored, "cache.db"), "x".repeat(2_000_000));
    const result = enforceCacheBudget(dir, 1);
    expect(result.deleted).toEqual({ bytes: 700_000, files: 1 });
    expect(result.usage).toEqual({ bytes: 400_000, files: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(ignored, "cache.db"))).toBe(true);
  });

  it("refuses to scan a symlinked thumbs directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-cache-link-")); homes.push(dir);
    mkdirSync(join(dir, "cache"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "hob-cache-outside-")); homes.push(outside);
    rmSync(join(dir, "cache", "thumbs"), { recursive: true, force: true });
    symlinkSync(outside, join(dir, "cache", "thumbs"), "dir");
    const victim = join(outside, `${"f".repeat(40)}.jpg`);
    writeFileSync(victim, "do not touch");
    expect(readManagedCache(dir)).toEqual({ bytes: 0, files: 0 });
    expect(clearManagedCache(dir).deleted).toEqual({ bytes: 0, files: 0 });
    expect(existsSync(victim)).toBe(true);
  });

  it("does nothing under limit or when limit is zero", () => {
    const dir = home();
    const path = join(dir, "cache", "thumbs", `${"c".repeat(40)}.png`);
    writeFileSync(path, "small");
    expect(enforceCacheBudget(dir, 1).deleted.files).toBe(0);
    writeFileSync(path, "x".repeat(2_000_000));
    expect(enforceCacheBudget(dir, 0).deleted.files).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("manual clear only removes thumbnails, not other cache files", () => {
    const dir = home();
    const thumb = join(dir, "cache", "thumbs", `${"d".repeat(40)}.orig`);
    const prices = join(dir, "cache", "usage-prices.json");
    writeFileSync(thumb, "");
    writeFileSync(prices, "prices");
    writeFileSync(join(dir, "cache", "unmanaged.db"), "keep");
    expect(clearManagedCache(dir).deleted).toEqual({ bytes: 0, files: 1 });
    expect(readManagedCache(dir)).toEqual({ bytes: 0, files: 0 });
    expect(existsSync(prices)).toBe(true);
    expect(existsSync(join(dir, "cache", "unmanaged.db"))).toBe(true);
  });
});

describe("cache management API", () => {
  it("requires login, a custom write header, same origin, and explicit confirmation to clear", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const thumbDir = join(hob.home, "cache", "thumbs");
      mkdirSync(thumbDir, { recursive: true });
      writeFileSync(join(thumbDir, `${"e".repeat(40)}.jpg`), "test");
      expect((await app.request("/api/cache")).status).toBe(401);
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect((await app.request("/api/cache", { headers: { cookie } })).status).toBe(200);
      const clear = (body: unknown, headers: Record<string, string> = {}) => app.request("/api/cache/clear", {
        method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
      });
      expect((await clear({ confirm: true })).status).toBe(403);
      expect((await clear({ confirm: true }, { "X-Hob-Cache-Request": "1", origin: "https://attacker.invalid", host: "hob.example" })).status).toBe(403);
      const missingConfirm = await clear({}, { "X-Hob-Cache-Request": "1" });
      expect(missingConfirm.status).toBe(400);
      expect(await missingConfirm.json()).toMatchObject({ code: "CACHE_CONFIRM_REQUIRED" });
      const cleared = await clear({ confirm: true }, { "X-Hob-Cache-Request": "1" });
      expect(cleared.status).toBe(200);
      expect(existsSync(join(thumbDir, `${"e".repeat(40)}.jpg`))).toBe(false);
    } finally { hob.close(); }
  });
});
