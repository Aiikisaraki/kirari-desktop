import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { parseSkillMarkdown } from "kirari-agent";
import type { ExtensionManifest, ResourceKind } from "./protocol";

type Pack = { manifest: ExtensionManifest; dir: string; error?: unknown };
type Copy = {
    id: string; key: string; kind: ResourceKind; title: string; version: string;
    text: string; original: string; enabled: boolean; requires: string[];
};
type Input = { action: string; id?: string; key?: string; text?: string; revision?: string; allowRun?: boolean };
export type ImportedMcp = {
    id: string; name: string; transport: "http" | "stdio"; enabled: boolean;
    [key: string]: unknown;
};
export type MemoryCategory = "background" | "fictional" | "shared";
export type ImportedMemory = {
    id: string; key: string; title: string; version: string;
    category: MemoryCategory; content: string;
};
const MEMORY_SUMMARY: Record<MemoryCategory, string> = {
    background: "插件背景", fictional: "虚构人格经历", shared: "真实共同记忆（仅主人私聊）",
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const filename = (home: string) => path.join(home, "imported-resources.json");
const MASK = "••••••";
const QUERY = /([?&][^=&#]+)=([^&#]*)/g;

const isPlain = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);

function stringMap(value: unknown, field: string, keyPattern: RegExp, header: boolean): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!isPlain(value)) throw new Error("MCP 的 " + field + " 必须是对象");
    const keys = Object.keys(value);
    if (keys.length > 64) throw new Error("MCP 的 " + field + " 字段过多");
    const out: Record<string, string> = {};
    for (const key of keys) {
        if (!key || key.length > 128 || !keyPattern.test(key)) throw new Error("MCP 的 " + field + " 字段名无效");
        const item = value[key];
        if (typeof item !== "string" || item.length > 16384 || item.includes("\0") || (header && /[\r\n]/.test(item)))
            throw new Error("MCP 的 " + field + " 字段值无效");
        out[key] = item;
    }
    return out;
}

/** 只接受标准 MCP 配置：{ mcpServers: { 名称: {...} } }（恰好一个服务）或直接的 command/url 条目。 */
function normalizeMcp(text: string, fallbackName = "mcp"): { name: string; entry: Record<string, unknown> } {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new Error("MCP 配置不是合法 JSON"); }
    if (!isPlain(raw)) throw new Error("MCP 配置必须是 JSON 对象");
    let name = "";
    let entry: Record<string, unknown>;
    if (isPlain(raw.mcpServers)) {
        const keys = Object.keys(raw.mcpServers);
        if (keys.length !== 1) throw new Error("每个 MCP 资源需恰好包含一个服务");
        name = keys[0].trim();
        const value = raw.mcpServers[keys[0]];
        if (!isPlain(value)) throw new Error("MCP 服务配置无效");
        entry = value;
    } else if ("command" in raw || "url" in raw) {
        entry = raw;
    } else {
        throw new Error("MCP 配置需包含 mcpServers 或 command/url");
    }
    if (!name) name = String(fallbackName || "mcp").trim().slice(0, 60) || "mcp";
    if (name.length > 100) throw new Error("MCP 服务名称过长");
    if (entry.url !== undefined && typeof entry.url !== "string") throw new Error("MCP 地址无效");
    if (entry.command !== undefined && typeof entry.command !== "string") throw new Error("MCP 启动命令无效");
    const urlRaw = typeof entry.url === "string" ? entry.url.trim() : "";
    const cmdRaw = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!urlRaw && !cmdRaw) throw new Error("MCP 配置需包含 url 或 command");
    const out: Record<string, unknown> = {};
    if (urlRaw) {
        if (urlRaw.length > 2048 || /[\0\r\n]/.test(urlRaw)) throw new Error("MCP 地址无效");
        let parsed: URL;
        try { parsed = new URL(urlRaw); } catch { throw new Error("MCP 地址无效"); }
        if (!/^https?:$/.test(parsed.protocol)) throw new Error("MCP 地址只支持 http 或 https");
        if (parsed.username || parsed.password) throw new Error("MCP 地址不能包含用户名或密码");
        out.url = urlRaw;
        const headers = stringMap(entry.headers, "headers", /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, true);
        if (headers) out.headers = headers;
    } else {
        if (cmdRaw.length > 1024 || /[\0\r\n]/.test(cmdRaw)) throw new Error("MCP 启动命令无效");
        out.command = cmdRaw;
        if (entry.args !== undefined) {
            if (!Array.isArray(entry.args) || entry.args.length > 64) throw new Error("MCP 参数过多或格式无效");
            const args = entry.args.map((arg) => {
                if (typeof arg !== "string" || arg.length > 4096 || arg.includes("\0")) throw new Error("MCP 参数无效");
                return arg;
            });
            if (args.length) out.args = args;
        }
        const env = stringMap(entry.env, "env", /^[A-Za-z_][A-Za-z0-9_]*$/, false);
        if (env && Object.keys(env).length) out.env = env;
        if (entry.cwd !== undefined) {
            if (typeof entry.cwd !== "string" || !entry.cwd.trim() || entry.cwd.includes("\0") || !path.isAbsolute(entry.cwd))
                throw new Error("MCP 工作目录必须使用绝对路径");
            out.cwd = entry.cwd;
        }
    }
    return { name, entry: out };
}

