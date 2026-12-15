// 资源设置页验收：用内存资源库替身驱动真实的 Vue 设置页，验证确认、启停、冲突草稿与人格模板行为。
import { describe, it, expect, vi, afterEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

type Row = {
    id: string; key: string; kind: string; title: string; version: string;
    sourceVersion: string | null; modified: boolean; enabled: boolean; requires: string[];
    summary?: string; text?: string;
};
type Library = { revision: string; rows: Row[]; text?: string };

function button(wrapper: ReturnType<typeof mount>, text: string) {
    return wrapper.findAll("button").find(item => item.text().includes(text));
}

function fakeLibrary(initial: Row[] = []) {
    let sequence = 1;
    let revision = "1";
    let rows: Row[] = initial.map(row => ({ ...row }));
    const bump = () => { revision = String(++sequence); };
    const publicRows = () => rows.map(({ text: _text, ...row }) => row);
    const resources = vi.fn(async (input: Record<string, unknown>): Promise<Library> => {
        const { action, id, key, text } = input;
        if (!["list", "view", "template"].includes(String(action)) && input.revision !== revision) {
            throw new Error("资源库已变更，请刷新后重试");
        }
        const row = rows.find(item => item.id === id);
        if (action === "list") return { revision, rows: publicRows() };
        if (action === "view") {
            return { revision, rows: publicRows(), text: row?.kind === "mcp" ? '{"env":{"TOKEN":"••••••"}}' : row?.text || "" };
        }
        if (action === "template") return { revision, rows: publicRows(), text: row?.text || "" };
        if (action === "import") {
            const isMcp = String(key).endsWith("/local");
            bump();
            rows.push({
                id: "copy-" + sequence, key: String(key), kind: isMcp ? "mcp" : "persona",
                title: isMcp ? "演示 MCP" : "安静陪伴", version: "1.0.0", sourceVersion: "1.0.0",
                modified: false, enabled: false, requires: [],
                summary: isMcp ? "本地命令 · node（1 个参数）" : undefined,
                text: isMcp ? '{"env":{"TOKEN":"secret-value"}}' : "人格模板正文",
            });
        } else {
            if (!row) throw new Error("找不到导入副本");
            if (action === "enable") {
                if (row.kind === "mcp" && input.allowRun !== true) throw new Error("启用 MCP 需要主人确认");
                row.enabled = true;
            } else if (action === "disable") {
                row.enabled = false;
            } else if (action === "edit") {
                row.text = String(text || "");
                row.enabled = false;
                row.modified = true;
            }
            bump();
        }
        return { revision, rows: publicRows() };
    });
    return { resources, bump, getRevision: () => revision };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("扩展资源管理界面", () => {
    it("导入 MCP 副本、确认后启用、停用，并在冲突时保留草稿", async () => {
        const library = fakeLibrary();
        const confirm = vi.fn(() => true);
        vi.stubGlobal("confirm", confirm);
        const pack = {
            id: "com.example.ui-demo", name: "界面演示包", version: "1.0.0", keys: [], state: "未启动", reasons: [], active: false,
            resources: [
                { key: "com.example.ui-demo/resource/local", kind: "mcp", title: "演示 MCP", requires: [], reason: "" },
                { key: "com.example.ui-demo/resource/calm", kind: "persona", title: "安静陪伴", requires: [], reason: "" },
            ],
        };
        vi.stubGlobal("extApi", {
            control: vi.fn(async () => undefined),
            inventory: vi.fn(async () => ({ packs: [pack], services: [], issues: [] })),
            permissions: vi.fn(async () => []),
            providers: vi.fn(async () => ({ rows: [], issues: [] })),
            resources: library.resources,
        });
        const { default: ProviderSettings } = await import("./ProviderSettings.vue");
        const wrapper = mount(ProviderSettings);
        await flushPromises();

        await button(wrapper, "导入副本")!.trigger("click");
        await flushPromises();
        expect(wrapper.text()).toContain("本地命令 · ");
        expect(wrapper.text()).not.toContain("secret-value");

        await button(wrapper, "启用")!.trigger("click");
        await flushPromises();
        expect(confirm).toHaveBeenCalled();
        expect(library.resources.mock.calls.at(-1)![0]).toMatchObject({ action: "enable", allowRun: true });
        expect(wrapper.text()).toContain("已启用");

        await button(wrapper, "停用")!.trigger("click");
        await flushPromises();
        expect(wrapper.text()).toContain("已停用");

        // 另一端的并发修改令 revision 过期：报错后草稿必须还在编辑框里
        await button(wrapper, "查看与编辑")!.trigger("click");
        await flushPromises();
        const textarea = wrapper.find("textarea");
        expect(textarea.exists()).toBe(true);
        expect((textarea.element as HTMLTextAreaElement).value).toContain("••••••");
        library.bump();
        await textarea.setValue("owner draft");
        await button(wrapper, "保存并停用")!.trigger("click");
        await flushPromises();
        expect(wrapper.text()).toContain("资源库已变更，请刷新后重试");
        expect((wrapper.find("textarea").element as HTMLTextAreaElement).value).toBe("owner draft");
    });

    it("人格模板只填入草稿，不自动覆盖或保存", async () => {
        const library = fakeLibrary([{
            id: "tpl", key: "com.example.ui-demo/resource/calm", kind: "persona", title: "安静陪伴",
            version: "1.0.0", sourceVersion: "1.0.0", modified: false, enabled: true, requires: [],
            text: "模板人格内容",
        }]);
        const confirm = vi.fn(() => false);
        const setModelConfig = vi.fn(async (patch: Record<string, unknown>) => ({ basePersona: patch.basePersona }));
        vi.stubGlobal("confirm", confirm);
        vi.stubGlobal("extApi", { resources: library.resources });
        vi.stubGlobal("tokenApi", {
            getModelConfig: vi.fn(async () => ({ basePersona: "原有人格" })),
            setModelConfig,
            onModelConfigChanged: vi.fn(),
        });
        vi.stubGlobal("careApi", {
            settings: vi.fn(async () => ({ response: "auto", sparse: false, gap: 0 })),
            personaSuggestion: vi.fn(async () => ({})),
        });
        const { default: PersonaSettings } = await import("./PersonaSettings.vue");
        const wrapper = mount(PersonaSettings);
        await flushPromises();
        expect((wrapper.find("#persona").element as HTMLTextAreaElement).value).toBe("原有人格");
        const fill = button(wrapper, "填入草稿 · 安静陪伴");
        expect(fill).toBeTruthy();
        await fill!.trigger("click");
        await flushPromises();
        expect(confirm).toHaveBeenCalled();
        expect((wrapper.find("#persona").element as HTMLTextAreaElement).value).toBe("原有人格");
        expect(setModelConfig).not.toHaveBeenCalled();

        confirm.mockReturnValue(true);
        await fill!.trigger("click");
        await flushPromises();
        expect((wrapper.find("#persona").element as HTMLTextAreaElement).value).toBe("模板人格内容");
        expect(setModelConfig).not.toHaveBeenCalled();
        const save = wrapper.findAll("button").find(item => item.text().trim() === "保存");
        await save!.trigger("click");
        await flushPromises();
        expect(setModelConfig).toHaveBeenCalledWith({ basePersona: "模板人格内容" });
    });

    it("记忆素材副本可启用并显示类别摘要", async () => {
        const library = fakeLibrary([{
            id: "mem", key: "com.example.ui-demo/resource/memory", kind: "memory", title: "海边小镇背景",
            version: "1.0.0", sourceVersion: "1.0.0", modified: false, enabled: false, requires: [],
            summary: "插件背景", text: '{"category":"background","content":"海边小镇"}',
        }]);
        vi.stubGlobal("extApi", {
            control: vi.fn(async () => undefined),
            inventory: vi.fn(async () => ({ packs: [], services: [], issues: [] })),
            permissions: vi.fn(async () => []),
            providers: vi.fn(async () => ({ rows: [], issues: [] })),
            resources: library.resources,
        });
        const { default: ProviderSettings } = await import("./ProviderSettings.vue");
        const wrapper = mount(ProviderSettings);
        await flushPromises();
        expect(wrapper.text()).toContain("插件背景");
        await button(wrapper, "启用")!.trigger("click");
        await flushPromises();
        expect(library.resources.mock.calls.at(-1)![0]).toMatchObject({ action: "enable" });
        expect(library.resources.mock.calls.at(-1)![0].allowRun).toBeUndefined();
        expect(wrapper.text()).toContain("已启用");
    });

    it("插件设置按 schema 通用渲染、保存并保留失败的草稿", async () => {
        let rows = [{
            packId: "demo.settings", packName: "演示设置包", packVersion: "1.0.0", id: "voice", title: "语音设置",
            description: "测试说明", active: true,
            fields: [
                { key: "greeting", type: "string", title: "问候", required: true, default: "你好", minLength: 1, maxLength: 20 },
                { key: "volume", type: "integer", title: "音量", required: false, min: 0, max: 100 },
                { key: "enabled", type: "boolean", title: "启用", required: false },
                { key: "style", type: "string", title: "风格", required: false, enum: ["auto", "calm"] },
                { key: "token", type: "string", title: "令牌", required: false, secret: true },
            ],
            values: { greeting: "你好", volume: 50, enabled: true, style: "auto", token: "" },
        }];
        let fail = false;
        const settings = vi.fn(async (packId?: string, id?: string, values?: Record<string, unknown>) => {
            if (fail) throw new Error("设置项「音量」大于最大值");
            if (packId && id && values) rows = rows.map(row => row.id === id ? { ...row, values: values as typeof row.values } : row);
            return { rows, issues: [] };
        });
        vi.stubGlobal("extApi", {
            control: vi.fn(async () => undefined),
            inventory: vi.fn(async () => ({ packs: [], services: [], issues: [] })),
            permissions: vi.fn(async () => []),
            providers: vi.fn(async () => ({ rows: [], issues: [] })),
            resources: vi.fn(async () => ({ revision: "1", rows: [] })),
            settings,
        });
        const { default: ProviderSettings } = await import("./ProviderSettings.vue");
        const wrapper = mount(ProviderSettings);
        await flushPromises();
        expect(wrapper.text()).toContain("语音设置");
        expect(wrapper.find('[id="demo.settings/voice-greeting"]').exists()).toBe(true);
        expect(wrapper.find('[id="demo.settings/voice-volume"]').element.tagName).toBe("INPUT");
        expect((wrapper.find('[id="demo.settings/voice-volume"]').element as HTMLInputElement).type).toBe("number");
        expect((wrapper.find('[id="demo.settings/voice-token"]').element as HTMLInputElement).type).toBe("password");
        expect(wrapper.find('[id="demo.settings/voice-style"]').element.tagName).toBe("SELECT");
        const checkbox = wrapper.find('[id="demo.settings/voice-enabled"]');
        expect((checkbox.element as HTMLInputElement).checked).toBe(true);

        await wrapper.find('[id="demo.settings/voice-greeting"]').setValue("嗨");
        await wrapper.find('[id="demo.settings/voice-volume"]').setValue("80");
        await checkbox.setValue(false);
        await wrapper.find('[id="demo.settings/voice-style"]').setValue("calm");
        await button(wrapper, "保存插件设置")!.trigger("click");
        await flushPromises();
        expect(settings).toHaveBeenLastCalledWith("demo.settings", "voice", {
            greeting: "嗨", volume: 80, enabled: false, style: "calm", token: "",
        });
        expect(wrapper.text()).toContain("已保存");

        fail = true;
        await wrapper.find('[id="demo.settings/voice-greeting"]').setValue("草稿保留");
        await button(wrapper, "保存插件设置")!.trigger("click");
        await flushPromises();
        expect(wrapper.text()).toContain("大于最大值");
        expect((wrapper.find('[id="demo.settings/voice-greeting"]').element as HTMLInputElement).value).toBe("草稿保留");
    });
});
