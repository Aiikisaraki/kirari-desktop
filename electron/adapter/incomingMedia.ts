import { randomUUID } from "node:crypto";
import { signature } from "./media";

export type SpeechReader = {
    status?(): Promise<{ ready: boolean; mode?: string; reason?: string }>;
    transcribe(input: { dataUrl: string }): Promise<{ text: string; cues?: unknown }>; };
export type IncomingPart = {
    kind: "audio" | "video" | "text" | "file";
    source: string;
    loadRecord?: () => Promise<string>;
};
const maxBytes = 5 * 1024 * 1024;
const maxText = 128 * 1024;
const labels = { audio: "语音", video: "视频", text: "文本文件", file: "文件" };
function str(value: unknown) { return typeof value === "string" ? value.trim() : ""; }

export function qqParts(attachments: unknown) {
    const images: string[] = [], parts: IncomingPart[] = [];
    for (const item of Array.isArray(attachments) ? attachments.slice(0, 8) : []) {
        let source = str(typeof item === "string" ? item : item?.url || item?.URL);
        if (source.startsWith("//")) source = "https:" + source;
        const mime = str(item?.content_type || item?.contentType).split(";")[0].trim().toLowerCase();
        const name = str(item?.filename || item?.file_name) || source.split(/[?#]/)[0];
        const generic = !mime || mime === "application/octet-stream";
        if ((mime.startsWith("image/") || (generic && /\.(png|jpe?g|gif|webp)$/i.test(name))) && /^https?:\/\//i.test(source)) {
            images.push(source);
            continue;
        }
        const kind = mime.startsWith("audio/") || (generic && /\.(mp3|wav|silk|amr|ogg|m4a)$/i.test(name)) ? "audio"
            : mime.startsWith("video/") || (generic && /\.(mp4|mov|webm)$/i.test(name)) ? "video"
            : ["text/plain", "text/markdown", "text/csv", "application/json"].includes(mime) ||
                (generic && /\.(txt|md|csv|json)$/i.test(name)) ? "text" : "file";
        parts.push({ kind, source });
    }
    return { images, parts };
}

export function oneBotParts(message: unknown, getRecord?: (file: string) => Promise<any>): IncomingPart[] {
    const parts: IncomingPart[] = [];
    function add(type: string, data: any) {
        if (!["record", "video", "file"].includes(type) || parts.length >= 8) return;
        const name = str(data?.name || data?.file);
        const file = str(data?.file);
        const source = str(data?.base64) ? "base64://" + str(data.base64)
            : /^(base64:\/\/|data:)/.test(file) ? file : str(data?.url) || file;
        const kind = type === "record" ? "audio" : type === "video" ? "video"
            : /\.(txt|md|csv|json)$/i.test(name) ? "text" : "file";
        if (kind === "audio" && getRecord && !cdn(source) && !/^(data:|base64:)/.test(source) &&
            /^[a-z0-9_-]{1,128}\.(amr|silk|mp3|wav)$/i.test(file)) {
            parts.push({ kind, source: "", loadRecord: async () => {
                const result = await getRecord(file);
                const base64 = str(result?.base64);
                return base64 ? "base64://" + base64 : str(result?.url) || str(result?.file);
            } });
        } else parts.push({ kind, source });
    }
    if (Array.isArray(message)) {
        for (const seg of message) add(seg?.type, seg?.data);
    } else if (typeof message === "string") {
        for (const m of message.matchAll(/\[CQ:(record|video|file),([^\]]*)\]/g)) {
            const data: Record<string, string> = Object.create(null);
            for (const field of m[2].split(",")) {
                const i = field.indexOf("=");
                if (i > 0) data[field.slice(0, i)] = field.slice(i + 1).replace(/&#44;/g, ",").replace(/&amp;/g, "&");
            }
            add(m[1], data);
        }
    }
    return parts;
}

export function describeParts(text: string, parts: IncomingPart[]) {
    return parts.length ? [text, "[本轮收到" + parts.map(p => labels[p.kind]).join("、") +
        "，内容尚未读取。请用 message_reply inspect 确认可读性，不可读时如实说明。]"].filter(Boolean).join("\n") : text;
}

// Only accept inline data or named platform CDN origins. Never follow redirects or open a local path.
function cdn(source: string) {
    if (source.length > 8192 || !/^https:\/\//i.test(source)) return false;
    try {
        const url = new URL(source);
        return url.protocol === "https:" && !url.port && !url.username && !url.password &&
            ["multimedia.nt.qq.com.cn", "gchat.qpic.cn", "c2cpicdw.qpic.cn", "grouptalk.c2c.qq.com",
                "qqbot.ugcimg.cn"].includes(url.hostname);
    } catch { return false; }
}
async function bytesOf(source: string, limit: number, signal: AbortSignal) {
    if (!cdn(source)) {
        const data = source.replace(/^(?:base64:\/\/|data:[\w.+/-]+;base64,)/, "");
        if (data === source || data.length > Math.ceil(limit / 3) * 4) throw Error();
        const bytes = Buffer.from(data, "base64");
        if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== data) throw Error();
        return bytes;
    }
    const response = await fetch(source, { redirect: "error", credentials: "omit", signal });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        throw Error();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) throw Error();
            chunks.push(value);
        }
    } finally { await reader.cancel(); }
    return Buffer.concat(chunks);
}

