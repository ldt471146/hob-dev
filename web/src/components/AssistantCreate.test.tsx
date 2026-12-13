import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assistantNameError } from "../../../shared/assistant-create.ts";
import { setLocale } from "../../../shared/i18n.ts";
import "../i18n/en/index.ts";
import { realApi } from "../api.ts";
import { NewAssistantDialog } from "./AssistantCreate.tsx";

vi.mock("../store.ts", () => ({
  useApp: () => ({ assistants: [] }),
  createAssistant: vi.fn(),
  createAssistantWithAvatar: vi.fn(),
  newAssistant: vi.fn(),
}));
vi.mock("react-dom", async (load) => ({ ...await load<typeof import("react-dom")>(), createPortal: (node: unknown) => node }));

afterEach(() => {
  setLocale("zh-CN");
  vi.unstubAllGlobals();
});

describe("手动新建助手", () => {
  it("展示创建入口、默认选项和必填名字", () => {
    vi.stubGlobal("document", { body: null });
    const html = renderToStaticMarkup(<NewAssistantDialog onClose={() => {}} />);

    expect(html).toContain('role="dialog"');
    expect(html).toMatch(/<input[^>]+required=""[^>]+autoFocus=""[^>]+name="name"/i);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("pet-grid");
    expect(html).toContain("--av-size:76px");
    for (const label of ["找 Hob 聊着建", "详细职责", "补充提示词", "工作目录（可选）", "多话题模式", "执行命令", "修改文件", "图像生成", "内置造型", "上传图片"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('type="submit"');
    // 新建默认多话题：开关默认就是开的（想单会话的用户自己取消）
    expect(html).toMatch(/多话题模式<\/span><input[^>]*checked=""/);
    expect(assistantNameError("   ")).toBeTruthy();
    expect(assistantNameError("字".repeat(41))).toBeTruthy();
    expect(assistantNameError("  周报助手  ")).toBeNull();
  });

  it("将可选多话题字段发送到创建接口", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ assistant: { id: "assistant-1" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const body = { name: "周报助手", topics: true };
    await realApi.createAssistant(body);

    expect(fetchMock).toHaveBeenCalledWith("/api/assistants", expect.objectContaining({
      method: "POST",
      body: JSON.stringify(body),
    }));
  });
});
