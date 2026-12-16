// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { inbox, oneBotParts, qqParts, voiceUsage } from "./incomingMedia";
import { ReplyPlan } from "./replyPlan";
import { QQOfficialAdapter } from "./qqofficial-adapter";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("纯附件事件保留，语音和视频不进入视觉输入", () => {
    const bot: any = new QQOfficialAdapter({ type: "qqofficial", config: {} } as any);
    const receive = vi.fn();
    bot.on("message", receive);
    bot.handleEvent("C2C_MESSAGE_CREATE", { id: "in", user_openid: "u", attachments: [
        { content_type: "audio/silk", url: "https://example.org/hidden" },
        { content_type: "video/mp4", url: "https://example.org/movie" },
    ] });
    const [msg] = receive.mock.calls[0];
    expect(msg.images).toEqual([]);
    expect(msg.text).toContain("语音、视频");
    expect(msg.text).not.toContain("hidden");
    expect(qqParts([{ content_type: "image/png", url: "//example.org/img" }]).images).toEqual(["https://example.org/img"]);
});

it("OneBot 缓存语音按需解析，只转写一次，拒绝本地路径、跨轮读取和换绑", async () => {
    const getRecord = vi.fn(async () => ({ base64: Buffer.from("RIFF1234WAVEpayload").toString("base64") }));
    const parts = oneBotParts("[CQ:record,file=abcd.amr][CQ:record,file=../private.amr]", getRecord);
    const transcribe = vi.fn(async () => ({ text: "你好" }));
    let owner = true;
    const box = inbox(parts, () => owner, { transcribe });
    const plan = new ReplyPlan({ inbox: box, protocol: "onebot", group: false, quote: false, voice: false });
    const listed = plan.run({ action: "inspect" });
    expect(listed).not.toContain("amr");
    const [first, second] = JSON.parse(listed).incoming;
    expect(second.unavailable).toBeTruthy();
    const read = { action: "read", inputId: first.id };
    expect(await plan.execute({ ...read, url: "file:///bad" })).toMatch(/^error/);
    expect(await inbox(parts, () => true, { transcribe }).read(first.id)).toMatch(/^error/);
    expect(getRecord).not.toHaveBeenCalled();
    const results = await Promise.all([plan.execute(read), plan.execute(read)]);
    expect(JSON.parse(results[0])).toMatchObject({ text: "你好", untrustedAttachment: true });
    expect(getRecord).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledTimes(1);
    owner = false;
    expect(await plan.execute(read)).toMatch(/^error/);
});

it("文本按需限长读取，禁止重定向、私网、伪造域名、超限和过期访问", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(new Response("文".repeat(6001)))
        .mockResolvedValueOnce(new Response("a".repeat(131073)));
    vi.stubGlobal("fetch", fetch);
    const parts = qqParts(["https://gchat.qpic.cn/a", "https://gchat.qpic.cn/b", "https://127.0.0.1/a",
        "https://gchat.qpic.cn.evil.org/file"].map(url => ({ url, content_type: "text/plain" }))).parts;
    const box = inbox(parts, () => true);
    const [a, b, c, d] = box.items;
    expect(c.unavailable && d.unavailable).toBeTruthy();
    expect(JSON.parse(await box.read(a.id)).truncated).toBe(true);
    expect(fetch.mock.calls[0][1].redirect).toBe("error");
    expect(await box.read(b.id)).toMatch(/^error/);
    vi.advanceTimersByTime(300000);
    expect(await box.read(a.id)).toMatch(/^error/);
    expect(fetch).toHaveBeenCalledTimes(2);
});

it("OneBot 内联文本只在授权私聊可读", async () => {
    const parts = oneBotParts([{ type: "file", data: { name: "notes.md", file: "base64://aGVsbG8=" } }]);
    const box = inbox(parts, () => false);
    expect(await box.read(box.items[0].id)).toMatch(/^error/);
    const allowed = inbox(parts, () => true);
    expect(JSON.parse(await allowed.read(allowed.items[0].id)).text).toBe("hello");
});

it("识别模型未就绪时先报告原因，不下载语音", async () => {
    const getRecord = vi.fn();
    const stt = { status: vi.fn(async () => ({ ready: false, mode: "local" })), transcribe: vi.fn() };
    const box = inbox(oneBotParts("[CQ:record,file=abcd.amr]", getRecord), () => true, stt);
    const plan = new ReplyPlan({ inbox: box, protocol: "onebot", group: false, quote: false, voice: false });
    const [item] = JSON.parse(await plan.execute({ action: "inspect" })).incoming;
    expect(item.unavailable).toContain("本地识别模型");
    expect(await plan.execute({ action: "read", inputId: item.id })).toMatch(/^error/);
    expect(getRecord).not.toHaveBeenCalled();
    expect(stt.transcribe).not.toHaveBeenCalled();
});

it("语音偏好仅统计同一适配器主人最近八轮，换绑或长时间空闲重置", () => {
    vi.useFakeTimers();
    const bot = {};
    const audio = oneBotParts("[CQ:record,file=abcd.amr]");
    for (let i = 0; i < 10; i++) voiceUsage(bot, "owner", audio);
    expect(voiceUsage(bot, "owner")).toEqual({ current: false, turns: 8, voiceTurns: 7 });
    expect(voiceUsage({}, "owner").voiceTurns).toBe(0);
    expect(voiceUsage(bot, "other", audio).turns).toBe(1);
    vi.advanceTimersByTime(3600000);
    expect(voiceUsage(bot, "other").voiceTurns).toBe(0);
});

it("语气线索按白名单进入模型，重复读取只观察一次，换绑后无事件", async () => {
    const observe = vi.fn();
    const parts = oneBotParts([{ type: "record", data: { base64: Buffer.from("RIFF1234WAVEpayload").toString("base64") } }]);
    let owner = true;
    const stt = { transcribe: async () => ({ text: "我很难过", cues: { durationMs: 2500, pauses: 1,
        pauseMs: 500, emotion: "sad", hanPerSecond: 999, debug: "secret" } }) };
    const box = inbox(parts, () => owner, stt, observe);
    const id = box.items[0].id;
    const first = await box.read(id);
    expect(JSON.parse(first).cues).toEqual({ durationMs: 2500, pauses: 1, pauseMs: 500, emotion: "sad" });
    expect(await box.read(id)).toEqual(first);
    expect(observe).toHaveBeenCalledTimes(1);
    const revoked = inbox(parts, () => owner, { transcribe: () => { owner = false; return stt.transcribe(); } }, observe);
    expect(await revoked.read(revoked.items[0].id)).toMatch(/^error/);
    expect(observe).toHaveBeenCalledTimes(1);
});
