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
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();

    // ── 给每条标注「是哪天的」（2026-12-02 用户报障，与核心版同一修复）────
    //
    // 用户问「今天没有刷视频嘛」，她答「刷了，但今天能读出来的还是空的」。
    // 不是没注入：块头写「你最近在B站看过什么」，6 条里前 3 条今天、后 3 条昨天，
    // 混在一起没有日期。她说「最近」都对，被问「今天」就无从判断 ——
    // 于是自己编了「读出来是空的」这种机制解释。**她不是不记得，是没被告知哪条是哪天。**
    const dayKey = (ms: number) => {
        const d = new Date(ms);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    };
    const todayKey = dayKey(nowMs);
    const yesterdayKey = dayKey(nowMs - 24 * 3600 * 1000);
    // at 是库里 UTC 字符串（YYYY-MM-DD HH:MM:SS），先转本地日期再比。
    const labelFor = (at?: string) => {
        if (!at) return '';
        const ms = Date.parse(String(at).replace(' ', 'T') + 'Z');
        if (!Number.isFinite(ms)) return '';
        const k = dayKey(ms);
        if (k === todayKey) return '今天';
        if (k === yesterdayKey) return '昨天';
        return k.slice(5).replace('-', '月') + '日';
    };
    const hasToday = notes.some((n) => labelFor(n.at) === '今天');
    const lines = [
        '',
        '',
        '【你' + (hasToday ? '今天和最近' : '最近') + '在B站看过什么 · 你自己的经历】',
    ];
    for (const n of notes) {
        const lb = labelFor(n.at);
        let line = '· ' + (lb ? '[' + lb + '] ' : '') + '《' + n.title + '》';
        if (n.category) line += '（' + n.category + '）';
        if (n.owner) line += ' — ' + n.owner;
        if (n.bvid) line += ' ' + n.bvid;
        lines.push(line);
        if (n.desc && n.desc !== '-' && n.desc.length >= 4) lines.push('  ' + n.desc);
    }
    lines.push(
        '这些是你自己刷到的，不是别人告诉你的。' +
            '**被问「今天刷了什么」时，就照标着「今天」的那几条答**；' +
            '标着「昨天」或更早的，是以前看的，别当成今天的说。' +
            '记得标题就报标题，记得内容就讲内容。' +
            '**细节真想不起来就说想不起来，不要编**：说「具体讲啥我记不清了」比编一个假的强。' +
            '**不要编造「读不出来/素材是空的」这类机制解释** —— 上面列的就是你看到的全部，有就说有，没有就说没有。',
    );
    return lines.join('\n');
}

/**
 * 取出「她最近看过的一批 BV 号」，让 discover 跳过重复内容。
 *
 * ── 为什么需要它（2026-11-30 用户报障，与核心版同一处修复）──────────
 *   「为什么总是在重复和我分享过的东西，就有一种记忆没打通的感觉」
 *
 * 扩展的 discover 支持 seenBvids 过滤，但调用方从来不传 ——
 * 每次把同一批热门重新排一遍，挑出来的自然是同样那几条。
 * 这不是「模型忘了自己说过」，是**她根本没有「看过什么」这个态**。
 */
export function readSeenBvids(opts: { now?: number; days?: number } = {}): string[] {
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const days = Math.max(1, Number(opts.days) || 7);
    const since = toDbTime(now - days * 24 * 3600 * 1000);
    let rows: Array<{ content: string }> = [];
    try {
        const d = db.getDb();
        rows = d
            .prepare(
                'SELECT content FROM memories WHERE deleted = 0 AND content LIKE ? AND created_at >= ?' + ' ORDER BY id DESC LIMIT 200',
            )
            .all(MARK + '%', since) as Array<{ content: string }>;
    } catch (e) {
        console.warn('[biliDigest] 读已看过列表失败（已忽略）:', (e as Error)?.message || e);
        return [];
    }
    const out = new Set<string>();
    for (const row of rows) {
        const m = String(row.content || '').match(/BV[0-9A-Za-z]{10}/);
        if (m) out.add(m[0]);
    }
    return [...out];
}

/**
 * 取「最近已经跟主人说过的 B 站内容标题」，用于防重复分享。
 *
 * 她的记忆里有「看过什么」，却没有「跟他说过什么」这条线 ——
 * 所以就算换成新视频，她也可能把旧话题再讲一遍。
 * 这里从聊天记录反查她引用过的《标题》，拼进提示让她自己避开。
 */
export function readRecentlySharedTitles(opts: { now?: number; days?: number; limit?: number } = {}): string[] {
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    const days = Math.max(1, Number(opts.days) || 2);
    const limit = Math.max(1, Math.min(20, Number(opts.limit) || 6));
    const since = toDbTime(now - days * 24 * 3600 * 1000);
    let rows: Array<{ content: string }> = [];
    try {
        const d = db.getDb();
        rows = d
            .prepare(
                "SELECT content FROM messages WHERE role = 'assistant' AND timestamp >= ? ORDER BY id DESC LIMIT 80",
            )
            .all(since) as Array<{ content: string }>;
    } catch (e) {
        console.warn('[biliDigest] 读最近分享失败（已忽略）:', (e as Error)?.message || e);
        return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const s = String(row.content || '');
        const re = /《([^》]{2,60})》/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(s)) !== null) {
            const t = m[1].trim();
            if (t && !seen.has(t)) { seen.add(t); out.push(t); }
            if (out.length >= limit) return out;
        }
    }
    return out;
}