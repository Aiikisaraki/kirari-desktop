// electron/ai/biliDigest.spec.ts
// B 站见闻摘要：解析 + 时间窗 + 注入块（与核心版 smoke-bili-digest 等价）。
//
// 用户报障：「我今天问她看过什么，她依旧记不得东西，不知道视频名和视频内容」。
// 这条链上有三处断裂，这里钉的是后两处：
//   ② 见闻正文必须带标题/简介/作者，而不是「刷到点东西」这种空壳
//   ③ 摘要必须能**不靠关键词**注入：问「你今天看过什么」时词面完全不重合，
//      靠 buildMemoryBlock 永远命不中，所以必须有一条独立的时间线注入路径。
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-digest-spec-"));

import * as storage from "./db/storage";
import { parseNote, toDbTime, readRecentNotes, buildDigestBlock, readSeenBvids, readRecentlySharedTitles } from "./biliDigest";

beforeAll(() => {
    storage.initDatabase(path.join(tmpDir, "pet_sessions.db"));
});

afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("解析见闻正文", () => {
    it("新格式：取标题/分区/作者/BV", () => {
        const p = parseNote('[B站见闻·她自己的经历] 刷到《影视杂谈：聊聊老番》（影视） 简介里说：聊聊那些年 作者是某某（BV1xx411c7mD）');
        expect(p?.title).toBe("影视杂谈：聊聊老番");
        expect(p?.category).toBe("影视");
        expect(p?.owner).toBe("某某");
        expect(p?.bvid).toBe("BV1xx411c7mD");
    });

    it("探索格式也能解析", () => {
        const p = parseNote('[B站探索·关键词「科技」] 刷到《Anthropic破发》（科技）（BV1k9yzzyEmQ）');
        expect(p?.title).toBe("Anthropic破发");
        expect(p?.category).toBe("科技");
    });

    it("旧格式「刷到一个讲X的内容」也读出标题（历史数据）", () => {
        const p = parseNote('[B站见闻·只谈自己的感受] 刷到一个讲从新手到科研大神只要这套【AI+医疗】教程就够!的内容。');
        expect(p?.title).toContain("AI+医疗");
        expect(p?.legacy).toBe(true);
    });

    it("旧格式标题自带书名号时不截断", () => {
        const p = parseNote('[B站见闻·只谈自己的感受] 刷到一个讲《明日方舟：终末地》干员叙事 [小刻：很新的旅程]的内容。');
        expect(p?.title).toContain("干员叙事");
    });

    it("乱七八糟的正文返回 null", () => {
        expect(parseNote("今天天气不错")).toBeNull();
    });
});

describe("时间窗（库里 CURRENT_TIMESTAMP 是 UTC）", () => {
    it("toDbTime 输出 UTC 字符串", () => {
        expect(toDbTime(Date.UTC(2026, 10, 25, 14, 0, 0))).toBe("2026-11-25 14:00:00");
    });
});

