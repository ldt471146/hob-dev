import { describe, expect, it } from "vitest";
import {
  distinctPetSprite,
  PET_COLOR_IDS,
  PET_SHAPE_IDS,
  PET_SHAPES,
  parsePetDirect,
  petSpriteId,
  resolvePet,
} from "../../shared/pet.ts";
import { AVATAR_WRITE_HEADER } from "../../shared/assistant-avatar.ts";
import type { Assistant, Draft } from "../../shared/types.ts";
import { createFromDraft } from "../src/actions.ts";
import { createApp } from "../src/http.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { call, makeHob, text } from "./helpers.ts";

describe("头像数据", () => {
  it("果冻宠物造型各有 48 个轮廓点，支持色板、别名、HEX 与历史旧 ID 只读映射", () => {
    expect(PET_SHAPE_IDS).toHaveLength(20);
    expect(PET_COLOR_IDS).toHaveLength(11);
    for (const shape of PET_SHAPE_IDS) {
      expect(PET_SHAPES[shape].ring).toHaveLength(48);
      expect(PET_SHAPES[shape].pathD).not.toMatch(/NaN|Infinity/);
    }
    expect(resolvePet("sphere")).toMatchObject({ shape: "sphere", color: "black", body: "#09090b", isDarkBody: true });
    expect(resolvePet("hob")).toMatchObject({ shape: "sphere", color: "black", body: "#09090b", isDarkBody: true });
    expect(resolvePet("wifi:green")).toMatchObject({ shape: "sparkle", color: "green" });
    expect(resolvePet("rocket")).toMatchObject({ shape: "teardrop", color: "purple" });
    expect(resolvePet("cat:#ffffff").eye).toBe("#141418");
    expect(parsePetDirect("hex:red")).toEqual({ shape: "hex", color: "red" });
    expect(parsePetDirect("hexagon:red")).toEqual({ shape: "hex", color: "red" });
    expect(parsePetDirect("六边形:red")).toEqual({ shape: "hex", color: "red" });
    expect(parsePetDirect("heart:#FF2D8B")).toEqual({ shape: "heart", color: "#ff2d8b" });
    expect(parsePetDirect("drop")).toEqual({ shape: "teardrop", color: "teal" });
    expect(petSpriteId("cat", "purple")).toBe("cat");
    expect(petSpriteId("cat", "pink")).toBe("cat:pink");
    expect(petSpriteId("hex", "red")).toBe("hex:red");
    for (const invalid of ["hob", "custom", "server", "cat:#abc", "cat:pink:blue", "constructor", "cat:__proto__"]) {
      expect(parsePetDirect(invalid)).toBeUndefined();
    }
    expect(distinctPetSprite("cat", ["cat"])).toBe("cat:cocoa");
    expect(distinctPetSprite("cat", ["paw"])).toBe("cat:cocoa");
    expect(distinctPetSprite("leaf", ["leaf"])).toBe("leaf:cocoa");
    expect(distinctPetSprite("sphere", ["sphere"])).toBe("sphere:cocoa");
  });

  it("两个头像工具都不再包含旧版 prop_art 参数", () => {
    const hob = makeHob();
    try {
      const tools = buildRouterTools(hob.runtime, "hob");
      for (const name of ["create_assistant", "set_avatar"]) {
        expect(tools.find((tool) => tool.name === name)!.parameters.properties).not.toHaveProperty("prop_art");
      }
    } finally {
      hob.close();
    }
  });
});

