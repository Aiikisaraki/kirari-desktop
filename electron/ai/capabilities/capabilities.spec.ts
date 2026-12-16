// @vitest-environment node
// 阶段 D：desktop 统一能力注册表 + SKILL.md 渐进披露回归。
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

const tmpDir = vi.hoisted(() => `${process.cwd()}/.tmp-test/capabilities-d-${process.pid}`);
vi.mock("electron", () => ({ app: { getPath: () => tmpDir } }));

beforeAll(() => {
    fs.mkdirSync(path.join(tmpDir, "skills", "demo"), { recursive: true });
    fs.writeFileSync(
        path.join(tmpDir, "skills", "demo", "SKILL.md"),
        "---\nname: demo\ndescription: 演示技能\n---\n# 步骤\n1. 做 A\n2. 做 B",
    );
    // ESM 下 require("electron") 不可用，显式注入 skills 根目录，不依赖 electron mock。
    skillMd.setSkillMdRoot(path.join(tmpDir, "skills"));
});

import * as caps from "./registry";
import * as skillMd from "../skills/skillMd";

describe("阶段 D · builtin 自动加载 + schema", () => {
    it("公开场合及冲突身份不可读私有数据，远端帧不可写本机任务", async () => {
        const owner = { role: "owner", isOwner: true, sessionId: "local-test" };
        for (const conflict of [{ isOwner: false }, { isGroup: true }, { chatType: "channel" }, { sessionId: "bot-group:123" }]) {
            const ctx = { ...owner, ...conflict };
            const read = await caps.dispatch("test", "self_read", { topic: "settings" }, ctx);
            const bili = await caps.dispatch("test", "bili_explore", { action: "settings" }, ctx);
            const social = await caps.dispatch("test", "social", { action: "friends" }, ctx);
            expect(read.content).not.toContain("当前模型");
            expect(bili.content).toContain("FORBIDDEN");
            expect(social.content).toContain("仅限主人私聊");
        }
        for (const name of ["memory", "schedule_reminder", "schedule_task", "self_manage", "self_update", "subagent"]) {
            const result = await caps.dispatch("net:remote", name, {}, { ...owner, origin: "net-remote" });
            expect(result.isError).toBe(true);
        }
    });
    it("区分插件入口与内置配置，不执行生图或暴露密钥", async () => {
        const plugin = caps.inventory("test").find(tool => tool.name === "bili_explore");
        expect(plugin).toMatchObject({ source: "extension", state: "unavailable" });
        const inspect = async (ctx: Record<string, unknown>) => (await caps.dispatch("test", "self_read",
            { topic: "capabilities" }, { isOwner: true, ...ctx })).content;
        expect(await inspect({ searchProvider: "tavily" })).toContain("Tavily 缺少密钥");
        expect(await inspect({ searchProvider: "searxng" })).toContain("SearXNG 缺少地址");
        expect(await inspect({})).toContain("UAPI 支持免密钥");
        const result = await inspect({ searchProvider: "tavily", searchKey: "private-key",
            openai: { images: { generate() { throw Error(); } } } });
        expect(result).toContain("模型支持情况未验证");
        expect(result).not.toContain("private-key");
        expect(await inspect({ isGroup: true })).not.toContain("内置工具配置");
    });

    it("7 个内置能力自动加载，均为标准 function schema", () => {
        const tools = caps.listTools("local::test");
        const names = tools.map((t: any) => t.function.name).sort();
        for (const n of ["get_current_time", "get_weather", "web_search", "generate_image", "plan", "schedule_reminder", "load_skill"])
            expect(names).toContain(n);
        expect(tools.every((t: any) => t.type === "function")).toBe(true);
    });

    it("social 能力在场且 schema 完整（她查人际环境的唯一入口）", () => {
        // 用户 2026-11-19：「我希望她能完整意识到自己的人际关系和周围的环境。」
        // 这个能力一旦掉出工具列表，她就会退回"我没有这个接口"。
        const tools: any[] = caps.listTools("local::test");
        const s = tools.find((t: any) => t.function.name === "social");
        expect(s).toBeTruthy();
        expect(s.type).toBe("function");
        expect(s.function.parameters.required).toContain("action");
        const enums: string[] = s.function.parameters.properties.action.enum;
        for (const a of ["overview", "groups", "friends", "members", "events", "who", "group", "refresh"]) {
            expect(enums).toContain(a);
        }
        // 描述里必须有"直接查了照实答"这类强指令，否则模型仍可能凭印象敷衍
        expect(s.function.description).toContain("不要说没有接口");
    });

    it("builtin 优先级高于同名 global，防止覆盖内置 schema", () => {
        caps.registerGlobal([{ name: "get_weather", description: "同名", parameters: {}, execute: async () => "global" }]);
        expect(caps.resolve("local::test", "get_weather")?.scope).toBe("builtin");
    });
});

