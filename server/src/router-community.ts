// 助手与群社区市场的 HTTP 接口：列表 / 详情 / 安装 / 投稿 / 下架 / 设置。
// 鉴权沿用 /api/* 的 Cookie；写操作再要一个自定义请求头并核对同源（和分享包同一套 guard）。
import type { Context, Hono } from "hono";
import {
  COMMUNITY_CATEGORIES,
  COMMUNITY_ERROR_CODES,
  COMMUNITY_LICENSES,
  COMMUNITY_PACKAGE_MAX_BYTES,
  COMMUNITY_PAGE_SIZE_DEFAULT,
  COMMUNITY_PAGE_SIZE_MAX,
  COMMUNITY_TOKEN_SECRET,
  COMMUNITY_WRITE_HEADER,
  COMMUNITY_WRITE_HEADER_VALUE,
  communityVersionCompatible,
  type CommunityActivateRequest,
  type CommunityKind,
  type CommunityListQuery,
  type CommunityLocalInstallRecordV1,
  type CommunityPublishMetadata,
  type CommunitySettingsPatch,
  type CommunitySettingsView,
  type CommunitySort,
} from "../../shared/community.ts";
import { t } from "../../shared/i18n.ts";
import { CommunityError } from "./community-errors.ts";
import { communityToken } from "./community-index.ts";
import { authorMine } from "./community-author.ts";
import { activateInstallSkill } from "./community-activate.ts";
import { importLocalInstalls, installsView, mergeInstallMemory, removeInstall } from "./community-installs.ts";
import { uninstallInstall } from "./community-uninstall.ts";
import { applyUpgrade, planUpgrade, rollbackInstall } from "./hobpack-upgrade.ts";
import { stageImport } from "./hobpack-import.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";
import { writeSecret } from "./secrets.ts";
import { readCurrentVersion } from "./update-check.ts";

const NO_STORE = { "cache-control": "no-store" };
/** 投稿请求体上限：包本体 10 MiB，base64 之后约 13.4 MiB，留点余量。 */
const PUBLISH_BODY_LIMIT = 16 * 1024 * 1024;
const SORTS: CommunitySort[] = ["updated", "published", "popular", "relevance"];

function fail(c: Context, status: number, code: string, error: string) {
  return c.json({ error, code }, status as 400, NO_STORE);
}

function mapError(c: Context, error: unknown) {
  if (error instanceof CommunityError) {
    // 附加数据（脚本清单、冲突建议名、预检缺了什么）原样给前端，不塞进文案
    return c.json({ error: error.message, code: error.code, ...(error.extra ?? {}) }, error.status as 400, NO_STORE);
  }
  const message = error instanceof Error ? error.message : String(error);
  return fail(c, 500, COMMUNITY_ERROR_CODES.failed, message);
}

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: COMMUNITY_WRITE_HEADER,
    value: COMMUNITY_WRITE_HEADER_VALUE,
    code: COMMUNITY_ERROR_CODES.forbidden,
    missingMessage: t("缺少社区写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function settingsView(runtime: HobRuntime): CommunitySettingsView {
  const settings = runtime.community.settings();
  return {
    ...settings,
    tokenConfigured: Boolean(communityToken(runtime.home)),
    categories: COMMUNITY_CATEGORIES,
    licenses: COMMUNITY_LICENSES,
    pageSizeDefault: COMMUNITY_PAGE_SIZE_DEFAULT,
    pageSizeMax: COMMUNITY_PAGE_SIZE_MAX,
    maxPackageBytes: COMMUNITY_PACKAGE_MAX_BYTES,
    snapshot: runtime.community.currentSnapshot(),
  };
}

