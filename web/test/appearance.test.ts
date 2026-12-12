import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_APPEARANCE, GRADIENT_PRESETS, IMAGE_PRESETS, SOLID_PRESETS, backgroundStyle, composite, contrastRatio,
  isBackgroundOn, loadAppearance, parseAppearance, relativeLuminance, saveAppearance, veilFloor, veilOf, worstCaseContrast,
  worstPixel, type BackgroundChoice,
} from "../src/appearance.ts";

const DARK_BG = "#151516";
const DARK_TEXT = "#ececed";
const LIGHT_BG = "#ffffff";
const LIGHT_TEXT = "#18181a";

const image = (preset: string): BackgroundChoice => ({ kind: "image", preset });
const custom: BackgroundChoice = { kind: "custom", dataUrl: "data:image/jpeg;base64,xx" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("背景与外观的设置", () => {
  it("背景浓度换算成纱：0 最淡、1 最明显，内置预设的下限比自己的图低", () => {
    // 内置预设：深色 94% → 45%，浅色 86% → 52%
    expect(veilOf(0, true, image("dune"))).toBeCloseTo(0.94, 5);
    expect(veilOf(1, true, image("dune"))).toBeCloseTo(0.45, 5);
    expect(veilOf(0.5, true, image("dune"))).toBeCloseTo(0.695, 5);
    expect(veilOf(0, false, image("dune"))).toBeCloseTo(0.86, 5);
    expect(veilOf(1, false, image("dune"))).toBeCloseTo(0.52, 5);
    // 自己的图：深色保守到 64%，浅色同样是 52%
    expect(veilOf(1, true, custom)).toBeCloseTo(0.64, 5);
    expect(veilOf(0, true, custom)).toBeCloseTo(0.94, 5);
    expect(veilOf(1, false, custom)).toBeCloseTo(0.52, 5);
    // 越界和坏值都夹住；坏值回默认 65%
    expect(veilOf(-3, true, image("dune"))).toBeCloseTo(0.94, 5);
    expect(veilOf(9, true, image("dune"))).toBeCloseTo(0.45, 5);
    expect(veilOf(Number.NaN, true, image("dune"))).toBeCloseTo(veilOf(DEFAULT_APPEARANCE.strength, true, image("dune")), 5);
    expect(veilFloor(true, image("dune"))).toBe(0.45);
    expect(veilFloor(true, custom)).toBe(0.64);
    expect(veilFloor(false, custom)).toBe(0.52);
  });

  it("任何背景、任何浓度下，最坏情况的正文对比度都不低于 AA（4.5:1）", () => {
    const choices: BackgroundChoice[] = [
      ...SOLID_PRESETS.map((preset): BackgroundChoice => ({ kind: "solid", preset: preset.id })),
      ...GRADIENT_PRESETS.map((preset): BackgroundChoice => ({ kind: "gradient", preset: preset.id })),
      ...IMAGE_PRESETS.map((preset): BackgroundChoice => ({ kind: "image", preset: preset.id })),
      custom,
    ];
    for (const dark of [true, false]) {
      const bg = dark ? DARK_BG : LIGHT_BG;
      const text = dark ? DARK_TEXT : LIGHT_TEXT;
      for (const choice of choices) {
        for (const strength of [0, 0.1, 0.25, 0.4, 0.5, 0.65, 0.75, 1]) {
          const ratio = worstCaseContrast(bg, text, veilOf(strength, dark, choice), worstPixel(choice, dark));
          expect(ratio, `dark=${dark} ${choice.kind} strength=${strength}`).toBeGreaterThanOrEqual(4.5);
        }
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

  it("读存：坏数据回默认，旧版的「暗化强度」翻成背景浓度，存不下时返回原因", () => {
    expect(parseAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(parseAppearance({ background: { kind: "solid", preset: "不存在" }, blur: -2, motion: "yes" })).toEqual({
      background: { kind: "none" }, strength: DEFAULT_APPEARANCE.strength, blur: 0, motion: false,
    });
    // 旧版 dim 越大越淡：0.4 的暗化 = 60% 的背景浓度
    expect(parseAppearance({ background: { kind: "image", preset: "dune" }, dim: 0.4 }).strength).toBeCloseTo(0.6, 5);
    expect(parseAppearance({ background: { kind: "image", preset: "dune" }, dim: 9 }).strength).toBeCloseTo(0, 5);
    const saved = { background: { kind: "gradient", preset: "aurora" } as const, strength: 0.7, blur: 18, motion: true };
    expect(parseAppearance(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    // strength 优先于旧字段
    expect(parseAppearance({ strength: 0.2, dim: 0.9 }).strength).toBeCloseTo(0.2, 5);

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

  it("预设：纯色给颜色、渐变给渐变、图片给 url、自己的图给 data URL；最坏像素按类型取", () => {
    expect(backgroundStyle({ kind: "none" })).toBe("transparent");
    expect(backgroundStyle({ kind: "solid", preset: "graphite" })).toBe(SOLID_PRESETS[0]!.color);
    expect(backgroundStyle({ kind: "gradient", preset: "dawn" })).toBe(GRADIENT_PRESETS[0]!.css);
    expect(backgroundStyle({ kind: "image", preset: "dune" })).toBe(`url("${IMAGE_PRESETS[0]!.url}")`);
    expect(backgroundStyle({ kind: "custom", dataUrl: "data:image/jpeg;base64,xx" })).toContain("data:image/jpeg");
    expect(isBackgroundOn({ kind: "none" })).toBe(false);
    expect(isBackgroundOn({ kind: "solid", preset: "moss" })).toBe(true);
    // 预设名字是懒翻的：切语言后跟着变
    expect(SOLID_PRESETS.every((preset) => typeof preset.label() === "string")).toBe(true);

    // 自己的图：不知道像素，深色按纯白、浅色按纯黑
    expect(worstPixel(custom, true)).toBe("#ffffff");
    expect(worstPixel(custom, false)).toBe("#000000");
    // 图片预设用实测的峰值 / 谷值
    expect(worstPixel(image("dune"), true)).toBe("#b09a7c");
    expect(worstPixel(image("dune"), false)).toBe("#201c19");
    // 纯色就是它自己
    expect(worstPixel({ kind: "solid", preset: "graphite" }, true)).toBe(SOLID_PRESETS[0]!.color);
    // 渐变从色标里挑最亮 / 最暗的（transparent 不算）
    expect(worstPixel({ kind: "gradient", preset: "aurora" }, true)).toBe("#1f4a45");
    expect(worstPixel({ kind: "gradient", preset: "aurora" }, false)).toBe("#23262e");
    // 四张图片预设都声明了合法的峰值 / 谷值
    for (const preset of IMAGE_PRESETS) {
      expect(preset.peak).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.trough).toMatch(/^#[0-9a-f]{6}$/i);
      expect(relativeLuminance(preset.peak)).toBeGreaterThan(relativeLuminance(preset.trough));
    }
  });
});
