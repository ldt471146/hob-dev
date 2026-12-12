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

beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "hob-sidebar-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ locale: "zh-CN" });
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

async function open(scene = "s1") {
  await page.goto(`${base}/?mock=1&lang=zh-CN&scene=${scene}`, { waitUntil: "load" });
  await dismissPushPrompt();
  await expect.poll(() => page.locator(".sidestack").isVisible()).toBe(true);
}

/** 左栏「最近」里的助手行（群聊行带 g- 前缀的 data-row，排除掉）。 */
const recentAssistantRows = () => page.locator('.side:not(.gside) .home-row[data-row]:not([data-row^="g-"])');

describe("左栏：置顶 + 最近 5 个 + 全部助手", () => {
  it("助手一节只列最近 5 位，末尾是「全部助手」入口，点了进总览", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open();

    // 助手一节标题变成「最近」，只列没收起的、没置顶的最近 5 位（演示数据里只有 3 位）
    await expect.poll(() => page.locator(".side:not(.gside) .gt-fold", { hasText: "最近" }).count()).toBe(1);
    const rows = recentAssistantRows();
    expect(await rows.count()).toBe(3);
    expect(await rows.count()).toBeLessThanOrEqual(5);

    // 全部助手入口在助手一节里，带总数
    const all = page.locator(".side:not(.gside) .side-all");
    await expect.poll(() => all.innerText()).toContain("全部助手");
    expect(await all.innerText()).toContain("6");

    await all.click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/assistants");
    await expect.poll(() => page.locator(".ov-row").count()).toBe(6);

    // 返回后回到首页
    await page.locator(".ov.narrow .sethead, .ov-head").first().waitFor({ state: "visible" });
    await page.goBack();
    await expect.poll(() => recentAssistantRows().count()).toBe(3);
  });

  it("置顶 / 取消置顶：从行菜单放上去，置顶区出现；再取消，回到最近", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open();
    const target = page.locator('.side:not(.gside) .home-row[data-row="coin"]');
    await expect.poll(() => target.count()).toBe(1);
    await target.click({ button: "right" });
    const menu = page.locator(".amenu");
    await expect.poll(() => menu.isVisible()).toBe(true);
    await menu.getByRole("button", { name: "放在顶部" }).click();

    // 置顶区多了这一位；最近里不再有它
    await expect.poll(() => page.locator(".side:not(.gside) .pins .pin", { hasText: "记账" }).count()).toBe(1);
    await expect.poll(() => page.locator('.side:not(.gside) .home-row[data-row="coin"]').count()).toBe(0);

    // 取消置顶：右键置顶头像
    await page.locator(".side:not(.gside) .pins .pin", { hasText: "记账" }).click({ button: "right" });
    await expect.poll(() => menu.isVisible()).toBe(true);
    await menu.getByRole("button", { name: "取消置顶" }).click();
    await expect.poll(() => page.locator(".side:not(.gside) .pins .pin", { hasText: "记账" }).count()).toBe(0);
    await expect.poll(() => page.locator('.side:not(.gside) .home-row[data-row="coin"]').count()).toBe(1);
  });

  it("多话题助手点开仍是左栏二级页（话题列表），不是直接进单聊", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open("assistant-topics");
    // 这个场景一进来就停在「日程统筹」的话题二级页：先回首页
    const back = page.locator(".gside-head .hob-icon-btn").first();
    if (await back.isVisible().catch(() => false)) await back.click();
    await expect.poll(() => recentAssistantRows().count()).toBeGreaterThan(0);
    // 旅行规划：有话题、没置顶，会出现在「最近」一节
    const row = page.locator(".side:not(.gside) .home-row", { hasText: "旅行规划" });
    await expect.poll(() => row.count()).toBe(1);
    await row.click();
    // 左栏换成这个助手的二级页（话题列表），不是首页
    await expect.poll(() => page.locator(".sidepane.grp .gside").isVisible()).toBe(true);
    await expect.poll(() => page.locator(".sidepane.grp .gside-head").innerText()).toContain("旅行规划");
    await expect.poll(() => page.locator(".sidepane.grp .gside-rows").innerText()).toContain("主对话");
    expect(await page.evaluate(() => location.hash)).toContain("#/chat/travel");
  });
});