function maskUrl(url: string): string {
    return url.replace(QUERY, (match, key: string, value: string) => value ? key + "=" + MASK : match);
}

function queryValues(url: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const match of url.matchAll(QUERY)) {
        const key = match[1].slice(1);
        if (!out.has(key)) out.set(key, match[2]);
    }
    return out;
}

/** 查看时隐藏 env/headers 的值与 URL 查询参数值，避免密钥出现在副本预览里。 */
function maskedMcpText(text: string, fallbackName: string): string {
    const parsed = normalizeMcp(text, fallbackName);
    const entry: Record<string, unknown> = { ...parsed.entry };
    if (typeof entry.url === "string") entry.url = maskUrl(entry.url);
    for (const field of ["env", "headers"] as const) {
        const map = entry[field];
        if (isPlain(map)) entry[field] = Object.fromEntries(Object.keys(map).map(key => [key, MASK]));
    }
    return JSON.stringify({ mcpServers: { [parsed.name]: entry } }, null, 2);
}

/** 保存编辑时把仍为掩码的字段还原为原值；新出现的字段若没有旧值则拒绝。 */
function restoreMcpText(oldText: string, newText: string, fallbackName: string): string {
    const before = normalizeMcp(oldText, fallbackName).entry;
    const parsed = normalizeMcp(newText, fallbackName);
    const after = parsed.entry;
    if (typeof before.url === "string" && typeof after.url === "string" && after.url.includes(MASK)) {
        const oldQuery = queryValues(before.url);
        after.url = after.url.replace(QUERY, (match, key: string, value: string) => {
            if (value !== MASK) return match;
            const old = oldQuery.get(key.slice(1));
            if (old === undefined) throw new Error("缺少对应的敏感字段，请填写新值");
            return key + "=" + old;
        });
    }
    for (const field of ["env", "headers"] as const) {
        const oldMap = before[field];
        const newMap = after[field];
        if (!isPlain(oldMap) || !isPlain(newMap)) continue;
        for (const key of Object.keys(newMap)) {
            if (newMap[key] !== MASK) continue;
            if (!(key in oldMap)) throw new Error("缺少对应的敏感字段，请填写新值");
            newMap[key] = oldMap[key];
        }
    }
    return JSON.stringify({ mcpServers: { [parsed.name]: after } }, null, 2);
}

