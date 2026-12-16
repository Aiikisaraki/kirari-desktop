// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { OneBotAdapter } from "./onebot-adapter";
import { QQOfficialAdapter } from "./qqofficial-adapter";
import { SendTracker, deliveryCapabilities } from "./delivery";

afterEach(() => { vi.unstubAllGlobals(); });

it("OneBot 按 echo 匹配乱序回执，拒绝失败、缺失 ID 和断线", async () => {
  const bot: any = new OneBotAdapter({ type: "onebot", config: {} } as any);
  const frames: any[] = [];
  bot.ws = { readyState: 1, send: (line: string) => frames.push(JSON.parse(line)), close() {} };
  const send = () => bot.sendMessage({ isGroup: true, replyGroupId: "123" }, { text: "ok" });
  const ack = (i: number, id?: number, retcode = 0) => bot.handleFrame(JSON.stringify({
    echo: frames[i].echo, status: "ok", retcode, data: { message_id: id },
  }));
  const a = send(), b = send();
  expect(frames[0].params.group_id).toBe("123");
  await ack(1, 2);
  await ack(0, 1);
  expect((await a).messageId).toBe("1");
  expect((await b).messageId).toBe("2");
  const rejected = expect(send()).rejects.toThrow("retcode=1");
  await ack(2, 3, 1);
  await rejected;
  const missing = expect(send()).rejects.toThrow("消息 ID");
  await ack(3);
  await missing;
  const pending = expect(send()).rejects.toThrow("断开");
  bot.disconnect();
  await pending;
});

it("OneBot 忽略错误 echo 和过期回执", async () => {
  const tracker = new SendTracker();
  let echo = "";
  const pending = tracker.send({}, line => { echo = JSON.parse(line).echo; }, 5);
  expect(tracker.accept({ echo: "other" })).toBe(false);
  expect(tracker.accept({ echo, post_type: "message" })).toBe(false);
  await expect(pending).rejects.toThrow("超时");
  expect(tracker.accept({ echo })).toBe(false);
});

it.each([
  ["C2C_MESSAGE_CREATE", "v2/users/u"],
  ["GROUP_AT_MESSAGE_CREATE", "v2/groups/g"],
  ["AT_MESSAGE_CREATE", "channels/c"],
  ["DIRECT_MESSAGE_CREATE", "dms/d"],
])("官方 %s 只向原场景回复并去重", async (event, path) => {
  const bot: any = new QQOfficialAdapter({ type: "qqofficial", config: { appId: "routes" } } as any);
  expect(bot.isConnected).toBe(false);
  bot.handleEvent("READY", {});
  expect(bot.isConnected).toBe(true);
  bot.fetchAccessToken = async () => "fake";
  const fetcher = vi.fn(async () => Response.json({ id: "reply" }));
  vi.stubGlobal("fetch", fetcher);
  const onMessage = vi.fn();
  bot.on("message", onMessage);
  const data = { id: "in", content: "hello", author: { id: "a", user_openid: "u", member_openid: "m" },
    group_openid: "g", channel_id: "c", guild_id: "d" };
  bot.handleEvent(event, data);
  bot.handleEvent(event, data);
  expect(onMessage).toHaveBeenCalledTimes(1);
  const msg = onMessage.mock.calls[0][0];
  await expect(bot.sendMessage(msg, { text: "ok" })).resolves.toMatchObject({ messageId: "reply" });
  expect(fetcher).toHaveBeenCalledWith("https://api.bot.qq.com/" + path + "/messages",
    expect.objectContaining({ body: expect.stringContaining('"msg_id":"in"') }));
  await expect(bot.sendMessage({ ...msg }, { text: "ok" })).rejects.toThrow("上下文");
  expect(deliveryCapabilities("qqofficial").proactive).toBe(true);
  fetcher.mockImplementation(async () => Response.json({ code: 42 }));
  await expect(bot.sendMessage(msg, { text: "ok" })).rejects.toThrow("code=42");
});

