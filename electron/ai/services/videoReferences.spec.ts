// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { loadOwnerVideoReferences, buildConversationContext } from "../conversationContext";
import { serializeCapabilityResult } from "../capabilities/serializeResult";

describe("owner-local structured video references", () => {
  it("reads only owner-local tool results and preserves generic references before request", () => {
    const query = vi.fn(({ sessionId }: { sessionId: string }) => sessionId === "owner" ? [
      { type: "tool_result", payload: { isError: false, content: JSON.stringify({ video: { bvid: "BV1abCDefGHi", title: "selected", url: "https://video.test/watch" } }) } },
      { type: "tool_result", payload: { content: "plain text BV1abCDefGHi should not match" } },
      { type: "tool_result", payload: { isError: true, content: JSON.stringify({ bvid: "BV1abCDefGHi", url: "https://video.test/watch" }) } },
    ] : []);
    const refs = loadOwnerVideoReferences("owner", true, () => 3000, query);
    expect(query).toHaveBeenCalledWith({ sessionId: "owner", types: ["tool_result"], fromSeq: 1000, toSeq: 3000, limit: 2000 });
    expect(loadOwnerVideoReferences("guest", false, () => 3000, query)).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(refs).toEqual([{ id: "BV1abCDefGHi", kind: "video", title: "selected", content: "", uri: "https://video.test/watch" }]);
    const request = "please show it";
    const context = buildConversationContext({ sessionId: "owner", request, recentMessages: [], messages: [{ role: "user", content: request }], occurredAt: 1, isOwner: true, sceneKind: "local", references: refs });
    expect(context.references).toEqual(refs);
    const modelMessages = [ ...(refs.length ? [{ role: "user", content: refs.map((r) => `${r.title} (${r.uri})`).join("\n") }] : []), { role: "user", content: request } ];
    expect(modelMessages.filter((m) => m.content === request)).toHaveLength(1);
    expect(modelMessages[0].content).toContain("https://video.test/watch");
    expect(modelMessages[0].content).not.toContain("BV");
  });
  it("persists structured capability objects as JSON and re-extracts across turns", () => {
    const wrapperResult = { ok: true, videos: [{ bvid: "BV1abCDefGHi", url: "https://video.test/watch", title: "selected" }] };
    const content = serializeCapabilityResult(wrapperResult);
    expect(serializeCapabilityResult("plain")).toBe("plain");
    expect(serializeCapabilityResult(undefined)).toBe("undefined");
    const circular: Record<string, unknown> = {}; circular.self = circular;
    expect(serializeCapabilityResult(circular)).toBe("[object Object]");
    expect(content).toBe(JSON.stringify(wrapperResult));
    const refs = loadOwnerVideoReferences("owner", true, () => 3001, () => [{ type: "tool_result", payload: { isError: false, content } }]);
    expect(refs).toEqual([{ id: "BV1abCDefGHi", kind: "video", title: "selected", content: "", uri: "https://video.test/watch" }]);
  });
  it("strictly ignores malformed or non-structured results", () => {
    const query = vi.fn(() => [{ type: "tool_result", payload: { content: "not json BV1abCDefGHi" } }]);
    expect(loadOwnerVideoReferences("owner", true, () => 3, query)).toEqual([]);
    expect(loadOwnerVideoReferences("other", false, () => 3, query)).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
