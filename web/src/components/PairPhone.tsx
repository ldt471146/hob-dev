// 设置 → 连接手机：给安卓 App 的 WebView 壳用的配对页。
// 页面自己画二维码（uqr 只算矩阵，SVG 由这里拼），下面是 6 位码、倒计时和「手机上怎么连」。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { PairCodeView } from "../../../shared/types.ts";
import { currentPairCode, newPairCode } from "../store.ts";
import { Empty } from "./Empty.tsx";
import { PairQr } from "./PairQr.tsx";
import { Group, PageHead } from "./SettingsParts.tsx";

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function PairSection() {
  const [view, setView] = useState<PairCodeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const loading = useRef(false);

  const load = async (fresh: boolean) => {
    if (loading.current) return;
    loading.current = true;
    setBusy(true);
    const result = fresh ? await newPairCode() : await currentPairCode();
    loading.current = false;
    setBusy(false);
    if (result.ok) {
      setView(result.view);
      setError(null);
      setNow(Date.now());
    } else {
      setError(result.error);
    }
  };

  useEffect(() => {
    void load(false);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const remaining = view ? Math.max(0, Math.ceil((Date.parse(view.expiresAt) - now) / 1000)) : 0;
  // 到点自动换一个新码，旧码随即作废
  useEffect(() => {
    if (view && remaining === 0) void load(true);
  }, [view, remaining]);

  return (
    <>
      <PageHead title={t("连接手机")} desc={t("用手机 App 扫下面的二维码或填配对码，就能连上这台服务器，不用手输密码。")} />
      <Group>
        <div className="lbl">{t("配对码")}</div>
        {error ? <div className="badline" role="status">{error}</div> : null}
        {!view ? (
          error ? <button className="hob-btn" onClick={() => void load(false)}>{t("重试")}</button> : <Empty><span>{t("正在生成配对码…")}</span></Empty>
        ) : (
          <div className="pair">
            <PairQr text={view.uri} />
            <div className="pair-side">
              <div className="pair-code" aria-label={t("配对码")}>{view.code}</div>
              <div className={`pair-left${remaining <= 30 ? " urgent" : ""}`}>
                {remaining > 0 ? t("还剩 {time}", { time: clock(remaining) }) : t("已过期，正在换新码…")}
              </div>
              <div className="pair-addr">
                <span className="k">{t("服务器地址")}</span>
                <span className="v">{view.url}</span>
              </div>
              <button className="hob-btn" onClick={() => void load(true)} disabled={busy}>
                {busy ? t("正在换码…") : t("换一个码")}
              </button>
            </div>
          </div>
        )}
        <div className="note">{t("配对码 5 分钟内有效，只能用一次。换码后旧码立刻失效。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("手机上怎么连")}</div>
        <ol className="pair-steps">
          <li>{t("在手机上打开 Hob App（还没装就先用安装包装好）。")}</li>
          <li>{t("点「连接服务器」，扫上面的二维码；摄像头不好用就手填那 6 位配对码。")}</li>
          <li>{t("连上后 App 会自己记住登录状态，下次打开直接进。")}</li>
        </ol>
        <div className="note">{t("二维码里是 hob://connect?url=服务器地址&code=配对码。手机和服务器不在同一个网络时，要先能访问上面的服务器地址。")}</div>
      </Group>
    </>
  );
}
