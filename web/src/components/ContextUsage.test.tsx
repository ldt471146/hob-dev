import { describe, expect, it } from "vitest";
import { usageLevel } from "../context-text.ts";

describe("上下文用量的档位", () => {
  it("70% 起提醒，85% 起告警，不知道窗口时不提醒", () => {
    expect(usageLevel(null)).toBe("");
    expect(usageLevel(0)).toBe("");
    expect(usageLevel(69.9)).toBe("");
    expect(usageLevel(70)).toBe(" warn");
    expect(usageLevel(84.9)).toBe(" warn");
    expect(usageLevel(85)).toBe(" bad");
    expect(usageLevel(100)).toBe(" bad");
  });
});
