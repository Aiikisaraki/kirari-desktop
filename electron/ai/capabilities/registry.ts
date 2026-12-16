import { consumeReplyMedia, type ReplyPlan } from "../../adapter/replyPlan";
// electron/ai/capabilities/registry.ts
// 阶段 D：统一能力注册表（桌宠端侧）。与 kirari-core/src/capabilities/registry.js 对称。
//
// 纯逻辑契约来自共享包 kirari-agent；本文件只做「执行器与能力绑定 + 超时竞速」胶水。
// builtin 能力用 import.meta.glob 自动收集（新增一个 builtin 文件 = 零改其它文件）。

import {
    CapabilityRegistry,
    defineCapability,
    toOpenAITool,
    truncateResult,
    scopeKey,
    DEFAULT_CAPABILITY_TIMEOUT_MS,
    type Capability,
    type CapabilityInput,
} from "kirari-agent";
import * as toolRouting from "../services/toolRouting";
import { serializeCapabilityResult } from "./serializeResult";

const registry = new CapabilityRegistry();
const executorById = new Map<string, (args: any, ctx: any) => Promise<any> | any>();
const connectionExecutors = new Map<string, Map<string, (args: any, ctx?: any) => Promise<any>>>();

type Provider = { source: "mcp" | "skill" | "extension"; providerId: string };
const providers = new WeakMap<Capability, Provider>();
const serviceProviders = new WeakMap<Capability, () => string | undefined>();
const builtinExecutors = new Map<string, BuiltinModule["dispatch"]>();
type Failure = "timeout" | "denied" | "execution" | "missing_executor" | "connection";
type Usage = {
    attempts: number;
    successes: number;
    lastCompletedAt: number;
    lastVerifiedAt?: number;
    failure?: Failure;
};
// 每次重新注册都产生新的能力对象，旧调用晚到时只更新旧对象。
const usage = new WeakMap<Capability, Usage>();

function recordCompletion(cap: Capability, failure?: Failure) {
    const previous = usage.get(cap);
    const now = Date.now();
    usage.set(cap, {
        attempts: (previous?.attempts ?? 0) + 1,
        successes: (previous?.successes ?? 0) + (failure ? 0 : 1),
        lastCompletedAt: now,
        lastVerifiedAt: failure ? previous?.lastVerifiedAt : now,
        failure,
    });
}

function resultFailure(raw: any): Failure | undefined {
    if (typeof raw === "string") {
        if (/^\s*(?:仅限.*主人|（权限不足|现在是在群里，|关于.+这件事我暂时不方便|permission denied|forbidden)/i.test(raw)) return "denied";
        if (/^\s*(?:error:|未配置 (?:Tavily Key|SearXNG 地址)|当前模型服务不支持图像生成|图片生成失败：|搜索失败（HTTP|前端工具执行错误：|无法执行工具：|前端无此工具：|HTTP [45]\d\d)/i.test(raw)) return "execution";
        if (!raw.trimStart().startsWith("{")) return;
        try { raw = JSON.parse(raw); } catch { return; }
    }
    if (!raw || typeof raw !== "object") return;
    const code = raw.code ?? raw.error?.code;
    if (["FORBIDDEN", "PERMISSION_DENIED", 401, 403].includes(code)) return "denied";
    if (raw.ok === false || raw.success === false || raw.isError === true || raw.error) return "execution";
}

let builtinLoaded = false;

// 只撤销上一次 MCP/技能注册的执行器，保留其他来源后来提供的同名工具。
let managed = new Map<string, unknown>();
export function replaceManagedTools(tools: Parameters<typeof registerGlobal>[0]) {
    const count = registerGlobal(tools);
    const next = new Map(tools.map(tool => [tool.name, tool.execute]));
    for (const [id, execute] of managed) {
        if (!next.has(id) && executorById.get(id) === execute) executorById.delete(id);
    }
    managed = next;
    return count;
}

