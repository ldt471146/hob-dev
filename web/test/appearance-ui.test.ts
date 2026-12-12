import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser, Page } from "playwright-core";
import { launchTestBrowser } from "./browser.ts";

let server: ViteDevServer;
let cacheDir: string;
let browser: Browser;
let page: Page;
let base: string;

// 1×1 的透明 PNG：上传自己的图那条路够用了
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-appearance-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ locale: "zh-CN", colorScheme: "light" });
  page.setDefaultTimeout(60_000);
});

afterAll(async () => {
  await page?.close();
  await browser?.close();
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

async function dismissPushPrompt() {
  const later = page.getByRole("button", { name: "暂不开启" });
  await later.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  if (await later.isVisible().catch(() => false)) await later.click();
}

let visit = 0;
async function openAppearance(extra = "") {
  visit += 1;
  await page.goto(`${base}/?mock=1&lang=zh-CN${extra}&t=${visit}#/settings/appearance`, { waitUntil: "load" });
  await dismissPushPrompt();
  await expect.poll(() => page.locator(".setintro .h").innerText()).toContain("外观");
}

const rootVar = (name: string) => page.evaluate((key) => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name);

describe("设置 → 外观：背景、浓度、模糊、动效", () => {
  it("选渐变立刻生效、刷新后还在；背景浓度滑杆改变纱的浓度", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAppearance();

    // 13 张预设：无 + 4 纯色 + 4 渐变 + 4 图片
    expect(await page.locator(".ap-swatch").count()).toBe(13);
    expect(await page.locator(".ap-check").innerText()).toContain("达到 AA");
    expect(await page.locator(".hob-bg").count()).toBe(0);

    await page.locator(".ap-swatch", { hasText: "极光" }).click();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(1);
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-hob-bg"))).toBe(true);
    expect(await rootVar("--hob-bg-image")).toContain("gradient");
    const defaultVeil = Number(await rootVar("--hob-bg-veil"));
    // 默认 65%：浅色纱 63%，背景看得出来
    expect(defaultVeil).toBeCloseTo(0.639, 2);

    // 浓度拉到最低：纱变浓（背景最淡），仍然达到 AA
    await page.locator(".ap-range").first().fill("0");
    await expect.poll(async () => Number(await rootVar("--hob-bg-veil"))).toBeGreaterThan(defaultVeil);
    expect(Number(await rootVar("--hob-bg-veil"))).toBeCloseTo(0.86, 2);
    expect(await page.locator(".ap-check").innerText()).toContain("达到 AA");

    // 浓度拉到最高：纱到内置预设的下限 52%，正文对比度仍达标
    await page.locator(".ap-range").first().fill("100");
    await expect.poll(async () => Number(await rootVar("--hob-bg-veil"))).toBeCloseTo(0.52, 2);
    expect(await page.locator(".ap-check").innerText()).toContain("达到 AA");
    await page.locator(".ap-range").first().fill("65");

    // 模糊滑杆
    await page.locator(".ap-range").nth(1).fill("24");
    expect(await rootVar("--hob-bg-blur")).toBe("24px");

    // 刷新后还在（存在这台设备）
    await page.reload({ waitUntil: "load" });
    await dismissPushPrompt();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(1);
    expect(await rootVar("--hob-bg-blur")).toBe("24px");
  });

  it("上传自己的图、去掉背景、动效默认关闭且尊重减少动态效果", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAppearance();

    await page.locator('input[type="file"]').setInputFiles({ name: "bg.png", mimeType: "image/png", buffer: PNG });
    await expect.poll(() => page.locator(".ap-swatch", { hasText: "我的图" }).count()).toBe(1);
    expect(await rootVar("--hob-bg-image")).toContain("data:image/jpeg");
    await expect.poll(() => page.locator(".ap-swatch.on", { hasText: "我的图" }).count()).toBe(1);

    // 动效：默认关；开了才有 data-hob-motion
    const motion = page.locator('.tog[aria-label="背景缓慢移动"]');
    expect(await motion.getAttribute("aria-pressed")).toBe("false");
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-hob-motion"))).toBe(false);
    await motion.click();
    await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-hob-motion"))).toBe(true);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".hob-bg")!).animationName)).toContain("hob-bg-drift");

    // 系统开了「减少动态效果」：不动
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".hob-bg")!).animationName)).toBe("none");
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // 切到后台暂停
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-hob-bg-paused"))).toBe(true);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".hob-bg")!).animationPlayState)).toBe("paused");
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // 去掉背景：层没了，属性也清掉
    await page.getByRole("button", { name: "去掉背景" }).click();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-hob-bg"))).toBe(false);
  });

  it("深色主题的纱按自己的上下限走，正文对比度仍达标", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAppearance("&dark=1");
    await page.locator(".ap-swatch", { hasText: "晨雾" }).click();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(1);
    // 前面用例把浓度拉到过 65%，这里先定到 50%
    await page.locator(".ap-range").first().fill("50");
    const darkVeil = Number(await rootVar("--hob-bg-veil"));
    expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
    // 深色：94% → 45%，50% 时 69.5%
    expect(darkVeil).toBeCloseTo(0.695, 2);
    expect(await page.locator(".ap-check").innerText()).toContain("达到 AA");

    // 切回浅色主题：86% → 52%，同一浓度下纱略淡一点
    await page.getByRole("radio", { name: "浅色" }).click();
    await expect.poll(async () => Number(await rootVar("--hob-bg-veil"))).toBeCloseTo(0.69, 2);
    expect(await page.locator(".ap-check").innerText()).toContain("达到 AA");
  });

  it("背景层真的露出来：html/body/首页的底色都不盖住它", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAppearance();
    await page.locator(".ap-swatch", { hasText: "沙丘" }).click();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(1);
    visit += 1;
    await page.goto(`${base}/?mock=1&scene=home-attention&lang=zh-CN&t=${visit}#/`, { waitUntil: "load" });
    await dismissPushPrompt();
    // 根元素和 body 的底色让位给 .hob-bg，否则整张图被盖住（以前就是这样）
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    // 桌面首页自己也有一块底色，开背景时只留光晕
    const home = await page.evaluate(() => {
      const el = document.querySelector("main.home");
      return el ? getComputedStyle(el).backgroundColor : "missing";
    });
    expect(home).toBe("rgba(0, 0, 0, 0)");
    // 对话区在桌面布局里也铺了一块底色
    visit += 1;
    await page.goto(`${base}/?mock=1&lang=zh-CN&t=${visit}#/`, { waitUntil: "load" });
    await dismissPushPrompt();
    const chat = await page.evaluate(() => {
      const el = document.querySelector(".chat");
      return el ? getComputedStyle(el).backgroundColor : "missing";
    });
    expect(chat).toBe("rgba(0, 0, 0, 0)");
  });

  it("手机：外观设置能打开、选了背景铺满整页", { timeout: 90_000 }, async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openAppearance();
    await page.locator(".ap-swatch", { hasText: "沙丘" }).click();
    await expect.poll(() => page.locator(".hob-bg").count()).toBe(1);
    const box = await page.locator(".hob-bg").boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(390);
    expect(box!.height).toBeGreaterThanOrEqual(844);
    expect(await rootVar("--hob-bg-image")).toContain("/backgrounds/dune.svg");
  });
});
