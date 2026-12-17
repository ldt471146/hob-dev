// 真实客户端：REST 路由见 docs/architecture.md，事件契约见 shared/types.ts。
import { t } from "../../shared/i18n.ts";
import { BACKUP_WRITE_HEADER, BACKUP_WRITE_HEADER_VALUE, type BackupCreateResult, type BackupListResult, type BackupRestoreResult } from "../../shared/backups.ts";
import { HOBPACK_WRITE_HEADER, HOBPACK_WRITE_HEADER_VALUE } from "../../shared/hobpack.ts";
import { COMMUNITY_WRITE_HEADER, COMMUNITY_WRITE_HEADER_VALUE } from "../../shared/community.ts";
import { PUSH_WRITE_HEADER, PUSH_WRITE_HEADER_VALUE } from "../../shared/push.ts";
import { STATS_WRITE_HEADER, STATS_WRITE_HEADER_VALUE, type KnowledgeStatsView, type SkillStatsView, type StatsResetTarget } from "../../shared/stats.ts";
import { SESSION_WRITE_HEADER, SESSION_WRITE_HEADER_VALUE, type CreateSessionBody, type SessionItemsPage, type SessionList, type SessionMeta } from "../../shared/sessions.ts";
import {
  CONTEXT_RESET_CONFIRM,
  CONTEXT_WRITE_HEADER,
  CONTEXT_WRITE_HEADER_VALUE,
  type CompactContextResult,
  type ContextUsage,
  type GroupContextView,
  type ResetContextResult,
} from "../../shared/context.ts";
import type {
  CommunityActivateRequest,
  CommunityActivateResult,
  CommunityDetailResult,
  CommunityImportLocalResult,
  CommunityInstallResult,
  CommunityInstallView,
  CommunityMemoryMergeResult,
  CommunityMineEditResult,
  CommunityMinePatch,
  CommunityMineResult,
  CommunityVersionWithdrawResult,
  CommunityListQuery,
  CommunityListResult,
  CommunityLocalInstallRecordV1,
  CommunityPackContent,
  CommunityPublishPreview,
  CommunityPublishPreviewRequest,
  CommunityPublishRequest,
  CommunityPublishResult,
  CommunityRollbackRequest,
  CommunityRollbackResult,
  CommunitySettingsPatch,
  CommunitySettingsView,
  CommunitySnapshot,
  CommunityUninstallResult,
  CommunityUpgradePlan,
  CommunityUpgradeRequest,
  CommunityUpgradeResult,
} from "../../shared/community.ts";
import type {
  HobpackChoices,
  HobpackExportPreview,
  HobpackImportRequest,
  HobpackImportResult,
  HobpackInspectResult,
  HobpackIssue,
  HobpackKind,
  HobpackPlanResult,
} from "../../shared/hobpack.ts";
import type {
  StarRequest,
  StarredMessage,
  HistorySearchResult,
  AboutInfo,
  AnswerApprovalBody,
  Assistant,
  AssistantAvatarSaved,
  AssistantAvatarSpriteBody,
  AssistantSummary,
  AssistantTopicSummary,
  CreateAssistantBody,
  Bootstrap,
  CacheBudgetResultView,
  CacheUsageView,
  DiscoveredModels,
  Draft,
  DesktopScreen,
  DesktopScreenUser,
  DesktopView,
  DesktopTestResult,
  HobEvent,
  EmbeddingSettings,
  EmbeddingKeyView,
  EmbeddingSettingsSaved,
  EmbeddingTestResult,
  ExportedMarkdown,
  Group,
  GroupArtifact,
  GroupArtifactMeta,
  GroupItemsPage,
  GroupProfile,
  GroupItem,
  GroupSummary,
  ImageKeyView,
  ImageSettings,
  ImageSettingsSaved,
  ImageTestResult,
  Item,
  ItemsPage,
  Job,
  JobFilesView,
  JobsPage,
  JobStatus,
  JobTranscript,
  FileMeta,
  ModelsView,
  LoreImportView,
  LoreTestResult,
  LocalMemoryView,
  MemoryConfig,
  MemoryProvider,
  ModelPick,
  ModelThinkingPatch,
  PluginModelOverridePatch,
  ModelThinkingSaved,
  PluginAuthPromptView,
  PluginCliStatusView,
  PluginProviderModelView,
  PluginProviderUsageView,
  PluginProviderView,
  PluginSignInSessionView,
  Profile,
  RewindResult,
  ProviderHostStatusView,
  ProviderImportView,
  ProvidersView,
  PushSubscriptionJson,
  PairCodeView,
  PushEvents,
  PushStatusView,
  PushView,
  Routine,
  RoutineTick,
  Rule,
  SendMessageBody,
  SettingsFile,
  SettingsPatch,
  TopicConfigView,
  UsagePricePatch,
  UsagePriceSaved,
  UsageView,
} from "../../shared/types.ts";

import { KNOWLEDGE_WRITE_HEADER, KNOWLEDGE_WRITE_HEADER_VALUE, type KnowledgeCollection, type KnowledgeCollectionPatch, type KnowledgeEntry, type KnowledgeGroup, type KnowledgeOrigin, type KnowledgePage, type KnowledgeEntryView } from "../../shared/knowledge.ts";
import { PERSONA_WRITE_HEADER, PERSONA_WRITE_HEADER_VALUE, type PersonaView } from "../../shared/persona.ts";
import type { JobDiff, JobDiffText, JobRevertPreview, JobRevertResult } from "./job-changes.ts";

import type { AssistantSkill, SkillImportResult, SkillImportSource, SkillImportView, SkillsView } from "../../shared/skills.ts";
import { AVATAR_WRITE_HEADER, AVATAR_WRITE_HEADER_VALUE } from "../../shared/assistant-avatar.ts";
import { ARCHIVE_CONFIRM_HEADER, ARCHIVE_WRITE_HEADER, ARCHIVE_WRITE_HEADER_VALUE, type ArchiveList } from "../../shared/archive.ts";
import { CATEGORY_WRITE_HEADER, CATEGORY_WRITE_HEADER_VALUE, type Category, type CategoryList, type CreateCategoryBody, type UpdateCategoryBody } from "../../shared/categories.ts";
import type { SearchSettings, SearchView } from "../../shared/search.ts";
import type { PluginCatalogView, PluginLoginsView, PluginPatch, PluginToolLoginPollResult, PluginToolLoginStartResult, PluginToolLoginStatus, PluginView, PluginsView } from "../../shared/types.ts";

export type KnowledgeQuery = { origin?: KnowledgeOrigin; collection?: string; kind?: KnowledgeGroup; assistantId?: string; groupId?: string; topicId?: string; exact?: boolean; q?: string; before?: string; limit?: number };

export class ApiError extends Error {
  status: number;
  /** 服务端给的稳定错误码（分享包接口用它分支，不匹配文案）。 */
  code?: string;
  /** 分享包接口附带的逐项问题。 */
  issues?: HobpackIssue[];
  /** 其它附加字段（如启用技能冲突时的 suggestedName、脚本确认清单 scripts）。 */
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, issues?: HobpackIssue[], extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.extra = extra;
  }
}

/** 非 2xx：把服务端给的 {error, code, issues} 转成 ApiError（req / reqBytes / reqPatch 共用）。 */
async function failed(res: Response): Promise<ApiError> {
  let message = `${res.status} ${res.statusText}`;
  let code: string | undefined;
  let issues: HobpackIssue[] | undefined;
  let extra: Record<string, unknown> | undefined;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body?.error === "string") message = body.error;
    if (typeof body?.code === "string") code = body.code;
    if (Array.isArray(body.issues)) issues = body.issues as HobpackIssue[];
    const { error: _error, code: _code, issues: _issues, ...rest } = body ?? {};
    if (Object.keys(rest).length) extra = rest;
  } catch {
    /* 非 JSON 错误体，保留状态码 */
  }
  return new ApiError(res.status, message, code, issues, extra);
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init });
  } catch (e) {
    throw new ApiError(0, t("无法连接 Hob：{error}", { error: e instanceof Error ? e.message : String(e) }));
  }
  if (!res.ok) throw await failed(res);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** 要字节流的接口：错误体和 req() 一样解析成 ApiError。 */
async function reqBytes(path: string): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin" });
  } catch (e) {
    throw new ApiError(0, t("无法连接 Hob：{error}", { error: e instanceof Error ? e.message : String(e) }));
  }
  if (!res.ok) throw await failed(res);
  return res.arrayBuffer();
}

/** 服务端截断了响应（任务改动的 patch 超过上限）：见 server/src/router-job-diff.ts。 */
const DIFF_TRUNCATED_HEADER = "x-hob-diff-truncated";

/** 撤销任务改动是写操作：服务端要这个头才认（和其他写接口一样）。 */
const JOB_WRITE_HEADERS = { "X-Hob-Job-Request": "1" };

/** 要文本的接口（patch）：错误体和 req() 一样解析成 ApiError，同时带回有没有被截断。 */
async function reqPatch(path: string): Promise<JobDiffText> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin" });
  } catch (e) {
    throw new ApiError(0, t("无法连接 Hob：{error}", { error: e instanceof Error ? e.message : String(e) }));
  }
  if (!res.ok) throw await failed(res);
  return { text: await res.text(), truncated: res.headers.get(DIFF_TRUNCATED_HEADER) === "1" };
}

function json(body: unknown, method = "POST", headers?: Record<string, string>): RequestInit {
  return { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

/**
 * 带上传进度的表单 POST（XHR 才有 upload.onprogress；fetch 看不到上传进度）。
 * 中止、断线、非 2xx 都转成 ApiError，和 req() 的错误处理一致。
 */
function upload<T>(path: string, form: FormData, headers: Record<string, string>, options: { onProgress?: (percent: number) => void; signal?: AbortSignal }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.withCredentials = true;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) options.onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    };
    xhr.onload = () => {
      let body: { error?: string } | undefined;
      try { body = JSON.parse(xhr.responseText) as { error?: string }; } catch { body = undefined; }
      if (xhr.status >= 200 && xhr.status < 300) {
        options.onProgress?.(100);
        resolve(body as T);
        return;
      }
      reject(new ApiError(xhr.status, body?.error ?? `${xhr.status} ${xhr.statusText}`));
    };
    xhr.onerror = () => reject(new ApiError(0, t("无法连接 Hob：{error}", { error: "network" })));
    xhr.onabort = () => reject(new ApiError(0, t("已取消上传")));
    if (options.signal) {
      if (options.signal.aborted) { xhr.abort(); return; }
      options.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }
    xhr.send(form);
  });
}

