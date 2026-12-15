<script setup lang="ts">
import { onMounted, ref } from "vue";
function settings(input?: Record<string, unknown>) {
    return (window as unknown as { careApi: { settings(input?: Record<string, unknown>): Promise<Parameters> } }).careApi.settings(input);
}
const props = defineProps<{ persona: string }>();
type Parameters = { response: string; sparse: boolean; gap: number };
const draft = ref<Parameters>();
const busy = ref(false);
const status = ref("");
async function load() {
    const current = await settings();
    draft.value = { response: current.response, sparse: current.sparse, gap: current.gap };
}
async function suggest() {
    if (!draft.value || busy.value) return;
    const persona = props.persona;
    busy.value = true;
    status.value = "正在分析人格草稿…";
    try {
        const result: Partial<Parameters> = await (window as unknown as { careApi: { personaSuggestion(text: string): Promise<Partial<Parameters>> } }).careApi.personaSuggestion(persona);
        if (persona !== props.persona) {
            status.value = "草稿已变化，请重新提取。";
            return;
        }
        draft.value = { ...draft.value, ...result };
        status.value = Object.keys(result).length ? "建议已填入，可调整后保存。" : "未找到明确的行为参数。";
    } catch {
        status.value = "提取失败，请检查认知模型或聊天模型配置。";
    } finally {
        busy.value = false;
    }
}
async function save() {
    if (!draft.value) return;
    busy.value = true;
    try {
        await settings({ behavior: { ...draft.value } });
        status.value = "行为参数已保存。";
    } catch {
        status.value = "保存失败，请重试。";
    } finally {
        busy.value = false;
    }
}
onMounted(() => load().catch(() => { status.value = "行为参数读取失败。"; }));
</script>

<template>
    <details class="advanced">
        <summary>高级行为参数</summary>
        <p>这些参数用于主动关心。提取时会把当前人格草稿发送给认知模型。建议可修改，保存后生效。</p>
        <template v-if="draft">
            <label>关心方式
                <select v-model="draft.response" :disabled="busy">
                    <option value="auto">根据对话判断</option>
                    <option value="listen">倾听</option>
                    <option value="comfort">先安慰</option>
                    <option value="advice">给建议</option>
                </select>
            </label>
            <label><input v-model="draft.sparse" type="checkbox" :disabled="busy" />低频联系</label>
            <label>聊完后至少等待
                <input v-model.number="draft.gap" type="number" min="0" max="180" :disabled="busy" />分钟
            </label>
            <div>
                <button type="button" :disabled="busy || !persona.trim()" @click="suggest">从人格提取建议</button>
                <button type="button" :disabled="busy || !Number.isInteger(draft.gap) || draft.gap < 0 || draft.gap > 180" @click="save">保存行为参数</button>
            </div>
        </template>
        <p role="status">{{ status }}</p>
    </details>
</template>

<style scoped>
.advanced { padding: 16px; }
.advanced summary { cursor: pointer; font-weight: 600; }
.advanced label { display: flex; align-items: center; gap: 8px; margin-block: 10px; }
.advanced input[type="number"] { width: 5em; }
.advanced button { margin-right: 8px; }
</style>
