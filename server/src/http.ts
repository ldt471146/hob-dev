import { issueCookie, validCookie } from "./auth.ts";
export { validCookie } from "./auth.ts";
import { userError } from "./user-facing.ts";
import { setLocale, t } from "../../shared/i18n.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import type {
  AboutInfo,
  Assistant,
  HobEvent,
  ImageKeyView,
  ImageSettingsSaved,
  ImageTestResult,
  AnswerApprovalBody,
  CardActionRequest,
  FileMeta,
  JobStatus,
  ModelThinkingPatch,
  PluginModelOverridePatch,
  ModelThinkingSaved,
  ModelsView,
  RoutineCheck,
  CreateAssistantBody,
  Place,
  SettingsPatch,
  UsagePricePatch,
  UsagePriceSaved,
} from "../../shared/types.ts";
import { answerApproval, answerCard, archiveAssistant, retirePluginCards, createAssistant, createFromDraft, dismissDraft, enableAssistantTopics, updateAssistant } from "./actions.ts";
import { TopicError } from "./assistant-topics.ts";
import { createChatMessageSender } from "./chat-messages.ts";
import { setPassword, assistantFilesDir, cacheDir } from "./config.ts";
import { newId } from "./ids.ts";
import { checkDesktopUrl } from "./desktop.ts";
import { shellInfo } from "./shell.ts";
import { desktopProfile, desktopScreenUsers, openDesktopBrowser } from "./desktop-tools.ts";
import { listJobFiles, lookupFile, MAX_TEXT_BYTES } from "./files.ts";
import { allowedWorkspaceDirs, CWD_IMMUTABLE, isWorkspaceCwdChanged, PRIMARY_CWD_FORBIDDEN } from "./workspace.ts";
import { thumbnail } from "./thumbs.ts";
import { localLoreHome, readLocalLore, readLocalLoreConnection } from "./imports.ts";
import { pluginToolName } from "./plugin-host.ts";
import { completePluginOAuth, disconnectPluginOAuth, pendingPluginOAuthId, startPluginOAuth } from "./plugin-oauth.ts";
import type { PluginPatch } from "../../shared/types.ts";
import { checkImageSettings, generateImage, imageConfigured, imageKey, IMAGE_KEY_SECRET } from "./image.ts";
import { checkEmbeddingSettings, embed, embeddingKey, embeddingModel, EMBEDDING_KEY_SECRET } from "./embedding.ts";
import { checkModelsPatch, describeModelFailure, groupDefaultModelPick, groupModelPick, withModelTimeout } from "./models.ts";
import { deleteTopicRule, hiddenRules as topicHiddenRules, resetTopicRule, setTopicRule } from "./topic-config.ts";
import { saveLoreConnection, testLoreConnection } from "./memory.ts";
import { verifyPassword } from "./password.ts";
import type { HobRuntime } from "./runtime.ts";
import { readSecrets, writeSecret } from "./secrets.ts";
import { SEARCH_PROVIDERS } from "../../shared/search.ts";
import { KNOWLEDGE_WRITE_HEADER, KNOWLEDGE_WRITE_HEADER_VALUE, parseCollectionPatch, type KnowledgeCollectionPatch } from "../../shared/knowledge.ts";
import { writeGuard } from "./router-write-guard.ts";
import { WebSearch } from "./search.ts";
import { inspectOpenAISearchStatus } from "./openai-search.ts";
import { archiveSkill, groupSkillsDir, listAssistantSkills, listSkills, rollbackAssistantSkill, rollbackSkill, setAssistantSkillEnabled, setSkillEnabled } from "./assistant-skills.ts";
import { generalSkillsDir, importSkills, listImportSkills, skillViews, visibleSkills } from "./skills.ts";
import { deleteSkill } from "./delete-skill.ts";
import { syncSkillEnabled } from "./community-installs.ts";
import type { SkillImportSource } from "../../shared/skills.ts";
import { searchHistory } from "./history.ts";
import { applyNetworkProxy } from "./network-proxy.ts";
import { OFFICIAL_SOURCE } from "./plugin-sources.ts";
import { oneDriveWarning } from "./home-warning.ts";
import { readLoginAuto, removeLoginAuto } from "./login-auto.ts";
import { credentialUriText, normalizeCredentialUris } from "./uri-match.ts";
import {
  formatConversationMarkdown,
  itemsToExportMessages,
  safeExportFilename,
} from "../../shared/export-markdown.ts";
import { ArtifactConflictError, deleteGroupArtifact, listGroupArtifacts, readGroupArtifact, writeGroupArtifact } from "./group-artifacts.ts";
import {
  addLongTermMemory,
  addScratchpadItem,
  clearDoneScratchpad,
  deleteDailyMemory,
  deleteLongTermMemory,
  deleteScratchpadItem,
  readLocalMemory,
  updateLongTermMemory,
  updateScratchpadItem,
} from "./local-memory.ts";
import { DirtyWorktreeError } from "./worktree.ts";
import { mountAssistantAvatarRoutes } from "./router-avatars.ts";
import { mountPairRoutes } from "./router-pair.ts";
import { mountClientRoutes } from "./router-client.ts";
import { mountHobpackRoutes } from "./router-hobpack.ts";
import { mountCommunityRoutes } from "./router-community.ts";
import { mountAssistantContextRoutes } from "./router-context.ts";
import { mountSessionRoutes } from "./router-sessions.ts";
import { SessionError } from "./sessions.ts";
import { mountCleanupRoutes } from "./router-cleanup.ts";
import { mountCacheRoutes } from "./router-cache.ts";
import { mountCategoryRoutes } from "./router-categories.ts";
import { CategoryError } from "./categories.ts";
import { mountStatsRoutes } from "./router-stats.ts";
import { mountJobDiffRoutes } from "./router-job-diff.ts";
import { mountJobRevertRoutes } from "./router-job-revert.ts";
import { mountPushRoutes } from "./router-push.ts";
import { mountAssistantPersonaRoutes } from "./router-persona.ts";
import { mountArchiveRoutes } from "./router-archive.ts";
import { mountBackupRoutes } from "./router-backups.ts";
import { beginBackupAwareWrite, endBackupAwareWrite, isRestoreLocked } from "./backups.ts";
import { PairingStore, type PairingOptions } from "./pairing.ts";

const COOKIE = "hob";
const THIRTY_DAYS = 30 * 24 * 3600;
const JOB_STATUSES: JobStatus[] = ["queued", "running", "waiting", "done", "stuck", "failed", "stopped"];

async function optionalJobOptions(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* Report the same validation error for malformed JSON. */ }
  throw new Error("请求体必须是 JSON 对象。");
}