function messageRequest(body: SendMessageBody): RequestInit {
  return json(body, "POST", body.clientMessageId ? { "Idempotency-Key": body.clientMessageId } : undefined);
}

export interface EventHandlers {
  onEvent(ev: HobEvent): void;
  /** 第一次真正连上（不是开始连）：这之后拉的快照不会漏掉推送 */
  onOpen?(): void;
  onReconnect(): void;
  onDown(reason: string): void;
}

export interface HobApi {
  stars(): Promise<{ stars: StarredMessage[] }>;
  addStar(body: StarRequest): Promise<{ star: StarredMessage }>;
  deleteStar(body: StarRequest): Promise<{ ok: true }>;
  searchHistory(query: string): Promise<HistorySearchResult>;
  knowledge(query?: KnowledgeQuery): Promise<KnowledgePage>;
  knowledgeEntry(id: string, chunk?: number): Promise<KnowledgeEntryView>;
  restoreKnowledgeEntry(id: string, hash: string): Promise<KnowledgeEntry>;
  reindexKnowledge(id: string): Promise<{ ok: true }>;
  embeddingKey(): Promise<EmbeddingKeyView>;
  putEmbedding(revision: number, embedding: EmbeddingSettings, apiKey?: string): Promise<EmbeddingSettingsSaved>;
  embeddingTest(body: { embedding?: EmbeddingSettings; apiKey?: string }): Promise<EmbeddingTestResult>;
  createKnowledgeCollection(body: { name: string } & KnowledgeCollectionPatch): Promise<KnowledgeCollection>;
  /** 改库：局部更新，没给的字段不动；`description: ""` 表示清空。 */
  patchKnowledgeCollection(id: string, patch: KnowledgeCollectionPatch): Promise<KnowledgeCollection>;
  renameKnowledgeCollection(id: string, name: string): Promise<KnowledgeCollection>;
  deleteKnowledgeCollection(id: string): Promise<{ deleted: number }>;
  patchKnowledgeEntry(id: string, patch: { name?: string; collections?: string[] }): Promise<KnowledgeEntry>;
  deleteKnowledgeEntry(id: string): Promise<{ ok: true }>;
  uploadKnowledge(collection: string, files: File[]): Promise<{ entries: KnowledgeEntry[] }>;
  me(): Promise<void>;
  login(password: string): Promise<void>;
  logout(): Promise<void>;
  bootstrap(): Promise<Bootstrap>;
  settings(): Promise<SettingsFile>;
  cacheUsage(): Promise<{ usage: CacheUsageView; maxSizeMiB: number }>;
  clearCache(): Promise<CacheBudgetResultView>;
  rules(): Promise<{ rules: Rule[] }>;
  saveRules(rules: { id?: string; text: string }[]): Promise<{ rules: Rule[] }>;
  models(): Promise<ModelsView>;
  putSettings(revision: number, patch: SettingsPatch): Promise<SettingsFile>;
  providers(): Promise<ProvidersView>;
  putProvider(id: string, body: unknown): Promise<ProvidersView>;
  putThinking(body: ModelThinkingPatch): Promise<ModelThinkingSaved>;
  deleteProvider(id: string): Promise<ProvidersView>;
  testProvider(body: { kind: "builtin" | "custom"; id?: string; api?: string; baseUrl?: string; apiKey?: string; headers?: Record<string, string> }): Promise<void>;
  discoverProvider(body: {
    api: string;
    baseUrl: string;
    apiKey?: string;
    id?: string;
    headers?: Record<string, string>;
  }): Promise<DiscoveredModels>;
  providersImport(): Promise<ProviderImportView>;
  importProviders(ids: string[]): Promise<ProvidersView>;
  assistantSkills(assistantId: string): Promise<AssistantSkill[]>;
  patchAssistantSkill(assistantId: string, name: string, enabled: boolean): Promise<AssistantSkill>;
  rollbackAssistantSkill(assistantId: string, name: string): Promise<AssistantSkill>;
  deleteAssistantSkill(assistantId: string, name: string): Promise<{ ok: true }>;
  sedimentJob(jobId: string): Promise<{ ok: true }>;
  skills(): Promise<SkillsView>;
  skillsImport(source: SkillImportSource): Promise<SkillImportView>;
  importSkills(source: SkillImportSource, ids: string[], overwrite: boolean): Promise<SkillImportResult>;
  deleteSkill(id: string): Promise<void>;
  /** 使用统计：知识库条目的命中 / 读取、每个库的汇总、命中排行和最近检索。 */
  knowledgeStats(): Promise<KnowledgeStatsView>;
  /** 使用统计：技能的加载次数、从没加载过的技能和最近加载。 */
  skillStats(): Promise<SkillStatsView>;
  /** 清零重新统计（要带 X-Hob-Stats-Request）。 */
  resetStats(target: StatsResetTarget): Promise<{ ok: true; target: StatsResetTarget }>;
  rollbackGeneralSkill(name: string): Promise<AssistantSkill>;
  desktop(): Promise<DesktopView>;
  desktopScreens(): Promise<{ screens: DesktopScreen[]; profiles: Record<string, string>; users?: Record<string, DesktopScreenUser[]> }>;

