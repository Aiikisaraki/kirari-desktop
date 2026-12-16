// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplyMedia } from "./media";
import { ReplyPlan, synthesizeReply, consumeReplyMedia } from "./replyPlan";
import { sendQQ } from "./delivery";

const adapter = { type: "qqofficial", id: "test", ownerAccount: "owner", config: { appId: "app" } };
const owner = { isGroup: false, senderId: "owner", conversationKey: "private:owner" };
const group = { isGroup: true, senderId: "user", replyGroupId: "g", conversationKey: "group:g:user" };
const data = Buffer.from("private text").toString("base64");
const add = { action: "add", name: "notes.txt", data };
let root: string;
let store: ReplyMedia;
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kirari-media-"));
    store = new ReplyMedia(root, adapter.id);
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); });

it("主人素材只在本会话可见，选择时不暴露内容，QQ 使用授权文件实际上传", async () => {
    const [row] = store.manage(adapter, add);
    const scope = store.scope(() => adapter, owner);
    const plan = new ReplyPlan({ protocol: adapter.type, group: false, voice: false, quote: false, media: scope });
    const listed = plan.run({ action: "inspect" });
    expect(listed).toContain("notes.txt");
    expect(listed).not.toContain(data);
    expect(listed).not.toContain(root);
    expect(plan.run({ action: "select", resourceId: "../other" })).toContain("error");
    expect(plan.run({ action: "select", resourceId: row.id })).toContain("尚未发送");
    expect(plan.images(["https://example.org/other.png"])).toEqual([]);
    const frames: any[] = [];
    vi.stubGlobal("fetch", async (url: string, opts: RequestInit) => {
        frames.push(JSON.parse(String(opts.body)));
        return Response.json(url.endsWith("/files") ? { file_info: "uploaded" } : { id: "sent" });
    });
    await sendQQ("c2c", "owner", "msg", { text: "附件", ...plan.attachment() }, "fake", vi.fn());
    expect(frames[0]).toEqual({ file_type: 4, file_name: "notes.txt", file_data: data, srv_send_msg: false });
    expect(frames[2].media.file_info).toBe("uploaded");
    expect(store.scope(() => adapter, group).items).toEqual([]);
    expect(store.scope(() => adapter, { ...owner, senderId: "guest", conversationKey: "private:guest" }).items).toEqual([]);
    store.manage(adapter, { action: "remove", id: row.id });
    expect(plan.attachment()).toBeUndefined();
});

it("群素材不可转到其他群、私信或频道，模型选择后重查绑定及内容", () => {
    const [row] = store.manage(adapter, { ...add, group: "g" });
    let current = adapter;
    const scoped = store.scope(() => current, group);
    expect(scoped.resolve(row.id)?.files?.[0].source).toContain(data);
    for (const msg of [owner, { ...group, conversationKey: "dm:g:user" },
        { ...group, replyGroupId: "b", conversationKey: "group:b:user" }])
        expect(store.scope(() => adapter, msg).items).toEqual([]);
    current = { ...adapter, config: { appId: "other" } };
    expect(scoped.resolve(row.id)).toBeUndefined();
    current = adapter;
    const dir = join(root, "reply-media");
    writeFileSync(join(dir, readdirSync(dir)[0], row.id + ".bin"), "changed text");
    expect(scoped.resolve(row.id)).toBeUndefined();
});

it("格式、文件名、大小与平台能力校验，主人换绑后旧资源失效", () => {
    for (const bad of [{ name: "../notes.txt" }, { name: "wrong.png" }, { name: "bad.exe" },
        { data: Buffer.alloc(5242881).toString("base64") }])
        expect(() => store.manage(adapter, { ...add, ...bad })).toThrow();
    expect(() => store.manage({ ...adapter, type: "onebot" }, add)).toThrow();
    const audio = { ...add, name: "hello.mp3", data: Buffer.from("ID3mock").toString("base64") };
    expect(() => store.manage(adapter, audio)).toThrow();
    expect(store.manage(adapter, { ...audio, group: "g" })).toHaveLength(1);
    let current = adapter;
    store.manage(adapter, add);
    const scope = store.scope(() => current, owner);
    current = { ...adapter, ownerAccount: "different" };
    expect(scope.resolve(scope.items[0].id)).toBeUndefined();
});

