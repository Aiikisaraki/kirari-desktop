import type { QQHistory } from "./lifecycle";
import { protocolCapabilities, socialSummary } from "./protocols";
export const deliveryCapabilities = protocolCapabilities;

export type Receipt = { protocol: "onebot" | "qqofficial"; messageId: string; acceptedAt: number; referenceId?: string; messageIds?: string[] };

export function receipt(protocol: Receipt["protocol"], id: unknown): Receipt {
    if (!((typeof id === "string" && id.trim()) || Number.isSafeInteger(id))) {
        throw new Error("协议未返回消息 ID，发送结果未知");
    }
    return { protocol, messageId: String(id).trim(), acceptedAt: Date.now() };
}

export class SendTracker {
    private sequence = 0;
    private pending = new Map<string, (frame: any, error?: Error) => void>();

    send(params: object, write: (line: string) => void, timeout = 10000): Promise<Receipt> {
        const echo = "kirari-send-" + ++this.sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => finish(null, new Error("OneBot 回执超时，发送结果未知")), timeout);
            const finish = (frame: any, error?: Error) => {
                if (!this.pending.delete(echo)) return;
                clearTimeout(timer);
                if (error) return reject(error);
                if (frame.retcode !== 0 || frame.status !== "ok") {
                    const code = Number.isInteger(frame.retcode) ? frame.retcode : "unknown";
                    return reject(new Error("OneBot 未确认发送，retcode=" + code));
                }
                try { resolve(receipt("onebot", frame.data?.message_id)); } catch (e) { reject(e); }
            };
            this.pending.set(echo, finish);
            try { write(JSON.stringify({ action: "send_msg", params, echo })); }
            catch { finish(null, new Error("OneBot 写入失败")); }
        });
    }

    accept(frame: any) {
        const finish = this.pending.get(frame?.echo);
        if (!finish || frame.post_type) return false;
        finish(frame);
        return true;
    }

    close() {
        for (const finish of this.pending.values()) finish(null, new Error("OneBot 连接已断开，发送结果未知"));
    }
}

export function qqReference(data: any): string | undefined {
    const ext = data?.message_scene?.ext ?? data?.scene?.ext;
    if (!Array.isArray(ext)) return;
    return ext.find(item => typeof item?.msg_idx === "string" && item.msg_idx.trim())?.msg_idx;
}

type QQOutgoing = {
    text?: string; images?: string[]; audio?: { dataUrl: string };
    proactive?: boolean;
    files?: { name: string; source: string; kind: "video" | "file" }[];
};

function uploadBody(scene: string, source: string, type: number, name?: string) {
    const base = { file_type: type, srv_send_msg: false };
    if (name && /[\\/\x00-\x1f]/.test(name)) throw new Error("文件名非法");
    if (/^https?:\/\//i.test(source)) return { ...base, url: source, file_name: name };
    const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source);
    if (!match) throw new Error("媒体需要 HTTP URL 或 Base64 数据");
    const [, mime, data] = match;
    const formats: Record<number, string[]> = {
        1: ["image/png", "image/jpeg", "image/jpg"], 2: ["video/mp4"],
        3: scene === "group" ? ["audio/silk", "audio/mpeg", "audio/mp3", "audio/wav"] : ["audio/silk"],
    };
    if (type !== 4 && !formats[type]?.includes(mime)) throw new Error("该场景不支持此媒体格式");
    if (Buffer.byteLength(data, "base64") > 5 * 1024 * 1024) throw new Error("直接上传超过 5 MB");
    const ext = mime === "audio/mpeg" ? "mp3" : mime.split("/")[1];
    return { ...base, file_data: data, file_name: name || "kirari." + ext };
}

export function qqEventTime(value: unknown) {
    const now = Date.now();
    const timestamp = typeof value === "string" ? Date.parse(value) :
        typeof value === "number" ? value * (value < 1e12 ? 1000 : 1) : NaN;
    return Number.isFinite(timestamp) ? Math.min(timestamp, now) : now;
}

type QQPolicy = { participant?: string; history?: QQHistory; appId?: string; verified?: boolean; receivedAt?: number; claimWakeup?: () => boolean };
const hour = 3600000;
const day = 24 * hour;

