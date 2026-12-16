// @vitest-environment node
import { expect, it, vi } from "vitest";
import { SocialDecoder, protocolCapabilities, describeSocialEvent } from "./protocols";
import { QQOfficialAdapter } from "./qqofficial-adapter";
import { OneBotAdapter } from "./onebot-adapter";
import { EnvironmentEvents } from "../environment";

it("按协议和连接状态区分支持、可用和未知", () => {
  expect(protocolCapabilities("onebot")).toMatchObject({ directory: true, canRefresh: false, canPush: false });
  expect(protocolCapabilities("onebot", true).canRefresh).toBe(true);
  expect(protocolCapabilities("qqofficial", true)).toMatchObject({ proactiveScenes: ["c2c", "group"], canRefresh: false, canPush: true });
  expect(protocolCapabilities("unknown", true)).toMatchObject({ events: [], scenes: [], canPush: false });
});

it("OneBot 正确分流好友申请、申请入群、邀请、撤回，忽略敏感字段", async () => {
  const adapter: any = new OneBotAdapter({ id: "ob", type: "onebot" } as any);
  const handler = vi.fn();
  adapter.on("notice", handler);
  const receive = (data: object) => adapter.handleFrame(JSON.stringify({
    post_type: "request", user_id: 123, comment: "secret", flag: "secret", ...data,
  }));
  await receive({ request_type: "friend" });
  await receive({ request_type: "group", sub_type: "add", group_id: 10 });
  await receive({ request_type: "group", sub_type: "invite", group_id: 10 });
  await receive({ request_type: "group", sub_type: "invite" });
  await receive({ request_type: "unknown" });
  for (let i = 0; i < 2; i++) await receive({ post_type: "notice", notice_type: "friend_recall", message_id: 3 });
  expect(handler.mock.calls.map(([e]) => e.eventType)).toEqual([
    "request:friend", "request:group:add", "request:group:invite", "friend_recall",
  ]);
  expect(JSON.stringify(handler.mock.calls)).not.toContain("secret");
  expect(describeSocialEvent({ ...handler.mock.calls[0][0], detail: "secret" })).not.toContain("secret");
});

it("QQ 官方网关区分机器人与成员的进退群，事件去重且不触发对话", () => {
  const adapter: any = new QQOfficialAdapter({ id: "qq", type: "qqofficial" } as any);
  const handler = vi.fn(), message = vi.fn();
  adapter.on("notice", handler);
  adapter.on("message", message);
  for (const t of ["GROUP_ADD_ROBOT", "GROUP_DEL_ROBOT", "FRIEND_ADD", "FRIEND_DEL", "UNKNOWN"]) {
    const frame = JSON.stringify({ op: 0, t, id: t, d: { group_openid: "g", op_member_openid: "m", openid: "f" } });
    adapter.handleFrame(frame, "");
    adapter.handleFrame(frame, "");
  }
  expect(handler.mock.calls.map(([e]) => e.eventType)).toEqual(["robot:join", "robot:leave", "friend_add", "friend_remove"]);
  expect(handler.mock.calls[0][0]).toMatchObject({ adapterId: "qq", actorId: "m", groupId: "g" });
  expect(handler.mock.calls[2][0]).toMatchObject({ actorId: "f", groupId: null });
  expect(message).not.toHaveBeenCalled();
});

it("环境提示仅限相关的主人私聊，支持勿扰、过期与消费", () => {
  const env = new EnvironmentEvents();
  const now = Date.now();
  const turns = [{ role: "user", content: "有好友申请吗" }];
  const audience = { isOwner: true, isGroup: false };
  env.observeSocial("request:friend", now - 65000);
  expect(env.hint(turns, now, { audience: { ...audience, isOwner: false } })).toBeUndefined();
  expect(env.hint(turns, now, { audience: { ...audience, isGroup: true } })).toBeUndefined();
  expect(env.hint(turns, now, { audience, focus: true })).toBeUndefined();
  expect(env.hint([], now, { audience })).toBeUndefined();
  const hint = env.hint(turns, now, { audience });
  expect(hint?.prompt).toContain("申请或邀请");
  expect(hint?.consume()).toBe(true);
  expect(env.hint(turns, now, { audience })).toBeUndefined();
  env.observeSocial("request:friend", now - 3600000);
  expect(env.hint(turns, now, { audience })).toBeUndefined();
});

it("注册的 OneBot 事件都能解析", () => {
  const decoder = new SocialDecoder("onebot");
  for (const event of protocolCapabilities("onebot").events) {
    if (event.startsWith("request:")) continue;
    const [notice_type, sub_type] = event.split(":");
    const frame = { post_type: "notice", notice_type, sub_type, user_id: 1, group_id: 2, target_id: 3 };
    expect(decoder.decode("a", frame)?.eventType).toBe(event);
  }
});
