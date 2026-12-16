// @vitest-environment node
// 统一事件 / 隐私 / 勿扰决策：环境事件与主动行为共用这一层。
import { describe, it, expect } from "vitest";
import { decideOutreach, isOwnerPrivate, OWNER_PRIVATE } from "./presencePolicy";
import { gate } from "./proactive";

describe("presencePolicy（统一隐私与勿扰）", () => {
    it("只允许已确认的主人私聊", () => {
        for (const conflict of [
            { role: "owner", isOwner: false }, { role: "user", trustedLocal: true },
            { isOwner: true, chatType: "channel" }, { isOwner: true, sessionId: "bot-group:123" },
        ]) {
            const audience = { isGroup: false, ...conflict };
            expect(isOwnerPrivate(audience)).toBe(false);
        }
        expect(isOwnerPrivate(OWNER_PRIVATE)).toBe(true);
        expect(isOwnerPrivate({ role: "owner", isGroup: false })).toBe(true);
        expect(isOwnerPrivate({ isOwner: true, isGroup: true })).toBe(false);
        expect(isOwnerPrivate({ isOwner: false, isGroup: false })).toBe(false);
        expect(isOwnerPrivate({ isOwner: true })).toBe(false);
        expect(isOwnerPrivate(undefined)).toBe(false);
        expect(decideOutreach({ audience: undefined }).allowed).toBe(false);
        expect(decideOutreach({ audience: { isOwner: true, isGroup: true }, enabled: true }).reason).toContain("隐私");
    });

    it("勿扰因素按固定顺序短路", () => {
        const base = { audience: OWNER_PRIVATE, enabled: true };
        expect(decideOutreach({ ...base, careBlocked: "刚刚聊过", deviceQuiet: true }).reason).toBe("刚刚聊过");
        expect(decideOutreach({ ...base, careBlocked: true }).reason).toBe("当前不宜主动联系");
        expect(decideOutreach({ ...base, ownerQuiet: true, moodQuiet: true }).reason).toBe("主人明确希望安静");
        expect(decideOutreach({ ...base, moodQuiet: true, deviceQuiet: true }).reason).toBe("主人情绪状态需要保持安静");
        expect(decideOutreach({ ...base, deviceQuiet: true, focus: true }).reason).toContain("设备");
        expect(decideOutreach({ ...base, focus: true, inQuietHours: true }).reason).toContain("专注模式");
        expect(decideOutreach({ ...base, inQuietHours: true, dailyMax: 1, usedToday: 1 }).reason).toBe("安静时段");
        expect(decideOutreach({ ...base, dailyMax: 3, usedToday: 3 }).reason).toContain("今天已经主动说过 3 次");
        expect(decideOutreach({ ...base, enabled: false }).reason).toBe("主动联系关着");
        expect(decideOutreach({ ...base, chance: 0 }).reason).toBe("这一轮没掷中");
        expect(decideOutreach({ ...base, chance: 0.5, rng: () => 0.9 }).allowed).toBe(false);
        expect(decideOutreach({ ...base, chance: 0.5, rng: () => 0.1 }).allowed).toBe(true);
        expect(decideOutreach(base).allowed).toBe(true);
    });

    it("主动联系闸门不带主人私聊身份时不放行", () => {
        const cfg = { enabled: true, focus: false, dailyMax: 3 };
        const today = "2026-12-16";
        const now = Date.now();
        const anon = gate({ cfg, ledger: null, today, inQuietHours: false, focus: false, now, chance: 1 });
        expect(anon.fire).toBe(false);
        expect(anon.reason).toContain("隐私");
        const group = gate({
            cfg, ledger: null, today, inQuietHours: false, focus: false, now, chance: 1,
            audience: { isOwner: true, isGroup: true },
        });
        expect(group.fire).toBe(false);
        const owner = gate({
            cfg, ledger: null, today, inQuietHours: false, focus: false, now, chance: 1,
            audience: OWNER_PRIVATE, deviceQuiet: true,
        });
        expect(owner.fire).toBe(false);
        expect(owner.reason).toContain("设备");
        const ok = gate({ cfg, ledger: null, today, inQuietHours: false, focus: false, now, chance: 1, audience: OWNER_PRIVATE });
        expect(ok.fire).toBe(true);
    });
});
