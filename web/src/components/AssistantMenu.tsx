// 助手 / 群聊的右键 / 长按菜单：打开、置顶、移动到分类、收起、设置、导出、分享、重命名、删除。桌面右键，手机长按约 500ms。
import { t } from "../../../shared/i18n.ts";
import { useEffect, useRef, useState } from "react";
import type { CategoryKind } from "../../../shared/categories.ts";
import { categoriesOf, categoryNameProblem, EMPTY_CATEGORIES } from "../categories.ts";
import { useLeave } from "../motion.ts";
import { closeAssistantMenu, createCategory, moveToCategory, openAssistant, openAssistantMenu, openAssistantPanel, openCommunityShare, openGroup, openGroupSettings, openPackExport, openRowDialog, patchAssistant, pinConversation, select, selectGroup, unpinConversation, useApp } from "../store.ts";
import { Icon } from "../icons.tsx";
import { useContextBox, useHoldMenu, type HoldMenuHandlers } from "./hold-menu.ts";
import { RowMenuDialog } from "./RowMenuDialog.tsx";

export type AssistantMenuHandlers = HoldMenuHandlers;

/**
 * 挂在助手 / 群头像或列表行上：右键或长按弹菜单。
 * 长按弹出后还会跟一次 click，takeHeld 让那个 click 不算数（不然会顺手把对话打开）。
 */
export function useAssistantMenu(item: { id: string }): {
  handlers: AssistantMenuHandlers;
  takeHeld: () => boolean;
} {
  return useHoldMenu((x, y) => openAssistantMenu(item.id, x, y));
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
  const box = useContextBox(menu, closeAssistantMenu);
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
  // 主助手不能归档（服务端会拒），菜单里就不给删除
  const danger = (label: string, open: () => void) => (
    <button className="danger" onClick={() => run(open)}>{label}</button>
  );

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

  const categoryItems = shown && (g || a) ? (
    <>
      <button className="cat-back" onClick={() => setPane("main")}><span aria-hidden="true">‹</span> {t("移动到分类")}</button>
      {categories.map((category) => (
        <button key={category.id} className="cat-row" onClick={() => run(() => void moveToCategory(kind, shown.id, category.id))}>
          <span>{category.name}</span>
          <span className="cat-count">{category.count}</span>
          {current === category.id ? <Icon name="check" size={14} className="cat-check" /> : null}
        </button>
      ))}
      <button className="cat-row" onClick={() => setCreating(true)}>{t("新建分类…")}</button>
      {creating ? (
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
      ) : null}
      {error ?? (creating && name.trim() ? problem : null) ? <div className="cat-error" role="alert">{error ?? problem}</div> : null}
      <button className="cat-row" disabled={!current} onClick={() => run(() => void moveToCategory(kind, shown.id, null))}>{t("移出分类")}</button>
    </>
  ) : null;

  const mainItems = g ? (
    <>
      <button onClick={() => run(() => void openGroup(g.id))}>{t("打开")}</button>
      <button onClick={() => run(() => void (s.groupPrefs[g.id]?.pinned ? unpinConversation(g.id) : pinConversation(g.id)))}>
        {s.groupPrefs[g.id]?.pinned ? t("取消置顶") : t("放在顶部")}
      </button>
      <button onClick={() => setPane("category")}>
        {t("移动到分类")}<span className="cat-more" aria-hidden="true">›</span>
      </button>
      <button
        onClick={() =>
          run(() => {
            void selectGroup(g.id, false);
            openGroupSettings(g.parentId ?? g.id);
          })
        }
      >
        {t("编辑群")}
      </button>
      {/* 话题不能单独导出：包里只有整群 */}
      {g.parentId ? null : <>
        <button onClick={() => run(() => openPackExport("group", g.id))}>{t("导出群")}</button>
        <button onClick={() => run(() => openCommunityShare({ kind: "group", id: g.id }))}>{t("分享到社区…")}</button>
      </>}
      <button onClick={() => run(() => openRowDialog({ mode: "rename", kind: "group", id: g.id }))}>{t("重命名")}</button>
      {/* 话题用关闭，不用归档 */}
      {g.parentId ? null : danger(t("删除群"), () => openRowDialog({ mode: "delete", kind: "group", id: g.id }))}
    </>
  ) : a ? (
    <>
      <button onClick={() => run(() => void openAssistant(a.id))}>{t("打开")}</button>
      <button onClick={() => run(() => void patchAssistant(a.id, { pinned: !a.pinned }))}>
        {a.pinned ? t("取消置顶") : t("放在顶部")}
      </button>
      <button onClick={() => setPane("category")}>
        {t("移动到分类")}<span className="cat-more" aria-hidden="true">›</span>
      </button>
      {a.primary ? null : (
        <button onClick={() => run(() => void patchAssistant(a.id, { hidden: !a.hidden }))}>
          {a.hidden ? t("放回列表") : t("收起这个助手")}
        </button>
      )}
      <button
        onClick={() =>
          run(() => {
            void select(a.id, false);
            openAssistantPanel();
          })
        }
      >
        {t("助手设置")}
      </button>
      <button onClick={() => run(() => openPackExport("assistant", a.id))}>{t("导出助手")}</button>
      <button onClick={() => run(() => openCommunityShare({ kind: "assistant", id: a.id }))}>{t("分享到社区…")}</button>
      <button onClick={() => run(() => openRowDialog({ mode: "rename", kind: "assistant", id: a.id }))}>{t("重命名")}</button>
      {a.primary ? null : danger(t("删除助手"), () => openRowDialog({ mode: "delete", kind: "assistant", id: a.id }))}
    </>
  ) : null;

  // 「移动到分类」点开后同一个菜单换成二级内容（位置、尺寸跟着重新算）
  const items = pane === "category" ? categoryItems : mainItems;

  return (
    <>
      {leave.mounted && items ? (
        <div className={`amenu${leave.leaving ? " leaving" : ""}`} ref={box} onContextMenu={(e) => e.preventDefault()}>
          {items}
        </div>
      ) : null}
      <RowMenuDialog />
    </>
  );
}
