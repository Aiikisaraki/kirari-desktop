import { privateToolOwner } from "../../presence/presencePolicy";
// 插件调用入口：bili_explore（桌宠端兼容层）。
//
// B 站专属业务（动作路由、参数校验、互动开关校验、见闻清洗与记忆素材格式、
// 分享提示词）已迁移到扩展包 kirari-ext-bili。宿主只保留：
//   · 能力声明（给模型看的兼容入口）；
//   · 主人私聊/群聊权限与功能总开关（宿主配置）；
//   · 宿主内置记忆、闲时活动与主动分享通道的通用接线。
import { defineCapability, type Capability } from "kirari-agent";
import { getService, getExtensionHost } from "../../../extensions/host";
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

export function isAutonomousBrowse(ctx: any): boolean {
  const sid = String(ctx?.sessionId || "");
  if (!sid) return true;
  return sid.startsWith("workspace:") || sid.startsWith("sub::");
}

/** 看完 B站之后可能想说说：提示词由插件生成，宿主只接主动联系通道与去重素材。 */
export async function shareAfterBrowse(
  titles: string[],
  uid: number | string,
  now: number = Date.now(),
): Promise<{ fired: boolean; reason: string }> {
  const picked = (Array.isArray(titles) ? titles : [])
    .filter((t) => !!t && String(t).trim())
    .slice(0, SHARE_TITLES_MAX);
  if (!picked.length) return { fired: false, reason: "no titles" };
  const svc: any = getService(SERVICE_ID);
  if (!svc || typeof svc.buildSharePrompt !== "function") return { fired: false, reason: "no service" };
  let recentlyShared: string[] = [];
  try { recentlyShared = readRecentlySharedTitles({ days: 2, limit: 5 }); } catch { /* 读不到不影响分享 */ }
  const built = await svc.buildSharePrompt({ titles: picked, recentlyShared });
  const prompt = built && typeof built.prompt === "string" ? built.prompt : "";
  if (!prompt) return { fired: false, reason: "no prompt" };
  return presenceSchedule.proactiveWithTiming(Number(uid) || 1, now, {
    prompt,
    timing: 'after_browse',
    chance: 0.5,
  });
}

const capability: Capability = defineCapability({
  id: 'bili_explore', name: 'bili_explore', kind: 'tool', scope: 'builtin',
  description:
    'B站探索由 bili.explore 插件提供，入口已注册不代表插件已绑定。让她自己去 B 站逛逛（只读）+ 管理互动开关，与核心版能力对等。' +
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
  if (!privateToolOwner(ctx)) return { ok: false, code: "FORBIDDEN", error: "只有主人能在私聊里让我去 B 站" };
  const a = args || {}; const action = String(a.action || '');
  const bs = readSettings();
  // 总闸：B站功能关掉后，除查看/修改开关外一律拒绝
  if (!bs.enabled && !['settings', 'setInteraction'].includes(action)) {
    return { ok: false, disabled: true, error: 'B站功能总开关已关闭。要让我去B站，先说「开启B站」（需确认）。' };
  }
  const uid = ctx?.uid ?? 1;
  if (action === 'settings') return { ok: true, ...bs };
  if (action === 'setInteraction') {
    const ch = String(a.channel || '');
    if (!CHANNELS[ch]) return { ok: false, error: '未知开关: ' + ch };
    if (a.confirm !== true) return { ok: false, needConfirm: true, message: '确定' + (a.enabled ? '开启' : '关闭') + 'B站' + CHANNELS[ch] + '？请回复「确认」生效。' };
    const next = { ...bs, [ch]: !!a.enabled }; writeSettings(next);
    return { ok: true, settings: next, message: 'B站' + CHANNELS[ch] + '已' + (a.enabled ? '开启' : '关闭') + '，设置界面已同步' };
  }
  if (action === 'activity') {
    if (a.stop === true) { activityClear(uid); return { ok: true, activity: null }; }
    return { ok: true, activity: activityGet(uid) };
  }

  const svc: any = getService(SERVICE_ID, ctx?.conversationContext);
  if (!svc) return { ok: false, error: 'B站扩展包未安装或未加载（两端共用）' };
  if (typeof svc.execute !== 'function') return { ok: false, error: 'B站扩展包版本过旧，请更新扩展' };

  // 宿主只提取通用材料（联系人名单与已看过的记录），B站业务全部由插件处理。
  let knownPersons: string[] = [];
  try {
    const rows = await db.listPeople();
    knownPersons = (rows || []).filter((p: any) => p && ['owner', 'family', 'friend'].includes(p.role))
      .flatMap((p: any) => [p.displayName, p.alias, p.personKey].filter(Boolean).map(String))
      .filter((x: string) => x.length >= 2);
  } catch { /* 兜底靠插件正则 */ }
  const input = { ...a };
  if (action === 'discover') {
    input.seenBvids = (a.seenBvids && a.seenBvids.length) ? a.seenBvids : readSeenBvids({ days: 7 });
  }
  const browsing = action === 'discover' || action === 'round';
  if (browsing) activityStart('刷B站', uid);
  try {
    const result: any = await svc.execute({ action, input, settings: bs, knownPersons, uid });
    if (!result || typeof result !== 'object') return { ok: false, error: 'B站扩展返回无效结果' };
    const rest: any = { ...result };
    const plans = result.remember;
    delete rest.remember;
    if (Array.isArray(plans)) {
      const written: any[] = [];
      for (const plan of plans.slice(0, 50)) {
        if (!plan || typeof plan.content !== 'string' || !plan.content.trim() || plan.content.length > 4000) continue;
        const r = await remember({
          content: plan.content,
          scope: 'self',
          source: 'observed',
          kind: ['fact', 'preference', 'event', 'rule'].includes(plan.kind) ? plan.kind : 'event',
          visibility: ['public', 'private', 'secret'].includes(plan.visibility) ? plan.visibility : 'private',
          importance: Math.max(1, Math.min(5, Number(plan.importance) || 3)),
        }, ctx);
        if (r?.ok) written.push({ id: r.id, text: plan.meta?.text, bvid: plan.meta?.bvid });
      }
      if (action === 'discover' || action === 'explore') rest.written = written;
    }
    if (action === 'discover' && isAutonomousBrowse(ctx) && Array.isArray(result.shareTitles) && result.shareTitles.length) {
      try {
        const shared = await shareAfterBrowse(result.shareTitles, uid);
        if (shared.fired) console.log('[bili] 她把看到的分享出来了');
        else console.log('[bili] 这次没主动说：' + shared.reason);
      } catch (e) {
        console.warn('[bili] 浏览后的主动分享失败（已忽略）:', e instanceof Error ? e.message : e);
      }
    }
    delete rest.shareTitles;
    delete rest.activity;
    return rest;
  } finally {
    if (action === 'discover') activityClear(uid);
  }
}

export { capability, dispatch };

export function serviceProvider() {
    return getExtensionHost()?.services.list().find(service => service.id === SERVICE_ID)?.packId;
}
