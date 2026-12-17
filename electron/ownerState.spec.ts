// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Care } from "./care";
import { EnvironmentEvents } from "./environment";
import { ReplyPlan } from "./adapter/replyPlan";
import { describeParts, inbox, oneBotParts } from "./adapter/incomingMedia";
import { assessOwner, stillAppropriate, voiceResponse } from "./ownerState";

const now = 10000000;
const minute = 60000;
const user = (content: string, age = 0) => ({ role: "user", content, timestamp: now - age * minute });
const settings = { gentle: true, events: true, response: "advice" };

describe("主人状态与跨模态关心", () => {
    it("静默与恢复分别处理，不让情绪变好解除勿扰", () => {
        const history = [user("先别打扰我", 40), user("我好多了", 2)];
        expect(assessOwner(history, { mood: "gentle" }, now)).toMatchObject({ blocked: true, recovered: true, soft: false });
        const resume = assessOwner(history, { current: "可以继续聊了" }, now);
        expect(resume.blocked).toBe(false);
        expect(resume.reply).toContain("好转");
        expect(assessOwner(history, { current: "可以继续聊了", deviceQuiet: true }, now).blocked).toBe(true);
        expect(assessOwner([user("我难过", 2)], { mood: "resolved" }, now).soft).toBe(true);
    });
    it("临时倾听优先于长期建议，允许直接回复，过期后恢复", () => {
        const rows = [user("我很焦虑", 8), user("听我说就好", 7)];
        const state = assessOwner(rows, { settings }, now);
        expect(state.blocked).toBe(true);
        expect(state.reply).toContain("先听");
        expect(state.reply).not.toContain("可行的建议");
        expect(assessOwner(rows, { settings, current: "给我点建议" }, now).reply).toContain("可行的建议");
        expect(assessOwner(rows, { settings }, now + 9 * minute).blocked).toBe(false);
    });
    it("忙碌有时效，普通沉默、转述、群聊上下文和过期内容不能作证据", () => {
        const rows = [user("我正在开会", 29)];
        expect(assessOwner(rows, {}, now).busy).toBe(true);
        expect(assessOwner(rows, { current: "我散会了" }, now).busy).toBe(false);
        expect(assessOwner(rows, {}, now + minute).busy).toBe(false);
        expect(assessOwner([user("我累积了经验"), user("朋友说：我在开车"), user("别发消息", 60),
            user("我很难过", -1), { ...user("不要打扰我"), role: "assistant" }], {}, now).reply).toBe("");
        expect(assessOwner(rows, { ownerLocal: false, voiceAt: now, current: "我很焦虑" }, now).reply).toBe("");
    });
    it("语音不产生新话题，明确好转清除旧语气，情绪分析可关闭", () => {
        const env = new EnvironmentEvents();
        env.observeVoice("sad", "我很难过", () => true, now - minute);
        const state = env.ownerState([], { settings }, now);
        expect(state).toMatchObject({ soft: true, allowImplicit: false, allowEventHint: false, blocked: false });
        expect(JSON.stringify(state)).not.toContain("难过");
        expect(env.ownerState([], { settings: { ...settings, events: false } }, now).soft).toBe(false);
        expect(env.ownerState([], { settings: { ...settings, gentle: false } }, now).soft).toBe(false);
        expect(env.ownerState([user("我好多了")], { mood: "gentle" }, now).soft).toBe(false);
        expect(env.ownerState([], {}, now).soft).toBe(false);
    });
    it("生成过程中新增语音勿扰、设备锁定、换绑和过期", () => {
        const env = new EnvironmentEvents();
        const before = env.ownerState([], {}, now);
        let valid = true;
        env.observeVoice("neutral", "请别打扰我", () => valid, now);
        const quiet = env.ownerState([], {}, now);
        expect(stillAppropriate(before, quiet, false, false)).toBe(false);
        expect(quiet.reply).toContain("简短回应");
        expect(env.ownerState([], { ownerLocal: false }, now).blocked).toBe(false);
        valid = false;
        expect(env.ownerState([], {}, now).blocked).toBe(false);
        env.observeVoice("", "我在开车", () => true, now);
        expect(env.ownerState([], {}, now + 15 * minute).blocked).toBe(false);
        env.setDevice("locked", true);
        expect(stillAppropriate(before, env.ownerState([], {}, now), true, false)).toBe(false);
    });
    it("关心调度保留偏好与待办，忙碌时不发送，恢复后允许重评", async () => {
        const dir = mkdtempSync(join(tmpdir(), "owner-state-"));
        try {
            const care = new Care(dir);
            const rows = [user("稍后问我面试结果", 90), user("我在开会", 20)];
            const decision = care.decide(rows, now);
            expect(decision.blocked).toBe(true);
            expect(care.read().reason).toContain("正在忙");
            expect(await decision.deliver(rows, () => { throw Error("不应投递"); })).toBe(false);
            const later = care.decide(rows, now + 11 * minute);
            expect(later.blocked).toBe(false);
            expect(later.prompt).toContain("面试结果");
            const profile = [{ kind: "rule", content: "我不希望你主动联系", epistemic: "fact", source: "owner", visibility: "private" }];
            expect(care.decide(rows, now + 11 * minute, profile).blocked).toBe(true);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});

it("语音转写在本轮得到回应建议，附件不能解除明确的文字边界", async () => {
    const parts = oneBotParts([{ type: "record", data: { base64: Buffer.from("RIFF1234WAVEpayload").toString("base64") } }]);
    const box = inbox(parts, () => true, { transcribe: async () => ({ text: "听我说就好" }) });
    const plan = new ReplyPlan({ inbox: box, protocol: "onebot", group: false, voice: true, quote: false });
    const state = assessOwner([], { settings, current: describeParts("我好难过", parts) });
    expect(state.soft).toBe(true);
    plan.setVoiceResponse(voiceResponse(state, settings));
    const result = JSON.parse(await plan.execute({ action: "read", inputId: box.items[0].id }));
    expect(result.replyHint).toContain("先听");
    expect(result.replyHint).not.toContain("给一个具体");
    const quiet = assessOwner([], { current: describeParts("别打扰我", parts) });
    expect(voiceResponse(quiet, settings)("现在可以继续聊了")).toContain("简短回应");
});

describe("主人偏好持续学习", () => {
    it("合并跨日证据，忽略旧消息、临时要求和助手，改口后重新累计", async () => {
        const root = mkdtempSync(join(tmpdir(), "learning-"));
        const clock = vi.spyOn(Date, "now");
        try {
            const care = new Care(root);
            care.save({ ...care.read(), suggestions: true, afterChat: true });
            const start = new Date(2026, 11, 14, 10).getTime();
            const rows: ReturnType<typeof user>[] = [];
            const review = async (text: string, offset: number, rule: string, role = "user") => {
                clock.mockReturnValue(start + offset + 1);
                rows.push({ role, content: text, timestamp: start + offset });
                await care.review(rows, async () => ({ rules: rows.map((_, index) => ({ index, rule })) }), () => false, () => true);
            };
            const pending = () => new Care(root).learned(rows, rows.map(row => row.content));
            await review("晚上我更喜欢文字消息", 0, "晚上发文字");
            await review("我晚上习惯看文字", 86400000, "晚上用文字");
            await review("我最喜欢听语音", 86400001, "晚上发语音", "assistant");
            await review("今天我想听语音", 86400002, "晚上发语音");
            expect(pending()[0].days).toBe(2);
            expect(pending()[0].evidence).toHaveLength(2);
            await review("以后晚上我更爱听语音", 86400003, "晚上发语音");
            expect(pending()[0].evidence).toHaveLength(1);
            expect(pending()[0].rule).toBe("晚上发语音");
            care.discardRule("reply-medium:evening", start);
            expect(pending()).toHaveLength(1);
            care.discardRule("reply-medium:evening", start + 86400003);
            expect(pending()).toHaveLength(0);
            await review("我喜欢你叫我秋秋", 86400004, "以后叫我秋秋");
            expect(JSON.stringify(care.read())).not.toContain("秋秋");
            expect(pending()[0].rule).toBe("以后叫我秋秋");
            await review("不要记刚刚那句", 86400005, "晚上发文字");
            expect(care.read().learning).toEqual([]);
            await review("我喜欢听语音消息", 86400006, "以后发语音");
            expect(pending()).toHaveLength(1);
            clock.mockReturnValue(start + 9 * 86400000);
            expect(pending()).toEqual([]);
            care.save({ ...care.read(), suggestions: false });
            expect(care.read().learning).toEqual([]);
        } finally {
            clock.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

it("只接受紧接已送达询问的本机会话确认，并按旧值校验保存", async () => {
    const root = mkdtempSync(join(tmpdir(), "preference-confirm-"));
    const clock = vi.spyOn(Date, "now");
    try {
        const start = new Date(2026, 11, 14, 10).getTime();
        clock.mockReturnValue(start);
        const care = new Care(root);
        care.save({ ...care.read(), afterChat: true, suggestions: true });
        const rows = [{ role: "user", content: "晚上我比较喜欢看文字", timestamp: start }];
        const review = (index: number) => care.review(rows, async () => ({
            rules: [{ index, rule: "晚上发文字" }],
        }), () => false, () => true);
        await review(0);
        clock.mockReturnValue(start + 86400000);
        rows.push({ role: "user", content: "我晚上更喜欢用文字", timestamp: Date.now() });
        await review(0);
        const allowed = rows.map(row => row.content);
        const read = () => null;
        const apply = vi.fn();
        const question = care.preferenceQuestion("session", rows[1].content, rows, allowed, read);
        expect(question).toContain("晚上我就用文字回复你");
        expect(care.preferenceTurn("session", "嗯", rows, allowed, read, apply)).toBeUndefined();
        rows.push({ role: "assistant", content: question!, timestamp: Date.now() + 1 });
        clock.mockReturnValue(Date.now() + 2);
        expect(care.preferenceTurn("other", "嗯", rows, allowed, read, apply)).toBeUndefined();
        expect(care.preferenceTurn("session", "嗯", rows, allowed, () => "晚上发语音", apply)).toContain("暂未保存");
        expect(apply).not.toHaveBeenCalled();
        const correction = care.preferenceTurn("session", "只限开会的时候", rows, allowed, read, apply);
        if (typeof correction !== "object") throw new Error("需要再次确认");
        expect(correction.question).toContain("开会时优先发文字");
        expect(care.learned(rows, allowed)).toEqual([]);
        expect(apply).not.toHaveBeenCalled();
        rows.push({ role: "assistant", content: correction.question, timestamp: Date.now() });
        expect(care.preferenceTurn("session", "嗯", rows, allowed, read, apply)).toContain("已记住");
        expect(apply).toHaveBeenCalledExactlyOnceWith("开会时发文字", null);
        expect(care.learned(rows, allowed)).toEqual([]);
        expect(care.preferenceQuestion("session", rows[1].content, rows, allowed, read)).toBeUndefined();
    } finally {
        clock.mockRestore();
        rmSync(root, { recursive: true, force: true });
    }
});

it("作息学习按日期去重，区分周末和工作日，允许清除并淘汰过期线索", () => {
    const root = mkdtempSync(join(tmpdir(), "routine-"));
    try {
        const care = new Care(root);
        const time = (day: number, minutes = 0) => new Date(2026, 11, day, 10, minutes).getTime();
        care.observeConversation("我在工作", time(14));
        expect(care.read().habits).toEqual([]);
        care.save({ ...care.read(), routines: true });
        for (const day of [14, 15, 16]) {
            care.observeConversation("我在工作", time(day));
            care.observeConversation("我在工作", time(day, 1));
        }
        expect(care.routineSettings(undefined, time(17))[0].summary).toContain("工作 3 天");
        expect(care.decide([], time(17)).blocked).toBe(true);
        expect(care.decide([], time(19)).blocked).toBe(false);
        care.sampleScene("fullscreen", time(19));
        care.sampleScene("fullscreen", time(19, 5));
        expect(care.routineSettings(undefined, time(19, 6))).toHaveLength(1);
        care.sampleScene("fullscreen", time(19, 10));
        const summary = care.routineSettings(undefined, time(19, 12));
        expect(summary[1].summary).toBe("前台全屏 1 天");
        expect(care.routineSettings(summary[0].slot, time(19, 13))).toHaveLength(1);
        expect(care.decide([], time(21)).blocked).toBe(false);
        expect(care.routineSettings(undefined, time(48))).toEqual([]);
        care.save({ ...care.read(), routines: false });
        expect(care.read().habits).toEqual([]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it("长期话题跨日形成、更新受阻状态、结束后停止跟进并支持遗忘", async () => {
    const root = mkdtempSync(join(tmpdir(), "thread-"));
    const clock = vi.spyOn(Date, "now");
    try {
        const care = new Care(root);
        const start = new Date(2026, 11, 14, 10).getTime();
        const day = 86400000;
        clock.mockReturnValue(start);
        care.save({ ...care.read(), relationships: true, afterChat: true, implicit: true });
        const rows: ReturnType<typeof user>[] = [];
        const topic = "毕业设计";
        const add = async (offset: number, content: string, stage: string, role = "user") => {
            clock.mockReturnValue(start + offset);
            rows.push({ content, role, timestamp: Date.now() });
            await care.review(rows, async input => {
                const lines = JSON.parse(input).lines;
                return { threads: [{ topic, stage, index: lines.length - 1 }] };
            }, () => false, () => true);
        };
        const judge = async () => ({ topic, index: 0, mode: "check" });
        await add(0, "我正在准备毕业设计", "started");
        await add(1000, "我的毕业设计正在推进", "progress");
        await add(2000, "我完成毕业设计了", "done", "assistant");
        clock.mockReturnValue(start + day + 3000);
        expect(await care.decide(rows).infer(judge, () => false)).toBe("");
        await add(day + 4000, "我毕业设计卡住了", "blocked");
        clock.mockReturnValue(start + 2 * day + 5000);
        expect(care.relationshipHint("最近我在忙什么")).toContain("遇到困难");
        const decision = care.decide(rows);
        expect(await decision.infer(judge, () => false)).toContain("不追问");
        await add(2 * day + 6000, "毕业设计还没完成", "done");
        expect(care.read().threads[0].stage).toBe("blocked");
        await add(2 * day + 7000, "毕业设计完成了", "progress");
        expect(care.read().threads[0].stage).toBe("done");
        expect(await decision.deliver(rows, () => true)).toBe(false);
        await add(2 * day + 8000, "别再提毕业设计", "progress");
        expect(care.read().threads).toEqual([]);
    } finally {
        clock.mockRestore();
        rmSync(root, { recursive: true, force: true });
    }
});

it("指代只更新有主人原话依据的唯一话题", async () => {
    const root = mkdtempSync(join(tmpdir(), "thread-reference-"));
    try {
        const care = new Care(root);
        care.save({ ...care.read(), relationships: true, afterChat: true });
        const now = Date.now();
        const rows = ["我最近在做毕业设计", "那个方案卡住了", "我还在准备期末考试", "它有新进展了"].map(
            (content, index) => ({ content, timestamp: now - 5000 + index, role: "user" }));
        await care.review(rows, async () => ({ threads: [
            { index: 0, topic: "毕业设计", stage: "started" },
            { index: 1, topic: "毕业设计", stage: "blocked", anchor: 0 },
            { index: 2, topic: "期末考试", stage: "started" },
            { index: 3, topic: "毕业设计", stage: "progress", anchor: 0 },
        ] }), () => false, () => true);
        const thread = care.read().threads.find(item => item.topic === "毕业设计");
        expect(thread?.stage).toBe("blocked");
        expect(thread?.history[1].anchorAt).toBe(rows[0].timestamp);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

it("跨会话核对别名的两天证据，保留主人修正，过期后清除", async () => {
    const root = mkdtempSync(join(tmpdir(), "thread-merge-"));
    const clock = vi.spyOn(Date, "now");
    try {
        const start = new Date(2026, 11, 14, 10).getTime();
        const day = 86400000;
        clock.mockReturnValue(start);
        const care = new Care(root);
        care.save({ ...care.read(), relationships: true, afterChat: true, implicit: true });
        const logs = new Map<string, ReturnType<typeof user>[]>();
        async function add(session: string, topic: string, text: string, offset: number) {
            clock.mockReturnValue(start + offset);
            const rows = [{ role: "user", content: text, timestamp: Date.now() }];
            logs.set(session, rows);
            await care.review(rows, async () => ({ threads: [{ topic, index: 0, stage: "progress" }] }),
                () => false, () => true, session);
        }
        await add("session_a", "毕业设计", "我在做毕业设计", 0);
        await add("session_b", "毕设", "我正在做毕设", day);
        const request = { topic: "毕设", at: start + day, merge: "毕业设计", mergeAt: start };
        clock.mockReturnValue(start + day + 1);
        const merged = care.editThread(request).threads[0];
        expect(merged.aliases).toEqual(["毕设"]);
        expect(() => care.editThread(request)).toThrow();
        clock.mockReturnValue(start + 3 * day);
        const resumed = new Care(root);
        expect(resumed.relationshipHint("上次聊到哪了")).toContain("毕业设计");
        const judge = async () => ({ topic: "毕业设计", index: 0, mode: "support" });
        const infer = () => resumed.decide([]).infer(judge, () => false, async id => logs.get(id) || []);
        expect(await infer()).toContain("毕业设计");
        logs.delete("session_a");
        expect(await infer()).toBe("");
        resumed.editThread({ topic: merged.topic, at: merged.at, stage: "done" });
        await add("session_c", "毕设", "我的毕设之前很难", 4 * day);
        expect(care.read().threads[0].stage).toBe("done");
        await add("session_d", "毕设", "我说错了，毕设还没完成", 5 * day);
        expect(care.read().threads[0].stage).toBe("progress");
        expect(care.relationshipHint("毕设怎么样")).toContain("毕业设计");
        clock.mockReturnValue(start + 20 * day);
        expect(care.relationshipHint("毕设怎么样")).toContain("仅作历史");
        clock.mockReturnValue(start + 66 * day);
        expect(care.read().threads).toEqual([]);
    } finally {
        clock.mockRestore();
        rmSync(root, { recursive: true, force: true });
    }
});
