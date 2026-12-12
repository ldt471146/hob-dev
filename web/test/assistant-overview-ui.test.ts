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
  cacheDir = mkdtempSync(join(tmpdir(), "hob-overview-vite-"));
  server = await createServer({ cacheDir, server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  await server.transformRequest("/src/main.tsx");
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  base = `http://127.0.0.1:${address.port}`;
  browser = await launchTestBrowser();
  page = await browser.newPage({ locale: "zh-CN" });
  // 侧栏用量查询独立于 mock API，不让浏览器用例访问本机的真实服务。
  await page.route("**/api/**/context*", (route) => route.fulfill({ status: 404 }));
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
  // 推送提示是挂载后才出现的，手机上它正好压在批量条的位置上：等它出来再关掉
  await later.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  if (await later.isVisible().catch(() => false)) await later.click();
}

let visit = 0;
async function openOverview() {
  // 每次整页重开：只改 hash 的 goto 不会重新加载，上一页的状态会留到下一个用例
  visit += 1;
  await page.goto(`${base}/?mock=1&lang=zh-CN&t=${visit}#/assistants`, { waitUntil: "load" });
  await dismissPushPrompt();
  await expect.poll(() => page.locator(".ov-row").count()).toBeGreaterThan(0);
}

async function searchAndSelectTwo() {
  // 两位助手的职责都含「和」，筛选后勾选仍有效。
  const search = page.getByRole("searchbox", { name: "搜名字、职责、技能" });
  await search.fill("和");
  for (const name of ["写作", "记账"]) {
    await page.getByRole("checkbox", { name: `选择 ${name}` }).click();
  }
  expect(await search.inputValue()).toBe("和");
  expect(await page.locator(".ov-row [aria-checked=true]").count()).toBe(2);
}

async function reopenEmptyOverview() {
  await page.locator(".side-all").click();
  await expect.poll(() => page.locator(".ov-row").count()).toBe(6);
  expect(await page.getByRole("searchbox", { name: "搜名字、职责、技能" }).inputValue()).toBe("");
  expect(await page.locator(".ov-row [aria-checked=true], .ov-batch").count()).toBe(0);
}

describe("助手总览", () => {
  it("桌面从总览点左栏群聊进入综合，再进全部助手时搜索和勾选都已清空", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();
    await searchAndSelectTwo();
    await page.locator(".side .gline", { hasText: "家里机器" }).click();
    await expect.poll(() => page.locator(".ov").count()).toBe(0);
    expect(await page.locator("main.chat .chead").isVisible()).toBe(true);
    expect(await page.locator("main.chat .chead").innerText()).toMatch(/家里机器[\s\S]*综合/);
    expect(await page.evaluate(() => location.hash)).toBe("#/group/g-home");
    await page.locator(".gside-head").getByTitle("返回首页").click();
    await reopenEmptyOverview();
  });

  it("桌面从总览点最近助手进入对应单聊", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();
    await page.locator('.side [data-row="coin"]').click();
    await expect.poll(() => page.locator(".ov").count()).toBe(0);
    expect(await page.locator("main.chat .chead").innerText()).toContain("记账");
    expect(await page.evaluate(() => location.hash)).toBe("#/chat/coin");
  });

  it("手机从全部助手按系统返回可选群聊，进综合再回总览时清空搜索和勾选", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const list = `${base}/?mock=1&lang=zh-CN&scene=mlist`;
    await page.goto(list);
    await dismissPushPrompt();
    await page.locator(".side-all").click();
    await searchAndSelectTwo();
    await page.goBack();
    await expect.poll(() => page.url()).toBe(list);
    await expect.poll(() => page.locator(".ov").count()).toBe(0);
    await page.locator(".mlist .gline", { hasText: "家里机器" }).click();
    await page.locator(".gtopics-list .general-row").click();
    expect(await page.locator(".chead.mobile").innerText()).toMatch(/家里机器[\s\S]*综合/);
    expect(await page.evaluate(() => location.hash)).toBe("#/group/g-home");
    await page.locator(".chead.mobile").getByTitle("返回").click();
    await page.locator(".gtopics-head").getByTitle("返回").click();
    await reopenEmptyOverview();
  });

  it("桌面：一屏列出所有助手，行内改名、搜索、勾选后批量改模型", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();

    // 标题和列头
    await expect.poll(() => page.title()).toContain("助手总览");
    for (const label of ["助手", "分类", "职责", "模型", "技能", "知识库", "最近活跃", "状态"]) {
      expect(await page.locator(".ov-thead").innerText()).toContain(label);
    }
    // 演示数据里 6 位没收起的助手；收起的不出现在默认列表
    expect(await page.locator(".ov-row").count()).toBe(6);
    await expect.poll(() => page.locator(".fchip", { hasText: "收起的" }).innerText()).toContain("7");

    // 行内改名：点名字变成输入框，回车保存，行上立刻是新名字
    await page.locator(".ov-row", { hasText: "写作" }).locator(".ov-name").click();
    const input = page.locator(".ov-name-input");
    await expect.poll(() => input.isVisible()).toBe(true);
    await input.fill("写作 2");
    await input.press("Enter");
    await expect.poll(() => page.locator(".ov-row .ov-name").allTextContents()).toContain("写作 2");
    expect(await page.locator(".ov-name-input").count()).toBe(0);

    // 搜索命中职责
    await page.locator(".ov-search input").fill("NAS");
    await expect.poll(() => page.locator(".ov-row").count()).toBe(1);
    expect(await page.locator(".ov-row .ov-name").innerText()).toBe("家里 NAS");
    await page.locator(".ov-search input").fill("");
    await expect.poll(() => page.locator(".ov-row").count()).toBe(6);

    // 勾选两位：底部浮出批量条，改模型后两行变、其余行仍跟随全局
    await page.locator(".ov-row", { hasText: "行业动态" }).locator(".ov-cb").click();
    await page.locator(".ov-row", { hasText: "记账" }).locator(".ov-cb").click();
    const batch = page.locator(".ov-batch");
    await expect.poll(() => batch.isVisible()).toBe(true);
    expect(await batch.innerText()).toContain("已选 2 位");
    await expect.poll(() => page.locator(".ov-row .ov-follow").count()).toBe(6);
    await batch.getByRole("button", { name: "改模型" }).click();
    const pane = page.locator(".ov-pane");
    await expect.poll(() => pane.isVisible()).toBe(true);
    await pane.getByRole("button", { name: "Faux Smart" }).click();
    await expect.poll(() => page.locator(".ov-row .ov-follow").count()).toBe(4);
    const models = await page.locator(".ov-row .ov-c-model").allTextContents();
    expect(models.filter((text) => text.includes("Faux Smart"))).toHaveLength(2);
    await expect.poll(() => page.locator(".ov-toast").innerText()).toContain("已把 2 位助手的对话模型改成");

    // 批量改分类：新建一个分类，再把两位挪进去，筛选项跟着变
    await page.locator(".fchip.ghost").click();
    const dialog = page.getByRole("dialog", { name: "新建分类" });
    await dialog.locator("input").fill("工程");
    await dialog.getByRole("button", { name: "创建" }).click();
    await expect.poll(() => page.locator(".fchip", { hasText: "工程" }).count()).toBe(1);
    await batch.getByRole("button", { name: "分类" }).click();
    await page.locator(".ov-pane").getByRole("button", { name: /^工程/ }).click();
    await expect.poll(() => page.locator(".fchip", { hasText: "工程" }).innerText()).toContain("2");
    await page.locator(".fchip", { hasText: "工程" }).click();
    await expect.poll(() => page.locator(".ov-row").count()).toBe(2);

    // 点名字以外的地方打开行菜单（置顶 / 收起 / 打开对话）
    await page.locator(".fchip", { hasText: "全部" }).click();
    await page.locator(".ov-row", { hasText: "记账" }).locator(".ov-c-more .hob-icon-btn").first().click();
    const menu = page.locator(".ov-menu");
    await expect.poll(() => menu.isVisible()).toBe(true);
    expect(await menu.innerText()).toContain("打开对话");
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.isVisible()).toBe(false);

    // 取消选择后批量条收起
    await page.getByRole("button", { name: "取消选择" }).click();
    await expect.poll(() => page.locator(".ov-batch").count()).toBe(0);
  });

  it("手机：列表分三段显示，勾选浮出批量条，名字仍可点开就改", { timeout: 90_000 }, async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openOverview();
    await expect.poll(() => page.locator(".sethead").innerText()).toContain("助手总览");
    expect(await page.locator(".ov-row").count()).toBe(6);

    // 一行里名字、职责、时间都在
    const row = page.locator(".ov-row", { hasText: "家里 NAS" });
    expect(await row.locator(".ov-c-name").innerText()).toContain("家里 NAS");
    expect(await row.locator(".ov-c-duty").innerText()).toContain("相册和备份");
    expect(await row.locator(".ov-c-time").innerText()).toMatch(/今天|昨天|月/);

    // 勾选 → 批量条在底部出现，弹层在批量条上方
    await row.locator(".ov-cb").click();
    await expect.poll(() => page.locator(".ov-batch").isVisible()).toBe(true);
    await page.locator(".ov-batch").getByRole("button", { name: "技能" }).click();
    await expect.poll(() => page.locator(".ov-pane").isVisible()).toBe(true);
    const barBox = await page.locator(".ov-batch").boundingBox();
    const paneBox = await page.locator(".ov-pane").boundingBox();
    expect(paneBox!.y + paneBox!.height).toBeLessThanOrEqual(barBox!.y + 1);
    await page.locator(".ov-pane").getByRole("button", { name: "关闭" }).click();

    // 点名字进入改名
    await page.locator(".ov-row", { hasText: "记账" }).locator(".ov-name").click();
    await expect.poll(() => page.locator(".ov-name-input").isVisible()).toBe(true);
    await page.locator(".ov-name-input").fill("记账 2");
    await page.locator(".ov-name-input").press("Enter");
    await expect.poll(() => page.locator(".ov-row .ov-name").allTextContents()).toContain("记账 2");
  });

  // 用户 2026-12-12 的反馈：右边几列被窗口切掉、表格底下挂着横向滚动条。
  // 这里把「不溢出」变成断言：每一档宽度都量一遍，顺便量关键列的宽度够不够放真实内容。
  it("1440 / 1280 / 1024 / 390 都不横向溢出，名字、模型、最近活跃完整可见", { timeout: 120_000 }, async () => {
    const sizes: Array<[number, number]> = [[1440, 900], [1280, 800], [1024, 768], [390, 844]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await openOverview();
      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const find = (selector: string) => document.querySelector(selector) as HTMLElement | null;
        const table = find(".ov-table");
        if (!table) throw new Error("没有表格");
        const card = table.getBoundingClientRect();
        const cell = (selector: string) => {
          const element = find(`.ov-row ${selector}`);
          if (!element) return null;
          if (getComputedStyle(element).display === "none") return { visible: false, width: 0, inside: true, ellipsis: false };
          const box = element.getBoundingClientRect();
          return {
            visible: true,
            width: Math.round(box.width),
            inside: box.right <= card.right + 1,
            ellipsis: getComputedStyle(element).textOverflow === "ellipsis",
          };
        };
        const overflow = (selector: string) => {
          const element = find(selector);
          return element ? element.scrollWidth - element.clientWidth : 0;
        };
        return {
          doc: doc.scrollWidth - doc.clientWidth,
          ov: overflow(".ov"),
          table: overflow(".ov-table"),
          tbody: overflow(".ov-tbody"),
          row: overflow(".ov-row"),
          name: cell(".ov-c-name"),
          model: cell(".ov-c-model"),
          time: cell(".ov-c-time"),
          duty: cell(".ov-c-duty"),
        };
      });
      const where = `${width}x${height}`;
      // 整页、表格、列表、行都不许有横向溢出（列表里更不许出横向滚动条）
      expect(metrics.doc, `${where} 整页横向溢出`).toBe(0);
      expect(metrics.ov, `${where} .ov 横向溢出`).toBe(0);
      expect(metrics.table, `${where} 表格横向溢出`).toBe(0);
      expect(metrics.tbody, `${where} 列表横向溢出（会出横向滚动条）`).toBe(0);
      expect(metrics.row, `${where} 行横向溢出`).toBe(0);
      // 名字、最近活跃每一档都要在卡片里，并且是省略号截断而不是被窗口切掉
      expect(metrics.name?.inside, `${where} 名字列超出卡片`).toBe(true);
      expect(metrics.time?.inside, `${where} 最近活跃列超出卡片`).toBe(true);
      expect(metrics.time?.ellipsis).toBe(true);
      // 模型：手机那一版不显示；桌面每一档都要在卡片里，而且宽到放得下 "deepseek-v4.1-flash-1017"（约 152px + 跟随点）
      if (width > 390) {
        expect(metrics.model?.inside, `${where} 模型列超出卡片`).toBe(true);
        expect(metrics.model!.width, `${where} 模型列太窄，真实模型名会被切`).toBeGreaterThanOrEqual(160);
      }
      // 职责是唯一的伸缩列：窄的时候收成一行 + 省略号
      expect(metrics.duty?.ellipsis, `${where} 职责列没有省略号`).toBe(true);
    }

    // 分档：宽的时候分类、技能、知识库各自一列；窄一点把技能数和知识库并成一列
    await page.setViewportSize({ width: 1440, height: 900 });
    await openOverview();
    expect(await page.locator(".ov-thead").innerText()).toContain("技能");
    expect(await page.locator(".ov-thead").innerText()).toContain("知识库");
    expect(await page.locator(".ov-row .ov-c-cat").first().isVisible()).toBe(true);

    await page.setViewportSize({ width: 1280, height: 800 });
    await openOverview();
    expect(await page.locator(".ov-thead").innerText()).toContain("技能 / 知识库");
    expect(await page.locator(".ov-row .ov-c-skills").first().isVisible()).toBe(true);
    expect(await page.locator(".ov-row .ov-c-skills").first().innerText()).toContain("·");
    expect(await page.locator(".ov-row .ov-c-cat").first().isVisible()).toBe(false);

    await page.setViewportSize({ width: 1024, height: 768 });
    await openOverview();
    expect(await page.locator(".ov-row .ov-c-skills").first().isVisible()).toBe(false);
    expect(await page.locator(".ov-row .ov-c-model").first().isVisible()).toBe(true);
  });
});
