import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_APPEARANCE, GRADIENT_PRESETS, IMAGE_PRESETS, SOLID_PRESETS, backgroundStyle, composite, contrastRatio,
  isBackgroundOn, loadAppearance, parseAppearance, relativeLuminance, saveAppearance, veilOf, worstCaseContrast,
} from "../src/appearance.ts";

const DARK_BG = "#151516";
const DARK_TEXT = "#ececed";
const LIGHT_BG = "#ffffff";
const LIGHT_TEXT = "#18181a";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("背景与外观的设置", () => {
  it("暗化强度换算成纱：深色 64%–94%，浅色 51%–86%，越界和坏值都夹住", () => {
    expect(veilOf(0, true)).toBeCloseTo(0.64, 5);
    expect(veilOf(1, true)).toBeCloseTo(0.94, 5);
    expect(veilOf(0.5, true)).toBeCloseTo(0.79, 5);
    expect(veilOf(0, false)).toBeCloseTo(0.51, 5);
    expect(veilOf(1, false)).toBeCloseTo(0.86, 5);
    expect(veilOf(-3, true)).toBeCloseTo(0.64, 5);
    expect(veilOf(9, true)).toBeCloseTo(0.94, 5);
    expect(veilOf(Number.NaN, true)).toBeCloseTo(veilOf(DEFAULT_APPEARANCE.dim, true), 5);
  });

  it("任何暗化档位下，最坏情况的正文对比度都不低于 AA（4.5:1）", () => {
    for (const dark of [true, false]) {
      const bg = dark ? DARK_BG : LIGHT_BG;
      const text = dark ? DARK_TEXT : LIGHT_TEXT;
      for (const dim of [0, 0.1, 0.25, 0.4, 0.5, 0.75, 1]) {
        const ratio = worstCaseContrast(bg, text, veilOf(dim, dark));
        expect(ratio, `dark=${dark} dim=${dim}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("对比度按 WCAG 算：黑白 21:1，同色 1:1，深色主题正文对底色够高", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#ececed", "#ececed")).toBeCloseTo(1, 5);
    expect(relativeLuminance("#ffffff")).toBeCloseTo(1, 5);
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 5);
    expect(contrastRatio(DARK_TEXT, DARK_BG)).toBeGreaterThan(12);
    // 叠色：白底上盖 50% 黑 → 中灰
    expect(composite("#000000", "#ffffff", 0.5)).toBe("rgb(128, 128, 128)");
  });

  it("读存：坏数据回默认，合法设置原样读回；存不下时返回原因", () => {
    expect(parseAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(parseAppearance({ background: { kind: "solid", preset: "不存在" }, dim: 9, blur: -2, motion: "yes" })).toEqual({
      background: { kind: "none" }, dim: 1, blur: 0, motion: false,
    });
    const saved = { background: { kind: "gradient", preset: "aurora" } as const, dim: 0.7, blur: 18, motion: true };
    expect(parseAppearance(JSON.parse(JSON.stringify(saved)))).toEqual(saved);

    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    });
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);
    expect(saveAppearance(saved)).toBeNull();
    expect(loadAppearance()).toEqual(saved);
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("quota"); } });
    expect(saveAppearance(saved)).toContain("存不进");
  });

  it("预设：纯色给颜色、渐变给渐变、图片给 url、自己的图给 data URL", () => {
    expect(backgroundStyle({ kind: "none" })).toBe("transparent");
    expect(backgroundStyle({ kind: "solid", preset: "graphite" })).toBe(SOLID_PRESETS[0]!.color);
    expect(backgroundStyle({ kind: "gradient", preset: "dawn" })).toBe(GRADIENT_PRESETS[0]!.css);
    expect(backgroundStyle({ kind: "image", preset: "dune" })).toBe(`url("${IMAGE_PRESETS[0]!.url}")`);
    expect(backgroundStyle({ kind: "custom", dataUrl: "data:image/jpeg;base64,xx" })).toContain("data:image/jpeg");
    expect(isBackgroundOn({ kind: "none" })).toBe(false);
    expect(isBackgroundOn({ kind: "solid", preset: "moss" })).toBe(true);
    // 预设名字是懒翻的：切语言后跟着变
    expect(SOLID_PRESETS.every((preset) => typeof preset.label() === "string")).toBe(true);
  });
});
