// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { QQHistory } from "./lifecycle";
import { QQOfficialAdapter } from "./qqofficial-adapter";
import { sendQQ } from "./delivery";

afterEach(() => { vi.unstubAllGlobals(); });
const entry = () => ({ app: "a", scene: "c2c", target: "owner", messageId: "m", at: Date.now(),
    reference: "ref", kind: "文本" });
const run = (history: QQHistory, text: string, quote?: string) =>
    history.command(text, "a", "owner", quote, async () => "fake", () => true, vi.fn());

it("撤回仅限本应用主人自己的私聊或本机器人群消息，过期不调用平台", async () => {
    const h = new QQHistory();
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    for (const row of [{ target: "guest" }, { app: "b" }]) {
        const key = h.record({ ...entry(), ...row });
        expect(await run(h, "/撤回 " + key)).toContain("找不到");
    }
    const old = h.record({ ...entry(), at: Date.now() - 120001 });
    expect(await run(h, "/撤回 " + old)).toContain("超过");
    expect(fetcher).not.toHaveBeenCalled();
    const group = h.record({ ...entry(), scene: "group", target: "g" });
    const cmd = "/撤回 " + group;
    const results = await Promise.all([run(h, cmd), run(h, cmd)]);
    expect(results).toEqual(["已撤回", "撤回中"]);
    expect(await run(h, cmd)).toBe("已撤回");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://api.bot.qq.com/v2/groups/g/messages/m",
        expect.objectContaining({ method: "DELETE" }));
});

it("撤回拒绝和超时区分处理，引用索引关联自己的消息", async () => {
    const h = new QQHistory();
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ code: 40062003 }))
        .mockRejectedValueOnce(Error("timeout"));
    vi.stubGlobal("fetch", fetcher);
    h.record(entry());
    expect(await run(h, "/撤回", "ref")).toBe("撤回被拒绝");
    const key = h.record({ ...entry(), messageId: "m2", reference: "ref2" });
    expect(await run(h, "/撤回 " + key)).toBe("撤回结果未知");
    expect(await run(h, "/撤回 " + key)).toBe("撤回结果未知");
    expect(fetcher).toHaveBeenCalledTimes(2);
});

it("混合发送部分成功时保留已确认记录，不暴露原文或平台 ID", async () => {
    const history = new QQHistory();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ file_info: "f" }))
        .mockResolvedValueOnce(Response.json({ id: "platform-id" })).mockRejectedValueOnce(Error("timeout")));
    await expect(sendQQ("c2c", "owner", "original", { text: "secret", images: ["https://example.org/a.png"] },
        "token", vi.fn(), undefined, { appId: "a", history })).rejects.toThrow("已受理 1");
    const list = await run(history, "/消息记录");
    expect(list).toContain("文本");
    expect(list).not.toMatch(/secret|platform-id|图片/);
});

it("只有主人私聊可执行指令，引用撤回实际走 DELETE，管理指令不交给模型", async () => {
    const bot: any = new QQOfficialAdapter({ type: "qqofficial", ownerAccount: "owner", config: { appId: "a" } } as any);
    bot.fetchAccessToken = async () => "fake";
    const onMessage = vi.fn();
    bot.on("message", onMessage);
    const fetcher = vi.fn(async (_url: string, options: RequestInit) =>
        options.method === "DELETE" ? new Response(null, { status: 200 }) : Response.json({ id: "confirmation" }));
    vi.stubGlobal("fetch", fetcher);
    bot.history.record(entry());
    const send = (id: string, sender: string, group = false) => bot.handleEvent(
        group ? "GROUP_AT_MESSAGE_CREATE" : "C2C_MESSAGE_CREATE",
        { id, author: { id: sender }, group_openid: "g", content: "/撤回", message_scene: { ext: [{ ref_msg_idx: "ref" }] } });
    send("one", "guest");
    send("two", "owner", true);
    expect(fetcher).not.toHaveBeenCalled();
    send("three", "owner");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(fetcher.mock.calls[0][0]).toBe("https://api.bot.qq.com/v2/users/owner/messages/m");
    expect(fetcher.mock.calls[0][1].method).toBe("DELETE");
    expect(onMessage).toHaveBeenCalledTimes(2);
});
