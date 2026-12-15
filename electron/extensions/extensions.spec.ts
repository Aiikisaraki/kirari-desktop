// electron/extensions/extensions.spec.ts
//
// 扩展接口层的契约测试。重点守三件事：
//   1. manifest 是不可信输入 —— 越权路径必须被拒；
//   2. 没装扩展包时，所有消费点必须安全地拿到 null（这是"不影响主程序"的硬保证）；
//   3. 通用动词的转发形态稳定（service.call / capability.call 的参数形状），
//      否则第三方包会跟着漂。

import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseManifest, discoverExtensions, ExtensionManifestError } from "./manifest";
import { ServiceRegistry } from "./services";
import { buildVoiceOutgoing } from "./voiceOutgoing";
import { ExtensionHost, setExtensionHost, getService } from "./host";

function baseManifest(patch: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: "com.example.demo",
        name: "示例扩展",
        version: "1.0.0",
        apiVersion: 1,
        engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", command: "bin/server.cjs" },
        contributions: [{ type: "service", id: "speech.tts", title: "语音合成" }],
        ...patch,
    };
}

describe("扩展包 manifest 校验", () => {
    it("接受合法的通用清单", () => {
        const m = parseManifest(baseManifest());
        expect(m.id).toBe("com.example.demo");
        expect(m.contributions).toHaveLength(1);
        expect(m.contributions[0]).toMatchObject({ type: "service", id: "speech.tts" });
    });

    it("拒绝绝对路径与 .. 逃逸（否则等于允许 spawn 任意可执行文件）", () => {
        expect(() =>
            parseManifest(
                baseManifest({
                    engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", command: "/usr/bin/node" },
                }),
            ),
        ).toThrow(ExtensionManifestError);
        expect(() =>
            parseManifest(
                baseManifest({
                    engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", command: "../../evil.sh" },
                }),
            ),
        ).toThrow(ExtensionManifestError);
    });

    it("拒绝高于宿主 API 版本的包（明确报错而不是半死不活）", () => {
        expect(() => parseManifest(baseManifest({ apiVersion: 99 }))).toThrow(/只支持到 v1/);
    });

    it("不认识的贡献类型忽略，不因此拒绝整包", () => {
        const m = parseManifest(
            baseManifest({
                contributions: [
                    { type: "service", id: "speech.tts", title: "语音" },
                    { type: "future-thing", id: "x.y", title: "未来能力" },
                ],
            }),
        );
        expect(m.contributions).toHaveLength(1);
    });

    it("拒绝未知权限并过滤危险的 engine.env 键", () => {
        expect(() => parseManifest(baseManifest({ permissions: ["root-everything"] }))).toThrow();
        const m = parseManifest(
            baseManifest({
                permissions: ["network"],
                engine: {
                    runtime: "sidecar",
                    protocol: "jsonrpc-stdio@1",
                    command: "bin/server.cjs",
                    env: { MY_MODEL_DIR: "/models", PATH: "/evil", NODE_OPTIONS: "--require x" },
                },
            }),
        );
        expect(m.permissions).toEqual(["network"]);
        expect(m.engine.env).toEqual({ MY_MODEL_DIR: "/models" });
    });
});

describe("扩展包目录扫描", () => {
    it("跳过非扩展目录，并保留坏包的失败原因", async () => {
        const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "kirari-ext-"));
        try {
            // 正常包
            const good = path.join(root, "good");
            await fs.promises.mkdir(good);
            await fs.promises.writeFile(
                path.join(good, "manifest.json"),
                JSON.stringify(baseManifest()),
                "utf-8",
            );
            // 坏包：命令越权
            const bad = path.join(root, "bad");
            await fs.promises.mkdir(bad);
            await fs.promises.writeFile(
                path.join(bad, "manifest.json"),
                JSON.stringify(
                    baseManifest({
                        id: "com.example.bad",
                        engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", command: "../x" },
                    }),
                ),
                "utf-8",
            );
            // 不是扩展包的目录
            await fs.promises.mkdir(path.join(root, "not-a-pack"));

            const found = await discoverExtensions(root);
            expect(found).toHaveLength(2);
            const goodEntry = found.find((f) => f.manifest.id === "com.example.demo");
            const badEntry = found.find((f) => f.manifest.id === "bad");
            expect(goodEntry?.error).toBeUndefined();
            expect(badEntry?.error).toMatch(/相对路径/);
        } finally {
            await fs.promises.rm(root, { recursive: true, force: true });
        }
    });

    it("目录不存在时返回空数组而不是抛错", async () => {
        await expect(discoverExtensions(path.join(os.tmpdir(), "kirari-ext-not-exist-xyz"))).resolves.toEqual([]);
    });
});

