import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDesktopOnboarding, openDesktopOnboarding, syncDesktopPrefs } from "../desktop-state.ts";
import { DesktopOnboarding } from "./DesktopOnboarding.tsx";

const app = vi.hoisted(() => ({
  phase: "ready", theme: "light",
  settings: { settings: { general: { aboutYou: { name: "Ada" } }, providers: [{ id: "existing" }] } },
}));
vi.mock("../store.ts", () => ({ useApp: () => app }));
vi.mock("../sprites.tsx", () => ({ Avatar: () => null, AssistantAvatar: () => null }));
vi.mock("react-dom", async (original) => ({
  ...await original<typeof import("react-dom")>(), createPortal: (node: React.ReactNode) => node,
}));

const firstRun = { onboardingDone: false, closeToTray: true, openAtLogin: false, globalShortcut: "Alt+Space" };
const render = () => renderToStaticMarkup(<DesktopOnboarding />);
beforeEach(() => {
  vi.stubGlobal("document", { body: {} });
  vi.stubGlobal("window", { hobDesktop: {
    getPrefs: vi.fn(), setPrefs: vi.fn(), getEnvironment: vi.fn(), moveToApplications: vi.fn(),
    openSystemPrivacy: vi.fn(), sendTestNotification: vi.fn(),
  } });
  app.phase = "ready";
});
afterEach(() => {
  closeDesktopOnboarding();
  syncDesktopPrefs(null);
  vi.unstubAllGlobals();
});

it("只在偏好已读取且应用就绪后展示首屏，已有服务商也进入准备环境", () => {
  expect(render()).toBe("");
  syncDesktopPrefs(firstRun);
  app.phase = "loading";
  expect(render()).toBe("");
  app.phase = "ready";
  expect(render()).toContain('role="dialog"');
});

it("完成或跳过后只响应手动打开", () => {
  syncDesktopPrefs({ ...firstRun, onboardingDone: true });
  expect(render()).toBe("");
  openDesktopOnboarding();
  expect(render()).toContain('role="dialog"');
  closeDesktopOnboarding();
  expect(render()).toBe("");
});
