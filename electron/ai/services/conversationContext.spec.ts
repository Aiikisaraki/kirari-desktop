// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { buildConversationContext, createSafeConversationContextProvider, withConversationContext } from "../conversationContext";

describe("desktop conversation context adapter", () => {
    it("maps recent host history and current request without altering model messages", () => {
        const messages = [{ role: "user", content: "发视频" }];
        const context = buildConversationContext({
            sessionId: "owner-local", turnId: "turn-1", request: "发视频",
            recentMessages: [
                { role: "user", content: "你刚才推荐什么？", timestamp: 100 },
                { role: "assistant", content: "《作品名》", timestamp: 110 },
                { role: "system", content: "hidden" },
            ],
            messages, occurredAt: 120, isOwner: true, sceneKind: "local",
        });
        expect(context).toMatchObject({ sessionId: "owner-local", turnId: "turn-1", request: "发视频", scene: { kind: "local", isOwner: true } });
        expect(context.recentTurns).toEqual([
            { role: "user", content: "你刚才推荐什么？", at: 100 },
            { role: "assistant", content: "《作品名》", at: 110 },
        ]);
        expect(context.messages).toEqual(messages);
    });

    it("adds standard context while preserving every legacy dispatch field", () => {
        const legacy = { uid: 1, sessionId: "s", openai: { key: "legacy" }, trustedLocal: true };
        const context = buildConversationContext({ sessionId: "s", request: "发视频", recentMessages: [], messages: [], occurredAt: 1, isOwner: true, sceneKind: "local" });
        expect(withConversationContext(legacy, context)).toEqual({ ...legacy, conversationContext: context });
    });

    it("safe proactive provider never guesses a private owner session", async () => {
        const load = vi.fn(async (_sessionId: string, _limit: number) => [{ role: "user" as const, content: "private" }]);
        const provider = createSafeConversationContextProvider(load);
        await expect(provider.loadRecentTurns({})).resolves.toEqual([]);
        await expect(provider.loadRecentTurns({ sessionId: "s", scene: { kind: "background", isOwner: true } })).resolves.toEqual([]);
        expect(load).not.toHaveBeenCalled();
        await expect(provider.loadRecentTurns({ sessionId: "explicit-owner-session", scene: { kind: "local", isOwner: true }, limit: 99 })).resolves.toEqual([{ role: "user", content: "private" }]);
        expect(load).toHaveBeenCalledWith("explicit-owner-session", 6);
    });
});
