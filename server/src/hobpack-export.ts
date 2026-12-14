// 导出：按内容白名单把助手或群重新组装成 .hobpack（manifest.json + 白名单文件），
// 头像重编码成 WebP 去重后放进 assets/，导出前跑一遍脱敏扫描。
// 快照只存在内存里（30 分钟、最多 8 份），下载拿到的就是预览时算过哈希的同一份字节。
import { existsSync } from "node:fs";
import {
  HOBPACK_ERROR_CODES,
  HOBPACK_MAX_BYTES,
  HOBPACK_SCHEMA_VERSION,
  HOBPACK_MAX_MEMORY_BYTES,
  hobpackFilename,
  packPathAllowed,
  type HobpackExportPreview,
  type HobpackExportSummary,
  type HobpackGroupFile,
  type HobpackIssue,
  type HobpackKind,
  type HobpackManifest,
  type HobpackModelUse,
  type HobpackProfile,
  type HobpackTopicFile,
} from "../../shared/hobpack.ts";
import { personaOf } from "../../shared/persona.ts";
import type { ModelPick, Rule } from "../../shared/types.ts";
import { readAvatarBytes, normalizeAvatar } from "./assistant-avatars.ts";
import { assistantSkillsDir, groupSkillsDir, listSkills } from "./assistant-skills.ts";
import { HobpackError, issue, validateManifest } from "./hobpack-schema.ts";
import { scanJson, scanText } from "./hobpack-scan.ts";
import { collectSkill, renderSkillMd } from "./hobpack-skills.ts";
import { readZip, sha256Hex, writeZip } from "./hobpack-zip.ts";
import type { HobRuntime } from "./runtime.ts";
import { readCurrentVersion } from "./update-check.ts";
import { collectAssistantMemory } from "./community-memory.ts";
import { selectKnowledgeBudget } from "./hobpack-budget.ts";
import type { KnowledgePackCandidate } from "./knowledge.ts";

export interface ExportSelection {
  includeAvatar?: boolean;
  includeMemory?: boolean;
  includeKnowledge?: boolean;
  assistantRules?: string[];
  groupRules?: string[];
  skills?: { ownerId: string; name: string }[];
  topics?: string[];
}

export interface ExportRequest {
  kind: HobpackKind;
  id: string;
  metadata?: { description?: string; author?: string; version?: string; sourceUrl?: string };
  selection?: ExportSelection;
}

export interface BuiltPack {
  bytes: Uint8Array;
  manifest: HobpackManifest;
  files: { path: string; data: Uint8Array }[];
  issues: HobpackIssue[];
  summary: HobpackExportSummary;
  blocked: boolean;
}

