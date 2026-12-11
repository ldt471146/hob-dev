// 会话注册表：旧文件原地当 default、懒建索引、新建/改名/归档、id 校验、重启幂等、掉索引自愈、坏索引 fail closed。
// 所有写入都落在临时 HOB_HOME（makeHob），不碰真实数据目录。
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SESSION_ID, SESSION_TITLE_MAX, cleanSessionTitle, fallbackSessionTitle, isValidSessionId } from "../../shared/sessions.ts";
import { SessionError, SessionServiceImpl } from "../src/sessions.ts";
import { makeHob } from "./helpers.ts";

type Hob = ReturnType<typeof makeHob>;

/** 往助手的 legacy router.jsonl 里写一条用户消息（模拟迁移前就有的对话）。 */
function seedLegacy(hob: Hob, text = "迁移前的旧对话"): void {
  const file = hob.runtime.store.routerFile("hob");
  appendFileSync(file, `${JSON.stringify({ type: "custom", customType: "hob.user", id: "u-1", timestamp: new Date().toISOString(), data: { text } })}\n`);
}

function error(promise: () => unknown): SessionError {
  try {
    promise();
  } catch (e) {
    expect(e).toBeInstanceOf(SessionError);
    return e as SessionError;
  }
  throw new Error("expected a SessionError");
}

describe("session id / title helpers", () => {
  it("accepts default and s-… ids, rejects traversal and made-up ids", () => {
    expect(isValidSessionId("default")).toBe(true);
    expect(isValidSessionId("s-abc123")).toBe(true);
    expect(isValidSessionId("s-0123456789abcdefghij")).toBe(true);
    expect(isValidSessionId("../router")).toBe(false);
    expect(isValidSessionId("s-../../x")).toBe(false);
    expect(isValidSessionId("s-AB12")).toBe(false);
    expect(isValidSessionId("")).toBe(false);
    expect(isValidSessionId(undefined)).toBe(false);
  });

  it("cleans titles: collapse whitespace, cap at 32 unicode chars", () => {
    expect(cleanSessionTitle("  你好 \n 世界  ")).toBe("你好 世界");
    expect(Array.from(cleanSessionTitle("字".repeat(50))).length).toBe(SESSION_TITLE_MAX);
    expect(cleanSessionTitle("   ")).toBe("");
  });

  it("falls back to a 月 日 时:分 title in the given timezone", () => {
    const at = new Date("2026-12-11T06:32:00.000Z");
    expect(fallbackSessionTitle(at, "Asia/Shanghai")).toBe("12 月 11 日 14:32");
    expect(fallbackSessionTitle(at, "Not/AZone")).toMatch(/12 月 11 日/);
  });
});

