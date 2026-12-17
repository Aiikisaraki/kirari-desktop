import { assessOwner, type OwnerInputs, type OwnerTurn } from "./ownerState";
// Only host-owned labels enter prompts. No device IDs, raw errors or chat text are retained.
import { decideOutreach, type Audience } from "./ai/presence/presencePolicy";

/** 环境事件注入前的身份与勿扰输入（与主动联系共用同一套策略）。 */
export type EnvironmentHintContext = {
    audience: Audience;
    enabled?: boolean;
    focus?: boolean;
    inQuietHours?: boolean;
    ownerQuiet?: boolean;
    moodQuiet?: boolean;
    careBlocked?: boolean | string;
};

const network = /组网|节点|同步|掉线|重连|主机|设备/;
const topics = new Map([
    ["social.request", { match: /申请|邀请/, down: "", up: "近期收到社交申请或邀请，未自动审批" }],
    ["social.friend", { match: /好友|联系人/, down: "", up: "近期有好友关系变化" }],
    ["social.poke", { match: /戳一戳|戳了|谁戳/, down: "", up: "近期有戳一戳事件，目标需查证" }],
    ["social.recall", { match: /撤回/, down: "", up: "近期有消息撤回，不知道撤回内容" }],
    ["social.group", { match: /群聊|群里|加群|退群|进群|群成员/, down: "", up: "近期有群动态" }],
    ["speech.stt", { match: /语音|转写|识别声音|听写|stt/i, down: "语音识别进程异常", up: "语音识别进程已就绪，模型状态仍需确认" }],
    ["speech.tts", { match: /语音|朗读|音色|合成声音|tts/i, down: "语音合成进程异常", up: "语音合成进程已就绪，实际功能尚未验证" }],
    ["bili.explore", { match: /b站|哔哩哔哩|bilibili/i, down: "B站探索进程异常", up: "B站探索进程已就绪，实际功能尚未验证" }],
    ["leaf", { match: network, down: "本机与中心连接中断", up: "本机与中心已重新连接，不代表同步已完成" }],
    ["host", { match: network, down: "部分叶子节点离线", up: "当前已登记的叶子节点均在线，不代表同步已完成" }],
]);

export class EnvironmentEvents {
    private pending = new Map<string, {
        at: number;
        failed: boolean;
        event: { source: "environment"; kind: string; privacy: "owner-private" };
    }>();
    private link = "";
    private offline?: boolean;
    private device = new Map<string, boolean>();
    private connecting = false;
    revision = 0;

    setDevice(signal: "focus" | "locked" | "suspended", value: boolean) {
        if (this.device.get(signal) === value) return;
        this.device.set(signal, value);
        this.revision++;
    }

    private foreground?: { kind: string; at: number };
    private remote = new Map<string, { kind: string; at: number }>();
    private online = new Set<string>();
    private suppressUntil = 0;
    shareScene = false;

    observeActivity(kind: string, now = Date.now()) {
        if (this.foreground?.kind !== kind) this.revision++;
        this.foreground = { kind, at: now };
    }

    observeRemote(id: string, kind: string, now = Date.now()) {
        if (!this.online.has(id)) return;
        if (this.remote.get(id)?.kind !== kind || now - (this.remote.get(id)?.at ?? 0) >= 8000) this.revision++;
        if (["meeting", "fullscreen", "focus", "away", "idle"].includes(kind)) this.remote.set(id, { kind, at: now });
        else this.remote.delete(id);
    }

    localScene(now = Date.now()) {
        if (this.device.get("locked") || this.device.get("suspended")) return "away";
        if (this.device.get("focus")) return "focus";
        const sample = this.foreground;
        if (!sample || now < sample.at || now - sample.at >= 30000 || now < this.suppressUntil) return;
        return sample.kind || undefined;
    }

    scene(now = Date.now()) {
        const local = this.localScene(now);
        if (local === "away" || local === "focus") return local;
        const remote = [...this.remote.values()].filter(item => now >= item.at && now - item.at < 8000);
        if (now >= this.suppressUntil) {
            for (const kind of ["focus", "meeting", "fullscreen"]) {
                if (local === kind || remote.some(item => item.kind === kind)) return kind;
            }
        }
        return local;
    }

