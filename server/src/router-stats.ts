// 使用统计的 HTTP 接口：看知识库 / 技能被用得怎么样，以及清零重新统计。
// 查询只读、要登录（/api/* 统一校验）；重置要自定义请求头 + 同源，和清理、分享包同一套守卫。
import type { Hono } from "hono";
import type { Context } from "hono";
import { t } from "../../shared/i18n.ts";
import { knowledgeStatsView, skillStatsView, STATS_WRITE_HEADER, STATS_WRITE_HEADER_VALUE, type SkillRef } from "../../shared/stats.ts";
import type { VisibleSkill } from "../../shared/skills.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";
import { skillOwner, visibleSkills } from "./skills.ts";

export { STATS_WRITE_HEADER, STATS_WRITE_HEADER_VALUE };

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: STATS_WRITE_HEADER,
    value: STATS_WRITE_HEADER_VALUE,
    code: "STATS_FORBIDDEN",
    missingMessage: t("缺少统计写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

/**
 * 现在所有能用的技能：每个助手看到的那份 + 每个群里的那份，同名只留一份（和提示词里的去重口径一致）。
 * 「技能总数」「从没加载过」按这份算；读不出来就当没有，不让统计接口整个挂掉。
 */
export function skillUniverse(runtime: HobRuntime): SkillRef[] {
  const found = new Map<string, SkillRef>();
  const add = (skills: VisibleSkill[]) => {
    for (const skill of skills) {
      if (found.has(skill.name)) continue;
      found.set(skill.name, { name: skill.name, scope: skill.scope, owner: skillOwner(runtime.home, skill) });
    }
  };
  for (const assistant of runtime.store.assistants()) {
    try { add(visibleSkills(runtime, assistant.id)); }
    catch (error) { console.error("读取技能清单失败：", error); }
  }
  for (const group of runtime.store.groups()) {
    const reader = group.ownerId ?? group.members[0];
    if (!reader) continue;
    try { add(visibleSkills(runtime, reader, group)); }
    catch (error) { console.error("读取技能清单失败：", error); }
  }
  return [...found.values()];
}

export function mountStatsRoutes(app: Hono, runtime: HobRuntime): void {
  // 知识库：条目数、命中 / 读取次数、零命中的条目数，按库和按条目各一份
  app.get("/api/knowledge/stats", (c) => {
    const collections = runtime.knowledge.collectionList().map((item) => ({ id: item.id, name: item.name }));
    return c.json(knowledgeStatsView(runtime.stats.knowledgeStats(), runtime.knowledge.entryIndex(), collections));
  });

  // 技能：加载次数、从没加载过的、谁用过哪些
  app.get("/api/skills/stats", (c) => c.json(skillStatsView(runtime.stats.skillStats(), skillUniverse(runtime))));

  // 清零重新统计：body 要 {confirm:"reset", target:"knowledge"|"skills"|"all"}
  app.post("/api/stats/reset", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => null)) as { confirm?: unknown; target?: unknown } | null;
    if (body?.confirm !== "reset") return c.json({ error: t("重置统计要确认：body 里写 confirm: \"reset\"。"), code: "STATS_CONFIRM_REQUIRED" }, 400);
    const target = body.target;
    if (target !== "knowledge" && target !== "skills" && target !== "all") {
      return c.json({ error: t("target 只能是 knowledge、skills 或 all。"), code: "STATS_BAD_TARGET" }, 400);
    }
    try { runtime.stats.reset(target); }
    catch (error) {
      return c.json({ error: t("统计文件写不进去，没有重置成功：{error}", { error: error instanceof Error ? error.message : String(error) }), code: "STATS_WRITE_FAILED" }, 500);
    }
    return c.json({ ok: true, target });
  });
}
