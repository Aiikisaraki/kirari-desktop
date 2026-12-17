import { checkBindings, hasChannel, ChannelBridge, EXTENSION_METHODS, inspectResources } from "./protocol";
import { environment } from "../environment";
import fs from "node:fs";
import path from "node:path";
// electron/extensions/host.ts
//
// 扩展宿主：发现 → 加载 → 注册贡献 → 卸载。主程序只和这个类打交道。
//
// 边界感（决定了它故意不做什么）：
//   · 不解释任何业务贡献。service 交给 ServiceRegistry，capability 交给回调
//     （由 capabilities/registry 注册成模型工具），settings/channel 由各自的消费方取。
//   · 不做持久化决策：哪些包被启用属于上层设置，这里只认"现在该跑哪些"。
//   · 一个包坏掉不影响其它包，更不影响主程序启动。

import { ALLOWED_PERMISSIONS, discoverExtensions, type DiscoveredExtension } from "./manifest";
import { ExtensionRuntime, type RemoteCapability } from "./runtime";
import { ServiceRegistry } from "./services";
import type { Contribution, ExtensionManifest, HostHello } from "./types";
import {
    normalizeSettingsSchema,
    validateSettingsValues,
    type SettingsField,
    type SettingsValues,
} from "./settingsSchema";

export type SettingsRow = {
    packId: string;
    packName: string;
    packVersion: string;
    id: string;
    title: string;
    description?: string;
    fields: SettingsField[];
    values: SettingsValues;
    error?: string;
    active: boolean;
};

type SettingsStore = Record<string, Record<string, Record<string, unknown>>>;

function readSettingsFile(rootDir: string): SettingsStore {
    const file = path.join(rootDir, "settings.json");
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
        for (const [packId, settings] of Object.entries(raw)) {
            if (!packId || !settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
            for (const [id, values] of Object.entries(settings)) {
                if (!id || !values || typeof values !== "object" || Array.isArray(values)) throw new Error();
            }
        }
        return raw as SettingsStore;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw new Error("settings.json 无法读取或格式错误，请先修复设置文件");
    }
}

/** 能力回调：把扩展包贡献的工具交给宿主注册（由调用方决定注册到哪）。 */
export type CapabilityRegistrar = (
    packId: string,
    capability: RemoteCapability,
    invoke: (name: string, args: unknown) => Promise<unknown>,
) => void;

export interface ExtensionHostOptions {
    /** 扩展包根目录（userData 下；程序目录只读，不能放） */
    rootDir: string;
    userDataDir?: string;
    hostVersion: string;
    locale?: string;
    onCapabilities?: CapabilityRegistrar;
    onRemoveCapabilities?: (packId: string) => void;
    /** 单个包失败不抛出，只记录；这个回调让上层能显示状态 */
    onError?: (packId: string, message: string) => void;
}

export interface ExtensionStatus {
    packId: string;
    name: string;
    version: string;
    dir: string;
    running: boolean;
    idle?: boolean;
    error: string;
    contributions: Contribution[];
    permissions: string[];
}

class PermissionError extends Error {}

function readGrants(rootDir: string) {
    const grants = new Map<string, string[]>();
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(rootDir, "grants.json"), "utf8").replace(/^\uFEFF/, ""));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
        for (const [id, list] of Object.entries(raw)) {
            if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(id) || !Array.isArray(list) ||
                list.some(permission => !ALLOWED_PERMISSIONS.includes(permission))) throw new Error();
            grants.set(id, list);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PermissionError("grants.json 无法读取或格式错误，请修复授权配置");
    }
    return grants;
}

function missingPermissions(manifest: ExtensionManifest, rootDir: string) {
    const required = manifest.permissions || [];
    if (!required.length) return [];
    const granted = readGrants(rootDir).get(manifest.id) || [];
    return required.filter(permission => !granted.includes(permission));
}

export class ExtensionHost {
    /** 服务注册表：没有包时是空的，get() 恒为 null */
    readonly services = new ServiceRegistry();

    private readonly opts: ExtensionHostOptions;
    private readonly runtimes = new Map<string, ExtensionRuntime>();
    private disposed = false;
    private readonly changing = new Set<string>();
    readonly changes = environment;
    readonly startupIssues: string[] = [];

    constructor(opts: ExtensionHostOptions) {
        this.opts = opts;
    }

