// 技能启用（设计 §4.3）：把隔离区里的那份复制到助手/群的技能目录，写 skills.json（enabled: true），
// 逐文件核对 sha256、同名冲突给建议名、带脚本的逐个要 retainDisabled / skip 决定。
// 复制而不是 rename：隔离区那份留着当证据（设计 §4.3-4）。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMMUNITY_ERROR_CODES,
  type CommunityActivateRequest,
  type CommunityActivateResult,
} from "../../shared/community.ts";
import { assistantSkillsDir, groupSkillsDir, isSkillName, saveAssistantSkillsIndex, skillHead, skillIndex } from "./assistant-skills.ts";
import { CommunityError } from "./community-errors.ts";
import {
  findInstall,
  installRecord,
  quarantineDirOf,
  readQuarantineMeta,
  withInstallsLock,
  type CommunityInstallRecord,
  type CommunityInstallSkillRecord,
} from "./community-installs.ts";
import { HOBPACK_ERROR_CODES } from "../../shared/hobpack.ts";
import type { HobRuntime } from "./runtime.ts";

const SHA256_RE = /^[0-9a-f]{64}$/;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function listFiles(root: string, prefix = ""): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(root, entry.name), path));
    else out.push(path);
  }
  return out;
}

/** 同名冲突的建议名：summary → summary-2 → summary-3 …（最多试到 20）。 */
function suggestName(dir: string, base: string): string {
  for (let index = 2; index < 22; index += 1) {
    const candidate = `${base}-${index}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 目标本地对象（助手 / 群）还在不在；归档或没了都给明确错误码。 */
function resolveTarget(runtime: HobRuntime, record: CommunityInstallRecord, skill: CommunityInstallSkillRecord): { dir: string; assistantId?: string; groupId?: string; emitId: string } {
  if (skill.owner === "group") {
    const id = record.target.group?.id;
    if (!id) throw new CommunityError(404, COMMUNITY_ERROR_CODES.targetMissing, "这条记录没有对应的群。");
    const group = runtime.store.group(id);
    if (!group) {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.targetArchived, "这次导入的群已经不在了（可能已归档），先把群恢复回来再启用技能。");
    }
    return { dir: groupSkillsDir(runtime.home, group.parentId ?? group.id), groupId: group.id, emitId: group.ownerId };
  }
  const id = skill.localOwnerId ?? record.target.assistants.find((assistant) => `assistant:${assistant.ref}` === skill.owner)?.id;
  if (!id) throw new CommunityError(404, COMMUNITY_ERROR_CODES.targetMissing, "找不到这个技能属于哪个助手。");
  const assistant = runtime.store.assistant(id);
  if (!assistant) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.targetArchived, "这次导入的助手已经不在了（可能已归档），先把它恢复回来再启用技能。");
  }
  return { dir: assistantSkillsDir(runtime.home, id), assistantId: id, emitId: id };
}

/** 隔离区里那份的现状：文件清单 + 逐文件哈希；对不上就拒绝（不猜）。 */
function verifyQuarantine(runtime: HobRuntime, skill: CommunityInstallSkillRecord): { root: string; files: { path: string; size: number; sha256: string }[] } {
  if (!skill.quarantinePath) throw new CommunityError(409, COMMUNITY_ERROR_CODES.badRequest, "这条记录是迁移来的旧数据，没有隔离区路径，无法启用。");
  const root = quarantineDirOf(runtime.home, skill.quarantinePath);
  if (!existsSync(root)) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "隔离区里已经找不到这个技能了。");
  const meta = readQuarantineMeta(runtime.home, skill.quarantinePath);
  if (!meta) throw new CommunityError(409, COMMUNITY_ERROR_CODES.failed, "隔离区里的技能元信息读不出来。");
  if (meta.name && meta.name !== skill.name) throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, "隔离区里的技能和账本记录对不上。");
  const files = Array.isArray(meta.files) ? meta.files.filter((file) => file && typeof file.path === "string" && SHA256_RE.test(String(file.sha256))) : [];
  if (!files.length) throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, "隔离区里的技能没有可用的文件清单。");
  const onDisk = listFiles(root).filter((path) => path !== "pack-meta.json");
  const expected = new Map(files.map((file) => [file.path, file]));
  const extra = onDisk.filter((path) => !expected.has(path));
  if (extra.length) throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, `隔离区里的技能多了文件：${extra.slice(0, 3).join("、")}`, { files: extra });
  const checked: { path: string; size: number; sha256: string }[] = [];
  for (const file of files) {
    const path = join(root, ...file.path.split("/"));
    let stat;
    try { stat = lstatSync(path); } catch { throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, `隔离区里少了文件：${file.path}`, { path: file.path }); }
    if (!stat.isFile()) throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, `隔离区里的文件不是普通文件：${file.path}`, { path: file.path });
    const bytes = readFileSync(path);
    if (bytes.byteLength !== file.size || sha256(bytes) !== file.sha256) {
      throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, `隔离区里的文件内容变了：${file.path}`, { path: file.path });
    }
    checked.push({ path: file.path, size: bytes.byteLength, sha256: file.sha256 });
  }
  return { root, files: checked };
}

/**
 * 启用一个技能。
 * `owner` + `name` 定位账本里的那条；`localName` 是本地要用的名字（同名冲突时前端用建议名重试）。
 */
export async function activateInstallSkill(runtime: HobRuntime, communityId: string, request: CommunityActivateRequest): Promise<CommunityActivateResult> {
  const owner = typeof request?.owner === "string" ? request.owner.trim() : "";
  const name = typeof request?.name === "string" ? request.name.trim() : "";
  if (!owner || !name) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "要指定 owner 和 name。");
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  const skill = record.skills.find((item) => item.owner === owner && (item.name === name || item.localName === name));
  if (!skill) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "这次安装里没有这个技能。");
  if (skill.state === "deleted" || skill.state === "skipped") {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.badRequest, skill.state === "deleted" ? "这个技能已经删掉了。" : "这个技能导入时选了不导入。");
  }
  const target = resolveTarget(runtime, record, skill);
  if (skill.state === "active" && skill.enabled) {
    // 已经启用过：幂等返回，前端重试不会报错
    return {
      state: "active",
      owner: skill.owner,
      name: skill.name,
      localName: skill.localName ?? skill.name,
      enabledAt: skill.enabledAt ?? new Date().toISOString(),
      copiedFiles: 0,
      skippedScripts: [],
    };
  }

  const verified = verifyQuarantine(runtime, skill);
  const scripts = (Array.isArray(skill.scripts) && skill.scripts.length ? skill.scripts : []).filter((script) => script && typeof script.path === "string");
  // 脚本逐条确认：路径必须在清单里、哈希必须对得上、每个脚本都要有决定
  const decisions = new Map<string, "retainDisabled" | "skip">();
  for (const decision of Array.isArray(request.decisions) ? request.decisions : []) {
    if (!decision || typeof decision.path !== "string") continue;
    const known = scripts.find((script) => script.path === decision.path);
    if (!known) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, `脚本决定里有不在这个技能里的文件：${decision.path}`);
    if (known.sha256 !== decision.sha256) throw new CommunityError(409, HOBPACK_ERROR_CODES.hashMismatch, `脚本内容变了，请重新审核：${decision.path}`);
    if (decision.decision !== "retainDisabled" && decision.decision !== "skip") {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "脚本决定只能是 retainDisabled 或 skip。");
    }
    if (decisions.has(decision.path)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "同一个脚本不能有两个决定。");
    decisions.set(decision.path, decision.decision);
  }
  const missing = scripts.filter((script) => !decisions.has(script.path));
  if (missing.length) {
    throw new CommunityError(422, COMMUNITY_ERROR_CODES.approvalRequired, `还有 ${missing.length} 个脚本没有逐条确认。`, {
      scripts: missing.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
    });
  }

  const base = (typeof request.localName === "string" && request.localName.trim()) || skill.localName || skill.name;
  if (!isSkillName(base)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "技能名不能带斜杠、点开头或空。");
  const destination = join(target.dir, base);
  if (existsSync(destination)) {
    throw new CommunityError(409, HOBPACK_ERROR_CODES.conflict, "这个助手/群里已经有同名技能了，换一个名字。", {
      suggestedName: suggestName(target.dir, base),
    });
  }

  const skippedScripts = [...decisions].filter(([, decision]) => decision === "skip").map(([path]) => path);
  mkdirSync(target.dir, { recursive: true, mode: 0o700 });
  mkdirSync(destination, { recursive: false, mode: 0o700 });
  let copied = 0;
  try {
    for (const file of verified.files) {
      if (skippedScripts.includes(file.path)) continue;
      const data = readFileSync(join(verified.root, ...file.path.split("/")));
      const to = join(destination, ...file.path.split("/"));
      mkdirSync(join(to, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(to, data, { mode: 0o600 });
      copied += 1;
    }
    const head = (() => {
      try { return skillHead(readFileSync(join(destination, "SKILL.md"), "utf8")); } catch { return {}; }
    })();
    const now = new Date().toISOString();
    const index = skillIndex(target.dir);
    const meta = readQuarantineMeta(runtime.home, skill.quarantinePath);
    index[base] = {
      title: head.title ?? meta?.title ?? base,
      version: 1,
      createdAt: now,
      updatedAt: now,
      uses: 0,
      enabled: true,
    };
    saveAssistantSkillsIndex(target.dir, index);
  } catch (error) {
    // 复制到一半失败：把这次建的目录删掉，隔离区那份不动
    try {
      if (existsSync(destination)) rmSync(destination, { recursive: true, force: true });
    } catch { /* 删不掉就留着，错误照样抛给用户 */ }
    throw error;
  }

  const enabledAt = new Date().toISOString();
  await withInstallsLock(runtime.home, (file) => {
    const current = findInstall(file, communityId);
    const entry = current?.skills.find((item) => item.owner === owner && item.name === skill.name);
    if (!current || !entry) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "安装记录在启用过程中变了，请刷新后再试。");
    entry.state = "active";
    entry.enabled = true;
    entry.enabledAt = enabledAt;
    entry.localName = base;
    entry.updatedAt = enabledAt;
    current.updatedAt = enabledAt;
  });
  runtime.bus.emit({ type: "skills", assistantId: target.emitId });

  return { state: "active", owner: skill.owner, name: skill.name, localName: base, enabledAt, copiedFiles: copied, skippedScripts };
}

/** 统计用：隔离区里还剩几个技能没启用（给列表页的「还有 N 个没启用」）。 */
export function pendingSkillCount(runtime: HobRuntime, communityId: string): number {
  const record = installRecord(runtime.home, communityId);
  return record ? record.skills.filter((skill) => skill.state === "quarantined").length : 0;
}
