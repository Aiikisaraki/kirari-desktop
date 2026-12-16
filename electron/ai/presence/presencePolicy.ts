// electron/ai/presence/presencePolicy.ts
// 环境事件与主动行为共用的“统一事件 / 隐私 / 勿扰”决策层。
//
// 与核心版 src/services/presence/presencePolicy.js 逐条对称：改一边必须同步另一边。
// 约定：
//   · 所有可能出现在主人面前的主动内容，都必须带 audience（目标会话身份）并只允许
//     已确认的主人私聊；群聊、频道、联系人、身份不明一律拒绝（fail-closed）。
//   · 勿扰因素按固定优先级短路，reason 可直接落日志/状态档，不含私人正文。
//   · 纯函数：不读文件、不碰数据库、不调模型；now / rng 由调用方注入。

export type OutreachSource = "environment" | "presence" | "followup" | "idle" | "custom";

/** 目标会话的身份边界。isGroup 必须显式给出 false 才可能放行。 */
export type Audience = {
    sessionId?: string;
    chatType?: string;
    isOwner?: boolean;
    isGroup?: boolean;
    role?: string | null;
    trustedLocal?: boolean;
};

/** 统一事件信封：环境事件与主动行为都用它描述“为什么现在想说话”。 */
export type OutreachEvent = {
    source: OutreachSource;
    kind: string;
    privacy?: "owner-private";
};

export type OutreachInput = {
    event?: OutreachEvent;
    audience?: Audience;
    enabled?: boolean;
    focus?: boolean;
    inQuietHours?: boolean;
    deviceQuiet?: boolean;
    ownerQuiet?: boolean;
    moodQuiet?: boolean;
    careBlocked?: boolean | string;
    dailyMax?: number;
    usedToday?: number;
    chance?: number;
    rng?: () => number;
};

export type OutreachVerdict = { allowed: boolean; reason: string };

/** 所有主动联系的目标契约：只发给主人私聊。 */
export const OWNER_PRIVATE: Audience = { isOwner: true, isGroup: false };

/** 会话是否是已确认的主人私聊。缺字段按不满足处理（fail-closed）。 */
export function nonPrivateScene(ctx: Pick<Audience, "isGroup" | "chatType" | "sessionId">) {
    return !!ctx.isGroup || /(^|[-:_.])(group|channel|dm):/i.test(String(ctx.sessionId || "")) ||
        ["group", "channel", "dm"].includes(String(ctx.chatType || "").trim().toLowerCase());
}

export function conflictingOwner(ctx: Audience) {
    return ctx.isOwner === false || (!!ctx.role && ctx.role !== "owner");
}

export function privateToolOwner(ctx: Audience & { origin?: string } = {}) {
    if (ctx.origin === "net-remote" || nonPrivateScene(ctx) || conflictingOwner(ctx)) return false;
    return ctx.role === "owner" || ctx.isOwner === true || ctx.trustedLocal === true;
}

export function isOwnerPrivate(audience?: Audience | null): boolean {
    if (!audience || audience.isGroup !== false || nonPrivateScene(audience) || conflictingOwner(audience)) return false;
    return audience.isOwner === true || audience.role === "owner" || audience.trustedLocal === true;
}

/**
 * 统一决策。返回 allowed=false 时 reason 说明被哪一层挡住。
 * 未传 chance 表示该事件不走随机抽样（例如环境提示）；传了 0~1 才参与掷骰。
 */
export function decideOutreach(input: OutreachInput): OutreachVerdict {
    const o = input || ({} as OutreachInput);
    if (!isOwnerPrivate(o.audience)) return { allowed: false, reason: "非主人私聊（隐私边界）" };
    if (o.enabled === false) return { allowed: false, reason: "主动联系关着" };
    if (o.careBlocked) {
        return {
            allowed: false,
            reason: typeof o.careBlocked === "string" ? o.careBlocked : "当前不宜主动联系",
        };
    }
    if (o.ownerQuiet === true) return { allowed: false, reason: "主人明确希望安静" };
    if (o.moodQuiet === true) return { allowed: false, reason: "主人情绪状态需要保持安静" };
    if (o.deviceQuiet === true) return { allowed: false, reason: "设备处于专注、锁屏或休眠状态" };
    if (o.focus === true) return { allowed: false, reason: "专注模式（不主动打扰）" };
    if (o.inQuietHours === true) return { allowed: false, reason: "安静时段" };

    const used = Number(o.usedToday) || 0;
    const dailyMax = Number(o.dailyMax);
    if (Number.isFinite(dailyMax) && dailyMax > 0 && used >= dailyMax) {
        return { allowed: false, reason: "今天已经主动说过 " + used + " 次" };
    }

    if (o.chance !== undefined) {
        const p = Number(o.chance);
        if (!Number.isFinite(p) || p <= 0) return { allowed: false, reason: "这一轮没掷中" };
        if (p < 1 && !((o.rng || Math.random)() < p)) return { allowed: false, reason: "这一轮没掷中" };
    }
    return { allowed: true, reason: "可以说" };
}