    /** 扫描磁盘上的扩展包（不启动）。 */
    async scan(): Promise<DiscoveredExtension[]> {
        return discoverExtensions(this.opts.rootDir);
    }

    /** 启动全部可用的包（单个失败不影响其它）。 */
    async startAll(target?: string, restart = false): Promise<ExtensionStatus[]> {
        const found = await this.scan();
        if (!target) this.startupIssues.length = 0;
        if (target && found.filter(item => !item.error && item.manifest.id === target).length !== 1) {
            throw new Error("扩展不存在或 ID 重复");
        }
        const issues: string[] = target ? [] : this.startupIssues;
        let preferences: Map<string, string>;
        try {
            preferences = this.readPreferences();
        } catch {
            if (target) throw new Error("请检查 providers.json");
            issues.push("providers.json 无法读取或格式错误，已暂停启动扩展，请修复配置");
            return this.status();
        }
        const blocked = new Set<DiscoveredExtension>();
        const providers = new Map<string, DiscoveredExtension>();
        for (const item of found) {
            const id = item.manifest.id;
            const label = JSON.stringify(String(id).slice(0, 64));
            if (item.error) {
                issues.push(label + " 清单无效，请检查 manifest.json 和 API 版本");
            } else {
                if (!fs.existsSync(path.join(item.dir, item.manifest.engine.command))) {
                    blocked.add(item);
                    issues.push(label + " 缺少入口文件，请检查安装包");
                    continue;
                }
                const keys = ["pack/" + id];
                for (const c of item.manifest.contributions) {
                    if (c.type !== "service" && c.type !== "capability") continue;
                    const key = c.type + "/" + c.id;
                    const selected = preferences.get(key);
                    if (selected && selected !== id) {
                        // 进程按整包启动，不能只禁用包内的某一项贡献。
                        blocked.add(item);
                        continue;
                    }
                    keys.push(key);
                }
                for (const key of keys) {
                    const previous = providers.get(key);
                    if (previous) {
                        blocked.add(previous);
                        blocked.add(item);
                        const reason = key.startsWith("pack/") ? "扩展 ID 重复" : "重复声明 " + JSON.stringify(key.slice(0, 96));
                        issues.push(JSON.stringify(previous.manifest.id) + " 与 " + label + " " + reason + "，已阻止启动");
                    } else {
                        providers.set(key, item);
                    }
                }
            }
        }
        for (const [key, selected] of preferences) {
            const provider = providers.get(key);
            if (!provider || blocked.has(provider)) {
                issues.push(key + " 指定的扩展 " + selected + " 不可用，已禁止自动替代");
            }
        }
        for (const item of found) {
            if (target && item.manifest.id !== target) continue;
            if (blocked.has(item)) {
                if (target) throw new Error("请先解决扩展冲突或检查入口文件");
                continue;
            }
            if (target && restart && !item.error) {
                if (missingPermissions(item.manifest, this.opts.rootDir).length) throw new Error("授权不足，无法重启");
                await this.stopPack(target);
            }
            const label = JSON.stringify(String(item.manifest.id).slice(0, 64));
            if (item.error) {
                this.opts.onError?.(item.manifest.id, item.error);
                continue;
            }
            try {
                await this.startPack(item, !!target && !restart);
            } catch (err) {
                const issue = err instanceof PermissionError ? err.message : "启动或注册失败，请检查运行环境和宿主日志";
                issues.push(label + " " + issue);
                this.opts.onError?.(
                    item.manifest.id,
                    err instanceof Error ? err.message : String(err),
                );
            }
        }
        return this.status();
    }

    async controlPack(id: string, action: string) {
        if (typeof id !== "string" || !id || !["start", "stop", "restart"].includes(action)) {
            throw new Error("无效的扩展操作");
        }
        if (this.changing.has(id)) throw new Error("扩展正在切换，请稍后重试");
        this.changing.add(id);
        try {
            const active = this.runtimes.has(id);
            if (action === "start" ? active : !active) throw new Error("状态已变化，请刷新");
            if (action === "stop") {
                await this.stopPack(id);
                return;
            }
            await this.startAll(id, action === "restart");
            if (!this.runtimes.has(id)) throw new Error("启动失败，请检查授权、服务占用和宿主日志");
        } finally {
            this.changing.delete(id);
        }
    }

