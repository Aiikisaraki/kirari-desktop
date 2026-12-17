<script setup lang="ts">
import { onMounted, ref } from "vue";

const emit = defineEmits(["changed"]);
const resourceLabels: Record<string, string> = {
    skill: "技能", mcp: "MCP 配置", persona: "人格模板", memory: "记忆素材", event: "环境事件", behavior: "主动行为",
};
type Resource = { key: string; kind: string; title: string; requires: string[]; reason: string };
type Pack = { resources?: Resource[]; active: boolean; id: string; name: string; version?: string; keys: string[]; state: string; reasons: string[] };
type ServiceBinding = { health?: string; key: string; selected: string | null; provider: string | null; state: string; reasons: string[] };
const serviceStates: Record<string, string> = {
    unbound: "未绑定", unknown: "状态未知", error: "进程异常",
    idle: "休眠，调用时唤醒", running: "运行中", stopped: "进程未运行",
};
const services = ref<ServiceBinding[]>([]);
type Inventory = { services?: ServiceBinding[]; packs: Pack[]; issues: string[] };
type Permission = { id: string; permission: string; granted: boolean; requested: boolean };
const labels: Record<string, string> = {
    network: "联网", "filesystem:models": "模型文件", "filesystem:data": "数据文件",
    microphone: "麦克风", camera: "摄像头", "channel:message": "接收联系人私聊并调用模型回复",
};
type Choice = { key: string; candidates: string[]; selected: string };
type Result = { rows: Choice[]; issues: string[] };
type SettingsField = {
    key: string; type: "string" | "number" | "integer" | "boolean"; title: string;
    description?: string; required: boolean; default?: string | number | boolean;
    enum?: string[]; min?: number; max?: number; minLength?: number; maxLength?: number;
    textarea?: boolean; secret?: boolean;
};
type PluginSetting = {
    packId: string; packName: string; packVersion: string; id: string; title: string;
    description?: string; fields: SettingsField[]; values: Record<string, string | number | boolean>;
    error?: string; active: boolean;
};
type SettingsResult = { rows: PluginSetting[]; issues: string[] };
const api = (window as unknown as {
    extApi?: { control: (id: string, action: string) => Promise<void>; inventory: () => Promise<Inventory>; permissions?: (id?: string, permission?: string, allow?: boolean) => Promise<Permission[]>; providers?: (key?: string, id?: string) => Promise<Result>; settings?: (packId?: string, id?: string, values?: unknown) => Promise<SettingsResult> };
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
        services.value = result.services ?? [];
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
import { resourceAction } from "./resourceApi";
const library = ref<Awaited<ReturnType<typeof resourceAction>>>({ revision: "", rows: [] });
const resourceError = ref("");
const pending = ref(false);
const editing = ref("");
const draft = ref("");
async function manage(action: string, id?: string, key?: string) {
    if (pending.value) return;
    const target = id ? library.value.rows.find(r => r.id === id) : undefined;
    if (action === "remove" && !window.confirm("删除此导入副本及其本地修改？来源文件会保留。")) return;
    if (action === "enable" && target?.kind === "mcp" &&
        !window.confirm("启用后将运行此 MCP 配置里的本地命令或连接远程服务。只启用可信来源。")) return;
    pending.value = true;
    resourceError.value = "";
    try {
        const result = await resourceAction({ action, id, key, revision: library.value.revision,
            allowRun: action === "enable" && target?.kind === "mcp" ? true : undefined,
            text: action === "edit" ? draft.value : undefined });
        if (action === "view") {
            if (result.revision !== library.value.revision) throw new Error("资源库已变化，请刷新");
            editing.value = id || "";
            draft.value = result.text || "";
        } else {
            library.value = result;
            editing.value = "";
            draft.value = "";
        }
    } catch (e) { resourceError.value = e instanceof Error ? e.message : "资源操作失败"; }
    finally { pending.value = false; }
}
function reload() {
    void manage("list");
    void inspect();
    void refresh();
    void updatePermission();
    void loadPluginSettings();
}
const pluginSettings = ref<PluginSetting[]>([]);
const pluginDrafts = ref<Record<string, Record<string, unknown>>>({});
const settingsBusy = ref("");
const settingsError = ref("");
const settingsNotice = ref("");
function settingKey(row: PluginSetting) {
    return row.packId + "/" + row.id;
}
function resetPluginDrafts(rows: PluginSetting[]) {
    const next: Record<string, Record<string, unknown>> = {};
    for (const row of rows) next[settingKey(row)] = { ...row.values };
    pluginDrafts.value = next;
}
async function loadPluginSettings() {
    if (!api?.settings) return;
    try {
        const result = await api.settings();
        pluginSettings.value = result.rows || [];
        resetPluginDrafts(pluginSettings.value);
        settingsError.value = "";
    } catch (e) {
        settingsError.value = e instanceof Error ? e.message : "插件设置读取失败";
    }
}
function setSettingValue(setting: PluginSetting, field: SettingsField, event: Event) {
    const key = settingKey(setting);
    if (!pluginDrafts.value[key]) pluginDrafts.value[key] = {};
    const target = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (field.type === "boolean") {
        pluginDrafts.value[key][field.key] = (target as HTMLInputElement).checked;
        return;
    }
    if (field.type === "number" || field.type === "integer") {
        const raw = target.value.trim();
        pluginDrafts.value[key][field.key] = raw === "" ? "" : Number(raw);
        return;
    }
    pluginDrafts.value[key][field.key] = target.value;
}
function draftValue(setting: PluginSetting, field: SettingsField): string | number {
    const value = pluginDrafts.value[settingKey(setting)]?.[field.key];
    return typeof value === "string" || typeof value === "number" ? value : "";
}
async function savePluginSettings(setting: PluginSetting) {
    if (!api?.settings || settingsBusy.value) return;
    const key = settingKey(setting);
    settingsBusy.value = key;
    settingsError.value = "";
    settingsNotice.value = "";
    try {
        const result = await api.settings(setting.packId, setting.id, pluginDrafts.value[key] || {});
        const saved = (result.rows || []).find(row => settingKey(row) === key);
        if (saved) {
            pluginSettings.value = pluginSettings.value.map(row => settingKey(row) === key ? saved : row);
            pluginDrafts.value[key] = { ...saved.values };
        }
        settingsNotice.value = setting.packName + " · " + setting.title + " 已保存";
    } catch (e) {
        settingsError.value = e instanceof Error ? e.message : "插件设置保存失败";
    } finally {
        settingsBusy.value = "";
    }
}
onMounted(reload);
</script>

<template>
    <section class="sk-card providers">
        <div class="sk-card__head">
            <h2 class="sk-card__title">本机扩展 · {{ packs.length }}</h2>
            <button type="button" class="sk-btn" :disabled="loading || saving || busy || pending || !!editing" @click="reload">刷新</button>
        </div>
        <div class="sk-card__body sk-list">
            <p>停止仅对本次运行有效。切换提供者时，先停止旧包，再启动新包。</p>
            <p v-if="feedback" role="status">{{ feedback }}</p>
            <p v-if="failure" role="alert">{{ failure }}</p>
            <p v-else-if="loading">正在读取扩展清单…</p>
            <p v-else-if="!packs.length">尚未发现扩展包。安装后请重启，再回到这里检查授权。</p>
            <details v-if="!failure && !loading && services.length" open>
                <summary>服务绑定（{{ services.length }}）</summary>
                <div v-for="service in services" :key="service.key" class="sk-row">
                    <div>
                        <strong>{{ service.key }}</strong>
                        <div>当前提供者 · {{ service.provider || "无" }}</div>
                        <div v-if="service.selected && service.selected !== service.provider">指定提供者 · {{ service.selected }}</div>
                        <div v-if="service.health">自检 · {{ service.health }}</div>
                        <div v-for="reason in service.reasons" :key="reason">{{ reason }}</div>
                    </div>
                    <span class="state">{{ serviceStates[service.state] || "状态未知" }}</span>
                </div>
            </details>
            <div v-for="(pack, i) in packs" :key="pack.id + i" class="sk-row">
                <div>
                    <strong>{{ pack.name }}</strong> {{ pack.version }}
                    <div class="sk-card__desc">{{ pack.id }}</div>
                    <div v-if="pack.keys.length" class="sk-card__desc">声明 · {{ pack.keys.join("、") }}</div>
                    <details v-if="pack.resources?.length">
                        <summary>随包资源（{{ pack.resources.length }}）</summary>
                        <p>导入会创建独立副本，默认停用。来源包卸载后副本仍保留。</p>
                        <div v-for="item in pack.resources" :key="item.key">
                            <strong>{{ resourceLabels[item.kind] }} · {{ item.title }}</strong>
                            <div>{{ item.key }}</div>
                            <div v-if="item.requires.length">依赖 · {{ item.requires.join("、") }}</div>
                            <button type="button" class="sk-btn" :disabled="pending || !!editing || !!item.reason || library.rows.some(r => r.key === item.key)"
                                @click="manage('import', undefined, item.key)">{{ library.rows.some(r => r.key === item.key) ? '已导入' : '导入副本' }}</button>
                            <div>{{ item.reason || "文件和依赖已找到" }}</div>
                        </div>
                    </details>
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
        <div class="sk-card__body">
            <h3>导入的资源 · {{ library.rows.length }}</h3>
            <p>请仅启用可信资源。MCP 启用后会运行本地命令或连接远程服务；记忆素材按类别注入，真实共同记忆仅主人私聊可用。事件按 signal、行为按本地小时 hours 匹配，style 可选 listen、comfort、brief、share，仅调整关心表达。编辑或更新后需重新启用。</p>
            <p v-if="resourceError" role="alert">{{ resourceError }}</p>
            <div v-for="r in library.rows" :key="r.id" class="resource-copy">
                <strong>{{ resourceLabels[r.kind] }} · {{ r.title }}</strong>
                <div>{{ r.key }} · {{ r.version }} · {{ r.enabled ? "已启用" : "已停用" }} {{ r.modified ? "· 本地已修改" : "" }}</div>
                <div v-if="r.summary">{{ r.summary }}</div>
                <div v-if="!r.sourceVersion">来源已移除或不可用，副本仍保留</div>
                <div v-else-if="r.sourceVersion !== r.version">来源版本 {{ r.sourceVersion }}</div>
                <div v-if="r.requires.length">依赖 · {{ r.requires.join("、") }}</div>
                <div v-if="r.kind === 'skill'">调用名 · import-{{ r.id }}</div>
                <fieldset :disabled="pending || (!!editing && editing !== r.id)" style="border:0;padding:6px 0">
                    <template v-if="editing === r.id">
                        <textarea v-model="draft" rows="7" style="width:100%" aria-label="资源副本正文"></textarea>
                        <p v-if="library.rows.find(x => x.id === editing)?.kind === 'mcp'">密钥与查询参数以 •••••• 显示；保持不变会保留原值。</p>
                        <button type="button" class="sk-btn" @click="manage('edit', r.id)">保存并停用</button>
                        <button type="button" class="sk-btn" @click="editing = ''; draft = ''">取消</button>
                    </template>
                    <template v-else>
                        <button type="button" class="sk-btn" @click="manage(r.enabled ? 'disable' : 'enable', r.id)">{{ r.enabled ? "停用" : "启用" }}</button>
                        <button type="button" class="sk-btn" @click="manage('view', r.id)">查看与编辑</button>
                        <button type="button" class="sk-btn" @click="manage('copy', r.id)">复制</button>
                        <button v-if="r.sourceVersion" type="button" class="sk-btn" @click="manage(r.modified ? 'fresh' : 'update', r.id)">{{ r.modified ? "另存来源新版" : "更新并停用" }}</button>
                        <button type="button" class="sk-btn" @click="manage('remove', r.id)">删除副本</button>
                    </template>
                </fieldset>
            </div>
        </div>
    </section>
    <section v-if="pluginSettings.length || settingsError || settingsNotice" class="sk-card providers">
        <div class="sk-card__head">
            <div>
                <h2 class="sk-card__title">插件设置</h2>
                <p class="sk-card__desc">由扩展包声明、宿主统一渲染与校验；保存后通知运行中的扩展。设置只保存在本机，不进入模型上下文。</p>
            </div>
        </div>
        <div class="sk-card__body sk-list">
            <p v-if="settingsError" role="alert">{{ settingsError }}</p>
            <p v-if="settingsNotice" role="status">{{ settingsNotice }}</p>
            <div v-for="setting in pluginSettings" :key="settingKey(setting)" class="plugins-setting">
                <strong>{{ setting.packName }} · {{ setting.title }}</strong>
                <div class="sk-card__desc">{{ setting.packId }} · {{ setting.packVersion }} · {{ setting.id }}{{ setting.active ? " · 运行中" : " · 未运行" }}</div>
                <p v-if="setting.description">{{ setting.description }}</p>
                <p v-if="setting.error" role="alert">{{ setting.error }}</p>
                <template v-if="setting.fields.length">
                    <div v-for="field in setting.fields" :key="field.key" class="sk-field">
                        <label :for="settingKey(setting) + '-' + field.key" class="sk-field__label">{{ field.title }}{{ field.required ? " *" : "" }}</label>
                        <label v-if="field.type === 'boolean'" class="sk-check">
                            <input :id="settingKey(setting) + '-' + field.key" type="checkbox"
                                :checked="Boolean(pluginDrafts[settingKey(setting)]?.[field.key])"
                                :disabled="!!settingsBusy" @change="setSettingValue(setting, field, $event)">
                            <span>{{ field.description || "启用" }}</span>
                        </label>
                        <select v-else-if="field.enum" :id="settingKey(setting) + '-' + field.key" class="sk-select"
                            :value="draftValue(setting, field)" :disabled="!!settingsBusy"
                            @change="setSettingValue(setting, field, $event)">
                            <option v-for="option in field.enum" :key="option" :value="option">{{ option }}</option>
                        </select>
                        <textarea v-else-if="field.textarea" :id="settingKey(setting) + '-' + field.key" rows="3"
                            style="width:100%" :value="draftValue(setting, field)"
                            :disabled="!!settingsBusy" @input="setSettingValue(setting, field, $event)"></textarea>
                        <input v-else :id="settingKey(setting) + '-' + field.key" :type="field.secret ? 'password' : field.type === 'string' ? 'text' : 'number'"
                            :min="field.min" :max="field.max" :value="draftValue(setting, field)"
                            :disabled="!!settingsBusy" @input="setSettingValue(setting, field, $event)">
                        <p v-if="field.type !== 'boolean' && field.description" class="sk-hint">{{ field.description }}</p>
                    </div>
                    <button type="button" class="sk-btn" :disabled="!!settingsBusy" @click="savePluginSettings(setting)">{{ settingsBusy === settingKey(setting) ? "保存中…" : "保存插件设置" }}</button>
                </template>
            </div>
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
.plugins-setting { padding: 8px 0; }
</style>
