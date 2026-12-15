<script setup lang="ts">
import { onMounted, ref, toRaw } from "vue";

type Fact = { id: number; kind: string; content: string; source: string; epistemic: string; visibility: string; updatedAt: string };
const facts = ref<Fact[]>([]);
const opened = ref(false);
const editing = ref<Fact>();
const draft = ref("");
const kinds: Record<string, string> = { preference: "偏好", event: "经历", rule: "约定", fact: "事实" };

async function profile(row?: Fact, remove = false) {
    if (remove && !window.confirm("从主人记忆中删除这一条？")) return;
    busy.value = true;
    try {
        const change = row ? { id: row.id, original: row.content, content: remove ? null : draft.value } : undefined;
        facts.value = await (window as unknown as { careApi: { profile(change?: unknown): Promise<Fact[]> } }).careApi.profile(change);
        opened.value = true;
        editing.value = undefined;
        status.value = "";
    } catch {
        status.value = "操作失败，请刷新画像后重试";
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
    rhythm: "参考近 28 天的常用聊天时段",
    follow: "跟进我明确请她稍后问起的事",
    implicit: "允许模型从近 7 天最多 24 条主人发言中判断日常事项是否适合跟进",
    afterChat: "对话后合并分析最近 16 条消息，按已开启的功能处理",
    learnFeedback: "根据我对刚才主动关心的明确评价调整联系节奏",
    suggestions: "对话后提取偏好候选，确认后才写入主人画像",
    semanticMood: "允许模型结合近一小时的发言判断情绪变化（需开启语气调整）",
    gentle: "根据我表达的疲惫或低落调整语气",
    events: "聊天时考虑相关的扩展和组网变化",
    sparse: "低频模式（两次主动联系至少间隔 12 小时）",
};
type Preferences = Record<keyof typeof options, boolean> & { reactions: number; analysisModel: number; items: { topic: string; at: number; due: number; until: number }[]; response: string; gap: number; reason: string; checked: number };
const form = ref<Preferences>();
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
async function sync(save = false) {
    busy.value = true;
    try {
        const data = save ? { ...toRaw(form.value) } : undefined;
        form.value = await (window as unknown as { careApi: { settings(input?: unknown): Promise<Preferences> } }).careApi.settings(data);
        status.value = save ? "已保存" : "";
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
            <p v-if="form.checked">最近判断 · {{ new Date(form.checked).toLocaleString() }} · {{ form.reason }}</p>
            <p>说「以后少提醒我」可开启低频模式。说「恢复正常提醒」可关闭。</p>
            <button type="button" class="sk-btn" :disabled="busy || !Number.isInteger(form.gap) || form.gap < 0 || form.gap > 180" @click="sync(true)">保存关心偏好</button>
        </template>
        <button type="button" class="sk-btn" :disabled="busy" @click="profile()">{{ opened ? "刷新画像" : "查看主人画像" }}</button>
        <template v-if="opened">
            <button type="button" :disabled="busy" @click="opened = false; suggestions = []; facts = []; editing = undefined; draft = ''">收起画像</button>
            <p>优先显示对话后生成的候选。没有候选时，从最近 60 条聊天中选取最多 20 条主人发言交给认知模型。</p>
            <button type="button" :disabled="busy" @click="preferences()">提取偏好</button>
            <article v-for="item in suggestions" :key="item">
                <div>{{ item }}</div>
                <button type="button" :disabled="busy" @click="preferences(item)">记住这条</button>
                <button type="button" :disabled="busy" @click="preferences(item, true)">忽略</button>
            </article>
            <p v-if="!facts.length">目前没有主人记忆。</p>
            <article v-for="item in facts" :key="item.id">
                <p>{{ kinds[item.kind] || item.kind }} · {{ item.source === 'owner_edit' ? '主人修正' : item.source }} · {{ item.epistemic }} · {{ item.updatedAt }}</p>
                <template v-if="editing?.id === item.id">
                    <textarea v-model="draft" rows="3" maxlength="2000" aria-label="修正记忆" />
                    <button :disabled="busy || !draft.trim()" @click="profile(item)">保存修正</button>
                    <button :disabled="busy" @click="editing = undefined">取消</button>
                </template>
                <template v-else>
                    <div>{{ item.content }}</div>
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
