<script setup lang="ts">
import { ref, computed, watch } from "vue";
const requestMedia = (request: unknown) => (window as any).botAdapterApi.media(request);

type Item = { id: string; name: string; group: string; size: number; active: boolean };
const props = defineProps<{ adapterId: string; protocol: string; owner?: string | null }>();
const items = ref<Item[]>([]);
const busy = ref(false);
const error = ref("");
const groupMode = ref(false);
const group = ref("");
const selected = ref<File>();
const picker = ref<HTMLInputElement>();
const opened = ref(false);
const formats = computed(() => {
  const image = ".png,.jpg,.jpeg";
  if (props.protocol === "onebot") return image + (groupMode.value ? "" : ",.mp3,.wav,.silk");
  return image + ",.mp4,.pdf,.txt,.silk" + (groupMode.value ? ",.mp3,.wav" : "");
});
async function update(action: string, id?: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const payload: Record<string, unknown> = { action, id, adapterId: props.adapterId };
    if (action === "add") {
      const file = selected.value;
      if (!file || !file.size || file.size > 5242880) throw Error("请选择不超过 5 MB 的非空文件");
      if (groupMode.value && !group.value.trim()) throw Error("请填写目标群");
      payload.name = file.name;
      payload.group = groupMode.value ? group.value.trim() : "";
      payload.data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(Error("读取文件失败"));
        reader.readAsDataURL(file);
      });
    }
    items.value = await requestMedia(payload);
    if (action === "add") {
      selected.value = undefined;
      if (picker.value) picker.value.value = "";
    }
  } catch (e) { error.value = e instanceof Error ? e.message : "素材操作失败"; }
  finally { busy.value = false; }
}
function toggle(event: Event) {
  opened.value = (event.target as HTMLDetailsElement).open;
  if (opened.value) void update("list");
}
watch(() => props.owner, () => { if (opened.value) void update("list"); });
</script>

<template>
  <details class="reply-media" @toggle="toggle">
    <summary>回复素材</summary>
    <p>授权后 Kirari 可在指定会话中自主发送。模型能看到素材名称，请用清晰的文件名描述用途。</p>
    <div class="media-row">
      <select v-model="groupMode" :disabled="busy" aria-label="授权范围">
        <option :value="false">仅主人私聊</option>
        <option :value="true">指定群聊</option>
      </select>
      <input v-if="groupMode" v-model="group" :disabled="busy" :placeholder="protocol === 'onebot' ? '群号' : '群 OpenID'" />
      <span v-else-if="!owner">请先绑定主人</span>
    </div>
    <p>{{ formats }} · 每个文件最多 5 MB</p>
    <div class="media-row">
      <input ref="picker" type="file" :accept="formats" :disabled="busy"
        @change="selected = ($event.target as HTMLInputElement).files?.[0]" />
      <button type="button" :disabled="busy || !selected || (groupMode ? !group.trim() : !owner)" @click="update('add')">上传并授权</button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!items.length && !busy && !error">还没有授权素材</p>
    <div v-for="item in items" :key="item.id" class="media-row media-item">
      <span>{{ item.name }} · {{ Math.ceil(item.size / 1024) }} KB<br />
        {{ item.group ? '群 ' + item.group : '主人私聊' }} {{ item.active ? '' : '（绑定已变更，授权失效）' }}
      </span>
      <button type="button" :disabled="busy" @click="update('remove', item.id)">移除</button>
    </div>
  </details>
</template>

<style scoped>
.reply-media { margin: 10px 0; font-size: 13px; line-height: 1.6; min-width: 0; }
summary { cursor: pointer; font-weight: 600; }
p { margin: 6px 0; opacity: .8; overflow-wrap: anywhere; }
.media-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.media-item { padding: 8px 0; border-top: 1px solid #8883; margin-top: 8px; }
.media-item span, input { flex: 1; min-width: 0; overflow-wrap: anywhere; max-width: 100%; }
button, select { color: inherit; border: 1px solid #8886; border-radius: 7px; background: transparent; padding: 5px 9px; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
[role=alert] { color: #cf5345; }
</style>