  saveDesktop(body: { revision: number; url: string; enabled: boolean; token?: string }): Promise<DesktopView>;
  testDesktop(): Promise<DesktopTestResult>;
  plugins(): Promise<PluginsView>;
  pluginCatalog(): Promise<PluginCatalogView>;
  installPlugin(id: string, source?: string): Promise<PluginView>;
  addPluginSource(url: string): Promise<import("../../shared/types.ts").PluginSourceView>;
  setPluginSourceUrl(id: string, url: string): Promise<import("../../shared/types.ts").PluginSourceView>;
  deletePluginSource(id: string): Promise<{ ok: true }>;
  refreshPluginSources(): Promise<{ ok: true }>;
  updatePlugin(id: string): Promise<PluginView>;
  patchPlugin(id: string, patch: PluginPatch): Promise<PluginView>;
  savePluginConfig(id: string, values: Record<string, unknown>): Promise<PluginView>;
  addPluginProfile(id: string, name: string): Promise<PluginView>;
  updatePluginProfile(id: string, profileId: string, name: string): Promise<PluginView>;
  deletePluginProfile(id: string, profileId: string): Promise<PluginView>;
  savePluginProfileConfig(id: string, profileId: string, values: Record<string, unknown>): Promise<PluginView>;
  deletePlugin(id: string): Promise<{ ok: true }>;
  addCustomPlugin(id: string, server: Record<string, unknown>): Promise<PluginView>;
  startPluginOAuth(id: string, service: string): Promise<{ callbackUrl: string; authorizationUrl?: string; authorized?: boolean }>;
  disconnectPluginOAuth(id: string, service: string): Promise<PluginView>;
  startPluginToolLogin(id: string, service?: string): Promise<PluginToolLoginStartResult>;
  pollPluginToolLogin(id: string, service?: string): Promise<PluginToolLoginPollResult>;
  logoutPluginToolLogin(id: string, service?: string): Promise<{ ok: true; status?: PluginToolLoginStatus }>;
  removePluginLoginAuto(id: string, host: string, username: string): Promise<PluginView>;
  pluginLogins(id: string, service?: string): Promise<PluginLoginsView>;
  pluginLoginSecret(id: string, loginId: string, service?: string): Promise<{ username: string; password: string; totp?: string }>;
  savePluginLogin(id: string, body: { id?: string; service?: string; name: string; uris: string[]; username: string; password: string; folder?: string }): Promise<{ id: string; folder?: string }>;
  deletePluginLogin(id: string, loginId: string, service?: string): Promise<{ ok: true }>;
  approvePlugin(id: string): Promise<PluginView>;
  pluginProviders(id: string, load?: boolean): Promise<{ providers: PluginProviderView[]; providerHost: ProviderHostStatusView }>;
  refreshPluginModels(id: string, providerId: string, accountId?: string): Promise<{ models: PluginProviderModelView[]; plugin: PluginView }>;
  setPluginModelOverride(id: string, providerId: string, body: PluginModelOverridePatch): Promise<{ providers: PluginProviderView[] }>;
  pluginProviderUsage(id: string, providerId: string, accountId?: string): Promise<PluginProviderUsageView>;
  setPluginActiveAccount(id: string, providerId: string, accountId: string): Promise<PluginView>;
  deletePluginAccount(id: string, providerId: string, accountId: string): Promise<PluginView>;
  pluginAuthPrompt(id: string, providerId: string, body: { methodIndex: number; inputs?: Record<string, string>; validateKey?: string; validateValue?: string }): Promise<{ prompt?: PluginAuthPromptView | null; error?: string | null }>;
  pluginAuthApiKey(id: string, providerId: string, body: { methodIndex: number; key?: string; displayName?: string; inputs?: Record<string, string>; accountId?: string }): Promise<{ accountId: string; models: PluginProviderModelView[]; modelsError?: string; plugin: PluginView }>;
  pluginAuthStart(id: string, providerId: string, body: { methodIndex: number; inputs?: Record<string, string>; accountId?: string }): Promise<PluginSignInSessionView>;
  pluginAuthSession(id: string, providerId: string, sessionId: string): Promise<PluginSignInSessionView>;
  pluginAuthPaste(id: string, providerId: string, body: { sessionId: string; url: string }): Promise<PluginSignInSessionView>;
  pluginAuthCode(id: string, providerId: string, body: { sessionId: string; code: string }): Promise<PluginSignInSessionView>;
  pluginAuthCancel(id: string, providerId: string, sessionId: string): Promise<PluginSignInSessionView>;
  pluginProviderCli(id: string, providerId: string): Promise<PluginCliStatusView>;
  installPluginProviderCli(id: string, providerId: string): Promise<PluginCliStatusView>;
  search(): Promise<SearchView>;
  putSearch(revision: number, providers: SearchSettings, keys?: Record<string, string>): Promise<SettingsFile>;
  testSearch(name: string, baseUrl?: string, apiKey?: string, extra?: { providerId?: string; model?: string }): Promise<{ ok: boolean; count?: number; error?: string }>;
  imageKey(): Promise<ImageKeyView>;
  putImage(revision: number, image: ImageSettings, apiKey?: string): Promise<ImageSettingsSaved>;
  imageTest(body: { image?: ImageSettings; apiKey?: string }): Promise<ImageTestResult>;
  changePassword(old: string, next: string): Promise<void>;
  backups(): Promise<BackupListResult>;
  createBackup(): Promise<BackupCreateResult>;
  restoreBackup(id: string): Promise<BackupRestoreResult>;
  setBackupRetention(retentionCount: number): Promise<{ settings: BackupListResult["settings"] }>;
  about(): Promise<AboutInfo>;
  /** 连接配对：发一个新码（旧的作废） */
  pairNew(): Promise<PairCodeView>;
  /** 连接配对：当前有效码（没有就现发一个） */
  pairQr(): Promise<PairCodeView>;
  usage(): Promise<UsageView>;
  putUsagePrice(body: UsagePricePatch): Promise<UsagePriceSaved>;
  memory(): Promise<MemoryConfig>;
  putMemory(revision: number, provider: MemoryProvider): Promise<MemoryConfig>;
  putLore(body: { baseUrl: string; token?: string }): Promise<MemoryConfig>;
  loreTest(body: { baseUrl?: string; token?: string }): Promise<LoreTestResult>;
  loreImport(): Promise<LoreImportView>;
  importLore(): Promise<MemoryConfig>;
  memoryEntries(date?: string): Promise<LocalMemoryView>;
  addMemoryEntry(body: { target: "long_term" | "scratchpad"; text: string; dailyDate?: string }): Promise<LocalMemoryView>;
  updateMemoryEntry(id: string, body: { target: "long_term" | "scratchpad"; text?: string; done?: boolean; dailyDate?: string }): Promise<LocalMemoryView>;
  deleteMemoryEntry(id: string, target: "long_term" | "scratchpad" | "daily", date?: string): Promise<LocalMemoryView>;
  clearDoneScratchpad(date?: string): Promise<LocalMemoryView>;
  items(assistantId: string, before?: string, sessionId?: string): Promise<ItemsPage>;
  assistantSessions(assistantId: string): Promise<SessionList>;
  createAssistantSession(assistantId: string, body?: CreateSessionBody): Promise<SessionMeta>;
  assistantSession(assistantId: string, sessionId: string): Promise<SessionMeta>;
  renameAssistantSession(assistantId: string, sessionId: string, title: string): Promise<SessionMeta>;
  archiveAssistantSession(assistantId: string, sessionId: string): Promise<SessionMeta>;
  assistantSessionItems(assistantId: string, sessionId: string, before?: string): Promise<SessionItemsPage>;
  exportAssistant(assistantId: string, topicId?: string): Promise<ExportedMarkdown>;
  profile(assistantId: string): Promise<Profile>;
  sendMessage(assistantId: string, body: SendMessageBody): Promise<{ item: Item }>;
  stopAssistant(assistantId: string, sessionId?: string): Promise<void>;
  continueAssistant(assistantId: string, sessionId?: string): Promise<void>;
  rewindAssistant(assistantId: string, beforeItemId: string, sessionId?: string): Promise<RewindResult>;
  markRead(assistantId: string, sessionId?: string): Promise<void>;
  createAssistant(body: CreateAssistantBody): Promise<{ assistant: AssistantSummary }>;
  assistantTopics(assistantId: string): Promise<AssistantTopicSummary[]>;
  createAssistantTopic(
    assistantId: string,
    body: { title?: string; cwd?: string; text?: string; quote?: SendMessageBody["quote"]; files?: string[] },
  ): Promise<{ topic: AssistantTopicSummary; item?: Item }>;
  renameAssistantTopic(assistantId: string, topicId: string, title: string): Promise<AssistantTopicSummary>;
  closeAssistantTopic(assistantId: string, topicId: string, body?: { note?: string }): Promise<AssistantTopicSummary>;
  reopenAssistantTopic(assistantId: string, topicId: string): Promise<AssistantTopicSummary>;
  assistantTopicItems(assistantId: string, topicId: string, before?: string): Promise<ItemsPage>;
  sendAssistantTopicMessage(assistantId: string, topicId: string, body: SendMessageBody): Promise<{ item: Item }>;
  readAssistantTopic(assistantId: string, topicId: string): Promise<void>;
  stopAssistantTopic(assistantId: string, topicId: string): Promise<void>;
  continueAssistantTopic(assistantId: string, topicId: string): Promise<void>;
  rewindAssistantTopic(assistantId: string, topicId: string, beforeItemId: string): Promise<RewindResult>;
  enableAssistantTopics(assistantId: string): Promise<AssistantSummary>;
  assistantTopicConfig(assistantId: string, topicId: string): Promise<TopicConfigView>;
  patchAssistantTopicConfig(
    assistantId: string,
    topicId: string,
    patch: { models?: { conversation?: ModelPick | null; work?: ModelPick | null } },
  ): Promise<TopicConfigView>;
  addAssistantTopicRule(
    assistantId: string,
    topicId: string,
    body: { text: string },
  ): Promise<{ ok: true; rule: Rule }>;
  updateAssistantTopicRule(
    assistantId: string,
    topicId: string,
    ruleId: string,
    patch: { text: string },
  ): Promise<{ ok: true; rule: Rule }>;
  deleteAssistantTopicRule(assistantId: string, topicId: string, ruleId: string): Promise<void>;
  resetAssistantTopicRule(assistantId: string, topicId: string, ruleId: string): Promise<void>;
  patchAssistant(assistantId: string, patch: Partial<Assistant> & { rule?: { id?: string; text: string } }): Promise<{ rule?: Rule } | void>;
  /** 上传图片头像：XHR 带进度，可中止；成功后返回新的助手摘要 */
  uploadAssistantAvatar(
    assistantId: string,
    file: File,
    expectedRevision: number,
    options?: { onProgress?: (percent: number) => void; signal?: AbortSignal },
  ): Promise<AssistantAvatarSaved>;
  /** 切回内置果冻造型（图片文件保留在盘上） */
  setAssistantAvatarSprite(assistantId: string, body: AssistantAvatarSpriteBody): Promise<AssistantAvatarSaved>;
  archiveAssistant(assistantId: string): Promise<void>;
  archive(): Promise<ArchiveList>;
  restoreArchive(kind: "assistants" | "groups", name: string): Promise<void>;
  deleteArchive(kind: "assistants" | "groups", name: string): Promise<void>;
  deleteRule(assistantId: string, ruleId: string): Promise<void>;
  retryDelegation(id: string): Promise<void>;
  answerApproval(approvalId: string, answer: AnswerApprovalBody): Promise<void>;
  answerCard(cardId: string, action: import("../../shared/cards.ts").CardActionRequest): Promise<{ card?: import("../../shared/cards.ts").CardRecord }>;
  createDraft(draftId: string, options?: { topics?: boolean }): Promise<void>;
  dismissDraft(draftId: string): Promise<void>;
  createRoutine(body: Omit<Routine, "id" | "createdAt" | "runs">): Promise<{ routine: Routine }>;
  patchRoutine(routineId: string, patch: Partial<Routine>): Promise<void>;
  deleteRoutine(routineId: string): Promise<void>;
  runRoutine(routineId: string): Promise<RoutineTick | undefined>;
  replyJob(jobId: string, text: string): Promise<void>;
  resumeJob(jobId: string, text?: string): Promise<{ job: Job }>;
  cleanupJobWorktree(jobId: string, force?: boolean): Promise<{ job: Job }>;
  stopJob(jobId: string): Promise<void>;
  transcript(jobId: string): Promise<JobTranscript>;
  jobs(query?: { assistantId?: string; groupId?: string; topicId?: string; exact?: boolean; status?: JobStatus; before?: string; limit?: number }): Promise<JobsPage>;
  upload(file: File, target: { assistantId?: string; groupId?: string }): Promise<string>;
  groupProfile(groupId: string): Promise<GroupProfile>;
  groupArtifacts(groupId: string): Promise<{ artifacts: GroupArtifactMeta[] }>;
  groupArtifact(groupId: string, name: string): Promise<{ artifact: GroupArtifact }>;
  saveGroupArtifact(groupId: string, name: string, body: { title?: string; content: string; expectedVersion?: number }): Promise<{ artifact: GroupArtifact }>;
  deleteGroupArtifact(groupId: string, name: string): Promise<void>;
  groupSkills(groupId: string): Promise<AssistantSkill[]>;
  patchGroupSkill(groupId: string, name: string, enabled: boolean): Promise<AssistantSkill>;
  rollbackGroupSkill(groupId: string, name: string): Promise<AssistantSkill>;
  deleteGroupSkill(groupId: string, name: string): Promise<{ ok: true }>;
  deleteGroupRule(groupId: string, ruleId: string): Promise<void>;
  resetGroupRule(groupId: string, ruleId: string): Promise<void>;
  groups(): Promise<GroupSummary[]>;
  createGroup(body: { name: string; purpose: string; ownerId: string; members: string[]; replyMode?: import("../../shared/types.ts").GroupReplyMode; cwd?: string; category?: string | null }): Promise<Group>;
  patchGroup(groupId: string, patch: { rule?: { id?: string; text: string }; name?: string; purpose?: string; replyMode?: import("../../shared/types.ts").GroupReplyMode | null; listOrder?: number; pinned?: boolean; models?: { conversation?: import("../../shared/types.ts").ModelPick | null; work?: import("../../shared/types.ts").ModelPick | null }; ownerId?: string; members?: string[]; category?: string | null }): Promise<Group>;
  /** 首页分类（文件夹）：助手和群各一套，只影响首页怎么分组 */
  categories(): Promise<CategoryList>;
  /** 新建分类：响应里带着新的分类和两类的最新列表（省一次 GET） */
  createCategory(body: CreateCategoryBody): Promise<CategoryList & { category: Category }>;
  updateCategory(categoryId: string, body: UpdateCategoryBody): Promise<CategoryList & { category: Category }>;
  deleteCategory(categoryId: string): Promise<CategoryList & { ok: true; removed: Category; cleared: { assistants: number; groups: number } }>;
  patchGroupMemberModels(groupId: string, assistantId: string, patch: { work?: import("../../shared/types.ts").ModelPick | null }): Promise<Group>;
  archiveGroup(groupId: string): Promise<void>;
  /** 在群里开一个话题 */
  createTopic(groupId: string, body: { title: string; cwd?: string }): Promise<Group>;
  /** 关闭话题 */
  closeTopic(topicId: string, body?: { note?: string }): Promise<Group>;
  reopenTopic(topicId: string): Promise<Group>;
  groupItems(groupId: string, before?: string): Promise<GroupItemsPage>;
  exportGroup(groupId: string): Promise<ExportedMarkdown>;
  sendGroupMessage(groupId: string, body: SendMessageBody): Promise<{ item: GroupItem }>;
  markGroupRead(groupId: string): Promise<void>;
  stopGroup(groupId: string): Promise<void>;
  continueGroupMember(groupId: string, assistantId: string): Promise<void>;
  groupQueueAction(groupId: string, action: "resume" | "discard"): Promise<{ ok: true; applied: boolean }>;
  rewindGroup(groupId: string, beforeItemId: string): Promise<RewindResult>;
  rewindGroupTopic(topicId: string, beforeItemId: string): Promise<RewindResult>;
  /** thumb：对话里显示的缩略图（长边 720），点开预览才拉原图 */
  fileUrl(path: string, opts?: { inline?: boolean; truncate?: boolean; thumb?: boolean }): string;
  fileMeta(path: string): Promise<FileMeta>;
  jobFiles(jobId: string, path?: string): Promise<JobFilesView>;
  /** 任务改动：文件清单 + 汇总（只读，任务结束后才有）。 */
  jobDiff(jobId: string): Promise<JobDiff>;
  /** 单个文件的 unified patch；truncated 表示服务端只给了前一部分。 */
  jobDiffFile(jobId: string, path: string): Promise<JobDiffText>;
  /** 整份 patch：复制和下载都用它。 */
  jobDiffPatch(jobId: string): Promise<JobDiffText>;
  /** 撤销预览：要撤哪些文件、其中几个是任务新建的（会被删掉）、任务是否还在跑。 */
  jobRevertPreview(jobId: string): Promise<JobRevertPreview>;
  /** 撤销这次改动（服务端先备份成 patch）；要带 X-Hob-Job-Request: 1。 */
  jobRevert(jobId: string): Promise<JobRevertResult>;
  push(): Promise<PushView>;
  /** 设置 → 通知：总开关、事件开关、已订阅设备（endpoint 只有 host）。 */
  pushStatus(): Promise<PushStatusView>;
  patchPushConfig(patch: { enabled?: boolean; events?: Partial<PushEvents> }): Promise<PushStatusView>;
  /** 按 id 退订一台设备（不碰本机浏览器里的订阅）。 */
  unsubscribePushDevice(id: string): Promise<PushStatusView>;
  /** 按 id 给一台设备发测试通知。 */
  testPushDevice(id: string): Promise<{ sent: number; removed: number }>;
  /** 人格 + 工作笔记 + 历史版本（见 shared/persona.ts）。 */
  persona(assistantId: string): Promise<PersonaView>;
  /** 改人格（仅用户）；要带 X-Hob-Persona-Request: 1。 */
  patchPersona(assistantId: string, persona: string): Promise<PersonaView>;
  /** 把工作笔记恢复到某一版；要带 X-Hob-Persona-Request: 1。 */
  rollbackNotes(assistantId: string, at: string): Promise<PersonaView>;
  subscribePush(subscription: PushSubscriptionJson, label: string): Promise<PushView>;
  unsubscribePush(endpoint: string): Promise<PushView>;
  visibility(clientId: string, visible: boolean, target: string | null, opts?: { keepalive?: boolean }): Promise<void>;
  events(handlers: EventHandlers, clientId?: string): () => void;
}

