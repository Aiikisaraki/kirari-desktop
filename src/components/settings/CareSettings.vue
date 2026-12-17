<script setup lang="ts">
import { onMounted, ref, toRaw } from "vue";

type Evidence = { sessionId: string; turnId: string };
type Correction = { id: number; source: string; epistemic: string; sessionId: string | null; turnId: string | null; correctedAt: string };
const modes = { ongoing: "近期在意的事", interest: "兴趣", shared: "共同经历" };
type Mode = keyof typeof modes;
type Relation = { topic: string; mode: Mode; expires: number; status: string };
const stages: Record<string, string> = { open: "待陪伴", closed: "已结束", sent: "已提起", unknown: "送达待核实", sending: "已尝试发送" };
const topics = ref<Record<number, string>>({});
type Fact = { relation?: Relation; active?: boolean; preferenceKey?: string | null; evidence?: Evidence | null; corrections?: Correction[]; id: number; kind: string; content: string; source: string; epistemic: string; visibility: string; updatedAt: string };
const facts = ref<Fact[]>([]);
const opened = ref(false);
const editing = ref<Fact>();
const draft = ref("");
const kinds: Record<string, string> = { preference: "偏好", event: "经历", rule: "约定", fact: "事实" };

async function profile(row?: Fact, remove = false, relation?: Mode | null) {
    if (remove && !window.confirm("从主人记忆中删除这一条？")) return;
    busy.value = true;
    try {
        const change = row && relation !== undefined
            ? { id: row.id, original: row.content, relation, topic: topics.value[row.id]?.trim() }
            : row ? { id: row.id, original: row.content, content: remove ? null : draft.value } : undefined;
        facts.value = await (window as unknown as { careApi: { profile(change?: unknown): Promise<Fact[]> } }).careApi.profile(change);
        topics.value = {};
        opened.value = true;
        choices.value = [];
        editing.value = undefined;
        status.value = "";
        try {
            await loadLearned();
        } catch {
            status.value = "画像已加载，暂时无法读取本机聊天候选";
        }
    } catch {
        status.value = relation !== undefined ? "请从非敏感私人记忆中选择 2 至 16 个连续文字或数字" : row?.preferenceKey ? "请保留规则的条件和类型，或刷新画像后重试" : "操作失败，请刷新画像后重试";
    } finally {
        busy.value = false;
    }
}
type Choice = { at?: number; days?: number; evidence?: { at: number; quote: string }[]; key: string; quote: string; rule: string };
const choices = ref<Choice[]>([]);
const existing = (key: string) => facts.value.find(item => item.preferenceKey === key)?.content ?? null;
async function getRules(content: string | undefined, semantic: unknown, ignore = false): Promise<Choice[]> {
    return await (window as unknown as { careApi: { preferences(content: string | undefined, ignore: boolean, semantic: unknown): Promise<Choice[]> } }).careApi.preferences(content, ignore, semantic);
}
async function loadLearned() {
    const pending = await getRules(undefined, "pending");
    choices.value = pending.filter(item => existing(item.key) !== item.rule);
}
async function analyze(item?: Choice, ignore = false) {
    busy.value = true;
    try {
        const semantic = item ? { key: item.key, at: item.at, rule: item.rule, expected: existing(item.key) } : true;
        const result = await getRules(item?.quote, semantic, ignore);
        if (item) {
            choices.value = choices.value.filter(candidate => candidate.key !== item.key);
            if (!ignore) {
                const remaining = choices.value;
                await profile();
                choices.value.push(...remaining.filter(c => !c.at && !choices.value.some(other => other.key === c.key)));
            }
        } else {
            choices.value = [...choices.value.filter(c => c.at), ...result.filter(candidate =>
                existing(candidate.key) !== candidate.rule && !choices.value.some(c => c.at && c.key === candidate.key))];
            status.value = choices.value.length ? "" : "没有新的交流规则";
        }
    } catch {
        choices.value = [];
        status.value = "请刷新画像并重新识别，或检查分析模型配置";
    } finally {
        busy.value = false;
    }
}
const suggestions = ref<string[]>([]);
async function preferences(content?: string, ignore = false) {
    busy.value = true;
    try {
        const result: string[] = await (window as unknown as { careApi: { preferences(content?: string, ignore?: boolean): Promise<string[]> } }).careApi.preferences(content, ignore);
        if (content) {
            suggestions.value = suggestions.value.filter(item => item !== content);
            if (!ignore) await profile();
        } else {
            suggestions.value = result.filter(item => !facts.value.some(fact => fact.content === item));
            status.value = suggestions.value.length ? "" : "近期没有发现新的偏好";
        }
    } catch {
        status.value = "请检查本机聊天、模型配置，或重新提取偏好";
    } finally {
        busy.value = false;
    }
}
const options = {
    relationships: "对话后学习长期话题和进展，关闭后清除记录",
    routines: "学习近 28 天的作息和关心反馈，关闭时清除统计",
    deviceScenes: "感知设备闲置和 Windows 前台全屏、会议应用，适时暂停主动联系",
    shareScenes: "作为叶子时向中心分享场景类别（含专注、锁屏和闲置）",
    rhythm: "参考近 28 天的常用聊天时段",
    follow: "跟进我明确请她稍后问起的事",
    implicit: "允许模型从近 7 天最多 24 条主人发言中判断日常事项是否适合跟进",
    afterChat: "对话后合并分析最近 16 条消息，按已开启的功能处理",
    learnFeedback: "根据我对刚才主动关心的明确评价调整联系节奏",
    suggestions: "对话后学习偏好，合适时在本机聊天确认，也可在画像里处理",
    semanticMood: "允许模型结合近一小时的发言判断情绪变化（需开启语气调整）",
    gentle: "根据我表达的疲惫或低落调整语气",
    events: "聊天时考虑相关的扩展和组网变化",
    sparse: "低频模式（两次主动联系至少间隔 12 小时）",
};
const stageNames: Record<string, string> = { started: "开始", progress: "推进中", blocked: "遇到困难", paused: "暂停", done: "完成", dropped: "放弃" };
type Thread = { aliases?: string[]; stage: string; topic: string; at: number; asked: number; history: { stage: string; at: number; corrected?: boolean; anchorAt?: number }[] };
type Preferences = Record<keyof typeof options, boolean> & { threads: Thread[]; reactions: number; analysisModel: number; items: { topic: string; at: number; due: number; until: number }[]; response: string; gap: number; reason: string; checked: number };
const form = ref<Preferences>();
const mergeInto = ref<Record<string, string>>({});
async function editThread(entry: Thread, action: "forget" | "merge" | "stage", stage?: string) {
    if (!form.value) return;
    const target = form.value.threads.find(t => t.topic === mergeInto.value[entry.topic]);
    if (action === "merge" && (!target || !window.confirm("合并后保留「" + target.topic + "」的当前状态，并清除两个话题的待跟进事项。确认合并？"))) return;
    busy.value = true;
    try {
        const data = { editThread: { topic: entry.topic, at: entry.at, stage, forget: action === "forget",
            merge: action === "merge" ? target?.topic : undefined, mergeAt: action === "merge" ? target?.at : undefined } };
        const next: Preferences = await (window as unknown as { careApi: { settings(input: unknown): Promise<Preferences> } }).careApi.settings(data);
        form.value.threads = next.threads;
        form.value.items = next.items;
        mergeInto.value = {};
        status.value = action === "forget" ? "已忘记话题" : "已更新话题，旧的待跟进事项已清除";
    } catch {
        status.value = "话题已变化，请重新打开设置";
    } finally {
        busy.value = false;
    }
}
async function dismiss(at: number) {
    if (!form.value) return;
    busy.value = true;
    try {
        const result = await (window as unknown as { careApi: { settings(input: unknown): Promise<Preferences> } }).careApi.settings({ dismiss: at });
        form.value.items = result.items;
        status.value = "已取消跟进";
    } catch {
        status.value = "事项已变化，请重新打开设置";
    } finally {
        busy.value = false;
    }
}
const busy = ref(false);
const status = ref("");
type Routine = { slot: string; summary: string; defer: boolean };
const routines = ref<Routine[]>([]);
async function loadRoutines(reset?: string) {
    if (reset && !window.confirm(reset === "*" ? "清除所有作息统计？" : "清除这个时段的统计，重新观察？")) return;
    const data = { routineSummary: true, reset };
    busy.value = true;
    try {
        routines.value = await (window as unknown as { careApi: { settings(input: unknown): Promise<Routine[]> } }).careApi.settings(data);
        if (reset) status.value = "已清除所选统计";
    } catch {
        status.value = "作息统计读取失败";
    } finally {
        busy.value = false;
    }
}
async function sync(save = false) {
    busy.value = true;
    try {
        const data = save ? { ...toRaw(form.value) } : undefined;
        form.value = await (window as unknown as { careApi: { settings(input?: unknown): Promise<Preferences> } }).careApi.settings(data);
        if (save && (!form.value?.afterChat || !form.value?.suggestions)) {
            choices.value = choices.value.filter(item => !item.at);
            suggestions.value = [];
        }
        status.value = save ? "已保存" : "";
        if (form.value?.routines) await loadRoutines();
        else routines.value = [];
    } catch {
        status.value = "读写失败，请检查设置和文件权限";
    } finally {
        busy.value = false;
    }
}
type Model = { id: number; name: string; model: string };
const models = ref<Model[]>([]);
onMounted(async () => {
    await sync();
    try {
        const list = await (window as unknown as { tokenApi: { listModels(): Promise<{ items: Model[] }> } }).tokenApi.listModels();
        models.value = list.items;
    } catch {
        status.value = "模型列表读取失败";
    }
});
</script>