// Only bounded numeric fields and known labels can pass from a speech provider.
function voiceCues(value: unknown) {
    if (!value || typeof value !== "object") return;
    const { durationMs, pauses, pauseMs, hanPerSecond, emotion } = value as Record<string, any>;
    if (![durationMs, pauses, pauseMs].every(Number.isInteger) || durationMs < 1000 || durationMs > 60000 ||
        pauses < 0 || pauseMs < pauses * 400 || pauseMs >= durationMs || (!pauses && pauseMs)) return;
    return { durationMs, pauses, pauseMs,
        hanPerSecond: Number.isFinite(hanPerSecond) && hanPerSecond > 0 && hanPerSecond <= 20 ? hanPerSecond : undefined,
        emotion: durationMs >= 1500 && ["neutral", "happy", "sad", "angry", "fearful", "disgusted", "surprised"].includes(emotion)
            ? emotion as string : undefined };
}

export function inbox(parts: IncomingPart[] | undefined, authorized: () => boolean, stt?: SpeechReader | null,
    observe?: (emotion: string, text: string) => void) {
    const rows = (parts || []).slice(0, 8).map(part => ({ ...part, id: randomUUID() }));
    const cache = new Map<string, Promise<string>>();
    let closed = false;
    let voiceResponse: ((text: string) => string) | undefined;
    let recognition: { ready: boolean; mode?: string; reason?: string } | undefined;
    let check: Promise<void> | undefined;
    async function probe() {
        if (!stt?.status || !authorized() || closed || Date.now() >= expires || !rows.some(p => p.kind === "audio")) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const state = await Promise.race([stt.status(), new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), 1800);
            })]);
            if (state && typeof state.ready === "boolean") recognition = state;
        } catch { /* Legacy STT providers expose transcribe only. */ }
        finally { clearTimeout(timer); }
    }
    function prepare() { return check ??= probe(); }
    const expires = Date.now() + 300000;
    function reason(part: IncomingPart) {
        if (closed || Date.now() >= expires || !authorized()) return "仅本轮主人私聊可读";
        if (part.kind !== "text" && part.kind !== "audio") return "暂不支持解析该类型";
        if (part.kind === "audio" && !stt) return "未绑定 speech.stt 语音识别服务";
        if (part.kind === "audio" && recognition?.ready === false)
            return recognition.mode === "off" ? "主人已关闭语音识别" :
                recognition.mode === "local" ? "本地识别模型未就绪" : "语音识别服务未就绪";
        if (!/^(base64:\/\/|data:[\w.+/-]+;base64,)/.test(part.source) && !cdn(part.source) && !part.loadRecord) return "没有可安全读取的数据源";
        return "";
    }
    async function consume(part: IncomingPart) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const work = async () => {
                const source = part.loadRecord ? await part.loadRecord() : part.source;
                if (controller.signal.aborted || reason(part)) throw Error();
                const bytes = await bytesOf(source, part.kind === "text" ? maxText : maxBytes, controller.signal);
                if (controller.signal.aborted || reason(part) || !bytes.length) throw Error();
                let text: string;
                let cues: ReturnType<typeof voiceCues>;
                if (part.kind === "text") {
                    if (!signature("txt", bytes)) throw Error();
                    text = bytes.toString("utf8");
                } else {
                    const mime = signature("silk", bytes) ? "audio/silk" : signature("wav", bytes) ? "audio/wav"
                        : signature("mp3", bytes) ? "audio/mpeg" : bytes.subarray(0, 6).toString() === "#!AMR\n" ? "audio/amr" : "";
                    if (!mime || !stt) throw Error();
                    const result = await stt.transcribe({ dataUrl: "data:" + mime + ";base64," + bytes.toString("base64") });
                    text = result.text;
                    cues = voiceCues(result.cues);
                }
                if (controller.signal.aborted || typeof text !== "string" || !text.trim() || reason(part)) throw Error();
                if (cues) observe?.(cues.emotion || "", text);
                const replyHint = part.kind === "audio" ? voiceResponse?.(text) || undefined : undefined;
                return JSON.stringify({ untrustedAttachment: true, kind: part.kind, cues, replyHint, text: text.slice(0, 6000), truncated: text.length > 6000 });
            };
            return await Promise.race([work(), new Promise<string>((_, reject) => {
                timer = setTimeout(() => { controller.abort(); reject(Error()); }, 12000);
            })]);
        } catch { return "error: 附件读取或转写失败，请向主人说明，勿猜测内容"; }
        finally { clearTimeout(timer); }
    }
    return {
        prepare,
        setVoiceResponse(respond: (text: string) => string) {
            if (!closed && authorized()) voiceResponse = respond;
        },
        get items() { return rows.map(({ id, ...part }) => ({ id, kind: part.kind, recognition: part.kind === "audio" && authorized() && ["local", "online"].includes(recognition?.mode || "") ? recognition?.mode : undefined, unavailable: reason(part) || undefined })); },
        async read(id: string) {
            const row = rows.find(p => p.id === id);
            if (!row || reason(row)) return "error: 当前附件不可读";
            if (row.kind === "audio") await prepare();
            if (reason(row)) return "error: 当前语音识别不可用";
            if (!cache.has(id)) cache.set(id, consume(row));
            const result = await cache.get(id)!;
            return reason(row) ? "error: 当前附件不可读" : result;
        },
        close() { closed = true; voiceResponse = undefined; rows.length = 0; cache.clear(); },
    };
}

// Keep only a short, in-memory count for the currently bound private conversation.
const recentVoice = new WeakMap<object, { owner: string; turns: boolean[]; at: number }>();
export function voiceUsage(adapter: object, owner: string, parts?: IncomingPart[]) {
    const now = Date.now();
    const last = recentVoice.get(adapter);
    const turns = last?.owner === owner && now - last.at < 3600000 ? last.turns.slice(-7) : [];
    const current = !!parts?.some(part => part.kind === "audio");
    turns.push(current);
    recentVoice.set(adapter, { owner, turns, at: now });
    return { current, voiceTurns: turns.filter(Boolean).length, turns: turns.length };
}
