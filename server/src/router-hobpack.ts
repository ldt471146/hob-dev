// 分享包的 HTTP 接口：导出预览 / 下载、导入检查 / 改计划 / 读文件 / 提交。
// 鉴权沿用 /api/* 的 Cookie；写操作再要一个自定义请求头并核对同源，挡掉跨站表单。
// 路由前缀按用户要求用 /api/packs/*（设计文档里的 /api/hobpack/* 是同一组接口的旧命名）。
import type { Context, Hono } from "hono";
import { t } from "../../shared/i18n.ts";
import {
  HOBPACK_ERROR_CODES,
  HOBPACK_MAX_BYTES,
  HOBPACK_WRITE_HEADER,
  HOBPACK_WRITE_HEADER_VALUE,
  type HobpackChoices,
  type HobpackImportRequest,
  type HobpackKind,
} from "../../shared/hobpack.ts";
import { previewExport, takeExport, type ExportRequest, type ExportSelection } from "./hobpack-export.ts";
import { writeGuard } from "./router-write-guard.ts";
import { commitImport, planImport, readStagedText, stageImport } from "./hobpack-import.ts";
import { HobpackError } from "./hobpack-schema.ts";
import { ZIP_ERROR_STATUS, ZipError } from "./hobpack-zip.ts";
import type { HobRuntime } from "./runtime.ts";

const NO_STORE = { "cache-control": "no-store" };

function fail(c: Context, status: number, code: string, error: string, issues?: unknown) {
  return c.json({ error, code, ...(issues ? { issues } : {}) }, status as 400, NO_STORE);
}

/** 写操作准入：Cookie 之外再要自定义请求头，有 Origin 就比对完整同源（实现在 router-write-guard.ts）。 */
function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: HOBPACK_WRITE_HEADER,
    value: HOBPACK_WRITE_HEADER_VALUE,
    code: "HOBPACK_FORBIDDEN",
    missingMessage: t("缺少分享包写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

/** 按实际读入的字节限量读请求体（ZIP 本体上限 10 MiB）。 */
async function readLimitedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw new HobpackError(413, HOBPACK_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HobpackError(413, HOBPACK_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function mapError(c: Context, error: unknown) {
  if (error instanceof HobpackError) return fail(c, error.status, error.code, error.message, error.issues.length ? error.issues : undefined);
  // ZIP 层的状态码按语义分档（415 不是 ZIP / 不支持的 ZIP，422 内容不合法，413 超限），见 ZIP_ERROR_STATUS
  if (error instanceof ZipError) return fail(c, ZIP_ERROR_STATUS[error.code], error.code, error.message);
  const message = error instanceof Error ? error.message : String(error);
  return fail(c, 500, HOBPACK_ERROR_CODES.writeFailed, message);
}

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function selectionFrom(value: unknown): ExportSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: ExportSelection = {};
  if (typeof raw.includeAvatar === "boolean") out.includeAvatar = raw.includeAvatar;
  if (typeof raw.includeMemory === "boolean") out.includeMemory = raw.includeMemory;
  if (typeof raw.includeKnowledge === "boolean") out.includeKnowledge = raw.includeKnowledge;
  if (Array.isArray(raw.assistantRules)) out.assistantRules = raw.assistantRules.filter((item): item is string => typeof item === "string");
  if (Array.isArray(raw.groupRules)) out.groupRules = raw.groupRules.filter((item): item is string => typeof item === "string");
  if (Array.isArray(raw.topics)) out.topics = raw.topics.filter((item): item is string => typeof item === "string");
  if (Array.isArray(raw.skills)) {
    out.skills = raw.skills.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const entry = item as { ownerId?: unknown; name?: unknown };
      return typeof entry.ownerId === "string" && typeof entry.name === "string" ? [{ ownerId: entry.ownerId, name: entry.name }] : [];
    });
  }
  return out;
}

function metadataFrom(value: unknown): ExportRequest["metadata"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: NonNullable<ExportRequest["metadata"]> = {};
  for (const key of ["description", "author", "version", "sourceUrl"] as const) {
    if (typeof raw[key] === "string") out[key] = raw[key] as string;
  }
  return out;
}

/** 解析请求里的 choices；没传（或不是对象）返回 undefined，好让 commit 沿用 plan 存下的选择。 */
function choicesFrom(value: unknown): HobpackChoices | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: HobpackChoices = {};
  if (Array.isArray(raw.members)) {
    out.members = raw.members.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Record<string, unknown>;
      if (typeof entry.ref !== "string") return [];
      const mode = entry.mode;
      if (mode !== "create" && mode !== "copy" && mode !== "reuse" && mode !== "skip") return [];
      return [{
        ref: entry.ref,
        mode,
        ...(typeof entry.name === "string" ? { name: entry.name } : {}),
        ...(typeof entry.existingAssistantId === "string" ? { existingAssistantId: entry.existingAssistantId } : {}),
      }];
    });
  }
  if (typeof raw.groupName === "string") out.groupName = raw.groupName;
  if (raw.modelMappings && typeof raw.modelMappings === "object" && !Array.isArray(raw.modelMappings)) {
    const mappings: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(raw.modelMappings as Record<string, unknown>)) {
      if (value === null) mappings[key] = null;
      else if (typeof value === "string") mappings[key] = value;
    }
    out.modelMappings = mappings;
  }
  if (Array.isArray(raw.skillChoices)) {
    out.skillChoices = raw.skillChoices.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const entry = item as Record<string, unknown>;
      return typeof entry.owner === "string" && typeof entry.name === "string" && typeof entry.include === "boolean"
        ? [{ owner: entry.owner, name: entry.name, include: entry.include }]
        : [];
    });
  }
  if (Array.isArray(raw.topicRefs)) out.topicRefs = raw.topicRefs.filter((item): item is string => typeof item === "string");
  if (raw.memory && typeof raw.memory === "object" && !Array.isArray(raw.memory)) {
    out.memory = Object.fromEntries(Object.entries(raw.memory as Record<string, unknown>).flatMap(([key, value]) => typeof value === "boolean" ? [[key, value]] : []));
  }
  return out;
}

