// 助手 / 群聊的右键 / 长按菜单：打开、置顶、收起、设置、导出、分享、重命名、删除。桌面右键，手机长按约 500ms。
import { t } from "../../../shared/i18n.ts";
import { useRef } from "react";
import { useLeave } from "../motion.ts";
import { closeAssistantMenu, openAssistant, openAssistantMenu, openAssistantPanel, openCommunityShare, openGroup, openGroupSettings, openPackExport, openRowDialog, patchAssistant, pinConversation, select, selectGroup, unpinConversation, useApp } from "../store.ts";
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

/** 菜单本体（挂在 App 上，两种布局共用）。 */
export function AssistantMenu() {
  const s = useApp();
  const menu = s.menu;
  const leave = useLeave(Boolean(menu), 165);
  const lastMenu = useRef(menu);
  if (menu) lastMenu.current = menu;
  const shown = menu ?? (leave.mounted ? lastMenu.current : null);
  const box = useContextBox(menu, closeAssistantMenu);

  if (!leave.mounted || !shown) return <RowMenuDialog />;
  const a = s.assistants.find((x) => x.id === shown.id);
  const g = a ? null : s.groups.find((x) => x.id === shown.id);
  if (!a && !g) return <RowMenuDialog />;

  const run = (fn: () => void) => {
    closeAssistantMenu();
    fn();
  };
  // 主助手不能归档（服务端会拒），菜单里就不给删除
  const danger = (label: string, open: () => void) => (
    <button className="danger" onClick={() => run(open)}>{label}</button>
  );
  if (g) {
    const pinned = Boolean(s.groupPrefs[g.id]?.pinned);
    return (
      <>
        <div className={`amenu${leave.leaving ? " leaving" : ""}`} ref={box} onContextMenu={(e) => e.preventDefault()}>
          <button onClick={() => run(() => void openGroup(g.id))}>{t("打开")}</button>
          <button onClick={() => run(() => void (pinned ? unpinConversation(g.id) : pinConversation(g.id)))}>
            {pinned ? t("取消置顶") : t("放在顶部")}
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
        </div>
        <RowMenuDialog />
      </>
    );
  }

  return (
    <>
      <div className={`amenu${leave.leaving ? " leaving" : ""}`} ref={box} onContextMenu={(e) => e.preventDefault()}>
        <button onClick={() => run(() => void openAssistant(a!.id))}>{t("打开")}</button>
        <button onClick={() => run(() => void patchAssistant(a!.id, { pinned: !a!.pinned }))}>
          {a!.pinned ? t("取消置顶") : t("放在顶部")}
        </button>
        {a!.primary ? null : (
          <button onClick={() => run(() => void patchAssistant(a!.id, { hidden: !a!.hidden }))}>
            {a!.hidden ? t("放回列表") : t("收起这个助手")}
          </button>
        )}
        <button
          onClick={() =>
            run(() => {
              void select(a!.id, false);
              openAssistantPanel();
            })
          }
        >
          {t("助手设置")}
        </button>
        <button onClick={() => run(() => openPackExport("assistant", a!.id))}>{t("导出助手")}</button>
        <button onClick={() => run(() => openCommunityShare({ kind: "assistant", id: a!.id }))}>{t("分享到社区…")}</button>
        <button onClick={() => run(() => openRowDialog({ mode: "rename", kind: "assistant", id: a!.id }))}>{t("重命名")}</button>
        {a!.primary ? null : danger(t("删除助手"), () => openRowDialog({ mode: "delete", kind: "assistant", id: a!.id }))}
      </div>
      <RowMenuDialog />
    </>
  );
}
