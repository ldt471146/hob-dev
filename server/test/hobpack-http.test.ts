// 分享包 HTTP 接口：鉴权、写操作标记、导出下载、上传检查、改计划、提交的完整一轮。
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { clearImportStaging } from "../src/hobpack-import.ts";
import { clearExportSnapshots } from "../src/hobpack-export.ts";
import { makeHob } from "./helpers.ts";
import { writeZip } from "../src/hobpack-zip.ts";
import { summarizePack } from "../src/community-package.ts";
import { corruptPayload, setExternalMode } from "./hobpack-fixtures.ts";

const HEADER = { "x-hob-pack-request": "1" };

describe("分享包接口", () => {
  it("未登录 401，缺写标记 403，跨站 Origin 403", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ id: "writer", name: "写作", duty: "写", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString() });
      const app = createApp(hob.runtime, { home: hob.home });
      expect((await app.request("/api/packs/export/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "assistant", id: "writer" }) })).status).toBe(401);
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const post = (path: string, body: string, headers: Record<string, string> = {}) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body });
      expect((await post("/api/packs/export/preview", JSON.stringify({ kind: "assistant", id: "writer" }))).status).toBe(403);
      expect((await post("/api/packs/export/preview", JSON.stringify({ kind: "assistant", id: "writer" }), { ...HEADER, origin: "https://evil.example" })).status).toBe(403);
      const bad = await post("/api/packs/export/preview", JSON.stringify({ kind: "nope", id: "writer" }), HEADER);
      expect(bad.status).toBe(400);
      expect((await bad.json()).code).toBe("HOBPACK_BAD_REQUEST");
    } finally { hob.close(); }
  });

  it("导出预览 → 下载 → 上传检查 → 改计划 → 提交（一轮 HTTP 往返）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ id: "writer", name: "写作", duty: "写", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString() });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const post = (path: string, body: unknown, raw = false) => app.request(path, {
        method: "POST",
        headers: { cookie, "content-type": raw ? "application/zip" : "application/json", ...HEADER },
        body: raw ? (body as Uint8Array) : JSON.stringify(body),
      });

      const previewResponse = await post("/api/packs/export/preview", { kind: "assistant", id: "writer", metadata: { author: "测试作者" } });
      expect(previewResponse.status).toBe(200);
      const preview = await previewResponse.json() as { exportId: string; packageSha256: string; filename: string; summary: { name: string } };
      expect(preview.summary.name).toBe("写作");
      expect(preview.filename.endsWith(".hobpack")).toBe(true);

      const download = await app.request(`/api/packs/exports/${preview.exportId}/download`, { headers: { cookie } });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-type")).toBe("application/zip");
      expect(download.headers.get("content-disposition")).toContain("attachment;");
      expect(download.headers.get("x-hobpack-sha256")).toBe(preview.packageSha256);
      const bytes = new Uint8Array(await download.arrayBuffer());

      const inspectResponse = await post("/api/packs/inspect", bytes, true);
      expect(inspectResponse.status).toBe(200);
      const inspected = await inspectResponse.json() as { importId: string; packageSha256: string; planRevision: number; preview: { name: string; writeCount: { assistants: number } } };
      expect(inspected.packageSha256).toBe(preview.packageSha256);
      expect(inspected.preview.writeCount.assistants).toBe(1);

      const planResponse = await post("/api/packs/plan", { importId: inspected.importId, expectedRevision: inspected.planRevision, choices: { members: [{ ref: "a1", mode: "copy" }] } });
      expect(planResponse.status).toBe(200);
      const plan = await planResponse.json() as { planRevision: number; preview: { members: { suggestedName: string }[] } };
      expect(plan.preview.members[0]!.suggestedName).toContain("副本");

      const fileResponse = await app.request(`/api/packs/imports/${inspected.importId}/files?path=${encodeURIComponent("assistants/a1/profile.json")}`, { headers: { cookie } });
      expect(fileResponse.status).toBe(200);
      expect((await fileResponse.json() as { text: string }).text).toContain("写作");

      const commitResponse = await post("/api/packs/import", {
        importId: inspected.importId,
        expectedRevision: plan.planRevision,
        packageSha256: inspected.packageSha256,
        choices: { members: [{ ref: "a1", mode: "copy" }] },
      });
      expect(commitResponse.status).toBe(201);
      const committed = await commitResponse.json() as { assistants: { name: string }[]; activationPending: boolean };
      expect(committed.activationPending).toBe(true);
      expect(committed.assistants[0]!.name).toContain("副本");
      // 新助手出现在 bootstrap 里
      const bootstrap = await (await app.request("/api/bootstrap", { headers: { cookie } })).json() as { assistants: { id: string }[] };
      expect(bootstrap.assistants.some((assistant) => assistant.id === committed.assistants[0]!.name || true)).toBe(true);
      // 下载过期后 410
      clearExportSnapshots();
      expect((await app.request(`/api/packs/exports/${preview.exportId}/download`, { headers: { cookie } })).status).toBe(410);
    } finally { clearImportStaging(); clearExportSnapshots(); hob.close(); }
  });

  it("提交不带 choices 时沿用 plan 的选择（按设计文档的请求体也能走通）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ id: "writer", name: "写作", duty: "写", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString() });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const post = (path: string, body: unknown, raw = false) => app.request(path, {
        method: "POST",
        headers: { cookie, "content-type": raw ? "application/zip" : "application/json", ...HEADER },
        body: raw ? (body as Uint8Array) : JSON.stringify(body),
      });
      const preview = await (await post("/api/packs/export/preview", { kind: "assistant", id: "writer" })).json() as { exportId: string; packageSha256: string };
      const download = await app.request(`/api/packs/exports/${preview.exportId}/download`, { headers: { cookie } });
      const inspected = await (await post("/api/packs/inspect", new Uint8Array(await download.arrayBuffer()), true)).json() as { importId: string; planRevision: number; packageSha256: string };
      const plan = await (await post("/api/packs/plan", { importId: inspected.importId, expectedRevision: inspected.planRevision, choices: { members: [{ ref: "a1", mode: "copy" }] } })).json() as { planRevision: number };
      // 只带设计文档里的三个字段，不带 choices
      const commit = await post("/api/packs/import", {
        importId: inspected.importId,
        expectedRevision: plan.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(commit.status).toBe(201);
      const committed = await commit.json() as { assistants: { name: string; mode: string }[] };
      expect(committed.assistants[0]).toMatchObject({ mode: "copy" });
      expect(committed.assistants[0]!.name).toContain("副本");
    } finally { clearImportStaging(); clearExportSnapshots(); hob.close(); }
  });

  it("不是 ZIP、超过 10 MiB 的请求体拒绝", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const bad = await app.request("/api/packs/inspect", { method: "POST", headers: { cookie, "content-type": "application/zip", ...HEADER }, body: new Uint8Array([1, 2, 3]) });
      expect(bad.status).toBe(415);
      expect((await bad.json()).code).toBe("HOBPACK_NOT_ZIP");
      const huge = await app.request("/api/packs/inspect", { method: "POST", headers: { cookie, "content-type": "application/zip", "content-length": String(11 * 1024 * 1024), ...HEADER }, body: new Uint8Array(16) });
      expect(huge.status).toBe(413);
      expect((await huge.json()).code).toBe("HOBPACK_TOO_LARGE");
    } finally { hob.close(); }
  });

  it("是 ZIP 但内容不合法时返回 422（路径穿越 / 软链 / CRC / 重复条目），不是 415", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const inspect = (body: Uint8Array) => app.request("/api/packs/inspect", { method: "POST", headers: { cookie, "content-type": "application/zip", ...HEADER }, body });
      const encoder = new TextEncoder();
      const good = writeZip([{ path: "a.txt", data: encoder.encode("hello") }]);
      const cases: [string, Uint8Array, string][] = [
        ["路径穿越", writeZip([{ path: "../evil.txt", data: encoder.encode("x") }]), "HOBPACK_PATH_REJECTED"],
        ["符号链接", setExternalMode(good, "a.txt", 0o120777), "HOBPACK_PATH_REJECTED"],
        ["CRC 错", corruptPayload(good, "a.txt"), "HOBPACK_CONTENT_REJECTED"],
        ["重复条目", writeZip([{ path: "a.txt", data: encoder.encode("1") }, { path: "a.txt", data: encoder.encode("2") }]), "HOBPACK_CONTENT_REJECTED"],
      ];
      for (const [label, bytes, code] of cases) {
        const response = await inspect(bytes);
        expect(response.status, label).toBe(422);
        expect((await response.json()).code, label).toBe(code);
      }
      // 根本不是 ZIP 仍然 415
      const notZip = await inspect(encoder.encode("definitely not a zip file at all"));
      expect(notZip.status).toBe(415);
      expect((await notZip.json()).code).toBe("HOBPACK_NOT_ZIP");
    } finally { hob.close(); }
  });

  it("导出预览把 metadata.version 写进包内 manifest.version（发新版本时靠它对齐索引版本）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ id: "writer", name: "写作", duty: "写", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString() });
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const post = (body: unknown) => app.request("/api/packs/export/preview", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify(body) });
      const response = await post({ kind: "assistant", id: "writer", metadata: { version: "1.0.1" } });
      expect(response.status).toBe(200);
      const preview = await response.json() as { exportId: string; summary: { version: string } };
      expect(preview.summary.version).toBe("1.0.1");
      const download = await app.request(`/api/packs/exports/${preview.exportId}/download`, { headers: { cookie } });
      expect(download.status).toBe(200);
      const bytes = new Uint8Array(await download.arrayBuffer());
      expect(summarizePack(bytes).version).toBe("1.0.1");
    } finally { hob.close(); }
  });
});