// Check the whole batch before upload, then charge each attempt immediately before POST.
// A timeout cannot establish whether the platform accepted the message.
export class QQBudget {
    private replies = new Map<string, { expires: number; count: number }>();
    private pushes = new Map<string, number[]>();
    private sweepAt = 0;

    check(scene: string, target: string, msgId: string | undefined, policy: QQPolicy,
        count: number, charge = false, now = Date.now()) {
        if (now >= this.sweepAt) {
            for (const [key, row] of this.replies) if (row.expires <= now) this.replies.delete(key);
            for (const [key, times] of this.pushes) if (times[times.length - 1] <= now - day) this.pushes.delete(key);
            this.sweepAt = now + 60000;
        }
        const app = String(policy.appId || "").trim();
        const key = JSON.stringify([app, scene, target, msgId]);
        if (msgId) {
            const row = this.replies.get(key) ?? { expires: (policy.receivedAt ?? now) + hour, count: 0 };
            if (now >= row.expires || now >= (policy.receivedAt ?? now) + hour)
                throw new Error("QQ 被动回复已超过 60 分钟");
            if (row.count + count > (scene === "group" ? 5 : 4))
                throw new Error("QQ 回复超过普通场景次数上限");
            if (charge) {
                row.count++;
                this.replies.set(key, row);
            }
            return row.count;
        }
        const sender = JSON.stringify([app, scene]);
        const bot = (this.pushes.get(sender) || []).filter(t => t > now - 60000);
        const peer = (this.pushes.get(key) || []).filter(t => t > now - day);
        const verified = policy.verified === true;
        const minute = verified ? (scene === "group" ? 60 : Infinity) : 30;
        if (bot.length + count > minute ||
            (scene === "c2c" && bot.filter(t => t > now - 1000).length + count > (verified ? 10 : 5)))
            throw new Error("QQ 主动发送触发机器人频控");
        if (peer.length + count > 1000 || peer.filter(t => t > now - 60000).length + count > 20)
            throw new Error("QQ 主动发送触发接收方频控");
        if (charge) {
            bot.push(now);
            peer.push(now);
            this.pushes.set(sender, bot);
            this.pushes.set(key, peer);
        }
        return undefined;
    }
}
const qqBudget = new QQBudget();

