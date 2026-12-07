import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";
import { createMock } from "../src/mock.ts";
import { PUSH_EVENT_KEYS, permissionState, pushDeviceTitle, pushEventLabel, pushTestIssue } from "../src/push.ts";
import type { PushStatusView } from "../../shared/types.ts";

afterEach(() => vi.unstubAllGlobals());

const STATUS: PushStatusView = {
  enabled: true,
  vapidPublicKey: "BOmockVapidPublicKeyForPreviewOnly",
  events: { jobDone: true, jobFailed: true, jobWaiting: true, approval: true, routine: false },
  subscriptions: [{ id: "d-1", endpointHost: "push.example", label: "iPhone", createdAt: "2026-12-07T00:00:00Z", lastUsedAt: "2026-12-07T01:00:00Z" }],
};

describe("设置 → 通知的接口", () => {
  it("状态走 /api/push/status", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(STATUS)));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.pushStatus()).resolves.toEqual(STATUS);
    expect(fetch.mock.calls[0]![0]).toBe("/api/push/status");
  });

  it("改开关、按 id 退订都带 X-Hob-Push-Request 标记头", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(STATUS)));
    vi.stubGlobal("fetch", fetch);

    await realApi.patchPushConfig({ events: { routine: true } });
    await realApi.unsubscribePushDevice("d-1");

    const [patchPath, patchInit] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(patchPath).toBe("/api/push/config");
    expect(patchInit.method).toBe("PATCH");
    expect(patchInit.headers).toMatchObject({ "X-Hob-Push-Request": "1", "content-type": "application/json" });
    expect(JSON.parse(String(patchInit.body))).toEqual({ events: { routine: true } });

    const [dropPath, dropInit] = fetch.mock.calls[1]! as [string, RequestInit];
    expect(dropPath).toBe("/api/push/unsubscribe");
    expect(dropInit.method).toBe("POST");
    expect(dropInit.headers).toMatchObject({ "X-Hob-Push-Request": "1" });
    expect(JSON.parse(String(dropInit.body))).toEqual({ id: "d-1" });
  });

  it("测试通知只按 id 发，不带完整 endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ sent: 1, removed: 0 })));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.testPushDevice("d-1")).resolves.toEqual({ sent: 1, removed: 0 });
    const [path, init] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(path).toBe("/api/push/test");
    expect(JSON.parse(String(init.body))).toEqual({ id: "d-1" });
  });
});

describe("设置 → 通知（演示模式）", () => {
  it("有一台假设备；改开关和退订都在内存里生效", async () => {
    const api = createMock();
    const first = await api.pushStatus();
    expect(first.subscriptions).toHaveLength(1);
    expect(first.subscriptions[0]).toMatchObject({ endpointHost: "push.example", label: "iPhone" });
    expect(first.events.routine).toBe(false);

    const changed = await api.patchPushConfig({ enabled: false, events: { routine: true } });
    expect(changed.enabled).toBe(false);
    expect(changed.events.routine).toBe(true);

    const removed = await api.unsubscribePushDevice(first.subscriptions[0]!.id);
    expect(removed.subscriptions).toEqual([]);
  });
});

describe("设置 → 通知：设备名", () => {
  it("订阅时报了名字就用名字，没有就按 ua 认，都不认识叫「浏览器」", () => {
    expect(pushDeviceTitle({ label: "厨房的 iPad", ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe("厨房的 iPad");
    expect(pushDeviceTitle({ label: "   ", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)" })).toBe("iPhone");
    expect(pushDeviceTitle({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)" })).toBe("Mac");
    expect(pushDeviceTitle({})).toBe("浏览器");
  });
});

describe("设置 → 通知：权限状态", () => {
  it("已允许 / 已拒绝 / 还没允许各有文案和颜色", () => {
    expect(permissionState("granted")).toEqual({ text: "已允许", tone: "ok" });
    expect(permissionState("denied")).toEqual({ text: "已拒绝", tone: "bad" });
    expect(permissionState("default")).toEqual({ text: "还没允许", tone: "" });
    expect(permissionState(null)).toEqual({ text: "还没允许", tone: "" });
  });
});

describe("设置 → 通知：五类通知", () => {
  it("顺序固定，最后一类是定时任务（默认关、容易吵）", () => {
    expect([...PUSH_EVENT_KEYS]).toEqual(["jobDone", "jobFailed", "jobWaiting", "approval", "routine"]);
    expect(PUSH_EVENT_KEYS.at(-1)).toBe("routine");
    expect(PUSH_EVENT_KEYS.map((key) => pushEventLabel(key))).toEqual(["任务完成", "任务失败", "等你回复", "等你确认", "定时任务"]);
  });
});

describe("设置 → 通知：测试通知失败", () => {
  it("404 是设备已经不在了，502 是推送服务拒收，其余照原样显示", () => {
    expect(pushTestIssue(404)).toBe("gone");
    expect(pushTestIssue(502)).toBe("rejected");
    expect(pushTestIssue(500)).toBe("other");
    expect(pushTestIssue(0)).toBe("other");
    expect(pushTestIssue(undefined)).toBe("other");
  });
});
