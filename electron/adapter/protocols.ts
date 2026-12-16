// Event labels are host-owned. Never forward request flags, comments, file names or raw frames.
const labels = {
  "group_increase:approve": "加入了群",
  "group_increase:invite": "受邀加入了群",
  "group_decrease:leave": "离开了群",
  "group_decrease:kick": "被移出了群",
  "group_decrease:kick_me": "机器人被移出了群",
  "group_admin:set": "成为群管理员",
  "group_admin:unset": "不再是群管理员",
  "group_ban:ban": "被禁言",
  "group_ban:lift_ban": "解除禁言",
  group_upload: "上传了群文件",
  group_recall: "群消息被撤回",
  friend_recall: "私聊消息被撤回",
  friend_add: "添加了机器人为好友",
  friend_remove: "删除了机器人好友",
  "notify:poke": "戳了戳",
  "request:friend": "申请添加机器人为好友",
  "request:group:add": "申请加入群",
  "request:group:invite": "邀请机器人加入群",
  "robot:join": "将机器人加入群",
  "robot:leave": "将机器人移出群",
};
type Kind = keyof typeof labels;
const official = new Map<string, Kind>([
  ["FRIEND_ADD", "friend_add"], ["FRIEND_DEL", "friend_remove"],
  ["GROUP_ADD_ROBOT", "robot:join"], ["GROUP_DEL_ROBOT", "robot:leave"],
]);
const onebot = (Object.keys(labels) as Kind[]).filter(k => !k.startsWith("robot:") && k !== "friend_remove");

const registry = new Map([
  ["onebot", { proactive: true, scenes: ["private", "group"], formats: ["text", "image"],
    directory: true, events: onebot }],
  ["qqofficial", { proactive: true, scenes: ["c2c", "group", "channel", "dm"], formats: ["text", "imageLink", "image", "audio", "video", "file"],
    directory: false, events: [...official.values()] }],
]);

export function protocolCapabilities(type: string, connected = false) {
  const spec = registry.get(type);
  return {
    proactiveScenes: spec?.proactive ? spec.scenes.filter(s => ["private", "c2c", "group"].includes(s)) : [],
    proactive: !!spec?.proactive, scenes: [...(spec?.scenes ?? [])], formats: [...(spec?.formats ?? [])],
    confirmation: spec ? "messageId" : null, readReceipt: false,
    events: [...(spec?.events ?? [])], directory: !!spec?.directory,
    canRefresh: connected && !!spec?.directory, canPush: connected && !!spec?.proactive,
  };
}

export function socialSummary(type: string) {
  const spec = registry.get(type);
  if (!spec) return "";
  return (spec.directory ? "可请求同步好友、群和成员列表。" : "当前适配器不支持拉取通讯录。") +
    "可识别事件（取决于平台权限和实际推送）：" + spec.events.map(k => labels[k]).join("、") +
    "。用 social(events) 查询记录，申请与邀请仅记录。";
}

function id(value: unknown) {
  const s = typeof value === "string" || Number.isSafeInteger(value) ? String(value) : "";
  return /^[a-zA-Z0-9_.:-]{1,128}$/.test(s) ? s : null;
}

export function describeSocialEvent(row: {
  eventType: string; actorId?: string | null; groupId?: string | null; targetId?: string | null;
}, selfId = "") {
  const kind = row.eventType as Kind;
  if (!Object.prototype.hasOwnProperty.call(labels, kind)) {
    return kind.startsWith("request:") ? "收到社交请求" : "收到社交通知";
  }
  const who = kind === "group_decrease:kick_me" ? "" : (id(row.actorId) || "有人") + " ";
  const group = id(row.groupId);
  const target = id(row.targetId);
  return who + labels[kind] + (target === selfId ? "你" : target || "") + (group ? "（群 " + group + "）" : "");
}

export class SocialDecoder {
  private recent = new Set<string>();
  private readonly protocol: "onebot" | "qqofficial";
  constructor(protocol: "onebot" | "qqofficial") {
    this.protocol = protocol;
  }

  decode(adapterId: string, frame: any, selfId = "") {
    if (!frame || typeof frame !== "object") return;
    const qq = this.protocol === "qqofficial";
    const data = qq ? frame.d : frame;
    if (!data || typeof data !== "object") return;
    let kind: Kind | undefined;
    if (qq) {
      if (frame.op !== 0) return;
      kind = official.get(frame.t);
    } else if (frame.post_type === "request") {
      const request = data.request_type ?? (data.sub_type === "friend" ? "friend" : "");
      if (request === "friend") kind = "request:friend";
      if (request === "group" && data.sub_type === "add") kind = "request:group:add";
      if (request === "group" && data.sub_type === "invite") kind = "request:group:invite";
    } else if (frame.post_type === "notice") {
      const name = data.notice_type;
      if (typeof name !== "string" || !/^[a-z_]+$/.test(name)) return;
      if (data.sub_type != null && typeof data.sub_type !== "string") return;
      const key = name + (data.sub_type ? ":" + data.sub_type : "");
      kind = onebot.find(k => !k.startsWith("request:") && k === key);
    }
    if (!kind) return;
    const group = /^(group_|request:group|robot:)/.test(kind);
    const groupId = group || kind === "notify:poke" ? id(qq ? data.group_openid : data.group_id) : null;
    const actorId = id(qq ? (group ? data.op_member_openid : data.openid ?? data.user_openid) : data.user_id);
    if ((group && !groupId) || (!actorId && !(qq && group))) return;
    const targetId = kind === "notify:poke" ? id(data.target_id) : null;
    if (kind === "notify:poke" && !targetId) return;
    const eventId = qq ? id(frame.id) : kind.endsWith("_recall") ? id(data.message_id) : null;
    if (eventId) {
      const key = [kind, groupId, actorId, eventId].join("/");
      if (this.recent.has(key)) return;
      this.recent.add(key);
      if (this.recent.size > 512) this.recent.delete(this.recent.values().next().value!);
    }
    const event = { adapterId, eventType: kind, actorId, targetId, groupId };
    return { ...event, detail: describeSocialEvent(event, selfId) };
  }
}