    conditions(text = "", now = Date.now()) {
        if (/^(?:我)?(?:现在)?(?:没在开会|没有开会|没开会|散会了|开完会了|会议结束了|忙完了|有空了|可以继续聊了)[。！!]*$/.test(text.trim())) {
            this.suppressUntil = now + 1800000;
            this.revision++;
        }
        const scene = this.scene(now);
        if (scene === "meeting") return ["busy", "meeting"];
        if (scene === "fullscreen") return ["busy"];
        if (scene === "focus" || scene === "away") return ["quiet"];
        return [];
    }

    get quiet() {
        return !!this.scene();
    }

    observeNetwork(snap: { role?: string; leafStatus?: string; members?: readonly { online: boolean; deviceId?: string }[] }, now = Date.now()) {
        this.online.clear();
        if (snap.role === "host") {
            for (const member of snap.members || []) if (member.online && member.deviceId) this.online.add(member.deviceId);
        }
        for (const id of this.remote.keys()) if (!this.online.has(id)) {
            this.remote.delete(id);
            this.revision++;
        }
        const role = snap?.role || "off";
        this.connecting = role === "leaf" && snap.leafStatus === "connecting";
        if (this.connecting && role === this.link) return;
        if (role !== this.link) {
            this.clear(this.link);
            this.link = role;
            this.offline = undefined;
        }
        let down: boolean;
        if (role === "host" && snap.members?.length) down = snap.members.some(m => !m.online);
        else if (role === "leaf" && ["connected", "fallback"].includes(snap.leafStatus || "")) down = snap.leafStatus === "fallback";
        else {
            this.clear(role);
            this.offline = undefined;
            return;
        }
        // Initial snapshots establish a baseline, never a recovery notification.
        if (this.offline !== undefined && this.offline !== down) this.update(role, down, now);
        this.offline = down;
    }

    observeSocial(kind: string, now = Date.now()) {
        const topic = kind.startsWith("request:") ? "social.request" :
            kind.startsWith("friend_") && kind !== "friend_recall" ? "social.friend" :
            kind === "notify:poke" ? "social.poke" :
            kind.endsWith("_recall") ? "social.recall" :
            /^(group_|robot:)/.test(kind) ? "social.group" : "";
        if (!topic) return;
        this.pending.set(topic, {
            at: now, failed: false,
            event: { source: "environment", kind: topic, privacy: "owner-private" },
        });
    }

    describe() {
        const flag = (key: string) => !this.device.has(key) ? "未知" : this.device.get(key) ? "是" : "否";
        const link = this.connecting ? "正在连接中心" : this.link === "off" ? "未组网" : this.offline === undefined ? "连接状态未知" :
            this.link === "leaf" ? (this.offline ? "中心连接中断" : "已连接中心") :
            (this.offline ? "有叶子离线" : "已登记叶子均在线");
        const labels: Record<string, string> = { meeting: "可能在开会", fullscreen: "前台全屏", idle: "设备闲置", focus: "专注模式", away: "锁屏或休眠" };
        const scene = this.scene();
        return "当前场景：" + (scene ? labels[scene] : "未知") + "。组网：" + link + "。专注：" + flag("focus") + "，锁屏：" + flag("locked") +
            "，系统休眠：" + flag("suspended") + "。未知表示没有可靠信号。不能据此推断主人是否空闲或心情。";
    }

    update(service: string, failed: boolean, now = Date.now()) {
        if (!topics.has(service) || service.startsWith("social.")) return;
        const previous = this.pending.get(service);
        if (previous?.failed === failed) return;
        if (!failed && previous?.failed && now - previous.at < 60000) {
            this.pending.delete(service);
            return;
        }
        this.pending.set(service, {
            at: now, failed,
            event: { source: "environment", kind: service + (failed ? ":down" : ":up"), privacy: "owner-private" },
        });
    }

    clear(service: string) {
        this.pending.delete(service);
    }

    private voiceEvent?: { at: number; valid: () => boolean; kind: "voice.gentle"; privacy: "owner-private" };

    private voiceQuiet?: { at: number; valid: () => boolean };

