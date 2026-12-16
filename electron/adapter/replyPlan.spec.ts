// @vitest-environment node
import { it, expect, vi } from "vitest";
import { ReplyPlan, replyTools, synthesizeReply } from "./replyPlan";
import { OneBotAdapter } from "./onebot-adapter";

it("选择仅作用于当前回复，拒绝换人和不支持的格式，不发生部分变更", () => {
  const input = { protocol: "qqofficial", group: false, voice: false, quote: true, status: () => "已受理" };
  const a = new ReplyPlan(input), b = new ReplyPlan(input);
  expect(replyTools([])).toEqual([]);
  expect(replyTools([], a)).toHaveLength(1);
  expect(JSON.parse(a.run({ action: "inspect" }))).toMatchObject({ recent: "已受理", readReceipt: false });
  for (const args of [{ target: "someone" }, { format: "voice" }, { url: "file:///secret" }]) {
    expect(a.run({ action: "select", quote: false, ...args })).toContain("error");
    expect(a.quote).toBe(true);
  }
  a.run({ action: "select", format: "text", quote: false });
  expect(a.images(["test"])).toEqual([]);
  expect(b.images(["test"])).toEqual(["test"]);
  expect(b.quote).toBe(true);
});

it("OneBot 按当前消息 ID 引用，只有绑定语音服务才能选语音", async () => {
  const bot: any = new OneBotAdapter({ type: "onebot" } as any);
  const send = vi.fn();
  bot.ws = { readyState: 1, send };
  const plan = new ReplyPlan({ protocol: "onebot", group: false, voice: true, quote: true });
  plan.run({ action: "select", format: "voice", quote: true });
  expect(plan.voice).toBe(true);
  const pending = bot.sendMessage({ senderId: "7", replyId: "23" }, { text: "ok", quote: plan.quote });
  const frame = JSON.parse(send.mock.calls[0][0]);
  expect(frame.params.message[0]).toEqual({ type: "reply", data: { id: "23" } });
  await bot.handleFrame(JSON.stringify({ echo: frame.echo, retcode: 0, status: "ok", data: { message_id: 123 } }));
  await pending;
  expect(await synthesizeReply({ synthesize: async () => { throw Error(); } }, "ok")).toBeNull();
  expect(await synthesizeReply({ synthesize: async () => ({ durationMs: 16000, dataUrl: "data:audio/wav;base64,YQ==" }) }, "ok")).toBeNull();
});

it("表达方式只接受语音的三个档位，切回文字清除语速", async () => {
    const plan = new ReplyPlan({ protocol: "qqofficial", group: false, quote: false, voice: true });
    for (const expression of ["__proto__", "sad", 2])
        expect(plan.run({ action: "select", format: "voice", expression })).toMatch(/^error/);
    expect(plan.run({ action: "select", format: "text", expression: "gentle" })).toMatch(/^error/);
    const synthesize = vi.fn(async () => ({ durationMs: 1000, dataUrl: "data:audio/wav;base64,YQ==" }));
    for (const [expression, speed] of [["gentle", 0.92], ["lively", 1.06]] as const) {
        plan.run({ action: "select", format: "voice", expression });
        await synthesizeReply({ synthesize }, "ok", "mp3", plan.speed);
        expect(synthesize).toHaveBeenCalledWith({ text: "ok", format: "mp3", speed });
    }
    plan.run({ action: "select", format: "text" });
    expect(plan.speed).toBe(1);
    expect(plan.voice).toBe(false);
});
