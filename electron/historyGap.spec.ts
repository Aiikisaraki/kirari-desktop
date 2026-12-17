// @vitest-environment node
import { describe, expect, it } from "vitest";
import { describeHistoryGap } from "./historyGap";

const now = Date.parse("2026-12-17T02:00:00Z");

describe("对话间隔提示", () => {
    it("上一段对话超过一天前才提示，并写明天数", () => {
        const note = describeHistoryGap([{ role: "assistant", content: "这是哪款游戏的？", timestamp: "2026-12-08 01:16:52" }], now);
        expect(note).toContain("9 天前");
        expect(note).toContain("不要把旧话题当成对方此刻正在做的事");
    });
    it("一天以内、没有时间、未来时间都不提示", () => {
        expect(describeHistoryGap([{ content: "hi", timestamp: "2026-12-17T01:30:00Z" }], now)).toBe("");
        expect(describeHistoryGap([{ content: "hi" }], now)).toBe("");
        expect(describeHistoryGap([{ content: "hi", timestamp: "2026-12-20 00:00:00" }], now)).toBe("");
    });
    it("以最晚的一条为准，兼容毫秒时间戳", () => {
        expect(describeHistoryGap([{ content: "a", at: Date.parse("2026-12-01T00:00:00Z") }, { content: "b", timestamp: "2026-12-16 02:00:00" }], now)).toContain("1 天前");
    });
});