/** 列表里只展示不含密钥的摘要：HTTP 只到 host，本地命令只显示可执行文件名与参数个数。 */
function mcpSummary(text: string, fallbackName: string): string {
    try {
        const { entry } = normalizeMcp(text, fallbackName);
        if (typeof entry.url === "string") return "HTTP · " + new URL(entry.url).host;
        const command = String(entry.command || "");
        const base = command.split(/[\\/]/).filter(Boolean).pop() || command;
        const count = Array.isArray(entry.args) ? entry.args.length : 0;
        return "本地命令 · " + base + (count ? "（" + count + " 个参数）" : "");
    } catch { return "配置无效"; }
}

/** 记忆素材正文是 JSON：{ category: background|fictional|shared, content: "..." }。 */
function normalizeMemory(text: string): { category: MemoryCategory; content: string } {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new Error("记忆素材不是合法 JSON"); }
    if (!isPlain(raw)) throw new Error("记忆素材必须是 JSON 对象");
    if (Object.keys(raw).some(key => key !== "category" && key !== "content"))
        throw new Error("记忆素材只支持 category 和 content 字段");
    const category = raw.category;
    if (category !== "background" && category !== "fictional" && category !== "shared")
        throw new Error("记忆素材类别需为 background、fictional 或 shared");
    const content = raw.content;
    if (typeof content !== "string" || !content.trim() || content.includes("\0") || content.length > 20000)
        throw new Error("记忆素材正文为空、格式无效或过长");
    return { category, content };
}

function memorySummary(text: string): string {
    try { return MEMORY_SUMMARY[normalizeMemory(text).category]; } catch { return "配置无效"; }
}

function read(home: string): Copy[] {
    const file = filename(home);
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data) || data.some(row => !row || typeof row.text !== "string" ||
        typeof row.id !== "string" || !Array.isArray(row.requires))) throw new Error("资源库格式无效");
    return data;
}

function validate(kind: ResourceKind, text: string) {
    if (typeof text !== "string" || !text.trim() || text.includes("\0") ||
        Buffer.byteLength(text) > 262144 || (kind === "persona" && text.length > 20000))
        throw new Error("资源为空、格式无效或过长");
    if (kind === "skill") {
        try { parseSkillMarkdown(text); } catch { throw new Error("请检查 SKILL.md 的名称、描述和正文"); }
    }
    if (kind === "mcp") normalizeMcp(text, "mcp");
    if (kind === "memory") normalizeMemory(text);
}

export function importedSkills(home: string) {
    try {
        return read(home).flatMap(row => {
            if (row.enabled !== true || row.kind !== "skill") return [];
            try {
                const parsed = parseSkillMarkdown(row.text);
                parsed.meta.name = "import-" + row.id;
                return [parsed];
            } catch { return []; }
        });
    } catch { return []; }
}

/**
 * 已启用的导入 MCP 副本 → 运行时配置。仅主人显式启用且校验通过的副本才会返回。
 * id 固定为 import-<副本 UUID>，与 mcp.json 中的原生条目分开；重名时给显示名加后缀。
 */
export function importedMcpServers(home: string, takenNames: string[] = []): ImportedMcp[] {
    let rows: Copy[];
    try { rows = read(home); } catch { return []; }
    const used = new Set(takenNames.map(name => String(name || "").trim()).filter(Boolean));
    const list: ImportedMcp[] = [];
    for (const row of rows) {
        if (row.enabled !== true || row.kind !== "mcp") continue;
        try {
            const parsed = normalizeMcp(row.text, row.title || "mcp");
            const base = (String(row.title || parsed.name || "MCP").trim().slice(0, 60)) || "MCP";
            let name = base;
            if (used.has(name)) {
                name = base + " · 导入";
                for (let i = 2; used.has(name); i++) name = base + " · 导入 " + i;
            }
            used.add(name);
            const cfg: ImportedMcp = {
                id: "import-" + row.id,
                name,
                transport: typeof parsed.entry.url === "string" ? "http" : "stdio",
                enabled: true,
            };
            for (const key of ["url", "headers", "command", "args", "env", "cwd"]) {
                if (parsed.entry[key] !== undefined) cfg[key] = parsed.entry[key];
            }
            list.push(cfg);
        } catch { continue; }
    }
    return list;
}

