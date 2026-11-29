// @vitest-environment node
// 思考模式「真开关」的接线回归：不只测纯函数（thinking.spec.ts），
// 还要钉住 conversationService 真的把 thinking 参数和放大后的 max_tokens 发给模型。
//
// 为什么必须有一条接线测试（2026-11-26 用户报障）：
//   旧实现只往 system prompt 里加一句「先在心里列思路」，**请求参数一个都没变** ——
//   开关是假的。纯函数测得再全，只要调用点没接上，用户体验仍然一点不变。
//
// 这里覆盖三件事：
//   1. 主调用带 thinking:{type:"disabled"|"enabled"}，auto 不带；
//   2. max_tokens 用 tokensForMode 托底（配置 1500 → off 2500 / auto 6000 / on 10000）；
//   3. 返回后「正文为空但思考很长」「finish=length」会显式 warn，不再静默走模板话。
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configDir = vi.hoisted(() => {
    const fsx = require("node:fs");
    const osx = require("node:os");
    const pax = require("node:path");
    return fsx.mkdtempSync(pax.join(osx.tmpdir(), "kirari-thinking-reply-"));
});
vi.mock("electron", () => ({ app: { getPath: () => configDir } }));

vi.mock("../reply/parser", () => ({
    parseModelReply: (s: string) => ({ speech: s, emotion: null, images: [] }),
    isValidImageUrl: () => true,
}));
vi.mock("../reply/promptBuilder", () => ({
    buildBasePrompt: () => "BASE",
    buildSystemPrompts: () => ({ normal: "SYS", withTools: "SYS", polish: "POLISH", locationSet: "LOC" }),
    getRequestTimeout: () => 60000,
    locationSetMessage: () => "OK",
    buildLocationSetRaw: () => "RAW",
    LOCATION_ASK_MESSAGE: "在哪",
    stripNonConversational: (x: unknown[]) => x,
}));
vi.mock("../reply/intent", () => ({
    preflightTools: async () => ({ injected: [], needLocation: false, direct: null, setLocation: null }),
    buildTools: () => [],
    detectCorrectionIntent: () => false,
}));
vi.mock("./dailyBriefingService", () => ({ ensureDailyBrief: async () => null, todayStr: () => "2026-11-30" }));
vi.mock("../knowledge/retrievalService", () => ({ retrieveForPrompt: async () => "" }));
vi.mock("../tools", () => ({ runTool: async () => "OK", getFrontendToolNames: () => new Set<string>() }));
vi.mock("../db/storage", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../db/storage")>();
    return { ...actual, getRecentMessages: async () => [] };
});
vi.mock("../capabilities/registry", () => ({
    scopeKey: (ns: string, id: string) => `${ns}::${id}`,
    // 空工具集：让模型直接收尾，请求里不带 tools，断言更干净。
    listTools: () => [],
    has: () => false,
    resolve: () => undefined,
    dispatch: async () => ({ content: "", isError: false, capability: null }),
}));

import { DEFAULT_AGENT_PROFILE } from "kirari-agent";
import { setThinking } from "../../model-config";
import { getReply } from "./conversationService";
import type { AiContext } from "../aiContext";

// 每次流式调用的实参快照（含降级重试那一次）。
const sent: Record<string, unknown>[] = [];
// 想让某个用例返回什么就改它。
let nextCompletion: {
    content: string;
    finish: string;
    reasoning: string;
} = { content: "回复", finish: "stop", reasoning: "" };

vi.mock("../reply/streaming", () => ({
    streamChatCompletion: async (_client: unknown, params: Record<string, unknown>) => {
        sent.push(params);
        return {
            choices: [
                {
                    message: { role: "assistant", content: nextCompletion.content },
                    finish_reason: nextCompletion.finish,
                },
            ],
            model: "mock-model",
            usage: null,
            _reasoningContent: nextCompletion.reasoning,
            _chunkCount: 1,
        };
    },
    polishToolResult: async () => ({ speech: "润色" }),
}));

