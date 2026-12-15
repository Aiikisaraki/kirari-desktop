<script setup lang="ts">
import { onMounted, ref } from "vue";

const emit = defineEmits(["changed"]);
type Pack = { active: boolean; id: string; name: string; version?: string; keys: string[]; state: string; reasons: string[] };
type Inventory = { packs: Pack[]; issues: string[] };
type Permission = { id: string; permission: string; granted: boolean; requested: boolean };
const labels: Record<string, string> = {
    network: "联网", "filesystem:models": "模型文件", "filesystem:data": "数据文件",
    microphone: "麦克风", camera: "摄像头",
};
type Choice = { key: string; candidates: string[]; selected: string };
type Result = { rows: Choice[]; issues: string[] };
const api = (window as unknown as {
    extApi?: { control: (id: string, action: string) => Promise<void>; inventory: () => Promise<Inventory>; permissions?: (id?: string, permission?: string, allow?: boolean) => Promise<Permission[]>; providers?: (key?: string, id?: string) => Promise<Result> };
}).extApi;
const rows = ref<Choice[]>([]);
const issues = ref<string[]>([]);
const message = ref("");
const busy = ref(false);

async function refresh(key?: string, id?: string) {
    if (!api?.providers || busy.value) return;
    busy.value = true;
    try {
        const result = await api.providers(key, id);
        rows.value = result.rows;
        if (key) await inspect();
        message.value = key ? "已保存，可手动切换或重启应用。" : "";
    } catch (error) {
        message.value = error instanceof Error ? error.message : "无法读取或保存扩展设置";
    } finally {
        busy.value = false;
    }
}
const permissions = ref<Permission[]>([]);
const notice = ref("");
const saving = ref(false);
async function updatePermission(row?: Permission) {
    if (!api?.permissions || saving.value) return;
    saving.value = true;
    try {
        permissions.value = await api.permissions(row?.id, row?.permission, row ? !row.granted : undefined);
        if (!row) notice.value = "";
        if (row) await inspect();
        if (row) notice.value = row.granted ? "已撤销，依赖此权限的扩展已停用。" : "已保存，授权齐全后可直接启动。";
    } catch (error) {
        notice.value = error instanceof Error ? error.message : "无法读取或保存扩展授权";
    } finally {
        saving.value = false;
    }
}
const packs = ref<Pack[]>([]);
const loading = ref(true);
const failure = ref("");
async function inspect() {
    loading.value = true;
    try {
        if (!api?.inventory) throw new Error("扩展管理接口不可用");
        const result = await api.inventory();
        packs.value = result.packs;
        issues.value = result.issues;
        failure.value = "";
        emit("changed");
    } catch (error) {
        failure.value = error instanceof Error ? error.message : "扩展清单读取失败";
    } finally {
        loading.value = false;
    }
}
const changing = ref("");
const feedback = ref("");
async function control(id: string, action: string) {
    if (!api || changing.value) return;
    changing.value = id;
    feedback.value = "";
    try {
        await api.control(id, action);
        feedback.value = id + (action === "stop" ? " 已停止" : action === "restart" ? " 已重启" : " 已启动");
    } catch (error) {
        feedback.value = error instanceof Error ? error.message : "扩展操作失败";
    } finally {
        await inspect();
        changing.value = "";
    }
}
function reload() {
    void inspect();
    void refresh();
    void updatePermission();
}
onMounted(reload);
</script>

<template>
    <section class="sk-card providers">
        <div class="sk-card__head">
            <h2 class="sk-card__title">本机扩展 · {{ packs.length }}</h2>
            <button type="button" class="sk-btn" :disabled="loading || saving || busy" @click="reload">刷新</button>
        </div>
        <div class="sk-card__body sk-list">
            <p>停止仅对本次运行有效。切换提供者时，先停止旧包，再启动新包。</p>
            <p v-if="feedback" role="status">{{ feedback }}</p>
            <p v-if="failure" role="alert">{{ failure }}</p>
            <p v-else-if="loading">正在读取扩展清单…</p>
            <p v-else-if="!packs.length">尚未发现扩展包。安装后请重启，再回到这里检查授权。</p>
            <div v-for="(pack, i) in packs" :key="pack.id + i" class="sk-row">
                <div>
                    <strong>{{ pack.name }}</strong> {{ pack.version }}
                    <div class="sk-card__desc">{{ pack.id }}</div>
                    <div v-if="pack.keys.length" class="sk-card__desc">声明 · {{ pack.keys.join("、") }}</div>
                    <div v-for="reason in pack.reasons" :key="reason">{{ reason }}</div>
                </div>
                <div class="actions">
                    <span class="state">{{ changing === pack.id ? "处理中…" : pack.state }}</span>
                    <button v-if="pack.active" type="button" class="sk-btn"
                        :disabled="!!changing || busy || saving" @click="control(pack.id, 'stop')">停止</button>
                    <button type="button" class="sk-btn"
                        :disabled="!!changing || busy || saving || !!pack.reasons.length"
                        @click="control(pack.id, pack.active ? 'restart' : 'start')">
                        {{ pack.active ? "重启" : "启动" }}
                    </button>
                </div>
            </div>
            <details v-if="issues.length" open>
                <summary>本次启动诊断（{{ issues.length }}）</summary>
                <p v-for="(issue, index) in issues" :key="index">{{ issue }}</p>
            </details>
        </div>
    </section>
    <section v-if="permissions.length || notice" class="sk-card providers">
        <div class="sk-card__head">
            <div>
                <h2 class="sk-card__title">扩展授权</h2>
                <p class="sk-card__desc">只授权可信扩展。授权按包 ID 保存，全部同意后才能启动。宿主只检查启动资格，无法限制独立进程的系统访问。</p>
            </div>
        </div>
        <div class="sk-card__body sk-list">
            <div v-for="row in permissions" :key="row.id + '/' + row.permission" class="sk-row">
                <span>{{ row.id }} · {{ labels[row.permission] }}（{{ row.granted ? "已授权" : "未授权" }}{{ row.requested ? "" : "，已不再申请" }}）</span>
                <button class="sk-btn" type="button" :disabled="saving || !!changing" @click="updatePermission(row)">
                    {{ row.granted ? "撤销" : "授权" }}
                </button>
            </div>
            <p v-if="notice" role="status">{{ notice }}</p>
        </div>
    </section>
    <section v-if="rows.length || message" class="sk-card providers">
        <div class="sk-card__head">
            <div>
                <h2 class="sk-card__title">扩展提供者</h2>
                <p class="sk-card__desc">选择后立即保存，下次启动扩展时生效。未选中的扩展整包停用，包内其他功能也会停用。指定包缺失时不会自动切换。</p>
            </div>
        </div>
        <div class="sk-card__body sk-list">
            <label v-for="row in rows" :key="row.key" class="sk-row">
                <span>{{ row.key }}</span>
                <span class="sk-row__control">
                    <select class="sk-select" :value="row.selected" :disabled="busy || !!changing"
                        @change="refresh(row.key, ($event.target as HTMLSelectElement).value)">
                        <option value="">自动（冲突时暂停）</option>
                        <option v-if="row.selected && !row.candidates.includes(row.selected)" :value="row.selected" disabled>
                            {{ row.selected }}（不可用）
                        </option>
                        <option v-for="id in row.candidates" :key="id" :value="id">{{ id }}</option>
                    </select>
                </span>
            </label>
            <p v-if="message" role="status">{{ message }}</p>
        </div>
    </section>
</template>

<style scoped>
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.state { white-space: nowrap; font-weight: 600; }
.providers { margin-bottom: 16px; overflow-wrap: anywhere; }
</style>
