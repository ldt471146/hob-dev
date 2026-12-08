import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = readFileSync(new URL("./Chat.tsx", import.meta.url), "utf8");
// 手机对话页（ChatPage）是这个文件最后一段，桌面版 Chat 在上面
const page = src.slice(src.indexOf("export const ChatPage"));

describe("手机上对话页顶部", () => {
  it("不再放「…」按钮：标题胶囊本身就是信息面板的入口，顶部只剩返回 + 胶囊", () => {
    expect(page).toContain("chead mobile");
    expect(page).not.toContain('name="more"');
    expect(page).toContain("<ChatHead");
  });

  it("开着话题时才在右上角留一颗「关闭话题」，没有话题就什么都不放", () => {
    expect(page).toContain("{topic && !topic.closedAt ? (");
    expect(page).toContain("<TopicClose topic={topic} variant=\"header\" mobile />");
  });
});