it.each([[false, "users/u"], [true, "groups/g"]] as const)("官方主动消息 %s 明确指定目标且不携带回复或召回字段", async (isGroup, path) => {
  const bot: any = new QQOfficialAdapter({ type: "qqofficial", config: {} } as any);
  bot.fetchAccessToken = async () => "fake";
  const send = () => bot.sendMessage({ isGroup, senderId: "u", replyGroupId: "g" }, { proactive: true, text: "hello" });
  const fetcher = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ id: "sent" }));
  vi.stubGlobal("fetch", fetcher);
  await expect(send()).rejects.toThrow("未就绪");
  bot.handleEvent("READY", {});
  await expect(send()).resolves.toMatchObject({ messageId: "sent" });
  const [url, options] = fetcher.mock.calls[0];
  expect(url).toBe("https://api.bot.qq.com/v2/" + path + "/messages");
  expect(JSON.parse(String(options.body))).toEqual({ content: "hello", msg_type: 0 });
  fetcher.mockImplementation(async () => Response.json({ code: 429 }, { status: 429 }));
  await expect(send()).rejects.toThrow("429");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("群聊上传图片、语音、视频和文件，引用原消息且分配连续序号", async () => {
  const bot: any = new QQOfficialAdapter({ type: "qqofficial", config: {} } as any);
  bot.fetchAccessToken = async () => "fake";
  let msg: any;
  bot.on("message", (value: unknown) => { msg = value; });
  bot.handleEvent("GROUP_AT_MESSAGE_CREATE", { id: "in", content: "hello", author: { member_openid: "m" },
    group_openid: "g", message_scene: { ext: [{ msg_idx: "REFIDX_test" }] } });
  const uploads: any[] = [], messages: any[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (url.endsWith("/files")) {
      uploads.push(body);
      return Response.json({ file_info: "file" + uploads.length });
    }
    messages.push(body);
    return Response.json({ id: "sent" + messages.length });
  });
  const result = await bot.sendMessage(msg, { text: "ok", images: ["data:image/png;base64,YQ=="],
    audio: { dataUrl: "data:audio/mpeg;base64,YQ==" },
    files: [{ name: "test.mp4", kind: "video", source: "https://example.org/test.mp4" },
      { name: "test.txt", kind: "file", source: "data:text/plain;base64,YQ==" }] });
  expect(uploads.map(u => u.file_type)).toEqual([1, 3, 2, 4]);
  expect(uploads.every(u => u.srv_send_msg === false)).toBe(true);
  expect(messages.map(m => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
  expect(messages[0].message_reference.message_id).toBe("REFIDX_test");
  expect(messages[1]).toEqual({ msg_id: "in", msg_seq: 2, msg_type: 7, media: { file_info: "file1" } });
  expect(result.messageIds).toHaveLength(5);
});

it("单聊限制格式和条数，上传失败不发消息，部分成功不重试", async () => {
  const { sendQQ } = await import("./delivery");
  const send = (extra: object) => sendQQ("c2c", "u", "in", { text: "hello", ...extra }, "fake", vi.fn());
  const fetcher = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetcher);
  await expect(send({ audio: { dataUrl: "data:audio/mpeg;base64,YQ==" } })).rejects.toThrow("格式");
  const img = "https://example.org/test.jpg";
  await expect(send({ images: Array(4).fill(img) })).rejects.toThrow("上限");
  expect(fetcher).not.toHaveBeenCalled();
  await expect(send({ images: [img] })).rejects.toThrow("file_info");
  fetcher.mockResolvedValueOnce(Response.json({ file_info: "f" })).mockResolvedValueOnce(Response.json({ id: "1" }));
  await expect(send({ images: [img] })).rejects.toThrow("已受理 1 条");
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("同 AppID 并发回复不复用序号，超时不退回序号，过期不转主动", async () => {
  const { sendQQ } = await import("./delivery");
  const seq: number[] = [];
  vi.stubGlobal("fetch", async (_: string, opts: RequestInit) => {
    const n = JSON.parse(String(opts.body)).msg_seq;
    seq.push(n);
    if (n === 3) throw Error("timeout");
    return Response.json({ id: String(n) });
  });
  const send = (receivedAt = Date.now()) => sendQQ("c2c", "user", "original", { text: "hello" },
    "fake", vi.fn(), undefined, { appId: "test", receivedAt });
  await expect(send(Date.now() - 3600000)).rejects.toThrow("60 分钟");
  await Promise.all([send(), send()]);
  await expect(send()).rejects.toThrow("timeout");
  await send();
  await expect(send()).rejects.toThrow("上限");
  expect(seq).toEqual([1, 2, 3, 4]);
});

it("主动频控按应用、场景、接收方隔离，滚动窗口到期恢复", async () => {
  const { QQBudget } = await import("./delivery");
  const budget = new QQBudget();
  const push = (now: number, appId = "a", target = "x", verified = false, scene = "c2c") =>
    budget.check(scene, target, undefined, { appId, verified }, 1, true, now);
  for (let i = 0; i < 5; i++) push(0);
  expect(() => push(0, "a", "y")).toThrow("机器人频控");
  push(0, "b");
  push(0, "a", "x", false, "group");
  push(1000);
  for (let i = 0; i < 10; i++) push(1000, "v", "x", true);
  expect(() => push(1000, "v", "x", true)).toThrow("机器人频控");
  for (let i = 0; i < 1000; i++) push(60000 * Math.floor(i / 20), "g", "x", false, "group");
  expect(() => push(3000000, "g", "x", false, "group")).toThrow("接收方频控");
  push(86400000, "g", "x", false, "group");
});
