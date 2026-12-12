// 背景与外观：预设（纯色 / 渐变 / 图片）、自己的图、暗化与模糊强度、动效开关。
// 只存在这台设备的浏览器里（和配色一样，不跟账号同步，也不写服务端设置）。
//
// 可读性靠一层「主题底色 + 不透明度」的纱：纱越浓，背景越淡。纱的颜色就是当前主题的底色，
// 所以无论背景图多亮多暗，正文和输入框的对比度和不铺背景时基本一致。
// 纱的下限按 WCAG AA 反推：深色主题下正文 #ececed 压在纯白图上，纱 ≥ 0.64 时对比度仍 ≥ 4.5:1。
import { t } from "../../shared/i18n.ts";

export type BackgroundChoice =
  | { kind: "none" }
  | { kind: "solid"; preset: string }
  | { kind: "gradient"; preset: string }
  | { kind: "image"; preset: string }
  | { kind: "custom"; dataUrl: string };

export interface AppearanceSettings {
  background: BackgroundChoice;
  /** 暗化强度 0–1：0 最淡（纱 64%），1 最浓（纱 94%） */
  dim: number;
  /** 模糊强度，px */
  blur: number;
  /** 动效：默认关；开了才有缓慢移动 */
  motion: boolean;
}

export interface SolidPreset { id: string; label: () => string; color: string }
export interface GradientPreset { id: string; label: () => string; css: string }
export interface ImagePreset { id: string; label: () => string; url: string }

/** 纯色预设：中等明度，深浅主题下都压得住文字。 */
export const SOLID_PRESETS: SolidPreset[] = [
  { id: "graphite", label: () => t("石墨"), color: "#2a2c31" },
  { id: "slate", label: () => t("雾蓝"), color: "#26333f" },
  { id: "moss", label: () => t("苔绿"), color: "#243029" },
  { id: "clay", label: () => t("陶土"), color: "#332823" },
];

/** 渐变预设：纯 CSS，不用图片，切主题也不会突然变亮变暗。 */
export const GRADIENT_PRESETS: GradientPreset[] = [
  { id: "dawn", label: () => t("晨雾"), css: "linear-gradient(155deg, #2b3a4a 0%, #3a3346 45%, #4a3b33 100%)" },
  { id: "aurora", label: () => t("极光"), css: "radial-gradient(120% 90% at 15% 10%, #1f4a45 0%, transparent 55%), radial-gradient(110% 80% at 85% 20%, #3a2f52 0%, transparent 60%), linear-gradient(180deg, #1e2a33 0%, #23262e 100%)" },
  { id: "ember", label: () => t("余烬"), css: "radial-gradient(100% 80% at 80% 90%, #5a3320 0%, transparent 60%), linear-gradient(160deg, #2a2320 0%, #33241d 100%)" },
  { id: "tide", label: () => t("潮汐"), css: "linear-gradient(135deg, #1f2f3d 0%, #24404a 50%, #1d3330 100%)" },
];

/** 图片预设：public/backgrounds 下的 SVG，低对比、抽象，压暗后不抢文字。 */
export const IMAGE_PRESETS: ImagePreset[] = [
  { id: "dune", label: () => t("沙丘"), url: "/backgrounds/dune.svg" },
  { id: "forest", label: () => t("林间"), url: "/backgrounds/forest.svg" },
  { id: "mesh", label: () => t("网格"), url: "/backgrounds/mesh.svg" },
  { id: "waves", label: () => t("波纹"), url: "/backgrounds/waves.svg" },
];

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  background: { kind: "none" },
  // 默认纱：深色 76%、浅色 64%，背景看得见又不压字；想更明显可以往下调（有下限）
  dim: 0.4,
  blur: 10,
  motion: false,
};

const STORAGE_KEY = "hob.appearance";
/** 纱的下限：深色主题下压住纯白背景图，正文仍有 4.5:1。 */
export const VEIL_MIN = 0.64;
export const VEIL_MAX = 0.94;

