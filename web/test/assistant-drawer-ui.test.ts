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
  cacheDir = mkdtempSync(join(tmpdir(), "hob-drawer-vite-"));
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

let visit = 0;
async function openOverview() {
  // 每次整页重开：只改 hash 的 goto 不会重新加载，抽屉和上一页的状态会留到下一个用例
  visit += 1;
  await page.goto(`${base}/?mock=1&lang=zh-CN&t=${visit}#/assistants`, { waitUntil: "load" });
  await dismissPushPrompt();
  await expect.poll(() => page.locator(".ov-row").count()).toBeGreaterThan(0);
}

const drawer = () => page.locator(".drawer");

describe("助手抽屉", () => {
  it("桌面：点一行从右边滑出，改名字/职责/模型/知识库，保存后行上立刻更新", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();

    // 点行（职责那一格）打开抽屉，抽屉贴着右边
    await page.locator(".ov-row", { hasText: "记账" }).locator(".ov-c-duty").click();
    await expect.poll(() => drawer().isVisible()).toBe(true);
    const box = await drawer().boundingBox();
    expect(box!.x + box!.width).toBeGreaterThanOrEqual(1439);
    expect(box!.height).toBeGreaterThanOrEqual(899);
    await expect.poll(() => drawer().innerText()).toContain("上次活跃");

    // 没改东西时保存是灰的
    expect(await drawer().locator(".dr-foot .hob-btn-primary").isDisabled()).toBe(true);

    await drawer().locator(".dr-fld input").first().fill("记账助手");
    // 职责一句话（左栏显示），详细职责在下面
    await drawer().locator(".dr-fld input").nth(1).fill("账单和预算");
    await drawer().locator(".dr-fld textarea").fill("账单、预算和每月复盘");
    // 模型改成 Faux Smart
    await drawer().locator(".dr-2 .select-trigger").nth(1).click();
    await page.locator(".select-popup [role=option]", { hasText: "Faux Smart" }).click();
    // 知识库关掉一个
    const kb = drawer().locator(".dr-kb").nth(1);
    const kbName = await kb.locator(".dr-kb-name").innerText();
    await kb.click();
    expect(await kb.getAttribute("aria-pressed")).toBe("false");

    await drawer().locator(".dr-foot .hob-btn-primary").click();
    await expect.poll(() => page.locator(".toast").innerText()).toContain("已保存");
    await expect.poll(() => drawer().count()).toBe(0);

    const row = page.locator(".ov-row", { hasText: "记账助手" });
    await expect.poll(() => row.count()).toBe(1);
    expect(await row.locator(".ov-c-duty").innerText()).toContain("账单、预算和每月复盘");
    expect(await row.locator(".ov-c-model").innerText()).toContain("Faux Smart");
    expect(await row.locator(".ov-c-know").innerText()).toContain("1 / 2");
    expect(kbName).toBeTruthy();
  });

  it("行菜单进「编辑资料」；Esc 关闭；技能开关点了就生效", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();

    await page.locator(".ov-row", { hasText: "行业动态" }).locator(".ov-c-more .hob-icon-btn").first().click();
    await page.locator(".ov-menu").getByRole("menuitem", { name: "编辑资料" }).click();
    await expect.poll(() => drawer().isVisible()).toBe(true);
    await expect.poll(() => drawer().locator(".dr-skill").count()).toBe(2);

    // 技能开关：点了立刻调接口，不用等保存
    const first = drawer().locator(".dr-skill .tog").first();
    expect(await first.getAttribute("aria-pressed")).toBe("true");
    await first.click();
    await expect.poll(() => first.getAttribute("aria-pressed")).toBe("false");

    // Esc 关闭抽屉
    await page.keyboard.press("Escape");
    await expect.poll(() => drawer().count()).toBe(0);

    // 抽屉里的「管理」跳到这个助手的技能页
    await page.locator(".ov-row", { hasText: "行业动态" }).locator(".ov-c-duty").click();
    await expect.poll(() => drawer().isVisible()).toBe(true);
    await drawer().locator(".dr-sec-h").first().getByRole("button", { name: "管理" }).click();
    await expect.poll(() => page.evaluate(() => location.hash)).toContain("/skills");
    await expect.poll(() => page.locator(".assistant-skill").count()).toBe(2);
  });

  it("手机：抽屉从底部弹上来，保存后回到列表", { timeout: 90_000 }, async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openOverview();

    await page.locator(".ov-row", { hasText: "家里 NAS" }).locator(".ov-c-duty").click();
    await expect.poll(() => drawer().isVisible()).toBe(true);
    const box = await drawer().boundingBox();
    // 贴着底部、宽度占满、没有到顶
    expect(box!.y).toBeGreaterThan(20);
    expect(box!.y + box!.height).toBeGreaterThanOrEqual(843);
    expect(box!.width).toBeGreaterThanOrEqual(389);

    await drawer().locator(".dr-fld input").first().fill("家里 NAS 2");
    await drawer().locator(".dr-foot .hob-btn-primary").click();
    await expect.poll(() => page.locator(".toast").innerText()).toContain("已保存");
    await expect.poll(() => page.locator(".ov-row .ov-name").allTextContents()).toContain("家里 NAS 2");
  });
});
