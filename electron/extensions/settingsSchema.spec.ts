import { describe, it, expect } from "vitest";
import { normalizeSettingsSchema, validateSettingsValues } from "./settingsSchema";

const schema = {
    type: "object",
    properties: {
        greeting: { type: "string", title: "问候", minLength: 1, maxLength: 20, default: "你好" },
        volume: { type: "integer", title: "音量", minimum: 0, maximum: 100, default: 50 },
        enabled: { type: "boolean", title: "启用", default: true },
        style: { type: "string", title: "风格", enum: ["auto", "calm"], default: "auto" },
        note: { type: "string", title: "备注", format: "textarea" },
        token: { type: "string", title: "令牌", format: "password" },
    },
    required: ["greeting"],
};

describe("扩展设置 schema（通用渲染子集）", () => {
    it("规范化字段并保留默认值/枚举/控件提示", () => {
        const parsed = normalizeSettingsSchema(schema);
        expect(parsed.fields.map(f => f.key)).toEqual(["greeting", "volume", "enabled", "style", "note", "token"]);
        expect(parsed.fields[0]).toMatchObject({ type: "string", title: "问候", required: true, default: "你好", minLength: 1, maxLength: 20 });
        expect(parsed.fields[0].required).toBe(true);
        expect(parsed.fields[1]).toMatchObject({ type: "integer", min: 0, max: 100, default: 50 });
        expect(parsed.fields[3].enum).toEqual(["auto", "calm"]);
        expect(parsed.fields[4].textarea).toBe(true);
        expect(parsed.fields[5].secret).toBe(true);
        expect(parsed.fields[2]).toMatchObject({ type: "boolean", default: true });
    });

    it("拒绝不支持的声明", () => {
        expect(() => normalizeSettingsSchema(null)).toThrow();
        expect(() => normalizeSettingsSchema({ type: "array", properties: {} })).toThrow();
        expect(() => normalizeSettingsSchema({ type: "object", properties: { x: { type: "array" } } })).toThrow();
        expect(() => normalizeSettingsSchema({ type: "object", properties: { x: { type: "number", enum: [1] } } })).toThrow();
        expect(() => normalizeSettingsSchema({ type: "object", properties: { x: { type: "string", default: 1 } } })).toThrow();
        expect(() => normalizeSettingsSchema({ type: "object", properties: { x: { type: "string" } }, required: ["y"] })).toThrow();
        expect(() => normalizeSettingsSchema({ type: "object", properties: { bad: { type: "string", format: "dict" } } })).toThrow();
    });

    it("严格校验值并补默认值", () => {
        const parsed = normalizeSettingsSchema(schema);
        expect(validateSettingsValues(parsed, { greeting: "嗨" })).toEqual({
            greeting: "嗨", volume: 50, enabled: true, style: "auto",
        });
        const requiredOnly = normalizeSettingsSchema({
            type: "object",
            properties: { name: { type: "string", title: "名称" } },
            required: ["name"],
        });
        expect(() => validateSettingsValues(requiredOnly, {})).toThrow(/必填/);
        expect(() => validateSettingsValues(parsed, { greeting: "" })).toThrow(/长度/);
        expect(() => validateSettingsValues(parsed, { greeting: "嗨", extra: 1 })).toThrow(/未声明/);
        expect(() => validateSettingsValues(parsed, { greeting: "嗨", volume: 101 })).toThrow(/最大值/);
        expect(() => validateSettingsValues(parsed, { greeting: "嗨", volume: 1.5 })).toThrow(/整数/);
        expect(() => validateSettingsValues(parsed, { greeting: "嗨", style: "loud" })).toThrow(/可选值/);
        expect(() => validateSettingsValues(parsed, { greeting: "嗨", enabled: "yes" })).toThrow(/布尔/);
        expect(validateSettingsValues(parsed, {}, { partial: true })).toEqual({
            greeting: "你好", volume: 50, enabled: true, style: "auto",
        });
        expect(validateSettingsValues(parsed, { greeting: "嗨", token: "secret" })).toMatchObject({ token: "secret" });
    });
});
