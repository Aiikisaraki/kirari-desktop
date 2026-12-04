import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { AgentRunner, type AgentProfile, type ConversationContext, type ConversationReference, type ConversationTurn, type MessageContent } from "kirari-agent";
import type { StoredMessage } from "./types";

export type StoredTurn = StoredMessage & { timestamp?: number };

type ToolResultRecord = { type: string; payload?: unknown; ts?: number };
/** Extract only explicit structured video metadata from successful JSON tool results. */
export function loadOwnerVideoReferences(sessionId: string, isOwnerLocal: boolean, maxSeq: (sessionId: string) => number, query: (input: { sessionId: string; types: readonly "tool_result"[]; fromSeq: number; toSeq: number; limit: number }) => readonly ToolResultRecord[]): ConversationReference[] {
    if (!isOwnerLocal || !sessionId) return [];
    try {
        const latestSeq = maxSeq(sessionId);
        if (!Number.isFinite(latestSeq) || latestSeq <= 0) return [];
        const events = query({ sessionId, types: ["tool_result"], fromSeq: Math.max(0, latestSeq - 2000), toSeq: latestSeq, limit: 2000 });
        return extractVideoReferences(events).slice(-8);
    } catch { return []; }
}
export function extractVideoReferences(events: readonly ToolResultRecord[]): ConversationReference[] {
    const refs: ConversationReference[] = [];
    for (const event of events) {
        if (event.type !== "tool_result" || !event.payload || typeof event.payload !== "object") continue;
        const payload = event.payload as Record<string, unknown>;
        if (payload.isError === true || typeof payload.content !== "string") continue;
        let decoded: unknown;
        try { decoded = JSON.parse(payload.content); } catch { continue; }
        const root = decoded && typeof decoded === "object" ? decoded as Record<string, unknown> : null;
        if (root && (root.ok === false || root.success === false)) continue;
        const list = root && Array.isArray(root.videos) ? root.videos : null;
        const candidates: unknown[] = list || (Array.isArray(decoded) ? decoded : [decoded]);
        for (const item of candidates) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const obj = item as Record<string, unknown>;
            const video = obj.video && typeof obj.video === "object" ? obj.video as Record<string, unknown> : obj;
            const rawId = typeof video.bvid === "string" ? video.bvid : typeof video.id === "string" ? video.id : undefined;
            const bvid = rawId && /^BV[0-9A-Za-z]{10}$/.test(rawId) ? rawId : undefined;
            const url = typeof video.url === "string" && /^https?:\/\//i.test(video.url) ? video.url : undefined;
            if (!bvid && !url) continue;
            refs.push({ id: bvid || url!, kind: "video", title: typeof video.title === "string" ? video.title : undefined, content: typeof video.content === "string" ? video.content : typeof video.description === "string" ? video.description : "", uri: url });
        }
    }
    return refs;
}
export function createSafeConversationContextProvider(load: (sessionId: string, limit: number) => Promise<readonly StoredTurn[]>) {
    return { async loadRecentTurns(query: { sessionId?: string; limit?: number; scene?: { kind?: string; isOwner?: boolean } }): Promise<ConversationTurn[]> {
        const sessionId = String(query.sessionId || "").trim();
        if (!sessionId || query.scene?.kind !== "local" || query.scene.isOwner !== true) return [];
        try { return (await load(sessionId, Math.min(6, Math.max(1, Number(query.limit) || 6))))
            .filter((turn) => turn.role === "user" || turn.role === "assistant" || turn.role === "tool")
            .map((turn) => ({ role: turn.role as ConversationTurn["role"], content: turn.content as MessageContent, at: (turn as StoredTurn).timestamp }));
        } catch { return []; }
    } };
}
export function buildConversationContext(input: { sessionId: string; turnId?: string; request: string; recentMessages: readonly StoredTurn[]; messages: readonly unknown[]; occurredAt: number; isOwner: boolean; sceneKind: ConversationContext["scene"]["kind"]; references?: readonly ConversationReference[] }): ConversationContext {
    return { version: 1, sessionId: input.sessionId, turnId: input.turnId, scene: { kind: input.sceneKind, isOwner: input.isOwner }, trigger: { kind: "user_message", occurredAt: input.occurredAt }, request: input.request, recentTurns: input.recentMessages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "tool").map((m) => ({ role: m.role as ConversationTurn["role"], content: m.content as MessageContent, at: (m as StoredTurn).timestamp })), messages: input.messages.slice(), references: input.references?.slice() };
}
export function createProactiveConversationContext(input: { sessionId: string; parentSessionId?: string; prompt: string; recentTurns: readonly ConversationTurn[]; occurredAt: number }): ConversationContext {
    // The SQLite history may already contain the prompt's source user turn. Remove
    // only a matching trailing user turn before appending the proactive trigger; this
    // keeps the current request exactly once and guarantees it is the final user message.
    const history = [...input.recentTurns];
    const last = history[history.length - 1];
    if (last?.role === "user" && typeof last.content === "string" && last.content.trim() === input.prompt.trim()) history.pop();
    return { version: 1, sessionId: input.sessionId, parentSessionId: input.parentSessionId, scene: { kind: input.parentSessionId ? "local" : "background", isOwner: !!input.parentSessionId }, trigger: { kind: "proactive", source: "presence", occurredAt: input.occurredAt }, request: input.prompt, recentTurns: [...history, { role: "user", content: input.prompt }] };
}
type SafeChatPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
function safeChatContent(content: MessageContent): string | SafeChatPart[] {
    if (typeof content === "string") return content;
    const parts: SafeChatPart[] = [];
    for (const part of content) {
        if (part.type === "text") parts.push({ type: "text", text: part.text || "" });
        else parts.push({ type: "image_url", image_url: { url: part.image_url?.url || "" } });
    }
    return parts;
}
export function buildProactiveRunnerMessages(persona: string, context: ConversationContext): ChatCompletionMessageParam[] {
    const messages: ChatCompletionMessageParam[] = [{ role: "system", content: persona + "\n\n请结合最近聊天上下文自然延续对话，不要复述历史。当前触发内容是最后一条用户消息。只输出一到两句口语化回复；无话可说输出 SKIP。不要JSON、引号、解释或提及系统机制。" }];
    for (const turn of context.recentTurns) {
        if (turn.role === "user") messages.push({ role: "user", content: safeChatContent(turn.content) as any });
        else if (turn.role === "assistant") messages.push({ role: "assistant", content: safeChatContent(turn.content) as any });
    }
    return messages;
}
export async function runProactiveSingleStep<T>(profile: AgentProfile, step: (runner: AgentRunner<T>) => Promise<T>): Promise<T> {
    const runner = new AgentRunner<T>({ ...profile, maxRounds: 1 });
    return runner.run(async (_round, current) => ({ kind: "final", value: await step(current) }));
}
export function withConversationContext<T extends Record<string, unknown>>(legacy: T, conversationContext: ConversationContext): T & { conversationContext: ConversationContext } {
    return { ...legacy, conversationContext };
}