/**
 * 已启用的导入记忆素材。只返回副本里的内容；不读取、不写入 memories 表。
 * 隐私闸门（真实共同记忆仅主人私聊可见）由记忆引擎注入时执行。
 */
export function importedMemories(home: string): ImportedMemory[] {
    let rows: Copy[];
    try { rows = read(home); } catch { return []; }
    const list: ImportedMemory[] = [];
    for (const row of rows) {
        if (row.enabled !== true || row.kind !== "memory") continue;
        try {
            list.push({
                id: row.id, key: row.key, title: row.title, version: row.version,
                ...normalizeMemory(row.text),
            });
        } catch { continue; }
    }
    return list;
}

function source(packs: Pack[], key: string) {
    const [packId, , id] = key.split("/");
    const matches = packs.filter(p => !p.error && p.manifest.id === packId);
    if (matches.length !== 1) throw new Error("来源包缺失或 ID 重复");
    const { manifest, dir } = matches[0];
    const resource = manifest.contributions.find(c => c.type === "resource" && c.id === id);
    if (resource?.type !== "resource" || key !== packId + "/resource/" + id) throw new Error("资源声明不存在");
    let file = dir;
    for (const part of resource.file.split("/")) {
        file = path.join(file, part);
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error("资源路径不可用");
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 262144 || stat.nlink !== 1) throw new Error("仅支持独立的 256 KiB 以内文本文件");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
    validate(resource.kind, text);
    return { key, kind: resource.kind, title: resource.title, version: manifest.version, text,
        original: digest(text), requires: resource.requires.map(dep => packId + "/resource/" + dep) };
}