export function inventory(scopeId: string) {
    loadBuiltin();
    const key = String(scopeId || "anonymous");
    const describe = (cap: Capability) => {
        if (!isActive(cap)) return null;
        const provider = providers.get(cap);
        const binding = serviceProviders.get(cap);
        const providerId = binding ? binding() : provider?.providerId;
        const source = binding ? "extension" : cap.scope === "global" ? provider?.source ?? "unknown" : cap.scope;
        const missing = cap.scope === "builtin" && !builtinExecutors.has(cap.id);
        return {
            ...usage.get(cap),
            source, providerId, device: "local",
            state: missing || (binding && !providerId) ? "unavailable" : "registered",
            authorization: "unknown",
        } as const;
    };
    // v0.6.0 的注册表仅支持 list，沿用同一套来源与状态判断。
    type LocalEntry = Pick<Capability, "id" | "name" | "kind" | "scope"> & NonNullable<ReturnType<typeof describe>>;
    const catalog = registry as CapabilityRegistry & { inventory?: (key: string, reader: typeof describe) => LocalEntry[] };
    if (catalog.inventory) return catalog.inventory(key, describe);
    return registry.list(key).flatMap(cap => {
        const status = describe(cap);
        return status ? [{ id: cap.id, name: cap.name, kind: cap.kind, scope: cap.scope, ...status }] : [];
    });
}

function isActive(cap: Capability) {
    return cap.scope !== "global" || executorById.has(cap.id);
}

type BuiltinModule = {
    serviceProvider?: () => string | undefined;
    capability: Capability;
    dispatch: (args: any, ctx: any) => Promise<any> | any;
};

/** 收集 builtin/*.ts（eager glob，vite/vitest 均支持）。 */
function loadBuiltin(): void {
    if (builtinLoaded) return;
    builtinLoaded = true;
    const modules = import.meta.glob<BuiltinModule>("./builtin/*.ts", { eager: true });
    for (const [file, mod] of Object.entries(modules)) {
        try {
            const cap = mod?.capability;
            if (!cap || typeof cap.id !== "string") {
                console.warn(`[capabilities] 跳过 ${file}：未导出合法 capability`);
                continue;
            }
            registry.register(cap);
            if (typeof mod.serviceProvider === "function") serviceProviders.set(cap, mod.serviceProvider);
            if (typeof mod.dispatch === "function") builtinExecutors.set(cap.id, mod.dispatch);
        } catch (e) {
            console.warn(`[capabilities] 加载 ${file} 失败：${e instanceof Error ? e.message : String(e)}`);
        }
    }
}

export function unregisterExtension(packId: string): void {
    for (const id of executorById.keys()) {
        const cap = registry.resolve("", id);
        const owner = cap && providers.get(cap);
        if (owner?.source === "extension" && owner.providerId === packId) executorById.delete(id);
    }
}

/** 注册全局能力（核心版自执行的 MCP / 技能工具）。 */
export function registerGlobal(
    tools: Array<{
        name: string;
        description?: string;
        parameters?: Record<string, unknown>;
        execute: (args: any) => Promise<any> | any;
        provider?: Provider;
        timeoutMs?: number;
        truncateChars?: number;
    }>,
): number {
    loadBuiltin();
    let n = 0;
    for (const t of Array.isArray(tools) ? tools : []) {
        if (!t || typeof t.name !== "string" || !t.name.trim() || typeof t.execute !== "function") continue;
        const id = t.name;
        const input: CapabilityInput = {
            id,
            name: t.name,
            kind: "tool",
            scope: "global",
            description: String(t.description || "").slice(0, 500) || id,
            ...(t.parameters ? { parameters: t.parameters } : {}),
            ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}),
            ...(t.truncateChars ? { truncateChars: t.truncateChars } : {}),
        };
        const cap = defineCapability(input);
        const previous = registry.resolve("", cap.name);
        const owner = previous && providers.get(previous);
        if (previous && isActive(previous) && (previous.scope === "builtin" ||
            owner?.source === "extension" || t.provider?.source === "extension")) continue;
        if (t.provider) {
            const history = previous && usage.get(previous);
            if (previous && isActive(previous) && history && owner?.source === t.provider.source &&
                owner?.providerId === t.provider.providerId) {
                usage.set(cap, history);
            }
            providers.set(cap, t.provider);
        }
        registry.register(cap);
        executorById.set(id, t.execute);
        n++;
    }
    return n;
}

