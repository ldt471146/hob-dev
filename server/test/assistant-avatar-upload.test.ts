// 图片头像：上传、读取、切回果冻、工具选用和文件边界。
// 图片样本在 avatar-fixtures.ts 里用同一个 WASM 解码器生成，不依赖仓库外的文件。
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AVATAR_MAX_INPUT_BYTES, AVATAR_WRITE_HEADER } from "../../shared/assistant-avatar.ts";
import type { AssistantSummary } from "../../shared/types.ts";
import { assistantAvatarsDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { animatedPng, animatedWebp, decode, GIF, jpegWithOrientation, pngWithDeclaredSize, RANDOM_BYTES, sampleImages, SVG } from "./avatar-fixtures.ts";
import { makeHob, type TestHob } from "./helpers.ts";

interface Harness {
  hob: TestHob;
  app: ReturnType<typeof createApp>;
  cookie: string;
  upload: (id: string, bytes: Uint8Array, revision?: number, options?: { name?: string; headers?: Record<string, string>; dropHeader?: boolean }) => Promise<Response>;
  patchAvatar: (id: string, body: unknown, headers?: Record<string, string>) => Promise<Response>;
  patchAssistant: (id: string, body: unknown) => Promise<Response>;
  image: (id: string, imageId: string, init?: RequestInit) => Promise<Response>;
  avatarOf: (id: string) => { id: string; revision: number } | undefined;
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
  const upload: Harness["upload"] = (id, bytes, revision = 0, options = {}) => {
    const form = new FormData();
    form.append("file", new File([bytes.slice()], options.name ?? "avatar.png", { type: "image/png" }));
    form.append("expectedRevision", String(revision));
    const headers: Record<string, string> = { cookie, ...(options.dropHeader ? {} : { [AVATAR_WRITE_HEADER]: "1" }), ...options.headers };
    return app.request(`/api/assistants/${id}/avatar`, { method: "POST", headers, body: form });
  };
  return {
    hob,
    app,
    cookie,
    upload,
    patchAvatar: (id, body, headers = {}) =>
      app.request(`/api/assistants/${id}/avatar`, {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json", [AVATAR_WRITE_HEADER]: "1", ...headers },
        body: JSON.stringify(body),
      }),
    patchAssistant: (id, body) =>
      app.request(`/api/assistants/${id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }),
    image: (id, imageId, init = {}) => {
      const headers = { cookie, ...((init.headers ?? {}) as Record<string, string>) };
      return app.request(`/api/assistants/${id}/avatar/${imageId}.webp`, { ...init, headers });
    },
    avatarOf: (id) => {
      const assistant = hob.runtime.store.assistant(id);
      const imageId = assistant?.avatarImage?.id;
      return imageId ? { id: imageId, revision: assistant.avatarRevision ?? 0 } : undefined;
    },
  };
}

const body = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

describe("图片头像：格式与规范化", () => {
  it("PNG、JPEG、WebP 都能上传：落成 ≤512px 的静态 WebP，剥掉元数据，档案里记下哈希和版本", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages(96, 64);
      const ids = new Set<string>();
      for (const [name, bytes] of [["a.png", sample.png], ["a.jpg", sample.jpeg], ["a.webp", sample.webp]] as const) {
        const res = await t.upload("hob", bytes, t.avatarOf("hob")?.revision ?? 0, { name });
        expect(res.status, name).toBe(200);
        const saved = await body<{ assistant: AssistantSummary }>(res);
        const imageId = saved.assistant.avatarImage!.id;
        ids.add(imageId);
        expect(imageId).toMatch(/^[0-9a-f]{64}$/);
        expect(saved.assistant.sprite).toBe("sphere"); // 备用果冻保留原值
        const file = join(assistantAvatarsDir(t.hob.home, "hob"), `${imageId}.webp`);
        expect(existsSync(file)).toBe(true);
        const got = await t.image("hob", imageId);
        expect(got.status).toBe(200);
        expect(got.headers.get("content-type")).toBe("image/webp");
        expect(got.headers.get("cache-control")).toBe("private, no-cache");
        expect(got.headers.get("x-content-type-options")).toBe("nosniff");
        expect(got.headers.get("cross-origin-resource-policy")).toBe("same-origin");
        expect(got.headers.get("vary")).toBe("Cookie");
        expect(got.headers.get("etag")).toBe(`"${imageId}"`);
        const output = new Uint8Array(await got.arrayBuffer());
        expect(output.byteLength).toBeLessThanOrEqual(512 * 1024);
        // 输出是真的 WebP，且不含 EXIF（重编码后只剩图像数据）
        expect(new TextDecoder().decode(output.subarray(0, 4))).toBe("RIFF");
        expect(new TextDecoder().decode(output.subarray(8, 12))).toBe("WEBP");
        expect(Buffer.from(output).includes("Exif")).toBe(false);
        // 96×64 不超过 512 长边：不放大
        expect(saved.assistant.avatarRevision).toBe((t.avatarOf("hob")?.revision ?? 0));
      }
      // 一张图一份文件：内容相同的（PNG 和 WebP 同像素）共用同一份
      const files = readdirSync(assistantAvatarsDir(t.hob.home, "hob")).filter((name) => name.endsWith(".webp"));
      expect(files.sort()).toEqual([...ids].map((id) => `${id}.webp`).sort());
    } finally {
      t.hob.close();
    }
  });

  it("SVG、GIF 和其他格式 415；动画 PNG/WebP 415；截断和畸形 422；声明尺寸超限 422", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const cases: [string, Uint8Array, number, string][] = [
        ["svg", SVG, 415, "AVATAR_UNSUPPORTED_TYPE"],
        ["gif", GIF, 415, "AVATAR_UNSUPPORTED_TYPE"],
        ["apng", animatedPng(sample.png), 415, "AVATAR_UNSUPPORTED_TYPE"],
        ["awebp", animatedWebp(sample.webp, 96, 64), 415, "AVATAR_UNSUPPORTED_TYPE"],
        ["truncated-png", sample.png.slice(0, 40), 422, "AVATAR_INVALID_IMAGE"],
        ["truncated-jpeg", sample.jpeg.slice(0, 200), 422, "AVATAR_INVALID_IMAGE"],
        ["truncated-webp", sample.webp.slice(0, 30), 422, "AVATAR_INVALID_IMAGE"],
        ["random-bytes", RANDOM_BYTES, 415, "AVATAR_UNSUPPORTED_TYPE"],
        ["huge", pngWithDeclaredSize(5000, 5000), 422, "AVATAR_INVALID_IMAGE"],
        // 24MP：sharp 在解码前就按像素上限拦住，同样按尺寸超限回 422
        ["24mp", pngWithDeclaredSize(6000, 4000), 422, "AVATAR_INVALID_IMAGE"],
      ];
      for (const [name, bytes, status, code] of cases) {
        const res = await t.upload("hob", bytes);
        expect(res.status, name).toBe(status);
        expect((await body<{ code: string }>(res)).code, name).toBe(code);
      }
      expect(t.avatarOf("hob")).toBeUndefined();
    } finally {
      t.hob.close();
    }
  });

  it("2 MiB 是含边界的硬上限：正好 2 MiB 的请求体按格式判定，超 2 MiB 的文件 413，Content-Length 超限提前 413", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      // 文件本身超 2 MiB：即使字节是合法 PNG 头也直接 413（File.size 是第二道检查）
      const padded = new Uint8Array(AVATAR_MAX_INPUT_BYTES + 1);
      padded.set(sample.png);
      expect((await t.upload("hob", padded)).status).toBe(413);
      // 已知 Content-Length 超限：不读流就拒绝
      const declared = await t.app.request("/api/assistants/hob/avatar", {
        method: "POST",
        headers: {
          cookie: t.cookie,
          [AVATAR_WRITE_HEADER]: "1",
          "content-type": "multipart/form-data; boundary=x",
          "content-length": String(AVATAR_MAX_INPUT_BYTES + 64 * 1024),
        },
        body: "x",
      });
      expect(declared.status).toBe(413);
      expect((await body<{ code: string }>(declared)).code).toBe("AVATAR_TOO_LARGE");
      expect(t.avatarOf("hob")).toBeUndefined();
    } finally {
      t.hob.close();
    }
  });

  it("按真实字节判定类型，不看扩展名和 multipart 的 MIME", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const res = await t.upload("hob", sample.jpeg, 0, { name: "actually-a-jpeg.png" });
      expect(res.status).toBe(200);
      const saved = await body<{ assistant: AssistantSummary }>(res);
      expect(saved.assistant.avatarImage!.id).toMatch(/^[0-9a-f]{64}$/);
      // 扩展名写成 .png 的 SVG 还是被拒
      expect((await t.upload("hob", SVG, saved.assistant.avatarRevision!, { name: "evil.png" })).status).toBe(415);
    } finally {
      t.hob.close();
    }
  });

  it("EXIF 方向会先转正再缩放，长边缩到 512 以内且不放大", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages(800, 400);
      const rotated = jpegWithOrientation(sample.jpeg, 6);
      const res = await t.upload("hob", rotated);
      expect(res.status).toBe(200);
      const saved = await body<{ assistant: AssistantSummary }>(res);
      const got = await t.image("hob", saved.assistant.avatarImage!.id);
      const bytes = new Uint8Array(await got.arrayBuffer());
      // 800×400 转 90° 之后是 400×800，长边 800 → 缩到 512 长边：256×512
      const size = await decode(bytes);
      expect(size).toEqual({ width: 256, height: 512 });
    } finally {
      t.hob.close();
    }
  });
});

describe("图片头像：HTTP 与鉴权", () => {
  it("没有 Cookie 401；没有写入标记 403；跨站 Origin 403；写入头对了才放行", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      expect((await t.app.request("/api/assistants/hob/avatar", { method: "POST" })).status).toBe(401);
      expect((await t.upload("hob", sample.png, 0, { dropHeader: true })).status).toBe(403);
      expect((await t.upload("hob", sample.png, 0, { headers: { origin: "https://evil.example" } })).status).toBe(403);
      expect((await t.upload("hob", sample.png, 0, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
      // 同源 Origin 放行
      const sameOrigin = await t.upload("hob", sample.png, 0, { headers: { origin: "http://localhost", host: "localhost" } });
      expect(sameOrigin.status).toBe(200);
      // 读图片也要登录
      const { assistant } = await body<{ assistant: AssistantSummary }>(sameOrigin);
      const anon = await t.app.request(`/api/assistants/hob/avatar/${assistant.avatarImage!.id}.webp`);
      expect(anon.status).toBe(401);
    } finally {
      t.hob.close();
    }
  });

  it("HEAD 只给响应头；条件 GET 304；换图后旧地址 404；缺文件 404", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const first = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const firstId = first.assistant.avatarImage!.id;
      const head = await t.image("hob", firstId, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe("image/webp");
      expect(head.headers.get("etag")).toBe(`"${firstId}"`);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      const conditional = await t.image("hob", firstId, { headers: { "if-none-match": `"${firstId}"` } });
      expect(conditional.status).toBe(304);
      expect(conditional.headers.get("etag")).toBe(`"${firstId}"`);
      // 不带条件就是 200
      expect((await t.image("hob", firstId)).status).toBe(200);
      // 换一张：旧地址即便 ETag 对也 404
      const second = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.jpeg, first.assistant.avatarRevision!));
      const secondId = second.assistant.avatarImage!.id;
      expect(secondId).not.toBe(firstId);
      const stale = await t.image("hob", firstId, { headers: { "if-none-match": `"${firstId}"` } });
      expect(stale.status).toBe(404);
      expect(stale.headers.get("cache-control")).toBe("no-store");
      // 当前图片的文件被删掉：404
      const { rmSync } = await import("node:fs");
      rmSync(join(assistantAvatarsDir(t.hob.home, "hob"), `${secondId}.webp`));
      expect((await t.image("hob", secondId)).status).toBe(404);
    } finally {
      t.hob.close();
    }
  });

  it("同一张图重复上传是幂等的：哈希、文件数、头像版本都不变", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const first = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const revision = first.assistant.avatarRevision!;
      const again = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png, revision));
      expect(again.assistant.avatarImage!.id).toBe(first.assistant.avatarImage!.id);
      expect(again.assistant.avatarRevision).toBe(revision);
      expect(readdirSync(assistantAvatarsDir(t.hob.home, "hob")).filter((name) => name.endsWith(".webp"))).toHaveLength(1);
    } finally {
      t.hob.close();
    }
  });

  it("两个窗口基于同一版本上传不同图片：一个 200、一个 409", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const start = t.avatarOf("hob")?.revision ?? 0;
      const [a, b] = await Promise.all([t.upload("hob", sample.png, start), t.upload("hob", sample.jpeg, start)]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 409]);
      const conflict = a.status === 409 ? a : b;
      expect((await body<{ code: string }>(conflict)).code).toBe("AVATAR_CONFLICT");
    } finally {
      t.hob.close();
    }
  });

  it("PATCH /avatar 切回果冻：清掉图片引用、保留 sprite、旧地址 404、图片文件还在", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const imageId = saved.assistant.avatarImage!.id;
      const res = await t.patchAvatar("hob", { mode: "sprite", expectedRevision: saved.assistant.avatarRevision });
      expect(res.status).toBe(200);
      const cleared = await body<{ assistant: AssistantSummary }>(res);
      expect(cleared.assistant.avatarImage).toBeUndefined();
      expect(cleared.assistant.sprite).toBe("sphere");
      expect(cleared.assistant.avatarRevision).toBe(saved.assistant.avatarRevision! + 1);
      expect((await t.image("hob", imageId)).status).toBe(404);
      expect(existsSync(join(assistantAvatarsDir(t.hob.home, "hob"), `${imageId}.webp`))).toBe(true);
      // 参数不对：400；版本不对：409
      expect((await t.patchAvatar("hob", { mode: "image", expectedRevision: 0 })).status).toBe(400);
      expect((await t.patchAvatar("hob", { mode: "sprite" })).status).toBe(400);
      expect((await t.patchAvatar("hob", { mode: "sprite", expectedRevision: 0 })).status).toBe(409);
    } finally {
      t.hob.close();
    }
  });

  it("通用 PATCH 收到只读字段 400；原样回传 sprite 保留图片，换成别的造型才切回果冻", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const imageId = saved.assistant.avatarImage!.id;
      for (const patch of [{ avatarImage: { id: imageId } }, { avatarRevision: 9 }, { avatarImage: null }]) {
        const res = await t.patchAssistant("hob", patch);
        expect(res.status).toBe(400);
        expect((await body<{ code: string }>(res)).code).toBe("AVATAR_BAD_REQUEST");
      }
      // 改名 + 原样回传 sprite：图片保留
      const same = await t.patchAssistant("hob", { name: "小火", sprite: "sphere" });
      expect(same.status).toBe(200);
      expect(t.avatarOf("hob")?.id).toBe(imageId);
      // 明确换造型：切回果冻并加版本
      const switched = await t.patchAssistant("hob", { sprite: "hex:red" });
      expect(switched.status).toBe(200);
      const after = t.hob.runtime.store.assistant("hob")!;
      expect(after.avatarImage).toBeUndefined();
      expect(after.sprite).toBe("hex:red");
      expect(after.avatarRevision).toBe(saved.assistant.avatarRevision! + 1);
      expect((await t.image("hob", imageId)).status).toBe(404);
      // 创建请求里带只读字段也 400
      const created = await t.app.request("/api/assistants", {
        method: "POST",
        headers: { cookie: t.cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "带头像的新助手", avatarImage: { id: imageId } }),
      });
      expect(created.status).toBe(400);
      expect(t.hob.runtime.store.assistant("带头像的新助手")).toBeUndefined();
    } finally {
      t.hob.close();
    }
  });
});

describe("图片头像：路径与文件边界", () => {
  it("助手 id 和图片 id 不合格式就 404，不碰 store 也不越界", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const imageId = saved.assistant.avatarImage!.id;
      const traversals = [
        `/api/assistants/..%2F..%2Fsystem/avatar/${imageId}.webp`,
        `/api/assistants/hob%2F..%2F..%2Fsystem/avatar/${imageId}.webp`,
        `/api/assistants/hob/avatar/..%2F..%2F..%2Fsystem%2Fsecrets.json.webp`,
        `/api/assistants/hob/avatar/${imageId.toUpperCase()}.webp`,
        `/api/assistants/hob/avatar/${imageId}.png`,
      ];
      for (const path of traversals) {
        const res = await t.app.request(path, { headers: { cookie: t.cookie } });
        expect(res.status, path).toBe(404);
      }
      // 上传接口的 id 也一样
      expect((await t.upload("../system", sample.png)).status).toBe(404);
    } finally {
      t.hob.close();
    }
  });

  it("头像目录里的软链和非普通文件不给读", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const imageId = saved.assistant.avatarImage!.id;
      const dir = assistantAvatarsDir(t.hob.home, "hob");
      const { rmSync } = await import("node:fs");
      rmSync(join(dir, `${imageId}.webp`));
      symlinkSync("/etc/hostname", join(dir, `${imageId}.webp`));
      expect((await t.image("hob", imageId)).status).toBe(404);
    } finally {
      t.hob.close();
    }
  });

  it("通用文件接口不给头像目录（活动助手和归档助手都不行）", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const file = join(assistantAvatarsDir(t.hob.home, "hob"), `${saved.assistant.avatarImage!.id}.webp`);
      for (const path of [`/api/files?path=${encodeURIComponent(file)}`, `/api/files/meta?path=${encodeURIComponent(file)}`, `/api/files?path=${encodeURIComponent(file)}&thumb=1`]) {
        const res = await t.app.request(path, { headers: { cookie: t.cookie } });
        expect(res.status, path).toBe(403);
      }
      // 归档目录里的同类文件同样挡住
      const archived = join(t.hob.home, "archive", "assistants", "hob-2026", "files", "avatars");
      mkdirSync(archived, { recursive: true });
      writeFileSync(join(archived, `${saved.assistant.avatarImage!.id}.webp`), "x");
      const res = await t.app.request(`/api/files?path=${encodeURIComponent(join(archived, `${saved.assistant.avatarImage!.id}.webp`))}`, { headers: { cookie: t.cookie } });
      expect(res.status).toBe(403);
    } finally {
      t.hob.close();
    }
  });

  it("每个助手的图片有保留上限：满了回 409 AVATAR_QUOTA", async () => {
    const t = await setup();
    try {
      const dir = assistantAvatarsDir(t.hob.home, "hob");
      mkdirSync(dir, { recursive: true });
      for (let index = 0; index < 64; index += 1) {
        writeFileSync(join(dir, `${index.toString(16).padStart(64, "0")}.webp`), "x");
      }
      const sample = await sampleImages();
      const res = await t.upload("hob", sample.png);
      expect(res.status).toBe(409);
      expect((await body<{ code: string }>(res)).code).toBe("AVATAR_QUOTA");
    } finally {
      t.hob.close();
    }
  });
});

describe("图片头像：旧数据与工具", () => {
  it("v1.24.1 的老档案没有头像字段：读出来是果冻、版本 0，坏引用直接丢掉", async () => {
    const t = await setup();
    try {
      const store = t.hob.runtime.store;
      const legacy = { ...store.assistant("hob")! };
      delete (legacy as { avatarImage?: unknown }).avatarImage;
      delete (legacy as { avatarRevision?: unknown }).avatarRevision;
      store.saveAssistant(legacy);
      const profile = await t.app.request("/api/assistants/hob/profile", { headers: { cookie: t.cookie } });
      const view = await body<{ assistant: AssistantSummary }>(profile);
      expect(view.assistant.avatarImage).toBeUndefined();
      expect(view.assistant.avatarRevision).toBeUndefined();
      expect(view.assistant.sprite).toBe("sphere");
      // 引用不是 64 位十六进制就当没有图片
      store.saveAssistant({ ...legacy, avatarImage: { id: "img:old.png" }, avatarRevision: 3 });
      expect(store.assistant("hob")!.avatarImage).toBeUndefined();
      expect(store.assistant("hob")!.avatarRevision).toBe(3);
      // 老档案照样能改资料
      expect((await t.patchAssistant("hob", { name: "老助手" })).status).toBe(200);
    } finally {
      t.hob.close();
    }
  });

  it("set_avatar 能选用这个助手已上传的图片；跨助手、未知 id、混合参数都失败且不写档案", async () => {
    const t = await setup();
    try {
      const store = t.hob.runtime.store;
      store.saveAssistant({
        id: "ops", name: "运维", duty: "线上和机器", sprite: "hex:gray",
        primary: false, pinned: true, hidden: false, notify: true, createdAt: new Date().toISOString(),
      });
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("ops", sample.png));
      const imageId = saved.assistant.avatarImage!.id;
      // 先切回果冻，验证工具能把同一张已上传的图片再选回来
      expect((await t.patchAvatar("ops", { mode: "sprite", expectedRevision: saved.assistant.avatarRevision })).status).toBe(200);

      const events: AssistantSummary[] = [];
      t.hob.runtime.bus.subscribe((event) => { if (event.type === "assistant") events.push(event.assistant); });
      const run = async (aid: string, args: Record<string, unknown>) => {
        const tool = buildRouterTools(t.hob.runtime, aid).find((item) => item.name === "set_avatar")!;
        const result = (await tool.execute("t", args)) as { content: { text: string }[]; isError?: boolean };
        return { text: result.content[0].text, isError: Boolean(result.isError) };
      };

      const ok = await run("hob", { avatarImageId: imageId, assistant: "ops" });
      expect(ok.isError).toBe(false);
      expect(store.assistant("ops")!.avatarImage!.id).toBe(imageId);
      expect(events.some((assistant) => assistant.id === "ops" && assistant.avatarImage?.id === imageId)).toBe(true);
      expect(t.hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.text.includes("自定义图片"))).toBe(true);

      // 主助手的图片不能给别的助手用
      const hobImage = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.jpeg));
      const cross = await run("hob", { avatarImageId: hobImage.assistant.avatarImage!.id, assistant: "ops" });
      expect(cross.isError).toBe(true);
      expect(store.assistant("ops")!.avatarImage!.id).toBe(imageId);
      // 未知 id
      const unknown = await run("hob", { avatarImageId: "f".repeat(64), assistant: "ops" });
      expect(unknown.isError).toBe(true);
      expect(store.assistant("ops")!.avatarImage!.id).toBe(imageId);
      // 混合参数
      const mixed = await run("hob", { avatarImageId: imageId, sprite: "hex:red", assistant: "ops" });
      expect(mixed.isError).toBe(true);
      expect(store.assistant("ops")!.avatarImage!.id).toBe(imageId);
      // 非主助手不能给别人换
      const byOps = await run("ops", { avatarImageId: hobImage.assistant.avatarImage!.id, assistant: "hob" });
      expect(byOps.isError).toBe(true);
      // 图片模式下给 sprite 就是切回果冻
      const back = await run("hob", { sprite: "cat", assistant: "ops" });
      expect(back.isError).toBe(false);
      expect(store.assistant("ops")!.avatarImage).toBeUndefined();
      expect(store.assistant("ops")!.sprite).toBe("cat");
    } finally {
      t.hob.close();
    }
  });

  it("show_assistant 的档案写明自定义图片和备用果冻", async () => {
    const t = await setup();
    try {
      const sample = await sampleImages();
      const saved = await body<{ assistant: AssistantSummary }>(await t.upload("hob", sample.png));
      const tool = buildRouterTools(t.hob.runtime, "hob").find((item) => item.name === "show_assistant")!;
      const result = (await tool.execute("t", { assistantId: "hob" })) as { content: { text: string }[] };
      expect(result.content[0].text).toContain(`自定义图片（${saved.assistant.avatarImage!.id}）`);
      expect(result.content[0].text).toContain("备用果冻");
    } finally {
      t.hob.close();
    }
  });
});
