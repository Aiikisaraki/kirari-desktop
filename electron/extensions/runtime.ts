// electron/extensions/runtime.ts
//
// 一个扩展包 = 一个 sidecar 进程 + 一份清单。
// 这个类只干三件事：把进程拉起来、按通用动词转发调用、把它干净地收掉。
//
// 刻意不在这里做业务：它不认识 serviceId 的含义，也不知道 capability 干什么。
// 谁认识谁会去消费（services.ts / host.ts 的 onCapabilities 回调）。

import * as path from "path";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { monitorExtension, capabilitySignature, ExtensionRecovery, hasChannel, serviceProbe } from "./protocol";
import { validateHello, validateCapabilityList, EXTENSION_METHODS, type Contribution, type ExtensionManifest, type HostHello } from "./types";
import { JsonRpcClient } from "./jsonrpc";
import type { DiscoveredExtension } from "./manifest";

/** 扩展包自己报上来的能力（含参数 schema），宿主据此注册成模型工具。 */
export interface RemoteCapability {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    /** 单次调用超时；不给就用包的默认值 */
    timeoutMs?: number;
}

export interface RuntimeEvent {
    type: string;
    payload?: unknown;
}

export interface RuntimeOptions {
    hello: HostHello;
    /** 拉起进程并完成握手的超时 */
    startTimeoutMs?: number;
    /** 事件回调（sidecar 主动上报） */
    onHealth?: (failed: boolean) => void;
    onEvent?: (evt: RuntimeEvent) => void;
}

const DEFAULT_START_TIMEOUT = 10000;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

export class ExtensionRuntime {
    private readonly discovered: DiscoveredExtension;
    private readonly opts: RuntimeOptions;
    private client: JsonRpcClient | null = null;
    readonly recovery = new ExtensionRecovery();
    private registeredTools?: string;
    private endMonitor?: () => void;
    private probe?: ReturnType<typeof serviceProbe>;
    get healthProbe() { return this.isRunning && !this.starting && !this.disposed ? this.probe : undefined; }
    private starting: Promise<void> | null = null;
    private idleTimer: NodeJS.Timeout | null = null;
    private disposed = false;
    idle = false;
    private lastError = "";

    constructor(discovered: DiscoveredExtension, opts: RuntimeOptions) {
        this.discovered = discovered;
        this.opts = opts;
    }

    get manifest(): ExtensionManifest {
        return this.discovered.manifest;
    }
    get packId(): string {
        return this.discovered.manifest.id;
    }
    get dir(): string {
        return this.discovered.dir;
    }
    get isRunning(): boolean {
        return !!this.client && !this.client.isClosed;
    }
    get error(): string {
        return this.lastError;
    }

    /** 该包申报的某类贡献 */
    contributionsOf(type: Contribution["type"]): Contribution[] {
        return this.manifest.contributions.filter((c) => c.type === type);
    }