/**
 * 暗化强度换算成纱的不透明度。深色主题要压住纯白图（≥64%），浅色主题压住纯黑图就够（≥51%），
 * 所以浅色下背景能透得更明显一点，又都满足正文 4.5:1。
 */
export function veilOf(dim: number, dark = true): number {
  const value = Math.min(1, Math.max(0, Number.isFinite(dim) ? dim : DEFAULT_APPEARANCE.dim));
  // 浅色下限 51%：纯黑图上正文刚好 4.5:1 以上（50% 会因为取整差一点点）
  const [min, max] = dark ? [VEIL_MIN, VEIL_MAX] : [0.51, 0.86];
  return min + (max - min) * value;
}

export function backgroundStyle(choice: BackgroundChoice): string {
  if (choice.kind === "solid") {
    const preset = SOLID_PRESETS.find((item) => item.id === choice.preset);
    return preset?.color ?? "transparent";
  }
  if (choice.kind === "gradient") {
    return GRADIENT_PRESETS.find((item) => item.id === choice.preset)?.css ?? "transparent";
  }
  if (choice.kind === "image") {
    const preset = IMAGE_PRESETS.find((item) => item.id === choice.preset);
    return preset ? `url("${preset.url}")` : "transparent";
  }
  if (choice.kind === "custom") return `url("${choice.dataUrl}")`;
  return "transparent";
}

export function isBackgroundOn(choice: BackgroundChoice): boolean {
  return choice.kind !== "none";
}

/** 解析存下来的设置：坏数据一律回默认，别让一个坏字段把整页背景弄崩。 */
export function parseAppearance(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_APPEARANCE;
  const value = raw as Record<string, unknown>;
  const background = parseBackground(value.background);
  const dim = typeof value.dim === "number" && Number.isFinite(value.dim) ? Math.min(1, Math.max(0, value.dim)) : DEFAULT_APPEARANCE.dim;
  const blur = typeof value.blur === "number" && Number.isFinite(value.blur) ? Math.min(30, Math.max(0, value.blur)) : DEFAULT_APPEARANCE.blur;
  return { background, dim, blur, motion: value.motion === true };
}

function parseBackground(raw: unknown): BackgroundChoice {
  if (!raw || typeof raw !== "object") return { kind: "none" };
  const value = raw as Record<string, unknown>;
  if (value.kind === "solid" && typeof value.preset === "string" && SOLID_PRESETS.some((item) => item.id === value.preset)) return { kind: "solid", preset: value.preset };
  if (value.kind === "gradient" && typeof value.preset === "string" && GRADIENT_PRESETS.some((item) => item.id === value.preset)) return { kind: "gradient", preset: value.preset };
  if (value.kind === "image" && typeof value.preset === "string" && IMAGE_PRESETS.some((item) => item.id === value.preset)) return { kind: "image", preset: value.preset };
  if (value.kind === "custom" && typeof value.dataUrl === "string" && value.dataUrl.startsWith("data:image/")) return { kind: "custom", dataUrl: value.dataUrl };
  return { kind: "none" };
}

export function loadAppearance(): AppearanceSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? parseAppearance(JSON.parse(raw)) : DEFAULT_APPEARANCE;
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

/** 存这台设备；存不下（图太大、配额满）时返回原因，界面照常先用着。 */
export function saveAppearance(settings: AppearanceSettings): string | null {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    return null;
  } catch {
    return t("这张图太大，存不进这台设备。换一张小一点的，或者用预设。");
  }
}

/* ---------------- 对比度自检（WCAG 2.2） ---------------- */

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) return 0;
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const [light, dark] = a >= b ? [a, b] : [b, a];
  return (light + 0.05) / (dark + 0.05);
}

export function parseColor(color: string): [number, number, number] | null {
  const value = color.trim();
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const digits = hex[1]!;
    const full = digits.length === 3 ? digits.split("").map((d) => d + d).join("") : digits;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
  }
  const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

