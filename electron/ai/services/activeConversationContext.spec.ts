import { describe, expect, it, vi } from "vitest";
import { buildProactiveRunnerMessages, createProactiveConversationContext, createSafeConversationContextProvider, runProactiveSingleStep, type StoredTurn } from "../conversationContext";

const privateTurn: StoredTurn = { role: "user", content: "private" };

describe("active conversation context security", () => {
  it("refuses history without an explicit session ID", async () => {
    const load = vi.fn(async () => [privateTurn]);
    const provider = createSafeConversationContextProvider(load);
    await expect(provider.loadRecentTurns({})).resolves.toEqual([]);
    await expect(provider.loadRecentTurns({ sessionId: "", scene: { kind: "local", isOwner: true } })).resolves.toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses non-local or non-owner sessions before touching storage", async () => {
    const load = vi.fn(async () => [privateTurn]);
    const provider = createSafeConversationContextProvider(load);
    await expect(provider.loadRecentTurns({ sessionId: "bot-x-private:1", scene: { kind: "private", isOwner: true } })).resolves.toEqual([]);
    await expect(provider.loadRecentTurns({ sessionId: "owner-session", scene: { kind: "local", isOwner: false } })).resolves.toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });

  it("loads at most six turns for an explicit owner-local session", async () => {
    const load = vi.fn(async () => [privateTurn]);
    const provider = createSafeConversationContextProvider(load);
    await expect(provider.loadRecentTurns({ sessionId: "owner-session", scene: { kind: "local", isOwner: true }, limit: 20 })).resolves.toEqual([{ role: "user", content: "private", at: undefined }]);
    expect(load).toHaveBeenCalledWith("owner-session", 6);
  });

  it("uses the real owner session as parent and appends the trigger request last", () => {
    const context = createProactiveConversationContext({ sessionId: "owner-session", parentSessionId: "owner-session", prompt: "当前触发", recentTurns: [{ role: "assistant", content: "前文" }], occurredAt: 99 });
    expect(context.parentSessionId).toBe("owner-session");
    expect(context.scene).toEqual({ kind: "local", isOwner: true });
    expect(context.recentTurns.at(-1)).toEqual({ role: "user", content: "当前触发" });
  });

  it("deduplicates a persisted matching prompt and keeps it as the sole final user turn", () => {
    const context = createProactiveConversationContext({ sessionId: "owner-session", parentSessionId: "owner-session", prompt: "当前触发", recentTurns: [{ role: "user", content: "之前" }, { role: "user", content: "当前触发" }], occurredAt: 100 });
    const messages = buildProactiveRunnerMessages("persona", context);
    const userContents = messages.filter((message) => message.role === "user").map((message: any) => message.content);
    expect(userContents.filter((content) => content === "当前触发")).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ role: "user", content: "当前触发" });
  });
  it("builds actual model messages from typed context with the trigger prompt last", () => {
    const context = createProactiveConversationContext({ sessionId: "presence:1", parentSessionId: "owner-session", prompt: "当前触发", recentTurns: [{ role: "assistant", content: "之前聊过视频" }], occurredAt: 101 });
    const messages = buildProactiveRunnerMessages("persona", context);
    expect(messages.map((m: any) => [m.role, m.content])).toEqual([["system", expect.any(String)], ["assistant", "之前聊过视频"], ["user", "当前触发"]]);
  });

  it("runs proactive completion through exactly one shared AgentRunner step", async () => {
    const step = vi.fn(async () => "completion");
    const result = await runProactiveSingleStep({ maxRounds: 5, webSearchCap: 0, correctionWebSearchCap: 0, maxTokens: 200, timeoutFloorMs: 1000, timeoutPerRoundMs: 0, timeoutCapMs: 1000 }, step);
    expect(result).toBe("completion");
    expect(step).toHaveBeenCalledTimes(1);
  });

});
