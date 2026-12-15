import { defineCapability } from "kirari-agent";
import { isGroupSession } from "../../services/memory";
import { recheckServer } from "../../../frontend-tools";

const capability = defineCapability({
    id: "mcp_recheck",
    name: "mcp_recheck",
    kind: "tool",
    scope: "builtin",
    description: "主人明确要求复检或重连时，重新连接中心本机已启用的单个 MCP 服务，刷新工具清单。先用 self_read(diagnose) 确认服务 ID。仅做初始化和工具发现。",
    parameters: {
        type: "object",
        properties: { serverId: { type: "string", description: "已配置的 MCP 服务 ID" } },
        required: ["serverId"],
        additionalProperties: false,
    },
    timeoutMs: 100000,
    tags: ["builtin", "introspection"],
});

async function dispatch(args: { serverId?: string }, ctx: any = {}) {
    if (ctx.isGroup || ctx.chatType === "group" || ctx.chatType === "channel" || isGroupSession(ctx.sessionId)
        || ctx.origin === "net-remote" || (ctx.role && ctx.role !== "owner") || ctx.isOwner === false
        || (ctx.isOwner !== true && ctx.trustedLocal !== true)) {
        return "仅限主人私聊复检 MCP 服务。";
    }
    const id = typeof args?.serverId === "string" ? args.serverId.trim() : "";
    if (!id) return "请提供已配置的服务 ID。";
    try {
        return await recheckServer(id);
    } catch {
        return "复检未完成，请查看本机工具注册日志。";
    }
}

export { capability, dispatch };
