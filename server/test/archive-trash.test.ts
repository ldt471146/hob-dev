import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Assistant } from "../../shared/types.ts";
import { archiveAssistant } from "../src/actions.ts";
import { archiveAssistantsDir, archiveGroupsDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const HEADER = { "X-Hob-Archive-Request": "1" };
const CONFIRM = { "X-Hob-Archive-Confirm": "delete" };
const hobs: TestHob[] = [];
afterEach(() => { for (const hob of hobs.splice(0)) hob.close(); });

async function setup() {
  const hob = makeHob({}, { memory: "off" });
  hobs.push(hob);
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const request = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method,
    headers: { cookie, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { hob, app, cookie, request };
}

function addAssistant(hob: TestHob, id = "writer", name = "写作助手"): Assistant {
  const assistant = { ...hob.runtime.store.assistant("hob")!, id, name, duty: "写周报", primary: false };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

async function archiveAssistantId(hob: TestHob, id: string) {
  const result = await archiveAssistant(hob.runtime, id);
  expect(result.status).toBe(200);
}

describe("归档回收站 API", () => {
  it("列出归档助手和群的快照及归档目录标识", async () => {
    const { hob, request } = await setup();
    const assistant = addAssistant(hob);
    await archiveAssistantId(hob, assistant.id);
    const group = hob.runtime.groups.create({ name: "研究群", purpose: "讨论研究", ownerId: "hob", members: ["hob"] });
    await hob.runtime.groups.archive(group.id);

    const response = await request("/api/archive");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json() as { assistants: { archiveId: string; assistant: Assistant }[]; groups: { archiveId: string; group: { id: string; name: string } }[] };
    expect(body.assistants).toHaveLength(1);
    expect(body.assistants[0]!.assistant).toMatchObject({ id: "writer", name: "写作助手", duty: "写周报" });
    expect(body.assistants[0]!.archiveId).toMatch(/^writer-/);
    expect(body.groups).toHaveLength(1);
    expect(body.groups[0]!.group).toMatchObject({ id: group.id, name: "研究群" });
    expect(body.groups[0]!.archiveId).toMatch(new RegExp(`^${group.id}-`));
  });

  it("恢复助手和群（含群话题），回到正常 store 列表并推送事件", async () => {
    const { hob, request } = await setup();
    addAssistant(hob);
    await archiveAssistantId(hob, "writer");
    const group = hob.runtime.groups.create({ name: "研究群", purpose: "讨论研究", ownerId: "hob", members: ["hob"] });
    const topic = hob.runtime.groups.createTopic(group.id, "实验记录", "user");
    await hob.runtime.groups.archive(group.id);
    const trash = await (await request("/api/archive")).json() as { assistants: { archiveId: string }[]; groups: { archiveId: string }[] };

    const events: string[] = [];
    const stop = hob.runtime.bus.subscribe((event) => {
      if (event.type === "assistant") events.push(`assistant:${event.assistant.id}`);
      if (event.type === "group") events.push(`group:${event.group.id}`);
    });

    const restoredAssistant = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}/restore`, "POST", {}, HEADER);
    expect(restoredAssistant.status).toBe(200);
    expect(hob.runtime.store.assistant("writer")?.name).toBe("写作助手");
    expect((await (await request("/api/bootstrap")).json() as { assistants: Assistant[] }).assistants.some((item) => item.id === "writer")).toBe(true);

    const restoredGroup = await request(`/api/archive/groups/${trash.groups[0]!.archiveId}/restore`, "POST", {}, HEADER);
    expect(restoredGroup.status).toBe(200);
    expect(hob.runtime.store.group(group.id)?.name).toBe("研究群");
    expect(hob.runtime.store.group(topic.id)?.parentId).toBe(group.id);
    expect((await (await request("/api/groups")).json() as { id: string }[]).some((item) => item.id === group.id)).toBe(true);
    expect((await (await request("/api/groups")).json() as { id: string }[]).some((item) => item.id === topic.id)).toBe(true);
    stop();
    expect(events).toContain("assistant:writer");
    expect(events).toContain(`group:${group.id}`);
    expect(events).toContain(`group:${topic.id}`);

    // 恢复后归档目录里不再留副本，回收站列表清空
    expect(existsSync(join(archiveAssistantsDir(hob.home), trash.assistants[0]!.archiveId))).toBe(false);
    expect(existsSync(join(archiveGroupsDir(hob.home), trash.groups[0]!.archiveId))).toBe(false);
    const after = await (await request("/api/archive")).json() as { assistants: unknown[]; groups: unknown[] };
    expect(after.assistants).toHaveLength(0);
    expect(after.groups).toHaveLength(0);
  });

  it("拒绝恢复时覆盖已存在的同 ID 助手或群，归档副本保留", async () => {
    const { hob, request } = await setup();
    addAssistant(hob, "writer", "归档版本");
    await archiveAssistantId(hob, "writer");
    const archivedGroup = hob.runtime.groups.create({ name: "归档群", purpose: "归档", ownerId: "hob", members: ["hob"] });
    await hob.runtime.groups.archive(archivedGroup.id);
    const trash = await (await request("/api/archive")).json() as { assistants: { archiveId: string }[]; groups: { archiveId: string }[] };
    addAssistant(hob, "writer", "当前版本");
    hob.runtime.store.saveGroup({ ...archivedGroup, name: "当前群" });

    const assistantResponse = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}/restore`, "POST", {}, HEADER);
    const groupResponse = await request(`/api/archive/groups/${trash.groups[0]!.archiveId}/restore`, "POST", {}, HEADER);
    expect(assistantResponse.status).toBe(409);
    expect((await assistantResponse.json()).code).toBe("ARCHIVE_TARGET_EXISTS");
    expect(hob.runtime.store.assistant("writer")?.name).toBe("当前版本");
    expect(existsSync(join(archiveAssistantsDir(hob.home), trash.assistants[0]!.archiveId))).toBe(true);
    expect(groupResponse.status).toBe(409);
    expect((await groupResponse.json()).code).toBe("ARCHIVE_TARGET_EXISTS");
    expect(hob.runtime.store.group(archivedGroup.id)?.name).toBe("当前群");
    expect(existsSync(join(archiveGroupsDir(hob.home), trash.groups[0]!.archiveId))).toBe(true);
  });

  it("恢复群时话题 id 已被占用就拒绝，群和话题都留在归档里", async () => {
    const { hob, request } = await setup();
    const group = hob.runtime.groups.create({ name: "研究群", purpose: "讨论研究", ownerId: "hob", members: ["hob"] });
    const topic = hob.runtime.groups.createTopic(group.id, "实验记录", "user");
    await hob.runtime.groups.archive(group.id);
    // 同 id 的话题已经被别处占用（比如手工恢复了目录）
    mkdirSync(join(hob.home, "groups", topic.id), { recursive: true });
    writeFileSync(join(hob.home, "groups", topic.id, "group.json"), JSON.stringify({ ...topic, parentId: group.id }));
    const trash = await (await request("/api/archive")).json() as { groups: { archiveId: string }[] };

    const response = await request(`/api/archive/groups/${trash.groups[0]!.archiveId}/restore`, "POST", {}, HEADER);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("ARCHIVE_TARGET_EXISTS");
    expect(hob.runtime.store.group(group.id)).toBeUndefined();
    expect(existsSync(join(archiveGroupsDir(hob.home), trash.groups[0]!.archiveId, "group.json"))).toBe(true);
    expect(existsSync(join(archiveGroupsDir(hob.home), trash.groups[0]!.archiveId, "topics", topic.id, "group.json"))).toBe(true);
  });

  it("彻底删除必须同时提供写入标记和确认头", async () => {
    const { hob, request } = await setup();
    addAssistant(hob);
    await archiveAssistantId(hob, "writer");
    const group = hob.runtime.groups.create({ name: "研究群", purpose: "讨论研究", ownerId: "hob", members: ["hob"] });
    await hob.runtime.groups.archive(group.id);
    const trash = await (await request("/api/archive")).json() as { assistants: { archiveId: string }[]; groups: { archiveId: string }[] };
    const entry = join(archiveAssistantsDir(hob.home), trash.assistants[0]!.archiveId);
    const groupEntry = join(archiveGroupsDir(hob.home), trash.groups[0]!.archiveId);

    const missingConfirm = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}`, "DELETE", undefined, HEADER);
    expect(missingConfirm.status).toBe(428);
    expect((await missingConfirm.json()).code).toBe("ARCHIVE_CONFIRM_REQUIRED");
    expect(existsSync(entry)).toBe(true);

    const wrongConfirm = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}`, "DELETE", undefined, { ...HEADER, "X-Hob-Archive-Confirm": "yes" });
    expect(wrongConfirm.status).toBe(428);
    expect(existsSync(entry)).toBe(true);

    const missingHeader = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}`, "DELETE", undefined, CONFIRM);
    expect(missingHeader.status).toBe(403);
    expect((await missingHeader.json()).code).toBe("ARCHIVE_FORBIDDEN");
    expect(existsSync(entry)).toBe(true);

    const removed = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}`, "DELETE", undefined, { ...HEADER, ...CONFIRM });
    expect(removed.status).toBe(200);
    expect(existsSync(entry)).toBe(false);
    expect((await (await request("/api/archive")).json() as { assistants: unknown[] }).assistants).toHaveLength(0);

    const removedGroup = await request(`/api/archive/groups/${trash.groups[0]!.archiveId}`, "DELETE", undefined, { ...HEADER, ...CONFIRM });
    expect(removedGroup.status).toBe(200);
    expect(existsSync(groupEntry)).toBe(false);
    expect((await (await request("/api/archive")).json() as { groups: unknown[] }).groups).toHaveLength(0);
  });

  it("不存在的归档条目返回 404，格式不对的 archiveId 返回 400", async () => {
    const { hob, request } = await setup();
    expect((await request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z/restore", "POST", {}, HEADER)).status).toBe(404);
    expect((await request("/api/archive/groups/g-missing-2026-12-16T10-00-00-000Z", "DELETE", undefined, { ...HEADER, ...CONFIRM })).status).toBe(404);
    // %2e%2e 会被路由层消掉，落到不存在的路径上；只要拒绝即可
    expect([400, 404]).toContain((await request("/api/archive/assistants/%2e%2e/restore", "POST", {}, HEADER)).status);
    const badName = await request("/api/archive/assistants/bad%20name/restore", "POST", {}, HEADER);
    expect(badName.status).toBe(400);
    expect((await badName.json()).code).toBe("ARCHIVE_BAD_ID");

    // 归档目录里的 profile.json 被换成软链：不认这份档案，恢复按档案 id 无效拒绝
    const root = archiveAssistantsDir(hob.home);
    const folder = join(root, "writer-2026-12-16T10-00-00-000Z");
    mkdirSync(folder, { recursive: true });
    const outside = join(hob.home, "outside-profile.json");
    writeFileSync(outside, JSON.stringify({ id: "writer", name: "外部" }));
    symlinkSync(outside, join(folder, "profile.json"));
    const list = await (await request("/api/archive")).json() as { assistants: { id?: string }[] };
    expect(list.assistants.find((item) => item.archiveId === "writer-2026-12-16T10-00-00-000Z")?.id).toBeUndefined();
    const restore = await request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z/restore", "POST", {}, HEADER);
    expect(restore.status).toBe(400);
    expect((await restore.json()).code).toBe("ARCHIVE_BAD_ID");
    expect(existsSync(join(hob.home, "assistants", "writer"))).toBe(false);
  });

  it("检查 archiveId 格式，拒绝路径穿越", async () => {
    const { request } = await setup();
    for (const method of ["POST", "DELETE"]) {
      const response = await request(`/api/archive/assistants/%2e%2e%2f..%2foutside${method === "POST" ? "/restore" : ""}`, method, undefined, { ...HEADER, ...CONFIRM });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe("ARCHIVE_BAD_ID");
    }
  });

  it("列表忽略归档根里的软链，并且不会读取目标目录", async () => {
    const { hob, request } = await setup();
    const root = archiveAssistantsDir(hob.home);
    mkdirSync(root, { recursive: true });
    const outside = join(hob.home, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "profile.json"), JSON.stringify({ id: "writer", name: "外部档案" }));
    symlinkSync(outside, join(root, "writer-2026-12-16T10-00-00-000Z"));
    writeFileSync(join(root, "loose-file.txt"), "not a folder");
    const response = await request("/api/archive");
    expect(response.status).toBe(200);
    expect((await response.json() as { assistants: unknown[] }).assistants).toEqual([]);
    // 软链也不能被恢复或删除
    expect((await request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z/restore", "POST", {}, HEADER)).status).toBe(404);
    expect((await request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z", "DELETE", undefined, { ...HEADER, ...CONFIRM })).status).toBe(404);
    expect(existsSync(outside)).toBe(true);
  });

  it("未登录列表、恢复和删除均返回 401", async () => {
    const { app } = await setup();
    expect((await app.request("/api/archive")).status).toBe(401);
    expect((await app.request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z/restore", { method: "POST", headers: HEADER })).status).toBe(401);
    expect((await app.request("/api/archive/assistants/writer-2026-12-16T10-00-00-000Z", { method: "DELETE", headers: { ...HEADER, ...CONFIRM } })).status).toBe(401);
  });

  it("拒绝跨源写请求", async () => {
    const { request, hob } = await setup();
    addAssistant(hob);
    await archiveAssistantId(hob, "writer");
    const trash = await (await request("/api/archive")).json() as { assistants: { archiveId: string }[] };
    const response = await request(`/api/archive/assistants/${trash.assistants[0]!.archiveId}/restore`, "POST", {}, { ...HEADER, Origin: "https://attacker.example", Host: "hob.example" });
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("ARCHIVE_FORBIDDEN");
  });
});