function intParam(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value?.trim() || "");
  if (!value?.trim() || !Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function listQuery(c: Context): CommunityListQuery {
  const kind = c.req.query("kind");
  if (kind && kind !== "assistant" && kind !== "group") throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("kind 只能是 assistant 或 group。"));
  const sort = c.req.query("sort");
  if (sort && !SORTS.includes(sort as CommunitySort)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("sort 只能是 updated / published / popular / relevance。"));
  const includeWithdrawn = ["1", "true", "yes"].includes((c.req.query("includeWithdrawn") ?? "").toLowerCase());
  return {
    ...(kind ? { kind: kind as CommunityKind } : {}),
    ...(c.req.query("category")?.trim() ? { category: c.req.query("category")!.trim().slice(0, 24) } : {}),
    ...(c.req.query("q")?.trim() ? { q: c.req.query("q")!.trim() } : {}),
    ...(sort ? { sort: sort as CommunitySort } : {}),
    page: intParam(c.req.query("page"), 1, 1, 10_000),
    pageSize: intParam(c.req.query("pageSize"), COMMUNITY_PAGE_SIZE_DEFAULT, 1, COMMUNITY_PAGE_SIZE_MAX),
    includeWithdrawn,
  };
}

function publishBody(value: unknown, requireMetadata = true): { exportId?: string; packageBase64?: string; metadata: CommunityPublishMetadata } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
  const raw = value as Record<string, unknown>;
  const metadata = raw.metadata;
  if (requireMetadata && (!metadata || typeof metadata !== "object" || Array.isArray(metadata))) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("缺少 metadata。"));
  const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
  const out: CommunityPublishMetadata = {};
  for (const key of ["id", "name", "summary", "category", "license", "author", "version", "sourceUrl", "releaseNotes", "scanAck"] as const) {
    if (typeof meta[key] === "string") out[key] = meta[key] as string;
  }
  if (Array.isArray(meta.tags)) out.tags = meta.tags.filter((item): item is string => typeof item === "string");
  return {
    ...(typeof raw.exportId === "string" && raw.exportId ? { exportId: raw.exportId } : {}),
    ...(typeof raw.packageBase64 === "string" && raw.packageBase64 ? { packageBase64: raw.packageBase64 } : {}),
    metadata: out,
  };
}

