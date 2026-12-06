// 安卓客户端分发：version.json + hob-client.apk，App 检查版本、下载、续传。
// 安装包是流式返回的，这里核对 304 / Range / HEAD 的响应头，而不是把整份读进内存。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { clientDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const APK = new Uint8Array(Array.from({ length: 1024 }, (_, i) => i % 251));
const SHA = createHash("sha256").update(APK).digest("hex");
const VERSION = { versionCode: 7, versionName: "1.2.3", size: APK.length, sha256: SHA, url: "/api/client/apk", notes: "修了扫码连服务器" };

interface Harness {
  hob: TestHob;
  app: ReturnType<typeof createApp>;
  cookie: string;
  publish: (version?: unknown, apk?: Uint8Array | null) => void;
  get: (path: string, init?: RequestInit) => Promise<Response>;
  close: () => void;
}

async function setup(): Promise<Harness> {
  const hob = makeHob();
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const publish: Harness["publish"] = (version = VERSION, apk = APK) => {
    const dir = clientDir(hob.home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "version.json"), JSON.stringify(version));
    if (apk) writeFileSync(join(dir, "hob-client.apk"), apk);
  };
  return {
    hob,
    app,
    cookie,
    publish,
    get: (path, init = {}) => app.request(path, { ...init, headers: { cookie, ...((init.headers ?? {}) as Record<string, string>) } }),
    close: hob.close,
  };
}

const body = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

describe("客户端分发：版本信息", () => {
  it("未登录 401", async () => {
    const hob = await setup();
    try {
      expect((await hob.app.request("/api/client/latest")).status).toBe(401);
      expect((await hob.app.request("/api/client/apk")).status).toBe(401);
    } finally {
      hob.close();
    }
  });

  it("还没发布过：404 还没有可用的客户端版本", async () => {
    const hob = await setup();
    try {
      const res = await hob.get("/api/client/latest");
      expect(res.status).toBe(404);
      expect(await body<{ code: string }>(res)).toMatchObject({ code: "CLIENT_NOT_FOUND" });
    } finally {
      hob.close();
    }
  });

  it("发布后返回 versionCode/versionName/size/sha256/url/notes", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/latest");
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await body<typeof VERSION>(res)).toEqual(VERSION);
    } finally {
      hob.close();
    }
  });

  it("version.json 坏了：500，不把半个版本当好的发出去", async () => {
    const hob = await setup();
    try {
      hob.publish({ ...VERSION, sha256: "not-a-hash" });
      const res = await hob.get("/api/client/latest");
      expect(res.status).toBe(500);
      expect(await body<{ code: string }>(res)).toMatchObject({ code: "CLIENT_VERSION_INVALID" });
    } finally {
      hob.close();
    }
  });

  it("url 只认本站路径：version.json 写外站地址就退回固定路径", async () => {
    const hob = await setup();
    try {
      hob.publish({ ...VERSION, url: "https://evil.example/apk" });
      expect((await body<{ url: string }>(await hob.get("/api/client/latest"))).url).toBe("/api/client/apk");
    } finally {
      hob.close();
    }
  });
});

describe("客户端分发：安装包", () => {
  it("没有安装包：404", async () => {
    const hob = await setup();
    try {
      hob.publish(VERSION, null);
      const res = await hob.get("/api/client/apk");
      expect(res.status).toBe(404);
      expect(await body<{ code: string }>(res)).toMatchObject({ code: "CLIENT_APK_MISSING" });
    } finally {
      hob.close();
    }
  });

  it("整份下载：类型、长度、ETag、缓存头都对，字节和发布的一致", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/apk");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/vnd.android.package-archive");
      expect(res.headers.get("content-length")).toBe(String(APK.length));
      expect(res.headers.get("etag")).toBe(`"${SHA}"`);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.length).toBe(APK.length);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(SHA);
    } finally {
      hob.close();
    }
  });

  it("If-None-Match 命中：304，没有 body", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/apk", { headers: { "if-none-match": `"${SHA}"` } });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(`"${SHA}"`);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      // 换了包（ETag 变了）就照常给整份
      const other = await hob.get("/api/client/apk", { headers: { "if-none-match": `"${"0".repeat(64)}"` } });
      expect(other.status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("Range：206 + Content-Range，只给要的那一段", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/apk", { headers: { range: "bytes=0-99" } });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes 0-99/${APK.length}`);
      expect(res.headers.get("content-length")).toBe("100");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(bytes)).toEqual(Array.from(APK.slice(0, 100)));

      const tail = await hob.get("/api/client/apk", { headers: { range: "bytes=1000-" } });
      expect(tail.status).toBe(206);
      expect(tail.headers.get("content-range")).toBe(`bytes 1000-${APK.length - 1}/${APK.length}`);

      const suffix = await hob.get("/api/client/apk", { headers: { range: "bytes=-24" } });
      expect(suffix.status).toBe(206);
      expect(Array.from(new Uint8Array(await suffix.arrayBuffer()))).toEqual(Array.from(APK.slice(-24)));
    } finally {
      hob.close();
    }
  });

  it("Range 越界：416 + bytes */size", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/apk", { headers: { range: `bytes=${APK.length}-` } });
      expect(res.status).toBe(416);
      expect(res.headers.get("content-range")).toBe(`bytes */${APK.length}`);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    } finally {
      hob.close();
    }
  });

  it("HEAD：和 GET 一样的头，没有 body", async () => {
    const hob = await setup();
    try {
      hob.publish();
      const res = await hob.get("/api/client/apk", { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(APK.length));
      expect(res.headers.get("etag")).toBe(`"${SHA}"`);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    } finally {
      hob.close();
    }
  });
});
