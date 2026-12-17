// 对话间隔提示：上一段对话距今较久时，提醒模型旧话题可能已经结束。
//
// 2026-12-17 实机问题：主人引用回复一条主动消息说「但是晚上没时间啊」，
// 而会话里最近的真实对话是 9 天前聊一张地图，模型把「没时间」接到了旧话题上，
// 回出「别熬夜肝图」。时间间隔是模型判断「这件事还在进行吗」的关键依据，
// 不给它就只能靠猜。
export type GapRow = { role?: string; content?: unknown; timestamp?: number | string | null; at?: number | null };

const DAY = 24 * 60 * 60 * 1000;

function toMs(value: unknown): number {
    if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
    if (typeof value !== "string" || !value.trim()) return NaN;
    const raw = value.trim();
    // 数据库存的是不带时区的 UTC 字串（"2026-12-08 01:16:36"）
    const naive = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw);
    return Date.parse(naive ? raw.replace(" ", "T") + "Z" : raw);
}

/**
 * 根据本轮之前（不含当前这条）的最近一条带时间的消息，生成本轮的对话间隔提示。
 * 间隔不足一天或无法判断时间时返回空串。rows 按时间正序传入，取其中最晚的一条。
 */
export function describeHistoryGap(rows: readonly GapRow[], now = Date.now()): string {
    let last = NaN;
    for (const row of rows) {
        const at = toMs(row.timestamp ?? row.at);
        if (Number.isFinite(at) && at <= now) last = at;
    }
    if (!Number.isFinite(last) || now - last < DAY) return "";
    const days = Math.floor((now - last) / DAY);
    if (days < 1) return "";
    return "【对话间隔】上一段对话发生在 " + days + " 天前。里面的近况和话题很可能已经结束，" +
        "除非对方重新提起，不要接着旧话题往下说，更不要把旧话题当成对方此刻正在做的事。";
}