const encoder = new TextEncoder();
const AUTHORIZATION_RULE = /(?:不用先问我|不需要先问我|直接执行[:：]|不用问我|别问我|不要问我|自动发送|自动外发|auto-?send|without asking|don'?t ask (?:me|first)|no need to ask)/i;

/** 规则里的授权句式不进包：这条规则本来就不该跟着分享。 */
function packRules(rules: Rule[], selected: string[] | undefined, path: string, issues: HobpackIssue[]): { rules: { ref: string; text: string }[]; refById: Map<string, string> } {
  const picked = selected ? rules.filter((rule) => selected.includes(rule.id)) : rules;
  const out: { ref: string; text: string }[] = [];
  const refById = new Map<string, string>();
  for (const rule of picked) {
    if (AUTHORIZATION_RULE.test(rule.text)) {
      issues.push(issue("warn", "export.rule.authorization", "规则里有「直接执行 / 不用先问我」这类授权措辞，已从包里剔除", { path, action: "removed" }));
      continue;
    }
    if ([...rule.text].length > 1000) {
      issues.push(issue("warn", "export.rule.too-long", "规则超过 1000 字，已从包里剔除", { path, action: "removed" }));
      continue;
    }
    const ref = `r${out.length + 1}`;
    out.push({ ref, text: rule.text.trim() });
    refById.set(rule.id, ref);
    if (out.length >= 100) break;
  }
  return { rules: out, refById };
}

function addModels(target: Map<string, Set<HobpackModelUse>>, pick: ModelPick | undefined, use: HobpackModelUse): void {
  if (!pick?.ref) return;
  const uses = target.get(pick.ref) ?? new Set<HobpackModelUse>();
  uses.add(use);
  target.set(pick.ref, uses);
}

function modelList(target: Map<string, Set<HobpackModelUse>>): { ref: string; uses: HobpackModelUse[] }[] {
  const order: HobpackModelUse[] = ["conversation", "work", "allowed"];
  return [...target.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([ref, uses]) => ({ ref, uses: order.filter((use) => uses.has(use)) }));
}

interface Owner {
  /** 包内引用（assistantRef），群自己的技能用 "group"。 */
  ref: string;
  /** 归档路径前缀。 */
  path: string;
  /** 技能目录（绝对路径）。 */
  dir: string;
  /** 选择里用的 ownerId（源实例的 id）。 */
  sourceId: string;
}

function jsonFile(files: { path: string; data: Uint8Array }[], path: string, value: unknown): void {
  files.push({ path, data: encoder.encode(JSON.stringify(value)) });
}

/** 组一个包：所有文件先进内存，再统一算清单和 ZIP。 */
export async function buildPack(runtime: HobRuntime, request: ExportRequest): Promise<BuiltPack> {
  const issues: HobpackIssue[] = [];
  const files: { path: string; data: Uint8Array }[] = [];
  const models = new Map<string, Set<HobpackModelUse>>();
  const metadata = request.metadata ?? {};
  const description = typeof metadata.description === "string" ? metadata.description.slice(0, 500) : "";
  const author = (typeof metadata.author === "string" && metadata.author.trim() ? metadata.author.trim() : "Hob 用户").slice(0, 80);
  const version = typeof metadata.version === "string" && metadata.version.trim() ? metadata.version.trim() : "1.0.0";
  let name: string;
  let kind = request.kind;
  let assistantRef: string | undefined;
  let avatarPath: string | undefined;
  let skillCount = 0;
  let scriptFileCount = 0;
  let ruleCount = 0;
  let topicCount = 0;
  let memoryCount = 0;
  let knowledgeCount = 0;
  let skippedKnowledgeCount = 0;
  const memoryItems: { title: string; chars: number }[] = [];
  const knowledgeItems: { name: string; collection: string; chars: number }[] = [];
  const sourceAssistantIds: string[] = [];

  if (kind === "assistant") {
    const assistant = runtime.store.assistant(request.id);
    if (!assistant) throw new HobpackError(404, HOBPACK_ERROR_CODES.notFound, "助手不存在");
    name = assistant.name;
    sourceAssistantIds.push(assistant.id);
    assistantRef = "a1";
    const owner: Owner = { ref: assistantRef, path: `assistants/${assistantRef}`, dir: assistantSkillsDir(runtime.home, assistant.id), sourceId: assistant.id };
    const profile: HobpackProfile = { name: assistant.name };
    if (assistant.duty) profile.duty = assistant.duty;
    if (assistant.dutyLong) profile.dutyLong = assistant.dutyLong;
    const persona = personaOf(assistant);
    if (persona) profile.persona = persona;
    if (assistant.workingNotes) profile.workingNotes = assistant.workingNotes.slice(0, 2000);
    if (assistant.sprite) profile.sprite = assistant.sprite;
    if (assistant.abilities) profile.abilities = { exec: assistant.abilities.exec, write: assistant.abilities.write, image: assistant.abilities.image };
    if (assistant.topics) profile.topics = true;
    if (assistant.models) {
      profile.models = {
        ...(assistant.models.conversation ? { conversation: assistant.models.conversation } : {}),
        ...(assistant.models.work ? { work: assistant.models.work } : {}),
        ...(assistant.models.allowed ? { allowed: assistant.models.allowed } : {}),
      };
      addModels(models, assistant.models.conversation, "conversation");
      addModels(models, assistant.models.work, "work");
      for (const ref of assistant.models.allowed ?? []) addModels(models, { ref, thinking: "off" }, "allowed");
    }
    const avatar = await exportAvatar(runtime, assistant.id, request.selection?.includeAvatar !== false, issues);
    if (avatar) {
      files.push({ path: avatar.path, data: avatar.data });
      profile.avatarImage = { path: avatar.path };
      avatarPath = avatar.path;
    }
    const { rules } = packRules(runtime.store.rules(assistant.id), request.selection?.assistantRules, `${owner.path}/rules.json`, issues);
    ruleCount += rules.length;
    jsonFile(files, `${owner.path}/profile.json`, profile);
    if (rules.length) jsonFile(files, `${owner.path}/rules.json`, rules);
    const counts = exportSkills(runtime, owner, request.selection, files, issues);
    skillCount += counts.skills;
    scriptFileCount += counts.scripts;
  } else {
    const group = runtime.store.group(request.id);
    if (!group) throw new HobpackError(404, HOBPACK_ERROR_CODES.notFound, "群不存在");
    if (group.parentId) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "只能导出根群，话题不能单独打包");
    name = group.name;
    const members: { ref: string; id: string }[] = [];
    for (const memberId of group.members) {
      const member = runtime.store.assistant(memberId);
      if (!member) {
        issues.push(issue("warn", "export.member.missing", "群成员已经不在了，已从包里去掉", { path: "group/group.json", action: "removed" }));
        continue;
      }
      members.push({ ref: `a${members.length + 1}`, id: memberId });
      sourceAssistantIds.push(memberId);
    }
    if (!members.length) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "群里没有可打包的成员");
    const ownerEntry = members.find((member) => member.id === group.ownerId);
    if (!ownerEntry) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "群主已经不在了，无法打包");
    const refOf = new Map(members.map((member) => [member.id, member.ref]));
    const groupFile: HobpackGroupFile = {
      name: group.name,
      purpose: group.purpose,
      ownerRef: ownerEntry.ref,
      members: members.map((member) => member.ref),
    };
    if (group.replyMode) groupFile.replyMode = group.replyMode;
    if (group.models) {
      groupFile.models = { ...(group.models.conversation ? { conversation: group.models.conversation } : {}), ...(group.models.work ? { work: group.models.work } : {}) };
      addModels(models, group.models.conversation, "conversation");
      addModels(models, group.models.work, "work");
    }
    if (group.memberModels) {
      const map: Record<string, { work?: ModelPick }> = {};
      for (const [memberId, entry] of Object.entries(group.memberModels)) {
        const ref = refOf.get(memberId);
        if (!ref || !entry?.work) continue;
        map[ref] = { work: entry.work };
        addModels(models, entry.work, "work");
      }
      if (Object.keys(map).length) groupFile.memberModels = map;
    }
    const packedGroupRules = packRules(runtime.store.groupParentRules(group.id), request.selection?.groupRules, "group/rules.json", issues);
    const groupRules = packedGroupRules.rules;
    ruleCount += groupRules.length;
    jsonFile(files, "group/group.json", groupFile);
    if (groupRules.length) jsonFile(files, "group/rules.json", groupRules);

    for (const member of members) {
      const assistant = runtime.store.assistant(member.id)!;
      const owner: Owner = { ref: member.ref, path: `assistants/${member.ref}`, dir: assistantSkillsDir(runtime.home, member.id), sourceId: member.id };
      const profile: HobpackProfile = { name: assistant.name };
      if (assistant.duty) profile.duty = assistant.duty;
      if (assistant.dutyLong) profile.dutyLong = assistant.dutyLong;
      const persona = personaOf(assistant);
      if (persona) profile.persona = persona;
      if (assistant.workingNotes) profile.workingNotes = assistant.workingNotes.slice(0, 2000);
      if (assistant.sprite) profile.sprite = assistant.sprite;
      if (assistant.abilities) profile.abilities = { exec: assistant.abilities.exec, write: assistant.abilities.write, image: assistant.abilities.image };
      if (assistant.topics) profile.topics = true;
      if (assistant.models) {
        profile.models = {
          ...(assistant.models.conversation ? { conversation: assistant.models.conversation } : {}),
          ...(assistant.models.work ? { work: assistant.models.work } : {}),
          ...(assistant.models.allowed ? { allowed: assistant.models.allowed } : {}),
        };
        addModels(models, assistant.models.conversation, "conversation");
        addModels(models, assistant.models.work, "work");
        for (const ref of assistant.models.allowed ?? []) addModels(models, { ref, thinking: "off" }, "allowed");
      }
      const avatar = await exportAvatar(runtime, assistant.id, request.selection?.includeAvatar !== false, issues);
      if (avatar) {
        files.push({ path: avatar.path, data: avatar.data });
        profile.avatarImage = { path: avatar.path };
        if (member.ref === ownerEntry.ref) avatarPath = avatar.path;
      }
      const { rules } = packRules(runtime.store.rules(assistant.id), request.selection?.assistantRules, `${owner.path}/rules.json`, issues);
      ruleCount += rules.length;
      jsonFile(files, `${owner.path}/profile.json`, profile);
      if (rules.length) jsonFile(files, `${owner.path}/rules.json`, rules);
      const counts = exportSkills(runtime, owner, request.selection, files, issues);
      skillCount += counts.skills;
      scriptFileCount += counts.scripts;
    }

    // 群自己的技能（根群目录）
    const groupOwner: Owner = { ref: "group", path: "group", dir: groupSkillsDir(runtime.home, group.id), sourceId: group.id };
    const groupCounts = exportSkills(runtime, groupOwner, request.selection, files, issues);
    skillCount += groupCounts.skills;
    scriptFileCount += groupCounts.scripts;

    // 话题模板：默认不带，勾选才带，只带配置
    const topicIds = request.selection?.topics ?? [];
    if (topicIds.length) {
      const topics: HobpackTopicFile[] = [];
      for (const topicId of topicIds) {
        const topic = runtime.store.group(topicId);
        if (!topic?.parentId || topic.parentId !== group.id) {
          issues.push(issue("warn", "export.topic.invalid", "选中的话题不属于这个群，已跳过", { action: "skipped" }));
          continue;
        }
        const entry: HobpackTopicFile = { ref: `t${topics.length + 1}`, name: topic.name };
        const overrides: NonNullable<HobpackTopicFile["overrides"]> = {};
        const raw = topic.overrides ?? {};
        if (raw.models) {
          overrides.models = { ...(raw.models.conversation ? { conversation: raw.models.conversation } : {}), ...(raw.models.work ? { work: raw.models.work } : {}) };
          addModels(models, raw.models.conversation, "conversation");
          addModels(models, raw.models.work, "work");
        }
        if (raw.memberModels) {
          const map: Record<string, { work?: ModelPick }> = {};
          for (const [memberId, value] of Object.entries(raw.memberModels)) {
            const ref = refOf.get(memberId);
            if (!ref || !value?.work) continue;
            map[ref] = { work: value.work };
            addModels(models, value.work, "work");
          }
          if (Object.keys(map).length) overrides.memberModels = map;
        }
        if (raw.replyMode) overrides.replyMode = raw.replyMode;
        if (Object.keys(overrides).length) entry.overrides = overrides;
        const ruleOverrides = runtime.store.groupRuleOverrides(topicId);
        const own = ruleOverrides.own
          .filter((rule) => !AUTHORIZATION_RULE.test(rule.text))
          .slice(0, 100)
          .map((rule, index) => ({ ref: `r${index + 1}`, text: rule.text.trim() }));
        const changed: Record<string, string> = {};
        for (const [parentId, value] of Object.entries(ruleOverrides.changed ?? {})) {
          if (!value?.text || AUTHORIZATION_RULE.test(value.text)) continue;
          const ref = packedGroupRules.refById.get(parentId);
          if (ref) changed[ref] = value.text;
        }
        const hidden = Object.keys(ruleOverrides.hidden ?? {}).flatMap((parentId) => {
          const ref = packedGroupRules.refById.get(parentId);
          return ref ? [ref] : [];
        });
        if (own.length || Object.keys(changed).length || hidden.length) entry.ruleOverrides = { own, changed, hidden };
        topics.push(entry);
        topicCount += 1;
      }
      if (topics.length) jsonFile(files, "group/topics.json", topics);
    }
  }

  // v2 记忆：只带明确归属于本助手的条目，不把第三方内容写回全局 MEMORY.md。
  if (request.selection?.includeMemory !== false) {
    for (const [index, sourceId] of sourceAssistantIds.entries()) {
      const ref = kind === "assistant" ? "a1" : `a${index + 1}`;
      const memory = collectAssistantMemory(runtime.home, sourceId, ref);
      issues.push(...memory.issues);
      if (encoder.encode(memory.text).byteLength > HOBPACK_MAX_MEMORY_BYTES) {
        issues.push(issue("warn", "export.memory.budget", "助手记忆超过 256 KiB，已跳过", { path: `assistants/${ref}/memory.md`, action: "skipped" }));
        continue;
      }
      if (!memory.text) continue;
      const path = `assistants/${ref}/memory.md`;
      files.push({ path, data: encoder.encode(memory.text) });
      memoryCount += memory.entries.length;
      for (const entry of memory.entries) {
        memoryItems.push({ title: [...entry.text].slice(0, 40).join(""), chars: [...entry.text].length });
        issues.push(...scanText({ path, text: entry.text }));
      }
    }
  }

  // v2 知识库：只打包文本类，按最近更新时间排序并在 5 MiB 处截断。
  // 没打包的文档汇总成一条 warn（原来每篇一条，47 篇会刷满预览页），明细放 items 里点开看。
  if (request.selection?.includeKnowledge !== false && sourceAssistantIds.length) {
    const skippedKnowledge: string[] = [];
    const exported = await runtime.knowledge.exportForAssistants(sourceAssistantIds);
    for (const skipped of exported.skipped) {
      skippedKnowledgeCount += 1;
      skippedKnowledge.push(`${skipped.name}：${skipped.reason}`);
    }
    const budget = selectKnowledgeBudget(exported.candidates.map((candidate) => ({ candidate, name: candidate.entry.name, collectionId: candidate.collection.id, content: candidate.content })));
    for (const skipped of budget.skipped) {
      skippedKnowledgeCount += 1;
      skippedKnowledge.push(`${skipped.candidate.name}：${skipped.reason}`);
    }
    const collections = new Map<string, { id: string; name: string; description?: string; domain?: string }>();
    const collectionIds = new Map<string, string>();
    const packed: { id: string; name: string; description?: string; kind: string; collection: string; tags?: string[]; sourceRef?: string; hash: string; size: number }[] = [];
    const blobs = new Map<string, { path: string; data: Uint8Array }>();
    const extension = (candidate: KnowledgePackCandidate): string => {
      const source = candidate.entry.path.split(".").pop()?.toLowerCase() ?? "";
      return /^[a-z0-9]{1,8}$/.test(source) ? source : (({ markdown: "md", text: "txt", code: "txt", csv: "csv", json: "json", html: "html", xml: "xml" } as Record<string, string>)[candidate.entry.kind] ?? "txt");
    };
    for (const packedCandidate of budget.selected) {
      const candidate = packedCandidate.candidate;
      const decoded = new TextDecoder("utf-8", { fatal: true });
      let text: string;
      try { text = decoded.decode(candidate.content); } catch {
        skippedKnowledgeCount += 1;
        skippedKnowledge.push(`${candidate.entry.name}：正文不是合法 UTF-8`);
        continue;
      }
      const hash = sha256Hex(candidate.content);
      let blob = blobs.get(hash);
      if (!blob) {
        blob = { path: `knowledge/blobs/${hash}.${extension(candidate)}`, data: candidate.content };
        blobs.set(hash, blob);
      }
      const collectionId = collectionIds.get(candidate.collection.id) ?? `kc${collections.size + 1}`;
      if (!collectionIds.has(candidate.collection.id)) {
        collectionIds.set(candidate.collection.id, collectionId);
        collections.set(collectionId, { id: collectionId, name: candidate.collection.name, ...(candidate.collection.description ? { description: candidate.collection.description } : {}), ...(candidate.collection.domain ? { domain: candidate.collection.domain } : {}) });
      }
      issues.push(...scanText({ path: blob.path, text }));
      packed.push({ id: `k${packed.length + 1}`, name: candidate.entry.name, ...(candidate.entry.description ? { description: candidate.entry.description } : {}), kind: candidate.entry.kind, collection: collectionId, ...(candidate.entry.tags?.length ? { tags: candidate.entry.tags.slice(0, 30) } : {}), ...(candidate.entry.sourceRef ? { sourceRef: candidate.entry.sourceRef } : {}), hash, size: blob.data.byteLength });
      knowledgeItems.push({ name: candidate.entry.name, collection: candidate.collection.name, chars: text.length });
    }
    const entriesJson = encoder.encode(JSON.stringify(packed));
    const collectionsJson = encoder.encode(JSON.stringify([...collections.values()]));
    if (packed.length && entriesJson.byteLength <= 64 * 1024 && collectionsJson.byteLength <= 16 * 1024) {
      jsonFile(files, "knowledge/entries.json", packed);
      jsonFile(files, "knowledge/collections.json", [...collections.values()]);
      for (const value of blobs.values()) files.push(value);
      knowledgeCount = packed.length;
    } else if (packed.length) {
      throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "知识库清单超过 .hobpack v2 上限");
    }
    if (skippedKnowledge.length) {
      issues.push(issue("warn", "export.knowledge.skipped", `${skippedKnowledge.length} 篇知识库文档没有打包`, { path: "knowledge/entries.json", action: "skipped", items: skippedKnowledge }));
    }
  }

  // 清单：先算每个文件的大小和哈希
  const fileEntries: Record<string, { size: number; sha256: string }> = {};
  for (const file of files) {
    if (file.path === "manifest.json") throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "文件列表里不能有 manifest.json");
    if (!packPathAllowed(file.path)) throw new HobpackError(422, HOBPACK_ERROR_CODES.pathRejected, `不在白名单里的路径：${file.path.slice(0, 120)}`);
    if (fileEntries[file.path]) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "导出时出现重复文件");
    fileEntries[file.path] = { size: file.data.byteLength, sha256: sha256Hex(file.data) };
  }
  const manifest: HobpackManifest = {
    schemaVersion: HOBPACK_SCHEMA_VERSION,
    kind,
    name,
    description,
    author: { name: author },
    version,
    createdAt: new Date().toISOString(),
    ...(metadata.sourceUrl ? { sourceUrl: metadata.sourceUrl } : {}),
    minHobVersion: readCurrentVersion(),
    models: modelList(models),
    ...(assistantRef ? { assistantRef } : {}),
    ...(avatarPath ? { icon: { path: avatarPath } } : {}),
    files: fileEntries,
  };

  // 清单本身也要过一遍校验（导出器自己写错时早点发现）
  const parsed = validateManifest(manifest, { currentVersion: readCurrentVersion() });
  issues.push(...parsed.issues);

  // 脱敏扫描：JSON 按字段扫，技能正文和脚本按行扫
  for (const file of files) {
    if (file.path.endsWith(".json")) {
      let parsedJson: unknown;
      try { parsedJson = JSON.parse(new TextDecoder().decode(file.data)); } catch { continue; }
      issues.push(...scanJson(parsedJson, file.path));
      continue;
    }
    const text = new TextDecoder().decode(file.data);
    issues.push(...scanText({ path: file.path, text }));
  }

  const entries = [{ path: "manifest.json", data: encoder.encode(JSON.stringify(manifest, null, 2)) }, ...files];
  let bytes: Uint8Array;
  try {
    bytes = writeZip(entries);
  } catch (error) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.tooLarge, `打包失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const blocked = bytes.byteLength > HOBPACK_MAX_BYTES;
  if (blocked) issues.push(issue("block", "export.too-large", "包超过 10 MiB，请减少技能或附件后再导出", { action: "blocked" }));
  // 自己读一遍，确认写出来的 ZIP 能按同样的规则读回（也顺便验证清单与字节一致）
  if (!blocked) {
    try {
      const roundTrip = readZip(bytes, { maxEntryBytes: 30 * 1024 * 1024 });
      const seen = new Set(roundTrip.map((entry) => entry.path));
      for (const [path, entry] of Object.entries(fileEntries)) {
        const actual = roundTrip.find((item) => item.path === path);
        if (!actual || sha256Hex(actual.data) !== entry.sha256) {
          throw new HobpackError(500, HOBPACK_ERROR_CODES.writeFailed, "导出自检失败：包内容与清单不一致");
        }
      }
      if (seen.size !== Object.keys(fileEntries).length + 1) throw new HobpackError(500, HOBPACK_ERROR_CODES.writeFailed, "导出自检失败：条目数不对");
    } catch (error) {
      if (error instanceof HobpackError) throw error;
      throw new HobpackError(500, HOBPACK_ERROR_CODES.writeFailed, `导出自检失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const summary: HobpackExportSummary = {
    kind,
    name,
    description,
    author,
    version,
    assistantCount: kind === "assistant" ? 1 : Object.keys(fileEntries).filter((path) => path.endsWith("/profile.json")).length,
    ruleCount,
    skillCount,
    scriptFileCount,
    topicCount,
    hasAvatar: Boolean(avatarPath),
    sizeBytes: bytes.byteLength,
    entryCount: entries.length,
    models: manifest.models.map((entry) => entry.ref),
    memoryCount,
    knowledgeCount,
    skippedKnowledgeCount,
    memoryItems,
    knowledgeItems,
  };
  return { bytes, manifest, files, issues, summary, blocked };
}