describe("没有扩展包时主程序行为不变", () => {
    it("服务注册表为空时 get() 返回 null", () => {
        const registry = new ServiceRegistry();
        expect(registry.has("speech.tts")).toBe(false);
        expect(registry.get("speech.tts")).toBeNull();
        expect(registry.list()).toEqual([]);
    });

    it("宿主未启动时 getService() 返回 null", () => {
        setExtensionHost(null);
        expect(getService("speech.tts")).toBeNull();
    });

    it("出站语音策略在没有 TTS 服务时直接返回 null（不抛错、不等待）", async () => {
        setExtensionHost(null);
        await expect(
            buildVoiceOutgoing({ text: "你好呀", isGroup: false, isOwner: true }),
        ).resolves.toBeNull();
    });
});

describe("服务转发形态", () => {
    it("方法调用被翻译成 service.call { serviceId, method, params: { args } }", async () => {
        const callService = vi.fn(async () => ({ voices: [] }));
        const registry = new ServiceRegistry();
        registry.register(
            { id: "speech.tts", title: "语音合成", packId: "com.example.demo" },
            { callService } as never,
        );
        const svc = registry.get<{ listVoices(): Promise<unknown> }>("speech.tts");
        expect(svc).not.toBeNull();
        await svc!.listVoices();
        expect(callService).toHaveBeenCalledWith("speech.tts", "listVoices", { args: [] });
    });

    it("显式传入会话上下文时仅附加 conversationContext，旧调用形态保持不变", async () => {
        const callService = vi.fn(async () => undefined);
        const registry = new ServiceRegistry();
        registry.register(
            { id: "context.service", title: "Context", packId: "com.example.demo" },
            { callService } as never,
        );
        const context = { conversationId: "c-1", messages: [{ role: "user", content: "hi" }] };
        const svc = registry.get<{ run(value: string): Promise<unknown> }>("context.service", context)!;

        await svc.run("payload");

        expect(callService).toHaveBeenCalledWith("context.service", "run", { args: ["payload"], conversationContext: context });
        const legacy = registry.get<{ run(): Promise<unknown> }>("context.service")!;
        await legacy.run();
        expect(callService).toHaveBeenLastCalledWith("context.service", "run", { args: [] });
    });

    it("服务对象对 then/constructor 之类属性返回 undefined（避免被当成 thenable）", () => {
        const registry = new ServiceRegistry();
        registry.register(
            { id: "speech.tts", title: "语音合成", packId: "p" },
            { callService: vi.fn() } as never,
        );
        const svc = registry.get<Record<string, unknown>>("speech.tts")!;
        expect(svc.then).toBeUndefined();
        expect(svc.constructor).toBeUndefined();
    });
});

