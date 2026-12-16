import { Component, Suspense, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";

export class LazyPageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (this.state.failed) return (
      <div className="boot-card" role="alert">
        <p>{t("页面加载失败，请刷新后重试。")}</p>
        <button className="hob-btn hob-btn-primary" onClick={() => location.reload()}>{t("刷新")}</button>
      </div>
    );
    return <Suspense fallback={<div className="lazy-page-loading" role="status">{t("正在加载…")}</div>}>{this.props.children}</Suspense>;
  }
}
