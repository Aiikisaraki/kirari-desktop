import { inspectToolConfig } from "../../tools";
// 内置能力：self_read —— Kirari 的通用自我查询接口（与核心版对称）。
import { defineCapability, type Capability } from "kirari-agent";
import * as selfOps from "../../services/selfOps";

// 注意：registry 用 eager glob 加载 builtin，此处不能在模块顶层读 selfOps.TOPICS
// （selfOps→registry→本文件的循环会让 TOPICS 尚未初始化）。schema 里内联一份，
// 真正的 dispatch 仍在运行期惰性调用 selfOps.read，不受循环影响。
const TOPIC_ENUM = ["readme", "nodes", "protocols", "environment", "extensions", "capabilities", "settings", "models", "tasks", "reminders", "thinking", "diagnose", "logs", "audit"];

const capability: Capability = defineCapability({
    id: "self_read",
    name: "self_read",
    kind: "tool",
    scope: "builtin",
    description:
        "查询 Kirari 自己的信息。主人私聊问当前能力全貌时先查 capabilities，再按提示深入查询。想知道自己的设置、可用能力、当前模型、工具循环参数、任务与提醒、思考模式，或做一次自我体检时调用。topic 取值：readme/nodes/protocols/environment/extensions/capabilities/settings/models/tasks/reminders/thinking/diagnose/logs/audit。" +
        "注意：tasks 是**合并口径**——多步任务和定时提醒都算任务，一起计数；reminders 只看提醒。" +
        "别人问「有几个任务」「还有什么事没做」时**必须**调 self_read(tasks) 拿准确数字，不要凭印象回答。" +
        "遇到「你有什么功能」「你记得我要做什么吗」「检查一下你自己」这类问题优先用它，别凭空回答。",
    parameters: {
        type: "object",
        properties: {
            node: { type: "string", description: "nodes 专用。省略列出叶子，填设备全名或 ID 查询详情，@local 查询本机工具。" },
            page: { type: "integer", minimum: 1, description: "nodes 页码，从 1 开始。" },
            topic: {
                type: "string",
                enum: TOPIC_ENUM,
                description:
                    "主人查询 OneBot、QQ 官方 Bot 在线与收发能力用 protocols。主人询问当前设备环境、专注或锁屏状态用 environment。主人查询组网、设备状态及工具时用 nodes。不确定的话先 readme；主人私聊询问扩展、语音或 B 站是否可用、故障或恢复时先查 extensions，勿沿用旧状态。本机技能、MCP 工具发现状态和故障排查用 diagnose。" +
                    "问「有几个任务/有什么事要做」用 tasks（含提醒）；只问提醒用 reminders。",
            },
        },
        required: ["topic"],
    },
    tags: ["builtin", "introspection"],
    timeoutMs: 10000,
    truncateChars: 12000,
});

async function dispatch(args: any, ctx: any = {}): Promise<string> {
    return selfOps.readForTool(args?.topic, {
        toolConfig: inspectToolConfig(ctx),
        sessionId: ctx.sessionId,
        chatType: ctx.chatType,
        uid: ctx.uid,
        capScope: ctx.capScope,
        node: args?.node,
        page: args?.page,
        isGroup: ctx.isGroup || ctx.chatType === "group" || ctx.chatType === "channel",
        trustedLocal: ctx.trustedLocal,
        origin: ctx.origin,
        // 角色决定能读哪些主题（owner/admin/user 阶梯），isOwner 仅为兼容旧调用
        role: ctx.role,
        isOwner: ctx.isOwner,
    });
}

export { capability, dispatch };