it("真实子进程按清单注册、调用、卸载工具，拒绝未声明的返回项", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-protocol-"));
    const dir = path.join(rootDir, "demo");
    const tools = new Map<string, (name: string, args: unknown) => Promise<unknown>>();
    const host = new ExtensionHost({
        rootDir, hostVersion: "test",
        onCapabilities: (_id, cap, invoke) => { tools.set(cap.name, invoke); },
        onRemoveCapabilities: () => tools.clear(),
    });
    try {
        fs.mkdirSync(dir);
        const manifest = baseManifest({
            engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", launch: "host-node", command: "index.cjs" },
            contributions: [{ type: "capability", id: "demo" },
                { type: "resource", kind: "memory", id: "memo", file: "resources/memo.md" }],
        });
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
        fs.writeFileSync(path.join(dir, "index.cjs"), `
            require("node:readline").createInterface({ input:process.stdin }).on("line", line => {
                const { id, method, params } = JSON.parse(line);
                const result = method === "host.hello" ? {ok:true, apiVersion:1, packId:"com.example.demo"} :
                    method === "capability.list" ? {capabilities:[{name:"demo"}]} :
                    method === "capability.call" ? params.args.value : null;
                console.log(JSON.stringify({ jsonrpc:"2.0", id, result }));
            });
        `);
        fs.mkdirSync(path.join(dir, "resources"));
        const memo = path.join(dir, "resources", "memo.md");
        fs.writeFileSync(memo, "private-memory");
        const preview = (await host.inventory()).packs[0].resources;
        expect(preview[0]).toMatchObject({ key: "com.example.demo/resource/memo", reason: "" });
        expect(JSON.stringify(preview)).not.toContain("private-memory");
        expect(host.status()).toEqual([]);
        await host.startAll();
        expect(await tools.get("demo")?.("demo", { value: "ok" })).toBe("ok");
        await host.stopPack("com.example.demo");
        expect((await host.inventory()).packs[0].resources).toEqual(preview);
        expect(fs.readFileSync(memo, "utf8")).toBe("private-memory");
        expect(tools.size).toBe(0);
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
            ...manifest, contributions: [{ type: "capability", id: "other" }],
        }));
        await host.startAll();
        expect(host.status()).toEqual([]);
        expect(tools.size).toBe(0);
    } finally {
        await host.dispose();
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 });
    }
});

