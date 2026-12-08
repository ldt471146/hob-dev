// 设置 → 通用 → 账号：这台设备现在是登录着的，退出登录放在这里（对话页顶部不再有「…」菜单）。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { logout } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";

/**
 * 退出是不可逆的一步：点了先弹一张确认卡，确认后才真的退。
 * 退完界面回到登录页，这一页跟着卸载，所以 busy 只用来挡住重复点击。
 */
export function AccountSection() {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // 登录的是哪一台 Hob：同一台机器上可能同时开着测试实例
  const host = typeof window === "undefined" ? "" : window.location.host;
  const close = () => {
    if (!busy) setConfirming(false);
  };
  const signOut = async () => {
    setBusy(true);
    await logout();
  };
  return (
    <>
      <div className="kvrow">
        <span className="k">{t("登录状态")}</span>
        <span className="v">{host ? `${t("已登录")} · ${host}` : t("已登录")}</span>
      </div>
      <div className="sfoot">
        <span className="sp" />
        <button type="button" className="hob-btn hob-btn-danger" disabled={busy} onClick={() => setConfirming(true)}>{t("退出登录")}</button>
      </div>
      <div className="note">{t("退出后这台设备需要重新输入密码才能进来，正在进行的任务不受影响。")}</div>
      {confirming ? (
        <DialogShell
          label={t("退出登录")}
          title={t("退出登录？")}
          onClose={close}
          onSubmit={(event) => { event.preventDefault(); void signOut(); }}
          actions={<>
            <button type="button" className="hob-btn" disabled={busy} onClick={close}>{t("取消")}</button>
            <button type="submit" className="hob-btn hob-btn-danger" disabled={busy}>{busy ? t("正在退出…") : t("退出登录")}</button>
          </>}
        >
          <div className="gcreate-note">{t("退出后这台设备需要重新输入密码才能进来，正在进行的任务不受影响。")}</div>
        </DialogShell>
      ) : null}
    </>
  );
}
