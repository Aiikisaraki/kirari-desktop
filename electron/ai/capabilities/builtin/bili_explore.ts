// 内置能力：bili_explore（桌宠端侧）—— 与 kirari-core 同名能力语义对等。
// 两端在网络能力上对等：桌宠端一样能逛B站、互动、管开关、查闲时活动；
// 核心版只是少了桌宠外壳。共享同一扩展包（com.akisaki.bili.explore）。
import { defineCapability, type Capability } from "kirari-agent";
import { getService } from "../../../extensions/host";
import * as db from "../../db/storage";
import { remember } from "../../services/memory";
import * as presenceSchedule from "../../presence/presenceSchedule";
import { readSeenBvids, readRecentlySharedTitles } from "../../biliDigest";

const SERVICE_ID = "bili.explore";
const KEY = "bili_interaction";
const DEFAULTS = { enabled: false, autoBrowse: false, comment: false, dynamic: false, dm: false, like: false, coin: false, favorite: false };
const CHANNELS: Record<string, string> = { enabled: '总开关', autoBrowse: '自主闲逛', comment: '评论', dynamic: '动态', dm: '私信', like: '点赞', coin: '投币', favorite: '收藏' };

type Settings = typeof DEFAULTS;
function readSettings(): Settings {
  try {
    const row = db.getDb().prepare('SELECT value FROM settings_kv WHERE key = ?').get(KEY) as { value?: string } | undefined;
    if (!row?.value) return { ...DEFAULTS };
    const v = JSON.parse(row.value);
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) out[k] = !!v[k];
    return out;
  } catch { return { ...DEFAULTS }; }
}
function writeSettings(next: Settings): Settings {
  const v: any = {}; for (const k of Object.keys(DEFAULTS)) v[k] = !!(next as any)[k];
  db.getDb().prepare('INSERT INTO settings_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(v));
  return v as Settings;
}
function fullMeta(v: any) {
  const bvid = String(v?.bvid || '');
  return { bvid, url: bvid ? 'https://www.bilibili.com/video/' + bvid : '', title: String(v?.title || ''), category: String(v?.category || v?.tname || '') };
}
// 活动状态键（与核心端共库同键）
const ACT_KEY = (uid: number | string) => 'current_activity:' + uid;
function activityStart(name: string, uid: any) {
  try { db.getDb().prepare('INSERT INTO settings_kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(ACT_KEY(uid), JSON.stringify({ name, startedAt: Date.now() })); } catch {}
}
function activityClear(uid: any) { try { db.getDb().prepare('DELETE FROM settings_kv WHERE key=?').run(ACT_KEY(uid)); } catch {} }
function activityGet(uid: any): any {
  try { const row = db.getDb().prepare('SELECT value FROM settings_kv WHERE key=?').get(ACT_KEY(uid)) as {value?:string}|undefined; return row?.value ? JSON.parse(row.value) : null; } catch { return null; }
}

/** 分享时最多带几条标题（多了就不是「想跟你说说」，是念清单）。 */
const SHARE_TITLES_MAX = 3;

/**
 * 这次 discover 是不是「她自己去的」（而不是主人当面叫她去的）。
 *
 * ── 为什么不用 fromSchedule ────────────────────────────────────────
 * 那个标记两端都**没有任何调用方**会置 true（核心版只在 capability 里读它，
 * 写它的 biolock 走的是 svc.discover 直连）。拿它当判据等于挂了一条永不到达的线。
 *
 * 桌宠端的「她自己去的」只有一种可观测形态：**不是主人当面的那个会话**。
 * 定期任务 / 子任务跑 discover 时 sessionId 是 workspace:<owner>:<task> 或 sub::<uid>::<task>；
 * 主人当面说「去B站看看」时是聊天会话（纯 UUID 或 bot-*）。
 * 这与 presenceHooks.isOwnerLocalSession、workspaceTask.parseSessionId 用的是同一套形状判据。
 */
export function isAutonomousBrowse(ctx: any): boolean {
  const sid = String(ctx?.sessionId || "");
  if (!sid) return true;
  return sid.startsWith("workspace:") || sid.startsWith("sub::");
}

/**
 * 看完 B站之后：她可能想跟你说说。
 *
 * ── 为什么在这里（2026-11-25，与核心版 biliBiolock.js 同一改法）─────
 * 原来 discover 完就结束了：见闻写进记忆，但**没有任何渠道让她开口**。
 * 用户要的是「她主动联系我」—— 光有记忆不算联系。
 *
 * 素材用**真的读到的标题**，不是「我刷了B站」这种空话；
 * 闸门与账本全部交给 presence 的关系时机通道（proactiveWithTiming）——
 *   · 同一条 runner（发桌面气泡、支持 SKIP、带人设）；
 *   · 同一份日账本与安静时段/专注模式闸门（不会因为她刷了B站就多刷一次屏）。
 *
 * ⚠️ 只给**自主**浏览用，见 isAutonomousBrowse。主人当面叫她「去B站看看」时，
 *    她这一轮本来就要回话，再补一条就成了自己跟自己抢话。
 *
 * @param titles 已经过安全过滤的标题
 * @param uid 归属
 * @param now 注入时刻（测试用）
 */
export async function shareAfterBrowse(
  titles: string[],
  uid: number | string,
  now: number = Date.now(),
): Promise<{ fired: boolean; reason: string }> {
  const picked = (Array.isArray(titles) ? titles : [])
    .filter((t) => !!t && String(t).trim())
    .slice(0, SHARE_TITLES_MAX);
  if (!picked.length) return { fired: false, reason: "no titles" };
  // ── 防重复：告诉她最近已经说过哪些（2026-11-30 报障）──────────────
  //   「为什么总是在重复和我分享过的东西，就有一种记忆没打通的感觉」
  //   discover 不传 seenBvids → 每次挑的还是同一批（上面已修）；
  //   这里补另一半：提示词里完全没有「你最近说过什么」，她不知道自己在重复。
  //   不硬拦 —— 让她知情，她会自己换话题或干脆不说。
  let recentlyShared: string[] = [];
  try {
    recentlyShared = readRecentlySharedTitles({ days: 2, limit: 5 });
  } catch { /* 读不到不影响分享 */ }
  const prompt = [
    '【刚看完B站，可能想跟他说说】',
    '你刚从B站回来，看到这些：' + picked.join('、') + '。',
    '· 想跟他讲哪条就讲哪条，讲你看到的、你怎么想的。',
    '· **不想说就跳过**（不想说是正常选项）。别只是汇报「我刷了B站」——那是流水账。',
    '· 最多两三句，一行一个念头。',
    '· 他可能不回，别追。',
    '· 别说这是「系统让我发的」，也别说「刚才刷到了」这种旁白腔 —— 就像你平时跟他聊天的样子。',
  ];
  if (recentlyShared.length) {
    prompt.push('· ⚠️ 这些你最近**已经跟他说过**了：' + recentlyShared.map((t) => '《' + t + '》').join('、') + '。');
    prompt.push('  **不要重复讲同一件事** —— 换个角度可以，但别像没说过一样重来一遍。');
    prompt.push('  如果这次看到的都是旧话题、没什么新东西可说，**就跳过不说**，这比重复强。');
  }
  const finalPrompt = prompt.join('\n');
  return presenceSchedule.proactiveWithTiming(Number(uid) || 1, now, {
    prompt: finalPrompt,
    timing: 'after_browse',
    chance: 0.5,
  });
}

const capability: Capability = defineCapability({
  id: 'bili_explore', name: 'bili_explore', kind: 'tool', scope: 'builtin',
  description:
    '让她自己去 B 站逛逛（只读）+ 管理互动开关，与核心版能力对等。' +
    '只读：popular/search/discover（自主发现，优先用她登录号的推荐流）/opus/liveInfo/liveList/musicSearch/subtitles/comments/扫码登录。' +
    '互动：like/coin/favorite/comment（视频）与 opusLike/opusCoin/opusFavorite（专栏），需开关+登录。' +
    'B站是公开环境，公开输出只谈当前话题、只表达态度，不引用记忆、不透露看过什么；主人私聊可看BV号/链接/标题。' +
    'settings 查六开关（默认全关）；setInteraction 改开关必须二次确认（先不带confirm问，用户说「确认」再带confirm=true）。' +
    '刷B站是低优先级闲时活动，可被打断；问「你在干嘛」能如实回答；activity 可查/停。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['popular','search','explore','discover','settings','setInteraction','activity','subtitles','comments','opus','liveInfo','liveList','musicSearch','loginStatus','qrGenerate','qrPoll','logout','like','coin','favorite','comment','opusLike','opusCoin','opusFavorite','reviewList','reviewDecide'], description: '动作。' },
      keyword: { type: 'string' }, count: { type: 'number' }, takeaway: { type: 'string' },
      bvid: { type: 'string' }, opusId: { type: 'string' }, roomId: { type: 'number' }, text: { type: 'string' },
      reviewId: { type: 'string' }, approve: { type: 'boolean' },
      channel: { type: 'string', enum: Object.keys(CHANNELS) }, enabled: { type: 'boolean' }, confirm: { type: 'boolean' }, stop: { type: 'boolean' },
    },
    required: ['action'],
  },
  tags: ['builtin', 'bili'], timeoutMs: 30000,
});

async function dispatch(args: any, ctx: any): Promise<any> {
  const a = args || {}; const action = String(a.action || '');
  const bs = readSettings();
  // 总闸：B站功能关掉后，除查看/修改开关外一律拒绝
  if (!bs.enabled && !['settings', 'setInteraction'].includes(action)) {
    return { ok: false, disabled: true, error: 'B站功能总开关已关闭。要让我去B站，先说「开启B站」（需确认）。' };
  }
  const uid = ctx?.uid ?? 1;
  const svc: any = getService(SERVICE_ID, ctx?.conversationContext);
  if (!svc) return { ok: false, error: 'B站扩展包未安装或未加载（两端共用）' };

  if (action === 'popular') return { ok: true, audience: 'owner', videos: ((await svc.popular({ count: Number(a.count) || 5 })) || []).map(fullMeta) };
  if (action === 'search') return { ok: true, audience: 'owner', videos: ((await svc.search({ keyword: String(a.keyword || ''), page: 1 })) || []).map(fullMeta) };
  if (action === 'musicSearch') return { ok: true, audience: 'owner', videos: ((await svc.musicSearch({ keyword: String(a.keyword || ''), page: 1 })) || []).map(fullMeta) };
  if (action === 'opus') return { ok: true, article: await svc.opus(String(a.opusId || '')) };
  if (action === 'liveInfo') return { ok: true, info: await svc.liveInfo({ roomId: Number(a.roomId) || 0 }) };
  if (action === 'liveList') return { ok: true, list: await svc.liveList({ count: Number(a.count) || 10 }) };
  if (action === 'subtitles') return { ok: true, list: await svc.subtitles({ bvid: String(a.bvid || '') }) };
  if (action === 'comments') return { ok: true, list: await svc.comments({ bvid: String(a.bvid || ''), count: 20 }) };
  if (action === 'loginStatus') return { ok: true, ...(await svc.loginStatus()) };
  if (action === 'qrGenerate') return { ok: true, ...(await svc.qrGenerate()) };
  if (action === 'qrPoll') return { ok: true, ...(await svc.qrPoll()) };
  if (action === 'logout') return { ok: true, ...(await svc.logout()) };

  if (action === 'settings') return { ok: true, ...readSettings() };
  if (action === 'setInteraction') {
    const ch = String(a.channel || '');
    if (!CHANNELS[ch]) return { ok: false, error: '未知开关: ' + ch };
    if (a.confirm !== true) return { ok: false, needConfirm: true, message: '确定' + (a.enabled ? '开启' : '关闭') + 'B站' + CHANNELS[ch] + '？请回复「确认」生效。' };
    const next = { ...readSettings(), [ch]: !!a.enabled }; writeSettings(next);
    return { ok: true, settings: next, message: 'B站' + CHANNELS[ch] + '已' + (a.enabled ? '开启' : '关闭') + '，设置界面已同步' };
  }
  if (action === 'activity') {
    if (a.stop === true) { activityClear(uid); return { ok: true, activity: null }; }
    return { ok: true, activity: activityGet(uid) };
  }

  if (action === 'reviewList') return { ok: true, pending: await svc.listPending() };
  if (action === 'reviewDecide') return { ok: true, ...(await svc.decide({ id: String(a.reviewId||a.id||''), approve: !!a.approve })) };

  const writeMap: Record<string,string> = { like:'like', coin:'coin', favorite:'favorite', comment:'comment', opusLike:'like', opusCoin:'coin', opusFavorite:'favorite' };
  if (writeMap[action]) {
    if (!readSettings()[writeMap[action] as keyof Settings]) return { ok: false, error: 'B站' + CHANNELS[writeMap[action]] + '未开启，请在设置或命令里开启（需确认）' };
    if (action === 'comment') { const rel = await svc.isRelevantComment({ comment: String(a.text||''), topic: '' }); if (!rel.relevant) return { ok:false, error:'评论须围绕当前话题、禁引流私信' }; }
    if (action.startsWith('opus')) return { ok: true, ...(await svc[action]({ opusId: String(a.opusId||'') })) };
    return { ok: true, ...(await svc[action]({ bvid: String(a.bvid||''), text: String(a.text||''), num: Number(a.num)||1 })) };
  }

  if (action === 'discover' || action === 'explore') {
    if (a.fromSchedule === true && !bs.autoBrowse) return { ok: false, disabled: true, error: '自主闲逛已关闭（autoBrowse=false）' };
    activityStart('刷B站', uid);
    try {
      let knownPersons: string[] = [];
      try { const rows = await db.listPeople(); knownPersons = (rows||[]).filter((p:any)=>p&&['owner','family','friend'].includes(p.role)).flatMap((p:any)=>[p.displayName,p.alias,p.personKey].filter(Boolean).map(String)).filter((x:string)=>x.length>=2); } catch {}
      const result: any = action === 'discover'
        ? await svc.discover({            // 自动带上「她最近看过的」：不传的话每次挑出来的都是同一批热门，            // 用户看到的就是「天天说所罗门群岛」（2026-11-30 报障）。            // 工具显式给了 seenBvids 就以它为准，否则从记忆库反查。            seenBvids: (a.seenBvids && a.seenBvids.length) ? a.seenBvids : readSeenBvids({ days: 7 }),            count: Number(a.count) || 3,            knownPersons,        })
        : await svc.explore({ keyword: String(a.keyword||''), takeaway: String(a.takeaway||''), knownPersons });
      const written: any[] = [];
      for (const ob of (result.observations || [])) {
        // ⚠️ 第三个参数 publicContent=true：这段文本来自**公开作品**（标题/简介），
        // 不是私聊里提到的熟人。默认模式的激进正则会把「长达数小时！」「@某某 的合作」
        // 这类正常标题判死 —— 见闻全被拦掉，她就永远「什么都不记得」。
        const check = await svc.isSafeBiliMemory({ text: ob.text || '', knownPersons, publicContent: true });
        if (!check.safe) continue;
        // 标记与格式必须和核心版逐字一致，否则 biliDigest 解析不出来：
        //   · 用「她自己的经历」而非「只谈自己的感受」——后者是旧口径；
        //   · 正文带 BV 号，主人问「哪个视频」时她得能报得出来；
        //   · importance 4：见闻是她自己的经历，比普通事件更该被想起来。
        const mark = action === 'explore'
          ? '[B站探索·关键词「' + String(a.keyword || '') + '」] '
          : '[B站见闻·她自己的经历] ';
        const content = mark + ob.text + (ob.bvid ? '（' + ob.bvid + '）' : '');
        const r = await remember({ content, scope: 'self', source: 'observed', kind: 'event', visibility: 'private', importance: 4 }, ctx);
        if (r?.ok) written.push({ id: r.id, text: ob.text, bvid: ob.bvid });
      }      // ── 看完之后：她可能想跟你说说 ────────────────────────────────
      // 只给自主浏览（见 isAutonomousBrowse）。主人当面叫她去时她本来就要回话，别再抢一句。
      if (action === 'discover' && isAutonomousBrowse(ctx)) {
        try {
          const titles = ((result.observations || []) as any[])
            .map((ob) => (ob && ob.title ? '《' + String(ob.title) + '》' : ''))
            .filter(Boolean);
          const res = await shareAfterBrowse(titles, uid);
          if (res.fired) console.log('[bili] 她把看到的分享出来了');
          else console.log('[bili] 这次没主动说：' + res.reason);
        } catch (e) {
          // 分享是锦上添花，绝不能让它把「逛B站」本身弄失败
          console.warn('[bili] 浏览后的主动分享失败（已忽略）:', e instanceof Error ? e.message : e);
        }
      }
      return { ok: true, audience: 'owner', personalized: result.personalized, videos: (result.videos||[]).map((v:any)=>({...fullMeta(v), score: v.score})), written };
    } finally { activityClear(uid); }
  }

  return { ok: false, error: '未知 action: ' + action };
}

export { capability, dispatch };