const SESSION_WRITE_HEADERS = { [SESSION_WRITE_HEADER]: SESSION_WRITE_HEADER_VALUE };

export const realApi: HobApi = {
  knowledge: (query = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === "" || value === false) continue;
      params.set(key, value === true ? "1" : String(value));
    }
    return req<KnowledgePage>(`/api/knowledge?${params}`);
  },
  knowledgeEntry: (id, chunk) => req<KnowledgeEntryView>(`/api/knowledge/entries/${encodeURIComponent(id)}${chunk !== undefined ? `?chunk=${chunk}` : ""}`),
  restoreKnowledgeEntry: (id, hash) => req<{ entry: KnowledgeEntry }>(`/api/knowledge/entries/${encodeURIComponent(id)}/restore`, json({ hash }, "POST", { [KNOWLEDGE_WRITE_HEADER]: KNOWLEDGE_WRITE_HEADER_VALUE })).then((result) => result.entry),
  reindexKnowledge: (id) => req<{ ok: true }>(`/api/knowledge/collections/${encodeURIComponent(id)}/reindex`, { method: "POST" }),
  embeddingKey: () => req<EmbeddingKeyView>("/api/knowledge/embedding"),
  putEmbedding: (revision, embedding, apiKey) => req<EmbeddingSettingsSaved>("/api/knowledge/embedding", json({ revision, embedding, ...(apiKey ? { apiKey } : {}) }, "PUT")),
  embeddingTest: (body) => req<EmbeddingTestResult>("/api/knowledge/embedding/test", json(body)),
  createKnowledgeCollection: (body) => req<{ collection: KnowledgeCollection }>("/api/knowledge/collections", json(body)).then((result) => result.collection),
  patchKnowledgeCollection: (id, patch) => req<{ collection: KnowledgeCollection }>(`/api/knowledge/collections/${encodeURIComponent(id)}`, json(patch, "PATCH")).then((result) => result.collection),
  renameKnowledgeCollection: (id, name) => req<{ collection: KnowledgeCollection }>(`/api/knowledge/collections/${encodeURIComponent(id)}`, json({ name }, "PATCH")).then((result) => result.collection),
  deleteKnowledgeCollection: (id) => req<{ deleted: number }>(`/api/knowledge/collections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  patchKnowledgeEntry: (id, patch) => req<{ entry: KnowledgeEntry }>(`/api/knowledge/entries/${encodeURIComponent(id)}`, json(patch, "PATCH")).then((result) => result.entry),
  deleteKnowledgeEntry: (id) => req<{ ok: true }>(`/api/knowledge/entries/${encodeURIComponent(id)}`, { method: "DELETE" }),
  uploadKnowledge: (collection, files) => {
    const form = new FormData();
    for (const file of files) form.append("files", file);
    return req<{ entries: KnowledgeEntry[] }>(`/api/knowledge/upload?collection=${encodeURIComponent(collection)}`, { method: "POST", body: form });
  },
  me: () => req<void>("/api/me"),
  login: (password) => req<void>("/api/login", json({ password })),
  logout: () => req<void>("/api/logout", { method: "POST" }),
  bootstrap: () => req<Bootstrap>("/api/bootstrap"),
  settings: () => req<SettingsFile>("/api/settings"),
  cacheUsage: () => req<{ usage: CacheUsageView; maxSizeMiB: number }>("/api/cache"),
  clearCache: () => req<CacheBudgetResultView>("/api/cache/clear", json({ confirm: true }, "POST", { "X-Hob-Cache-Request": "1" })),
  rules: () => req<{ rules: Rule[] }>("/api/rules"),
  saveRules: (rules) => req<{ rules: Rule[] }>("/api/rules", json({ rules }, "PUT")),
  models: () => req<ModelsView>("/api/models"),
  categories: () => req<CategoryList>("/api/categories"),
  createCategory: (body) => req<CategoryList & { category: Category }>("/api/categories", json(body, "POST", { [CATEGORY_WRITE_HEADER]: CATEGORY_WRITE_HEADER_VALUE })),
  updateCategory: (categoryId, body) => req<CategoryList & { category: Category }>(`/api/categories/${encodeURIComponent(categoryId)}`, json(body, "PATCH", { [CATEGORY_WRITE_HEADER]: CATEGORY_WRITE_HEADER_VALUE })),
  deleteCategory: (categoryId) => req<CategoryList & { ok: true; removed: Category; cleared: { assistants: number; groups: number } }>(`/api/categories/${encodeURIComponent(categoryId)}`, { method: "DELETE", headers: { [CATEGORY_WRITE_HEADER]: CATEGORY_WRITE_HEADER_VALUE } }),
  putSettings: (revision, patch) => req<SettingsFile>("/api/settings", json({ revision, patch }, "PUT")),
  providers: () => req<ProvidersView>("/api/providers"),
  stars: () => req<{ stars: StarredMessage[] }>("/api/stars"),
  addStar: (body) => req<{ star: StarredMessage }>("/api/stars", json(body)),
  deleteStar: (body) => req<{ ok: true }>("/api/stars", json(body, "DELETE")),
  searchHistory: (query) => req<HistorySearchResult>(`/api/history/search?query=${encodeURIComponent(query)}`),
  putProvider: (id, body) => req<ProvidersView>(`/api/providers/${encodeURIComponent(id)}`, json(body, "PUT")),
  putThinking: (body) => req<ModelThinkingSaved>("/api/models/thinking", json(body, "PUT")),
  deleteProvider: (id) => req<ProvidersView>(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testProvider: (body) => req<void>("/api/providers/test", json(body)),
  discoverProvider: (body) => req<DiscoveredModels>("/api/providers/discover", json(body)),
  providersImport: () => req<ProviderImportView>("/api/providers/import"),
  importProviders: (ids) => req<ProvidersView>("/api/providers/import", json({ ids })),
  assistantSkills: (id) => req<AssistantSkill[]>(`/api/assistants/${encodeURIComponent(id)}/skills`),
  patchAssistantSkill: (id, name, enabled) => req<AssistantSkill>(`/api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) }),
  rollbackAssistantSkill: (id, name) => req<AssistantSkill>(`/api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  deleteAssistantSkill: (id, name) => req<{ ok: true }>(`/api/assistants/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  sedimentJob: (id) => req<{ ok: true }>(`/api/jobs/${encodeURIComponent(id)}/sediment`, { method: "POST" }),
  skills: () => req<SkillsView>("/api/skills"),
  skillsImport: (source) => req<SkillImportView>(`/api/skills/import/${source}`),
  importSkills: (source: SkillImportSource, ids: string[], overwrite: boolean) => req<SkillImportResult>(`/api/skills/import/${source}`, json({ ids, overwrite })),
  deleteSkill: (id) => req<void>(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
  knowledgeStats: () => req<KnowledgeStatsView>("/api/knowledge/stats"),
  skillStats: () => req<SkillStatsView>("/api/skills/stats"),
  resetStats: (target) => req<{ ok: true; target: StatsResetTarget }>("/api/stats/reset", json({ confirm: "reset", target }, "POST", STATS_WRITE_HEADERS)),
  rollbackGeneralSkill: (name) => req<AssistantSkill>(`/api/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  desktop: () => req<DesktopView>("/api/desktop"),
  desktopScreens: () => req<{ screens: DesktopScreen[]; profiles: Record<string, string>; users?: Record<string, DesktopScreenUser[]> }>("/api/desktop/screens"),
  saveDesktop: (body) => req<DesktopView>("/api/desktop", json(body, "PUT")),
  testDesktop: () => req<DesktopTestResult>("/api/desktop/test", json({})),
  plugins: () => req<PluginsView>("/api/plugins"),
  pluginCatalog: () => req<PluginCatalogView>("/api/plugins/catalog"),
  installPlugin: (id, source) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/install`, json({ source })),
  addPluginSource: (url) => req<import("../../shared/types.ts").PluginSourceView>("/api/plugins/sources", json({ url })),
  setPluginSourceUrl: (id, url) => req<import("../../shared/types.ts").PluginSourceView>(`/api/plugins/sources/${encodeURIComponent(id)}`, json({ url }, "PUT")),
  deletePluginSource: (id) => req<{ ok: true }>(`/api/plugins/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
  refreshPluginSources: () => req<{ ok: true }>("/api/plugins/sources/refresh", { method: "POST" }),
  updatePlugin: (id) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/update`, json({})),
  patchPlugin: (id, patch) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}`, json(patch, "PATCH")),
  savePluginConfig: (id, values) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/config`, json({ values }, "PUT")),
  addPluginProfile: (id, name) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/profiles`, json({ name }, "POST")),
  updatePluginProfile: (id, profileId, name) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}`, json({ name }, "PATCH")),
  deletePluginProfile: (id, profileId) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}`, { method: "DELETE" }),
  savePluginProfileConfig: (id, profileId, values) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/profiles/${encodeURIComponent(profileId)}/config`, json({ values }, "PUT")),
  deletePlugin: (id) => req<{ ok: true }>(`/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addCustomPlugin: (id, server) => req<PluginView>("/api/plugins/custom", json({ id, server })),
  startPluginOAuth: (id, service) => req<{ callbackUrl: string; authorizationUrl?: string; authorized?: boolean }>(`/api/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(service)}/oauth`, json({})),
  disconnectPluginOAuth: (id, service) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(service)}/oauth`, { method: "DELETE" }),
  startPluginToolLogin: (id, service) => req<PluginToolLoginStartResult>(`/api/plugins/${encodeURIComponent(id)}/login/start`, json(service ? { service } : {})),
  pollPluginToolLogin: (id, service) => req<PluginToolLoginPollResult>(`/api/plugins/${encodeURIComponent(id)}/login/poll`, json(service ? { service } : {})),
  logoutPluginToolLogin: (id, service) => req<{ ok: true; status?: PluginToolLoginStatus }>(`/api/plugins/${encodeURIComponent(id)}/login/logout`, json(service ? { service } : {})),
  removePluginLoginAuto: (id, host, username) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/login-auto`, json({ host, username }, "DELETE")),
  pluginLogins: (id, service) => req<PluginLoginsView>(`/api/plugins/${encodeURIComponent(id)}/logins${service ? `?service=${encodeURIComponent(service)}` : ""}`),
  pluginLoginSecret: (id, loginId, service) => req<{ username: string; password: string; totp?: string }>(`/api/plugins/${encodeURIComponent(id)}/logins/secret`, json({ id: loginId, ...(service ? { service } : {}) })),
  savePluginLogin: (id, body) => req<{ id: string; folder?: string }>(`/api/plugins/${encodeURIComponent(id)}/logins`, json(body)),
  deletePluginLogin: (id, loginId, service) => req<{ ok: true }>(`/api/plugins/${encodeURIComponent(id)}/logins/${encodeURIComponent(loginId)}${service ? `?service=${encodeURIComponent(service)}` : ""}`, { method: "DELETE" }),
  approvePlugin: (id) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/approve`, json({})),
  pluginProviders: (id, load) => req<{ providers: PluginProviderView[]; providerHost: ProviderHostStatusView }>(`/api/plugins/${encodeURIComponent(id)}/providers${load ? "?load=1" : ""}`),
  refreshPluginModels: (id, providerId, accountId) => req<{ models: PluginProviderModelView[]; plugin: PluginView }>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/models/refresh`, json(accountId ? { accountId } : {})),
  setPluginModelOverride: (id, providerId, body) => req<{ providers: PluginProviderView[] }>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/model`, json(body, "PUT")),
  pluginProviderUsage: (id, providerId, accountId) => req<PluginProviderUsageView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/usage${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`),
  setPluginActiveAccount: (id, providerId, accountId) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/accounts/active`, json({ accountId })),
  deletePluginAccount: (id, providerId, accountId) => req<PluginView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" }),
  pluginAuthPrompt: (id, providerId, body) => req<{ prompt?: PluginAuthPromptView | null; error?: string | null }>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/prompt`, json(body)),
  pluginAuthApiKey: (id, providerId, body) => req<{ accountId: string; models: PluginProviderModelView[]; modelsError?: string; plugin: PluginView }>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/api-key`, json(body)),
  pluginAuthStart: (id, providerId, body) => req<PluginSignInSessionView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/start`, json(body)),
  pluginAuthSession: (id, providerId, sessionId) => req<PluginSignInSessionView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/session/${encodeURIComponent(sessionId)}`),
  pluginAuthPaste: (id, providerId, body) => req<PluginSignInSessionView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/paste`, json(body)),
  pluginAuthCode: (id, providerId, body) => req<PluginSignInSessionView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/code`, json(body)),
  pluginAuthCancel: (id, providerId, sessionId) => req<PluginSignInSessionView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/auth/cancel`, json({ sessionId })),
  pluginProviderCli: (id, providerId) => req<PluginCliStatusView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/cli`),
  installPluginProviderCli: (id, providerId) => req<PluginCliStatusView>(`/api/plugins/${encodeURIComponent(id)}/providers/${encodeURIComponent(providerId)}/cli/install`, json({})),
  search: () => req<SearchView>("/api/search"),
  putSearch: (revision, providers, keys) => req<SettingsFile>("/api/search", json({ revision, providers, keys }, "PUT")),
  testSearch: (name, baseUrl, apiKey, extra) => req<{ ok: boolean; count?: number; error?: string }>("/api/search/test", json({
    name,
    baseUrl,
    apiKey,
    ...(extra?.providerId !== undefined ? { providerId: extra.providerId } : {}),
    ...(extra?.model !== undefined ? { model: extra.model } : {}),
  })),
  imageKey: () => req<ImageKeyView>("/api/image"),
  putImage: (revision, image, apiKey) =>
    req<ImageSettingsSaved>("/api/image", json({ revision, image, ...(apiKey ? { apiKey } : {}) }, "PUT")),
  imageTest: (body) => req<ImageTestResult>("/api/image/test", json(body)),
  changePassword: (old, next) => req<void>("/api/password", json({ old, new: next })),
  backups: () => req<BackupListResult>("/api/backups"),
  createBackup: () => req<BackupCreateResult>("/api/backups", json({}, "POST", { [BACKUP_WRITE_HEADER]: BACKUP_WRITE_HEADER_VALUE })),
  restoreBackup: (id) => req<BackupRestoreResult>(`/api/backups/${encodeURIComponent(id)}/restore`, json({ confirm: "restore" }, "POST", { [BACKUP_WRITE_HEADER]: BACKUP_WRITE_HEADER_VALUE })),
  setBackupRetention: (retentionCount) => req("/api/backups/settings", json({ retentionCount }, "PUT", { [BACKUP_WRITE_HEADER]: BACKUP_WRITE_HEADER_VALUE })),
  about: () => req<AboutInfo>("/api/about"),
  pairNew: () => req<PairCodeView>("/api/pair/new", { method: "POST" }),
  pairQr: () => req<PairCodeView>("/api/pair/qr"),
  usage: () => req<UsageView>("/api/usage"),
  putUsagePrice: (body) => req<UsagePriceSaved>("/api/usage/price", json(body, "PUT")),
  memory: () => req<MemoryConfig>("/api/memory"),
  putMemory: (revision, provider) => req<MemoryConfig>("/api/memory", json({ revision, provider }, "PUT")),
  putLore: (body) => req<MemoryConfig>("/api/memory/lore", json(body, "PUT")),
  loreTest: (body) => req<LoreTestResult>("/api/memory/lore-test", json(body)),
  loreImport: () => req<LoreImportView>("/api/memory/lore/import"),
  importLore: () => req<MemoryConfig>("/api/memory/lore/import", { method: "POST" }),
  memoryEntries: (date) =>
    req<LocalMemoryView>(`/api/memory/entries${date ? `?date=${encodeURIComponent(date)}` : ""}`),
  addMemoryEntry: (body) => req<LocalMemoryView>("/api/memory/entries", json(body)),
  updateMemoryEntry: (id, body) =>
    req<LocalMemoryView>(`/api/memory/entries/${encodeURIComponent(id)}`, json(body, "PUT")),
  deleteMemoryEntry: (id, target, date) =>
    req<LocalMemoryView>(
      `/api/memory/entries/${encodeURIComponent(id)}?target=${encodeURIComponent(target)}${date ? `&date=${encodeURIComponent(date)}` : ""}`,
      { method: "DELETE" },
    ),
  clearDoneScratchpad: (date) => req<LocalMemoryView>(`/api/memory/scratchpad/clear-done${date ? `?date=${encodeURIComponent(date)}` : ""}`, { method: "POST" }),
  items: (assistantId, before, sessionId) =>
    req<ItemsPage>(
      `/api/assistants/${encodeURIComponent(assistantId)}/items?limit=60${
        before ? `&before=${encodeURIComponent(before)}` : ""
      }${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}`,
    ),
  assistantSessions: (assistantId) =>
    req<SessionList>(`/api/assistants/${encodeURIComponent(assistantId)}/sessions`),
  createAssistantSession: (assistantId, body = {}) =>
    req<SessionMeta>(`/api/assistants/${encodeURIComponent(assistantId)}/sessions`, json(body, "POST", SESSION_WRITE_HEADERS)),
  assistantSession: (assistantId, sessionId) =>
    req<SessionMeta>(`/api/assistants/${encodeURIComponent(assistantId)}/sessions/${encodeURIComponent(sessionId)}`),
  renameAssistantSession: (assistantId, sessionId, title) =>
    req<SessionMeta>(`/api/assistants/${encodeURIComponent(assistantId)}/sessions/${encodeURIComponent(sessionId)}`, json({ title }, "PATCH", SESSION_WRITE_HEADERS)),
  archiveAssistantSession: (assistantId, sessionId) =>
    req<SessionMeta>(`/api/assistants/${encodeURIComponent(assistantId)}/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE", headers: SESSION_WRITE_HEADERS }),
  assistantSessionItems: (assistantId, sessionId, before) =>
    req<SessionItemsPage>(
      `/api/assistants/${encodeURIComponent(assistantId)}/sessions/${encodeURIComponent(sessionId)}/items?limit=60${
        before ? `&before=${encodeURIComponent(before)}` : ""
      }`,
    ),
  exportAssistant: (assistantId, topicId) =>
    req<ExportedMarkdown>(
      `/api/assistants/${encodeURIComponent(assistantId)}/export${
        topicId ? `?topicId=${encodeURIComponent(topicId)}` : ""
      }`,
    ),
  profile: (assistantId) => req<Profile>(`/api/assistants/${encodeURIComponent(assistantId)}/profile`),
  sendMessage: (assistantId, body) =>
    req<{ item: Item }>(`/api/assistants/${encodeURIComponent(assistantId)}/messages`, messageRequest(body)),
  stopAssistant: (assistantId, sessionId) =>
    req<void>(`/api/assistants/${encodeURIComponent(assistantId)}/stop`, json(sessionId ? { sessionId } : {})),
  continueAssistant: (assistantId, sessionId) =>
    req<void>(`/api/assistants/${encodeURIComponent(assistantId)}/continue`, json(sessionId ? { sessionId } : {})),
  rewindAssistant: (assistantId, beforeItemId, sessionId) =>
    req<RewindResult>(`/api/assistants/${encodeURIComponent(assistantId)}/rewind`, json({ beforeItemId, ...(sessionId ? { place: { sessionId } } : {}) })),
  markRead: (assistantId, sessionId) =>
    req<void>(`/api/assistants/${encodeURIComponent(assistantId)}/read`, json(sessionId ? { sessionId } : {})),
  createAssistant: (body) => req<{ assistant: AssistantSummary }>("/api/assistants", json(body)),
  assistantTopics: (assistantId) =>
    req<AssistantTopicSummary[]>(`/api/assistants/${encodeURIComponent(assistantId)}/topics`),
  createAssistantTopic: (assistantId, body) =>
    req<{ topic: AssistantTopicSummary; item?: Item }>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics`,
      json(body),
    ),
  renameAssistantTopic: (assistantId, topicId, title) =>
    req<AssistantTopicSummary>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}`,
      json({ title }, "PATCH"),
    ),
  closeAssistantTopic: (assistantId, topicId, body) =>
    req<AssistantTopicSummary>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/close`,
      json(body ?? {}),
    ),
  reopenAssistantTopic: (assistantId, topicId) =>
    req<AssistantTopicSummary>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/reopen`,
      { method: "POST" },
    ),
  assistantTopicItems: (assistantId, topicId, before) =>
    req<ItemsPage>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/items?limit=60${
        before ? `&before=${encodeURIComponent(before)}` : ""
      }`,
    ),
  sendAssistantTopicMessage: (assistantId, topicId, body) =>
    req<{ item: Item }>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/messages`,
      messageRequest(body),
    ),
  readAssistantTopic: (assistantId, topicId) =>
    req<void>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/read`,
      { method: "POST" },
    ),
  stopAssistantTopic: (assistantId, topicId) =>
    req<void>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/stop`,
      { method: "POST" },
    ),
  continueAssistantTopic: (assistantId, topicId) =>
    req<void>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/continue`,
      { method: "POST" },
    ),
  rewindAssistantTopic: (assistantId, topicId, beforeItemId) =>
    req<RewindResult>(
      `/api/assistants/${encodeURIComponent(assistantId)}/rewind`,
      json({ beforeItemId, place: { topicId } }),
    ),
  enableAssistantTopics: (assistantId) =>
    req<AssistantSummary>(`/api/assistants/${encodeURIComponent(assistantId)}/topic-mode`, { method: "POST" }),
  assistantTopicConfig: (assistantId, topicId) =>
    req<TopicConfigView>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/config`,
    ),
  patchAssistantTopicConfig: (assistantId, topicId, patch) =>
    req<TopicConfigView>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/config`,
      json(patch, "PATCH"),
    ),
  addAssistantTopicRule: (assistantId, topicId, body) =>
    req<{ ok: true; rule: Rule }>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules`,
      json(body),
    ),
  updateAssistantTopicRule: (assistantId, topicId, ruleId, patch) =>
    req<{ ok: true; rule: Rule }>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}`,
      json(patch, "PUT"),
    ),
  deleteAssistantTopicRule: (assistantId, topicId, ruleId) =>
    req<void>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}`,
      { method: "DELETE" },
    ),
  resetAssistantTopicRule: (assistantId, topicId, ruleId) =>
    req<void>(
      `/api/assistants/${encodeURIComponent(assistantId)}/topics/${encodeURIComponent(topicId)}/rules/${encodeURIComponent(ruleId)}/reset`,
      { method: "POST" },
    ),
  patchAssistant: (assistantId, patch) =>
    req<{ rule?: Rule }>(`/api/assistants/${encodeURIComponent(assistantId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  uploadAssistantAvatar: (assistantId, file, expectedRevision, options = {}) => {
    const form = new FormData();
    form.append("file", file);
    form.append("expectedRevision", String(expectedRevision));
    return upload<AssistantAvatarSaved>(
      `/api/assistants/${encodeURIComponent(assistantId)}/avatar`,
      form,
      { [AVATAR_WRITE_HEADER]: AVATAR_WRITE_HEADER_VALUE },
      options,
    );
  },
  setAssistantAvatarSprite: (assistantId, body) =>
    req<AssistantAvatarSaved>(`/api/assistants/${encodeURIComponent(assistantId)}/avatar`, {
      method: "PATCH",
      headers: { "content-type": "application/json", [AVATAR_WRITE_HEADER]: AVATAR_WRITE_HEADER_VALUE },
      body: JSON.stringify(body),
    }),
  archiveAssistant: (assistantId) =>
    req<void>(`/api/assistants/${encodeURIComponent(assistantId)}/archive`, { method: "POST" }),
  archive: () => req<ArchiveList>("/api/archive"),
  restoreArchive: (kind, name) => req<void>(`/api/archive/${kind}/${encodeURIComponent(name)}/restore`, { method: "POST", headers: { [ARCHIVE_WRITE_HEADER]: ARCHIVE_WRITE_HEADER_VALUE } }),
  deleteArchive: (kind, name) => req<void>(`/api/archive/${kind}/${encodeURIComponent(name)}`, { method: "DELETE", headers: { [ARCHIVE_WRITE_HEADER]: ARCHIVE_WRITE_HEADER_VALUE, [ARCHIVE_CONFIRM_HEADER]: "delete" } }),
  deleteRule: (assistantId, ruleId) =>
    req<void>(`/api/assistants/${encodeURIComponent(assistantId)}/rules/${encodeURIComponent(ruleId)}`, {
      method: "DELETE",
    }),
  retryDelegation: (id) => req<void>(`/api/delegations/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  answerApproval: (approvalId, answer) =>
    req<void>(`/api/approvals/${encodeURIComponent(approvalId)}`, json(answer)),
  answerCard: (cardId, action) =>
    req<{ card?: import("../../shared/cards.ts").CardRecord }>(`/api/cards/${encodeURIComponent(cardId)}`, json(action)),
  createDraft: (draftId, options) =>
    req<void>(`/api/drafts/${encodeURIComponent(draftId)}/create`, options ? json(options) : { method: "POST" }),
  dismissDraft: (draftId) =>
    req<void>(`/api/drafts/${encodeURIComponent(draftId)}/dismiss`, { method: "POST" }),
  createRoutine: (body) => req<{ routine: Routine }>("/api/routines", json(body)),
  patchRoutine: (routineId, patch) =>
    req<void>(`/api/routines/${encodeURIComponent(routineId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  deleteRoutine: (routineId) =>
    req<void>(`/api/routines/${encodeURIComponent(routineId)}`, { method: "DELETE" }),
  runRoutine: (routineId) =>
    req<RoutineTick | undefined>(`/api/routines/${encodeURIComponent(routineId)}/run`, { method: "POST" }),
  replyJob: (jobId, text) => req<void>(`/api/jobs/${encodeURIComponent(jobId)}/reply`, json({ text })),
  resumeJob: (jobId, text) => req<{ job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}/resume`, json(text ? { text } : {})),
  cleanupJobWorktree: (jobId, force = false) => req<{ job: Job }>(`/api/jobs/${encodeURIComponent(jobId)}/worktree/cleanup`, json({ force })),
  stopJob: (jobId) => req<void>(`/api/jobs/${encodeURIComponent(jobId)}/stop`, { method: "POST" }),
  transcript: (jobId) => req<JobTranscript>(`/api/jobs/${encodeURIComponent(jobId)}/transcript`),
  jobs: (query = {}) => {
    const params = new URLSearchParams();
    if (query.assistantId) params.set("assistantId", query.assistantId);
    if (query.groupId) params.set("groupId", query.groupId);
    if (query.topicId) params.set("topicId", query.topicId);
    if (query.exact) params.set("exact", "1");
    if (query.status) params.set("status", query.status);
    if (query.before) params.set("before", query.before);
    if (query.limit) params.set("limit", String(query.limit));
    const qs = params.toString();
    return req<JobsPage>(`/api/jobs${qs ? `?${qs}` : ""}`);
  },
  upload: async (file, target) => {
    const form = new FormData();
    form.append("file", file);
    const query = target.groupId ? `groupId=${encodeURIComponent(target.groupId)}` : `assistantId=${encodeURIComponent(target.assistantId ?? "")}`;
    const out = await req<{ file: { path: string } }>(`/api/uploads?${query}`, { method: "POST", body: form });
    if (!out.file?.path) throw new Error(t("上传响应缺少文件路径"));
    return out.file.path;
  },
  groupProfile: (id) => req<GroupProfile>(`/api/groups/${encodeURIComponent(id)}/profile`),
  groupArtifacts: (id) => req<{ artifacts: GroupArtifactMeta[] }>(`/api/groups/${encodeURIComponent(id)}/artifacts`),
  groupArtifact: (id, name) =>
    req<{ artifact: GroupArtifact }>(`/api/groups/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}`),
  saveGroupArtifact: (id, name, body) =>
    req<{ artifact: GroupArtifact }>(`/api/groups/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}`, json(body, "PUT")),
  deleteGroupArtifact: async (id, name) => {
    await req<void>(`/api/groups/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}`, { method: "DELETE" });
  },
  groupSkills: (id) => req<AssistantSkill[]>(`/api/groups/${encodeURIComponent(id)}/skills`),
  patchGroupSkill: (id, name, enabled) => req<AssistantSkill>(`/api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, json({ enabled }, "PATCH")),
  rollbackGroupSkill: (id, name) => req<AssistantSkill>(`/api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}/rollback`, { method: "POST" }),
  deleteGroupSkill: (id, name) => req<{ ok: true }>(`/api/groups/${encodeURIComponent(id)}/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  deleteGroupRule: (id, ruleId) => req<void>(`/api/groups/${encodeURIComponent(id)}/rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" }),
  resetGroupRule: (id, ruleId) => req<void>(`/api/groups/${encodeURIComponent(id)}/rules/${encodeURIComponent(ruleId)}/reset`, { method: "POST" }),
  groups: () => req<GroupSummary[]>("/api/groups"),
  createGroup: (body) => req<Group>("/api/groups", json(body)),
  patchGroup: (groupId, patch) => req<Group>(`/api/groups/${encodeURIComponent(groupId)}`, json(patch, "PATCH")),
  patchGroupMemberModels: (groupId, assistantId, patch) => req<Group>(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(assistantId)}/models`, json(patch, "PATCH")),
  archiveGroup: (groupId) => req<void>(`/api/groups/${encodeURIComponent(groupId)}/archive`, { method: "POST" }),
  createTopic: (groupId, body) => req<Group>(`/api/groups/${encodeURIComponent(groupId)}/topics`, json(body)),
  closeTopic: (topicId, body) => req<Group>(`/api/groups/${encodeURIComponent(topicId)}/close`, json(body ?? {})),
  reopenTopic: (topicId) => req<Group>(`/api/groups/${encodeURIComponent(topicId)}/reopen`, { method: "POST" }),
  groupItems: (groupId, before) =>
    req<GroupItemsPage>(
      `/api/groups/${encodeURIComponent(groupId)}/items?limit=60${before ? `&before=${encodeURIComponent(before)}` : ""}`,
    ),
  exportGroup: (groupId) => req<ExportedMarkdown>(`/api/groups/${encodeURIComponent(groupId)}/export`),
  sendGroupMessage: (groupId, body) =>
    req<{ item: GroupItem }>(`/api/groups/${encodeURIComponent(groupId)}/messages`, messageRequest(body)),
  markGroupRead: (groupId) => req<void>(`/api/groups/${encodeURIComponent(groupId)}/read`, { method: "POST" }),
  stopGroup: (groupId) => req<void>(`/api/groups/${encodeURIComponent(groupId)}/stop`, { method: "POST" }),
  continueGroupMember: (groupId, assistantId) =>
    req<void>(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(assistantId)}/continue`, { method: "POST" }),
  groupQueueAction: (groupId, action) =>
    req<{ ok: true; applied: boolean }>(`/api/groups/${encodeURIComponent(groupId)}/queue`, json({ action })),
  rewindGroup: (groupId, beforeItemId) =>
    req<RewindResult>(`/api/groups/${encodeURIComponent(groupId)}/rewind`, json({ beforeItemId })),
  rewindGroupTopic: (topicId, beforeItemId) =>
    req<RewindResult>(`/api/groups/${encodeURIComponent(topicId)}/rewind`, json({ beforeItemId })),
  fileUrl: (path, opts) =>
    `/api/files?path=${encodeURIComponent(path)}${opts?.inline ? "&inline=1" : ""}${opts?.truncate ? "&truncate=1" : ""}${opts?.thumb ? "&thumb=1" : ""}`,
  fileMeta: (path) => req<FileMeta>(`/api/files/meta?path=${encodeURIComponent(path)}`),
  jobFiles: (jobId, path) => req<JobFilesView>(`/api/jobs/${encodeURIComponent(jobId)}/files${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  jobDiff: (jobId) => req<JobDiff>(`/api/jobs/${encodeURIComponent(jobId)}/diff`),
  jobDiffFile: (jobId, path) => reqPatch(`/api/jobs/${encodeURIComponent(jobId)}/diff?path=${encodeURIComponent(path)}`),
  jobDiffPatch: (jobId) => reqPatch(`/api/jobs/${encodeURIComponent(jobId)}/diff.patch`),
  jobRevertPreview: (jobId) => req<JobRevertPreview>(`/api/jobs/${encodeURIComponent(jobId)}/revert/preview`),
  jobRevert: (jobId) => req<JobRevertResult>(`/api/jobs/${encodeURIComponent(jobId)}/revert`, json({ confirm: "revert" }, "POST", JOB_WRITE_HEADERS)),
  push: () => req<PushView>("/api/push"),
  pushStatus: () => req<PushStatusView>("/api/push/status"),
  patchPushConfig: (patch) => req<PushStatusView>("/api/push/config", json(patch, "PATCH", PUSH_WRITE_HEADERS)),
  unsubscribePushDevice: (id) => req<PushStatusView>("/api/push/unsubscribe", json({ id }, "POST", PUSH_WRITE_HEADERS)),
  testPushDevice: (id) => req<{ sent: number; removed: number }>("/api/push/test", json({ id })),
  persona: (assistantId) => req<PersonaView>(`/api/assistants/${encodeURIComponent(assistantId)}/persona`),
  patchPersona: (assistantId, persona) => req<PersonaView>(`/api/assistants/${encodeURIComponent(assistantId)}/persona`, json({ persona }, "PATCH", PERSONA_WRITE_HEADERS)),
  rollbackNotes: (assistantId, at) => req<PersonaView>(`/api/assistants/${encodeURIComponent(assistantId)}/notes/rollback`, json({ at }, "POST", PERSONA_WRITE_HEADERS)),
  // 服务端回 { device, push }：取 push 那份视图
  subscribePush: (subscription, label) =>
    req<{ push: PushView }>("/api/push/subscribe", json({ subscription, label })).then((r) => r.push),
  unsubscribePush: (endpoint) =>
    req<PushView>("/api/push/subscribe", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint }),
    }),
  visibility: (clientId, visible, target, opts) =>
    req<void>("/api/visibility", {
      ...json({ clientId, visible, target }),
      ...(opts?.keepalive ? { keepalive: true } : {}),
    }),
  events: ({ onEvent, onOpen, onReconnect, onDown }, clientId) => {
    const query = clientId ? `?clientId=${encodeURIComponent(clientId)}` : "";
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${location.host}/api/events/ws${query}`;
    let closed = false;
    let wasDown = false;
    let opened = false;
    let delay = 1000;
    let socket: WebSocket | null = null;
    let sse: EventSource | null = null;
    let useSse = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connected = () => {
      const first = !opened;
      opened = true;
      delay = 1000;
      if (wasDown) {
        wasDown = false;
        onReconnect();
      } else if (first) onOpen?.();
    };

    const deliver = (data: unknown) => {
      if (typeof data !== "string") return;
      try {
        onEvent(JSON.parse(data) as HobEvent);
      } catch {
        /* 坏事件丢弃，不影响其他事件 */
      }
    };

    const retry = (again: () => void) => {
      wasDown = true;
      onDown(t("实时连接中断，正在重连"));
      timer = setTimeout(again, delay);
      delay = Math.min(delay * 2, 15_000);
    };

    // 反向代理没配 WebSocket 升级时，握手一次都成功不了：退回这一条 SSE，页面仍只占一条连接。
    // 断网时 EventSource 自己重连；服务重启时代理回 502，它就关掉不再连，这时按退避重新建一条
    const connectSse = () => {
      if (closed) return;
      useSse = true;
      const es = new EventSource(`/api/events${query}`);
      sse = es;
      es.onmessage = (e) => {
        if (!closed && sse === es) deliver(e.data);
      };
      es.onerror = () => {
        if (closed || sse !== es) return;
        if (es.readyState !== EventSource.CLOSED) {
          wasDown = true;
          onDown(t("实时连接中断，正在重连"));
          return;
        }
        es.close();
        sse = null;
        retry(connectSse);
      };
      es.onopen = () => {
        if (!closed && sse === es) connected();
      };
    };

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.onopen = () => {
        if (!closed && socket === ws) connected();
      };
      ws.onmessage = (e) => {
        if (!closed && socket === ws) deliver(e.data);
      };
      ws.onclose = () => {
        if (closed || socket !== ws) return;
        socket = null;
        if (!opened) {
          connectSse();
          return;
        }
        retry(connect);
      };
      ws.onerror = () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      };
    };

    const onOnline = () => {
      if (closed || socket || sse) return;
      clearTimeout(timer);
      delay = 1000;
      if (useSse) connectSse();
      else connect();
    };
    globalThis.addEventListener?.("online", onOnline);
    connect();

    return () => {
      closed = true;
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", onOnline);
      const current = socket;
      socket = null;
      current?.close();
      sse?.close();
      sse = null;
    };
  },
};