describe("session registry", () => {
  it("recognizes the legacy router.jsonl as the default session without touching it", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      seedLegacy(hob, "旧对话还在");
      const file = hob.runtime.store.routerFile("hob");
      const before = readFileSync(file, "utf8");
      const scope = { assistantId: "hob" };

      const list = hob.runtime.sessions.list(scope);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: DEFAULT_SESSION_ID, isDefault: true });
      expect(hob.runtime.sessions.registry(scope).defaultSessionId).toBe(DEFAULT_SESSION_ID);
      // 索引写出来了，但旧文件一个字节都没动
      expect(existsSync(hob.runtime.store.sessionsFile(scope))).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(statSync(hob.runtime.store.sessionFile(scope, DEFAULT_SESSION_ID)).size).toBe(Buffer.byteLength(before));
    } finally {
      hob.close();
    }
  });

  it("creates a blank session: new file, metadata, default unchanged", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      const created = hob.runtime.sessions.create(scope);
      expect(isValidSessionId(created.id)).toBe(true);
      expect(created.id).not.toBe(DEFAULT_SESSION_ID);
      expect(created).toMatchObject({ isDefault: false, messageCount: 0 });
      expect(created.title).toMatch(/月/);
      expect(existsSync(hob.runtime.store.sessionFile(scope, created.id))).toBe(true);
      expect(readFileSync(hob.runtime.store.sessionFile(scope, created.id), "utf8")).toBe("");

      const list = hob.runtime.sessions.list(scope);
      expect(list.map((meta) => meta.id).sort()).toEqual([DEFAULT_SESSION_ID, created.id].sort());
      expect(hob.runtime.sessions.registry(scope).defaultSessionId).toBe(DEFAULT_SESSION_ID);
      // 指定标题：规整后照用，且锁住不再自动改名
      const named = hob.runtime.sessions.create(scope, "  部署  排查 ");
      expect(named.title).toBe("部署 排查");
      expect(named.titleLocked).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("resolves unknown / malformed ids with 404 instead of falling back to default", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      expect(hob.runtime.sessions.resolve(scope, undefined).id).toBe(DEFAULT_SESSION_ID);
      expect(hob.runtime.sessions.resolve(scope, DEFAULT_SESSION_ID).id).toBe(DEFAULT_SESSION_ID);
      const missing = error(() => hob.runtime.sessions.resolve(scope, "s-abcdef"));
      expect(missing.status).toBe(404);
      const malformed = error(() => hob.runtime.sessions.resolve(scope, "../hob"));
      expect(malformed.status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("rejects writes into an archived session with 409 but still allows reading it", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      const created = hob.runtime.sessions.create(scope, "旧话题");
      const archived = hob.runtime.sessions.archive(scope, created.id);
      expect(archived.archivedAt).toBeTruthy();
      expect(hob.runtime.sessions.require(scope, created.id, { allowArchived: true }).id).toBe(created.id);
      const blocked = error(() => hob.runtime.sessions.require(scope, created.id));
      expect(blocked.status).toBe(409);
      expect(blocked.code).toBe("SESSION_ARCHIVED");
      // 归档是软的：文件还在
      expect(existsSync(hob.runtime.store.sessionFile(scope, created.id))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("only archives the default when another usable session can take over", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      const alone = error(() => hob.runtime.sessions.archive(scope, DEFAULT_SESSION_ID));
      expect(alone.status).toBe(409);
      expect(alone.code).toBe("SESSION_DEFAULT_PROTECTED");

      const next = hob.runtime.sessions.create(scope, "新的一段");
      const archived = hob.runtime.sessions.archive(scope, DEFAULT_SESSION_ID);
      expect(archived.archivedAt).toBeTruthy();
      const registry = hob.runtime.sessions.registry(scope);
      expect(registry.defaultSessionId).toBe(next.id);
      expect(hob.runtime.sessions.resolve(scope).id).toBe(next.id);
      // 旧默认文件原样留着
      expect(hob.runtime.store.sessionFile(scope, DEFAULT_SESSION_ID)).toBe(hob.runtime.store.routerFile("hob"));
    } finally {
      hob.close();
    }
  });

  it("renames a session, locks the title, and rejects an empty one", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      const created = hob.runtime.sessions.create(scope);
      const renamed = hob.runtime.sessions.rename(scope, created.id, "  发版检查  ");
      expect(renamed.title).toBe("发版检查");
      expect(renamed.titleLocked).toBe(true);
      // 改过名以后，首条消息不再自动改标题
      expect(hob.runtime.sessions.autoTitle(scope, created.id, "这条消息不会变成标题")).toBeUndefined();
      const empty = error(() => hob.runtime.sessions.rename(scope, created.id, "   "));
      expect(empty.status).toBe(400);
    } finally {
      hob.close();
    }
  });

  it("auto-titles a new session from its first user message, once", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      const created = hob.runtime.sessions.create(scope);
      const first = hob.runtime.sessions.autoTitle(scope, created.id, "帮我排查一下部署脚本为什么超时");
      expect(first?.title).toBe("帮我排查一下部署脚本为什么超时");
      expect(hob.runtime.sessions.autoTitle(scope, created.id, "第二句话不该改标题")).toBeUndefined();
      // 默认会话不自动改名（它代表迁移前的那段历史）
      expect(hob.runtime.sessions.autoTitle(scope, DEFAULT_SESSION_ID, "默认会话不自动改名")).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("is idempotent across restarts and self-heals a missing index without losing sessions", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      seedLegacy(hob);
      const created = hob.runtime.sessions.create(scope, "重启前建的");
      const first = hob.runtime.sessions.registry(scope);

      // 同一个 home 上重开一个服务（模拟重启）
      const restarted = new SessionServiceImpl(hob.runtime.store);
      const second = restarted.registry(scope);
      expect(second).toEqual(first);
      expect(second.sessions).toHaveLength(2);

      // 索引丢了：按磁盘上的文件重建，旧文件和新会话都还在
      rmSync(hob.runtime.store.sessionsFile(scope));
      const healed = new SessionServiceImpl(hob.runtime.store).registry(scope);
      expect(healed.sessions.map((meta) => meta.id).sort()).toEqual([DEFAULT_SESSION_ID, created.id].sort());
      expect(healed.defaultSessionId).toBe(DEFAULT_SESSION_ID);
      expect(existsSync(hob.runtime.store.sessionFile(scope, created.id))).toBe(true);
      expect(readFileSync(hob.runtime.store.routerFile("hob"), "utf8")).toContain("迁移前的旧对话");
    } finally {
      hob.close();
    }
  });

  it("fails closed on a corrupt index and never overwrites the legacy file", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const scope = { assistantId: "hob" };
      seedLegacy(hob);
      const before = readFileSync(hob.runtime.store.routerFile("hob"), "utf8");
      mkdirSync(dirname(hob.runtime.store.sessionsFile(scope)), { recursive: true });
      writeFileSync(hob.runtime.store.sessionsFile(scope), "{ not json");
      expect(() => hob.runtime.sessions.registry(scope)).toThrow(/会话索引格式无效|读取/);
      // 坏索引没被覆盖，旧对话也没被改写
      expect(readFileSync(hob.runtime.store.sessionsFile(scope), "utf8")).toBe("{ not json");
      expect(readFileSync(hob.runtime.store.routerFile("hob"), "utf8")).toBe(before);
    } finally {
      hob.close();
    }
  });

  it("validates scope: unknown assistant 404, non-member of a group rejected", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      expect(error(() => hob.runtime.sessions.scopeOf("nobody")).status).toBe(404);
      const group = hob.runtime.groups.create({ name: "研发群", purpose: "开发", ownerId: "hob", members: ["hob"] });
      expect(hob.runtime.sessions.scopeOf("hob", group.id)).toEqual({ assistantId: "hob", groupId: group.id });
      expect(error(() => hob.runtime.sessions.scopeOf("nobody", group.id)).status).toBe(404);
      const other = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...other, id: "outsider", name: "外部助手", primary: false, pinned: false });
      const notMember = error(() => hob.runtime.sessions.scopeOf("outsider", group.id));
      expect(notMember.status).toBe(400);
    } finally {
      hob.close();
    }
  });
});