describe("换头像", () => {
  async function setup() {
    const hob = makeHob();
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "test" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const patch = (body: Record<string, unknown>) =>
      app.request("/api/assistants/hob", {
        method: "PATCH",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { hob, app, cookie, patch, sprite: () => hob.runtime.store.assistant("hob")!.sprite };
  }

  it("PATCH 只接受果冻宠物头像，旧数据原样带回仍能更新资料", async () => {
    const t = await setup();
    try {
      expect((await t.patch({ sprite: "hex:red" })).status).toBe(200);
      expect(t.sprite()).toBe("hex:red");
      expect((await t.patch({ sprite: "cloud" })).status).toBe(200);
      expect(t.sprite()).toBe("cloud");
      expect((await t.patch({ sprite: "ghost:#112233" })).status).toBe(200);
      expect(t.sprite()).toBe("ghost:#112233");
      for (const bad of ["img:img-abc123.png", "nope", "bird", "custom", "wifi:green", "ghost:nocolor"]) {
        const res = await t.patch({ sprite: bad });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("头像无效。");
      }
      expect(t.sprite()).toBe("ghost:#112233");
      // 旧数据未修改 sprite 时允许保存其他字段
      t.hob.runtime.store.saveAssistant({ ...t.hob.runtime.store.assistant("hob")!, sprite: "img:img-old.png" });
      expect((await t.patch({ sprite: "img:img-old.png", name: "小火" })).status).toBe(200);
      expect(t.hob.runtime.store.assistant("hob")).toMatchObject({ name: "小火", sprite: "img:img-old.png" });
      // 旧版对话生图接口没有回来：这个路径现在是图片上传端点。
      // 没带写入标记 403；带了标记但没有 multipart 表单是 400（空上传）
      expect((await t.app.request("/api/assistants/hob/avatar", { method: "POST", headers: { cookie: t.cookie } })).status).toBe(403);
      const empty = await t.app.request("/api/assistants/hob/avatar", {
        method: "POST",
        headers: { cookie: t.cookie, [AVATAR_WRITE_HEADER]: "1" },
      });
      expect(empty.status).toBe(400);
      expect(((await empty.json()) as { code: string }).code).toBe("AVATAR_BAD_REQUEST");
      expect(t.sprite()).toBe("img:img-old.png");
    } finally {
      t.hob.close();
    }
  });

  it.each([
    ["hex:blue", "hex:blue", "hex:cocoa"],
    ["cat", "paw", "cat:cocoa"],
  ])("草稿头像 %s 与已有头像 %s 撞色时，自动换色", async (sprite, existingSprite, expectedSprite) => {
    const hob = makeHob();
    try {
      const store = hob.runtime.store;
      store.saveAssistant({ ...(store.assistant("hob") as Assistant), id: "ops", name: "运维", primary: false, sprite: existingSprite });
      const draft: Draft = {
        id: "d-1",
        assistantId: "hob",
        status: "pending",
        name: "机房",
        sprite,
        duty: "机房的事",
        dutyLong: "负责机房的事。",
        routines: [],
        routinesText: "",
        askFirst: [],
        carry: { conversations: 0 },
        createdAt: new Date().toISOString(),
      };
      store.saveDraft(draft);
      const result = await createFromDraft(hob.runtime, draft.id);
      expect(result.status).toBe(200);
      expect((result.body as { assistant: Assistant }).assistant.sprite).toBe(expectedSprite);
    } finally {
      hob.close();
    }
  });
});

describe("set_avatar 工具", () => {
  const run = async (hob: ReturnType<typeof makeHob>, aid: string, name: string, args: Record<string, unknown>) => {
    const tool = buildRouterTools(hob.runtime, aid).find((item) => item.name === name)!;
    const result = (await tool.execute("t", args)) as { content: { text: string }[]; isError?: boolean };
    return { text: result.content[0].text, isError: Boolean(result.isError) };
  };

  const addOps = (hob: ReturnType<typeof makeHob>) => {
    const store = hob.runtime.store;
    store.saveAssistant({
      id: "ops",
      name: "运维",
      duty: "线上和机器",
      sprite: "hex:gray",
      primary: false,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: new Date().toISOString(),
    });
  };

  it("给自己换果冻宠物形状、预设色、自定义 HEX，以及只换颜色：存 sprite、出提示行、推事件", async () => {
    const hob = makeHob();
    try {
      const sprites: string[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "assistant") sprites.push(event.assistant.sprite);
      });
      const result = await run(hob, "hob", "set_avatar", { sprite: "hex", color: "red" });
      expect(result.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hex:red");
      expect(
        hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.icon === "info" && item.text.includes("圆角六边形 · 活力红")),
      ).toBe(true);
      expect(sprites).toContain("hex:red");

      const colorOnly = await run(hob, "hob", "set_avatar", { color: "#12ab34" });
      expect(colorOnly.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("hex:#12ab34");

      const combined = await run(hob, "hob", "set_avatar", { sprite: "cat:pink" });
      expect(combined.isError).toBe(false);
      expect(hob.runtime.store.assistant("hob")!.sprite).toBe("cat:pink");

      const bad = await run(hob, "hob", "set_avatar", { sprite: "custom" });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("sprite 要是果冻造型");
    } finally {
      hob.close();
    }
  });

  it("主助手可以给别的助手换；别的助手不能给别人换", async () => {
    const hob = makeHob();
    try {
      addOps(hob);
      const byHob = await run(hob, "hob", "set_avatar", { sprite: "hex:red", assistant: "ops" });
      expect(byHob.isError).toBe(false);
      expect(hob.runtime.store.assistant("ops")!.sprite).toBe("hex:red");
      expect(
        hob.runtime.router.items("hob").items.some((item) => item.kind === "note" && item.text.includes("已更换头像 · 运维 · 圆角六边形 · 活力红")),
      ).toBe(true);

      const byOps = await run(hob, "ops", "set_avatar", { sprite: "gem", assistant: "hob" });
      expect(byOps.isError).toBe(true);
      expect(byOps.text).toContain("只有主助手");
      expect(hob.runtime.store.assistant("hob")!.sprite).not.toBe("gem");
    } finally {
      hob.close();
    }
  });

  it("create_assistant 使用果冻造型建助手；非法造型不建", async () => {
    const hob = makeHob();
    try {
      hob.faux.setResponses([
        call("create_assistant", { name: "代理", duty: "代理转发", dutyLong: "负责代理和转发。", sprite: "hex:blue" }),
        text("建好了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "代理和转发的事多，分个助手吧" });
      await hob.runtime.router.waitIdle("hob");
      const draft = hob.runtime.store.drafts()[0];
      expect(draft).toMatchObject({ sprite: "hex:blue", status: "created" });
      expect(hob.runtime.store.assistant(draft.createdAssistantId!)?.sprite).toBe("hex:blue");

      hob.faux.appendResponses([
        call("create_assistant", { name: "错了", duty: "试试", dutyLong: "试试。", sprite: "custom" }),
        text("重选了。"),
      ]);
      await hob.runtime.router.send("hob", { text: "再建一个试试" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.runtime.store.drafts().find((item) => item.name === "错了")).toBeUndefined();
      expect(hob.runtime.store.assistants().find((item) => item.name === "错了")).toBeUndefined();
    } finally {
      hob.close();
    }
  });
});
