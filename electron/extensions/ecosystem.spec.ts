import { it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createRequire } from "node:module";
import { ExtensionHost } from "./host";

// 跨仓验收只在指定源码根目录时启动真实进程，不复制私人配置或模型。
const root = process.env.KIRARI_ECOSYSTEM_ROOT;
for (const target of ["desktop", "core"]) {
    it.skipIf(!root)(target + " loads voice and bili sidecars offline", async () => {
        const Core = target === "core" ? createRequire(import.meta.url)(
            path.join(root!, "kirari-core/src/extensions/host.js")).ExtensionHost : ExtensionHost;
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-compat-"));
        const host: ExtensionHost = new Core({ rootDir, hostVersion: "test" });
        try {
            const grants: Record<string, string[]> = {};
            for (const repo of ["kirari-ext-voice", "kirari-ext-bili"]) {
                const src = path.join(root!, repo);
                const manifest = JSON.parse(fs.readFileSync(path.join(src, "manifest.json"), "utf8"));
                grants[manifest.id] = manifest.permissions;
                for (const name of ["manifest.json", "bin", "lib", "commands"]) {
                    if (fs.existsSync(path.join(src, name))) fs.cpSync(path.join(src, name),
                        path.join(rootDir, repo, name), { recursive: true,
                            filter: file => fs.statSync(file).isDirectory() || /[.](cjs|js|json)$/.test(file) });
                }
            }
            expect(await host.startAll()).toHaveLength(0);
            fs.writeFileSync(path.join(rootDir, "grants.json"), JSON.stringify(grants));
            expect(await host.startAll(), host.startupIssues.join()).toHaveLength(2);
            const check = async () => Object.fromEntries((await host.diagnose()).services.map(s => [s.key, s.health]));
            expect(await check()).toMatchObject({
                "service/bili.explore": expect.stringContaining("外部连接"),
                "service/speech.stt": expect.stringContaining("缺少本地模型"),
                "service/speech.tts": expect.stringContaining("缺少本地模型"),
            });
            type Service = Record<string, () => Promise<unknown>>;
            const service = (id: string): Service => target === "desktop" ? host.services.get<Service>(id)!
                : (host as unknown as { getService(id: string): Service }).getService(id);
            expect(await service("bili.explore").history()).toMatchObject({ seen: 0, notes: [] });
            expect(await service("speech.tts").listVoices()).toMatchObject({ voices: [] });
            expect(await service("speech.stt").status()).toMatchObject({ ready: false });
            const voice = "com.akisaki.voice.aishell3";
            await host.setSettings(voice, "voice.options", { sttMode: "off", ttsMode: "online" });
            expect(await check()).toMatchObject({
                "service/speech.stt": "功能已关闭",
                "service/speech.tts": expect.stringContaining("配置不完整"),
            });
            await host.setSettings(voice, "voice.options", { ttsMode: "online",
                ttsEndpoint: "https://example.invalid/speech", ttsModel: "demo", onlineVoice: "demo" });
            expect((await check())["service/speech.tts"]).toContain("鉴权未验证");
            expect(await service("speech.tts").listVoices()).toMatchObject({ voices: [{ id: "online" }] });
            await host.setPermission(voice, "network", false);
            expect((await check())["service/speech.tts"]).toBe("未检查");
        } finally {
            await host.dispose();
            await fs.promises.rm(rootDir, { recursive: true, force: true, maxRetries: 5 });
        }
    }, 20000);
}

