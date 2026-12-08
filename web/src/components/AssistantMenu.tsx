// 助手 / 群的操作菜单：桌面右键在指针处弹浮层，手机长按从底部滑上面板（见 RowActionSheet.tsx）。
// 两种呈现共用同一份菜单项，动作实现只有一份，只是换「呈现方式」和触发方式。
import { t } from "../../../shared/i18n.ts";
import { Fragment, useEffect, useRef, useState } from "react";
import type { CategoryKind } from "../../../shared/categories.ts";
import { categoriesOf, categoryNameProblem, EMPTY_CATEGORIES } from "../categories.ts";
import { useLeave } from "../motion.ts";
import { closeAssistantMenu, createCategory, moveToCategory, openAssistant, openAssistantMenu, openAssistantPanel, openAssistantSheet, openCommunityShare, openGroup, openGroupSettings, openPackExport, openRowDialog, patchAssistant, pinConversation, select, selectGroup, unpinConversation, useApp } from "../store.ts";
import { Icon } from "../icons.tsx";
import { useContextBox, useHoldMenu, type HoldMenuHandlers } from "./hold-menu.ts";
import { RowMenuDialog } from "./RowMenuDialog.tsx";
import { RowActionSheet, type RowAction } from "./RowActionSheet.tsx";

export type AssistantMenuHandlers = HoldMenuHandlers;

/**
 * 挂在助手 / 群头像或列表行上：桌面右键弹浮层，触屏长按弹底部操作面板（这一行同时进入选中态）。
 * 弹出后还会跟一次 click，takeHeld 让那个 click 不算数（不然会顺手把对话打开）。
 */
export function useAssistantMenu(item: { id: string }): {
  handlers: AssistantMenuHandlers;
  takeHeld: () => boolean;
} {
  return useHoldMenu((x, y) => openAssistantMenu(item.id, x, y), true, () => openAssistantSheet(item.id));
}

/**
 * 菜单本体（挂在 App 上，两种布局共用）。
 *
 * 这里只能有一个 return，菜单和弹窗必须始终是同一棵树里的同一个位置：点「删除助手 / 重命名」
 * 是关菜单 + 开弹窗一起发生的，菜单收起 165ms 后才会真的卸载；要是那一刻把弹窗换到另一棵子树里，
 * React 会把弹窗整个卸掉重挂，遮罩和卡片的入场动画从头再播一遍，看着就是闪一下。
 */