    /** 拉起进程并握手（并发调用只会拉一次）。 */
    async ensureStarted(recovering = false): Promise<void> {
        if (this.disposed) throw new Error("扩展包已卸载");
        if (!recovering && this.recovery.status) throw new Error(this.recovery.status);
        if (this.starting) return this.starting;
        if (this.isRunning) return;
        this.starting = this.start().catch(error => {
            if (!this.disposed) {
                this.lastError = "startup failed";
                this.recovery.failed();
                this.opts.onHealth?.(true);
            }
            throw error;
        }).finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    private async start(): Promise<void> {
        const m = this.manifest;
        if (!m.engine.command) throw new Error("扩展包清单缺少 engine.command");

        const commandPath = path.join(this.dir, m.engine.command);
        const env: NodeJS.ProcessEnv = { ...process.env, ...(m.engine.env || {}) };

        // launch=host-node：用宿主自带的 Node 跑包里的 JS 入口。
        // 打包后 process.execPath 是应用自己的 exe，加 ELECTRON_RUN_AS_NODE=1
        // 就退化成纯 Node —— 扩展包不必自带运行时，安装包能小两个数量级。
        const isHostNode = (m.engine.launch ?? "binary") === "host-node";
        const child = (
            isHostNode
                ? spawn(process.execPath, [commandPath, ...(m.engine.args || [])], {
                      cwd: this.dir,
                      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
                      windowsHide: true,
                      stdio: "pipe",
                  })
                : spawn(commandPath, m.engine.args || [], {
                      cwd: this.dir,
                      env,
                      windowsHide: true,
                      stdio: "pipe",
                  })
        ) as ChildProcessWithoutNullStreams;

        const client = new JsonRpcClient(child, m.engine.requestTimeoutMs ?? 15000);
        client.onEvent((type, payload) => {
            try {
                if (this.client === client && !this.disposed) this.opts.onEvent?.({ type, payload });
            } catch (e) {
                console.warn("[ext] 事件回调异常：" + (e as Error).message);
            }
        });
        this.client = client;
        child.once("exit", () => {
            if (this.client === client && !this.disposed) {
                if (this.idleTimer) clearTimeout(this.idleTimer);
                this.endMonitor?.();
                this.lastError = "unexpected exit";
                this.recovery.failed();
                this.opts.onHealth?.(true);
            }
        });

        try {
            const reply = await client.request(
                EXTENSION_METHODS.hello,
                this.opts.hello,
                this.opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT,
            );
            validateHello(m, reply);
            if (this.registeredTools !== undefined) {
                const result = await client.request(EXTENSION_METHODS.capabilityList, null, 10000);
                if (capabilitySignature(validateCapabilityList(m, result)) !== this.registeredTools)
                    throw new Error("扩展工具接口已变化，请手动重启");
            }
            this.endMonitor?.();
            this.endMonitor = monitorExtension(reply, () => client.busy,
                () => client.request(EXTENSION_METHODS.ping, null, 5000),
                () => { if (this.client === client && !this.disposed) child.kill("SIGKILL"); });
            this.probe = serviceProbe(reply, (method, params, timeout) => client.request(method, params, timeout));
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            client.dispose();
            this.client = null;
            throw new Error("扩展包启动失败（" + m.id + "）：" + this.lastError);
        }
        if (this.disposed || this.client !== client || client.isClosed) throw new Error("扩展握手已取消");
        if (hasChannel(m) && this.lastError) client.notify(EXTENSION_METHODS.channelReady, {});
        this.recovery.started();
        this.idle = false;
        if (this.lastError) this.opts.onHealth?.(false);
        this.lastError = "";
        this.touch();
    }

    channelClient() { return this.starting ? null : this.client; }

    /**
     * 调用某个服务的方法。
     * 服务语义由宿主里的消费方解释，这里只保证"转发 + 超时 + 失败可读"。
     */
    async callService<T = unknown>(
        serviceId: string,
        method: string,
        params?: unknown,
        timeoutMs?: number,
    ): Promise<T> {
        const client = await this.ensureClient();
        this.touch();
        return client.request<T>(
            EXTENSION_METHODS.serviceCall,
            { serviceId, method, params: params ?? null },
            timeoutMs ?? this.manifest.engine.requestTimeoutMs,
        );
    }

    /** 调用某个能力（模型工具）。 */
    async callCapability<T = unknown>(name: string, args?: unknown, timeoutMs?: number): Promise<T> {
        const client = await this.ensureClient();
        this.touch();
        return client.request<T>(
            EXTENSION_METHODS.capabilityCall,
            { name, args: args ?? null },
            timeoutMs ?? this.manifest.engine.requestTimeoutMs,
        );
    }

    /** 拉取能力清单（含 schema），供宿主注册成模型工具。 */
    async listCapabilities(): Promise<RemoteCapability[]> {
        const client = await this.ensureClient();
        this.touch();
        const res = await client.request<{ capabilities?: RemoteCapability[] }>(
            EXTENSION_METHODS.capabilityList,
        );
        const tools = validateCapabilityList(this.manifest, res);
        this.registeredTools = capabilitySignature(tools);
        return tools;
    }

    /** 设置更新：只通知当前已启动的进程；休眠/未启动时下次握手会带上最新值。 */
    notifySettingsChanged(settingsId: string, values: unknown): void {
        // Idle sidecars restart with the saved hello. Do not restore an old online setting.
        if (values && typeof values === "object" && !Array.isArray(values)) {
            this.opts.hello.settings = { ...this.opts.hello.settings, [settingsId]: values as Record<string, unknown> };
        }
        try {
            this.client?.notify(EXTENSION_METHODS.settingsChanged, { settingsId, values });
        } catch { /* 进程已退出，忽略 */ }
    }

    /** 优雅退出：先请它自己收尾，再杀进程。 */
    async dispose(): Promise<void> {
        this.disposed = true;
        this.recovery.cancel();
        this.endMonitor?.();
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        const client = this.client;
        this.client = null;
        if (!client) return;
        try {
            await client.request(EXTENSION_METHODS.dispose, null, 1500);
        } catch {
            /* 它不收尾也只能硬关 */
        } finally {
            client.dispose();
        }
    }

    private async ensureClient(): Promise<JsonRpcClient> {
        await this.ensureStarted();
        if (!this.client) throw new Error("扩展包未就绪（" + this.packId + "）");
        return this.client;
    }

    /** 空闲回收：长时间不用就收掉进程，下次调用自动拉起。 */
    private touch(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (hasChannel(this.manifest)) return;
        const idle = this.manifest.engine.idleTimeoutMs ?? DEFAULT_IDLE_MS;
        this.idleTimer = setTimeout(() => {
            if (!this.isRunning) return;
            console.log("[ext] 空闲回收：" + this.packId);
            this.endMonitor?.();
            this.recovery.sleep();
            this.idle = true;
            this.client?.dispose();
            this.client = null;
        }, idle);
        this.idleTimer.unref?.();
    }
}