export function mountCommunityRoutes(app: Hono, runtime: HobRuntime): void {
  // 列表：筛选 / 搜索 / 排序 / 分页都在服务端对快照做
  app.get("/api/community/packages", async (c) => {
    try {
      return c.json(await runtime.community.list(listQuery(c)), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 详情：索引元数据 + 版本历史 + 从包里读出来的技能清单
  app.get("/api/community/packages/:id", async (c) => {
    try {
      return c.json(await runtime.community.detail(c.req.param("id")), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 按需读包内文本（设计 §3.4）：只给清单里点开的某一项读正文，单次 ≤ 32 KiB
  app.get("/api/community/packages/:id/content", async (c) => {
    try {
      const path = c.req.query("path") ?? "";
      const version = c.req.query("version")?.trim() || undefined;
      const { entry } = await runtime.community.resolve(c.req.param("id"), version);
      return c.json(await runtime.community.content(entry, path), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 安装：下载 → 校验 sha256 → 交给分享包导入流程（返回 importId，前端继续确认）
  app.post("/api/community/install/:id", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown } | null;
    const version = body && typeof body.version === "string" && body.version ? body.version : undefined;
    try {
      const { entry } = await runtime.community.resolve(c.req.param("id"), version);
      const currentVersion = readCurrentVersion();
      if (!communityVersionCompatible(entry.minHobVersion, currentVersion)) {
        throw new CommunityError(422, COMMUNITY_ERROR_CODES.minVersion, t("这个包要求 Hob {min} 或更高版本（当前 {current}）。", { min: entry.minHobVersion, current: currentVersion }));
      }
      const bytes = await runtime.community.download(entry);
      const inspected = stageImport(runtime, bytes);
      // 索引字段和包清单对不上不拦安装（以校验过的字节为准），但把差异告诉前端
      const warnings: string[] = [];
      if (inspected.preview.kind !== entry.kind) warnings.push(t("索引写的类型和包清单不一致。"));
      if (inspected.preview.version !== entry.version) warnings.push(t("索引写的版本号和包清单不一致。"));
      return c.json({
        ...inspected,
        community: {
          id: entry.id,
          version: entry.version,
          sha256: entry.sha256,
          license: entry.license,
          category: entry.category,
          ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
        },
        ...(warnings.length ? { warnings } : {}),
      }, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 发布前预览：对将要发布的同一份字节跑摘要 + 扫描，返回「别人会看到什么」和 ackToken（不碰 GitHub）
  app.post("/api/community/publish/preview", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const declared = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(declared) && declared > PUBLISH_BODY_LIMIT) return fail(c, 413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
    const body = await c.req.json().catch(() => null);
    try {
      const request = publishBody(body, false);
      return c.json(await runtime.communityPublisher.preview(request), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 投稿：本地导出的包 → 扫描闸门 → GitHub Release 附件 + 更新 index.json
  app.post("/api/community/publish", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const declared = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(declared) && declared > PUBLISH_BODY_LIMIT) return fail(c, 413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
    const body = await c.req.json().catch(() => null);
    try {
      const request = publishBody(body);
      const result = await runtime.communityPublisher.publish(request);
      return c.json(result, result.alreadyPublished ? 200 : 201, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 下架：索引里这个 id 的所有版本改成 withdrawn
  app.post("/api/community/withdraw/:id", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      return c.json(await runtime.communityPublisher.withdraw(c.req.param("id")), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // ---------- 作者管理（设计 §3.6） ----------

  // 我发布的：本地发布账本 ∩ 索引（索引拿不到时用账本兜底并标 stale）
  app.get("/api/community/mine", async (c) => {
    try {
      return c.json(await authorMine(runtime), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 改元数据：只改所有版本共有的字段（简介 / 标签 / 分类 / 来源链接 / 名称 / 许可证 / 作者）
  app.patch("/api/community/mine/:id", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(await runtime.communityPublisher.editMetadata(c.req.param("id"), body), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 单版本下架：只撤指定版本，不是整个 id
  app.post("/api/community/mine/:id/versions/:version/withdraw", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      return c.json(await runtime.communityPublisher.withdrawVersion(c.req.param("id"), c.req.param("version")), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 强制刷新索引（前端刷新按钮）
  app.post("/api/community/refresh", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      const state = await runtime.community.snapshot({ force: true });
      return c.json({ snapshot: {
        indexUrl: state.record.indexUrl,
        name: state.record.name,
        updatedAt: state.record.updatedAt,
        fetchedAt: state.record.fetchedAt,
        stale: state.stale,
        ...(state.error ? { error: state.error } : {}),
        count: state.record.packages.length,
      } }, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // ---------- 安装账本（设计 §3.1） ----------

  // 我安装的：服务端账本，目标状态按本地实际查（ok / renamed / archived / missing）
  app.get("/api/community/installs", (c) => {
    try {
      return c.json({ installs: installsView(runtime) }, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 老版本存在 localStorage 的记录一次性迁移：只写目标 id 和版本，baseline 标 unknown
  app.post("/api/community/installs/import-local", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as { records?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.records)) {
      return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("请求体要有 records 数组。"));
    }
    const records: CommunityLocalInstallRecordV1[] = body.records.flatMap((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== "string" || !item.id.trim()) return [];
      const assistants = Array.isArray(item.assistants)
        ? item.assistants.flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const value = entry as Record<string, unknown>;
            if (typeof value.id !== "string" || !value.id) return [];
            return [{ ...(typeof value.ref === "string" ? { ref: value.ref } : {}), id: value.id, name: typeof value.name === "string" ? value.name : value.id }];
          })
        : [];
      const groupRaw = item.group && typeof item.group === "object" && !Array.isArray(item.group) ? (item.group as Record<string, unknown>) : undefined;
      const group = groupRaw && typeof groupRaw.id === "string" && groupRaw.id ? { id: groupRaw.id, name: typeof groupRaw.name === "string" ? groupRaw.name : groupRaw.id } : undefined;
      const skills = Array.isArray(item.skills)
        ? item.skills.flatMap((entry) => {
            if (!entry || typeof entry !== "object") return [];
            const value = entry as Record<string, unknown>;
            return typeof value.owner === "string" && typeof value.name === "string" ? [{ owner: value.owner, name: value.name }] : [];
          })
        : [];
      return [{
        id: item.id.trim(),
        version: typeof item.version === "string" ? item.version : "",
        name: typeof item.name === "string" ? item.name : item.id.trim(),
        kind: item.kind === "group" ? "group" : "assistant",
        importedAt: typeof item.importedAt === "string" ? item.importedAt : new Date().toISOString(),
        ...(typeof item.sourceName === "string" && item.sourceName ? { sourceName: item.sourceName } : {}),
        assistants,
        ...(group ? { group } : {}),
        skills,
      }];
    });
    try {
      return c.json(importLocalInstalls(runtime.home, records), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 启用技能（§4.3）：校验哈希 → 同名冲突 409 给建议名 → 复制 → 写 skills.json → 脚本逐条确认 → 账本 active
  app.post("/api/community/installs/:id/activate", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as CommunityActivateRequest | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
    try {
      return c.json(await activateInstallSkill(runtime, c.req.param("id"), body), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 把一条导入记忆并进全局记忆（§3.1）：用户逐条选，不自动并
  app.post("/api/community/installs/:id/memory/:entryId/merge", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      return c.json(mergeInstallMemory(runtime, c.req.param("id"), c.req.param("entryId")), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 卸载（R9）：先校验 → 再归档 → 最后删；失败就停，返回已经做完的步骤
  app.post("/api/community/installs/:id/uninstall", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => ({}))) as { deleteSkills?: unknown } | null;
    try {
      const result = await uninstallInstall(runtime, c.req.param("id"), { deleteSkills: body?.deleteSkills === true });
      return c.json(result, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 原地升级（§3.2）：计划 → 执行；回滚（§3.3）
  app.post("/api/community/installs/:id/upgrade/plan", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => ({}))) as { version?: unknown } | null;
    const version = body && typeof body.version === "string" && body.version ? body.version : undefined;
    try {
      return c.json(await planUpgrade(runtime, c.req.param("id"), { ...(version ? { version } : {}) }), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  app.post("/api/community/installs/:id/upgrade", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(await applyUpgrade(runtime, c.req.param("id"), body), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  app.post("/api/community/installs/:id/rollback", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(await rollbackInstall(runtime, c.req.param("id"), body), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 只删账本记录，不动本地对象（设计 §3.1 DELETE）
  app.delete("/api/community/installs/:id", (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      removeInstall(runtime.home, c.req.param("id"));
      return c.json({ ok: true }, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 设置：索引地址、投稿仓库、分支；令牌只写不读回
  app.get("/api/community/settings", (c) => c.json(settingsView(runtime), 200, NO_STORE));

  app.put("/api/community/settings", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
    const patch: CommunitySettingsPatch = {};
    for (const key of ["indexUrl", "repo", "branch"] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== "string") return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("{key} 要是字符串。", { key }));
        patch[key] = body[key] as string;
      }
    }
    // http 索引要显式打开：默认 false，打开后明文索引可被链路上的人篡改
    if (body.allowInsecureIndex !== undefined) {
      if (typeof body.allowInsecureIndex !== "boolean") return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("allowInsecureIndex 要是布尔值。"));
      patch.allowInsecureIndex = body.allowInsecureIndex;
    }
    try {
      runtime.community.saveSettings(patch);
      if (body.clearToken === true) writeSecret(runtime.home, COMMUNITY_TOKEN_SECRET, "");
      else if (typeof body.token === "string" && body.token.trim()) {
        const token = body.token.trim();
        if (/[\s\x00-\x1f]/.test(token) || token.length > 512) return fail(c, 400, COMMUNITY_ERROR_CODES.badRequest, t("GitHub 令牌格式不对。"));
        writeSecret(runtime.home, COMMUNITY_TOKEN_SECRET, token);
      }
      return c.json(settingsView(runtime), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });
}