/**
 * 按作用域注册前端托管工具（MCP/skill 由渲染进程/主进程执行）。
 * 与 core 对称：schema + 执行器都挂在 scopeId 上，三类调用方互不覆盖。
 * executor 形态 (name, args) => result（即 aiContext.invokeFrontendTool）。
 */
export function registerConnection(
    scopeId: string,
    tools: unknown,
    executor: (name: string, args: any) => Promise<any> | any,
): number {
    const key = String(scopeId || "anonymous");
    registry.unregisterScope(key);
    const nameExec = new Map<string, (args: any, ctx?: any) => Promise<any>>();
    for (const t of Array.isArray(tools) ? tools : []) {
        const fn = (t as any)?.function;
        if (!fn || typeof fn.name !== "string") continue;
        const name = fn.name;
        const id = `${key}::${name}`;
        let cap: Capability;
        try {
            cap = defineCapability({
                id,
                name,
                kind: "tool",
                scope: "connection",
                description: String(fn.description || "").slice(0, 500) || name,
                ...(fn.parameters ? { parameters: fn.parameters } : {}),
            });
        } catch {
            continue;
        }
        registry.registerFor(key, cap);
        if (typeof executor === "function") nameExec.set(name, (args, _ctx) => executor(name, args));
    }
    connectionExecutors.set(key, nameExec);
    return nameExec.size;
}

export function unregisterConnection(scopeId: string): void {
    const key = String(scopeId || "anonymous");
    registry.unregisterScope(key);
    connectionExecutors.delete(key);
}

export function listTools(scopeId: string, opts?: Parameters<CapabilityRegistry["list"]>[1]): any[] {
    loadBuiltin();
    return registry.list(String(scopeId || "anonymous"), opts).filter(isActive).map(toOpenAITool);
}

export function has(scopeId: string, name: string): boolean {
    loadBuiltin();
    return !!resolve(scopeId, name);
}

export function resolve(scopeId: string, name: string): Capability | undefined {
    loadBuiltin();
    const cap = registry.resolve(String(scopeId || "anonymous"), name);
    return cap && isActive(cap) ? cap : undefined;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, name: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`能力调用超时（${timeoutMs}ms）：${name}`)),
                    timeoutMs,
                );
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export type DispatchResult = { content: string; isError: boolean; capability: Capability | null };

/**
 * 摘掉「临时用作设备点名」的参数键。
 *
 * 只在自然语言回退真的改写了路由时才动：既然那次调用去了别的机器，
 * 这个键就纯粹是路由指令，不该出现在工具的入参里。没改路由时原样返回，
 * 免得误删某个工具本来就有的 `device` 参数。
 */
function dropRouteArgKeys(args: any, route: ReturnType<typeof toolRouting.decide> | null): any {
    if (!route || !Array.isArray(route.dropArgKeys) || !route.dropArgKeys.length) return args;
    const next = { ...args };
    for (const k of route.dropArgKeys) delete next[k];
    return next;
}