<template>
    <section class="sk-card care">
        <h3>主动关心</h3>
        <template v-if="form">
            <label v-for="(label, key) in options" :key="key">
                <input v-model="form[key]" type="checkbox" :disabled="busy" />{{ label }}
            </label>
            <p v-if="form.learnFeedback">可以说「刚才的关心有点打扰」或「谢谢你刚才的关心」。已采纳 {{ form.reactions }} 次反馈。</p>
            <label>认知分析模型
                <select v-model="form.analysisModel" :disabled="busy">
                    <option :value="0">沿用聊天模型</option>
                    <option v-if="form.analysisModel && !models.some(m => m.id === form?.analysisModel)" :value="form.analysisModel" disabled>已选模型不可用</option>
                    <option v-for="model in models" :key="model.id" :value="model.id">{{ model.name }} · {{ model.model }}</option>
                </select>
            </label>
            <p>对话分析、偏好提取和关心判断会向此模型发送相关私聊片段。</p>
            <label>希望她怎样关心你
                <select v-model="form.response" :disabled="busy">
                    <option value="auto">根据对话判断</option>
                    <option value="listen">多听我说</option>
                    <option value="comfort">先安慰我</option>
                    <option value="advice">给些实用建议</option>
                </select>
            </label>
            <p>也可以在聊天里说「以后听我说就好」「以后多安慰我」或「以后多给我建议」。</p>
            <label>聊天后至少等待
                <input v-model.number="form.gap" type="number" min="0" max="180" :disabled="busy" />分钟
            </label>
            <div v-for="item in form.items.filter(entry => entry.until > Date.now())" :key="item.at">
                {{ item.topic }} · 最早 {{ new Date(item.due).toLocaleString() }}
                <button type="button" :disabled="busy" @click="dismiss(item.at)">取消跟进</button>
            </div>
            <details v-if="form.relationships">
                <summary>近期关注的话题 · {{ form.threads?.length || 0 }}</summary>
                <p>开启对话后分析后记录话题和进展，最多保留 60 天。开启隐含事项跟进后，可在跨日提及后主动关心。</p>
                <article v-for="entry in form.threads" :key="entry.topic">
                    <strong>{{ entry.topic }} · {{ stageNames[entry.stage] }}</strong>
                    <p v-if="entry.aliases?.length">也称 {{ entry.aliases.join("、") }}</p>
                    <p v-if="Date.now() - entry.at >= 14 * 86400000">已超过两周，暂停主动跟进</p>
                    <p v-for="event in entry.history" :key="event.at">{{ new Date(event.at).toLocaleString() }} · {{ stageNames[event.stage] }}
                        <span v-if="event.corrected">（主人修正）</span>
                        <span v-if="event.anchorAt">（根据 {{ new Date(event.anchorAt).toLocaleString() }} 的话题推测）</span>
                    </p>
                    <p v-if="entry.asked">最近关心于 {{ new Date(entry.asked).toLocaleString() }}</p>
                    <label>修正进展
                        <select :value="entry.stage" :disabled="busy" @change="editThread(entry, 'stage', ($event.target as HTMLSelectElement).value)">
                            <option v-for="(name, key) in stageNames" :key="key" :value="key">{{ name }}</option>
                        </select>
                    </label>
                    <template v-if="form.threads.length > 1">
                        <select v-model="mergeInto[entry.topic]" aria-label="合并目标" :disabled="busy">
                            <option :value="undefined">选择保留的话题</option>
                            <option v-for="other in form.threads.filter(t => t.topic !== entry.topic)" :key="other.topic" :value="other.topic">{{ other.topic }}</option>
                        </select>
                        <button type="button" :disabled="busy || !mergeInto[entry.topic]" @click="editThread(entry, 'merge')">合并</button>
                    </template>
                    <button type="button" :disabled="busy" @click="editThread(entry, 'forget')">忘记此话题</button>
                </article>
            </details>
            <details v-if="form.routines">
                <summary>生活规律 · 最近 28 天</summary>
                <p>按本机时间分工作日和周末统计。设备线索每 5 分钟采样，同一时段累计 3 次才计入一天。</p>
                <button type="button" :disabled="busy" @click="loadRoutines()">刷新统计</button>
                <button v-if="routines.length" type="button" :disabled="busy" @click="loadRoutines('*')">全部清除</button>
                <p v-else>开启并保存后，等待新的对话或设备线索。</p>
                <article v-for="row in routines" :key="row.slot">
                    <strong>{{ row.slot }}</strong>
                    <p>{{ row.summary }}</p>
                    <p v-if="row.defer">该时段暂缓普通主动联系</p>
                    <button type="button" :disabled="busy" @click="loadRoutines(row.slot)">清除此时段</button>
                </article>
            </details>
            <p v-if="form.checked">最近判断 · {{ new Date(form.checked).toLocaleString() }} · {{ form.reason }}</p>
            <p>说「以后少提醒我」可开启低频模式。说「恢复正常提醒」可关闭。</p>
            <button type="button" class="sk-btn" :disabled="busy || !Number.isInteger(form.gap) || form.gap < 0 || form.gap > 180" @click="sync(true)">保存关心偏好</button>
        </template>
        <button type="button" class="sk-btn" :disabled="busy" @click="profile()">{{ opened ? "刷新画像" : "她认识的我" }}</button>
        <template v-if="opened">
            <button type="button" :disabled="busy" @click="opened = false; choices = []; suggestions = []; facts = []; editing = undefined; draft = ''">收起画像</button>
            <p>优先显示对话后生成的候选。没有候选时，从最近 60 条聊天中选取最多 20 条主人发言交给认知模型。</p>
            <button type="button" :disabled="busy" @click="preferences()">提取偏好</button>
            <button type="button" :disabled="busy" @click="analyze()">识别交流规则</button>
            <p>识别时会将近期本机聊天中筛选出的主人原话发送给分析模型。逐条确认后生效。</p>
            <p>按运行设备时间，工作日为周一至周五，白天为 08:00–18:00，晚上为 18:00–24:00。</p>
            <article v-for="item in choices" :key="item.key">
                <template v-if="item.evidence">
                    <strong>{{ existing(item.key) ? "偏好可能有变化" : "待确认的交流偏好" }}</strong>
                    <details>
                        <summary>{{ item.days && item.days > 1 ? "多日重复表达" : "短期观察" }} · 近七天可核对 {{ item.evidence.length }} 条原话</summary>
                        <p v-for="entry in item.evidence" :key="entry.at">{{ new Date(entry.at).toLocaleString() }} · {{ entry.quote }}</p>
                    </details>
                </template>
                <p>原话「{{ item.quote }}」</p>
                <p v-if="existing(item.key)">将替换「{{ existing(item.key) }}」</p>
                <strong>{{ item.rule }}</strong>
                <button type="button" :disabled="busy" @click="analyze(item)">确认应用</button>
                <button v-if="item.at" type="button" :disabled="busy" @click="analyze(item, true)">忽略这组证据</button>
                <button v-else type="button" :disabled="busy" @click="choices = choices.filter(c => c.key !== item.key)">本次跳过</button>
            </article>
            <article v-for="item in suggestions" :key="item">
                <div>{{ item }}</div>
                <button type="button" :disabled="busy" @click="preferences(item)">记住这条</button>
                <button type="button" :disabled="busy" @click="preferences(item, true)">忽略</button>
            </article>
            <p v-if="!facts.length">目前没有主人记忆。</p>
            <article v-for="item in facts" :key="item.id">
                <p>{{ item.preferenceKey ? "交流规则" : kinds[item.kind] || item.kind }} · {{ item.source === 'owner_edit' ? '主人修正' : item.source }} · {{ item.epistemic }} · {{ item.updatedAt }}</p>
                <p v-if="item.preferenceKey">{{ item.active ? "当前生效" : "当前未生效" }}</p>
                <p v-if="item.evidence">来源会话 {{ item.evidence.sessionId }} · 来源编号 {{ item.evidence.turnId }}</p>
                <details v-if="item.corrections?.length">
                    <summary>更正记录</summary>
                    <ul>
                        <li v-for="entry in item.corrections" :key="entry.id">
                            {{ entry.correctedAt }} · 原来源 {{ entry.source }} · {{ entry.epistemic }}
                            <span v-if="entry.turnId"> · 会话 {{ entry.sessionId }} · 来源编号 {{ entry.turnId }}</span>
                        </li>
                    </ul>
                </details>
                <template v-if="editing?.id === item.id">
                    <p v-if="item.preferenceKey">保留原条件和类型。可改为发文字 / 发语音、叫我加昵称、听我说就好 / 多安慰我 / 多给我建议 / 自然点就好。</p>
                    <textarea v-model="draft" rows="3" maxlength="2000" aria-label="修正记忆" />
                    <button :disabled="busy || !draft.trim()" @click="profile(item)">保存修正</button>
                    <button :disabled="busy" @click="editing = undefined">取消</button>
                </template>
                <template v-else>
                    <div>{{ item.content }}</div>
                    <div v-if="item.relation">
                        {{ modes[item.relation.mode] }} · {{ item.relation.topic }} ·
                        {{ item.relation.status === 'open' && item.relation.expires <= Date.now() ? '已到期' : stages[item.relation.status] }}
                        <button type="button" :disabled="busy" @click="profile(item, false, null)">移除陪伴话题</button>
                    </div>
                    <details v-else-if="!item.preferenceKey && item.visibility === 'private' && item.epistemic === 'fact'">
                        <summary>允许在主人私聊中主动提起一次</summary>
                        <p>选取记忆中的短话题。至少一天后才会考虑，近期事项、兴趣、共同经历分别保留 30、60、90 天。</p>
                        <input v-model="topics[item.id]" maxlength="16" placeholder="原文中的 2–16 个字" aria-label="陪伴话题" />
                        <button v-for="(name, mode) in modes" :key="mode" type="button"
                            :disabled="busy || !topics[item.id]?.trim()" @click="profile(item, false, mode)">{{ name }}</button>
                    </details>
                    <button :disabled="busy" @click="editing = item; draft = item.content">修正</button>
                    <button :disabled="busy" @click="profile(item, true)">删除</button>
                </template>
            </article>
        </template>
        <span role="status">{{ status }}</span>
    </section>
</template>
<style scoped>
.care { display: grid; gap: 14px; justify-items: start; }
.care article { width: 100%; overflow-wrap: anywhere; border-top: 1px solid #8884; padding-top: 12px; line-height: 1.7; }
.care textarea { width: 100%; display: block; }
.care article button { margin-right: 10px; }
.care label { display: flex; align-items: center; gap: 8px; }
.care input[type=number] { width: 5em; }
.care p, .care h3 { margin: 0; }
.care p { font-size: 13px; opacity: .8; }
</style>