/**
 * 分享包（.hobpack）的接口。写操作要带 `X-Hob-Pack-Request: 1`，服务端拿它挡跨站表单；
 * 单独成一组，不塞进 HobApi：演示（mock）里用不到，也不该让假后端去实现。
 */
const PACK_WRITE_HEADERS = { [HOBPACK_WRITE_HEADER]: HOBPACK_WRITE_HEADER_VALUE };

/** 通知的写接口（总开关 / 事件开关 / 按 id 退订）要带 `X-Hob-Push-Request: 1`，服务端拿它挡跨站表单。 */
const PUSH_WRITE_HEADERS = { [PUSH_WRITE_HEADER]: PUSH_WRITE_HEADER_VALUE };

/** 重置统计要带 `X-Hob-Stats-Request: 1`，服务端拿它挡跨站表单。 */
const STATS_WRITE_HEADERS = { [STATS_WRITE_HEADER]: STATS_WRITE_HEADER_VALUE };

/** 人格 / 工作笔记的写接口要带 `X-Hob-Persona-Request: 1`（人格锁定，只有用户能改）。 */
const PERSONA_WRITE_HEADERS = { [PERSONA_WRITE_HEADER]: PERSONA_WRITE_HEADER_VALUE };

export const hobpack = {
  /** 导出预览：返回清单、脱敏检查结果和一次性 exportId（有它才能下载）。 */
  exportPreview(body: { kind: HobpackKind; id: string; metadata?: { description?: string; author?: string; version?: string; sourceUrl?: string }; selection?: { includeMemory?: boolean; includeKnowledge?: boolean } }): Promise<HobpackExportPreview> {
    return req<HobpackExportPreview>("/api/packs/export/preview", json(body, "POST", PACK_WRITE_HEADERS));
  },
  /** 下载预览时算过哈希的那份字节；过期（410）会抛 ApiError。 */
  exportBytes(exportId: string): Promise<ArrayBuffer> {
    return reqBytes(`/api/packs/exports/${encodeURIComponent(exportId)}/download`);
  },
  /** 上传 ZIP 原始字节做检查（不要 base64）。 */
  inspect(bytes: ArrayBuffer): Promise<HobpackInspectResult> {
    return req<HobpackInspectResult>("/api/packs/inspect", {
      method: "POST",
      headers: { "content-type": "application/zip", ...PACK_WRITE_HEADERS },
      body: bytes,
    });
  },
  /** 改选择后重算预览，计划版本加一。 */
  plan(importId: string, expectedRevision: number, choices: HobpackChoices): Promise<HobpackPlanResult> {
    return req<HobpackPlanResult>("/api/packs/plan", json({ importId, expectedRevision, choices }, "POST", PACK_WRITE_HEADERS));
  },
  /** 逐页看包里的文本文件（脚本、SKILL.md、参考资料）；path 用包内相对路径。 */
  file(importId: string, path: string): Promise<{ path: string; sha256: string; text: string }> {
    return req<{ path: string; sha256: string; text: string }>(`/api/packs/imports/${encodeURIComponent(importId)}/files?path=${encodeURIComponent(path)}`);
  },
  /** 提交导入；同一个 importId + 哈希重试返回同一份结果。 */
  commit(body: HobpackImportRequest): Promise<HobpackImportResult> {
    return req<HobpackImportResult>("/api/packs/import", json(body, "POST", PACK_WRITE_HEADERS));
  },
};

