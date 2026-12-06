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
  type CommunityKind,
  type CommunityListQuery,
  type CommunityPublishMetadata,
  type CommunitySettingsPatch,
  type CommunitySettingsView,
  type CommunitySort,
} from "../../shared/community.ts";
import { t } from "../../shared/i18n.ts";
import { CommunityError } from "./community-errors.ts";
import { communityToken } from "./community-index.ts";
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
  if (error instanceof CommunityError) return fail(c, error.status, error.code, error.message);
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

function publishBody(value: unknown): { exportId?: string; packageBase64?: string; metadata: CommunityPublishMetadata } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
  const raw = value as Record<string, unknown>;
  const metadata = raw.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("缺少 metadata。"));
  const meta = metadata as Record<string, unknown>;
  const out: CommunityPublishMetadata = {};
  for (const key of ["id", "name", "summary", "category", "license", "author", "version", "sourceUrl", "releaseNotes"] as const) {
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

  // 投稿：本地导出的包 → GitHub Release 附件 + 更新 index.json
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
