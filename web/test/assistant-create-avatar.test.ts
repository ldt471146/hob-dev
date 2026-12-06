import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../shared/types.ts";

const created: AssistantSummary = {
  id: "weekly",
  name: "周报助手",
  duty: "每周汇总",
  sprite: "page",
  primary: false,
  pinned: false,
  hidden: false,
  notify: true,
  createdAt: "2026-12-06T00:00:00Z",
  unread: 0,
  busy: false,
};

type AvatarFields = { avatarImage?: { id: string }; avatarRevision?: number };
const IMAGE_ID = "a".repeat(64);

function imageFile(): File {
  return new File([new Uint8Array([1, 2, 3])], "avatar.png", { type: "image/png" });
}

describe("新建助手的头像上传", () => {
  let innerWidth = 1440;

  beforeEach(() => {
    vi.resetModules();
    innerWidth = 1440;
    vi.stubGlobal("location", { search: "", hash: "" });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      get innerWidth() {
        return innerWidth;
      },
    });
    vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function setup() {
    const { realApi, ApiError } = await import("../src/api.ts");
    const store = await import("../src/store.ts");
    const create = vi.spyOn(realApi, "createAssistant").mockResolvedValue({ assistant: created });
    vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: created, rules: [], routines: [], worklog: [] });
    vi.spyOn(realApi, "markRead").mockResolvedValue(undefined);
    return { realApi, store, create, ApiError };
  }

  it("先创建、拿到 id 后用版本 0 上传，成功后状态里带着图片", async () => {
    const { realApi, store, create } = await setup();
    const order: string[] = [];
    const withImage: AssistantSummary = { ...created, ...{ avatarImage: { id: IMAGE_ID }, avatarRevision: 1 } };
    create.mockImplementation(async () => {
      order.push("create");
      return { assistant: created };
    });
    const upload = vi.spyOn(realApi, "uploadAssistantAvatar").mockImplementation(async () => {
      order.push("upload");
      return { assistant: withImage };
    });
    const onCreated = vi.fn(() => order.push("created"));
    const file = imageFile();

    const outcome = await store.createAssistantWithAvatar({ name: "周报助手", sprite: "page" }, file, { onCreated });

    // 时序：创建 → 通知界面「已创建」→ 才上传
    expect(order).toEqual(["create", "created", "upload"]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe("weekly");
    expect(upload.mock.calls[0][1]).toBe(file);
    expect(upload.mock.calls[0][2]).toBe(0);
    expect(outcome).toMatchObject({ avatarError: null });
    expect("error" in outcome).toBe(false);

    const inState = store.getState().assistants.find((a) => a.id === "weekly") as (AssistantSummary & AvatarFields) | undefined;
    expect(inState?.avatarImage).toEqual({ id: IMAGE_ID });
    expect(inState?.avatarRevision).toBe(1);
  });

  it("头像上传失败不回滚创建：返回原因，助手仍在列表里且按果冻显示", async () => {
    const { realApi, store, ApiError } = await setup();
    vi.spyOn(realApi, "uploadAssistantAvatar").mockRejectedValue(new ApiError(500, "磁盘写入失败", "AVATAR_SAVE_FAILED"));

    const outcome = await store.createAssistantWithAvatar({ name: "周报助手" }, imageFile());

    expect(outcome).toMatchObject({ avatarError: "磁盘写入失败" });
    if ("assistant" in outcome) {
      expect((outcome.assistant as AssistantSummary & AvatarFields).avatarImage).toBeUndefined();
    }
    // 创建没有回滚
    const inState = store.getState().assistants.find((a) => a.id === "weekly") as (AssistantSummary & AvatarFields) | undefined;
    expect(inState?.name).toBe("周报助手");
    expect(inState?.avatarImage).toBeUndefined();
  });

  it("选了内置造型就不上传（创建成功直接结束）", async () => {
    const { realApi, store } = await setup();
    const upload = vi.spyOn(realApi, "uploadAssistantAvatar").mockResolvedValue({ assistant: created });

    const outcome = await store.createAssistantWithAvatar({ name: "周报助手" }, null);

    expect(upload).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ avatarError: null });
    expect(store.getState().assistants.some((a) => a.id === "weekly")).toBe(true);
  });

  it("创建本身失败时不碰头像接口，只返回创建的错误", async () => {
    const { realApi, store, ApiError } = await setup();
    vi.spyOn(realApi, "createAssistant").mockRejectedValue(new ApiError(400, "名字已被占用。"));
    const upload = vi.spyOn(realApi, "uploadAssistantAvatar").mockResolvedValue({ assistant: created });
    const onCreated = vi.fn();

    const outcome = await store.createAssistantWithAvatar({ name: "周报助手" }, imageFile(), { onCreated });

    expect(outcome).toEqual({ error: "名字已被占用。" });
    expect(upload).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });
});