export async function sendQQ(scene: string, target: string, msgId: string | undefined, outgoing: QQOutgoing,
    token: string, expired: () => void, reference?: string, policy: QQPolicy = {}): Promise<Receipt> {
    const v2 = scene === "group" || scene === "c2c";
    const prefix = scene === "group" ? "/v2/groups" : scene === "c2c" ? "/v2/users" :
        scene === "channel" ? "/channels" : scene === "dm" ? "/dms" : "";
    if (!prefix || !target?.trim()) throw new Error("QQ 缺少目标");
    if (outgoing.proactive) {
        if (!v2 || msgId || !/^[a-zA-Z0-9_-]{1,128}$/.test(target)) throw new Error("QQ 主动消息上下文无效");
    } else if (!msgId?.trim()) throw new Error("QQ 官方机器人缺少被动回复上下文");
    if (policy.claimWakeup && (scene !== "c2c" || !outgoing.proactive || msgId || !outgoing.text?.trim() ||
        outgoing.images?.length || outgoing.files?.length || outgoing.audio)) throw new Error("召回只允许单聊主动文本");
    const url = "https://api.bot.qq.com" + prefix + "/" + encodeURIComponent(target);
    const images = outgoing.images || [];
    const parts: object[] = [];
    const text = outgoing.text?.trim() || "";
    if (!v2) {
        if (outgoing.audio || outgoing.files?.length || images.some(img => !/^https?:\/\//i.test(img)))
            throw new Error("频道只支持文本和图片链接");
        const content = [text, ...images].filter(Boolean).join("\n");
        if (content) parts.push({ content });
    } else {
        if (text) parts.push({ content: text, msg_type: 0 });
        const media = images.map(img => uploadBody(scene, img, 1));
        if (outgoing.audio) media.push(uploadBody(scene, outgoing.audio.dataUrl, 3));
        for (const file of outgoing.files || []) media.push(uploadBody(scene, file.source, file.kind === "video" ? 2 : 4, file.name));
        qqBudget.check(scene, target, msgId, policy, parts.length + media.length);
        for (const body of media) {
            const uploaded = await postQQ(url + "/files", body, token, expired);
            if (typeof uploaded?.file_info !== "string" || !uploaded.file_info.trim()) throw new Error("QQ 上传未返回 file_info");
            parts.push({ msg_type: 7, media: { file_info: uploaded.file_info } });
        }
    }
    if (!parts.length) throw new Error("QQ 消息为空");
    const accepted: Receipt[] = [];
    for (const part of parts) {
        try {
            if (policy.claimWakeup && !policy.claimWakeup()) throw new Error("召回窗口已失效或已使用");
            const seq = v2 ? qqBudget.check(scene, target, msgId, policy, 1, true) : undefined;
            const body = { ...part, ...(policy.claimWakeup ? { is_wakeup: true } : {}), ...(msgId ? { msg_id: msgId } : {}),
                ...(seq ? { msg_seq: seq } : {}),
                ...(seq && reference && !accepted.length ? { message_reference: { message_id: reference } } : {}) };
            const submitted = Date.now();
            const result = await postQQ(url + "/messages", body, token, expired);
            const ack = { ...receipt("qqofficial", result?.id ?? result?.msg_id), referenceId: result?.ext_info?.ref_idx };
            accepted.push(ack);
            const index = accepted.length - 1 - (text ? 1 : 0);
            const type = index < 0 ? "文本" : index < images.length ? "图片" :
                outgoing.audio && index === images.length ? "语音" :
                outgoing.files?.[index - images.length - Number(!!outgoing.audio)]?.kind === "video" ? "视频" : "文件";
            policy.history?.record({ app: String(policy.appId || ""), scene, target,
                messageId: ack.messageId, at: submitted, reference: ack.referenceId, replyTo: msgId, kind: type }, type === "文本" ? text : "（" + type + "，未缓存内容）", policy.participant);
        } catch (error) {
            if (!accepted.length) throw error;
            throw new Error("QQ 已受理 " + accepted.length + " 条，后续发送未确认，请勿整批重试", { cause: error });
        }
    }
    return { ...accepted[0], messageIds: accepted.map(r => r.messageId) };
}

async function postQQ(url: string, body: object, token: string, expired: () => void) {
    const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "QQBot " + token },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const result: any = await response.json().catch(() => null);
    if (response.status === 401 || Number(result?.code) === 100016) {
        expired();
        throw new Error("QQ 授权已失效，正在重连");
    }
    if (!response.ok || (result?.code !== undefined && result.code !== 0 && result.code !== "0")) {
        throw new Error("QQ 拒绝发送，HTTP " + response.status + "，code=" +
            (Number.isInteger(result?.code) ? result.code : "unknown"));
    }
    return result;
}

// Only report protocol facts. Adapter configs, raw errors and account IDs are private.
export function describeProtocols(items: { type: string; enabled: boolean; connected: boolean }[] | undefined) {
    if (!items) return "本机协议管理器尚未就绪。";
    if (!items.length) return "本机未配置协议端。";
    return items.map(({ type, enabled, connected }, index) => {
        const state = !enabled ? "停用" : connected ? "在线" : "未就绪";
        const label = "协议端 " + (index + 1) + "（" + state + "）";
        if (type !== "onebot" && type !== "qqofficial") return label + "未知协议";
        return label + (type === "onebot"
            ? "OneBot，私聊和群聊，支持主动发送文本和图片。"
            : "QQ 官方 Bot，单聊和群聊支持主动发送，受权限和频控限制，频道和频道私信当前仅支持被动回复，单聊和群聊可上传图片、视频、文件及语音，主人私聊可用 /消息记录 和 /撤回 编号 管理两分钟内自己发出的消息，单聊语音限 SILK，群聊还支持 MP3 和 WAV。") + socialSummary(type);
    }).join("\n") + "\n实际发送受连接和平台权限限制，消息 ID 仅表示协议受理，无法确认已读。";
}