/** 两层颜色按不透明度叠起来（浏览器就是这么合成的）：top 盖在 bottom 上。 */
export function composite(top: string, bottom: string, opacity: number): string {
  const a = parseColor(top);
  const b = parseColor(bottom);
  if (!a || !b) return bottom;
  const mix = (x: number, y: number) => Math.round(x * opacity + y * (1 - opacity));
  return `rgb(${mix(a[0], b[0])}, ${mix(a[1], b[1])}, ${mix(a[2], b[2])})`;
}

/**
 * 最坏情况的正文对比度：背景图取最亮（深色主题）或最暗（浅色主题）的像素，
 * 盖上「主题底色 + 纱」以后，正文色和它的对比度。达标说明任何图都不会糊字。
 */
export function worstCaseContrast(themeBg: string, textColor: string, veil: number): number {
  const dark = relativeLuminance(themeBg) < 0.5;
  const extreme = dark ? "#ffffff" : "#000000";
  return contrastRatio(textColor, composite(themeBg, extreme, veil));
}

/* ---------------- 应用到页面 ---------------- */

let watching = false;

/** 切到后台就停掉背景动效（省电，也不在看不见的地方跑动画）。 */
function watchVisibility() {
  if (watching) return;
  watching = true;
  document.addEventListener("visibilitychange", () => {
    document.documentElement.toggleAttribute("data-hob-bg-paused", document.visibilityState !== "visible");
  });
}

export function applyAppearance(settings: AppearanceSettings, dark = true): void {
  // 单测里 document 常常只是个空壳：没有 documentElement.style 就什么都不做
  const root = typeof document === "undefined" ? undefined : document.documentElement;
  if (!root?.style?.setProperty) return;
  const on = isBackgroundOn(settings.background);
  const attr = (name: string, value: boolean) => {
    if (value) root.setAttribute(name, "");
    else root.removeAttribute(name);
  };
  attr("data-hob-bg", on);
  if (!on) {
    root.style.removeProperty("--hob-bg-image");
    root.style.removeProperty("--hob-bg-fill");
    root.style.removeProperty("--hob-bg-veil");
    root.style.removeProperty("--hob-bg-blur");
    root.removeAttribute("data-hob-motion");
    return;
  }
  const style = backgroundStyle(settings.background);
  // 渐变和图片都走 background-image，纯色走 background-color
  const solid = style.startsWith("#") || style.startsWith("rgb");
  root.style.setProperty("--hob-bg-image", solid ? "none" : style);
  root.style.setProperty("--hob-bg-fill", solid ? style : "transparent");
  root.style.setProperty("--hob-bg-veil", String(veilOf(settings.dim, dark)));
  root.style.setProperty("--hob-bg-blur", `${Math.round(settings.blur)}px`);
  attr("data-hob-motion", settings.motion);
  if (settings.motion) watchVisibility();
}

/* ---------------- 上传自己的图 ---------------- */

/** 上传的图先缩到 1920px 以内、转成 JPEG 再存：localStorage 只有几 MB，原图塞不下。 */
export async function readBackgroundFile(file: File): Promise<{ dataUrl: string } | { error: string }> {
  if (file.type && !file.type.startsWith("image/")) return { error: t("只支持图片文件。") };
  if (file.size > 12 * 1024 * 1024) return { error: t("图片太大了，最多 12 MiB。") };
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no canvas");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return { dataUrl: canvas.toDataURL("image/jpeg", 0.82) };
  } catch {
    // 老浏览器没有 createImageBitmap：退回原图（可能存不下，保存时会提示）
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => (typeof reader.result === "string" ? resolve({ dataUrl: reader.result }) : resolve({ error: t("读不出这张图。") }));
      reader.onerror = () => resolve({ error: t("读不出这张图。") });
      reader.readAsDataURL(file);
    });
  }
}
