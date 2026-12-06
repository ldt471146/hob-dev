// 统一头像组件的渲染分支：有图片走 <img>（同源 API 地址、空 alt、圆形裁切），
// 没有图片或引用不合格式就渲染原来的果冻 SVG。
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import "../i18n/en/index.ts";
import { AssistantAvatar, Avatar } from "../sprites.tsx";

afterEach(() => setLocale("zh-CN"));

const IMAGE_ID = "c".repeat(64);
const assistant = { id: "hob", name: "Hob", sprite: "hex:red", avatarImage: { id: IMAGE_ID }, avatarRevision: 1 };

describe("AssistantAvatar", () => {
  it("有图片引用：渲染同源 API 图片，空 alt，不再挂果冻", () => {
    const html = renderToStaticMarkup(<AssistantAvatar assistant={assistant} size={40} />);
    expect(html).toContain(`src="/api/assistants/hob/avatar/${IMAGE_ID}.webp"`);
    expect(html).toContain('class="av-img');
    expect(html).toContain('alt=""');
    expect(html).toContain("av-photo");
    expect(html).not.toContain("av-pet");
    expect(html).not.toContain("<svg");
    expect(html).toContain("--av-size:40px");
  });

  it("没有图片、引用不合格式或没有引用时回落果冻", () => {
    for (const value of [
      { ...assistant, avatarImage: undefined },
      { ...assistant, avatarImage: { id: "img:old.png" } },
      { ...assistant, avatarImage: { id: "" } },
    ]) {
      const html = renderToStaticMarkup(<AssistantAvatar assistant={value} size={40} />);
      expect(html).toContain("av-pet");
      expect(html).not.toContain("<img");
      expect(html).toContain("<svg");
    }
  });

  it("外层状态角标、标题和点击都照旧", () => {
    const html = renderToStaticMarkup(
      <AssistantAvatar assistant={assistant} size={30} mark="busy" title="Hob" onClick={() => undefined} />,
    );
    expect(html).toContain('title="Hob"');
    expect(html).toContain("av-mark present");
    expect(html).toContain("av-mark-icon");
  });

  it("尺寸很小的头像也用同一个图片分支（object-fit 由样式保证）", () => {
    const html = renderToStaticMarkup(<AssistantAvatar assistant={assistant} size={16} />);
    expect(html).toContain("--av-size:16px");
    expect(html).toContain("av-img");
  });

  it("Avatar 直接给 image 时同样优先图片（上传预览用）", () => {
    const html = renderToStaticMarkup(<Avatar sprite="sphere" image="/api/assistants/hob/avatar/preview.webp" size={112} free />);
    expect(html).toContain('src="/api/assistants/hob/avatar/preview.webp"');
    expect(html).not.toContain("<svg");
  });
});