export function createApp(runtime: HobRuntime, options: { webDir?: string; home: string; pairing?: PairingOptions; restart?: () => void; restartMode?: boolean }): Hono {
  const { store, bus, router, jobs, routines, config } = runtime;
  const app = new Hono();
  const sendMessage = createChatMessageSender();
  // 配对码只在这个进程的内存里：重启就全部失效
  const pairing = new PairingStore(options.pairing);
  app.use("*", async (c, next) => {
    await next();
    if (c.res.status < 400 || !c.res.headers.get("content-type")?.includes("application/json")) return;
    const body = await c.res.clone().json().catch(() => undefined) as { error?: unknown } | undefined;
    if (!body || typeof body.error !== "string") return;
    const localized = new Response(JSON.stringify({ ...body, error: userError(body.error) }), { status: c.res.status, headers: c.res.headers });
    localized.headers.delete("content-length");
    c.res = localized;
  });
  // ponytail: 每次取文件都扫一遍 job.json（几十上百个），慢了再缓存
  const workDirs = () => [...new Set([...store.jobs().flatMap((job) => (job.cwd ? [job.cwd] : [])), ...allowedWorkspaceDirs(store)])];

  app.use("/api/*", async (c, next) => {
    // 登录和配对兑换是给还没有 Cookie 的客户端用的，其余 /api/* 一律要登录
    if (c.req.path === "/api/login" || c.req.path === "/api/pair/claim" || c.req.path === "/api/health") return next();
    if (!validCookie(config, getCookie(c, COOKIE))) return c.json({ error: "未登录" }, 401);
    return next();
  });

  app.post("/api/login", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { password?: string };
    if (!verifyPassword(runtime.config.passwordHash, body.password ?? "")) {
      return c.json({ error: "密码不正确" }, 401);
    }
    setCookie(c, COOKIE, issueCookie(config), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: THIRTY_DAYS,
    });
    return c.json({ ok: true });
  });

  app.post("/api/logout", (c) => {
    setCookie(c, COOKIE, "", { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 0 });
    return c.json({ ok: true });
  });

  app.get("/api/me", (c) => c.json({ ok: true }));
  app.get("/api/health", (c) => c.json({ ok: true }));

  // 恢复期间和恢复后等重启期间短暂停写：所有写请求一律 503，GET 仍可看状态
  app.use("/api/*", async (c, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) return next();
    if (isRestoreLocked(runtime.home)) return c.json({ error: t("恢复已完成，重启 Hob 前不能继续写入。"), code: "BACKUP_PENDING_RESTART" }, 503, { "cache-control": "no-store" });
    beginBackupAwareWrite(runtime.home);
    try { return await next(); } finally { endBackupAwareWrite(runtime.home); }
  });

  app.get("/api/bootstrap", (c) => c.json(router.bootstrap()));

  app.get("/api/history/search", async (c) => {
    const query = c.req.query("query")?.trim() ?? "";
    if (!query) return c.json({ error: "搜索文字不能为空" }, 400);
    try { return c.json(await searchHistory(store, { query })); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 500); }
  });

  app.get("/api/stars", (c) => c.json({ stars: store.stars().sort((a, b) => b.starredAt.localeCompare(a.starredAt)) }));
  app.post("/api/stars", async (c) => {
    const body = await c.req.json().catch(() => null) as import("../../shared/types.ts").StarRequest | null;
    const ref = body?.conversation;
    if (!ref || (ref.kind !== "assistant" && ref.kind !== "group" && ref.kind !== "topic") || typeof ref.id !== "string" || !ref.id || typeof body?.itemId !== "string" || !body.itemId) return c.json({ error: "对话或消息无效" }, 400);
    const assistantTopic = ref.kind === "topic" ? store.assistantTopicById(ref.id) : undefined;
    if (ref.kind === "assistant" ? !store.assistant(ref.id) : ref.kind === "group" ? !store.group(ref.id) : !assistantTopic) return c.json({ error: "对话不存在" }, 404);
    let before: string | undefined;
    let item: import("../../shared/types.ts").Item | import("../../shared/types.ts").GroupItem | undefined;
    do {
      const page = ref.kind === "assistant"
        ? router.items(ref.id, { before, limit: 200 })
        : ref.kind === "topic"
          ? router.items(assistantTopic!.assistantId, { before, limit: 200 }, { topicId: assistantTopic!.id })
          : runtime.groups.items(ref.id, { before, limit: 200 });
      item = page.items.find((entry) => entry.id === body.itemId);
      before = page.hasMore ? page.items[0]?.id : undefined;
    } while (!item && before);
    if (!item || (item.kind !== "user" && item.kind !== "assistant") || !item.text.trim() || (item.kind === "assistant" && item.streaming)) return c.json({ error: "原消息已不在，或不能收藏" }, 404);
    const speaker = "speaker" in item ? String(item.speaker) : item.kind === "user" ? "user" : assistantTopic ? assistantTopic.assistantId : ref.id;
    const star = store.saveStar({ conversation: ref, itemId: item.id, speaker, at: item.at, starredAt: new Date().toISOString(), text: item.text });
    bus.emit({ type: "stars" });
    return c.json({ star });
  });
  app.delete("/api/stars", async (c) => {
    const body = await c.req.json().catch(() => null) as import("../../shared/types.ts").StarRequest | null;
    const ref = body?.conversation;
    if (!ref || (ref.kind !== "assistant" && ref.kind !== "group" && ref.kind !== "topic") || typeof ref.id !== "string" || !ref.id || typeof body?.itemId !== "string") return c.json({ error: "对话或消息无效" }, 400);
    store.deleteStar(ref, body.itemId);
    bus.emit({ type: "stars" });
    return c.json({ ok: true });
  });

  app.get("/api/rules", (c) => c.json({ rules: store.globalRules() }));
  app.put("/api/rules", async (c) => {
    const body = await c.req.json().catch(() => null) as { rules?: unknown } | null;
    if (!Array.isArray(body?.rules) || body.rules.some((rule) => !rule || typeof rule.text !== "string" || !rule.text.trim() || (rule.id !== undefined && (typeof rule.id !== "string" || !rule.id.trim())))) {
      return c.json({ error: "规则格式无效，文字不能为空" }, 400);
    }
    const changedAt = new Date().toISOString();
    const existing = new Map(store.globalRules().map((rule) => [rule.id, rule]));
    const rules = body.rules.map((rule) => {
      const previous = existing.get(rule.id);
      const text = rule.text.trim();
      return { id: rule.id ?? newId("r-"), text, changedAt: previous && previous.text === text ? previous.changedAt : changedAt };
    });
    store.saveGlobalRules(rules);
    bus.emit({ type: "rules" });
    return c.json({ rules });
  });

  // 设置页：整份设置（带 revision）与按节合并的写入（revision 不对 → 409）
  app.get("/api/settings", (c) => c.json(runtime.settings.get()));

  app.put("/api/settings", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; patch?: SettingsPatch };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    const patch = body.patch ?? {};
    // VAPID subject 要用它，写得不像邮箱就直接拒
    const email = patch.push?.email;
    if (typeof email === "string" && email.trim() && !/^[^\s@]+@[^\s@]+$/.test(email.trim())) {
      return c.json({ error: "邮箱格式无效" }, 400);
    }
    // 名单和角色要对照当前可用的模型校验（不可用的模型不能新加进名单）
    try {
      await checkModelsPatch(patch, runtime.settings.settings.models, runtime.models);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    const hadLocale = runtime.settings.settings.general.locale !== undefined;
    let next;
    try {
      next = runtime.settings.patch(body.revision, patch);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (!next) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
    if (next.settings.general.locale) setLocale(next.settings.general.locale);
    if (!hadLocale && next.settings.general.locale) runtime.initializeLocale(next.settings.general.locale);
    if (patch.general?.cacheMaxSizeMiB !== undefined) {
      const { enforceCacheBudget } = await import("./cache-budget.ts");
      enforceCacheBudget(runtime.home, next.settings.general.cacheMaxSizeMiB);
    }
    if (patch.general?.proxy !== undefined || patch.general?.noProxy !== undefined) {
      applyNetworkProxy(next.settings.general.proxy, next.settings.general.noProxy);
      await Promise.all(runtime.plugins.store.list().map((plugin) => runtime.plugins.reload(plugin.id)));
    }
    // 改了设置立即生效：并发、无响应判定、定时时区都不需要重启
    if (patch.models || patch.general?.showPage !== undefined) router.releaseSessions();
    runtime.jobs.pump();
    runtime.routines.reload();
    return c.json(next);
  });

  app.get("/api/desktop", (c) => c.json(runtime.desktop.view()));
  app.put("/api/desktop", async (c) => {
    if (runtime.desktop.deployed) return c.json({ error: "云桌面由部署配置，不能在此修改。" }, 403);
    const body = await c.req.json().catch(() => ({})) as { revision?: unknown; url?: unknown; enabled?: unknown; token?: unknown };
    if (typeof body.revision !== "number" || typeof body.url !== "string" || typeof body.enabled !== "boolean" || (body.token !== undefined && typeof body.token !== "string")) return c.json({ error: "云桌面配置无效。" }, 400);
    try {
      const url = checkDesktopUrl(body.url);
      const saved = runtime.settings.setDesktop(body.revision, { url, enabled: body.enabled });
      if (!saved) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
      if (body.token !== undefined) writeSecret(options.home, "desktop:token", body.token);
      router.releaseSessions();
      runtime.desktopEvents.restart();
      return c.json(runtime.desktop.view());
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  const validScreen = (id: string) => runtime.store.assistants().some((assistant) => desktopProfile(assistant.id) === id);
  app.get("/api/desktop/screens", (c) => c.json({
    screens: runtime.desktopEvents.screens,
    profiles: Object.fromEntries(runtime.store.assistants().map((assistant) => [assistant.id, desktopProfile(assistant.id)])),
    users: desktopScreenUsers(runtime),
  }));
  app.post("/api/desktop/screens/:id/start", async (c) => {
    const id = c.req.param("id");
    if (!/^[a-z0-9-]{1,64}$/.test(id)) return c.json({ error: "屏幕 id 无效。" }, 400);
    if (!validScreen(id)) return c.json({ error: "屏幕不存在。" }, 404);
    try { await runtime.desktop.request(`/api/screens/${id}/start`, { method: "POST" }); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 502); }
  });
  app.get("/api/desktop/control", (c) => {
    const screen = c.req.query("screen") ?? "hob";
    if (!validScreen(screen)) return c.json({ error: "屏幕不存在。" }, 404);
    return c.json(runtime.desktopControl.state(c.req.query("client") ?? "", screen));
  });
  app.post("/api/desktop/control", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { client?: string; action?: string; screen?: string };
    const screen = typeof body.screen === "string" ? body.screen : "hob";
    try {
      if (body.action === "take") {
        runtime.desktopControl.take(body.client ?? "", screen);
      } else if (body.action === "release") {
        runtime.desktopControl.release(body.client ?? "", screen);
        await runtime.desktop.request(`/api/screens/${screen}/browser/sync`, { method: "POST" });
      } else throw new Error("操作无效。");
      return c.json(runtime.desktopControl.state(body.client ?? "", screen));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  });
  app.post("/api/desktop/paste", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { client?: unknown; screen?: unknown; text?: unknown };
    if (typeof body.client !== "string" || typeof body.screen !== "string" || !validScreen(body.screen) || typeof body.text !== "string" || !body.text || body.text.includes("\0") || new TextEncoder().encode(body.text).length > 512 * 1024) return c.json({ error: "文字或屏幕无效。" }, 400);
    if (!runtime.desktopControl.state(body.client, body.screen).mine) return c.json({ error: "当前设备没有接管云桌面。" }, 403);
    try {
      await runtime.desktop.request(`/api/screens/${body.screen}/paste`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: body.text }) });
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 502); }
  });
  // 用户接管时打开同一 profile 的 CDP 浏览器，浏览器和页面在接管期间保持不变。
  app.post("/api/desktop/browser", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { assistantId?: unknown };
    const id = typeof body.assistantId === "string" ? body.assistantId : "";
    if (!runtime.store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try { await openDesktopBrowser(runtime, id); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 502); }
  });
  app.post("/api/desktop/test", async (c) => {
    try { return c.json({ ok: true, health: await (await runtime.desktop.request("/api/health")).json() }); }
    catch (error) { return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  });

  app.get("/api/skills", async (c) => {
    const memory = runtime.settings.memory();
    let loreError: string | undefined;
    try { if (memory.provider === "lore" && !runtime.pi.loreSkillPaths.length) await runtime.pi.discoverLoreSkills(); }
    catch (error) { loreError = error instanceof Error ? error.message : String(error); }
    return c.json({ skills: skillViews(options.home, runtime.settings.settings.skills?.disabled ?? [], memory.provider === "lore" ? runtime.pi.loreSkillPaths : [], runtime.userHome), loreActive: memory.provider === "lore", loreUrl: memory.lore.baseUrl, loreError });
  });
  app.get("/api/skills/import/:source", (c) => {
    try { return c.json(listImportSkills(options.home, c.req.param("source") as SkillImportSource, runtime.userHome)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/skills/import/:source", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { ids?: unknown; overwrite?: unknown };
    if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string") || typeof body.overwrite !== "boolean") return c.json({ error: "导入参数无效" }, 400);
    try {
      const result = importSkills(options.home, c.req.param("source") as SkillImportSource, body.ids, body.overwrite, runtime.userHome);
      // 通用技能变了：所有助手看得到的清单都变了
      if (result.imported.length) bus.emit({ type: "skills", assistantId: "hob" });
      return c.json(result);
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  // 设置页删除通用技能：和助手删技能一样移到归档，不直接删掉
  app.delete("/api/skills/:id", (c) => {
    const name = c.req.param("id");
    try {
      archiveSkill(generalSkillsDir(options.home), name);
      bus.emit({ type: "skills", assistantId: "hob" });
      return c.json({ ok: true });
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/skills/:name/rollback", (c) => {
    try {
      const skill = rollbackSkill(generalSkillsDir(options.home), c.req.param("name"));
      bus.emit({ type: "skills", assistantId: "hob" });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  // 一个助手看得到哪些技能：本群、自己、通用和只读技能。
  app.get("/api/skills/visible", (c) => {
    const assistantId = c.req.query("assistantId") ?? "hob";
    if (!store.assistant(assistantId)) return c.json({ error: "助手不存在" }, 404);
    const groupId = c.req.query("groupId");
    const group = groupId ? store.group(groupId) : undefined;
    if (groupId && !group) return c.json({ error: "群不存在" }, 404);
    try { return c.json(visibleSkills(runtime, assistantId, group)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  const pluginView = (id: string) => {
    let view: ReturnType<typeof runtime.plugins.store.view>;
    try { view = runtime.plugins.store.view(id); }
    catch { view = { plugin: { ...runtime.plugins.store.get(id), config: {} }, manifest: {}, config: {}, missing: [] }; }
    const services = runtime.plugins.states(id);
    const appOnly = (tool: { _meta?: unknown }) => {
      const meta = tool._meta && typeof tool._meta === "object" && !Array.isArray(tool._meta) ? tool._meta as Record<string, unknown> : undefined;
      const ui = meta?.ui && typeof meta.ui === "object" && !Array.isArray(meta.ui) ? meta.ui as Record<string, unknown> : undefined;
      const visibility = ui?.visibility;
      return Array.isArray(visibility) && visibility.includes("app") && !visibility.includes("model");
    };
    const credentialRoles = runtime.plugins.credentialRolesForPlugin(id);
    const login = runtime.plugins.loginView(id);
    const providers = runtime.providerPlugins.pluginProvidersView(id);
    const hasDeclaredProviders = (() => {
      try { return runtime.plugins.store.providersOf(id).length > 0; } catch { return false; }
    })();
    return {
      ...view,
      credentialRoles,
      ...(login ? { login } : {}),
      skills: runtime.plugins.store.skills(id),
      autoLogins: readLoginAuto(options.home).filter((entry) => entry.provider === id),
      services: services.map(({ login: _login, ...service }) => ({ ...service, tools: service.tools.filter(tool => !appOnly(tool)).map(tool => ({ ...tool, toolName: pluginToolName(id, tool.name), enabled: view.plugin.tools[tool.name]?.enabled !== false })) })),
      ...(hasDeclaredProviders ? { providers, providerHost: runtime.providerPlugins.hostStatus() } : {}),
    };
  };
  const pluginError = (error: unknown) => userError(error instanceof Error ? error.message : String(error));
  app.get("/api/plugins", (c) => {
    try { return c.json({ plugins: runtime.plugins.store.list().map(p => pluginView(p.id)), migrationErrors: runtime.plugins.migrationErrors, providerHost: runtime.providerPlugins.hostStatus() }); }
    catch (error) { return c.json({ error: pluginError(error) }, 500); }
  });
  app.get("/api/plugins/provider-host", (c) => c.json(runtime.providerPlugins.hostStatus()));
  app.get("/api/plugins/:id/icon", c => {
    try {
      const icon = runtime.plugins.store.icon(c.req.param("id"), c.req.query("source"));
      if (!icon) return c.notFound();
      return new Response(new Uint8Array(icon.content), { headers: { "Content-Type": icon.type, "X-Content-Type-Options": "nosniff" } });
    } catch { return c.notFound(); }
  });
  app.get("/api/plugins/:id/logins", async c => {
    try {
      const id = c.req.param("id");
      const service = c.req.query("service");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "list").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码库列表工具");
      const result = await runtime.plugins.callCredential(provider, {});
      const rawLogins = Array.isArray(result.logins) ? result.logins : [];
      const logins = rawLogins.map((login) => {
        if (!login || typeof login !== "object") return login;
        const item = login as Record<string, unknown>;
        return { ...item, uris: normalizeCredentialUris(item.uris).map(credentialUriText) };
      });
      const folders = [...new Set(logins.map(login => login && typeof login === "object" && typeof login.folder === "string" ? login.folder : "").filter(Boolean))].sort();
      return c.json({ service: provider.service, logins, folders });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/logins/secret", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => null) as { id?: unknown; service?: unknown } | null;
      if (typeof body?.id !== "string" || !body.id) throw new Error("登录 id 无效");
      const service = typeof body.service === "string" ? body.service : undefined;
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "secret").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码读取工具");
      return c.json(await runtime.plugins.callCredential(provider, { id: body.id }));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/logins", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => null) as { id?: unknown; service?: unknown; name?: unknown; uris?: unknown; username?: unknown; password?: unknown; folder?: unknown } | null;
      if (typeof body?.name !== "string" || !Array.isArray(body.uris) || body.uris.some(uri => typeof uri !== "string") || typeof body.username !== "string" || typeof body.password !== "string") throw new Error("登录信息格式无效");
      if (body.id !== undefined && typeof body.id !== "string") throw new Error("登录 id 无效");
      if (body.service !== undefined && typeof body.service !== "string") throw new Error("插件服务无效");
      if (body.folder !== undefined && typeof body.folder !== "string") throw new Error("文件夹无效");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "save").find(item => !body.service || item.service === body.service);
      if (!provider) throw new Error("这个插件没有可用的密码保存工具");
      const result = await runtime.plugins.callCredential(provider, { ...(body.id ? { id: body.id } : {}), name: body.name, uris: body.uris, username: body.username, password: body.password, ...(body.folder !== undefined ? { folder: body.folder } : {}) });
      return c.json(result);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/logins/:loginId", async c => {
    try {
      const id = c.req.param("id");
      const service = c.req.query("service");
      const provider = runtime.plugins.credentialProvidersForPlugin(id, "delete").find(item => !service || item.service === service);
      if (!provider) throw new Error("这个插件没有可用的密码删除工具");
      await runtime.plugins.callCredential(provider, { id: c.req.param("loginId") });
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/catalog", async (c) => {
    try {
      const store = runtime.plugins.store;
      await store.sources.open();
      const installed = store.list();
      return c.json({ sources: store.sources.list().map(source => ({ ...source, ...(source.error ? { error: userError(source.error) } : {}), refreshing: store.sources.isRefreshing(source.id) })), plugins: store.catalog().map(({ path: _path, ...p }) => ({ ...p, ...(p.error ? { error: userError(p.error) } : {}), installed: installed.some(item => item.id === p.id && item.source === p.source) })) });
    } catch (error) { return c.json({ error: pluginError(error) }, 500); }
  });
  app.post("/api/plugins/sources", async c => {
    const body = await c.req.json().catch(() => null) as { url?: unknown } | null;
    try {
      if (typeof body?.url !== "string") throw new Error("插件源地址无效");
      return c.json(await runtime.plugins.store.sources.add(body.url));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/sources/refresh", async c => {
    const sources = runtime.plugins.store.sources;
    // 每个源的失败已记在源上（市场页按源显示），这里不再整体报错
    await Promise.allSettled(sources.list().map(source => sources.refresh(source.id)));
    return c.json({ ok: true });
  });
  app.put("/api/plugins/sources/:id", async c => {
    try {
      const id = c.req.param("id");
      if (id !== OFFICIAL_SOURCE) throw new Error("只能修改官方插件源地址");
      const body = await c.req.json().catch(() => null) as { url?: unknown } | null;
      if (typeof body?.url !== "string") throw new Error("插件源地址无效");
      const sources = runtime.plugins.store.sources;
      sources.setOfficialUrl(body.url);
      await sources.refresh(id).catch(() => {});
      const source = sources.list().find(s => s.id === id)!;
      return c.json({ ...source, ...(source.error ? { error: userError(source.error) } : {}), refreshing: sources.isRefreshing(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/sources/:id", c => {
    try { runtime.plugins.store.sources.remove(c.req.param("id")); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/oauth/callback", async c => {
    const state = c.req.query("state"); const code = c.req.query("code");
    if (!state || !code) {
      const message = c.req.query("error_description") ?? c.req.query("error") ?? "OAuth 回调缺少 state 或 code";
      console.error(`插件 OAuth 回调失败：${message}`);
      return c.text(message, 400);
    }
    const pluginId = pendingPluginOAuthId(state, options.home);
    try {
      const result = await completePluginOAuth(state, code, options.home, c.req.query("iss"));
      await runtime.plugins.reload(result.id);
      return c.html('<!doctype html><html><head><meta charset="utf-8"></head><body>授权完成，可以关闭此窗口。<script>window.close()</script></body></html>');
    } catch (error) {
      const message = pluginId ? runtime.plugins.redact(pluginId, pluginError(error)) : pluginError(error);
      console.error(`插件 OAuth 回调失败${pluginId ? `（${pluginId}）` : ""}：${message}`);
      return c.text(message, 400);
    }
  });
  app.post("/api/plugins/custom", async c => {
    const body = await c.req.json().catch(() => ({})) as { id?: unknown; server?: unknown };
    try {
      if (typeof body.id !== "string") throw new Error("缺少插件 id");
      runtime.plugins.store.addCustom(body.id, body.server);
      await runtime.plugins.reload(body.id);
      return c.json(pluginView(body.id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/install", async c => {
    const id = c.req.param("id");
    let staged: string | undefined;
    try {
      const body = await c.req.json().catch(() => ({})) as { source?: string };
      staged = runtime.plugins.store.prepareProviderDirectory(id, false, body.source);
      await runtime.providerPlugins.installPluginProviders(id, staged);
      runtime.plugins.store.install(id, false, false, body.source, staged);
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.onPluginStateChanged(id);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
    finally { if (staged) rmSync(staged, { recursive: true, force: true }); }
  });
  app.post("/api/plugins/:id/update", async c => {
    const id = c.req.param("id");
    let staged: string | undefined;
    try {
      staged = runtime.plugins.store.prepareProviderDirectory(id, true);
      await runtime.providerPlugins.installPluginProviders(id, staged);
      const before = runtime.plugins.store.list().find(plugin => plugin.id === id)?.version;
      if (runtime.plugins.store.install(id, true, false, undefined, staged).version !== before) retirePluginCards(runtime, id);
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.onPluginStateChanged(id);
      return c.json(pluginView(id));
    } catch (error) {
      try { runtime.plugins.store.recordUpdateError(id, runtime.providerPlugins.redact(pluginError(error))); } catch { /* 保留原始失败响应 */ }
      return c.json({ error: pluginError(error) }, 400);
    } finally { if (staged) rmSync(staged, { recursive: true, force: true }); }
  });
  app.post("/api/plugins/:id/approve", async c => {
    const id = c.req.param("id");
    try {
      runtime.plugins.store.approve(id);
      await runtime.plugins.reload(id);
      await runtime.providerPlugins.ensurePluginMetadata(id, true);
      await runtime.providerPlugins.onPluginStateChanged(id);
      router.releaseSessions();
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.patch("/api/plugins/:id", async c => {
    const body = await c.req.json().catch(() => ({})) as PluginPatch;
    try {
      const id = c.req.param("id");
      const enabled = runtime.plugins.store.get(id).enabled;
      runtime.plugins.store.patch(id, body);
      if (runtime.plugins.store.get(id).enabled !== enabled) {
        await runtime.plugins.reload(id);
        await runtime.providerPlugins.onPluginStateChanged(id);
      }
      router.releaseSessions();
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.put("/api/plugins/:id/config", async c => {
    const body = await c.req.json().catch(() => null) as { values?: unknown } | null;
    try {
      if (!body?.values || typeof body.values !== "object" || Array.isArray(body.values)) throw new Error("values 必须是对象");
      const id = c.req.param("id"); if (runtime.plugins.store.saveConfig(id, body.values as Record<string, unknown>)) await runtime.plugins.reload(id); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/profiles", async c => {
    const body = await c.req.json().catch(() => null) as { name?: unknown } | null;
    try {
      if (typeof body?.name !== "string") throw new Error("名称不能为空");
      const id = c.req.param("id"); runtime.plugins.store.addProfile(id, body.name); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.patch("/api/plugins/:id/profiles/:profileId", async c => {
    const body = await c.req.json().catch(() => null) as { name?: unknown } | null;
    try {
      if (typeof body?.name !== "string") throw new Error("名称不能为空");
      const id = c.req.param("id"); runtime.plugins.store.renameProfile(id, c.req.param("profileId"), body.name); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/profiles/:profileId", async c => {
    try { const id = c.req.param("id"); runtime.plugins.store.deleteProfile(id, c.req.param("profileId")); await runtime.plugins.reload(id); router.releaseSessions(); return c.json(pluginView(id)); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.put("/api/plugins/:id/profiles/:profileId/config", async c => {
    const body = await c.req.json().catch(() => null) as { values?: unknown } | null;
    try {
      if (!body?.values || typeof body.values !== "object" || Array.isArray(body.values)) throw new Error("values 必须是对象");
      const id = c.req.param("id"); if (runtime.plugins.store.saveProfileConfig(id, c.req.param("profileId"), body.values as Record<string, unknown>)) await runtime.plugins.reload(id); return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id", async c => {
    try {
      const id = c.req.param("id");
      await runtime.plugins.stopPlugin(id);
      await runtime.providerPlugins.onPluginRemoved(id);
      runtime.plugins.store.remove(id);
      router.releaseSessions();
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });

  // ---- 带模型的插件（供应商插件）HTTP 接口 ---------------------------------
  app.get("/api/plugins/:id/providers", async c => {
    try {
      const id = c.req.param("id");
      const load = c.req.query("load") === "1";
      const providers = await runtime.providerPlugins.ensurePluginMetadata(id, load);
      return c.json({ providers, providerHost: runtime.providerPlugins.hostStatus() });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/models/refresh", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => ({})) as { accountId?: unknown };
      const accountId = typeof body.accountId === "string" && body.accountId ? body.accountId : undefined;
      const models = await runtime.providerPlugins.refreshModels(id, providerId, accountId);
      return c.json({ models, plugin: pluginView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  // 插件页：改供应商插件里一个模型的参数（能看图、会推理、上下文窗口、单次最多输出），override 为 null 恢复插件给的
  app.put("/api/plugins/:id/providers/:providerId/model", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => ({})) as Partial<PluginModelOverridePatch>;
      const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
      if (!modelId) return c.json({ error: t("未指定模型。") }, 400);
      const override = body.override && typeof body.override === "object" ? body.override : null;
      await runtime.providerPlugins.setModelOverride(id, c.req.param("providerId"), modelId, override);
      return c.json({ providers: runtime.providerPlugins.pluginProvidersView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/usage", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const accountId = c.req.query("accountId") || undefined;
      const usage = await runtime.providerPlugins.fetchUsage(id, providerId, accountId);
      return c.json(usage);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/accounts/active", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { accountId?: unknown } | null;
      if (typeof body?.accountId !== "string" || !body.accountId) throw new Error("accountId 不能为空");
      await runtime.providerPlugins.setActiveAccount(id, providerId, body.accountId);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/providers/:providerId/accounts/:accountId", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const accountId = c.req.param("accountId");
      await runtime.providerPlugins.removeAccount(id, providerId, accountId);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/prompt", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; inputs?: unknown; validateKey?: unknown; validateValue?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      if (typeof body.validateKey === "string") {
        const error = await runtime.providerPlugins.validatePrompt({
          pluginId: id,
          providerId,
          methodIndex: body.methodIndex,
          key: body.validateKey,
          value: typeof body.validateValue === "string" ? body.validateValue : "",
        });
        return c.json({ error });
      }
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const prompt = await runtime.providerPlugins.nextPrompt({ pluginId: id, providerId, methodIndex: body.methodIndex, inputs });
      return c.json({ prompt });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/api-key", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; key?: unknown; displayName?: unknown; inputs?: unknown; accountId?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const result = await runtime.providerPlugins.signInApiKey({
        pluginId: id,
        providerId,
        methodIndex: body.methodIndex,
        key: typeof body.key === "string" ? body.key : undefined,
        displayName: typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : undefined,
        inputs,
        accountId: typeof body.accountId === "string" && body.accountId ? body.accountId : undefined,
      });
      return c.json({ accountId: result.account.id, models: result.models, ...(result.modelsError ? { modelsError: result.modelsError } : {}), plugin: pluginView(id) });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/start", async c => {
    try {
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      const body = await c.req.json().catch(() => null) as { methodIndex?: unknown; inputs?: unknown; accountId?: unknown } | null;
      if (typeof body?.methodIndex !== "number" || !Number.isInteger(body.methodIndex) || body.methodIndex < 0) throw new Error("methodIndex 无效");
      const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
        ? Object.fromEntries(Object.entries(body.inputs as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
        : {};
      const session = await runtime.providerPlugins.startSignIn({
        pluginId: id,
        providerId,
        methodIndex: body.methodIndex,
        inputs,
        accountId: typeof body.accountId === "string" && body.accountId ? body.accountId : undefined,
      });
      return c.json(session);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/auth/session/:sessionId", c => {
    const session = runtime.providerPlugins.getSignInSession(c.req.param("sessionId"), c.req.param("id"), c.req.param("providerId"));
    if (!session) return c.json({ error: "找不到该登录会话" }, 404);
    return c.json(session);
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/paste", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown; url?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      if (typeof body?.url !== "string" || !body.url.trim()) throw new Error("请粘贴浏览器地址");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      const res = await runtime.providerPlugins.pasteLoopbackCallback(body.sessionId, body.url);
      return c.json(res);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/code", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown; code?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      if (typeof body?.code !== "string" || !body.code.trim()) throw new Error("请输入授权码");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      const session = await runtime.providerPlugins.submitSignInCode(body.sessionId, body.code);
      return c.json(session);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/auth/cancel", async c => {
    try {
      const body = await c.req.json().catch(() => null) as { sessionId?: unknown } | null;
      const id = c.req.param("id");
      const providerId = c.req.param("providerId");
      if (typeof body?.sessionId !== "string" || !body.sessionId) throw new Error("sessionId 不能为空");
      runtime.providerPlugins.assertSignInSession(id, providerId, body.sessionId);
      return c.json(runtime.providerPlugins.cancelSignIn(body.sessionId));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/providers/:providerId/cli", async c => {
    try {
      return c.json(await runtime.providerPlugins.checkCli(c.req.param("id"), c.req.param("providerId")));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/providers/:providerId/cli/install", async c => {
    try {
      return c.json(await runtime.providerPlugins.installCli(c.req.param("id"), c.req.param("providerId")));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/services/:service/oauth", c => {
    try {
      const target = runtime.plugins.oauthTarget(c.req.param("id"), c.req.param("service"));
      const browser = c.req.header("origin") ?? c.req.header("referer") ?? c.req.url;
      const parsed = new URL(browser);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("浏览器地址无效");
      return c.json({ callbackUrl: `${parsed.origin}/api/plugins/oauth/callback`, declared: Object.keys(target.config).length > 0 });
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/services/:service/oauth", async c => {
    try {
      const target = runtime.plugins.oauthTarget(c.req.param("id"), c.req.param("service"));
      const origin = c.req.header("origin");
      if (!origin) throw new Error("缺少浏览器 Origin，无法确定回调地址");
      const parsed = new URL(origin);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) throw new Error("浏览器 Origin 无效");
      const callbackUrl = `${parsed.origin}/api/plugins/oauth/callback`;
      return c.json({ ...(await startPluginOAuth(target, callbackUrl)), callbackUrl });
    } catch (error) {
      const id = c.req.param("id");
      let reason = pluginError(error);
      try { reason = runtime.plugins.redact(id, reason); } catch { /* invalid or missing plugin */ }
      return c.json({ error: reason }, 400);
    }
  });
  app.delete("/api/plugins/:id/services/:service/oauth", async c => {
    try { const id = c.req.param("id"); disconnectPluginOAuth(runtime.plugins.oauthTarget(id, c.req.param("service"))); await runtime.plugins.reload(id); return c.json(pluginView(id)); }
    catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.get("/api/plugins/:id/login/status", async c => {
    try {
      const status = await runtime.plugins.loginStatus(c.req.param("id"), c.req.query("service") || undefined);
      return c.json(status);
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/start", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginStart(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/poll", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginPoll(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.post("/api/plugins/:id/login/logout", async c => {
    try {
      const body = await c.req.json().catch(() => ({})) as { service?: unknown };
      const service = typeof body.service === "string" && body.service ? body.service : undefined;
      return c.json(await runtime.plugins.loginLogout(c.req.param("id"), service));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });
  app.delete("/api/plugins/:id/login-auto", async c => {
    try {
      const id = c.req.param("id");
      const body = await c.req.json().catch(() => ({})) as { host?: unknown; username?: unknown };
      if (typeof body.host !== "string" || typeof body.username !== "string") return c.json({ error: "网站和用户名不能为空" }, 400);
      removeLoginAuto(options.home, id, body.host, body.username);
      return c.json(pluginView(id));
    } catch (error) { return c.json({ error: pluginError(error) }, 400); }
  });

  // 设置 → 模型：引擎注册表里现在能用的聊天模型 + 名单里哪些已经不可用
  app.get("/api/models", async (c) => {
    // 读不出来不能把整页变成 500：目录保留上次成功的列表，原因放进 error 给界面显示
    let models = runtime.models.cached;
    let error = runtime.models.lastError;
    try {
      models = await runtime.models.get();
      error = runtime.models.lastError;
    } catch (cause) {
      models = runtime.models.cached;
      error = describeModelFailure(cause, runtime.settings.settings);
    }
    const roster = runtime.settings.settings.models.roster;
    const view: ModelsView = {
      models: [...models],
      roster: roster.map((entry) => ({ ...entry, ...(runtime.models.find(entry.ref) ? {} : { unavailable: true }) })),
      ...(error ? { error } : {}),
    };
    return c.json(view);
  });

  // 设置 → 服务商 → 模型：存一个模型的自定义思考档（levels 为 null 就恢复默认）
  app.put("/api/models/thinking", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<ModelThinkingPatch>;
    const ref = typeof body.ref === "string" ? body.ref.trim() : "";
    if (!ref) return c.json({ error: "未指定模型。" }, 400);
    // 只给已配置服务商里的模型存：存不到不存在的模型上
    if (!(await runtime.providers.thinkingOf(ref))) {
      return c.json({ error: `模型 ${ref} 不在已配置的服务商里。` }, 400);
    }
    let next;
    try {
      next = runtime.settings.setThinking(ref, body.levels);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    // 存完马上套进引擎（兼容接口的模型配置 / 内置服务商的 modelOverrides），并把模型名单缓存失效
    await runtime.providers.apply();
    const thinking = await runtime.providers.thinkingOf(ref);
    if (!thinking) return c.json({ error: `模型 ${ref} 不在已配置的服务商里。` }, 400);
    return c.json({ settings: next, thinking } satisfies ModelThinkingSaved);
  });

  // 设置 → 消耗：会话文件里的用量和价格表；改单价走 settings.json，price 为 null 恢复默认
  app.get("/api/usage", async (c) => c.json(await runtime.usage.view()));

  app.put("/api/usage/price", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<UsagePricePatch>;
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (!model) return c.json({ error: "未指定模型。" }, 400);
    let next;
    try {
      next = runtime.settings.setUsagePrice(body.revision, model, body.price ?? null);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (!next) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
    return c.json({ settings: next, price: await runtime.usage.priceOf(model) } satisfies UsagePriceSaved);
  });

  // 设置 → 服务商：列表（Key 只报配没配）、引擎自带的服务商目录、整份设置
  app.get("/api/providers", async (c) => {
    try {
      return c.json(await withModelTimeout(t("读取服务商列表"), () => runtime.providers.view()));
    } catch (error) {
      // 引擎起不来时「模型服务」页也要能打开：设置里的服务商照常返回，原因放 error
      return c.json(runtime.providers.fallbackView(describeModelFailure(error, runtime.settings.settings)));
    }
  });

  // 新建或改一个服务商；Key 可选，留空就沿用已存的
  app.put("/api/providers/:id", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const view = await runtime.providers.put(c.req.param("id"), body);
      router.releaseSessions();
      return c.json(view);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 删服务商：Key 一起删，名单里用到它的模型变成不可用
  app.delete("/api/providers/:id", async (c) => {
    let view;
    try {
      view = await runtime.providers.remove(c.req.param("id"));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (!view) return c.json({ error: "服务商不存在" }, 404);
    router.releaseSessions();
    return c.json(view);
  });

  app.post("/api/providers/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      await runtime.providers.testConnection(body);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 从兼容接口拉模型列表：失败也是 200 以外的具体原因
  app.post("/api/providers/discover", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(await runtime.providers.discover(body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 从本机已有的配置导入服务商：只读来源文件，返回里没有 Key 明文
  app.get("/api/providers/import", async (c) => c.json(await runtime.providers.importView()));

  app.post("/api/providers/import", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
    if (!ids.length) return c.json({ error: "请选择要导入的服务商。" }, 400);
    try {
      const view = await runtime.providers.importFromLocal(ids);
      router.releaseSessions();
      return c.json(view);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 设置 → 记忆：提供者 + Lore 连接（Token 只写不读）
  app.get("/api/memory", (c) => c.json(runtime.settings.memory()));

  app.put("/api/memory", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; provider?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    let next;
    try {
      next = runtime.settings.setMemoryProvider(body.revision, body.provider);
    } catch (error) {
      // 选 Lore 但没配好：fail-closed，绝不静默回退到本地记忆
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (!next) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
    // 新会话立即用新提供者：空闲的 Router 释放，在回复的等这一轮跑完再释放
    router.releaseSessions();
    return c.json(next);
  });

  app.get("/api/memory/entries", (c) => {
    const date = c.req.query("date");
    try {
      return c.json(readLocalMemory(runtime.home, date));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/memory/entries", async (c) => {
    const body = await c.req.json().catch(() => null) as { target?: unknown; text?: unknown; dailyDate?: unknown } | null;
    const target = body?.target ?? "long_term";
    if (target !== "long_term" && target !== "scratchpad") return c.json({ error: t("记忆类型无效") }, 400);
    if (typeof body?.text !== "string" || !body.text.trim()) return c.json({ error: t("记忆内容不能为空") }, 400);
    const opts = {
      timezone: runtime.settings.settings.general.timezone,
      dailyDate: typeof body.dailyDate === "string" ? body.dailyDate : c.req.query("date"),
    };
    try {
      return c.json(target === "scratchpad" ? addScratchpadItem(runtime.home, body.text, opts) : addLongTermMemory(runtime.home, body.text, opts));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put("/api/memory/entries/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null) as { target?: unknown; text?: unknown; done?: unknown; dailyDate?: unknown } | null;
    const target = body?.target ?? "long_term";
    if (target !== "long_term" && target !== "scratchpad") return c.json({ error: t("记忆类型无效") }, 400);
    const opts = {
      timezone: runtime.settings.settings.general.timezone,
      dailyDate: typeof body?.dailyDate === "string" ? body.dailyDate : c.req.query("date"),
    };
    try {
      if (target === "long_term") {
        if (typeof body?.text !== "string" || !body.text.trim()) return c.json({ error: t("记忆内容不能为空") }, 400);
        const updated = updateLongTermMemory(runtime.home, id, body.text, opts);
        return updated ? c.json(updated) : c.json({ error: t("记忆条目不存在，可能已被修改") }, 404);
      }
      const hasText = body?.text !== undefined;
      const hasDone = body?.done !== undefined;
      if ((!hasText && !hasDone) || (hasText && typeof body?.text !== "string") || (hasDone && typeof body?.done !== "boolean")) {
        return c.json({ error: t("备忘更新参数无效") }, 400);
      }
      const updated = updateScratchpadItem(runtime.home, id, {
        ...(hasText ? { text: body.text as string } : {}),
        ...(hasDone ? { done: body.done as boolean } : {}),
      }, opts);
      return updated ? c.json(updated) : c.json({ error: t("记忆条目不存在，可能已被修改") }, 404);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/memory/entries/:id", (c) => {
    const id = c.req.param("id");
    const target = c.req.query("target") ?? "long_term";
    const date = c.req.query("date");
    if (target !== "long_term" && target !== "scratchpad" && target !== "daily") return c.json({ error: t("记忆类型无效") }, 400);
    if (target === "daily" && !date) return c.json({ error: t("删除每日记录需要指定日期") }, 400);
    const opts = { timezone: runtime.settings.settings.general.timezone, dailyDate: date };
    try {
      const updated = target === "long_term"
        ? deleteLongTermMemory(runtime.home, id, opts)
        : target === "scratchpad"
          ? deleteScratchpadItem(runtime.home, id, opts)
          : deleteDailyMemory(runtime.home, date!, id);
      return updated ? c.json(updated) : c.json({ error: t("记忆条目不存在，可能已被修改") }, 404);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/memory/scratchpad/clear-done", (c) => {
    const opts = { timezone: runtime.settings.settings.general.timezone, dailyDate: c.req.query("date") };
    try {
      return c.json(clearDoneScratchpad(runtime.home, opts));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/search", (c) => {
    const keys = readSecrets(options.home);
    const modelProviders = runtime.settings.settings.providers;
    return c.json({
      providers: runtime.settings.settings.search.map((p) =>
        p.name === "openai"
          ? { ...p, ...inspectOpenAISearchStatus(p, modelProviders, keys) }
          : { ...p, keyConfigured: Boolean(keys[`search:${p.name}`]) }),
    });
  });

  app.put("/api/search", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { revision?: number; providers?: unknown; keys?: Record<string, unknown> };
    if (typeof body.revision !== "number" || !Array.isArray(body.providers)) return c.json({ error: "联网搜索配置无效。" }, 400);
    const settings = runtime.settings.setSearch(body.revision, body.providers);
    if (!settings) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
    for (const name of SEARCH_PROVIDERS) if (typeof body.keys?.[name] === "string") writeSecret(options.home, `search:${name}`, (body.keys[name] as string).trim());
    router.releaseSessions();
    return c.json(settings);
  });

  app.post("/api/search/test", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: string; baseUrl?: string; apiKey?: string; providerId?: string; model?: string };
    const saved = runtime.settings.settings.search.find((p) => p.name === body.name);
    const provider = saved && {
      ...saved,
      ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl.trim() || undefined } : {}),
      ...(saved.name === "openai" && typeof body.providerId === "string" ? { providerId: body.providerId.trim() || undefined } : {}),
      ...(saved.name === "openai" && typeof body.model === "string" ? { model: body.model.trim() || undefined } : {}),
    };
    if (!provider) return c.json({ ok: false, error: "服务商不存在。" });
    try {
      const overrides = typeof body.apiKey === "string" && body.apiKey.trim() ? { [`search:${provider.name}`]: body.apiKey.trim() } : {};
      const result = await new WebSearch(
        options.home,
        () => [{ ...provider, enabled: true }],
        undefined,
        overrides,
        () => runtime.settings.settings.providers,
      ).search("hob");
      return c.json(result.errors.length ? { ok: false, error: result.errors[0].error } : { ok: true, count: result.results.length });
    } catch (error) { return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  });

  app.get("/api/knowledge/embedding", (c) => c.json({ keyConfigured: Boolean(embeddingKey(options.home)) }));

  app.put("/api/knowledge/embedding", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { revision?: number; embedding?: unknown; apiKey?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    try {
      const previous = embeddingModel(runtime.settings.settings.knowledge?.embedding ?? { source: "off" });
      const settings = runtime.settings.setEmbedding(body.revision, body.embedding);
      if (!settings) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
      const keyChanged = typeof body.apiKey === "string" && Boolean(body.apiKey.trim());
      if (keyChanged) writeSecret(options.home, EMBEDDING_KEY_SECRET, String(body.apiKey).trim());
      // 换模型要全部重算；只换 Key 时向量还能用，只重试之前失败的
      if (previous !== embeddingModel(settings.settings.knowledge?.embedding ?? { source: "off" })) await runtime.knowledge.refreshIndexes(true);
      else if (keyChanged) await runtime.knowledge.reindex();
      return c.json({ settings, keyConfigured: Boolean(embeddingKey(options.home)) });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  app.post("/api/knowledge/embedding/test", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { embedding?: unknown; apiKey?: unknown };
    try {
      const config = body.embedding ? checkEmbeddingSettings(body.embedding) : runtime.settings.settings.knowledge?.embedding ?? { source: "off" };
      const key = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : embeddingKey(options.home);
      const vectors = await embed(config, key, ["知识库连接测试"]);
      return c.json({ ok: true, dims: vectors[0]!.length });
    } catch (error) { return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  });

  // 设置 → 图像生成：接口的 Key 配没配（Key 永不回显）
  app.get("/api/image", (c) => {
    const view: ImageKeyView = { keyConfigured: Boolean(imageKey(options.home)) };
    return c.json(view);
  });

  // 保存图像生成配置；带了新 Key 就写进 secrets.json（留空 = 沿用已保存的）
  app.put("/api/image", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { revision?: number; image?: unknown; apiKey?: unknown };
    if (typeof body.revision !== "number") return c.json({ error: "缺 revision" }, 400);
    let settings;
    try {
      settings = runtime.settings.setImage(body.revision, body.image);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (!settings) return c.json({ error: "设置已在别处修改，已刷新" }, 409);
    if (typeof body.apiKey === "string" && body.apiKey.trim()) {
      writeSecret(options.home, IMAGE_KEY_SECRET, body.apiKey.trim());
    }
    router.releaseSessions();
    const saved: ImageSettingsSaved = { settings, keyConfigured: Boolean(imageKey(options.home)) };
    return c.json(saved);
  });

  // 生成测试图片：真生成一张图（用户点了才发生），失败也是 200，原因原样给页面
  app.post("/api/image/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { image?: unknown; apiKey?: unknown };
    let config;
    try {
      config = body.image ? checkImageSettings(body.image) : runtime.settings.settings.image;
    } catch (error) {
      const failed: ImageTestResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
      return c.json(failed);
    }
    if (!imageConfigured(config)) {
      const failed: ImageTestResult = {
        ok: false,
        error: "尚未配置图像生成：请在「设置 → 图像生成」中选择 OpenAI 兼容接口。",
      };
      return c.json(failed);
    }
    try {
      const path = await generateImage(
        {
          home: options.home,
          dir: join(cacheDir(options.home), "previews"),
          config,
          ...(typeof body.apiKey === "string" && body.apiKey.trim() ? { apiKey: body.apiKey.trim() } : {}),
        },
        { prompt: "一只橘猫，简笔画" },
      );
      const done: ImageTestResult = { ok: true, path };
      return c.json(done);
    } catch (error) {
      const failed: ImageTestResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
      return c.json(failed);
    }
  });

  app.put("/api/memory/lore", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; token?: unknown };
    try {
      saveLoreConnection(options.home, body);
      await testLoreConnection(options.home, {});
      runtime.pi.loreSkillPaths = [];
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    router.releaseSessions();
    return c.json(runtime.settings.memory());
  });

  app.post("/api/memory/lore-test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; token?: unknown };
    return c.json(await testLoreConnection(options.home, body));
  });

  // 从本机已有的 Lore 配置导入（只读来源文件，Token 不回显）
  app.get("/api/memory/lore/import", (c) => c.json(readLocalLore(localLoreHome())));

  app.post("/api/memory/lore/import", async (c) => {
    const local = readLocalLoreConnection(localLoreHome());
    if (!local.view.found || !local.view.baseUrl) return c.json({ error: "未找到可导入的配置。" }, 400);
    try {
      saveLoreConnection(options.home, {
        baseUrl: local.view.baseUrl,
        ...(local.token ? { token: local.token } : {}),
      });
      await testLoreConnection(options.home, {});
      runtime.pi.loreSkillPaths = [];
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    router.releaseSessions();
    return c.json(runtime.settings.memory());
  });

  // 设置 → 通知：推送公开密钥 + 已订阅设备（VAPID 密钥和订阅在 HOB_HOME/system/push.json）
  mountPushRoutes(app, runtime);

  // 页面有没有在前台、正在看哪个对话：只存内存，SSE 断掉就当不可见
  app.post("/api/visibility", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { clientId?: unknown; visible?: unknown; target?: unknown };
    if (typeof body.clientId !== "string" || !body.clientId) return c.json({ error: "缺 clientId" }, 400);
    const target = body.target === undefined ? undefined : typeof body.target === "string" ? body.target : null;
    runtime.push.setVisibility(body.clientId, body.visible === true, target);
    return c.json({ ok: true });
  });

  app.post("/api/password", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { old?: string; new?: string };
    if (!verifyPassword(runtime.config.passwordHash, body.old ?? "")) {
      return c.json({ error: "旧密码不正确" }, 403);
    }
    const next = (body.new ?? "").trim();
    if (next.length < 4) return c.json({ error: "新密码至少 4 位" }, 400);
    runtime.config = setPassword(options.home, runtime.config, next);
    return c.json({ ok: true });
  });

  // 设置 → 关于
  app.get("/api/about", (c) => {
    const update = runtime.update.status();
    const warning = oneDriveWarning(options.home);
    const about: AboutInfo = {
      version: runtime.update.currentVersion,
      home: options.home,
      shell: shellInfo(),
      ...(warning ? { homeWarning: warning } : {}),
      ...(update ? { update } : {}),
    };
    return c.json(about);
  });

  // 任务记录：全部任务，新的在前，可按助手 / 状态筛选
  app.get("/api/jobs", (c) => {
    const assistantId = c.req.query("assistantId");
    const status = c.req.query("status");
    if (status && !JOB_STATUSES.includes(status as JobStatus)) {
      return c.json({ error: `无效的状态：${status}` }, 400);
    }
    const limit = Number(c.req.query("limit") ?? 30);
    const exact = c.req.query("exact") === "1" || c.req.query("exact") === "true";
    return c.json(
      jobs.page({
        ...(assistantId ? { assistantId } : {}),
        ...(c.req.query("groupId") ? { groupId: c.req.query("groupId")! } : {}),
        ...(c.req.query("topicId") ? { topicId: c.req.query("topicId")! } : {}),
        ...(exact ? { exact: true } : {}),
        ...(status ? { status: status as JobStatus } : {}),
        ...(c.req.query("before") ? { before: c.req.query("before")! } : {}),
        ...(Number.isFinite(limit) ? { limit } : {}),
      }),
    );
  });

  // 任务详情：从任务会话推导完整过程
  app.get("/api/jobs/:id/transcript", (c) => {
    const job = store.job(c.req.param("id"));
    if (!job) return c.json({ error: "任务不存在" }, 404);
    return c.json({ job, steps: jobs.transcript(job.id) });
  });

  app.get("/api/assistants/:id/skills", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try { return c.json(listAssistantSkills(options.home, id)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.patch("/api/assistants/:id/skills/:name", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return c.json({ error: "启用状态无效" }, 400);
    try {
      const skill = setAssistantSkillEnabled(options.home, id, c.req.param("name"), body.enabled);
      // 市场装来的技能：账本里的启用状态跟着变（§4.3「停用复用现有 PATCH 接口并同步账本」）
      syncSkillEnabled(runtime, { assistantId: id }, c.req.param("name"), body.enabled);
      bus.emit({ type: "skills", assistantId: id });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/assistants/:id/skills/:name/rollback", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try {
      const skill = rollbackAssistantSkill(options.home, id, c.req.param("name"));
      bus.emit({ type: "skills", assistantId: id });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.delete("/api/assistants/:id/skills/:name", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    try {
      deleteSkill(runtime, id, c.req.param("name"));
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  const formatExportTime = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const timeZone = runtime.settings.settings.general.timezone;
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(date);
    } catch {
      return iso;
    }
  };

  const formatExportDate = (date: Date): string => {
    const timeZone = runtime.settings.settings.general.timezone;
    try {
      return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
    } catch {
      return date.toISOString().slice(0, 10);
    }
  };

  const exportContext = (defaultAssistantName: string) => ({
    defaultAssistantName,
    assistantName: (id: string) => store.assistant(id)?.name,
    formatTime: formatExportTime,
    job: (id: string) => store.job(id),
    approval: (id: string) => store.approval(id),
    card: (id: string) => store.card(id),
    delegation: (id: string) => store.delegation(id),
    draft: (id: string) => store.draft(id),
    topic: (id: string) => store.group(id) ?? store.assistantTopicById(id),
  });

  app.get("/api/assistants/:id/items", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const limit = Number(c.req.query("limit") ?? 50);
    const before = c.req.query("before") ?? undefined;
    const sessionId = c.req.query("sessionId") || undefined;
    // 不带 sessionId 就是默认会话（老客户端照旧）；带了就只翻那一段，未知 404、归档也能翻
    if (sessionId) {
      try {
        return c.json(router.sessionItems(id, sessionId, { ...(before ? { before } : {}), limit }));
      } catch (error) {
        if (error instanceof SessionError) return c.json({ error: error.message, code: error.code }, error.status as 400);
        throw error;
      }
    }
    return c.json(router.items(id, { ...(before ? { before } : {}), limit }));
  });

  app.post("/api/assistants", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "助手信息无效" }, 400);
    const input = body as CreateAssistantBody;
    if (input.topics !== undefined && typeof input.topics !== "boolean") return c.json({ error: "topics 必须是布尔值" }, 400);
    const result = await createAssistant(runtime, input);
    return c.json(result.body as Record<string, unknown>, result.status as 201);
  });

  app.get("/api/assistants/:id/export", (c) => {
    const id = c.req.param("id");
    const assistant = store.assistant(id);
    if (!assistant) return c.json({ error: "助手不存在" }, 404);
    const topicId = c.req.query("topicId") || undefined;
    let topic: import("../../shared/types.ts").AssistantTopic | undefined;
    if (topicId) {
      try {
        topic = runtime.assistantTopics.requireTopic(id, topicId);
      } catch (error) {
        return topicErr(c, error);
      }
    }
    const allItems = router.allItems(id, topic ? { topicId: topic.id } : undefined);
    const messages = itemsToExportMessages(allItems, exportContext(assistant.name));
    const title = topic ? `${assistant.name} · ${topic.name}` : assistant.name;
    const subtitle = topic ? (topic.closeNote || assistant.duty || undefined) : (assistant.duty || undefined);
    const now = new Date();
    const content = formatConversationMarkdown({
      title,
      ...(subtitle ? { subtitle } : {}),
      exportedAt: formatExportTime(now.toISOString()),
      messages,
    });
    const filename = safeExportFilename(title, formatExportDate(now));
    return c.json({ filename, content });
  });

  app.get("/api/assistants/:id/profile", (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    return c.json(router.profile(id));
  });

  // 图片头像：上传、读取、切回内置果冻（见 router-avatars.ts）
  mountAssistantAvatarRoutes(app, runtime);

  // 连接配对：一次性配对码换登录 Cookie（见 router-pair.ts）
  mountPairRoutes(app, runtime, pairing);

  // 安卓客户端分发：版本信息 + 安装包下载（见 router-client.ts）
  mountClientRoutes(app, options.home);

  // 助手 / 群导出为 .hobpack、从文件导入（见 router-hobpack.ts）
  mountHobpackRoutes(app, runtime);

  // 助手与群社区市场：列表 / 详情 / 安装 / 投稿 / 下架（见 router-community.ts）
  mountCommunityRoutes(app, runtime);

  // 助手上下文：看用量 / 手动整理 / 清空（见 router-context.ts）
  mountAssistantContextRoutes(app, runtime);

  // 多会话：列会话 / 新建 / 改名 / 归档 / 翻某一段的历史（见 router-sessions.ts）
  mountSessionRoutes(app, runtime);

  // 数据目录清理：看策略 / 改策略 / dry-run 或真删（见 router-cleanup.ts）
  mountCleanupRoutes(app, runtime);
  // 可再生缓存配额与显式确认清理（见 router-cache.ts）
  mountCacheRoutes(app, runtime);
  // 助手与群的分类（文件夹）：列表 / 新建 / 改名挪位 / 删除（见 router-categories.ts）
  mountCategoryRoutes(app, runtime);

  // 使用统计：知识库命中 / 读取、技能加载，以及清零重新统计（见 router-stats.ts）
  mountStatsRoutes(app, runtime);

  // 任务变更视图：文件清单 / 单文件 patch / 整份 patch（见 router-job-diff.ts）
  mountJobDiffRoutes(app, runtime);

  // 撤销任务改动：预览 / 执行（见 router-job-revert.ts）
  mountJobRevertRoutes(app, runtime);

  // 人格与工作笔记：看 / 改人格、工作笔记与历史版本、回滚（见 router-persona.ts）
  mountAssistantPersonaRoutes(app, runtime);
  // 已归档助手 / 群回收站：列表、恢复和彻底删除
  mountArchiveRoutes(app, runtime);
  // 每日备份与一键恢复（见 router-backups.ts）
  mountBackupRoutes(app, runtime, { restart: options.restart, restartMode: options.restartMode });

  app.post("/api/assistants/:id/messages", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    return sendMessage(c, ["assistant", id], (body) => router.send(id, body, body.sessionId ? { sessionId: body.sessionId } : undefined));
  });

  app.post("/api/assistants/:id/stop", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
    const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
    await router.stop(c.req.param("id"), sessionId ? { sessionId } : undefined);
    return c.json({ ok: true });
  });

  // 上一轮模型调用失败后点「继续」：不重新发用户消息，直接接着那一轮做
  app.post("/api/assistants/:id/continue", async (c) => {
    const id = c.req.param("id");
    if (!store.assistant(id)) return c.json({ error: "助手不存在" }, 404);
    const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
    const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
    try {
      const ok = await router.continueLast(id, sessionId ? { sessionId } : undefined);
      return ok ? c.json({ ok: true }, 202) : c.json({ error: "没有可继续的失败回复" }, 409);
    } catch (error) {
      if (error instanceof SessionError) return c.json({ error: error.message, code: error.code }, error.status as 400);
      throw error;
    }
  });

  app.post("/api/assistants/:id/rewind", async (c) => {
    const body = await c.req.json().catch(() => null) as { beforeItemId?: unknown; place?: unknown } | null;
    if (typeof body?.beforeItemId !== "string" || !body.beforeItemId.trim()) return c.json({ error: "beforeItemId 不能为空" }, 400);
    if (body.place !== undefined && (!body.place || typeof body.place !== "object" || Array.isArray(body.place))) return c.json({ error: "place 无效" }, 400);
    const place = body?.place as Place | undefined;
    if (place?.groupId !== undefined) return c.json({ error: "群会话请使用 /api/groups/:id/rewind" }, 400);
    if (place?.topicId !== undefined && typeof place.topicId !== "string") return c.json({ error: "topicId 无效" }, 400);
    if (place?.sessionId !== undefined && typeof place.sessionId !== "string") return c.json({ error: "sessionId 无效" }, 400);
    const result = await router.rewind(c.req.param("id"), body.beforeItemId, place);
    return result ? c.json(result) : c.json({ error: "条目不存在" }, 404);
  });

  app.post("/api/assistants/:id/read", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { sessionId?: unknown } | null;
    const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
    router.read(c.req.param("id"), sessionId ? { sessionId } : undefined);
    return c.json({ ok: true });
  });

  app.patch("/api/assistants/:id", async (c) => {
    const id = c.req.param("id");
    const assistant = store.assistant(id);
    if (!assistant) return c.json({ error: "助手不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<Assistant> & { rule?: { id?: unknown; text?: unknown } };
    if (isWorkspaceCwdChanged(body.cwd, assistant.primary ? undefined : assistant.cwd)) {
      return c.json({ error: assistant.primary ? PRIMARY_CWD_FORBIDDEN : CWD_IMMUTABLE }, 400);
    }
    if (body.rule !== undefined) {
      const edit = body.rule;
      if (!edit || typeof edit !== "object" || (edit.id !== undefined && (typeof edit.id !== "string" || !edit.id))) return c.json({ error: "规则无效。" }, 400);
      if (typeof edit.text !== "string" || !edit.text.trim() || edit.text.trim().length > 1000) return c.json({ error: "规则内容不能为空或超过 1000 字。" }, 400);
      const rules = store.rules(id);
      const existing = edit.id === undefined ? undefined : rules.find((item) => item.id === edit.id);
      if (edit.id !== undefined && !existing) return c.json({ error: "规则不存在。" }, 404);
      const text = edit.text.trim();
      if (rules.some((item) => item.id !== edit.id && item.text === text)) return c.json({ error: "规则内容已存在。" }, 400);
      const rule = { id: existing?.id ?? newId("r-"), text, changedAt: new Date().toISOString() };
      if (existing) Object.assign(existing, rule);
      else rules.push(rule);
      store.saveRules(id, rules);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule });
    }
    const result = await updateAssistant(runtime, id, body);
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/assistants/:id/topic-mode", async (c) => {
    const result = await enableAssistantTopics(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  const topicErr = (c: { json: (data: unknown, status?: any) => any }, error: unknown) => {
    const status = error instanceof TopicError ? error.status : 500;
    return c.json({ error: error instanceof Error ? error.message : String(error) }, status);
  };

  app.get("/api/assistants/:id/topics", (c) => {
    try {
      return c.json(runtime.assistantTopics.list(c.req.param("id")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown;
      cwd?: unknown;
      text?: unknown;
      quote?: unknown;
      files?: unknown;
    };
    try {
      const result = await runtime.assistantTopics.create(c.req.param("id"), body);
      return c.json(result, 201);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.patch("/api/assistants/:id/topics/:tid", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; cwd?: unknown };
    try {
      const assistant = runtime.assistantTopics.requireAssistant(id);
      const topic = runtime.assistantTopics.requireTopic(id, tid);
      const currentCwd = (!assistant.primary ? assistant.cwd : undefined) ?? topic.cwd;
      if (isWorkspaceCwdChanged(body.cwd, currentCwd)) return c.json({ error: CWD_IMMUTABLE }, 400);
      return c.json(runtime.assistantTopics.rename(id, tid, body.title));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/close", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    try {
      return c.json(await runtime.assistantTopics.close(c.req.param("id"), c.req.param("tid"), body.note));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/reopen", (c) => {
    try {
      return c.json(runtime.assistantTopics.reopen(c.req.param("id"), c.req.param("tid")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.get("/api/assistants/:id/topics/:tid/items", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const limit = Number(c.req.query("limit") ?? 50);
      const before = c.req.query("before") ?? undefined;
      return c.json(router.items(id, { ...(before ? { before } : {}), limit }, { topicId: tid }));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/messages", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      return await sendMessage(c, ["assistant", id, "topic", tid], (body) => router.send(id, body, { topicId: tid }));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/read", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      router.read(id, { topicId: tid });
      return c.json({ ok: true });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/stop", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      await router.stop(id, { topicId: tid });
      return c.json({ ok: true });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/continue", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const ok = await router.continueLast(id, { topicId: tid });
      return ok ? c.json({ ok: true }, 202) : c.json({ error: "没有可继续的失败回复" }, 409);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.get("/api/assistants/:id/topics/:tid/config", async (c) => {
    try {
      return c.json(await runtime.assistantTopics.configView(c.req.param("id"), c.req.param("tid")));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.patch("/api/assistants/:id/topics/:tid/config", async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      return c.json(await runtime.assistantTopics.updateConfig(c.req.param("id"), c.req.param("tid"), body));
    } catch (error) {
      return topicErr(c, error);
    }
  });

  const validateTopicRuleBody = (
    body: unknown,
  ): { text: string } | { error: string } => {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "规则无效。" };
    const raw = body as { text?: unknown };
    if (raw.text === undefined) return { error: "规则无效。" };
    if (typeof raw.text !== "string" || !raw.text.trim() || raw.text.trim().length > 1000) {
      return { error: "规则内容不能为空或超过 1000 字。" };
    }
    return { text: raw.text.trim() };
  };

  app.post("/api/assistants/:id/topics/:tid/rules", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const parsed = validateTopicRuleBody(await c.req.json().catch(() => null));
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      if (store.topicRules(id, tid).some((item) => item.text === parsed.text)) {
        return c.json({ error: "规则内容已存在。" }, 400);
      }
      const rule = setTopicRule(store.assistantTopicConfigHost(id, tid), { text: parsed.text });
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule }, 201);
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.put("/api/assistants/:id/topics/:tid/rules/:rid", async (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      const parsed = validateTopicRuleBody(await c.req.json().catch(() => null));
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      const rules = store.topicRules(id, tid);
      const existing = rules.find((item) => item.id === rid);
      if (!existing) return c.json({ error: "规则不存在。" }, 404);
      if (rules.some((item) => item.id !== rid && item.text === parsed.text)) {
        return c.json({ error: "规则内容已存在。" }, 400);
      }
      const rule = setTopicRule(store.assistantTopicConfigHost(id, tid), { id: rid, text: parsed.text });
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true, rule });
    } catch (error) {
      return topicErr(c, error);
    }
  });

  app.delete("/api/assistants/:id/topics/:tid/rules/:rid", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      deleteTopicRule(store.assistantTopicConfigHost(id, tid), rid);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof TopicError) return topicErr(c, error);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.post("/api/assistants/:id/topics/:tid/rules/:rid/reset", (c) => {
    const id = c.req.param("id");
    const tid = c.req.param("tid");
    const rid = c.req.param("rid");
    try {
      runtime.assistantTopics.requireTopic(id, tid);
      resetTopicRule(store.assistantTopicConfigHost(id, tid), rid);
      bus.emit({ type: "profile", assistantId: id });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof TopicError) return topicErr(c, error);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  // 归档助手：档案、对话、规则和定时进归档，助手从列表移除
  app.post("/api/assistants/:id/archive", async (c) => {
    const result = await archiveAssistant(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.get("/api/groups/:id/skills", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try { return c.json(listSkills(groupSkillsDir(options.home, group.parentId ?? group.id))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.patch("/api/groups/:id/skills/:name", async (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return c.json({ error: "启用状态无效" }, 400);
    try {
      const skill = setSkillEnabled(groupSkillsDir(options.home, group.parentId ?? group.id), c.req.param("name"), body.enabled);
      syncSkillEnabled(runtime, { groupId: group.parentId ?? group.id }, c.req.param("name"), body.enabled);
      bus.emit({ type: "skills", assistantId: group.ownerId });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.post("/api/groups/:id/skills/:name/rollback", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try {
      const skill = rollbackSkill(groupSkillsDir(options.home, group.parentId ?? group.id), c.req.param("name"));
      bus.emit({ type: "skills", assistantId: group.ownerId });
      return c.json(skill);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });
  app.delete("/api/groups/:id/skills/:name", (c) => {
    const group = store.group(c.req.param("id"));
    if (!group) return c.json({ error: "群不存在" }, 404);
    try {
      const name = c.req.param("name");
      if (!listSkills(groupSkillsDir(options.home, group.parentId ?? group.id)).some((skill) => skill.name === name)) throw new Error("技能不存在");
      deleteSkill(runtime, group.ownerId, name, undefined, group.id, true);
      return c.json({ ok: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  });

  // ---------- 群 ----------
  app.get("/api/groups", (c) => c.json(runtime.groups.list()));

  app.post("/api/groups", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(runtime.groups.create(body), 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/groups/:id/profile", async (c) => {
    const selected = store.group(c.req.param("id"));
    if (!selected) return c.json({ error: "群不存在" }, 404);
    const parent = selected.parentId ? store.group(selected.parentId)! : selected;
    const isTopic = Boolean(selected.parentId);
    const overrides = isTopic ? (selected.overrides ?? {}) : undefined;
    await runtime.models.get();
    const settings = runtime.settings.settings.models;
    const memberModels = Object.fromEntries(parent.members.flatMap((id) => {
      const assistant = store.assistant(id);
      if (!assistant) return [];
      return [[id, {
        conversation: groupModelPick(assistant, parent, runtime.models, settings, "conversation", overrides),
        work: groupModelPick(assistant, parent, runtime.models, settings, "work", overrides),
      }]];
    }));
    const hiddenRules = isTopic ? topicHiddenRules(store.groupParentRules(parent.id), store.groupRuleOverrides(selected.id)) : [];
    const replyMode = {
      value: selected.replyMode ?? ("owner" as const),
      source: isTopic && selected.overrides?.replyMode !== undefined ? ("topic" as const) : ("group" as const),
    };
    const models = {
      conversation: groupDefaultModelPick(parent, overrides, runtime.models, settings, "conversation"),
      work: groupDefaultModelPick(parent, overrides, runtime.models, settings, "work"),
    };
    return c.json({
      group: runtime.categories.normalize(selected, "group"),
      rules: store.groupRules(selected.id),
      hiddenRules,
      replyMode,
      models,
      memberModels,
    });
  });

  app.delete("/api/groups/:id/rules/:rid", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const rid = c.req.param("rid");
    if (group.parentId) {
      try {
        deleteTopicRule(store.groupTopicConfigHost(id), rid);
        return c.json({ ok: true });
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
      }
    }
    const rules = store.groupParentRules(id);
    const kept = rules.filter((rule) => rule.id !== rid);
    if (kept.length === rules.length) return c.json({ error: "规则不存在。" }, 404);
    store.saveGroupRules(id, kept);
    return c.json({ ok: true });
  });

  app.post("/api/groups/:id/rules/:rid/reset", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    if (!group.parentId) return c.json({ error: "只有话题可以恢复跟随规则。" }, 400);
    try {
      resetTopicRule(store.groupTopicConfigHost(id), c.req.param("rid"));
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.patch("/api/groups/:id", async (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const currentCwd = group.parentId ? (store.group(group.parentId)?.cwd ?? group.cwd) : group.cwd;
    if (isWorkspaceCwdChanged(body.cwd, currentCwd)) {
      return c.json({ error: CWD_IMMUTABLE }, 400);
    }
    if (body.rule !== undefined) {
      const edit = body.rule as { id?: unknown; text?: unknown };
      if (!edit || typeof edit !== "object" || (edit.id !== undefined && (typeof edit.id !== "string" || !edit.id))) return c.json({ error: "规则无效。" }, 400);
      if (typeof edit.text !== "string" || !edit.text.trim() || edit.text.trim().length > 1000) return c.json({ error: "规则内容不能为空或超过 1000 字。" }, 400);
      const rules = store.groupRules(id);
      const existing = edit.id === undefined ? undefined : rules.find((item) => item.id === edit.id);
      if (edit.id !== undefined && !existing) return c.json({ error: "规则不存在。" }, 404);
      const text = edit.text.trim();
      if (rules.some((item) => item.id !== edit.id && item.text === text)) return c.json({ error: "规则内容已存在。" }, 400);
      if (group.parentId) {
        const rule = setTopicRule(store.groupTopicConfigHost(id), {
          ...(edit.id !== undefined ? { id: edit.id as string } : {}),
          text,
        });
        return c.json({ ok: true, rule });
      }
      const parentRules = store.groupParentRules(id);
      const existingParent = edit.id === undefined ? undefined : parentRules.find((item) => item.id === edit.id);
      const rule = { id: existingParent?.id ?? newId("r-"), text, changedAt: new Date().toISOString() };
      if (existingParent) Object.assign(existingParent, rule);
      else parentRules.push(rule);
      store.saveGroupRules(id, parentRules);
      return c.json({ ok: true, rule });
    }
    try {
      if (body.models !== undefined) {
        const { models, ...rest } = body;
        await runtime.groups.updateModels(id, models);
        if (Object.keys(rest).length) return c.json(runtime.categories.normalize(runtime.groups.update(id, rest), "group"));
        return c.json(runtime.categories.normalize(store.group(id)!, "group"));
      }
      return c.json(runtime.categories.normalize(runtime.groups.update(id, body), "group"));
    } catch (error) {
      if (error instanceof CategoryError) return c.json({ error: error.message, code: error.code }, error.status as 400);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch("/api/groups/:id/members/:assistantId/models", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      return c.json(await runtime.groups.updateMemberModels(id, c.req.param("assistantId"), body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/archive", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      await runtime.groups.archive(id);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    return c.json({ ok: true });
  });

  // 用户开一个话题：话题是挂在群下面的群，综合里落一张话题卡
  app.post("/api/groups/:id/topics", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { title?: unknown; cwd?: unknown };
    try {
      return c.json(runtime.groups.createTopic(id, body.title, "user", body.cwd !== undefined ? { cwd: body.cwd } : undefined), 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 用户关闭话题：记录关闭结论；正在跑的回合和任务不停
  app.post("/api/groups/:id/close", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    try {
      return c.json(runtime.groups.closeByUser(id, body.note));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/reopen", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      return c.json(runtime.groups.reopen(id));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/api/groups/:id/items", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const limit = Number(c.req.query("limit") ?? 50);
    const before = c.req.query("before") ?? undefined;
    return c.json(runtime.groups.items(id, { ...(before ? { before } : {}), limit }));
  });

  app.get("/api/groups/:id/export", (c) => {
    const id = c.req.param("id");
    const group = store.group(id);
    if (!group) return c.json({ error: "群不存在" }, 404);
    const parent = group.parentId ? store.group(group.parentId) : undefined;
    const ownerName = store.assistant(group.ownerId)?.name ?? group.ownerId;
    const messages = itemsToExportMessages(runtime.groups.timeline(id), exportContext(ownerName));
    const title = parent ? `${parent.name} · ${group.name}` : group.name;
    const subtitle = parent ? (group.closeNote || parent.purpose || undefined) : (group.purpose || undefined);
    const now = new Date();
    const content = formatConversationMarkdown({
      title,
      ...(subtitle ? { subtitle } : {}),
      exportedAt: formatExportTime(now.toISOString()),
      messages,
    });
    const filename = safeExportFilename(title, formatExportDate(now));
    return c.json({ filename, content });
  });

  app.get("/api/groups/:id/artifacts", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    return c.json({ artifacts: listGroupArtifacts(runtime.home, id) });
  });

  app.get("/api/groups/:id/artifacts/:name", (c) => {
    const { id, name } = c.req.param();
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      const artifact = readGroupArtifact(runtime.home, id, name);
      return artifact ? c.json({ artifact }) : c.json({ error: t("文档不存在") }, 404);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.put("/api/groups/:id/artifacts/:name", async (c) => {
    const { id, name } = c.req.param();
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = await c.req.json().catch(() => undefined) as { title?: unknown; content?: unknown; expectedVersion?: unknown } | undefined;
    if (typeof body?.content !== "string") return c.json({ error: t("文档内容必须是字符串") }, 400);
    const expectedVersion = typeof body.expectedVersion === "number" && Number.isSafeInteger(body.expectedVersion) ? body.expectedVersion : undefined;
    try {
      const artifact = writeGroupArtifact(runtime.home, id, {
        name,
        title: typeof body.title === "string" ? body.title : undefined,
        content: body.content,
        updatedBy: "user",
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      bus.emit({ type: "group-artifacts", groupId: id });
      runtime.groups.publish(id);
      return c.json({ artifact });
    } catch (error) {
      if (error instanceof ArtifactConflictError) return c.json({ error: error.message, currentVersion: error.currentVersion }, 409);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.delete("/api/groups/:id/artifacts/:name", (c) => {
    const { id, name } = c.req.param();
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      if (!deleteGroupArtifact(runtime.home, id, name)) return c.json({ error: t("文档不存在") }, 404);
      bus.emit({ type: "group-artifacts", groupId: id });
      runtime.groups.publish(id);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/messages", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    try {
      return await sendMessage(c, ["group", id], (body) => runtime.groups.send(id, body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/read", (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    runtime.groups.read(id);
    return c.json({ ok: true });
  });

  app.post("/api/groups/:id/stop", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    await runtime.groups.stop(id);
    return c.json({ ok: true });
  });

  app.post("/api/groups/:id/members/:aid/continue", async (c) => {
    const gid = c.req.param("id");
    if (!store.group(gid)) return c.json({ error: "群不存在" }, 404);
    try {
      const ok = await runtime.groups.continueMember(gid, c.req.param("aid"));
      return ok ? c.json({ ok: true }, 202) : c.json({ error: "没有可继续的失败回复" }, 409);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/queue", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { action?: unknown };
    if (body.action !== "resume" && body.action !== "discard") {
      return c.json({ error: "action 必须是 resume 或 discard" }, 400);
    }
    try {
      const applied = body.action === "resume"
        ? await runtime.groups.resumeQueue(id)
        : await runtime.groups.discardQueue(id);
      return c.json({ ok: true, applied });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/groups/:id/rewind", async (c) => {
    const id = c.req.param("id");
    if (!store.group(id)) return c.json({ error: "群不存在" }, 404);
    const body = await c.req.json().catch(() => null) as { beforeItemId?: unknown } | null;
    if (typeof body?.beforeItemId !== "string" || !body.beforeItemId.trim()) return c.json({ error: "beforeItemId 不能为空" }, 400);
    const result = await runtime.groups.rewind(id, body.beforeItemId);
    return result ? c.json(result) : c.json({ error: "条目不存在" }, 404);
  });

  app.delete("/api/assistants/:id/rules/:rid", (c) => {
    const id = c.req.param("id");
    const rules = store.rules(id).filter((rule) => rule.id !== c.req.param("rid"));
    store.saveRules(id, rules);
    bus.emit({ type: "profile", assistantId: id });
    return c.json({ ok: true });
  });

  app.post("/api/delegations/:id/retry", async (c) => {
    const record = store.delegation(c.req.param("id"));
    if (!record) return c.json({ error: "委派不存在" }, 404);
    if (record.status !== "interrupted") return c.json({ error: "只有已中断的委派可以重新转交" }, 400);
    try {
      return c.json({ delegation: await runtime.delegations.retry(record) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/approvals/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as AnswerApprovalBody;
    // 多问题卡只带 answers（没写补充说明）也算答了；登录卡的「我自己登录」单独一个标记
    if (body.key === undefined && body.text === undefined && body.candidateId === undefined && body.folder === undefined && !body.self && !body.answers?.length) return c.json({ error: "缺答案：key、text、answers 至少给一个" }, 400);
    const result = await answerApproval(runtime, c.req.param("id"), {
      ...(body.key !== undefined ? { key: body.key } : {}),
      ...(body.candidateId !== undefined ? { candidateId: body.candidateId } : {}),
      ...(body.folder !== undefined ? { folder: body.folder } : {}),
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.answers?.length ? { answers: body.answers } : {}),
      ...(body.self ? { self: true } : {}),
      ...(typeof body.username === "string" ? { username: body.username } : {}),
      ...(typeof body.password === "string" ? { password: body.password } : {}),
      ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
    });
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/cards/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as CardActionRequest;
    const result = await answerCard(runtime, c.req.param("id"), body);
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/drafts/:id/create", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { topics?: unknown };
    const result = await createFromDraft(
      runtime,
      c.req.param("id"),
      typeof body.topics === "boolean" ? { topics: body.topics } : undefined,
    );
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/drafts/:id/dismiss", (c) => {
    const result = dismissDraft(runtime, c.req.param("id"));
    return c.json(result.body as Record<string, unknown>, result.status as 200);
  });

  app.post("/api/routines", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      assistantId?: string;
      groupId?: string;
      topicId?: string;
      active?: boolean;
      name?: string;
      instruction?: string;
      schedules?: string[];
      check?: RoutineCheck;
      once?: boolean;
    };
    if ((!body.assistantId && !body.groupId) || !body.name || !body.instruction || !body.schedules?.length) {
      return c.json({ error: "缺字段：assistantId、name、instruction、schedules" }, 400);
    }
    try {
      const routine = routines.create({
        assistantId: body.assistantId ?? "",
        ...(body.groupId ? { groupId: body.groupId } : {}),
        ...(body.topicId !== undefined ? { topicId: body.topicId } : {}),
        name: body.name,
        instruction: body.instruction,
        // 界面上建的：「要做的事」是用户自己写的，也没有助手转述时那一轮的原话
        instructionBy: "user",
        schedules: body.schedules,
        ...(body.active !== undefined ? { active: body.active } : {}),
        ...(body.check ? { check: body.check } : {}),
        ...(body.once ? { once: true } : {}),
      });
      return c.json({ routine });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.patch("/api/routines/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      assistantId?: string;
      groupId?: string;
      name?: string;
      instruction?: string;
      schedules?: string[];
      active?: boolean;
      check?: RoutineCheck | null;
      once?: boolean;
    };
    try {
      const id = c.req.param("id");
      const found = store.routine(id);
      // 界面常常整张表单一起提交：内容没变的不算用户改了它
      const changed = typeof body.instruction === "string" && body.instruction !== found?.instruction;
      const { instructionBy: _ignoredBy, userWords: _ignoredWords, skill: _ignoredSkill, ...patch } = body as typeof body & { instructionBy?: unknown; userWords?: unknown; skill?: unknown };
      const routine = routines.update(id, {
        ...patch,
        ...(changed ? { instructionBy: "user" } : {}),
      });
      return c.json({ routine });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.delete("/api/routines/:id", (c) => {
    try {
      routines.remove(c.req.param("id"));
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
    }
  });

  app.post("/api/routines/:id/run", async (c) => {
    try {
      const result = await routines.runNow(c.req.param("id"));
      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, message.includes("不存在") ? 404 : 400);
    }
  });

  app.post("/api/jobs/:id/sediment", (c) => {
    const id = c.req.param("id");
    if (!store.job(id)) return c.json({ error: "任务不存在" }, 404);
    try { jobs.startSediment(id); return c.json({ ok: true }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  });

  app.post("/api/jobs/:id/reply", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: string };
    if (!body.text?.trim()) return c.json({ error: "消息是空的" }, 400);
    try {
      await jobs.reply(c.req.param("id"), body.text.trim(), "user");
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.post("/api/jobs/:id/resume", async (c) => {
    const id = c.req.param("id");
    if (!store.job(id)) return c.json({ error: "任务不存在" }, 404);
    try {
      const { text } = await optionalJobOptions(c.req.raw);
      if (text !== undefined && typeof text !== "string") return c.json({ error: "恢复说明必须是文字。" }, 400);
      return c.json({ job: await jobs.resume(id, text) }, 202);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/api/jobs/:id/worktree/cleanup", async (c) => {
    const id = c.req.param("id");
    if (!store.job(id)) return c.json({ error: "任务不存在" }, 404);
    try {
      const { force } = await optionalJobOptions(c.req.raw);
      if (force !== undefined && typeof force !== "boolean") return c.json({ error: "force 必须是布尔值。" }, 400);
      return c.json({ job: await jobs.cleanupWorktree(id, force) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, error instanceof DirtyWorktreeError ? 409 : 400);
    }
  });

  app.post("/api/jobs/:id/stop", async (c) => {
    await jobs.stop(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/knowledge", async (c) => {
    const limit = Number(c.req.query("limit"));
    const exact = c.req.query("exact") === "1" || c.req.query("exact") === "true";
    return c.json(await runtime.knowledge.list({ origin: c.req.query("origin"), collection: c.req.query("collection"), kind: c.req.query("kind"), assistantId: c.req.query("assistantId"), groupId: c.req.query("groupId"), ...(c.req.query("topicId") ? { topicId: c.req.query("topicId")! } : {}), ...(exact ? { exact: true } : {}), q: c.req.query("q"), before: c.req.query("before"), ...(Number.isFinite(limit) && limit > 0 ? { limit: Math.floor(limit) } : {}) }));
  });

  // 库里写的群 / 助手 id 必须真的存在：写错了别默默存进去
  const collectionRefsMissing = (runtime: HobRuntime, patch: KnowledgeCollectionPatch): string | undefined => {
    const missingGroup = patch.groups?.find((id) => !store.group(id));
    if (missingGroup) return `群不存在：${missingGroup}`;
    const missingAssistant = patch.assistants?.find((id) => !store.assistant(id));
    if (missingAssistant) return `助手不存在：${missingAssistant}`;
    return undefined;
  };

  app.post("/api/knowledge/collections", async (c) => {
    const parsed = parseCollectionPatch(await c.req.json().catch(() => ({})));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const { patch } = parsed;
    if (!patch.name) return c.json({ error: "名称不能为空" }, 400);
    const missing = collectionRefsMissing(runtime, patch);
    if (missing) return c.json({ error: missing }, 400);
    const collection = await runtime.knowledge.createCollection({
      name: patch.name,
      ...(patch.description ? { description: patch.description } : {}),
      ...(patch.domain ? { domain: patch.domain } : {}),
      ...(patch.scope ? { scope: patch.scope } : {}),
      ...(patch.groups ? { groups: patch.groups } : {}),
      ...(patch.assistants ? { assistants: patch.assistants } : {}),
    });
    return c.json({ collection: { ...collection, count: 0 } });
  });

  app.patch("/api/knowledge/collections/:id", async (c) => {
    const parsed = parseCollectionPatch(await c.req.json().catch(() => ({})));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const { patch } = parsed;
    const missing = collectionRefsMissing(runtime, patch);
    if (missing) return c.json({ error: missing }, 400);
    const collection = await runtime.knowledge.updateCollection(c.req.param("id"), patch);
    if (!collection) return c.json({ error: "知识库不存在" }, 404);
    const count = (await runtime.knowledge.list()).collections.find((item) => item.id === collection.id)?.count ?? 0;
    return c.json({ collection: { ...collection, count } });
  });

  app.delete("/api/knowledge/collections/:id", async (c) => {
    const deleted = await runtime.knowledge.deleteCollection(c.req.param("id"));
    if (deleted === undefined) return c.json({ error: "知识库不存在" }, 404);
    return c.json({ deleted });
  });

  app.get("/api/knowledge/entries/:id", async (c) => {
    const raw = c.req.query("chunk");
    if (raw !== undefined && !/^\d+$/.test(raw)) return c.json({ error: "段号无效" }, 400);
    const view = await runtime.knowledge.entry(c.req.param("id"), raw === undefined ? undefined : Number(raw));
    // 打开整个条目算一次完整读取；只看某一段（chunk）不算
    if (view && raw === undefined) runtime.knowledge.noteRead(view.entry.id);
    return view ? c.json(view) : c.json({ error: "条目不存在" }, 404);
  });

  app.post("/api/knowledge/entries/:id/restore", async (c) => {
    const denied = writeGuard(c, { header: KNOWLEDGE_WRITE_HEADER, value: KNOWLEDGE_WRITE_HEADER_VALUE, code: "KNOWLEDGE_FORBIDDEN", missingMessage: "知识库写入请求标记缺失。", originMessage: "知识库写入来源不对，请求被拒绝。" });
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({})) as { hash?: unknown };
    if (typeof body.hash !== "string" || !/^[a-f0-9]{64}$/i.test(body.hash)) return c.json({ error: "历史版本哈希无效" }, 400);
    try {
      const entry = await runtime.knowledge.restoreEntry(c.req.param("id"), body.hash.toLowerCase());
      return entry ? c.json({ entry }) : c.json({ error: "条目不存在" }, 404);
    } catch (error) {
      if (error instanceof Error && (error.message === "历史版本不存在" || error.message === "历史版本正文路径无效")) return c.json({ error: error.message }, 400);
      if (error instanceof Error && (error.message === "历史版本正文校验失败" || error.message === "历史版本正文不存在")) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  app.post("/api/knowledge/collections/:id/reindex", async (c) => {
    return await runtime.knowledge.reindex(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "知识库不存在" }, 404);
  });

  app.patch("/api/knowledge/entries/:id", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: unknown; collections?: unknown };
    if ((body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) || (body.collections !== undefined && (!Array.isArray(body.collections) || !body.collections.every((id) => typeof id === "string")))) return c.json({ error: "条目参数无效" }, 400);
    try {
      const entry = await runtime.knowledge.updateEntry(c.req.param("id"), { ...(typeof body.name === "string" ? { name: body.name.trim() } : {}), ...(Array.isArray(body.collections) ? { collections: body.collections as string[] } : {}) });
      return entry ? c.json({ entry }) : c.json({ error: "条目不存在" }, 404);
    } catch (error) {
      if (error instanceof Error && error.message === "知识库不存在") return c.json({ error: error.message }, 404);
      throw error;
    }
  });

  app.delete("/api/knowledge/entries/:id", async (c) => {
    return await runtime.knowledge.deleteEntry(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "条目不存在" }, 404);
  });

  app.post("/api/knowledge/upload", async (c) => {
    const collectionId = c.req.query("collection");
    if (!collectionId || !(await runtime.knowledge.list()).collections.some((item) => item.id === collectionId)) return c.json({ error: "知识库不存在" }, 404);
    const body = await c.req.parseBody({ all: true });
    const files = Object.values(body).flatMap((value) => Array.isArray(value) ? value : [value]).filter((value): value is File => value instanceof File);
    if (!files.length) return c.json({ error: "没有收到文件" }, 400);
    if (files.some((file) => file.size > 100 * 1024 * 1024)) return c.json({ error: "文件超过 100 MB" }, 400);
    const dir = join(options.home, "knowledge", "incoming");
    mkdirSync(dir, { recursive: true });
    const entries = [];
    for (const file of files) {
      const name = file.name.replace(/[/\\\\]/g, "_") || "file";
      const path = join(dir, `${newId("u-")}-${name}`);
      try {
        writeFileSync(path, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
        const entry = await runtime.knowledge.upload({ path, name }, collectionId);
        if (entry) entries.push(entry);
      } catch (error) {
        if (error instanceof Error && error.message === "知识库不存在") return c.json({ error: error.message }, 404);
        throw error;
      } finally { rmSync(path, { force: true }); }
    }
    return c.json({ entries });
  });

  app.post("/api/uploads", async (c) => {
    const groupId = (c.req.query("groupId") ?? "").trim();
    const assistantId = (c.req.query("assistantId") ?? "").trim();
    let uploads: string;
    if (groupId) {
      if (!store.group(groupId)) return c.json({ error: `群不存在：${groupId}` }, 404);
      uploads = store.groupFiles(groupId, "uploads");
    } else {
      if (!assistantId) return c.json({ error: "缺少 assistantId 或 groupId：上传的文件要放在某个助手或群的目录下" }, 400);
      if (!store.assistant(assistantId)) return c.json({ error: `助手不存在：${assistantId}` }, 404);
      uploads = assistantFilesDir(options.home, assistantId, "uploads");
    }
    const body = await c.req.parseBody({ all: true });
    mkdirSync(uploads, { recursive: true });
    const saved: { path: string; name: string }[] = [];
    const values = Object.values(body).flatMap((value) => (Array.isArray(value) ? value : [value]));
    for (const value of values) {
      if (!(value instanceof File)) continue;
      const safeName = value.name.replace(/[/\\]/g, "_") || "file";
      const path = join(uploads, `${newId("u-")}-${safeName}`);
      writeFileSync(path, Buffer.from(await value.arrayBuffer()));
      saved.push({ path, name: safeName });
    }
    if (!saved.length) return c.json({ error: "没有收到文件" }, 400);
    return c.json({ files: saved.map((item) => item.path), file: saved[0] });
  });

  app.get("/api/files", async (c) => {
    const requested = c.req.query("path");
    const lookup = requested ? lookupFile(options.home, requested, workDirs()) : null;
    const nosniff = { "x-content-type-options": "nosniff" };
    if (!lookup) return c.json({ error: "缺 path" }, 400, nosniff);
    if (!lookup.ok) return c.json({ error: lookup.error }, lookup.status, nosniff);
    const { info } = lookup;
    // 能跑脚本的类型（html / svg / xml）：默认当附件下载，只有预览面板带 ?inline=1 才内联，并且始终加 sandbox CSP
    const scriptable = info.kind === "html" || info.kind === "svg" || info.kind === "xml";
    // 代码/纯文本按扩展名只有 octet-stream，不带 charset 会被浏览器当 latin1 解码，中文变乱码
    const mime = info.text && !info.mime.includes("charset") ? `${info.mime}; charset=utf-8` : info.mime;
    const headers: Record<string, string> = { ...nosniff, "content-type": mime };
    // 所有类型都带 content-disposition：不带的话浏览器按 URL 末段存成「file」、丢了扩展名，手机端尤其明显
    const asciiName = info.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const inline = scriptable && c.req.query("inline") === "1";
    headers["content-disposition"] = `${inline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(info.name)}`;
    if (scriptable) {
      headers["content-security-policy"] = info.kind === "html"
        ? info.page && c.req.query("inline") === "1" ? "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox" : "sandbox allow-scripts"
        : "sandbox";
    }
    // 对话里的图片只要缩略图（?thumb=1）；缩不了 / 不值得缩就给原图
    if (c.req.query("thumb") === "1" && info.kind === "image") {
      const thumb = await thumbnail(options.home, info, runtime.settings.settings.general.cacheMaxSizeMiB);
      if (thumb) return c.body(new Uint8Array(thumb.data), 200, { ...nosniff, "content-type": thumb.mime, "cache-control": "private, max-age=604800" });
    }
    // 文本只拉 1 MB：预览面板对超大文件只显示前 1 MB，剩下的走下载
    const whole = readFileSync(info.path);
    const body = info.text && c.req.query("truncate") === "1" ? whole.subarray(0, MAX_TEXT_BYTES) : whole;
    return c.body(new Uint8Array(body), 200, headers);
  });

  // 预览面板要的元数据：大小、修改时间、类型、是不是文本
  app.get("/api/files/meta", (c) => {
    const requested = c.req.query("path");
    if (!requested) return c.json({ error: "缺 path" }, 400);
    const lookup = lookupFile(options.home, requested, workDirs());
    if (!lookup.ok) return c.json({ error: lookup.error }, lookup.status);
    const { info } = lookup;
    const meta: FileMeta = {
      path: info.path,
      name: info.name,
      size: info.size,
      modifiedAt: info.modifiedAt,
      mime: info.mime,
      kind: info.kind,
      text: info.text,
      ...(info.page ? { page: true } : {}),
    };
    return c.json(meta);
  });

  // 任务工作目录，一次只列一层。
  app.get("/api/jobs/:id/files", (c) => {
    const job = store.job(c.req.param("id"));
    if (!job) return c.json({ error: "任务不存在" }, 404);
    try {
      return c.json(listJobFiles(job.cwd ?? store.workDir(job.id), c.req.query("path")));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "无法读取工作目录" }, 400);
    }
  });

  app.get("/api/events", (c) => {
    // 页面在连接上带自己的 clientId：连接断了就把这台设备的可见性清掉
    const clientId = c.req.query("clientId") ?? "";
    return streamSSE(c, async (stream) => {
      await stream.write(": ok\n\n");
      const detach = runtime.push.attachClient(clientId);
      const unsubscribe = bus.subscribe((event: HobEvent) => {
        void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => undefined);
      });
      const heartbeat = setInterval(() => {
        void stream.write(": ping\n\n").catch(() => undefined);
      }, 25_000);
      heartbeat.unref?.();
      try {
        await new Promise<void>((resolveDone) => {
          c.req.raw.signal.addEventListener("abort", () => resolveDone());
        });
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
        detach();
      }
    });
  });

  const webDir = options.webDir;
  if (webDir && existsSync(join(webDir, "index.html"))) {
    // 入口页和 Service Worker 禁止启发式缓存，避免升级后客户端仍从磁盘缓存读旧版前端；
    // 带内容哈希的构建产物可以长期不可变缓存。
    app.use("*", async (c, next) => {
      await next();
      if ((c.req.method !== "GET" && c.req.method !== "HEAD") || !c.res.ok) return;
      if (c.req.path.startsWith("/api/") || c.res.headers.has("Cache-Control")) return;
      const contentType = c.res.headers.get("Content-Type") ?? "";
      if (c.req.path === "/sw.js" || contentType.startsWith("text/html")) {
        c.res.headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      } else if (c.req.path.startsWith("/assets/")) {
        c.res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
      }
    });
    // iOS 添加到主屏幕时还会去根目录要 /apple-touch-icon(-180x180)(-precomposed).png，一律给同一张
    app.get("/:icon{apple-touch-icon.*\\.png}", serveStatic({ path: join(webDir, "icons/apple-touch-icon-180.png") }));
    app.use("*", serveStatic({ root: webDir }));
    // 带扩展名的路径找不到就是 404：/favicon.ico、/apple-touch-icon.png 这类请求拿到网页会被当成坏图标
    app.get("*", async (c, next) => (/\.[a-z0-9]+$/i.test(c.req.path) ? c.notFound() : next()));
    app.get("*", serveStatic({ path: join(webDir, "index.html") }));
  } else {
    app.get("/", (c) => c.text("Hob 服务端正在运行。前端尚未构建：请执行 npm run build。"));
  }

  return app;
}