export function mountHobpackRoutes(app: Hono, runtime: HobRuntime): void {
  // 导出预览：先看清单、大小和脱敏检查结果，再决定下载
  app.post("/api/packs/export/preview", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as { kind?: unknown; id?: unknown; metadata?: unknown; selection?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
    const kind = body.kind;
    if (kind !== "assistant" && kind !== "group") return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("kind 只能是 assistant 或 group。"));
    if (typeof body.id !== "string" || !body.id) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("缺少要导出的 id。"));
    try {
      const preview = await previewExport(runtime, { kind: kind as HobpackKind, id: body.id, metadata: metadataFrom(body.metadata), selection: selectionFrom(body.selection) });
      return c.json(preview, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 下载预览时算过哈希的同一份字节
  app.get("/api/packs/exports/:exportId/download", (c) => {
    const snapshot = takeExport(c.req.param("exportId"));
    if (!snapshot) return fail(c, 410, HOBPACK_ERROR_CODES.expired, t("导出已过期，请重新预览。"));
    return c.body(new Uint8Array(snapshot.bytes), 200, {
      "content-type": "application/zip",
      "content-disposition": contentDisposition(snapshot.filename),
      "cache-control": "no-store",
      "x-hobpack-sha256": snapshot.packageSha256,
      "x-content-type-options": "nosniff",
    });
  });

  // 上传包做检查：解析 + dry-run 预览 + 脚本清单 + 敏感项
  app.post("/api/packs/inspect", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    try {
      const bytes = await readLimitedBody(c.req.raw, HOBPACK_MAX_BYTES);
      if (!bytes.byteLength) return fail(c, 400, HOBPACK_ERROR_CODES.notZip, t("没有收到文件。"));
      const result = stageImport(runtime, bytes);
      return c.json(result, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 改选择：重算预览，计划版本加一
  app.post("/api/packs/plan", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as { importId?: unknown; expectedRevision?: unknown; choices?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
    if (typeof body.importId !== "string" || !body.importId) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("缺少 importId。"));
    if (!Number.isInteger(body.expectedRevision)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("expectedRevision 要是整数。"));
    try {
      const result = planImport(runtime, body.importId, body.expectedRevision as number, choicesFrom(body.choices) ?? {});
      return c.json(result, 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 读暂存包里的一个文本文件（前端逐页展示脚本原文）
  app.get("/api/packs/imports/:importId/files", (c) => {
    const importId = c.req.param("importId");
    const path = c.req.query("path") ?? "";
    if (!path) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("缺少 path。"));
    try {
      return c.json(readStagedText(importId, path), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 提交：按逐项确认的结果建实体
  app.post("/api/packs/import", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const body = (await c.req.json().catch(() => null)) as Partial<HobpackImportRequest> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
    if (typeof body.importId !== "string" || !body.importId) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("缺少 importId。"));
    if (!Number.isInteger(body.expectedRevision)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("expectedRevision 要是整数。"));
    if (typeof body.packageSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.packageSha256)) return fail(c, 400, HOBPACK_ERROR_CODES.badRequest, t("packageSha256 不对。"));
    const scriptDecisions = Array.isArray(body.scriptDecisions)
      ? body.scriptDecisions.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const entry = item as unknown as Record<string, unknown>;
          if (typeof entry.path !== "string" || typeof entry.sha256 !== "string") return [];
          if (entry.decision !== "retainDisabled" && entry.decision !== "skip") return [];
          return [{ path: entry.path, sha256: entry.sha256, decision: entry.decision as "retainDisabled" | "skip" }];
        })
      : [];
    const parsedChoices = choicesFrom(body.choices);
    // 市场安装来源（可选）：原样交给 commitImport，在同一个事务里写安装账本
    const originRaw = body.origin && typeof body.origin === "object" && !Array.isArray(body.origin) ? (body.origin as Record<string, unknown>) : undefined;
    const origin = originRaw
      ? {
          communityId: typeof originRaw.communityId === "string" ? originRaw.communityId : "",
          version: typeof originRaw.version === "string" ? originRaw.version : "",
          sha256: typeof originRaw.sha256 === "string" ? originRaw.sha256 : "",
          ...(typeof originRaw.sourceName === "string" && originRaw.sourceName ? { sourceName: originRaw.sourceName } : {}),
        }
      : undefined;
    try {
      const result = await commitImport(runtime, {
        importId: body.importId,
        expectedRevision: body.expectedRevision as number,
        packageSha256: body.packageSha256,
        // 不带 choices 就不传，服务端沿用 plan 里存的选择（设计文档的 commit 请求体没有 choices）
        ...(parsedChoices ? { choices: parsedChoices } : {}),
        scriptDecisions,
        ...(body.configDecisions && typeof body.configDecisions === "object" && !Array.isArray(body.configDecisions) ? { configDecisions: body.configDecisions } : {}),
        ...(origin ? { origin } : {}),
      });
      return c.json(result, 201, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });
}
