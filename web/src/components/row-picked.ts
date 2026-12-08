// 长按列表行后，这一行是不是正被选中（底部操作面板开着）：行上高亮用。
// 只有手机长按走面板，桌面右键弹的是浮层，不算选中。
import { useAppSelect, type State } from "../store.ts";

export function rowPicked(menu: State["menu"], id: string): boolean {
  return menu?.sheet === true && menu.id === id;
}

export function useRowPicked(id: string): boolean {
  return useAppSelect((s) => rowPicked(s.menu, id));
}