    async diagnose() {
        const report = await this.inventory();
        const services = await checkBindings(report.services, id => this.runtimes.get(id)?.healthProbe);
        return { ...report, services };
    }

    async inventory() {
        const found = await this.scan();
        const live = this.status();
        let choices: Map<string, string> | undefined;
        try { choices = this.readPreferences(); } catch { /* 保留运行状态，标记配置不可读 */ }
        const claims = new Map<string, number>();
        for (const item of found) {
            if (item.error || !fs.existsSync(path.join(item.dir, item.manifest.engine.command))) continue;
            for (const c of item.manifest.contributions) {
                if (c.type !== "service" && c.type !== "capability") continue;
                const key = c.type + "/" + c.id;
                claims.set(key, (claims.get(key) || 0) + 1);
            }
        }
        const packs = found.map(({ manifest, dir, error }) => {
            const { id, name, version, contributions = [] } = manifest;
            const duplicate = found.filter(item => !item.error && item.manifest.id === id).length > 1;
            const resources = error ? [] : inspectResources(manifest, duplicate, file => {
                try {
                    let current = dir;
                    for (const part of file.split("/")) {
                        current = path.join(current, part);
                        if (fs.lstatSync(current).isSymbolicLink()) return false;
                    }
                    return fs.statSync(current).isFile();
                } catch { return false; }
            });
            const keys = contributions.map(c => c.type + "/" + c.id);
            const active = live.find(p => p.packId === id && p.dir === dir);
            const reasons: string[] = [];
            if (error) reasons.push("清单无效");
            else {
                if (!fs.existsSync(path.join(dir, manifest.engine.command))) reasons.push("缺少入口文件");
                if (duplicate) reasons.push("扩展 ID 重复");
                try {
                    const missing = missingPermissions(manifest, this.opts.rootDir);
                    if (missing.length) reasons.push("缺少授权 " + missing.join(", "));
                    if (!choices) throw new Error("Invalid preferences");
                    for (const key of keys) {
                        const selected = choices.get(key);
                        if (selected && selected !== id) reasons.push(key + " 已指定 " + selected);
                        if (!selected && (claims.get(key) || 0) > 1) reasons.push(key + " 声明冲突，请选择提供者");
                    }
                } catch {
                    reasons.push("请检查授权和提供者配置");
                }
            }
            const state = !active ? "未启动" : active.error ? (this.runtimes.get(id)?.recovery.status || "异常") : active.idle ? "休眠" :
                active.running ? "运行中" : "未运行";
            return { id, name, version: error ? undefined : version, keys, resources, state, reasons, active: !!active };
        });
        // 以实际服务注册为准，配置变更或磁盘文件移除后旧进程可能仍在运行。
        const bindings = new Map(this.services.list().map(item => ["service/" + item.id, item.packId] as const));
        const keys = new Set([...bindings.keys(), ...packs.flatMap(pack => pack.keys), ...(choices?.keys() ?? [])]);
        const services = [...keys].filter(key => /^service\/[a-z0-9._-]+$/.test(key)).sort().map(key => {
            const selected = choices?.get(key) ?? null;
            const provider = bindings.get(key) ?? null;
            const active = live.find(item => item.packId === provider);
            const state = !provider ? "unbound" : !active ? "unknown" : active.error ? "error" :
                active.idle ? "idle" : active.running ? "running" : "stopped";
            const candidates = packs.filter(pack => pack.keys.includes(key) && (!selected || pack.id === selected));
            const reasons = new Set<string>();
            const recovery = provider && this.runtimes.get(provider)?.recovery.status;
            if (recovery) reasons.add(recovery);
            if (!choices) reasons.add("提供者配置不可读");
            if (selected && !candidates.length) reasons.add("未发现指定提供者的服务声明");
            if (provider && selected && provider !== selected) reasons.add("当前绑定与指定提供者不一致");
            if (!provider) {
                for (const pack of candidates) for (const reason of pack.reasons) reasons.add(reason);
                if (!reasons.size) reasons.add("尚未绑定，请检查扩展启动状态");
            } else if (!packs.some(pack => pack.active && pack.id === provider && pack.keys.includes(key))) {
                reasons.add("当前绑定与磁盘清单不一致");
            }
            return { key, selected, provider, state, reasons: [...reasons] };
        });
        return { packs, services, issues: this.startupIssues };
    }