function aiContext(): AiContext {
    return {
        openai: {},
        model: "mock-model",
        userid: 1,
        activeRequests: new Set<AbortController>(),
        closed: false,
    } as unknown as AiContext;
}

beforeEach(() => {
    sent.length = 0;
    nextCompletion = { content: "回复", finish: "stop", reasoning: "" };
    // agentProfile 首次读取会补写默认值（maxTokens=1500）落盘。
    const cfgFile = path.join(configDir, "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ model: "mock-model", key: "k", endpoint: "https://a/v1" }), "utf8");
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("conversationService 真的把思考模式发给了模型", () => {
    it("off：带 thinking.type=disabled，预算托底到 2500", async () => {
        setThinking("off");
        await getReply({ aiContext: aiContext(), content: "你好", sessionId: "s-off" });
        expect(sent.length).toBe(1);
        expect(sent[0].thinking).toEqual({ type: "disabled" });
        expect(sent[0].max_tokens).toBe(2500);
        expect(sent[0].reasoning_effort).toBeUndefined();
    });

    it("auto：不带 thinking 字段（用供应商默认），预算托底到 6000", async () => {
        setThinking("auto");
        await getReply({ aiContext: aiContext(), content: "你好", sessionId: "s-auto" });
        expect(sent.length).toBe(1);
        expect(sent[0].thinking).toBeUndefined();
        expect(sent[0].max_tokens).toBe(6000);
        expect(sent[0].reasoning_effort).toBeUndefined();
    });

    it("on：带 thinking.type=enabled，预算托底到 10000", async () => {
        setThinking("on");
        await getReply({ aiContext: aiContext(), content: "你好", sessionId: "s-on" });
        expect(sent.length).toBe(1);
        expect(sent[0].thinking).toEqual({ type: "enabled" });
        expect(sent[0].max_tokens).toBe(10000);
    });

    it("用户把 maxTokens 配得更大时尊重配置（不永远压到保底）", async () => {
        const cfgFile = path.join(configDir, "config.json");
        const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
        // 用共享包的默认值做底再改一个字段：少写一个必填字段会被严格校验挡下。
        cfg.agentProfile = { ...DEFAULT_AGENT_PROFILE, maxTokens: 20000 };
        fs.writeFileSync(cfgFile, JSON.stringify(cfg), "utf8");
        setThinking("off");
        await getReply({ aiContext: aiContext(), content: "你好", sessionId: "s-big" });
        expect(sent[0].max_tokens).toBe(20000);
    });

    it("正文为空但思考很长 → 显式 warn「预算被思考吃光了」（不再静默走模板话）", async () => {
        setThinking("on");
        nextCompletion = { content: "", finish: "length", reasoning: "想".repeat(300) };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        // 空正文会让服务走「纯文本收尾」再救一次，救不回来就抛 —— 这里只关心告警。
        await getReply({ aiContext: aiContext(), content: "复杂问题", sessionId: "s-starved" }).catch(() => {});
        const msgs = warn.mock.calls.map((c) => c.join(" "));
        expect(msgs.some((m) => m.startsWith("[aiReply]") && m.includes("预算被思考吃光了"))).toBe(true);
        expect(msgs.some((m) => m.includes("max_tokens=10000"))).toBe(true);
    });

    it("finish=length 但有正文 → warn 输出被截断（带真实预算）", async () => {
        setThinking("auto");
        nextCompletion = { content: "半句话", finish: "length", reasoning: "" };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const res = await getReply({ aiContext: aiContext(), content: "复杂问题", sessionId: "s-trunc" });
        expect(res.speech).toBe("半句话");
        const msgs = warn.mock.calls.map((c) => c.join(" "));
        expect(msgs.some((m) => m.startsWith("[aiReply]") && m.includes("输出被预算截断"))).toBe(true);
        expect(msgs.some((m) => m.includes("max_tokens=6000"))).toBe(true);
    });
});