describe("端到端：写库 → 摘要捞得出", () => {
    it("当天见闻能被 buildDigestBlock 注入，且不依赖关键词", () => {
        const db = storage.getDb();
        const now = Date.now();
        const nowUtc = new Date(now).toISOString().slice(0, 19).replace("T", " ");
        const insert = (content: string) => {
            db.prepare(
                "INSERT INTO memories (subject, kind, content, visibility, source, importance, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
            ).run("self::1", "event", content, "private", "observed", 4, nowUtc, nowUtc);
        };
        insert('[B站见闻·她自己的经历] 刷到《影视杂谈：聊聊老番》（影视） 简介里说：聊聊那些年的番剧（BV1xx411c7mD）');
        insert('[B站见闻·她自己的经历] 刷到《手把手教你成为顶尖打手》（搞笑） 作者是南南南意（BV1EqZqYxEhk）');

        const notes = readRecentNotes({ now, days: 1 });
        expect(notes.length).toBe(2);

        const block = buildDigestBlock({ now, days: 1 });
        expect(block).toContain("影视杂谈：聊聊老番");
        expect(block).toContain("手把手教你成为顶尖打手");
        expect(block).toContain("B站看过什么");
        expect(block).toContain("不要编");
        expect(block).toContain("不是别人告诉你的");

        // 原 bug 的触发条件：问句与记忆正文零重合，靠关键词永远命不中
        const queryTokens = ["今天", "看过", "什么"];
        const hitByKeyword = notes.some((n) =>
            queryTokens.some((t) => (n.title + n.desc).includes(t)),
        );
        expect(hitByKeyword).toBe(false);
        // 但摘要不依赖关键词，仍能注入
        expect(block).toContain("影视杂谈");
    });

    it("十天前的见闻不算「今天」", () => {
        const old = readRecentNotes({ now: Date.now() + 10 * 24 * 3600 * 1000, days: 1 });
        expect(old.length).toBe(0);
    });

    it("窗口内没有记录时返回空串（不塞空标题）", () => {
        expect(buildDigestBlock({ now: Date.now() + 365 * 24 * 3600 * 1000, days: 1 })).toBe("");
    });
});describe("去重：她不该反复分享同一批视频（2026-11-30 报障）", () => {    it("readSeenBvids 从记忆里反查看过的 BV", () => {        const db = storage.getDb();        const now = Date.now();        const nowUtc = new Date(now).toISOString().slice(0, 19).replace("T", " ");        const insert = (c: string) =>            db.prepare(                "INSERT INTO memories (subject, kind, content, visibility, source, importance, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",            ).run("self::1", "event", c, "private", "observed", 4, nowUtc, nowUtc);        insert("[B站见闻·她自己的经历] 刷到《测试A》（科技）（BV1aaa111bbb）");        insert("[B站见闻·她自己的经历] 刷到《测试B》（搞笑）（BV1ccc333ddd）");        const seen = readSeenBvids({ now, days: 7 });        expect(seen.length).toBeGreaterThanOrEqual(2);        expect(seen).toContain("BV1aaa111bbb");        expect(seen).toContain("BV1ccc333ddd");        // Set 语义：不应有重复        expect(new Set(seen).size).toBe(seen.length);    });    it("readRecentlySharedTitles 只取她自己说过的话里的标题", () => {        const db = storage.getDb();        const insertMsg = (role: string, c: string) =>            db.prepare("INSERT INTO messages (session_id, role, content) VALUES (?,?,?)").run("dedup-s1", role, c);        insertMsg("assistant", "那个《重复测试标题》我也看了");        insertMsg("user", "《用户说的不该被算进去》");        const shared = readRecentlySharedTitles({ days: 2, limit: 10 });        expect(shared).toContain("重复测试标题");        expect(shared).not.toContain("用户说的不该被算进去");    });    it("discover 调用必须自动带 seenBvids（静态检查）", () => {        const src = fs.readFileSync(            path.resolve(__dirname, "capabilities/builtin/bili_explore.ts"),            "utf8",        );        expect(src).toContain("readSeenBvids({ days: 7 })");        expect(src).toContain("readRecentlySharedTitles");        expect(src).toContain("已经跟他说过");    });});
describe("日期标注：能回答「今天刷了什么」（2026-12-02 报障）", () => {
    it("今天/昨天分别标注", () => {
        const db = storage.getDb();
        const now = new Date('2026-12-02T12:00:00+08:00').getTime();
        const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
        const ins = (title: string, ms: number) =>
            db.prepare(
                "INSERT INTO memories (subject,kind,content,visibility,source,importance,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
            ).run('self::1','event','[B站见闻·她自己的经历] 刷到《'+title+'》（测试）', 'private','observed',4, utc(ms), utc(ms));
        ins('日期测试甲', now - 2 * 3600 * 1000);
        ins('日期测试乙', now - 30 * 3600 * 1000);

        const block = buildDigestBlock({ now, days: 3, limit: 10 });
        expect(block).toContain('[今天] 《日期测试甲》');
        expect(block).toContain('[昨天] 《日期测试乙》');
        expect(block).toContain('就照标着「今天」的那几条答');
        expect(block).toContain('不要编造');
    });
});