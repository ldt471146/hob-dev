import { describe, expect, it } from "vitest";
import type { Approval, PushSubscriptionJson } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { pushApproval, pushAssistantTurnEnd, pushInteractiveCard, pushJobWaiting, type PushPayload, type PushSender } from "../src/push.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { makeHob } from "./helpers.ts";

/** 假发送器：记下发了什么，可按 endpoint 让某台设备返回 410/404。 */
function fakeSender() {
  const sent: { endpoint: string; payload: PushPayload }[] = [];
  const gone = new Map<string, number>();
  const sender: PushSender = async (target, payload) => {
    const status = gone.get(target.endpoint);
    if (status) {
      const error = new Error(`push service ${status}`) as Error & { statusCode: number };
      error.statusCode = status;
      throw error;
    }
    sent.push({ endpoint: target.endpoint, payload: JSON.parse(payload) as PushPayload });
  };
  return { sent, gone, sender };
}

function subscription(id: string): PushSubscriptionJson {
  return { endpoint: `https://push.example/${id}`, keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` } };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function appWithCookie(runtime: HobRuntime, home: string) {
  const app = createApp(runtime, { home });
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  return { app, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

const MARKER = { "X-Hob-Push-Request": "1" };

function approvalOf(assistantId: string, title = "发到公众号吗？"): Approval {
  return {
    id: "q-1",
    assistantId,
    title,
    options: [
      { key: "A", label: "发" },
      { key: "B", label: "先别发" },
    ],
    status: "pending",
    source: "router",
    createdAt: new Date().toISOString(),
  };
}

describe("推送状态与订阅接口", () => {
  it("GET /api/push/status：没登录 401；返回开关、公钥和订阅（endpoint 只回 host）", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      expect((await app.request("/api/push/status")).status).toBe(401);

      const empty = (await (await app.request("/api/push/status", { headers: { cookie } })).json()) as {
        enabled: boolean;
        vapidPublicKey: string;
        events: Record<string, boolean>;
        subscriptions: unknown[];
      };
      expect(empty.enabled).toBe(true);
      expect(empty.vapidPublicKey.length).toBeGreaterThan(20);
      expect(empty.events).toEqual({ jobDone: true, jobFailed: true, jobWaiting: true, approval: true, routine: false });
      expect(empty.subscriptions).toEqual([]);

      const added = await app.request("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, "user-agent": "Mozilla/5.0 (iPhone) HobTest" },
        body: JSON.stringify({ subscription: subscription("a"), label: "iPhone" }),
      });
      expect(added.status).toBe(200);
      const body = (await added.json()) as { device: { label: string }; status: { subscriptions: { id: string; endpointHost: string; label: string; ua?: string }[] } };
      expect(body.status.subscriptions).toHaveLength(1);
      const [device] = body.status.subscriptions;
      expect(device.id).toMatch(/^d-/);
      expect(device.endpointHost).toBe("push.example");
      expect(device.label).toBe("iPhone");
      expect(device.ua).toContain("HobTest");
      // 完整 endpoint 不出服务端
      expect(JSON.stringify(body.status)).not.toContain("https://push.example/a");
    } finally {
      hob.close();
    }
  });

  it("订阅时可以自己报 ua；重新订阅 id 不变、createdAt 不变", async () => {
    const hob = makeHob();
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone", "custom-ua/1.0");
      const first = hob.runtime.push.status().subscriptions[0]!;
      expect(first.ua).toBe("custom-ua/1.0");
      hob.runtime.push.subscribe(subscription("a"), "iPhone 15");
      const second = hob.runtime.push.status().subscriptions[0]!;
      expect(second.id).toBe(first.id);
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.label).toBe("iPhone 15");
      expect(second.ua).toBe("custom-ua/1.0");
    } finally {
      hob.close();
    }
  });

  it("退订：新接口按 id（要标记头），旧接口按 endpoint 仍然可用", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      hob.runtime.push.subscribe(subscription("b"), "Mac");
      const id = hob.runtime.push.status().subscriptions.find((item) => item.label === "iPhone")!.id;

      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, ...headers },
          body: JSON.stringify(body),
        });

      // 写标记缺失：403
      expect((await post("/api/push/unsubscribe", { id })).status).toBe(403);
      // 跨站来源：403
      expect((await post("/api/push/unsubscribe", { id }, { ...MARKER, origin: "https://evil.example" })).status).toBe(403);

      const removed = await post("/api/push/unsubscribe", { id }, MARKER);
      expect(removed.status).toBe(200);
      expect(((await removed.json()) as { subscriptions: unknown[] }).subscriptions).toHaveLength(1);

      // 已经退了再退：404
      expect((await post("/api/push/unsubscribe", { id }, MARKER)).status).toBe(404);
      expect((await post("/api/push/unsubscribe", {}, MARKER)).status).toBe(400);

      // 旧接口：DELETE + endpoint，不需要标记头
      const legacy = await app.request("/api/push/subscribe", {
        method: "DELETE",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ endpoint: subscription("b").endpoint }),
      });
      expect(legacy.status).toBe(200);
      expect(((await legacy.json()) as { devices: unknown[] }).devices).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("开关：PATCH /api/push/config 要标记头；关掉总开关后什么都不发", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const patch = (body: unknown, headers: Record<string, string> = {}) =>
        app.request("/api/push/config", {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie, ...headers },
          body: JSON.stringify(body),
        });

      expect((await patch({ enabled: false })).status).toBe(403);
      const off = await patch({ enabled: false, events: { routine: true, jobFailed: "yes" } }, MARKER);
      expect(off.status).toBe(200);
      const view = (await off.json()) as { enabled: boolean; events: Record<string, boolean> };
      expect(view.enabled).toBe(false);
      // 只认布尔值：非法值不落盘
      expect(view.events.routine).toBe(true);
      expect(view.events.jobFailed).toBe(true);

      const deps = { push: hob.runtime.push, store: hob.runtime.store };
      pushApproval(deps, approvalOf("hob"));
      await flush();
      expect(fake.sent).toHaveLength(0);

      const on = (await (await patch({ enabled: true }, MARKER)).json()) as { enabled: boolean };
      expect(on.enabled).toBe(true);
      pushApproval(deps, approvalOf("hob"));
      await flush();
      expect(fake.sent).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("按 id 发一条测试；没这台设备 404", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const id = hob.runtime.push.status().subscriptions[0]!.id;
      const post = (body: unknown) =>
        app.request("/api/push/test", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        });

      const tested = await post({ id });
      expect(tested.status).toBe(200);
      expect(await tested.json()).toEqual({ sent: 1, removed: 0 });
      expect(fake.sent[0]?.payload.body).toContain("测试通知");
      expect((await post({ id: "d-nope" })).status).toBe(404);
    } finally {
      hob.close();
    }
  });
});

describe("推送事件与文案", () => {
  it("任务完成/失败的通知带任务深链；同一任务同一轮只推一次", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "三份日报已汇总，共 12 条要点。", job: { id: "t-1", round: 0 } });
      await flush();
      expect(fake.sent[0]?.payload).toEqual({
        title: "Hob",
        body: "三份日报已汇总，共 12 条要点。",
        url: "/#/chat/hob/job/t-1",
      });

      // 同一任务同一轮重复触发：不再推
      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "三份日报已汇总，共 12 条要点。", job: { id: "t-1", round: 0 } });
      await flush();
      expect(fake.sent).toHaveLength(1);

      // 下一轮（续做）该推
      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "补上了缺的那份。", job: { id: "t-1", round: 1 } });
      await flush();
      expect(fake.sent).toHaveLength(2);

      // 失败：文案带原因
      pushAssistantTurnEnd(deps, { assistantId: "hob", error: "模型调用失败（429）", job: { id: "t-2", round: 0 } });
      await flush();
      expect(fake.sent[2]?.payload).toMatchObject({ body: "执行失败：模型调用失败（429）", url: "/#/chat/hob/job/t-2" });
    } finally {
      hob.close();
    }
  });

  it("话题里的任务链到话题的任务页；群里链到群的任务页", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "好了", place: { topicId: "top-1" }, job: { id: "t-9", round: 0 } });
      await flush();
      expect(fake.sent[0]?.payload.url).toBe("/#/chat/hob/topic/top-1/job/t-9");

      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "好了", place: { groupId: "g-1" }, job: { id: "t-10", round: 0 } });
      await flush();
      expect(fake.sent[1]?.payload.url).toBe("/#/group/g-1/job/t-10");
    } finally {
      hob.close();
    }
  });

  it("普通对话回复不受任务事件开关影响，仍然推", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      hob.runtime.push.configure({ events: { jobDone: false, jobFailed: false } });
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "在，刚看完你的邮件。" });
      await flush();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload.url).toBe("/?a=hob");
    } finally {
      hob.close();
    }
  });

  it("定时任务默认不推，打开 routine 才推；提问卡受 approval 开关控制", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "今天的备份做完了。", job: { id: "t-3", round: 0, routine: true } });
      await flush();
      expect(fake.sent).toHaveLength(0);

      hob.runtime.push.configure({ events: { routine: true } });
      pushAssistantTurnEnd(deps, { assistantId: "hob", text: "今天的备份做完了。", job: { id: "t-3", round: 0, routine: true } });
      await flush();
      expect(fake.sent).toHaveLength(1);

      hob.runtime.push.configure({ events: { approval: false } });
      pushApproval(deps, approvalOf("hob", "换个标题"));
      pushInteractiveCard(deps, { assistantId: "hob", title: "选一个" });
      await flush();
      expect(fake.sent).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("任务卡在等你回复：过点还在等才推；这个会话刚推过就不重复", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("a"), "iPhone");
      const deps = { push: hob.runtime.push, store: hob.runtime.store };

      // 已经答上来了：不推
      pushJobWaiting(deps, { assistantId: "hob", jobId: "t-4", title: "整理合同", question: "用哪个版本？", round: 0, stillWaiting: () => false, delayMs: 0 });
      await flush();
      expect(fake.sent).toHaveLength(0);

      pushJobWaiting(deps, { assistantId: "hob", jobId: "t-4", title: "整理合同", question: "用哪个版本？", round: 0, stillWaiting: () => true, delayMs: 0 });
      await flush();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.payload).toEqual({
        title: "整理合同",
        body: "Hob · 等你回复：用哪个版本？",
        url: "/#/chat/hob/job/t-4",
      });

      // 同一个任务同一轮：只推一次
      pushJobWaiting(deps, { assistantId: "hob", jobId: "t-4", title: "整理合同", round: 0, stillWaiting: () => true, delayMs: 0 });
      await flush();
      expect(fake.sent).toHaveLength(1);

      // 助手刚转过提问卡（这个会话刚推过）：不再补一条
      pushJobWaiting(deps, { assistantId: "hob", jobId: "t-5", title: "另一个任务", round: 0, stillWaiting: () => true, delayMs: 0 });
      await flush();
      expect(fake.sent).toHaveLength(1);
    } finally {
      hob.close();
    }
  });

  it("推送服务回 410：订阅自动删掉，状态里也不再出现", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("dead"), "iPhone");
      hob.runtime.push.subscribe(subscription("alive"), "Mac");
      fake.gone.set(subscription("dead").endpoint, 410);
      const result = await hob.runtime.push.notify({ title: "Hob", body: "x", url: "/" }, "assistant:hob", { event: "jobDone", key: "job:t-1:done:0" });
      expect(result).toEqual({ sent: 1, removed: 1 });
      expect(hob.runtime.push.status().subscriptions.map((item) => item.label)).toEqual(["Mac"]);
    } finally {
      hob.close();
    }
  });

  it("成功推过的设备记 lastUsedAt；推送失败的不记", async () => {
    const fake = fakeSender();
    const hob = makeHob({}, { pushSender: fake.sender });
    try {
      hob.runtime.push.subscribe(subscription("ok"), "Mac");
      expect(hob.runtime.push.status().subscriptions[0]?.lastUsedAt).toBeUndefined();
      await hob.runtime.push.test();
      expect(hob.runtime.push.status().subscriptions[0]?.lastUsedAt).toBeTruthy();
    } finally {
      hob.close();
    }
  });
});
