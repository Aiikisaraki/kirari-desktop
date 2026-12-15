// @vitest-environment node
// 流式 TTS 宿主消费助手：按顺序送入文本片段、每句回调音频块、失败/超时/超长降级。
import { describe, it, expect, vi } from "vitest";
import { VoiceTextStream, createVoiceStream } from "./voiceStream";
import type { TtsService, TtsStreamChunk, TtsStreamRequest, TtsStreamResult } from "./contracts/tts";

const chunk = (seq: number, text: string): TtsStreamChunk => ({
    seq, text, dataUrl: "data:audio/wav;base64,UklGRg==", format: "wav", durationMs: 10, sampleRate: 22050,
});

function fakeService(impl?: (req: TtsStreamRequest) => Promise<TtsStreamResult>) {
    const calls: TtsStreamRequest[] = [];
    const service: TtsService = {
        listVoices: async () => [],
        synthesize: async () => ({ dataUrl: "data:", format: "wav", durationMs: 1 }),
        streamChunk: vi.fn(async (req: TtsStreamRequest) => {
            calls.push(req);
            if (impl) return await impl(req);
            return {
                streamId: req.streamId || "s1",
                chunks: req.text ? [chunk(calls.length, req.text)] : [],
                complete: req.final === true,
                durationMs: 10,
            };
        }),
        cancelStream: vi.fn(async () => true),
    };
    return { service, calls };
}

describe("流式 TTS 助手", () => {
    it("按顺序送入片段、保持 streamId、final 收尾并回调音频块", async () => {
        const { service, calls } = fakeService();
        const heard: string[] = [];
        const stream = createVoiceStream({ voiceId: "v1", speed: 1.1, onChunk: (c) => { heard.push(c.text); } }, service)!;
        expect(stream).toBeTruthy();
        await stream.push("你好。今天");
        await stream.push("天气");
        await stream.end();
        expect(calls.map((c) => c.text || "")).toEqual(["你好。今天", "天气", ""]);
        expect(calls[0].streamId).toBeUndefined();
        expect(calls[1].streamId).toBe("s1");
        expect(calls[2]).toMatchObject({ streamId: "s1", final: true, voiceId: "v1", speed: 1.1 });
        expect(heard).toEqual(["你好。今天", "天气"]);
        expect(stream.result).toMatchObject({ durationMs: 20, failed: false, closed: true });
    });

    it("并发 push 会被串行化，不会乱序或丢片段", async () => {
        const { service, calls } = fakeService(async (req) => {
            await new Promise((resolve) => setTimeout(resolve, req.text === "一" ? 20 : 1));
            return { streamId: req.streamId || "s2", chunks: req.text ? [chunk(1, req.text)] : [], complete: req.final === true, durationMs: 5 };
        });
        const heard: string[] = [];
        const stream = new VoiceTextStream(service, { onChunk: (c) => { heard.push(c.text); } });
        await Promise.all([stream.push("一"), stream.push("二"), stream.push("三"), stream.end()]);
        expect(calls.map((c) => c.text || "")).toEqual(["一", "二", "三", ""]);
        expect(calls.slice(1).every((c) => c.streamId === "s2")).toBe(true);
        expect(heard).toEqual(["一", "二", "三"]);
    });

    it("合成失败/超时降级为停止，不向调用方抛异常", async () => {
        const { service, calls } = fakeService(async (req) => {
            if (!req.streamId) return { streamId: "s3", chunks: [chunk(1, "一")], complete: false, durationMs: 10 };
            throw new Error("合成失败");
        });
        const heard: string[] = [];
        const stream = new VoiceTextStream(service, { onChunk: (c) => { heard.push(c.text); } });
        await stream.push("一。");
        await stream.push("二。");
        await stream.push("三。");
        expect(heard).toEqual(["一"]);
        expect(stream.result.failed).toBe(true);
        expect(calls.at(-1)?.text).toBe("二。");
    });

    it("超过最大音频时长后取消后续合成", async () => {
        const { service } = fakeService(async (req) => ({
            streamId: req.streamId || "s4", chunks: req.text ? [{ ...chunk(1, req.text), durationMs: 100 }] : [],
            complete: req.final === true, durationMs: 100,
        }));
        const heard: string[] = [];
        const stream = new VoiceTextStream(service, { maxDurationMs: 50, onChunk: (c) => { heard.push(c.text); } });
        await stream.push("一");
        await stream.push("二");
        expect(heard).toEqual([]);
        expect(service.cancelStream).toHaveBeenCalledWith("s4");
        expect(stream.result.closed).toBe(true);
    });

    it("插件不支持流式时返回 null", () => {
        const service: TtsService = {
            listVoices: async () => [],
            synthesize: async () => ({ dataUrl: "data:", format: "wav", durationMs: 1 }),
        };
        expect(createVoiceStream({ onChunk: () => {} }, service)).toBeNull();
    });
});
