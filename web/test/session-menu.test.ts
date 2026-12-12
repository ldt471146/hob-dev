import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import type { Browser } from "playwright-core";
import { launchTestBrowser } from "./browser.ts";

let server: ViteDevServer;
let browser: Browser;

beforeAll(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  browser = await launchTestBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

it("手机会话面板：点遮罩只关闭面板，不点进下面的话题，还能再次打开", async () => {
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("测试服务器没有端口");
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "zh-CN",
  });
  // 首页的上下文用量独立于 mock 数据，不能让它访问开发服务器的 API 代理。
  await page.route("**/api/assistants/*/context", (route) => route.fulfill({ json: { percent: null } }));
  await page.addInitScript(() => localStorage.setItem("hob.push-prompt-dismissed", "1"));
  await page.goto(`http://127.0.0.1:${address.port}/?mock=1&scene=assistant-topics-home&lang=zh-CN`, { waitUntil: "commit" });
  await page.locator(".mpins").getByText("日程统筹", { exact: true }).tap({ timeout: 60_000 });
  const chip = page.locator(".mpane.topics:not([inert]) .sess-chip");
  const panel = page.locator(".sess-pop.sheet");
  await chip.tap();
  await panel.waitFor();

  // 用真实触摸点在话题行正上方的遮罩上，不能只派发 click（会漏掉按下时卸载遮罩的穿透）。
  const topic = page.locator(".gtopics-list").getByText("年度体检预约", { exact: true });
  const box = (await topic.boundingBox())!;
  await page.locator(".sess-scrim").tap({ position: { x: box.x + box.width / 2, y: box.y + box.height / 2 } });
  await panel.waitFor({ state: "detached" });
  expect(await page.locator(".mpane.chat").count()).toBe(0);
  await chip.tap();
  await panel.waitFor();
}, 90_000);
