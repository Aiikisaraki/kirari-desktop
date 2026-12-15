// electron/extensions/voiceStream.ts
//
// 宿主侧流式 TTS 消费助手：把模型流式产出的文本片段按顺序送入 speech.tts.streamChunk，
// 每凑齐一句就回调一块音频；出错/超时/超长一律降级为停止后续合成，不把异常抛回对话链路。
import { getTtsService, type AudioFormat, type TtsService, type TtsStreamChunk } from "./contracts/tts";

export interface VoiceStreamOptions {
    voiceId?: string;
    format?: AudioFormat;
    speed?: number;
    /** 单次 service 调用超时（毫秒） */
    timeoutMs?: number;
    /** 累计音频时长上限（毫秒），超过后停止后续合成 */
    maxDurationMs?: number;
    onChunk: (chunk: TtsStreamChunk) => void | Promise<void>;
}

export class VoiceTextStream {
    private readonly service: TtsService;
    private readonly opts: VoiceStreamOptions;
    private streamId = "";
    private queue: Promise<void> = Promise.resolve();
    private chunks: TtsStreamChunk[] = [];
    private durationMs = 0;
    private closed = false;
    private failed = false;
    private opened = false;

    constructor(service: TtsService, opts: VoiceStreamOptions) {
        this.service = service;
        this.opts = opts;
    }

    get available(): boolean {
        return typeof this.service.streamChunk === "function";
    }

    private async call(req: Parameters<NonNullable<TtsService["streamChunk"]>>[0]) {
        const method = this.service.streamChunk;
        if (!method) throw new Error("streamChunk unavailable");
        const timeoutMs = this.opts.timeoutMs ?? 8000;
        let timer: NodeJS.Timeout | undefined;
        try {
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("语音流式合成超时")), timeoutMs);
                timer.unref?.();
            });
            return await Promise.race([method(req), timeout]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /** 送入一段模型文本（非阻塞排队）；final=true 时收尾并 flush 剩余文本。 */
    push(text: string, final = false): Promise<void> {
        if (this.failed || !this.available) return Promise.resolve();
        const piece = String(text || "");
        if (!piece && !final) return this.queue;
        this.queue = this.queue.then(async () => {
            if (this.failed) return;
            if (this.opts.maxDurationMs !== undefined && this.durationMs >= this.opts.maxDurationMs) {
                this.closed = true;
                await this.cancel();
                return;
            }
            try {
                const req = {
                    ...(this.streamId ? { streamId: this.streamId } : {}),
                    ...(piece ? { text: piece } : {}),
                    ...(final ? { final: true } : {}),
                    ...(this.opts.voiceId ? { voiceId: this.opts.voiceId } : {}),
                    ...(this.opts.format ? { format: this.opts.format } : {}),
                    ...(this.opts.speed !== undefined ? { speed: this.opts.speed } : {}),
                };
                const result = await this.call(req);
                if (!result || typeof result.streamId !== "string") throw new Error("语音流式合成返回无效");
                this.streamId = result.streamId;
                this.opened = true;
                for (const chunk of Array.isArray(result.chunks) ? result.chunks : []) {
                    if (!chunk || !chunk.dataUrl) continue;
                    this.chunks.push(chunk);
                    this.durationMs += Number(chunk.durationMs) || 0;
                    if (this.opts.maxDurationMs !== undefined && this.durationMs > this.opts.maxDurationMs) {
                        this.closed = true;
                        await this.cancel();
                        return;
                    }
                    await this.opts.onChunk(chunk);
                }
                if (final || result.complete) this.closed = true;
            } catch (err) {
                this.failed = true;
                this.closed = true;
                console.warn("[voice] 流式语音合成失败，已停止后续合成：", err instanceof Error ? err.message : err);
                await this.cancel();
            }
        });
        return this.queue;
    }

    /** 收尾：flush 缓冲文本并结束该流。 */
    end(): Promise<void> {
        return this.push("", true);
    }

    async cancel(): Promise<void> {
        if (!this.opened && !this.streamId) return;
        const id = this.streamId;
        this.streamId = "";
        this.opened = false;
        try {
            if (this.service.cancelStream && id) await this.service.cancelStream(id);
        } catch { /* 取消失败只影响资源回收 */ }
    }

    get result(): { chunks: TtsStreamChunk[]; durationMs: number; failed: boolean; closed: boolean } {
        return { chunks: this.chunks, durationMs: this.durationMs, failed: this.failed, closed: this.closed };
    }
}

/** 取当前 speech.tts 服务创建流式合成器；未安装或插件不支持流式时返回 null。 */
export function createVoiceStream(opts: VoiceStreamOptions, service: TtsService | null = getTtsService()): VoiceTextStream | null {
    if (!service || typeof service.streamChunk !== "function") return null;
    return new VoiceTextStream(service, opts);
}