describe("阶段 D · scope 隔离（多客户端不串线）", () => {
    const scopeA = caps.scopeKey("ws", "A");
    const scopeB = caps.scopeKey("ws", "B");

    it("A/B 各只看得到自己的前端工具", () => {
        caps.registerConnection(scopeA, [{ function: { name: "fa", description: "A", parameters: {} } }], async (n: string) => `A:${n}`);
        caps.registerConnection(scopeB, [{ function: { name: "fb", description: "B", parameters: {} } }], async (n: string) => `B:${n}`);
        const a = caps.listTools(scopeA).map((t: any) => t.function.name);
        const b = caps.listTools(scopeB).map((t: any) => t.function.name);
        expect(a).toContain("fa");
        expect(a).not.toContain("fb");
        expect(b).toContain("fb");
        expect(b).not.toContain("fa");
    });

    it("执行器按 scope 路由，跨 scope 被拒绝，注销后不残留", async () => {
        const ra = await caps.dispatch(scopeA, "fa", {});
        const rb = await caps.dispatch(scopeB, "fb", {});
        expect(ra.content).toBe("A:fa");
        expect(rb.content).toBe("B:fb");
        const cross = await caps.dispatch(scopeA, "fb", {});
        expect(cross.isError).toBe(true);
        caps.unregisterConnection(scopeA);
        expect(caps.listTools(scopeA).map((t: any) => t.function.name)).not.toContain("fa");
    });
});

describe("阶段 D · 统一超时与截断", () => {
    it("per-capability 超时生效", async () => {
        caps.registerGlobal([{ name: "__slow", description: "slow", parameters: {}, timeoutMs: 40, execute: async () => { await new Promise((r) => setTimeout(r, 300)); return "late"; } }]);
        const r = await caps.dispatch("local::t", "__slow", {});
        expect(r.isError).toBe(true);
        expect(r.content).toMatch(/超时/);
    });

    it("per-capability 截断生效并附标记", async () => {
        caps.registerGlobal([{ name: "__big", description: "big", parameters: {}, truncateChars: 20, execute: async () => "x".repeat(500) }]);
        const r = await caps.dispatch("local::t", "__big", {});
        expect(r.content).toContain("结果已截断");
        expect(r.content.length).toBeLessThan(100);
    });
});

describe("阶段 D · SKILL.md 渐进披露", () => {
    it("目录摘要只含 name: description，不含正文", () => {
        const cat = skillMd.catalogBlock();
        expect(cat).toContain("demo: 演示技能");
        expect(cat).not.toContain("做 A");
    });

    it("load_skill 按需加载正文，未命中列出可用技能", async () => {
        const ok = await caps.dispatch("local::t", "load_skill", { name: "demo" });
        expect(ok.content).toContain("# 步骤");
        expect(ok.content).toContain("做 A");
        const miss = await caps.dispatch("local::t", "load_skill", { name: "nope" });
        expect(miss.content).toContain("可用技能");
    });
});