function exportSkills(runtime: HobRuntime, owner: Owner, selection: ExportSelection | undefined, files: { path: string; data: Uint8Array }[], issues: HobpackIssue[]): { skills: number; scripts: number } {
  let dir: string;
  try { dir = owner.dir; }
  catch { return { skills: 0, scripts: 0 }; }
  if (!existsSync(dir)) return { skills: 0, scripts: 0 };
  let skills;
  try { skills = listSkills(dir); }
  catch {
    issues.push(issue("warn", "export.skill.index", "技能索引读不出来，已跳过这个对象的技能", { path: owner.path, action: "skipped" }));
    return { skills: 0, scripts: 0 };
  }
  let count = 0;
  let scripts = 0;
  for (const skill of skills) {
    if (selection?.skills && !selection.skills.some((item) => item.ownerId === owner.sourceId && item.name === skill.name)) continue;
    const collected = collectSkill(dir, skill.name, owner.path);
    if ("error" in collected) {
      issues.push(issue("warn", "export.skill.invalid", `技能「${skill.name}」没有打包：${collected.error}`, { path: `${owner.path}/skills/${skill.name}`, action: "skipped" }));
      continue;
    }
    const base = `${owner.path}/skills/${collected.name}`;
    files.push({ path: `${base}/SKILL.md`, data: encoder.encode(renderSkillMd({ name: collected.name, description: collected.head.description, title: collected.head.title }, collected.head.body)) });
    for (const file of collected.files) {
      files.push({ path: `${base}/${file.path}`, data: file.data });
      if (file.path.startsWith("scripts/")) scripts += 1;
    }
    issues.push(...collected.issues);
    count += 1;
  }
  return { skills: count, scripts };
}