export function AssistantMenu() {
  const s = useApp();
  const menu = s.menu;
  const leave = useLeave(Boolean(menu), 165);
  const lastMenu = useRef(menu);
  if (menu) lastMenu.current = menu;
  const shown = menu ?? (leave.mounted ? lastMenu.current : null);
  // 手机上长按弹的是底部面板：不用按坐标定位，遮罩和下滑关闭都由面板自己管
  const sheet = Boolean(shown?.sheet);
  const box = useContextBox(sheet ? null : menu, closeAssistantMenu);
  const a = shown ? s.assistants.find((x) => x.id === shown.id) : undefined;
  const g = shown && !a ? s.groups.find((x) => x.id === shown.id) : undefined;
  // 「移动到分类」的二级菜单：点开了才占菜单位置（触屏上没有悬停，用点进去再返回）
  const [pane, setPane] = useState<"main" | "category">("main");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 每次弹菜单都从主菜单开始
  useEffect(() => {
    setPane("main");
    setCreating(false);
    setName("");
    setBusy(false);
    setError(null);
  }, [menu]);

  const run = (fn: () => void) => {
    closeAssistantMenu();
    fn();
  };

  const kind: CategoryKind = g ? "group" : "assistant";
  const categories = categoriesOf(s.categories ?? EMPTY_CATEGORIES, kind);
  // 行上记着的分类（指向不存在的分类时当未分类）
  const rawCategory = g ? g.category : a?.category;
  const current = categories.find((category) => category.id === rawCategory)?.id ?? null;
  const problem = categoryNameProblem(name);
  // 新建分类并把这一行直接挪进去（菜单里建完就生效，不用再点一次）
  const createAndMove = async () => {
    if (busy || !shown) {
      // 正在建、或者菜单已经关了：什么都不做
    } else if (problem) {
      setError(problem);
    } else {
      setBusy(true);
      const result = await createCategory(name, kind);
      setBusy(false);
      if ("error" in result) setError(result.error);
      else {
        await moveToCategory(kind, shown.id, result.category.id);
        closeAssistantMenu();
      }
    }
  };

  // 主菜单：群和助手各自一份。面板里群用「群设置 / 改群名 / 解散群」，浮层里照旧。
  const main: RowAction[] = g ? [
    { key: "open", label: t("打开"), run: () => run(() => void openGroup(g.id)) },
    {
      key: "pin",
      label: s.groupPrefs[g.id]?.pinned ? t("取消置顶") : t("放在顶部"),
      run: () => run(() => void (s.groupPrefs[g.id]?.pinned ? unpinConversation(g.id) : pinConversation(g.id))),
    },
    { key: "category", label: t("移动到分类"), chevron: true, run: () => setPane("category") },
    {
      key: "settings",
      label: sheet ? t("群设置") : t("编辑群"),
      run: () => run(() => {
        void selectGroup(g.id, false);
        openGroupSettings(g.parentId ?? g.id);
      }),
    },
    // 话题不能单独导出：包里只有整群
    ...(g.parentId ? [] : [
      { key: "export", label: t("导出群"), run: () => run(() => openPackExport("group", g.id)) },
      { key: "share", label: t("分享到社区…"), run: () => run(() => openCommunityShare({ kind: "group", id: g.id })) },
    ]),
    {
      key: "rename",
      label: sheet ? t("改群名") : t("重命名"),
      run: () => run(() => openRowDialog({ mode: "rename", kind: "group", id: g.id })),
    },
    // 话题用关闭，不用解散
    ...(g.parentId ? [] : [{
      key: "delete",
      label: t("解散群"),
      // 面板里第二行先说清后果，点下去还有一张确认卡
      detail: t("从列表移除，话题和时间线移进归档"),
      danger: true,
      run: () => run(() => openRowDialog({ mode: "delete", kind: "group", id: g.id })),
    }]),
  ] : a ? [
    { key: "open", label: t("打开"), run: () => run(() => void openAssistant(a.id)) },
    { key: "pin", label: a.pinned ? t("取消置顶") : t("放在顶部"), run: () => run(() => void patchAssistant(a.id, { pinned: !a.pinned })) },
    { key: "category", label: t("移动到分类"), chevron: true, run: () => setPane("category") },
    ...(a.primary ? [] : [{
      key: "hide",
      label: a.hidden ? t("放回列表") : t("收起这个助手"),
      run: () => run(() => void patchAssistant(a.id, { hidden: !a.hidden })),
    }]),
    {
      key: "settings",
      label: t("助手设置"),
      run: () => run(() => {
        void select(a.id, false);
        openAssistantPanel();
      }),
    },
    { key: "export", label: t("导出助手"), run: () => run(() => openPackExport("assistant", a.id)) },
    { key: "share", label: t("分享到社区…"), run: () => run(() => openCommunityShare({ kind: "assistant", id: a.id })) },
    { key: "rename", label: t("重命名"), run: () => run(() => openRowDialog({ mode: "rename", kind: "assistant", id: a.id })) },
    // 主助手不能归档（服务端会拒），菜单里就不给删除
    ...(a.primary ? [] : [{
      key: "delete",
      label: t("删除助手"),
      detail: t("从列表和所在的群里移除，对话移进归档"),
      danger: true,
      run: () => run(() => openRowDialog({ mode: "delete", kind: "assistant", id: a.id })),
    }]),
  ] : [];

  // 新建分类的输入框：点「新建分类…」就长在这一项下面
  const createForm = creating ? (
    <>
      <form className="cat-new" onSubmit={(event) => { event.preventDefault(); void createAndMove(); }}>
        <input
          autoFocus
          autoComplete="off"
          value={name}
          placeholder={t("分类名称")}
          onChange={(event) => { setName(event.target.value); setError(null); }}
        />
        <button type="submit" className="hob-btn" disabled={busy || Boolean(problem)}>{busy ? t("正在创建…") : t("创建")}</button>
      </form>
      {error ?? (name.trim() ? problem : null) ? <div className="cat-error" role="alert">{error ?? problem}</div> : null}
    </>
  ) : null;

  const category: RowAction[] = shown ? [
    ...categories.map((item) => ({
      key: `cat:${item.id}`,
      label: item.name,
      count: item.count,
      checked: current === item.id,
      run: () => run(() => void moveToCategory(kind, shown.id, item.id)),
    })),
    { key: "new", label: t("新建分类…"), run: () => setCreating(true), after: createForm },
    { key: "out", label: t("移出分类"), disabled: !current, run: () => run(() => void moveToCategory(kind, shown.id, null)) },
  ] : [];

  // 「移动到分类」点开后同一个菜单换成二级内容（位置、尺寸跟着重新算）
  const items = pane === "category" ? category : main;
  const popup = pane === "category" ? (
    <>
      <button className="cat-back" onClick={() => setPane("main")}><span aria-hidden="true">‹</span> {t("移动到分类")}</button>
      {category.map((item) => (
        <Fragment key={item.key}>
          <button className="cat-row" disabled={item.disabled} onClick={item.run}>
            <span>{item.label}</span>
            {item.count === undefined ? null : <span className="cat-count">{item.count}</span>}
            {item.checked ? <Icon name="check" size={14} className="cat-check" /> : null}
          </button>
          {item.after ?? null}
        </Fragment>
      ))}
    </>
  ) : main.map((item) => (
    <button key={item.key} className={item.danger ? "danger" : undefined} onClick={item.run}>
      {item.label}
      {item.chevron ? <span className="cat-more" aria-hidden="true">›</span> : null}
    </button>
  ));

  return (
    <>
      {leave.mounted && items.length ? (
        sheet ? (
          <RowActionSheet
            leaving={leave.leaving}
            title={g?.name ?? a?.name ?? ""}
            subtitle={g ? t("{n} 位成员", { n: g.members.length }) : a?.duty || undefined}
            back={pane === "category" ? { label: t("移动到分类"), onBack: () => setPane("main") } : undefined}
            actions={items}
            onClose={closeAssistantMenu}
          />
        ) : (
          <div className={`amenu${leave.leaving ? " leaving" : ""}`} ref={box} onContextMenu={(e) => e.preventDefault()}>
            {popup}
          </div>
        )
      ) : null}
      <RowMenuDialog />
    </>
  );
}