export async function dispatch(
    scopeId: string,
    name: string,
    args: any,
    ctx: any = {},
    replyPlan?: ReplyPlan,
): Promise<DispatchResult> {
    loadBuiltin();
    // 远端帧没有经本机确认的主人身份，不能借会话 ID 写入本机数据或再转发。
    const remoteFrame = ctx.origin === "net-remote" || scopeId === "net:remote";
    if (remoteFrame && ["memory", "plan", "schedule_task", "schedule_reminder", "subagent",
        "self_manage", "self_update", "mcp_recheck", "bili_explore", "social"].includes(name)) {
        return { content: "仅限本机已验证会话调用此工具", isError: true, capability: null };
    }

    // 阶段 5：先决定这次调用在哪台设备上执行。
    // 叶子请求 → 叶子自己；主机/QQ/网页端 → 主机自己；模型点名 → 那台设备。
    // 判定细节见 services/toolRouting.ts；普通单机安装下 decide 永远返回 local。
    let route: ReturnType<typeof toolRouting.decide> | null = null;
    try {
        // 把 args 也传进去：模型常常不用 @device: 前缀，而是把设备塞在参数里
        // （{"device": "书房"}）或直接挂在工具名前面（「书房 read_file」）。
        // 节点查询由持有全网快照的中心处理，包括来自叶子的对话。
        if (!remoteFrame && name !== "mcp_recheck" && !(name === "self_read" && ["nodes", "diagnose"].includes(String(args?.topic).toLowerCase()))) {
            route = toolRouting.decide(ctx, name, args);
        }
    } catch (e) {
        console.warn("[capabilities] 工具路由判定失败（按本地执行）:", (e as Error)?.message || e);
        route = null;
    }
    // 自然语言回退认出来的「设备字段」是给路由看的，转发出去前要摘掉：
    // MCP 工具的参数按 schema 校验，多一个未知键会被直接拒绝。
    const routeArgs = dropRouteArgKeys(args || {}, route);
    if (route && route.target === "remote") {
        try {
            const remote = await toolRouting.runRemote(ctx, route, routeArgs);
            if (remote) {
                const prefix = route.note ? `[${route.note}]\n` : "";
                return { content: prefix + remote.content, isError: remote.isError, capability: null };
            }
            // 没有远程通道（未开组网 / 老版本）：落回本地执行
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return { content: `error: 远程执行工具失败：${msg}`, isError: true, capability: null };
        }
    }
    // 前缀已剥掉设备名，本地执行要用真实工具名
    const realName = route && route.name ? route.name : name;

    const key = String(scopeId || "anonymous");
    const cap = resolve(key, realName);
    if (!cap) {
        const miss = route && route.note ? `[${route.note}]\n` : "";
        return { content: `${miss}未知工具：${realName}`, isError: true, capability: null };
    }

    let executor: ((args: any, ctx?: any) => Promise<any> | any) | undefined;
    if (cap.scope === "connection") {
        executor =
            connectionExecutors.get(key)?.get(realName) ||
            (typeof ctx.invokeFrontendTool === "function"
                ? (a) => ctx.invokeFrontendTool(realName, a)
                : undefined);
    } else {
        executor = cap.scope === "builtin" ? builtinExecutors.get(cap.id) : executorById.get(cap.id);
    }
    if (typeof executor !== "function") {
        recordCompletion(cap, "missing_executor");
        return { content: `error: 能力 ${realName} 无可用执行器`, isError: true, capability: cap };
    }

    // 点名了却没找到设备时，即使这次在本地执行成功，也必须把
    // 「没找到那台设备」一起回给模型。否则模型会以为跑的是那台机器，
    // 实际跑的是主机 —— 这类串线是最难排查的一种错。
    const routeNote = route && route.note ? `[${route.note}]\n` : '';

    const timeoutMs = cap.timeoutMs || DEFAULT_CAPABILITY_TIMEOUT_MS;
    try {
        const result = await withTimeout(Promise.resolve(executor(routeArgs, ctx)), timeoutMs, realName);
        const raw = providers.get(cap)?.source === "extension"
            ? consumeReplyMedia(result, !remoteFrame && ctx.isOwner === true && !ctx.isGroup && !resultFailure(result) ? replyPlan : undefined)
            : result;
        const content = routeNote + truncateResult(serializeCapabilityResult(raw), cap.truncateChars);
        const failure = resultFailure(raw);
        recordCompletion(cap, failure);
        // isError 沿用调度层约定，业务失败单独记录。
        return { content, isError: false, capability: cap };
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        recordCompletion(cap, /超时|timeout|ETIMEDOUT/i.test(msg) ? "timeout" :
            /ECONNREFUSED|ECONNRESET|ENOTFOUND/.test(msg) ? "connection" : "execution");
        return {
            content: routeNote + truncateResult(`error: ${msg}`, cap.truncateChars),
            isError: true,
            capability: cap,
        };
    }
}

export { scopeKey };