    private readPreferences() {
        const preferences = new Map<string, string>();
        const file = path.join(this.opts.rootDir, "providers.json");
        try {
            const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid preferences");
            for (const [key, value] of Object.entries(raw)) {
                if (!/^(service|capability)\/[a-z0-9._-]+$/.test(key) ||
                        typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(value)) {
                    throw new Error("Invalid provider");
                }
                preferences.set(key, value);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw new Error("无法读取 providers.json，请检查文件格式和权限");
            }
        }
        return preferences;
    }

    async providerChoices() {
        const found = await this.scan();
        const choices = new Map<string, Set<string>>();
        const preferences = this.readPreferences();
        const seen = new Set<string>();
        const duplicates = new Set<string>();
        for (const { manifest, error } of found) {
            if (error) continue;
            if (seen.has(manifest.id)) duplicates.add(manifest.id);
            seen.add(manifest.id);
        }
        for (const { manifest, dir, error } of found) {
            if (error || duplicates.has(manifest.id) || !fs.existsSync(path.join(dir, manifest.engine.command))) continue;
            for (const c of manifest.contributions) {
                if (c.type !== "service" && c.type !== "capability") continue;
                const key = c.type + "/" + c.id;
                if (!choices.has(key)) choices.set(key, new Set());
                choices.get(key)!.add(manifest.id);
            }
        }
        for (const key of preferences.keys()) if (!choices.has(key)) choices.set(key, new Set());
        return Array.from(choices, ([key, ids]) => ({
            key, candidates: [...ids].sort(), selected: preferences.get(key) || "",
        }));
    }

    async chooseProvider(key: string, id: string) {
        const row = (await this.providerChoices()).find(item => item.key === key);
        if (!row || typeof id !== "string" || (id && !row.candidates.includes(id))) {
            throw new Error("提供者已变化，请重新打开设置");
        }
        const preferences = this.readPreferences();
        if (id) preferences.set(key, id);
        else preferences.delete(key);
        this.writeConfig("providers.json", Object.fromEntries(preferences));
    }

    async permissionChoices() {
        const grants = readGrants(this.opts.rootDir);
        const packs = (await this.scan()).filter(item => !item.error);
        // 卸载或重复 ID 时仍可撤销历史授权，不能新增。
        const ids = new Set([...grants.keys(), ...packs.map(item => item.manifest.id)]);
        return [...ids].flatMap(id => {
            const matching = packs.filter(item => item.manifest.id === id);
            const permissions = matching.length === 1 ? matching[0].manifest.permissions || [] : [];
            const granted = grants.get(id) || [];
            return [...new Set([...permissions, ...granted])].map(permission => ({
                id, permission, granted: granted.includes(permission),
                requested: permissions.some(p => p === permission),
            }));
        });
    }

    async setPermission(id: string, permission: string, allow: boolean) {
        const rows = await this.permissionChoices();
        if (typeof allow !== "boolean" || !rows.some(row => row.id === id &&
            row.permission === permission && (!allow || row.requested))) throw new Error("无效的扩展权限");
        const grants = readGrants(this.opts.rootDir);
        const next = new Set(grants.get(id));
        if (allow) next.add(permission);
        else next.delete(permission);
        if (next.size) grants.set(id, [...next]);
        else grants.delete(id);
        this.writeConfig("grants.json", Object.fromEntries(grants));
        if (!allow && this.runtimes.get(id)?.manifest.permissions?.some(p => p === permission)) {
            this.startupIssues.push(JSON.stringify(id) + " 已撤销授权 " + permission + "，扩展已停用");
            await this.stopPack(id);
        }
    }

