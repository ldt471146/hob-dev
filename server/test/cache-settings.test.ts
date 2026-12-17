import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CACHE_MAX_SIZE_MIB } from "../src/cache-budget.ts";
import { defaultSettings, SettingsStore } from "../src/settings.ts";

const homes: string[] = [];
const home = () => { const path = mkdtempSync(join(tmpdir(), "hob-cache-settings-")); homes.push(path); return path; };
afterEach(() => { for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("cache quota settings", () => {
  it("defaults to 512 MiB, persists changes, and uses the default for malformed stored values", () => {
    expect(defaultSettings("UTC").general.cacheMaxSizeMiB).toBe(DEFAULT_CACHE_MAX_SIZE_MIB);
    const dir = home();
    const store = new SettingsStore(dir);
    expect(store.settings.general.cacheMaxSizeMiB).toBe(512);
    const saved = store.patch(store.get().revision, { general: { cacheMaxSizeMiB: 1024 } });
    expect(saved?.settings.general.cacheMaxSizeMiB).toBe(1024);
    const stored = JSON.parse(readFileSync(join(dir, "system", "settings.json"), "utf8"));
    stored.settings.general.cacheMaxSizeMiB = -1;
    writeFileSync(join(dir, "system", "settings.json"), JSON.stringify(stored));
    expect(new SettingsStore(dir).settings.general.cacheMaxSizeMiB).toBe(512);
  });
});
