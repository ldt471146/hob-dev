import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../store.ts", () => ({ logout: vi.fn() }));

import { AccountSection } from "./AccountSection.tsx";

describe("设置里的账号块", () => {
  it("显示登录状态：这一台设备现在是登录着的", () => {
    const html = renderToStaticMarkup(<AccountSection />);
    expect(html).toContain("登录状态");
    expect(html).toContain("已登录");
  });

  it("退出登录是红字按钮，旁边说清退出后要重新输密码、任务不受影响", () => {
    const html = renderToStaticMarkup(<AccountSection />);
    expect(html).toContain("退出登录");
    expect(html).toContain("hob-btn-danger");
    expect(html).toContain("重新输入密码才能进来");
    expect(html).toContain("正在进行的任务不受影响");
  });

  it("确认卡要点了才出现：一进来不能有对话框", () => {
    const html = renderToStaticMarkup(<AccountSection />);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("确认");
  });
});
