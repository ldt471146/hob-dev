// 设置 → 外观：主题、配色、背景（纯色 / 渐变 / 图片 / 自己的图）、浓度与模糊、动效。
// 背景只存在这台设备的浏览器里；可读性靠「主题底色 + 不透明度」的纱，最坏情况的正文对比度在下面实时算给用户看。
import { useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import {
  GRADIENT_PRESETS, IMAGE_PRESETS, SOLID_PRESETS, backgroundStyle, readBackgroundFile, veilOf, worstCaseContrast, worstPixel,
  type BackgroundChoice,
} from "../appearance.ts";
import { setAppearance, setPalette, setTheme, useApp } from "../store.ts";
import { Group, PageHead, PalettePicker, Seg, paletteItems, themeItems } from "./SettingsParts.tsx";
import { Icon } from "../icons.tsx";

/** 当前主题的底色和正文色：算最坏情况对比度用（自定义属性在计算样式里就是写进去的 #rrggbb）。 */
function themeColors(): { bg: string; text: string } {
  const styles = getComputedStyle(document.documentElement);
  return { bg: styles.getPropertyValue("--bg").trim() || "#ffffff", text: styles.getPropertyValue("--text").trim() || "#18181a" };
}

export function AppearanceSection() {
  const s = useApp();
  const appearance = s.appearance;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const dark = s.theme === "dark" || (s.theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const veil = veilOf(appearance.strength, dark, appearance.background);
  const colors = themeColors();
  const ratio = worstCaseContrast(colors.bg, colors.text, veil, worstPixel(appearance.background, dark));
  const current = appearance.background;
  const is = (choice: BackgroundChoice) => {
    if (current.kind !== choice.kind) return false;
    if (current.kind === "none" || current.kind === "custom") return true;
    return "preset" in current && "preset" in choice && current.preset === choice.preset;
  };
  const pick = (choice: BackgroundChoice) => {
    setError(null);
    const failure = setAppearance({ background: choice });
    if (failure) setError(failure);
  };
  const upload = async (picked: File | undefined) => {
    if (!picked || busy) return;
    setBusy(true);
    setError(null);
    const result = await readBackgroundFile(picked);
    setBusy(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    const failure = setAppearance({ background: { kind: "custom", dataUrl: result.dataUrl } });
    if (failure) setError(failure);
  };
  const swatch = (choice: BackgroundChoice, label: string, style?: { background?: string; backgroundImage?: string }) => (
    <button
      type="button"
      role="radio"
      aria-checked={is(choice)}
      className={`ap-swatch${is(choice) ? " on" : ""}`}
      onClick={() => pick(choice)}
    >
      <span className={`ap-swatch-thumb${choice.kind === "none" ? " ap-thumb-none" : ""}`} style={style} />
      <span className="ap-swatch-name">{label}</span>
    </button>
  );

  return (
    <>
      <PageHead title={t("外观")} desc={t("主题、配色和背景。背景只存在这台设备的浏览器里，不跟账号同步；任何时候正文和输入框都保持清楚。")} />

      <Group>
        <div className="lbl">{t("主题")}</div>
        <Seg items={themeItems()} value={s.theme} onChange={setTheme} />
      </Group>

      <Group>
        <div className="lbl">{t("配色")}</div>
        <PalettePicker items={paletteItems()} value={s.palette} dark={dark} onChange={setPalette} />
        <div className="note">{t("深色和浅色各有一套颜色，配色不影响深浅；选了只存在这台设备的浏览器里。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("背景")}</div>
        <div className="ap-grid" role="radiogroup" aria-label={t("背景")}>
          {swatch({ kind: "none" }, t("无"))}
          {SOLID_PRESETS.map((preset) => swatch({ kind: "solid", preset: preset.id }, preset.label(), { background: preset.color }))}
          {GRADIENT_PRESETS.map((preset) => swatch({ kind: "gradient", preset: preset.id }, preset.label(), { backgroundImage: preset.css }))}
          {IMAGE_PRESETS.map((preset) => swatch({ kind: "image", preset: preset.id }, preset.label(), { backgroundImage: `url("${preset.url}")` }))}
          {current.kind === "custom" ? swatch({ kind: "custom", dataUrl: current.dataUrl }, t("我的图"), { backgroundImage: `url("${current.dataUrl}")` }) : null}
        </div>
        <div className="ap-upload">
          <input
            ref={file}
            type="file"
            accept="image/*"
            hidden
            aria-label={t("上传自己的图")}
            onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }}
          />
          <button type="button" className="hob-btn hob-btn-compact" disabled={busy} onClick={() => file.current?.click()}>
            <Icon name="image" size={14} /> {busy ? t("正在处理图片…") : t("上传自己的图")}
          </button>
          {current.kind !== "none" ? (
            <button type="button" className="hob-btn hob-btn-compact" onClick={() => pick({ kind: "none" })}>{t("去掉背景")}</button>
          ) : null}
          <span className="ap-note">{t("图片会缩到 1920px 以内再存，只留在这台设备。")}</span>
        </div>
        {error ? <div className="badline" role="alert">{error}</div> : null}
      </Group>

      <Group>
        <div className="lbl">{t("背景浓度")}</div>
        <div className="ap-row">
          <input
            className="ap-range"
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(appearance.strength * 100)}
            aria-label={t("背景浓度")}
            onChange={(event) => setAppearance({ strength: Number(event.target.value) / 100 })}
          />
          <span className="ap-value">{Math.round(appearance.strength * 100)}%</span>
        </div>
        <div className="lbl sub">{t("模糊强度")}</div>
        <div className="ap-row">
          <input
            className="ap-range"
            type="range"
            min={0}
            max={30}
            step={1}
            value={appearance.blur}
            aria-label={t("模糊强度")}
            onChange={(event) => setAppearance({ blur: Number(event.target.value) })}
          />
          <span className="ap-value">{appearance.blur} px</span>
        </div>
        <div className={`ap-check${ratio >= 4.5 ? " ok" : " bad"}`} role="status">
          <Icon name={ratio >= 4.5 ? "check" : "alert"} size={14} />
          {t("正文对比度（最坏情况） {ratio}:1 · {state}", { ratio: ratio.toFixed(1), state: ratio >= 4.5 ? t("达到 AA") : t("低于 AA") })}
        </div>
        <div className="ap-note">{t("内置预设按实测的最亮（深色主题）或最暗（浅色主题）像素、留一点余量算；自己的图按纯白/纯黑算：正文和输入框任何时候都不低于 4.5:1。卡片和输入框用半透明磨砂，不整片盖住背景。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("动效")}</div>
        <div className="ctl">
          <span style={{ fontSize: 14 }}>{t("背景缓慢移动")}</span>
          <span className="sp" />
          <button
            type="button"
            className={`tog${appearance.motion ? "" : " off"}`}
            aria-label={t("背景缓慢移动")}
            aria-pressed={appearance.motion}
            disabled={current.kind === "none" || current.kind === "solid"}
            onClick={() => setAppearance({ motion: !appearance.motion })}
          />
        </div>
        <div className="note">{t("默认关闭，只做低成本方案：整层背景很慢地缩放和移动。系统开了「减少动态效果」时不动，切到后台也会停。手机上默认不开。")}</div>
      </Group>
    </>
  );
}