it("临时附件限本轮主人，校验绑定、容量与过期时间，不写入素材库", () => {
    vi.useFakeTimers();
    try {
        let current = adapter;
        const scope = store.scope(() => current, owner);
        const plan = new ReplyPlan({ protocol: adapter.type, group: false, voice: false, quote: false, media: scope });
        const input = { name: add.name, dataUrl: "data:text/plain;base64," + data };
        expect(plan.tool().function.parameters.properties).toHaveProperty("resourceId");
        expect(store.scope(() => current, group).registerTemporary(input)).toBeUndefined();
        expect(store.scope(() => current, { ...owner, senderId: "guest", conversationKey: "private:guest" })
            .registerTemporary(input)).toBeUndefined();
        for (const invalid of [{ name: "../secret.txt" }, { dataUrl: "https://example.org/a" },
            { dataUrl: "data:image/png;base64," + data }])
            expect(consumeReplyMedia({ replyMedia: { ...input, ...invalid } }, plan)).toMatch(/^error/);
        const result = consumeReplyMedia({ replyMedia: input, debug: data }, plan);
        expect(JSON.stringify(result)).not.toContain(data);
        const { id } = result.replyMedia;
        expect(scope.resolve(id)?.files?.[0].source).toBe(input.dataUrl);
        expect(store.scope(() => current, owner).resolve(id)).toBeUndefined();
        expect(readdirSync(root)).toEqual([]);
        current = { ...adapter, config: { appId: "other" } };
        expect(scope.resolve(id)).toBeUndefined();
        expect(scope.registerTemporary(input)).toBeUndefined();
        current = adapter;
        for (let i = 0; i < 3; i++) expect(scope.registerTemporary(input)).toBeDefined();
        expect(scope.registerTemporary(input)).toBeUndefined();
        plan.run({ action: "select", resourceId: id });
        vi.advanceTimersByTime(300000);
        expect(scope.items).toEqual([]);
        expect(plan.attachment()).toBeUndefined();
    } finally { vi.useRealTimers(); }
});

it("QQ 仅显式选择语音才请求 SILK，旧扩展和伪造语音降级，上传使用语音类型", async () => {
    const plan = new ReplyPlan({ protocol: adapter.type, group: false, voice: true, quote: false });
    expect(plan.voice).toBe(false);
    plan.run({ action: "select", format: "voice" });
    expect(plan.voice).toBe(true);
    const synthesize = vi.fn(async () => ({ durationMs: 500, dataUrl: "data:audio/wav;base64," + data }));
    expect(await synthesizeReply({ synthesize }, "ok", "silk")).toBeNull();
    synthesize.mockResolvedValueOnce({ durationMs: 500, dataUrl: "data:audio/silk;base64," + data });
    expect(await synthesizeReply({ synthesize }, "ok", "silk")).toBeNull();
    const encoded = Buffer.from("\x02#!SILK_V3mock").toString("base64");
    synthesize.mockResolvedValueOnce({ durationMs: 500, dataUrl: "data:audio/silk;base64," + encoded });
    const audio = await synthesizeReply({ synthesize }, "ok", "silk");
    expect(synthesize).toHaveBeenCalledWith({ text: "ok", format: "silk" });
    const frames: any[] = [];
    vi.stubGlobal("fetch", async (url: string, opts: RequestInit) => {
        frames.push(JSON.parse(String(opts.body)));
        return Response.json(url.endsWith("/files") ? { file_info: "voice" } : { id: "sent" });
    });
    await sendQQ("c2c", "owner", "msg", { text: "ok", audio: audio! }, "fake", vi.fn());
    expect(frames[0]).toMatchObject({ file_type: 3, file_data: encoded, srv_send_msg: false });
    expect(frames[2].media.file_info).toBe("voice");
});
