import { assert, it } from "vitest";
import { EnvironmentEvents } from "./environment";

it("组网变化去重、重连和锁屏期间不提示，角色切换清除旧提示", () => {
    const events = new EnvironmentEvents();
    const message = { role: "user", content: "先别打扰我", at: Date.now() };
    assert.equal(events.ownerSignal([message]), "quiet");
    assert.equal(events.ownerSignal([message], message.at + 3600000), "");
    assert.equal(events.ownerSignal([{ ...message, content: "我今天有点累" }]), "gentle");
    assert.equal(events.ownerSignal([{ ...message, role: "assistant" }]), "");
    const followUp = { ...message, at: message.at + 1, content: "谢谢" };
    assert.equal(events.ownerSignal([message, followUp], followUp.at), "quiet");
    assert.equal(events.ownerSignal([message, { ...followUp, content: "可以继续聊了" }], followUp.at), "");
    const tired = { ...message, content: "我今天有点累" };
    assert.equal(events.ownerSignal([tired, followUp], followUp.at), "gentle");
    assert.equal(events.ownerSignal([tired, { ...followUp, content: "我好多了" }], followUp.at), "");
    assert.equal(events.ownerSignal([{ ...tired, content: "我累积了不少经验" }]), "");
    const now = Date.now();
    const turns = [{ role: "user", content: "同步完成了吗" }];
    events.observeNetwork({ role: "leaf", leafStatus: "connected" }, now - 180000);
    assert.equal(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } }), undefined);
    events.observeNetwork({ role: "leaf", leafStatus: "fallback" }, now - 120000);
    events.observeNetwork({ role: "leaf", leafStatus: "connecting" });
    assert.equal(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } }), undefined);
    events.observeNetwork({ role: "leaf", leafStatus: "fallback" });
    const hint = events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } });
    assert.ok(hint?.prompt.includes("中断"));
    events.setDevice("locked", true);
    assert.equal(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } }), undefined);
    events.setDevice("locked", false);
    assert.equal(hint?.consume(), false);
    events.observeNetwork({ role: "leaf", leafStatus: "connected" });
    assert.equal(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } }), undefined);
    events.observeNetwork({ role: "host", members: [{ online: true }] });
    events.observeNetwork({ role: "host", members: [{ online: false }] }, now - 70000);
    assert.ok(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } })?.prompt.includes("离线"));
    events.observeNetwork({ role: "off" });
    assert.equal(events.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } }), undefined);
    assert.ok(events.describe().includes("专注：未知"));
});

it("环境提示统一走隐私与勿扰闸门", () => {
    const events = new EnvironmentEvents();
    const now = Date.now();
    events.observeNetwork({ role: "host", members: [{ online: true }] }, now - 200000);
    events.observeNetwork({ role: "host", members: [{ online: false }] }, now - 70000);
    const turns = [{ role: "user", content: "组网同步了吗" }];
    const owner = { audience: { isOwner: true, isGroup: false } };
    assert.equal(events.hint(turns, now), undefined);
    assert.equal(events.hint(turns, now, { audience: { isOwner: false, isGroup: false } }), undefined);
    assert.equal(events.hint(turns, now, { audience: { isOwner: true, isGroup: true } }), undefined);
    for (const flag of [{ ownerQuiet: true }, { moodQuiet: true }, { inQuietHours: true }, { focus: true }, { careBlocked: "刚刚聊过" }]) {
        assert.equal(events.hint(turns, now, { ...owner, ...flag }), undefined);
    }
    events.setDevice("focus", true);
    assert.equal(events.hint(turns, now, owner), undefined);
    events.setDevice("focus", false);
    assert.ok(events.hint(turns, now, owner)?.prompt.includes("离线"));
});