/** 头像：读当前引用那一张、重编码剥元数据，按内容哈希放进 assets/（相同图片自动去重）。 */
async function exportAvatar(runtime: HobRuntime, assistantId: string, include: boolean, issues: HobpackIssue[]): Promise<{ path: string; data: Uint8Array } | null> {
  if (!include) return null;
  const assistant = runtime.store.assistant(assistantId);
  const imageId = assistant?.avatarImage?.id;
  if (!assistant || !imageId) return null;
  const bytes = readAvatarBytes(runtime.home, assistantId, imageId);
  if (!bytes) {
    issues.push(issue("warn", "export.avatar.missing", "头像文件读不出来，已跳过头像", { action: "skipped" }));
    return null;
  }
  try {
    // normalizeAvatar 会校验格式/像素/动画并重新编码成静态 WebP，顺手剥掉元数据
    const normalized = await normalizeAvatar(bytes);
    return { path: `assets/${normalized.id}.webp`, data: normalized.data };
  } catch {
    issues.push(issue("warn", "export.avatar.invalid", "头像读不出来或不合规，已跳过头像", { action: "skipped" }));
    return null;
  }
}

// ---------- 导出快照（内存，30 分钟） ----------

interface Snapshot {
  bytes: Uint8Array;
  filename: string;
  packageSha256: string;
  expiresAt: number;
  /** 这份包是从哪个本地对象导出的（发布账本记 source 用）。 */
  source?: { kind: "assistant" | "group"; id: string; name: string };
}