export function manageResources(root: string, packs: Pack[], input: Input) {
    const home = path.dirname(root);
    const file = filename(home);
    const { action, id, key, text, revision, allowRun } = input;
    const write = !["list", "view", "template"].includes(action);
    const lock = file + ".lock";
    const handle = write ? fs.openSync(lock, "wx", 0o600) : undefined;
    try {
        const rows = read(home);
        const row = rows.find(item => item.id === id);
        const current = digest(JSON.stringify(rows));
        if (action === "template" && (!row?.enabled || row.kind !== "persona")) throw new Error("模板未启用");
        if ((action === "view" || action === "template") && row) {
            const body = action === "view" && row.kind === "mcp"
                ? maskedMcpText(row.text, row.title || "mcp") : row.text;
            return { text: body, revision: current };
        }
        if (write && revision !== current) throw new Error("资源库已变更，请刷新后重试");
        if (action === "import" && key) {
            if (rows.some(item => item.key === key)) throw new Error("已导入，请选择更新或复制");
            rows.push({ ...source(packs, key), id: randomUUID(), enabled: false });
        } else if (action !== "list") {
            if (!row) throw new Error("找不到导入副本");
            switch (action) {
                case "update": {
                    if (digest(row.text) !== row.original) throw new Error("本地已修改，请另存来源新版");
                    const next = source(packs, row.key);
                    if (next.kind !== row.kind) throw new Error("来源资源类型已改变");
                    Object.assign(row, next, { enabled: false });
                    break;
                }
                case "fresh":
                    rows.push({ ...source(packs, row.key), id: randomUUID(), enabled: false });
                    break;
                case "copy":
                    rows.push({ ...row, id: randomUUID(), enabled: false, title: row.title + "（副本）" });
                    break;
                case "edit": {
                    if (typeof text !== "string") throw new Error("缺少正文");
                    const nextText = row.kind === "mcp" ? restoreMcpText(row.text, text, row.title || "mcp") : text;
                    validate(row.kind, nextText);
                    row.text = nextText;
                    row.enabled = false;
                    break;
                }
                case "enable":
                    if (row.kind === "mcp" && allowRun !== true)
                        throw new Error("启用 MCP 需要主人确认运行本地命令或连接远程服务");
                    validate(row.kind, row.text);
                    row.enabled = true;
                    if (row.kind === "event" || row.kind === "behavior") activeRules(rows);
                    break;
                case "disable": row.enabled = false; break;
                case "remove": rows.splice(rows.indexOf(row), 1); break;
                default: throw new Error("不支持的资源操作");
            }
        }
        if (write) {
            for (const item of rows) {
                if (item.enabled && item.requires.some(dep => !rows.some(r => r.key === dep && r.enabled)))
                    throw new Error("请先启用依赖，或先停用依赖此资源的副本");
            }
            const tmp = file + "." + randomUUID();
            try {
                fs.writeFileSync(tmp, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
                fs.renameSync(tmp, file);
            } finally { fs.rmSync(tmp, { force: true }); }
        }
        return { revision: digest(JSON.stringify(rows)), rows: rows.map(({ text: body, original, ...item }) => {
            const matches = packs.filter(p => !p.error && p.manifest.id === item.key.split("/")[0]);
            const pack = matches.length === 1 ? matches[0].manifest : undefined;
            const available = pack?.contributions.some(c => c.type === "resource" && c.id === item.key.split("/")[2] && c.kind === item.kind);
            return { ...item, modified: digest(body) !== original, sourceVersion: available ? pack?.version : null,
                ...(item.kind === "mcp" ? { summary: mcpSummary(body, item.title || "mcp") }
                    : item.kind === "memory" ? { summary: memorySummary(body) } : {}) };
        }) };
    } finally {
        if (handle !== undefined) { fs.closeSync(handle); fs.unlinkSync(lock); }
    }
}

const styles = new Map([
    ["listen", "多倾听，给主人留出表达空间"],
    ["comfort", "温和回应，不急于给建议"],
    ["brief", "尽量简短，不追问"],
    ["share", "可以分享与当前话题相关的小趣事"],
]);

function activeRules(rows: Copy[]) {
    const slots = new Map<string, { row: Copy; guidance: string }>();
    for (const row of rows) {
        if (!row.enabled || (row.kind !== "event" && row.kind !== "behavior")) continue;
        const event = row.kind === "event";
        const invalid = new Error(event ? "事件需指定有效 signal 和 style" : "行为需指定 hours（0 到 23 的整数数组）和 style");
        let rule;
        try { rule = JSON.parse(row.text); } catch { throw invalid; }
        const guidance = styles.get(rule?.style);
        if (!guidance || Object.keys(rule).length !== 2) throw invalid;
        const { signal, hours } = rule;
        if (event) {
            if (typeof signal !== "string" || !/^(?:(?:leaf|host|speech\.tts|speech\.stt|bili\.explore):(?:up|down)|social\.(?:request|friend|poke|recall|group))$/.test(signal)) throw invalid;
        } else if (!Array.isArray(hours) || !hours.length || hours.length > 24 ||
            hours.some(h => !Number.isInteger(h) || h < 0 || h > 23)) throw invalid;
        for (const key of event ? [signal] : hours.map((h: number) => "hour:" + h)) {
            const existing = slots.get(key);
            if (existing) throw new Error(key + " 与已启用规则冲突：" + existing.row.title);
            slots.set(key, { row, guidance });
        }
    }
    return slots;
}

export function resourceHints(home: string, clock = Date.now) {
    function match(signal: string | undefined, now: number) {
        try { return activeRules(read(home)).get(signal ?? "hour:" + new Date(now).getHours()); }
        catch { return undefined; }
    }
    return (signal: string | undefined, now: number) => {
        const hit = match(signal, now);
        if (!hit) return;
        return {
            prompt: "\n主人启用的表达偏好：" + hit.guidance + "。尊重当前意愿，仍可选择 SKIP。",
            consume: () => {
                const current = match(signal, clock());
                return current?.row.id === hit.row.id && current?.row.text === hit.row.text;
            },
        };
    };
}