    /** 通用插件设置：按清单里的 settings 贡献返回字段定义、当前值与错误。 */
    async settingsChoices(): Promise<{ rows: SettingsRow[]; issues: string[] }> {
        const found = await this.scan();
        const issues: string[] = [];
        let store: SettingsStore = {};
        let storeError = "";
        try {
            store = readSettingsFile(this.opts.rootDir);
        } catch (error) {
            storeError = error instanceof Error ? error.message : "settings.json 无法读取";
            issues.push(storeError);
        }
        const counts = new Map<string, number>();
        for (const item of found) {
            if (item.error) continue;
            counts.set(item.manifest.id, (counts.get(item.manifest.id) || 0) + 1);
        }
        const rows: SettingsRow[] = [];
        for (const item of found) {
            if (item.error) continue;
            const { manifest } = item;
            const duplicate = (counts.get(manifest.id) || 0) > 1;
            for (const c of manifest.contributions) {
                if (c.type !== "settings") continue;
                let fields: SettingsField[] = [];
                let values: SettingsValues = {};
                let error = "";
                if (duplicate) error = "扩展 ID 重复，设置不生效";
                else if (!c.schema) error = "扩展未声明设置结构";
                else {
                    try {
                        const schema = normalizeSettingsSchema(c.schema);
                        fields = schema.fields;
                        if (storeError) error = storeError;
                        else {
                            try {
                                values = validateSettingsValues(schema, store[manifest.id]?.[c.id] ?? {}, { partial: true });
                            } catch {
                                error = "已保存的设置与当前声明不符，请重新填写并保存";
                                values = validateSettingsValues(schema, {}, { partial: true });
                            }
                        }
                    } catch (e) {
                        error = e instanceof Error ? e.message : "设置声明无效";
                    }
                }
                rows.push({
                    packId: manifest.id,
                    packName: manifest.name,
                    packVersion: manifest.version,
                    id: c.id,
                    title: c.title,
                    description: c.description,
                    fields,
                    values,
                    ...(error ? { error } : {}),
                    active: this.runtimes.has(manifest.id),
                });
            }
        }
        return { rows, issues };
    }

    /** 校验并保存某项插件设置；只在校验通过后落盘并通知运行中的扩展进程。 */
    async setSettings(packId: string, id: string, values: unknown): Promise<SettingsValues> {
        const found = (await this.scan()).filter(item => !item.error && item.manifest.id === packId);
        if (found.length !== 1) throw new Error("扩展不存在或 ID 重复");
        const contribution = found[0].manifest.contributions.find(c => c.type === "settings" && c.id === id);
        if (!contribution || contribution.type !== "settings") throw new Error("找不到插件设置声明");
        if (!contribution.schema) throw new Error("扩展未声明设置结构");
        const schema = normalizeSettingsSchema(contribution.schema);
        const clean = validateSettingsValues(schema, values);
        const store = readSettingsFile(this.opts.rootDir);
        store[packId] = store[packId] || {};
        store[packId][id] = clean;
        this.writeConfig("settings.json", store);
        this.runtimes.get(packId)?.notifySettingsChanged(id, clean);
        return clean;
    }

    private writeConfig(name: "providers.json" | "grants.json" | "settings.json", data: object) {
        const file = path.join(this.opts.rootDir, name);
        const temp = file + "." + process.pid + "." + Date.now();
        fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
        try {
            fs.renameSync(temp, file);
        } finally {
            fs.rmSync(temp, { force: true });
        }
    }

