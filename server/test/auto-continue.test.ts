import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { issueCookie } from "../src/auth.ts";
import { createApp } from "../src/http.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

const failed = (message = "521 status code (no body)") => fauxAssistantMessage("", { stopReason: "error", errorMessage: message });
const notes = (hob: TestHob) => hob.runtime.router.items("hob").items.filter((item) => item.kind === "note");
const assistants = (hob: TestHob) => hob.runtime.router.items("hob").items.filter((item) => item.kind === "assistant");
const users = (hob: TestHob) => hob.runtime.router.items("hob").items.filter((item) => item.kind === "user");

afterEach(() => { /* 每个用例自己 close */ });

describe("模型调用失败后的继续", () => {
  it("设置接口能改自动重试开关，默认是开的", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = `hob=${issueCookie(hob.runtime.config)}`;
      expect(hob.runtime.settings.settings.retry).toMatchObject({ enabled: true, autoContinue: true });
      const response = await app.request("/api/settings", {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ revision: hob.runtime.settings.get().revision, patch: { retry: { enabled: false, autoContinue: false } } }),
      });
      expect(response.status).toBe(200);
      expect(hob.runtime.settings.settings.retry).toMatchObject({ enabled: false, autoContinue: false });
    } finally { hob.close(); }
  });

  it("重试成功只留一条正常回复，不留失败半截", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 2, baseDelayMs: 1 } });
    try {
      hob.faux.setResponses([failed(), text("接着做完了。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");
      expect(hob.faux.state.callCount).toBe(2);
      expect(assistants(hob).map((item) => item.kind === "assistant" ? item.text : "")).toEqual(["接着做完了。"]);
      expect(notes(hob).some((item) => item.text.includes("未能回复"))).toBe(false);
    } finally { hob.close(); }
  });

  it("设置里关掉自动重试：失败立即写说明，只调一次模型", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 2, baseDelayMs: 1 }, settings: { retry: { enabled: false } } });
    try {
      hob.faux.setResponses([failed(), text("不该用到")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => notes(hob).some((item) => item.text.includes("未能回复")));
      expect(hob.faux.state.callCount).toBe(1);
      expect(notes(hob).at(-1)?.text).toContain("hob-faux：521 status code (no body)");
    } finally { hob.close(); }
  });

  it("POST /continue 接着跑，不重发用户消息", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 } });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = `hob=${issueCookie(hob.runtime.config)}`;
      hob.faux.setResponses([failed()]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => notes(hob).some((item) => item.text.includes("未能回复")));

      hob.faux.setResponses([text("接着做完了。")]);
      const response = await app.request("/api/assistants/hob/continue", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(202);
      await waitFor(() => assistants(hob).some((item) => item.kind === "assistant" && item.text === "接着做完了。"));
      expect(users(hob)).toHaveLength(1);
      expect(notes(hob).some((item) => item.text.includes("未能回复"))).toBe(true);
    } finally { hob.close(); }
  });

  it("群里某个成员失败后也能继续，不重发用户消息", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 } });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = `hob=${issueCookie(hob.runtime.config)}`;
      const group = hob.runtime.groups.create({ name: "资料群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([failed()]);
      await hob.runtime.groups.send(group.id, { text: "在吗" });
      const timeline = () => hob.runtime.groups.items(group.id).items;
      await waitFor(() => timeline().some((item) => item.kind === "note" && item.text.includes("未能回复")));

      hob.faux.setResponses([text("接着做完了。")]);
      const response = await app.request(`/api/groups/${group.id}/members/hob/continue`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(202);
      await waitFor(() => timeline().some((item) => item.kind === "assistant" && item.text === "接着做完了。"));
      expect(timeline().filter((item) => item.kind === "user")).toHaveLength(1);
    } finally { hob.close(); }
  });

  it("没有失败提示时 continue 返回 409", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = `hob=${issueCookie(hob.runtime.config)}`;
      hob.faux.setResponses([text("好的。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");
      const response = await app.request("/api/assistants/hob/continue", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(409);
    } finally { hob.close(); }
  });

  it("可恢复错误：过一会儿自己接着跑，只继续一次", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 } });
    try {
      hob.runtime.router.autoContinueDelayMs = 1;
      hob.faux.setResponses([failed(), text("自己接着做完了。"), text("不该再继续")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => assistants(hob).some((item) => item.kind === "assistant" && item.text === "自己接着做完了。"));
      expect(users(hob)).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(assistants(hob).map((item) => item.kind === "assistant" ? item.text : "")).toEqual(["自己接着做完了。"]);
    } finally { hob.close(); }
  });

  it("关掉「重试失败后自动继续」：失败后不再自己跑", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 }, settings: { retry: { autoContinue: false } } });
    try {
      hob.runtime.router.autoContinueDelayMs = 1;
      hob.faux.setResponses([failed(), text("不该用到")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => notes(hob).some((item) => item.text.includes("未能回复")));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(assistants(hob)).toHaveLength(0);
    } finally { hob.close(); }
  });

  it("鉴权失败不自动继续（再试也不会好）", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 } });
    try {
      hob.runtime.router.autoContinueDelayMs = 1;
      hob.faux.setResponses([failed("401 status code (no body)"), text("不该用到")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => notes(hob).some((item) => item.text.includes("未能回复")));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(assistants(hob)).toHaveLength(0);
    } finally { hob.close(); }
  });

  it("用户又说话了：之前排着的自动继续作废", async () => {
    const hob = makeHob({}, { memory: "off", retry: { maxRetries: 0 } });
    try {
      hob.runtime.router.autoContinueDelayMs = 50;
      hob.faux.setResponses([failed(), text("新消息的回复。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await waitFor(() => notes(hob).some((item) => item.text.includes("未能回复")));
      await hob.runtime.router.send("hob", { text: "再试一次" });
      await hob.runtime.router.waitIdle("hob");
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(users(hob)).toHaveLength(2);
      expect(assistants(hob).map((item) => item.kind === "assistant" ? item.text : "")).toEqual(["新消息的回复。"]);
    } finally { hob.close(); }
  });
});
