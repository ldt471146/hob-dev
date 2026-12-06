import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, setPassword } from "../src/config.ts";

describe("config.json", () => {
  it("只给自己读写：首次创建和改密码后都是 0600", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    const config = loadConfig(home, { HOB_PASSWORD: "first-pass" });
    const mode = () => statSync(join(home, "system", "config.json")).mode & 0o777;
    expect(mode()).toBe(0o600);
    setPassword(home, config, "secret-pass");
    expect(mode()).toBe(0o600);
  });

  it("可信反代默认关闭：只有 HOB_TRUST_PROXY 或 config.json 的 trustProxy 才开，环境变量优先", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    const file = join(home, "system", "config.json");
    expect(loadConfig(home, { HOB_PASSWORD: "first-pass" }).trustProxy).toBe(false);
    expect(loadConfig(home, { HOB_PASSWORD: "first-pass", HOB_TRUST_PROXY: "1" }).trustProxy).toBe(true);
    // 写进 config.json 的 trustProxy 也生效（例如手动编辑，或启动时从环境变量带进来）
    const stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...stored, trustProxy: true }));
    expect(loadConfig(home, { HOB_PASSWORD: "first-pass" }).trustProxy).toBe(true);
    // 环境变量优先：HOB_TRUST_PROXY=0 能关掉文件里的开关
    expect(loadConfig(home, { HOB_PASSWORD: "first-pass", HOB_TRUST_PROXY: "0" }).trustProxy).toBe(false);
    // 改密码写回配置时不会把这个开关弄丢
    setPassword(home, { ...loadConfig(home, { HOB_PASSWORD: "first-pass" }), trustProxy: true }, "next-pass");
    expect((JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>).trustProxy).toBe(true);
  });

  it("数据目录只给自己：已有的 0755 目录启动时也收紧成 0700", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-config-"));
    chmodSync(home, 0o755);
    loadConfig(home, { HOB_PASSWORD: "first-pass" });
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });
});
