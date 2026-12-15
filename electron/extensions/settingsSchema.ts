// electron/extensions/settingsSchema.ts
// 扩展 settings 贡献的通用表单 schema（JSON Schema 子集）。
// 与核心版 src/extensions/settingsSchema.js 同源生成（由 agent 同步脚本转译）。
//
// 支持的字段类型：string（可配 enum / format=textarea|password / 长度）、
// number、integer、boolean。顶层 type 必须为 object，properties 为字段表，required 为必填项。
// 所有设置值在宿主侧按 schema 严格校验后才会落盘/下发给扩展进程；未知字段拒绝。

export type SettingsFieldType = "string" | "number" | "integer" | "boolean";
export type SettingsValue = string | number | boolean;
export type SettingsValues = Record<string, SettingsValue>;

export type SettingsField = {
    key: string;
    type: SettingsFieldType;
    title: string;
    description?: string;
    required: boolean;
    default?: SettingsValue;
    enum?: string[];
    min?: number;
    max?: number;
    minLength?: number;
    maxLength?: number;
    textarea?: boolean;
    secret?: boolean;
};

export type SettingsSchema = { fields: SettingsField[] };

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_FIELDS = 64;
const MAX_STRING_LENGTH = 20000;
const MAX_DESCRIPTION = 500;
const MAX_TITLE = 120;

function plain(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkStringField(field: SettingsField, value: unknown): string {
    if (typeof value !== "string") throw new Error("设置项「" + field.title + "」需要文本");
    if (value.includes("\0")) throw new Error("设置项「" + field.title + "」包含无效字符");
    if (field.enum && !field.enum.includes(value)) throw new Error("设置项「" + field.title + "」不是可选值");
    const min = field.minLength ?? 0;
    const max = field.maxLength ?? MAX_STRING_LENGTH;
    if (value.length < min || value.length > max) throw new Error("设置项「" + field.title + "」长度超出范围");
    return value;
}

function checkNumberField(field: SettingsField, value: unknown): number {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("设置项「" + field.title + "」需要数字");
    if (field.type === "integer" && !Number.isInteger(value)) throw new Error("设置项「" + field.title + "」需要整数");
    if (field.min !== undefined && value < field.min) throw new Error("设置项「" + field.title + "」小于最小值");
    if (field.max !== undefined && value > field.max) throw new Error("设置项「" + field.title + "」大于最大值");
    return value;
}

function checkFieldValue(field: SettingsField, value: unknown): SettingsValue {
    if (field.type === "string") return checkStringField(field, value);
    if (field.type === "number" || field.type === "integer") return checkNumberField(field, value);
    if (typeof value !== "boolean") throw new Error("设置项「" + field.title + "」需要布尔值");
    return value;
}

export function normalizeSettingsSchema(schema: unknown): SettingsSchema {
    if (!plain(schema)) throw new Error("设置 schema 必须是对象");
    if (schema.type !== undefined && schema.type !== "object") throw new Error("设置 schema 的 type 必须为 object");
    const props = schema.properties === undefined ? {} : schema.properties;
    if (!plain(props)) throw new Error("设置 schema 的 properties 必须是对象");
    const keys = Object.keys(props);
    if (keys.length > MAX_FIELDS) throw new Error("单组设置最多 " + MAX_FIELDS + " 项");
    const requiredRaw = schema.required === undefined ? [] : schema.required;
    if (!Array.isArray(requiredRaw) || requiredRaw.some(key => typeof key !== "string")) {
        throw new Error("设置 schema 的 required 必须是字段名数组");
    }
    const required = new Set(requiredRaw as string[]);
    for (const key of required) {
        if (!keys.includes(key)) throw new Error("必填设置项未在 properties 中声明：" + key);
    }
    const fields: SettingsField[] = [];
    for (const key of keys) {
        if (!KEY_RE.test(key)) throw new Error("设置项名称不合法：" + key);
        const raw = props[key];
        if (!plain(raw)) throw new Error("设置项 " + key + " 必须是对象");
        const type = raw.type;
        if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
            throw new Error("设置项 " + key + " 的类型不受支持");
        }
        const title = typeof raw.title === "string" && raw.title.trim()
            ? raw.title.trim().slice(0, MAX_TITLE) : key;
        const field: SettingsField = { key, type, title, required: required.has(key) };
        const description = typeof raw.description === "string" ? raw.description.trim().slice(0, MAX_DESCRIPTION) : "";
        if (description) field.description = description;

        if (type === "string") {
            if (raw.enum !== undefined) {
                if (!Array.isArray(raw.enum) || !raw.enum.length || raw.enum.length > 100 ||
                    raw.enum.some(item => typeof item !== "string" || !item.length || item.length > 200)) {
                    throw new Error("设置项 " + key + " 的 enum 仅支持非空字符串数组");
                }
                field.enum = [...new Set(raw.enum as string[])];
            }
            const minLength = raw.minLength === undefined ? 0 : raw.minLength;
            const maxLength = raw.maxLength === undefined ? MAX_STRING_LENGTH : raw.maxLength;
            if (typeof minLength !== "number" || !Number.isInteger(minLength) || minLength < 0 ||
                typeof maxLength !== "number" || !Number.isInteger(maxLength) || maxLength < minLength || maxLength > MAX_STRING_LENGTH) {
                throw new Error("设置项 " + key + " 的长度范围无效");
            }
            field.minLength = minLength;
            field.maxLength = maxLength;
            if (raw.format !== undefined && raw.format !== "textarea" && raw.format !== "password") {
                throw new Error("设置项 " + key + " 的 format 不受支持");
            }
            if (raw.format === "textarea") field.textarea = true;
            if (raw.format === "password") field.secret = true;
        } else if (type === "number" || type === "integer") {
            if (raw.enum !== undefined) throw new Error("设置项 " + key + " 不支持数值 enum");
            const min = raw.minimum === undefined ? undefined : raw.minimum;
            const max = raw.maximum === undefined ? undefined : raw.maximum;
            if (min !== undefined && (typeof min !== "number" || !Number.isFinite(min))) throw new Error("设置项 " + key + " 的最小值无效");
            if (max !== undefined && (typeof max !== "number" || !Number.isFinite(max))) throw new Error("设置项 " + key + " 的最大值无效");
            if (min !== undefined && max !== undefined && min > max) throw new Error("设置项 " + key + " 的最小值大于最大值");
            if (min !== undefined) field.min = min;
            if (max !== undefined) field.max = max;
        }

        if (raw.default !== undefined) {
            field.default = checkFieldValue(field, raw.default);
        }
        fields.push(field);
    }
    return { fields };
}

/** 按 schema 清理并校验值；partial=true 时不要求必填项，缺失项不补（仅补默认值）。 */
export function validateSettingsValues(
    schema: SettingsSchema,
    input: unknown,
    opts: { partial?: boolean } = {},
): SettingsValues {
    if (!plain(input)) throw new Error("设置值必须是对象");
    const byKey = new Map(schema.fields.map(field => [field.key, field]));
    for (const key of Object.keys(input)) {
        if (!byKey.has(key)) throw new Error("包含未声明的设置项：" + key);
    }
    const out: SettingsValues = {};
    for (const field of schema.fields) {
        if (Object.prototype.hasOwnProperty.call(input, field.key) && input[field.key] !== undefined) {
            out[field.key] = checkFieldValue(field, input[field.key]);
        } else if (field.default !== undefined) {
            out[field.key] = field.default;
        } else if (field.required && !opts.partial) {
            throw new Error("缺少必填设置项：" + field.title);
        }
    }
    return out;
}
