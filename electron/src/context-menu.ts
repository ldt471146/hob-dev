// 网页右键菜单的条目构造。只依赖 Electron 传来的参数，不碰 Menu/clipboard，方便单测。
// 没有可做的操作时返回空数组：页面自己的右键菜单（助手、话题、群等）不能被系统菜单盖住。

export type ContextMenuCommand = "copy" | "cut" | "paste" | "selectAll" | "openLink" | "copyLink";

export interface ContextMenuParams {
  selectionText?: string;
  isEditable?: boolean;
  editFlags?: {
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
  linkURL?: string;
}

export interface ContextMenuItem {
  id?: ContextMenuCommand;
  label?: string;
  type?: "separator";
}

/** 选中的文字、输入框和链接各自的菜单项；`zh` 跟应用菜单一样按系统语言定。 */
export function contextMenuItems(params: ContextMenuParams, zh: boolean): ContextMenuItem[] {
  const selection = typeof params.selectionText === "string" && params.selectionText.length > 0;
  const editable = params.isEditable === true;
  const flags = params.editFlags ?? {};
  // 只放行 http/https，和 shell.openExternal 的白名单一致；其它协议不显示「打开」。
  const link = typeof params.linkURL === "string" && /^https?:\/\//i.test(params.linkURL) ? params.linkURL : "";

  const items: ContextMenuItem[] = [];
  if (link) {
    items.push({ id: "openLink", label: zh ? "在浏览器中打开" : "Open in Browser" });
    items.push({ id: "copyLink", label: zh ? "复制链接地址" : "Copy Link Address" });
  }

  const edit: ContextMenuItem[] = [];
  // 密码框里 Electron 会把 canCopy 报成 false：跟着它，别把密码放进剪贴板。
  if (selection && flags.canCopy !== false) edit.push({ id: "copy", label: zh ? "复制" : "Copy" });
  if (editable && flags.canCut) edit.push({ id: "cut", label: zh ? "剪切" : "Cut" });
  if (editable && flags.canPaste) edit.push({ id: "paste", label: zh ? "粘贴" : "Paste" });
  // 页面任何地方都能「全选」，但只在输入框里或已经有选区时给：否则每一次右键都会弹一个只有全选的系统菜单，
  // 盖住 web 自己的右键菜单（助手、话题、群、分类都是自己画的）。
  if (flags.canSelectAll && (editable || selection)) edit.push({ id: "selectAll", label: zh ? "全选" : "Select All" });

  if (items.length && edit.length) items.push({ type: "separator" });
  items.push(...edit);
  return items;
}
