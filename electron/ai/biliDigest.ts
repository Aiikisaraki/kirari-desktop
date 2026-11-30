// electron/ai/biliDigest.ts
// B 站「最近看过什么」：把当天她真正看过的内容整理成一块可直接注入 system 的东西。
//
// 与核心版 src/services/biliDigest.js 逐字对齐（改一端必须同步另一端）。
//
// ── 为什么需要它 ──────────────────────────────────────────────────
//   「我今天问她看过什么，她依旧记不得东西，不知道视频名和视频内容，
//     啥都不记得，我感觉没什么有用价值啊」
//
// 这条链上其实有三处断裂，这里补的是第三处：
//   ① 扩展 0.3.0 重构时丢了 discover / explore（已在 kirari-ext-bili 补回）
//   ② 隐私正则把公开标题里的正常成分误杀（已拆出 publicContent 模式）
//   ③ ★ 就算写进了 memories 表，也从来没被主动注入过：
//      buildMemoryBlock 是按「当前这句问话」做相关度打分的，
//      用户问「你今天看过什么」，句子里的词跟记忆正文一个都不重合，
//      于是那段记忆根本不进上下文——她当然答不上来。
//
// ③ 是最隐蔽的一处：数据在库里，注入路径却只认「关键词命中」。
// 这件事没法靠调权重解决，只能给「她自己的经历」单开一条时间线注入。
//
// 纪律：
//   · 只读库，不写库；失败返回空串，绝不阻塞对话；
//   · 只给主人本人的私聊注入（见闻是她和主人之间的经历，群里不该被搬出来）；
//   · 块要短：只放「最近看过的 N 条 + 标题 + 一句内容」，不放大段正文。

import * as db from "./db/storage";

/** 见闻记忆的标记前缀（写入端在 capabilities/builtin/bili_explore.ts） */
export const MARK = '[B站';
/** 默认最多列几条 */
export const MAX_ITEMS = 6;
/** 标题最长字符数 */
const MAX_TITLE_CHARS = 60;

/** 一条可展示的见闻 */
export interface BiliNote {
    bvid: string;
    title: string;
    category: string;
    desc: string;
    owner: string;
    legacy?: boolean;
    at?: string;
}

/**
 * 从一条记忆正文里抠出标题、分区、简介、作者与 BV。
 *
 * 写入格式（见 bili_explore.ts）：
 *   [B站见闻·她自己的经历] 刷到《标题》（分区） 简介里说：… 作者是…（BV1xxx）
 */
export function parseNote(content: string): BiliNote | null {
    const s = String(content || '');
    const bvid = (s.match(/BV[0-9A-Za-z]{10}/) || [''])[0];

    // ── 先判旧格式（0.3.0 及更早）：`刷到一个讲XXX的内容` ──────────────
    //
    // 顺序很重要：旧格式的标题本身可能带《》（如「讲《明日方舟》干员叙事…的内容」），
    // 若先按新格式抓《》，会抓到标题内部那对书名号、把后半截丢掉。
    // 旧格式的「讲…的内容」是明确边界，先用它切才准确。
    const legacy = s.match(/刷到一个讲(.{2,100}?)的内容/);
    if (legacy) {
        const t = String(legacy[1] || '').trim();
        if (t) {
            return { bvid, title: t.slice(0, MAX_TITLE_CHARS), category: '', desc: '', owner: '', legacy: true };
        }
    }

    // ── 新格式（0.4.0 起）：带《标题》、分区、作者、BV ──────────────────
    const titleMatch = s.match(/《(.{1,120})》/);
    if (titleMatch) {
        const title = titleMatch[1] || '';
        // 分区：只从标题结束之后找第一个短括号，避免把标题里的括号当分区
        const afterTitle = s.slice(s.indexOf(title + '》') + title.length + 1);
        const category = (afterTitle.match(/（([^）]{1,20})）/) || [])[1] || '';
        const desc = (s.match(/简介里说：([^；。（]{1,80})/) || [])[1] || '';
        const owner = (s.match(/作者是([^；。（]{1,30})/) || [])[1] || '';
        return { bvid, title: title.slice(0, MAX_TITLE_CHARS), category, desc, owner };
    }
    // 兜底：只有 BV 也算一条（至少能说出「哪个视频」）
    if (bvid) return { bvid, title: '', category: '', desc: '', owner: '', legacy: true };
    return null;
}

/**
 * 把毫秒时间戳转成库里的 UTC 字符串（YYYY-MM-DD HH:MM:SS）。
 * created_at 用的是 SQLite 的 CURRENT_TIMESTAMP，那是 UTC，
 * 所以这里必须 toISOString 而不是本地时间，否则时区偏 8 小时、筛不到当天。
 */
export function toDbTime(ms: number): string {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** 读最近 N 天的见闻条目，按时间倒序。 */
export function readRecentNotes(opts: {
    now?: number;
    days?: number;
    limit?: number;
} = {}): BiliNote[] {
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const days = Math.max(1, Number(opts.days) || 1);
    const limit = Math.max(1, Math.min(20, Number(opts.limit) || MAX_ITEMS));
    const since = toDbTime(now - days * 24 * 3600 * 1000);
    let rows: Array<{ content: string; created_at: string }> = [];
    try {
        const d = db.getDb();
        rows = d
            .prepare(
                'SELECT content, created_at FROM memories WHERE deleted = 0 AND content LIKE ? AND created_at >= ?' +
                    ' ORDER BY created_at DESC, id DESC LIMIT ?',
            )
            .all(MARK + '%', since, limit) as Array<{ content: string; created_at: string }>;
    } catch (e) {
        console.warn('[biliDigest] 读见闻失败（已忽略）:', (e as Error)?.message || e);
        return [];
    }
    const out: BiliNote[] = [];
    for (const row of rows) {
        const n = parseNote(row.content);
        if (n) {
            n.at = String(row.created_at || '');
            out.push(n);
        }
    }
    return out;
}

/**
 * 告诉她「最近看过什么」。返回可直接拼进 system 的段落；没内容返回空串。
 *
 * 措辞要点：
 *   · 只陈事实，不要求她一定要说；
 *   · 明确「想不起细节就说想不起」，别让她编（编了比忘更糟）；
 *   · 明确这是她自己的经历，不是别人告诉她的。
 */
export function buildDigestBlock(opts: { now?: number; days?: number; limit?: number } = {}): string {
    const notes = readRecentNotes(opts);
    if (!notes.length) return '';
    const days = Math.max(1, Number(opts.days) || 1);
    const when = days > 1 ? '最近' : '今天';
    const lines = ['', '', '【你' + when + '在B站看过什么 · 你自己的经历】'];
    for (const n of notes) {
        let line = '· 《' + n.title + '》';
        if (n.category) line += '（' + n.category + '）';
        if (n.owner) line += ' — ' + n.owner;
        if (n.bvid) line += ' ' + n.bvid;
        lines.push(line);
        if (n.desc && n.desc !== '-' && n.desc.length >= 4) lines.push('  ' + n.desc);
    }
    lines.push(
        '这些是你自己刷到的，不是别人告诉你的。被问起时按上面说——' +
            '记得标题就报标题，记得内容就讲内容。' +
            '**细节真想不起来就说想不起来，不要编**：说「具体讲啥我记不清了」比编一个假的强。',
    );
    return lines.join('\n');
}