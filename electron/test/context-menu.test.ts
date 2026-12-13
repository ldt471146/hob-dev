import { describe, expect, it } from "vitest";
import { contextMenuItems } from "../src/context-menu.ts";

const allEditable = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true };

describe("web contents context menu", () => {
  it("offers copy for selected text and nothing else on a plain page", () => {
    expect(contextMenuItems({ selectionText: "要复制的一段" }, true)).toEqual([{ id: "copy", label: "复制" }]);
    expect(contextMenuItems({ selectionText: "copy me", editFlags: allEditable }, false)).toEqual([
      { id: "copy", label: "Copy" },
      { id: "selectAll", label: "Select All" },
    ]);
  });

  it("keeps the menu empty when there is no selection, input or link, so page menus are not covered", () => {
    expect(contextMenuItems({}, true)).toEqual([]);
    expect(contextMenuItems({ selectionText: "", isEditable: false, editFlags: allEditable }, true)).toEqual([]);
    expect(contextMenuItems({ editFlags: { canSelectAll: true } }, true)).toEqual([]);
  });

  it("offers cut, paste and select all in an empty input", () => {
    expect(contextMenuItems({ isEditable: true, editFlags: allEditable }, true)).toEqual([
      { id: "cut", label: "剪切" },
      { id: "paste", label: "粘贴" },
      { id: "selectAll", label: "全选" },
    ]);
  });

  it("combines copy with the input actions when text is selected in an input", () => {
    expect(contextMenuItems({ selectionText: "hi", isEditable: true, editFlags: allEditable }, false)).toEqual([
      { id: "copy", label: "Copy" },
      { id: "cut", label: "Cut" },
      { id: "paste", label: "Paste" },
      { id: "selectAll", label: "Select All" },
    ]);
  });

  it("follows editFlags instead of assuming every action is available", () => {
    expect(contextMenuItems({ isEditable: true, editFlags: { canPaste: false, canSelectAll: true } }, true))
      .toEqual([{ id: "selectAll", label: "全选" }]);
    expect(contextMenuItems({ isEditable: true, editFlags: { canCut: false, canPaste: true, canSelectAll: false } }, true))
      .toEqual([{ id: "paste", label: "粘贴" }]);
    // 密码框里 Electron 报 canCopy=false：不给复制，避免把密码写进剪贴板。
    expect(contextMenuItems({ selectionText: "secret", editFlags: { canCopy: false, canSelectAll: true } }, true))
      .toEqual([{ id: "selectAll", label: "全选" }]);
  });

  it("puts link actions first and only accepts http(s) links", () => {
    expect(contextMenuItems({ linkURL: "https://example.com/a", editFlags: allEditable }, true)).toEqual([
      { id: "openLink", label: "在浏览器中打开" },
      { id: "copyLink", label: "复制链接地址" },
    ]);
    expect(contextMenuItems({ linkURL: "https://example.com/a", selectionText: "example", editFlags: allEditable }, false)).toEqual([
      { id: "openLink", label: "Open in Browser" },
      { id: "copyLink", label: "Copy Link Address" },
      { type: "separator" },
      { id: "copy", label: "Copy" },
      { id: "selectAll", label: "Select All" },
    ]);
    expect(contextMenuItems({ linkURL: "file:///C:/Windows/System32" }, true)).toEqual([]);
    expect(contextMenuItems({ linkURL: "javascript:alert(1)" }, true)).toEqual([]);
  });
});