it("独立导入库保留本地编辑，并保护启用中的依赖", async () => {
    const { manageResources } = await import("./resourceLibrary");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-resources-"));
    const root = path.join(home, "extensions");
    const dir = path.join(root, "demo");
    fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
    try {
        fs.writeFileSync(path.join(dir, "resources", "demo.md"), "original");
        const manifest = parseManifest(baseManifest({ contributions: ["a", "b"].map(id => ({
            type: "resource", id, kind: "persona", file: "resources/demo.md", requires: id === "b" ? ["a"] : [],
        })) }));
        let revision = manageResources(root, [], { action: "list" }).revision;
        const act = (action: string, id?: string, key?: string, text?: string) => {
            const result = manageResources(root, [{ manifest, dir }], { action, id, key, text, revision });
            revision = result.revision;
            return result;
        };
        const a = act("import", undefined, manifest.id + "/resource/a").rows![0].id;
        const b = act("import", undefined, manifest.id + "/resource/b").rows![1].id;
        expect(() => act("enable", b)).toThrow();
        act("enable", a);
        act("enable", b);
        expect(() => act("remove", a)).toThrow();
        act("disable", b);
        act("edit", a, undefined, "my draft");
        expect(() => act("update", a)).toThrow();
        expect(manageResources(root, [], { action: "view", id: a }).text).toBe("my draft");
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it("MCP 资源导入：格式校验、隐藏密钥、确认后启用并生成运行时配置", async () => {
    const { manageResources, importedMcpServers } = await import("./resourceLibrary");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-mcp-resources-"));
    const root = path.join(home, "extensions");
    const dir = path.join(root, "demo");
    fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
    try {
        fs.writeFileSync(path.join(dir, "resources", "local.json"), JSON.stringify({
            mcpServers: { 本地工具: { command: process.execPath, args: ["server.cjs"], env: { TOKEN: "secret-value" } } },
        }));
        fs.writeFileSync(path.join(dir, "resources", "bad.json"), JSON.stringify({
            mcpServers: { 坏工具: { url: "ftp://example.invalid/mcp" } },
        }));
        const manifest = parseManifest(baseManifest({ contributions: [
            { type: "resource", id: "local", kind: "mcp", title: "演示 MCP", file: "resources/local.json" },
            { type: "resource", id: "bad", kind: "mcp", title: "坏配置", file: "resources/bad.json" },
        ] }));
        const packs = [{ manifest, dir }];
        let revision = manageResources(root, packs, { action: "list" }).revision;
        const act = (action: string, extra: Record<string, unknown> = {}) => {
            const result = manageResources(root, packs, { action, revision, ...extra });
            revision = result.revision;
            return result;
        };
        const key = manifest.id + "/resource/";
        expect(() => act("import", { key: key + "bad" })).toThrow(/MCP/);
        const imported = act("import", { key: key + "local" });
        const row = imported.rows![0];
        expect(row.summary).toMatch(/^本地命令 · /);
        expect(row.enabled).toBe(false);
        expect(JSON.stringify(imported)).not.toContain("secret-value");
        const masked = act("view", { id: row.id }).text!;
        expect(masked).toContain("••••••");
        expect(masked).not.toContain("secret-value");
        expect(() => act("enable", { id: row.id })).toThrow(/确认/);
        expect(importedMcpServers(home)).toEqual([]);
        act("enable", { id: row.id, allowRun: true });
        const runtime = importedMcpServers(home, ["演示 MCP"]);
        expect(runtime).toHaveLength(1);
        expect(runtime[0]).toMatchObject({
            id: "import-" + row.id, name: "演示 MCP · 导入", transport: "stdio", enabled: true,
            env: { TOKEN: "secret-value" },
        });
        expect(importedMcpServers(home).map(server => server.name)).toEqual(["演示 MCP"]);
        const editedText = masked.replace('"TOKEN": "••••••"', '"TOKEN": "••••••", "NEW": "value"');
        act("edit", { id: row.id, text: editedText });
        expect(importedMcpServers(home)).toEqual([]);
        expect(JSON.parse(fs.readFileSync(path.join(home, "imported-resources.json"), "utf8"))[0].text)
            .toContain("secret-value");
        expect(JSON.parse(fs.readFileSync(path.join(home, "imported-resources.json"), "utf8"))[0].text)
            .toContain('"NEW": "value"');
        act("enable", { id: row.id, allowRun: true });
        expect(importedMcpServers(home)[0].env).toEqual({ TOKEN: "secret-value", NEW: "value" });
        act("disable", { id: row.id });
        expect(importedMcpServers(home)).toEqual([]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it("记忆素材导入：类别校验、来源摘要与启停后的运行时列表", async () => {
    const { manageResources, importedMemories } = await import("./resourceLibrary");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-memory-resources-"));
    const root = path.join(home, "extensions");
    const dir = path.join(root, "demo");
    fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
    try {
        fs.writeFileSync(path.join(dir, "resources", "shared.json"), JSON.stringify({
            category: "shared", content: "一起看过流星雨。",
        }));
        fs.writeFileSync(path.join(dir, "resources", "bad.json"), JSON.stringify({
            category: "secret", content: "不合法类别",
        }));
        const manifest = parseManifest(baseManifest({ contributions: [
            { type: "resource", id: "shared", kind: "memory", title: "共同记忆", file: "resources/shared.json" },
            { type: "resource", id: "bad", kind: "memory", title: "坏素材", file: "resources/bad.json" },
        ] }));
        const packs = [{ manifest, dir }];
        let revision = manageResources(root, packs, { action: "list" }).revision;
        const act = (action: string, extra: Record<string, unknown> = {}) => {
            const result = manageResources(root, packs, { action, revision, ...extra });
            revision = result.revision;
            return result;
        };
        const key = manifest.id + "/resource/";
        expect(() => act("import", { key: key + "bad" })).toThrow(/类别|记忆/);
        const imported = act("import", { key: key + "shared" });
        const row = imported.rows![0];
        expect(row).toMatchObject({ enabled: false, summary: "真实共同记忆（仅主人私聊）" });
        expect(JSON.stringify(imported)).not.toContain("流星雨");
        expect(importedMemories(home)).toEqual([]);
        act("enable", { id: row.id });
        expect(importedMemories(home)).toEqual([{
            id: row.id, key: key + "shared", title: "共同记忆", version: "1.0.0",
            category: "shared", content: "一起看过流星雨。",
        }]);
        expect(() => act("edit", { id: row.id, text: JSON.stringify({ category: "other", content: "x" }) })).toThrow();
        expect(importedMemories(home)).toHaveLength(1);
        act("edit", { id: row.id, text: JSON.stringify({ category: "background", content: "新的背景" }) });
        expect(importedMemories(home)).toEqual([]);
        expect(act("list").rows![0].summary).toBe("插件背景");
        act("enable", { id: row.id });
        expect(importedMemories(home)[0]).toMatchObject({ category: "background", content: "新的背景" });
        act("disable", { id: row.id });
        expect(importedMemories(home)).toEqual([]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

it("插件设置：宿主按声明校验、落盘、握手下发并通知运行中的扩展", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-settings-host-"));
    const dir = path.join(rootDir, "demo");
    fs.mkdirSync(dir);
    const host = new ExtensionHost({ rootDir, hostVersion: "test" });
    const packId = "com.example.settings";
    const waitFor = async (read: () => string) => {
        const end = Date.now() + 3000;
        while (Date.now() < end) {
            const text = read();
            if (text) return text;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error("等待扩展记录超时");
    };
    try {
        const schema = {
            type: "object",
            properties: {
                greeting: { type: "string", title: "问候", minLength: 1, maxLength: 20, default: "你好" },
                volume: { type: "integer", title: "音量", minimum: 0, maximum: 100, default: 50 },
                enabled: { type: "boolean", title: "启用", default: true },
                style: { type: "string", title: "风格", enum: ["auto", "calm"], default: "auto" },
                token: { type: "string", title: "令牌", format: "password" },
            },
            required: ["greeting"],
        };
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(baseManifest({
            id: packId,
            engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", launch: "host-node", command: "index.cjs" },
            contributions: [{ type: "settings", id: "voice", title: "语音设置", description: "测试说明", schema }],
        })));
        fs.writeFileSync(path.join(dir, "index.cjs"), `
            const fs = require("node:fs");
            require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
                const msg = JSON.parse(line);
                if (msg.method === "host.hello" && typeof msg.id === "number") {
                    fs.writeFileSync("seen-hello.json", JSON.stringify(msg.params));
                    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, apiVersion: 1, packId: ${JSON.stringify(packId)} } }));
                } else if (msg.method === "settings.changed") {
                    fs.appendFileSync("seen-changes.jsonl", JSON.stringify(msg.params) + "\\n");
                }
            });
        `);
        const listed = await host.settingsChoices();
        expect(listed.issues).toEqual([]);
        expect(listed.rows).toHaveLength(1);
        expect(listed.rows[0]).toMatchObject({
            packId, id: "voice", title: "语音设置", description: "测试说明",
            values: { greeting: "你好", volume: 50, enabled: true, style: "auto" },
        });
        expect(listed.rows[0].fields).toHaveLength(5);
        await expect(host.setSettings(packId, "voice", { greeting: "" })).rejects.toThrow(/长度/);
        await expect(host.setSettings(packId, "voice", { greeting: "嗨", extra: 1 })).rejects.toThrow(/未声明/);
        expect(await host.setSettings(packId, "voice", {})).toEqual({
            greeting: "你好", volume: 50, enabled: true, style: "auto",
        });

        await host.startAll();
        const hello = await waitFor(() => {
            const file = path.join(dir, "seen-hello.json");
            return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        });
        expect(JSON.parse(hello).settings.voice).toEqual({ greeting: "你好", volume: 50, enabled: true, style: "auto" });

        const saved = await host.setSettings(packId, "voice", {
            greeting: "嗨", volume: 80, enabled: false, style: "calm", token: "secret-value",
        });
        expect(saved).toEqual({ greeting: "嗨", volume: 80, enabled: false, style: "calm", token: "secret-value" });
        const changed = await waitFor(() => {
            const file = path.join(dir, "seen-changes.jsonl");
            return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        });
        expect(changed).toContain('"settingsId":"voice"');
        expect(changed).toContain('"greeting":"嗨"');
        expect(changed).toContain('"token":"secret-value"');
        expect(JSON.stringify(await host.inventory())).not.toContain("secret-value");
        const stored = JSON.parse(fs.readFileSync(path.join(rootDir, "settings.json"), "utf8"));
        expect(stored[packId].voice.token).toBe("secret-value");
        expect((await host.settingsChoices()).rows[0].values).toMatchObject({ greeting: "嗨", volume: 80, enabled: false, style: "calm" });

        await host.stopPack(packId);
        fs.rmSync(path.join(dir, "seen-hello.json"), { force: true });
        await host.startAll();
        const again = await waitFor(() => {
            const file = path.join(dir, "seen-hello.json");
            return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        });
        expect(JSON.parse(again).settings.voice.token).toBe("secret-value");
    } finally {
        await host.dispose();
        fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 });
    }
});