    async startPack(item: DiscoveredExtension, announce = false): Promise<void> {
        if (this.disposed) throw new Error("扩展宿主已关闭");
        const id = item.manifest.id;
        if (this.runtimes.has(id)) return;
        const missing = missingPermissions(item.manifest, this.opts.rootDir);
        if (missing.length) throw new PermissionError("缺少授权 " + missing.join(", "));

        const hello: HostHello = {
            apiVersion: item.manifest.apiVersion,
            hostName: "kirari-desktop",
            hostVersion: this.opts.hostVersion,
            userDataDir: this.opts.userDataDir,
            locale: this.opts.locale,
        };
        try {
            const store = readSettingsFile(this.opts.rootDir);
            const settings: Record<string, Record<string, unknown>> = {};
            for (const c of item.manifest.contributions) {
                if (c.type !== "settings" || !c.schema) continue;
                try {
                    settings[c.id] = validateSettingsValues(
                        normalizeSettingsSchema(c.schema), store[id]?.[c.id] ?? {}, { partial: true },
                    );
                } catch { /* 声明或旧值无效时不阻断启动，设置页会提示 */ }
            }
            if (Object.keys(settings).length) hello.settings = settings;
        } catch { /* settings.json 损坏不影响扩展启动 */ }
        const onHealth = (failed: boolean) => {
            if (this.runtimes.get(id) !== runtime) return;
            for (const c of item.manifest.contributions) {
                if (c.type === "service" && this.services.has(c.id)) this.changes.update(c.id, failed);
            }
        };
        let bridge: ChannelBridge | undefined;
        const runtime = new ExtensionRuntime(item, { hello, onHealth, onEvent: evt => {
            const client = runtime.channelClient();
            const current = () => this.runtimes.get(id) === runtime && runtime.channelClient() === client && !client?.isClosed;
            if (!client || !current() || evt.type !== "channel.message") return;
            void bridge?.receive(evt.payload, async msg => {
                const manager = await import("../adapter/adapter-manager");
                return current() ? manager.respondToChannel(msg) : undefined;
            }, async payload => current() ? client.request(EXTENSION_METHODS.channelReply, payload, 15000) : undefined)
                .catch(() => console.warn("[ext] 协议端消息处理失败", id));
        } });
        this.runtimes.set(id, runtime);

        try {
            await runtime.ensureStarted();
            if (this.runtimes.get(id) !== runtime) return;
            // 等待工具清单时可能已停用或重载，旧实例不得再注册贡献。
            const caps = this.opts.onCapabilities && runtime.contributionsOf("capability").length
                ? await runtime.listCapabilities() : [];
            if (this.runtimes.get(id) !== runtime) return;

            // 注册服务贡献
            for (const c of item.manifest.contributions) {
                if (c.type !== "service") continue;
                if (this.services.list().some(service => service.id === c.id)) throw new Error("Service already registered: " + c.id);
                this.services.register({ id: c.id, title: c.title, packId: id }, runtime);
            }

            if (announce) onHealth(false);
            for (const cap of caps) {
                this.opts.onCapabilities?.(id, cap, (name, args) => runtime.callCapability(name, args));
            }
            runtime.recovery.enable(async () => {
                const report = await this.inventory();
                const found = (await this.scan()).filter(pack => !pack.error && pack.manifest.id === id);
                if (this.runtimes.get(id) !== runtime || this.disposed || found.length !== 1 ||
                    found[0].dir !== item.dir || JSON.stringify(found[0].manifest) !== JSON.stringify(item.manifest) ||
                    !report.packs.some(pack => pack.id === id && !pack.reasons.length) ||
                    missingPermissions(item.manifest, this.opts.rootDir).length) throw new Error("恢复条件已变化");
                await runtime.ensureStarted(true);
            });
            if (hasChannel(item.manifest)) {
                bridge = new ChannelBridge(item.manifest);
                runtime.channelClient()?.notify(EXTENSION_METHODS.channelReady, {});
            }
        } catch (error) {
            if (this.runtimes.get(id) === runtime) await this.stopPack(id);
            throw error;
        }
    }

    async stopPack(packId: string): Promise<void> {
        const runtime = this.runtimes.get(packId);
        if (!runtime) return;
        this.runtimes.delete(packId);
        for (const service of this.services.list()) {
            if (service.packId === packId) this.changes.clear(service.id);
        }
        this.services.unregisterPack(packId);
        this.opts.onRemoveCapabilities?.(packId);
        await runtime.dispose();
    }

    status(): ExtensionStatus[] {
        return [...this.runtimes.values()].map((rt) => ({
            packId: rt.packId,
            name: rt.manifest.name,
            version: rt.manifest.version,
            dir: rt.dir,
            running: rt.isRunning,
            idle: rt.idle,
            error: rt.error,
            contributions: rt.manifest.contributions,
            permissions: rt.manifest.permissions || [],
        }));
    }

    /** 列出清单（不启动），给设置页"已安装但未启用"用 */
    async installed(): Promise<ExtensionManifest[]> {
        return (await this.scan()).map((d) => d.manifest);
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        // 与单包停用一致，先注销服务，再关闭其进程。
        await Promise.allSettled([...this.runtimes.keys()].map((id) => this.stopPack(id)));
    }
}

// ── 进程内单例 ─────────────────────────────────────────────────────────────
// 主程序里已有太多地方通过模块级单例拿依赖（memory / db / capabilities 都是），
// 这里跟随同一约定：宿主启动后挂到单例上，消费方用 getExtensionHost() 取。
// 没启动（绝大多数情况：用户没装任何扩展包）时返回 null，消费方直接走原路径。

let currentHost: ExtensionHost | null = null;

export function setExtensionHost(host: ExtensionHost | null): void {
    currentHost = host;
}

export function getExtensionHost(): ExtensionHost | null {
    return currentHost;
}

/** 便捷取服务：宿主没起来时同样返回 null。 */
export function getService<T extends object>(id: string, conversationContext?: unknown): T | null {
    return currentHost ? currentHost.services.get<T>(id, conversationContext) : null;
}