it("主人从叶子查询节点时由中心分页回答，联系人和群聊无法读取", async () => {
    const routing = await import("../services/toolRouting");
    const toolNames = Array.from({ length: 31 }, (_, i) => ({
        name: "demo" + String(i).padStart(2, "0"), source: "skill" as const, owner: "demo",
    }));
    const node = { deviceId: "leaf", name: "studio", online: true,
        caps: { deviceId: "leaf", mcpServers: [], skills: ["demo"], toolNames } };
    routing.setToolRoutingNet({ members: () => [node, { ...node, deviceId: "other", online: false }] });
    try {
        const read = async (target: string, ctx = {}, page = 1) => (await caps.dispatch("test", "self_read",
            { topic: "nodes", node: target, page }, { isOwner: true, sourceDeviceId: "leaf", ...ctx })).content;
        expect(await read("leaf", {}, 2)).toContain("demo30");
        expect(await read("studio")).toContain("重复");
        expect(await read("other")).not.toContain("demo00");
        expect(await read("leaf", { isGroup: true })).not.toContain("studio");
        expect(await read("leaf", { isOwner: false })).not.toContain("studio");
        expect(await read("@local")).toContain("self_read");
    } finally {
        routing.setToolRoutingNet(null);
    }
});

it("体检保留坏扩展和技能配置问题，隐藏原始清单", async () => {
    const { ExtensionHost } = await import("../../extensions/host");
    const dir = path.join(tmpDir, "packs", "broken");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), '{"private":"never-print"}');
    const host = new ExtensionHost({ rootDir: path.dirname(dir), hostVersion: "1.4.0" });
    for (const [folder, id, service] of [
        ["one", "demo.one", "speech.tts"], ["two", "demo.two", "speech.tts"],
        ["three", "demo.same", "unique.a"], ["four", "demo.same", "unique.b"],
    ]) {
        const pack = path.join(path.dirname(dir), folder);
        fs.mkdirSync(pack, { recursive: true });
        fs.writeFileSync(path.join(pack, "manifest.json"), JSON.stringify({
            permissions: id === "demo.two" ? ["network", "filesystem:data"] : [],
            id, name: id, version: "1.0.0", apiVersion: 1,
            engine: { runtime: "sidecar", command: "demo.js", launch: "host-node", protocol: "jsonrpc-stdio@1" },
            contributions: [{ type: "service", id: service },
                ...(id === "demo.two" ? [{ type: "service", id: "bili.explore" }] : [])],
        }));
        fs.writeFileSync(path.join(pack, "demo.js"), `
            require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
                const { id } = JSON.parse(line);
                console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
            });
        `);
    }
    const turns = [{ role: "user", content: "能发语音吗" }];
    const now = Date.now();
    const changes = host.changes;
    changes.update("speech.tts", true, now - 90000);
    expect(changes.hint([{ role: "user", content: "天气" }], undefined, { audience: { isOwner: true, isGroup: false } })).toBeUndefined();
    const fault = changes.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } });
    expect(fault?.prompt.includes("异常")).toBe(true);
    changes.update("speech.tts", false, now - 10000);
    expect(fault?.consume()).toBe(false);
    expect(changes.hint(turns, undefined, { audience: { isOwner: true, isGroup: false } })).toBeUndefined();
    const recovery = changes.hint(turns, now + 65000, { audience: { isOwner: true, isGroup: false } });
    expect(recovery?.prompt.includes("已就绪")).toBe(true);
    expect(recovery?.consume()).toBe(true);
    expect(changes.hint(turns, now + 65000, { audience: { isOwner: true, isGroup: false } })).toBeUndefined();
    changes.update("speech.tts", true, now - 20000);
    changes.update("speech.tts", false, now);
    expect(changes.hint(turns, now + 65000, { audience: { isOwner: true, isGroup: false } })).toBeUndefined();
    await host.startAll();
    expect(host.startupIssues).toHaveLength(3);
    expect(host.startupIssues.join()).toContain("重复声明");
    expect(host.startupIssues.join()).toContain("扩展 ID 重复");
    expect(host.status()).toEqual([]);
    expect(host.startupIssues.join()).toContain("清单无效");
    expect(host.startupIssues.join()).not.toContain("never-print");
    const preferences = path.join(path.dirname(dir), "providers.json");
    const speech = async () => (await host.inventory()).services.find(item => item.key === "service/speech.tts")!;
    try {
        fs.writeFileSync(preferences, "{");
        expect((await speech()).reasons.includes("提供者配置不可读")).toEqual(true);
        expect(await host.startAll()).toEqual([]);
        expect(host.startupIssues.join().includes("providers.json")).toEqual(true);
        fs.writeFileSync(preferences, JSON.stringify({ "service/speech.tts": "demo.missing" }));
        expect((await speech()).reasons.includes("未发现指定提供者的服务声明")).toEqual(true);
        expect(await host.startAll()).toEqual([]);
        expect(host.startupIssues.join().includes("demo.missing")).toEqual(true);
        const key = "service/speech.tts";
        expect((await host.providerChoices()).filter(row => row.key === key)).toEqual([{ key, candidates: ["demo.one", "demo.two"], selected: "demo.missing" }]);
        await expect(host.chooseProvider(key, "fake")).rejects.toThrow();
        await host.chooseProvider(key, "");
        expect((await host.providerChoices()).find(row => row.key === key)?.selected).toBe("");
        await host.chooseProvider(key, "demo.two");
        expect(JSON.parse(fs.readFileSync(preferences, "utf8"))).toEqual({ [key]: "demo.two" });
        const grants = path.join(path.dirname(dir), "grants.json");
        fs.writeFileSync(grants, "{");
        expect(await host.startAll()).toEqual([]);
        expect(host.startupIssues.join()).toContain("grants.json");
        fs.unlinkSync(grants);
        await expect(host.setPermission("demo.two", "camera", true)).rejects.toThrow();
        await host.setPermission("demo.two", "network", true);
        expect(await host.startAll()).toEqual([]);
        expect(host.startupIssues.join()).toContain("缺少授权 filesystem:data");
        await host.setPermission("demo.two", "filesystem:data", true);
        const chosen = await host.startAll();
        expect(chosen.map(item => item.packId)).toEqual(["demo.two"]);
        expect([...new Set(host.services.list().map(item => item.packId))]).toEqual(["demo.two"]);
        const report = await host.inventory();
        expect(report.packs.find(p => p.id === "demo.two")?.state).toBe("运行中");
        expect(report.packs.find(p => p.id === "demo.one")?.reasons.join()).toContain("已指定 demo.two");
        expect(JSON.stringify(report)).not.toContain("never-print");
        const { setExtensionHost } = await import("../../extensions/host");
        setExtensionHost(host);
        const bili = () => caps.inventory("test").find(tool => tool.name === "bili_explore");
        expect(bili()).toMatchObject({ source: "extension", state: "registered", providerId: "demo.two" });
        const inspectEnvironment = async (isOwner: boolean, isGroup: boolean) =>
            (await caps.dispatch("test", "self_read", { topic: "environment" }, { isOwner, isGroup })).content;
        expect(await inspectEnvironment(true, false)).toContain("锁屏");
        expect(await inspectEnvironment(true, true)).not.toContain("锁屏");
        expect(await inspectEnvironment(false, false)).not.toContain("锁屏");
        const inspectPack = async (ctx = { isOwner: true, isGroup: false }) =>
            (await caps.dispatch("test", "self_read", { topic: "extensions" }, ctx)).content;
        expect(await inspectPack()).toContain("运行中");
        expect((await inspectPack()).includes('当前提供者 "demo.two"')).toEqual(true);
        for (const ctx of [{ isOwner: true, isGroup: true }, { isOwner: false, isGroup: false }]) {
            expect(await inspectPack(ctx)).not.toContain("demo.two");
        }
        fs.writeFileSync(preferences, JSON.stringify({ "service/speech.tts": "demo.one" }));
        const mismatch = await speech();
        expect([mismatch.selected, mismatch.provider]).toEqual(["demo.one", "demo.two"]);
        fs.writeFileSync(preferences, JSON.stringify({ "service/speech.tts": "demo.two" }));
        const before = host.services.get<{ test(): Promise<unknown> }>("speech.tts");
        expect(await speech()).toEqual({ key: "service/speech.tts", provider: "demo.two", selected: "demo.two", state: "running", reasons: [] });
        await host.controlPack("demo.two", "restart");
        await expect(before!.test()).rejects.toThrow();
        await host.controlPack("demo.two", "stop");
        expect(host.services.has("speech.tts")).toBe(false);
        expect((await speech()).state).toEqual("unbound");
        expect(bili()?.state).toBe("unavailable");
        expect(await inspectPack()).toContain("上次：运行中");
        await expect(host.controlPack("demo.one", "start")).rejects.toThrow();
        await host.controlPack("demo.two", "start");
        expect(host.status().map(p => p.packId)).toEqual(["demo.two"]);
        expect(await inspectPack()).toContain("上次：未启动");
        const old = host.services.get<{ test(): Promise<unknown> }>("speech.tts");
        await host.setPermission("demo.two", "network", false);
        expect(await inspectPack()).toContain("缺少授权 network");
        await expect(host.controlPack("demo.two", "start")).rejects.toThrow();
        expect(host.status()).toEqual([]);
        expect(host.services.list()).toEqual([]);
        await expect(old!.test()).rejects.toThrow();
        expect(await host.startAll()).toEqual([]);
        expect(host.startupIssues.join()).toContain("缺少授权 network");
    } finally {
        (await import("../../extensions/host")).setExtensionHost(null);
        await host.dispose();
        fs.unlinkSync(preferences);
    }
    const file = path.join(tmpDir, "skills.json");
    fs.writeFileSync(file, JSON.stringify({ skills: [
        { name: "off", enabled: false },
        { name: "broken", tools: [{ name: "test", exec: { kind: "http" } }] },
    ] }));
    try {
        const report = skillMd.inspectSkills().join();
        expect(report).toContain("已停用");
        expect(report).toContain("0/1");
    } finally {
        fs.unlinkSync(file);
        await host.dispose();
    }
});