for (const target of ["desktop", "core"]) {
    it.skipIf(target === "core" && !root)(target + " restores a crashed process without replay and cancels on revoke", async () => {
        const Host = target === "desktop" ? ExtensionHost : createRequire(import.meta.url)(
            path.join(root!, "kirari-core/src/extensions/host.js")).ExtensionHost;
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-recovery-"));
        const dir = path.join(rootDir, "demo");
        const id = "demo.recovery";
        const host: ExtensionHost = new Host({ rootDir, hostVersion: "test" });
        try {
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({
                id, version: "1.0.0", name: "Recovery", apiVersion: 1, permissions: ["network"],
                engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", launch: "host-node", command: "index.cjs" },
                contributions: [{ type: "service", id: "demo" }],
            }));
            fs.writeFileSync(path.join(dir, "index.cjs"), `
                const fs = require("node:fs");
                require("node:readline").createInterface({input:process.stdin}).on("line", line => {
                    const { id, method, params } = JSON.parse(line);
                    if (method === "host.hello") fs.appendFileSync("runs","S");
                    if (params?.method === "crash") { fs.appendFileSync("runs","X"); process.exit(1); }
                    console.log(JSON.stringify({id,result:method === "host.hello" ?
                        {ok:true,apiVersion:1,packId:"demo.recovery"} : "ok"}));
                });
            `);
            await host.setPermission(id, "network", true);
            expect(await host.startAll()).toHaveLength(1);
            type Demo = { crash(): Promise<void>; ping(): Promise<string> };
            const proxy = target === "desktop" ? host.services.get<Demo>("demo")!
                : (host as unknown as { getService(id: string): Demo }).getService("demo");
            const runs = () => fs.readFileSync(path.join(dir, "runs"), "utf8");
            await expect(proxy.crash()).rejects.toThrow();
            expect((await host.inventory()).packs[0].state).toContain("1/3");
            await expect(proxy.ping()).rejects.toThrow(/自动恢复/);
            // The child records startup before sending its hello response. Wait for host readiness too.
            await vi.waitFor(async () => {
                expect(runs()).toBe("SXS");
                expect((await host.inventory()).services[0].state).toBe("running");
            }, { timeout: 5000 });
            expect(await proxy.ping()).toBe("ok");
            expect((await host.inventory()).services).toHaveLength(1);
            await expect(proxy.crash()).rejects.toThrow();
            expect((await host.inventory()).packs[0].state).toContain("2/3");
            await host.setPermission(id, "network", false);
            await new Promise(resolve => setTimeout(resolve, 3200));
            expect(runs()).toBe("SXSX");
            expect(host.status()).toHaveLength(0);
        } finally {
            await host.dispose();
            await fs.promises.rm(rootDir, { recursive: true, force: true, maxRetries: 5 });
        }
    }, 15000);
}

it.skipIf(!root || !process.env.KIRARI_LONG_CHECK)("both hosts recycle an unresponsive sidecar", async () => {
    const Core = createRequire(import.meta.url)(path.join(root!, "kirari-core/src/extensions/host.js")).ExtensionHost;
    await Promise.all([Core, ExtensionHost].map(async Host => {
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kirari-hung-"));
        const dir = path.join(rootDir, "demo");
        const host = new Host({ rootDir, hostVersion: "test" });
        try {
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir,"manifest.json"), JSON.stringify({
                id:"demo.hung", name:"Hung", version:"1.0.0", apiVersion:1,
                engine:{runtime:"sidecar",protocol:"jsonrpc-stdio@1",launch:"host-node",command:"index.cjs"},
                contributions:[{type:"service",id:"demo"}],
            }));
            fs.writeFileSync(path.join(dir,"index.cjs"), `
                const fs = require("node:fs");
                require("node:readline").createInterface({input:process.stdin}).on("line", line => {
                    const { id, method } = JSON.parse(line);
                    if (method === "host.ping") return;
                    if (method === "host.hello") fs.appendFileSync("runs","S");
                    console.log(JSON.stringify({id,result:{ok:true,heartbeat:true,apiVersion:1,packId:"demo.hung"}}));
                });
            `);
            expect(await host.startAll()).toHaveLength(1);
            await vi.waitFor(async () => {
                expect(fs.readFileSync(path.join(dir,"runs"),"utf8")).toBe("SS");
                expect((await host.inventory()).services[0].state).toBe("running");
            }, { timeout: 52000, interval: 250 });
        } finally {
            await host.dispose();
            await fs.promises.rm(rootDir, {recursive:true,force:true,maxRetries:5});
        }
    }));
}, 60000);