const snapshots = new Map<string, Snapshot>();
const MAX_SNAPSHOTS = 8;

function sweep(): void {
  const now = Date.now();
  for (const [id, snapshot] of snapshots) if (snapshot.expiresAt <= now) snapshots.delete(id);
}

export async function previewExport(runtime: HobRuntime, request: ExportRequest): Promise<HobpackExportPreview> {
  const built = await buildPack(runtime, request);
  const packageSha256 = sha256Hex(built.bytes);
  const filename = hobpackFilename(built.manifest.name);
  // 扫描命中不阻断导出（用户定的规则）：blocked 只表示「包生成不出来」（超限、清单自检失败）。
  // 高置信度命中在 issues 里仍然是 block 级，导入侧会据此拒绝提交。
  const blocked = built.blocked;
  if (blocked) {
    return { packageSha256, filename, summary: built.summary, issues: built.issues, blocked: true };
  }
  sweep();
  while (snapshots.size >= MAX_SNAPSHOTS) {
    const oldest = [...snapshots.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
    if (!oldest) break;
    snapshots.delete(oldest[0]);
  }
  const exportId = `ex-${sha256Hex(encoder.encode(`${Date.now()}:${packageSha256}:${Math.random()}`)).slice(0, 24)}`;
  const expiresAt = Date.now() + 30 * 60 * 1000;
  const source = (request.kind === "assistant" || request.kind === "group") && request.id
    ? { kind: request.kind, id: request.id, name: built.manifest.name }
    : undefined;
  snapshots.set(exportId, { bytes: built.bytes, filename, packageSha256, expiresAt, ...(source ? { source } : {}) });
  return { exportId, packageSha256, filename, summary: built.summary, issues: built.issues, blocked: false, expiresAt: new Date(expiresAt).toISOString() };
}

export function takeExport(exportId: string): { bytes: Uint8Array; filename: string; packageSha256: string; source?: { kind: "assistant" | "group"; id: string; name: string } } | null {
  sweep();
  const snapshot = snapshots.get(exportId);
  if (!snapshot) return null;
  return { bytes: snapshot.bytes, filename: snapshot.filename, packageSha256: snapshot.packageSha256, ...(snapshot.source ? { source: snapshot.source } : {}) };
}

/** 本地还留着这份包字节吗（30 分钟内的导出快照）：作者管理页的 republishable 用。 */
export function hasExportBytes(packageSha256: string): boolean {
  sweep();
  for (const snapshot of snapshots.values()) if (snapshot.packageSha256 === packageSha256) return true;
  return false;
}

/** 测试用：清掉内存里的快照。 */
export function clearExportSnapshots(): void {
  snapshots.clear();
}