const COMMUNITY_WRITE_HEADERS = { [COMMUNITY_WRITE_HEADER]: COMMUNITY_WRITE_HEADER_VALUE };

function queryString(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/**
 * 助手与群社区市场。索引在远端，服务端拉好快照、筛选排序分页也都在服务端做；
 * 安装只负责「下载 + 校验 + 建导入暂存」，逐项确认仍旧走 /api/packs/*。
 */
export const community = {
  list(query: CommunityListQuery = {}): Promise<CommunityListResult> {
    return req<CommunityListResult>(`/api/community/packages${queryString({
      kind: query.kind,
      category: query.category,
      q: query.q,
      sort: query.sort,
      page: query.page,
      pageSize: query.pageSize,
      includeWithdrawn: query.includeWithdrawn ? 1 : undefined,
    })}`);
  },
  detail(id: string): Promise<CommunityDetailResult> {
    return req<CommunityDetailResult>(`/api/community/packages/${encodeURIComponent(id)}`);
  },
  /** 按需读包内一个文本文件（内容清单里点开某一项时才读，单次 ≤ 32 KiB）。 */
  content(id: string, path: string, version?: string): Promise<CommunityPackContent> {
    return req<CommunityPackContent>(`/api/community/packages/${encodeURIComponent(id)}/content${queryString({ path, version })}`);
  },
  /** 下载 + 校验 + 建导入暂存；返回的东西和上传文件后的检查结果一样。 */
  install(id: string, version?: string): Promise<CommunityInstallResult> {
    return req<CommunityInstallResult>(`/api/community/install/${encodeURIComponent(id)}`, json(version ? { version } : {}, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 发布前预览：同一份字节的「别人会看到什么」+ 敏感命中（含掩码）+ ackToken。 */
  publishPreview(body: CommunityPublishPreviewRequest): Promise<CommunityPublishPreview> {
    return req<CommunityPublishPreview>("/api/community/publish/preview", json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },
  publish(body: CommunityPublishRequest): Promise<CommunityPublishResult> {
    return req<CommunityPublishResult>("/api/community/publish", json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },
  settings(): Promise<CommunitySettingsView> {
    return req<CommunitySettingsView>("/api/community/settings");
  },
  saveSettings(patch: CommunitySettingsPatch): Promise<CommunitySettingsView> {
    return req<CommunitySettingsView>("/api/community/settings", json(patch, "PUT", COMMUNITY_WRITE_HEADERS));
  },
  refresh(): Promise<{ snapshot: CommunitySnapshot }> {
    return req<{ snapshot: CommunitySnapshot }>("/api/community/refresh", json({}, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 服务端安装账本（「我安装的」的事实来源）。 */
  installs(): Promise<{ installs: CommunityInstallView[] }> {
    return req<{ installs: CommunityInstallView[] }>("/api/community/installs");
  },
  /** localStorage 旧记录一次性迁移：只写目标 id 和版本，baseline 标 unknown。 */
  importLocal(records: CommunityLocalInstallRecordV1[]): Promise<CommunityImportLocalResult> {
    return req<CommunityImportLocalResult>("/api/community/installs/import-local", json({ records }, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 启用隔离区里的技能：带脚本的要逐个给 retainDisabled / skip 决定。 */
  activate(id: string, body: CommunityActivateRequest): Promise<CommunityActivateResult> {
    return req<CommunityActivateResult>(`/api/community/installs/${encodeURIComponent(id)}/activate`, json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 卸载：服务端按「先校验 → 再归档 → 最后删」执行，返回每一步的结果。 */
  uninstall(id: string, body: { deleteSkills?: boolean } = {}): Promise<CommunityUninstallResult> {
    return req<CommunityUninstallResult>(`/api/community/installs/${encodeURIComponent(id)}/uninstall`, json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },

  upgradePlan(id: string, version?: string): Promise<CommunityUpgradePlan> {
    return req<CommunityUpgradePlan>(`/api/community/installs/${encodeURIComponent(id)}/upgrade/plan`, json(version ? { version } : {}, "POST", COMMUNITY_WRITE_HEADERS));
  },

  upgrade(id: string, body: CommunityUpgradeRequest): Promise<CommunityUpgradeResult> {
    return req<CommunityUpgradeResult>(`/api/community/installs/${encodeURIComponent(id)}/upgrade`, json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },

  rollback(id: string, body: CommunityRollbackRequest): Promise<CommunityRollbackResult> {
    return req<CommunityRollbackResult>(`/api/community/installs/${encodeURIComponent(id)}/rollback`, json(body, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 把一条导入记忆并进全局记忆（逐条选，不自动并）。 */
  mergeMemory(id: string, entryId: string): Promise<CommunityMemoryMergeResult> {
    return req<CommunityMemoryMergeResult>(`/api/community/installs/${encodeURIComponent(id)}/memory/${encodeURIComponent(entryId)}/merge`, json({}, "POST", COMMUNITY_WRITE_HEADERS));
  },
  /** 只删账本记录，不动本地助手/群。 */
  forgetInstall(id: string): Promise<{ ok: true }> {
    return req<{ ok: true }>(`/api/community/installs/${encodeURIComponent(id)}`, { method: "DELETE", headers: COMMUNITY_WRITE_HEADERS });
  },

  // ---------- 作者管理（设计 §3.6） ----------

  /** 我发布的：本地发布账本 ∩ 索引（索引拿不到时用账本兜底并标 stale）。 */
  mine(): Promise<CommunityMineResult> {
    return req<CommunityMineResult>("/api/community/mine");
  },
  /** 改元数据：只改所有版本共有的字段（简介 / 标签 / 分类 / 来源链接等）。 */
  editMine(id: string, patch: CommunityMinePatch): Promise<CommunityMineEditResult> {
    return req<CommunityMineEditResult>(`/api/community/mine/${encodeURIComponent(id)}`, json(patch, "PATCH", COMMUNITY_WRITE_HEADERS));
  },
  /** 单版本下架：只撤指定版本，不是整个 id。 */
  withdrawVersion(id: string, version: string): Promise<CommunityVersionWithdrawResult> {
    return req<CommunityVersionWithdrawResult>(`/api/community/mine/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/withdraw`, json({}, "POST", COMMUNITY_WRITE_HEADERS));
  },
};

/**
 * 助手上下文的用量 / 整理 / 清空（契约见 shared/context.ts）。写操作要带 `X-Hob-Context-Request: 1`，
 * 服务端拿它挡跨站表单；单独成一组，不塞进 HobApi：演示（mock）里用不到，也不该让假后端去实现。
 */
const CONTEXT_WRITE_HEADERS = { [CONTEXT_WRITE_HEADER]: CONTEXT_WRITE_HEADER_VALUE };

export const contextApi = {
  /** 当前上下文的用量；助手话题带上 topicId，群会话带上 groupId。 */
  usage(assistantId: string, topicId?: string, groupId?: string, sessionId?: string): Promise<ContextUsage> {
    return req<ContextUsage>(`/api/assistants/${encodeURIComponent(assistantId)}/context${queryString({ topicId, groupId, sessionId })}`);
  },
  /** 手动整理一次：正在回复或已经在整理时服务端给 409。 */
  compact(assistantId: string, topicId?: string, groupId?: string, sessionId?: string): Promise<CompactContextResult> {
    return req<CompactContextResult>(`/api/assistants/${encodeURIComponent(assistantId)}/compact`, json({ ...(topicId ? { topicId } : {}), ...(groupId ? { groupId } : {}), ...(sessionId ? { sessionId } : {}) }, "POST", CONTEXT_WRITE_HEADERS));
  },
  /** 清空对话历史：破坏性操作，请求体固定带 confirm（服务端也认这个）。群会话只清这个成员在这个群里的那一份。 */
  reset(assistantId: string, options: { keepSummary?: boolean; topicId?: string; groupId?: string; sessionId?: string } = {}): Promise<ResetContextResult> {
    const body = { confirm: CONTEXT_RESET_CONFIRM, ...(options.keepSummary !== undefined ? { keepSummary: options.keepSummary } : {}), ...(options.topicId ? { topicId: options.topicId } : {}), ...(options.groupId ? { groupId: options.groupId } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}) };
    return req<ResetContextResult>(`/api/assistants/${encodeURIComponent(assistantId)}/context/reset`, json(body, "POST", CONTEXT_WRITE_HEADERS));
  },
  /** 群的整体视图：每个成员各一份上下文，时间线只用于显示（不是共享上下文占用）。 */
  groupView(groupId: string): Promise<GroupContextView> {
    return req<GroupContextView>(`/api/groups/${encodeURIComponent(groupId)}/context`);
  },
};
