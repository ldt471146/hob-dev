// 市场 P0 验收修复的回归测试：CSS 类冲突、发新版本预填 id/版本对齐、错误动作、左栏切页。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { communityIdFromName } from "../../shared/community.ts";
import { communityNewVersionTarget, communityShareNeedsReexport, communitySharePrefill } from "../src/components/community-meta.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("市场 P0 验收修复", () => {
  it("P0-1：隐藏文件 input 用独立类名，.hobpack-file 不再被 display:none 隐藏", () => {
    const css = read("../src/components/hobpack.css");
    const rules = css.match(/[^{}]+\{[^{}]*\}/g) ?? [];
    const hiddenFileRow = rules.filter((rule) => {
      const selector = rule.slice(0, rule.indexOf("{"));
      return /(^|[^\w-])\.hobpack-file(?![\w-])/.test(selector) && /display\s*:\s*none/.test(rule);
    });
    expect(hiddenFileRow).toEqual([]);
    expect(css).toMatch(/\.hobpack-file-input\s*\{[^}]*display\s*:\s*none/);
    const importSource = read("../src/components/HobpackImport.tsx");
    expect(importSource).toContain('className="hobpack-file-input"');
    expect(importSource).not.toContain('className="hobpack-file"');
    expect(read("../src/components/HobpackReview.tsx")).toContain('className="hobpack-file"');
  });

  it("P1-2：发新版本预填原包 id，而不是按名字生成新 id", () => {
    expect(communitySharePrefill({ communityId: "ui-secret-pack" }, "密钥演示")).toEqual({ id: "ui-secret-pack", touched: true });
    expect(communitySharePrefill(null, "密钥演示")).toEqual({ id: communityIdFromName("密钥演示"), touched: false });
    expect(communitySharePrefill({ communityId: "bad id!" }, "密钥演示")).toEqual({ id: communityIdFromName("密钥演示"), touched: false });
    expect(communityNewVersionTarget({ id: "ui-secret-pack", source: { kind: "assistant", id: "a1" } })).toEqual({ kind: "assistant", id: "a1", communityId: "ui-secret-pack" });
    expect(communityNewVersionTarget({ id: "ui-secret-pack", source: null })).toBeNull();
    expect(read("../src/components/CommunityAuthor.tsx")).toContain("onShare(communityNewVersionTarget(item))");
    expect(read("../src/components/CommunityShare.tsx")).toContain("communitySharePrefill(chosen, next.summary.name)");
  });

  it("P1-3：表单改了版本号会按新版本号重新打包，包内 manifest.version 和索引一致", () => {
    expect(communityShareNeedsReexport("1.0.1", "1.0.0")).toBe(true);
    expect(communityShareNeedsReexport("1.0.0 ", "1.0.0")).toBe(false);
    const source = read("../src/components/CommunityShare.tsx");
    expect(source).toContain("communityShareNeedsReexport(version, preview.summary.version)");
    expect(source).toContain("metadata: { version: version.trim() }");
  });

  it("P2-3：「去填令牌」先切回表单再聚焦令牌输入框，不是空操作", () => {
    const source = read("../src/components/CommunityShare.tsx");
    const start = source.indexOf('if (kind === "fill-token")');
    expect(start).toBeGreaterThan(0);
    const block = source.slice(start, start + 400);
    expect(block).toContain('setPhase("form")');
    expect(block).toContain("tokenInputRef.current?.focus()");
  });

  it("P2-4：左侧切页（发现 / 我安装的）会关掉详情、投稿、作者管理等子页", () => {
    const source = read("../src/components/Community.tsx");
    const match = /useEffect\(\(\) => \{[\s\S]*?setAuthorOpen\(false\);[\s\S]*?\}, \[page\]\);/.exec(source);
    expect(match, "缺少依赖 [page] 的子页重置 effect").toBeTruthy();
    expect(match![0]).toContain("setDetailId(null)");
    expect(match![0]).toContain("setSharing(false)");
  });
});
