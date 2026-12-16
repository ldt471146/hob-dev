import type { Context, Hono } from "hono";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { ARCHIVE_CONFIRM_HEADER, ARCHIVE_WRITE_HEADER, ARCHIVE_WRITE_HEADER_VALUE, type ArchiveEntry, type ArchiveList } from "../../shared/archive.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant, Group } from "../../shared/types.ts";
import { archiveAssistantsDir, archiveGroupsDir, assistantsDir, groupsDir } from "./config.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

const NAME = /^[A-Za-z0-9._-]{1,200}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type Kind = "assistants" | "groups";
function fail(c: Context, status: number, code: string, message: string): Response {
  return c.json({ error: message, code }, status as 400, { "cache-control": "no-store" });
}
function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: ARCHIVE_WRITE_HEADER,
    value: ARCHIVE_WRITE_HEADER_VALUE,
    code: "ARCHIVE_FORBIDDEN",
    missingMessage: t("缺少回收站写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}
function rootOf(home: string, kind: Kind): string { return kind === "assistants" ? archiveAssistantsDir(home) : archiveGroupsDir(home); }
function liveRootOf(home: string, kind: Kind): string { return kind === "assistants" ? assistantsDir(home) : groupsDir(home); }
function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}
function safeEntry(home: string, kind: Kind, name: string): string | null {
  if (!NAME.test(name) || name === ".." || basename(name) !== name) return null;
  const root = rootOf(home, kind);
  const candidate = join(root, name);
  try {
    const rootReal = realpathSync(root);
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const real = realpathSync(candidate);
    if (!within(rootReal, real) || real === rootReal) return null;
    return real;
  } catch { return null; }
}
function readJson<T>(path: string): T | null {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch { return null; }
}
function archivedAt(name: string, id: string): string | undefined {
  const prefix = `${id}-`;
  if (!name.startsWith(prefix)) return undefined;
  const raw = name.slice(prefix.length);
  // 当前实现将 ISO 的 : 和 . 替换为 -；恢复显示时不猜测丢失的毫秒，只把日期时间骨架还原。
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z$/.exec(raw);
  if (!match) return undefined;
  return `${match[1]}:${match[2]}:${match[3]}${match[4] ? `.${match[4]}` : ""}Z`;
}
function listKind(home: string, kind: Kind): ArchiveEntry[] {
  const root = rootOf(home, kind);
  let rootReal: string;
  try { rootReal = realpathSync(root); } catch { return []; }
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const entries: ArchiveEntry[] = [];
  for (const name of names) {
    if (!name || name.startsWith(".")) continue;
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const real = realpathSync(path);
      if (!within(rootReal, real) || real === rootReal) continue;
      const record = kind === "assistants"
        ? readJson<Assistant>(join(real, "profile.json"))
        : readJson<Group>(join(real, "group.json"));
      const id = typeof record?.id === "string" && record.id !== ".." && ID.test(record.id) ? record.id : undefined;
      const displayName = typeof record?.name === "string" ? record.name : undefined;
      const entry: ArchiveEntry = { name, archiveId: name, ...(id ? { id } : {}), ...(displayName ? { displayName } : {}), ...(id && archivedAt(name, id) ? { archivedAt: archivedAt(name, id) } : {}) };
      if (kind === "assistants" && record) entry.assistant = record as Assistant;
      if (kind === "groups" && record) entry.group = record as Group;
      entries.push(entry);
    } catch { /* 坏档案或并发移走的条目不展示 */ }
  }
  return entries.sort((a, b) => (b.archivedAt ?? b.name).localeCompare(a.archivedAt ?? a.name));
}
function requestName(c: Context): string | null {
  const name = c.req.param("name");
  return typeof name === "string" && NAME.test(name) && name !== ".." && basename(name) === name ? name : null;
}
function restore(c: Context, runtime: HobRuntime, kind: Kind): Response {
  const name = requestName(c);
  if (!name) return fail(c, 400, "ARCHIVE_BAD_ID", t("归档条目标识无效。"));
  const source = safeEntry(runtime.home, kind, name);
  if (!source) return fail(c, 404, "ARCHIVE_NOT_FOUND", t("归档条目不存在。"));
  const meta = readJson<{ id?: unknown }>(join(source, kind === "assistants" ? "profile.json" : "group.json"));
  if (typeof meta?.id !== "string" || !ID.test(meta.id) || meta.id === ".." || (name !== meta.id && !name.startsWith(`${meta.id}-`))) return fail(c, 400, "ARCHIVE_BAD_ID", t("归档档案中的 id 无效。"));
  const id = meta.id;
  const liveRoot = liveRootOf(runtime.home, kind);
  const destination = join(liveRoot, id);
  if (existsSync(destination)) return fail(c, 409, "ARCHIVE_TARGET_EXISTS", t("目标位置已存在，未覆盖现有内容。"));
  try {
    const rootReal = realpathSync(rootOf(runtime.home, kind));
    const sourceReal = realpathSync(source);
    if (!within(rootReal, sourceReal)) return fail(c, 400, "ARCHIVE_BAD_PATH", t("归档路径无效。"));
    if (kind === "groups") {
      const topicsDir = join(sourceReal, "topics");
      if (existsSync(topicsDir)) {
        const topicStat = lstatSync(topicsDir);
        if (topicStat.isSymbolicLink() || !topicStat.isDirectory()) return fail(c, 400, "ARCHIVE_BAD_PATH", t("归档话题路径无效。"));
        for (const topicName of readdirSync(topicsDir)) {
          if (!ID.test(topicName) || existsSync(join(liveRoot, topicName))) return fail(c, 409, "ARCHIVE_TARGET_EXISTS", t("群或话题目标已存在，未覆盖现有内容。"));
          const topic = join(topicsDir, topicName);
          const info = lstatSync(topic);
          if (info.isSymbolicLink() || !info.isDirectory() || !within(realpathSync(topicsDir), realpathSync(topic))) return fail(c, 400, "ARCHIVE_BAD_PATH", t("归档话题路径无效。"));
          const topicMeta = readJson<{ id?: unknown; parentId?: unknown }>(join(topic, "group.json"));
          if (topicMeta?.id !== topicName || topicMeta.parentId !== id) return fail(c, 400, "ARCHIVE_BAD_PATH", t("归档话题档案无效。"));
        }
      }
    }
    mkdirSync(liveRoot, { recursive: true });
    renameSync(sourceReal, destination);
    if (kind === "groups") {
      const topicsDir = join(destination, "topics");
      if (existsSync(topicsDir)) {
        for (const topicName of readdirSync(topicsDir)) renameSync(join(topicsDir, topicName), join(liveRoot, topicName));
        rmSync(topicsDir, { recursive: true, force: true });
      }
      runtime.routines.reload();
      runtime.bus.emit({ type: "group", group: runtime.groups.summary(id) });
      for (const topic of runtime.groups.topicsOf(id)) runtime.bus.emit({ type: "group", group: runtime.groups.summary(topic) });
    } else {
      const assistant = runtime.store.assistant(id);
      if (!assistant) throw new Error("恢复后的助手档案无效");
      runtime.routines.reload();
      runtime.bus.emit({ type: "assistant", assistant: runtime.router.summary(assistant) });
    }
    return c.json({ ok: true, id }, 200, { "cache-control": "no-store" });
  } catch (error) {
    return fail(c, 500, "ARCHIVE_RESTORE_FAILED", error instanceof Error ? error.message : t("恢复失败。"));
  }
}
function remove(c: Context, runtime: HobRuntime, kind: Kind): Response {
  const name = requestName(c);
  if (!name) return fail(c, 400, "ARCHIVE_BAD_ID", t("归档条目标识无效。"));
  if (c.req.header(ARCHIVE_CONFIRM_HEADER) !== "delete") return fail(c, 428, "ARCHIVE_CONFIRM_REQUIRED", t("缺少彻底删除确认标记。"));
  const source = safeEntry(runtime.home, kind, name);
  if (!source) return fail(c, 404, "ARCHIVE_NOT_FOUND", t("归档条目不存在。"));
  try {
    const rootReal = realpathSync(rootOf(runtime.home, kind));
    const sourceReal = realpathSync(source);
    if (!within(rootReal, sourceReal)) return fail(c, 400, "ARCHIVE_BAD_PATH", t("归档路径无效。"));
    rmSync(sourceReal, { recursive: true, force: false });
    return c.json({ ok: true }, 200, { "cache-control": "no-store" });
  } catch (error) { return fail(c, 500, "ARCHIVE_DELETE_FAILED", error instanceof Error ? error.message : t("彻底删除失败。")); }
}

export function mountArchiveRoutes(app: Hono, runtime: HobRuntime): void {
  app.get("/api/archive", (c) => {
    const result: ArchiveList = { assistants: listKind(runtime.home, "assistants"), groups: listKind(runtime.home, "groups") };
    return c.json(result, 200, { "cache-control": "no-store" });
  });
  app.post("/api/archive/assistants/:name/restore", (c) => { const denied = guard(c); return denied ?? restore(c, runtime, "assistants"); });
  app.post("/api/archive/groups/:name/restore", (c) => { const denied = guard(c); return denied ?? restore(c, runtime, "groups"); });
  app.delete("/api/archive/assistants/:name", (c) => { const denied = guard(c); return denied ?? remove(c, runtime, "assistants"); });
  app.delete("/api/archive/groups/:name", (c) => { const denied = guard(c); return denied ?? remove(c, runtime, "groups"); });
}
