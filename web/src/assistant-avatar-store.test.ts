// 图片头像在 store 里的合并规则：版本只增不减、切回果冻要清掉本地图片字段、
// 上传时带的是当前看到的头像版本。
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, HobEvent } from "../../shared/types.ts";

const hoisted = vi.hoisted(() => ({
  onEvent: undefined as ((event: HobEvent) => void) | undefined,
  uploaded: undefined as AssistantSummary | undefined,
  switched: undefined as AssistantSummary | undefined,
  uploadArgs: [] as { id: string; expectedRevision: number }[],
  switchArgs: [] as { id: string; expectedRevision: number; sprite?: string }[],
}));

const base: AssistantSummary = {
  id: "hob",
  name: "Hob",
  duty: "主助手",
  sprite: "sphere",
  primary: true,
  pinned: true,
  hidden: false,
  notify: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  unread: 0,
  busy: false,
};

const IMAGE_A = "a".repeat(64);
const IMAGE_B = "b".repeat(64);

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return {
    ...original,
    realApi: {
      ...original.realApi,
      me: async () => ({}),
      bootstrap: async () => ({ assistants: [base], jobs: [], routines: [], approvals: [], settings: { settings: { general: { theme: "light", locale: "zh-CN" } } } }),
      groups: async () => [],
      items: async () => ({ items: [], hasMore: false, jobs: [], approvals: [] }),
      profile: async () => ({ assistant: base, rules: [], routines: [], worklog: [] }),
      stars: async () => ({ stars: [] }),
      visibility: async () => undefined,
      events: (handlers: { onEvent: (event: HobEvent) => void }) => {
        hoisted.onEvent = handlers.onEvent;
        return () => undefined;
      },
      uploadAssistantAvatar: async (id: string, _file: File, expectedRevision: number) => {
        hoisted.uploadArgs.push({ id, expectedRevision });
        return { assistant: hoisted.uploaded! };
      },
      setAssistantAvatarSprite: async (id: string, body: { expectedRevision: number; sprite?: string }) => {
        hoisted.switchArgs.push({ id, expectedRevision: body.expectedRevision, ...(body.sprite ? { sprite: body.sprite } : {}) });
        return { assistant: hoisted.switched! };
      },
    },
  };
});
vi.mock("./theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => false,
}));

let store: typeof import("./store.ts");

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => undefined, documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("./store.ts");
  await store.start();
});

function seed(assistant: AssistantSummary) {
  Object.assign(store.getState(), {
    assistants: [assistant],
    profiles: { hob: { assistant, rules: [], routines: [], worklog: [] } },
  });
}

function hob(): AssistantSummary {
  return store.getState().assistants.find((item) => item.id === "hob")!;
}

describe("图片头像的 store 合并", () => {
  it("上传成功后助手列表和打开的档案一起更新，带的是当前头像版本", async () => {
    seed({ ...base, avatarImage: { id: IMAGE_A }, avatarRevision: 2 });
    hoisted.uploaded = { ...base, avatarImage: { id: IMAGE_B }, avatarRevision: 3 };
    const file = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    const error = await store.uploadAssistantAvatar("hob", file, { onProgress: () => undefined });
    expect(error).toBeNull();
    expect(hoisted.uploadArgs.at(-1)).toEqual({ id: "hob", expectedRevision: 2 });
    expect(hob().avatarImage?.id).toBe(IMAGE_B);
    expect(hob().avatarRevision).toBe(3);
    expect(store.getState().profiles.hob.assistant.avatarImage?.id).toBe(IMAGE_B);
  });

  it("上传失败时保留原来的头像，把服务端的原因交回去", async () => {
    seed({ ...base, avatarImage: { id: IMAGE_A }, avatarRevision: 2 });
    hoisted.uploaded = undefined;
    const api = await import("./api.ts");
    const spy = vi.spyOn(api.realApi, "uploadAssistantAvatar").mockRejectedValue(new api.ApiError(409, "头像已经被改过了，请刷新后再试。"));
    try {
      const error = await store.uploadAssistantAvatar("hob", new File([new Uint8Array([1])], "a.png", { type: "image/png" }));
      expect(error).toContain("头像已经被改过了");
      expect(hob().avatarImage?.id).toBe(IMAGE_A);
    } finally {
      spy.mockRestore();
    }
  });

  it("切回内置造型：清掉图片字段、保留 sprite、版本加一", async () => {
    seed({ ...base, sprite: "hex:red", avatarImage: { id: IMAGE_A }, avatarRevision: 4 });
    hoisted.switched = { ...base, sprite: "hex:red", avatarRevision: 5 };
    const error = await store.useAssistantSprite("hob");
    expect(error).toBeNull();
    expect(hoisted.switchArgs.at(-1)).toEqual({ id: "hob", expectedRevision: 4 });
    expect(hob().avatarImage).toBeUndefined();
    expect(hob().sprite).toBe("hex:red");
    expect(hob().avatarRevision).toBe(5);
    expect(store.getState().profiles.hob.assistant.avatarImage).toBeUndefined();
  });

  it("实时事件里版本更低的头像不覆盖本地更新的那张", async () => {
    seed({ ...base, avatarImage: { id: IMAGE_A }, avatarRevision: 5 });
    hoisted.onEvent!({ type: "assistant", assistant: { ...base, avatarRevision: 4 } });
    expect(hob().avatarImage?.id).toBe(IMAGE_A);
    expect(hob().avatarRevision).toBe(5);
    // 版本更高的移除（切回果冻）要生效
    hoisted.onEvent!({ type: "assistant", assistant: { ...base, avatarRevision: 6 } });
    expect(hob().avatarImage).toBeUndefined();
    expect(hob().avatarRevision).toBe(6);
  });
});