    observeVoice(emotion: string, text: string, valid: () => boolean, now = Date.now()) {
        if (!valid()) return;
        this.voiceEvent = undefined;
        // A transcribed request may defer contact, never authorize it or lift text-based quiet.
        if (assessOwner([], { current: text }, now).ownerQuiet)
            this.voiceQuiet = { at: now, valid };
        // A tag alone, quoted speech or an ambiguous pause cannot initiate care.
        if (!["sad", "angry", "fearful"].includes(emotion)) return;
        if (!/^我(?:现在|今天)?(?:真的|有点|很|好|太)?(?:累|难过|疲惫|焦虑|烦躁|生气|害怕)(?:了)?[。！!…]*$/.test(text.trim())) return;
        this.voiceEvent = { at: now, valid, kind: "voice.gentle", privacy: "owner-private" };
    }

    voiceTone(now = Date.now()) {
        const event = this.voiceEvent;
        if (!event) return "";
        if (now < event.at || now - event.at >= 900000 || !event.valid()) {
            this.voiceEvent = undefined;
            return "";
        }
        return "\n措辞可以简短温和，给对方留空间。不要主动提及语气分析，不推断心情，不以此为由发消息。";
    }

    ownerState(turns: readonly OwnerTurn[], inputs: OwnerInputs = {}, now = Date.now()) {
        if (this.voiceQuiet && (now - this.voiceQuiet.at >= 900000 || !this.voiceQuiet.valid())) this.voiceQuiet = undefined;
        const state = assessOwner(turns, {
            ...inputs, deviceQuiet: !!this.scene(now) || inputs.deviceQuiet,
            voiceQuietAt: inputs.ownerLocal === false ? undefined : this.voiceQuiet?.at,
            voiceAt: inputs.ownerLocal !== false && this.voiceTone(now) ? this.voiceEvent?.at : undefined,
        }, now);
        if (this.voiceQuiet && state.resumedAt >= this.voiceQuiet.at) this.voiceQuiet = undefined;
        if (this.voiceEvent && Math.max(state.resolvedAt, state.resumedAt) >= this.voiceEvent.at) this.voiceEvent = undefined;
        return state;
    }

    ownerSignal(turns: readonly OwnerTurn[], now = Date.now()) {
        const state = this.ownerState(turns, {}, now);
        return state.ownerQuiet ? "quiet" : state.textSoft ? "gentle" : "";
    }

    hint(turns: readonly { role: string; content: unknown }[], now = Date.now(), context?: EnvironmentHintContext,
        rules?: (signal: string | undefined, now: number) => { prompt: string; consume: () => boolean } | undefined) {
        // 统一隐私/勿扰闸门：缺身份、群聊、联系人、设备静默、专注或安静时段一律不提示。
        const verdict = decideOutreach({
            event: { source: "environment", kind: "environment", privacy: "owner-private" },
            audience: context?.audience,
            enabled: context?.enabled !== false,
            focus: context?.focus === true,
            inQuietHours: context?.inQuietHours === true,
            deviceQuiet: this.quiet,
            ownerQuiet: context?.ownerQuiet === true,
            moodQuiet: context?.moodQuiet === true,
            careBlocked: context?.careBlocked,
        });
        if (!verdict.allowed) return;
        const user = turns.filter(t => t.role === "user" && typeof t.content === "string")
            .slice(-3).map(t => t.content).join(" ");
        for (const [service, event] of this.pending) {
            if (now - event.at >= 3600000) {
                this.pending.delete(service);
                continue;
            }
            if (service === "leaf" && this.connecting) continue;
            const topic = topics.get(service)!;
            if (now - event.at < 60000 || !topic.match.test(user)) continue;
            const revision = this.revision;
            const extra = rules?.(event.event.kind, now);
            return {
                prompt: "\n内部参考：" + (event.failed ? topic.down : topic.up) +
                    (service.startsWith("social.") ? "，具体情况需查询 social(events)，不可猜测当事人或自动批准" : "") +
                    "。仅在主人仍需要这项功能且告知有帮助时自然提及。若主人表达疲惫、难过或不希望被打扰，优先尊重当下意愿，不必谈设备。不要猜测情绪或泄露技术细节，可以输出 SKIP。" + (extra?.prompt ?? ""),
                consume: () => {
                    if ((service === "leaf" && this.connecting) || revision !== this.revision || this.pending.get(service) !== event || Date.now() - event.at >= 3600000) return false;
                    if (extra && !extra.consume()) return false;
                    this.pending.delete(service);
                    return true;
                },
            };
        }
        return rules?.(undefined, now);
    }
}

export const environment = new EnvironmentEvents();