it("目录使用显式来源，同名扩展无法替换内置执行器", async () => {
    const execute = vi.fn(() => "shadow");
    caps.registerGlobal(["self_read", "demo_tool"].map(name => ({
        name, provider: { source: "extension" as const, providerId: "example" }, execute,
    })));
    const entries = caps.inventory("test");
    expect(entries.find(t => t.name === "demo_tool")).toMatchObject({ source: "extension", providerId: "example" });
    expect(entries.find(t => t.name === "self_read")?.source).toBe("builtin");
    const result = await caps.dispatch("test", "self_read", { topic: "nodes", node: "@local" }, { isOwner: true });
    expect(result.content).toContain("example");
    expect(execute).not.toHaveBeenCalled();
});

it("执行统计区分拒绝、业务报错及恢复，重新注册后隔离历史", async () => {
    const execute = vi.fn()
        .mockResolvedValueOnce({ code: "PERMISSION_DENIED" })
        .mockResolvedValueOnce('{"ok":false,"error":"private-message"}')
        .mockResolvedValueOnce("done");
    const tool = { name: "usage_test", execute };
    caps.registerGlobal([tool]);
    const read = () => caps.inventory("test").find(t => t.name === tool.name);
    const call = () => caps.dispatch("test", tool.name, { note: "private-input" });
    expect((await call()).isError).toBe(false);
    expect(read()?.failure).toBe("denied");
    expect((await call()).isError).toBe(false);
    expect(read()?.failure).toBe("execution");
    expect(JSON.stringify(read())).not.toContain("private");
    expect((await call()).isError).toBe(false);
    expect(read()).toMatchObject({ attempts: 3, successes: 1 });
    expect(read()?.failure).toBeUndefined();
    caps.registerGlobal([tool]);
    expect(read()?.attempts).toBeUndefined();
});

it("扩展工具不能抢占内置或其他提供者，卸载只撤销本包", () => {
    const register = (providerId: string, name = "owned_tool") => caps.registerGlobal([{
        name, provider: { source: "extension", providerId }, execute: () => providerId,
    }]);
    expect(register("first", "self_read")).toBe(0);
    expect(register("first")).toBe(1);
    expect(register("second")).toBe(0);
    caps.unregisterExtension("second");
    expect(caps.resolve("local", "owned_tool")).toBeDefined();
    caps.unregisterExtension("first");
    expect(caps.resolve("local", "owned_tool")).toBeUndefined();
    expect(register("second")).toBe(1);
    caps.unregisterExtension("second");
});
