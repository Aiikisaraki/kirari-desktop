// @vitest-environment node
import { expect, it, vi, afterEach } from "vitest";
import { QQHistory } from "./lifecycle";
import { BotBackendClient } from "./bot-backend-client";
import { QQOfficialAdapter } from "./qqofficial-adapter";

const chat = vi.hoisted(() => vi.fn());
vi.mock("../ai/engine", () => ({ chat, isConfigured: () => true }));
vi.mock("../model-config", () => ({ readModelConfigFile: () => ({}) }));
vi.mock("../frontend-tools", () => ({ collectBasePersona: () => "", collectSkillPrompts: () => [] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("同一会话的请求乱序完成时仍使用各自回调和上下文", async () => {
  const client = new BotBackendClient();
  const shared = { images: [], sessionId: "same", locationScope: null };
  const a = vi.fn(), b = vi.fn();
  let finish!: (result: unknown) => void;
  chat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ speech: "B" });
  const first = client.send({ ...shared, content: "a", respond: a, scene: { qqContext: "quoted" } });
  await client.send({ ...shared, content: "b", respond: b });
  expect(a).not.toHaveBeenCalled();
  expect(b.mock.calls[0][0].speech).toBe("B");
  expect(chat.mock.calls[0][0].scene.qqContext).toBe("quoted");
  expect(chat.mock.calls[0][0].text).toBe("a");
  finish({ speech: "A" });
  await first;
  expect(a.mock.calls[0][0].speech).toBe("A");
  expect(b).toHaveBeenCalledTimes(1);
});

it("引用隔离应用、群和发言者，过期后不返回摘录", () => {
  vi.useFakeTimers();
  const h = new QQHistory();
  const scope = { app: "app", scene: "group", target: "g", participant: "p" };
  h.context(scope, "secret", "ref");
  expect(h.context(scope, "?", undefined, "ref")).toContain("secret");
  for (const change of [{ app: "b" }, { target: "x" }, { scene: "c2c" }, { participant: "other" }])
    expect(h.context({ ...scope, ...change }, "?", undefined, "ref")).not.toContain("secret");
  vi.advanceTimersByTime(1800000);
  expect(h.context(scope, "?", undefined, "ref")).not.toContain("secret");
});

it("官方网关收发、引用、查询回执、自然语言撤回及清除摘录", async () => {
  const bot: any = new QQOfficialAdapter({ type: "qqofficial", ownerAccount: "owner", config: { appId: "context" } } as any);
  bot.fetchAccessToken = async () => "fake";
  const messages: any[] = [];
  bot.on("message", (msg: any) => messages.push(msg));
  const emit = (id: string, content: string, quote?: string) => bot.handleEvent("C2C_MESSAGE_CREATE", {
    id, content, author: { user_openid: "owner" }, message_scene: { ext: [{ msg_idx: id, ref_msg_idx: quote }] },
  });
  const fetcher = vi.fn(async (_url: string, opts: RequestInit) => opts.method === "DELETE"
    ? new Response(null, { status: 200 }) : Response.json({ id: "sent", ext_info: { ref_idx: "out" } }));
  vi.stubGlobal("fetch", fetcher);
  emit("one", "前文");
  await bot.sendMessage(messages[0], { text: "答案" });
  emit("two", "解释", "out");
  expect(messages[1].qqContext).toContain("答案");
  expect(messages[1].text).toBe("解释");
  emit("three", "上条发出去了吗");
  expect(messages[2].qqContext).toContain("已受理");
  emit("four", "不要撤回", "out");
  expect(fetcher).toHaveBeenCalledTimes(1);
  emit("five", "请撤回这条消息", "out");
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[1][1].method).toBe("DELETE");
  emit("six", "还有吗", "out");
  expect(messages.at(-1).qqContext).not.toContain("答案");
  expect(messages.at(-1).qqContext).toContain("已撤回");
  emit("seven", "刚才撤回了吗");
  expect(messages.at(-1).qqContext).toContain("已撤回");
});
