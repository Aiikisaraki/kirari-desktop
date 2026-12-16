import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

type Adapter = { id: string; type: string; ownerAccount?: string | null; config?: Record<string, unknown> };
type Kind = "image" | "audio" | "video" | "file";
type Meta = {
    id: string; name: string; kind: Kind; mime: string; size: number; digest: string;
    group: string; binding: string;
};
type Request = { action: string; id?: string; name?: string; group?: string; data?: string };
const limit = 5 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const types = new Map<string, [Kind, string]>([
    ["png", ["image", "image/png"]], ["jpg", ["image", "image/jpeg"]], ["jpeg", ["image", "image/jpeg"]],
    ["mp3", ["audio", "audio/mpeg"]], ["wav", ["audio", "audio/wav"]], ["silk", ["audio", "audio/silk"]],
    ["mp4", ["video", "video/mp4"]], ["pdf", ["file", "application/pdf"]], ["txt", ["file", "text/plain"]],
]);
function binding(a: Adapter, group: string) {
    const cfg = a.config || {};
    const endpoint = a.type === "qqofficial" ? cfg.appId || cfg.appid || cfg.clientId : cfg.wsUrl;
    return hash(JSON.stringify([a.id, a.type, endpoint, group || a.ownerAccount]));
}
function supported(a: Adapter, group: string, kind: Kind, mime: string) {
    if (a.type === "onebot") return kind === "image" || (kind === "audio" && !group);
    return a.type === "qqofficial" && (kind !== "audio" || !!group || mime === "audio/silk");
}
export function signature(ext: string, b: Buffer) {
    const head = b.subarray(0, 16).toString("latin1");
    switch (ext) {
        case "png": return b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
        case "jpg": case "jpeg": return b[0] === 255 && b[1] === 216 && b[2] === 255;
        case "mp4": return head.slice(4, 8) === "ftyp";
        case "wav": return head.startsWith("RIFF") && head.slice(8, 12) === "WAVE";
        case "mp3": return head.startsWith("ID3") || (b[0] === 255 && (b[1] & 224) === 224);
        case "silk": return /^\x02?#!SILK_V3/.test(head);
        case "pdf": return head.startsWith("%PDF-");
        case "txt": return !b.includes(0) && !b.toString("utf8").includes("\uFFFD");
        default: return false;
    }
}

function parseMedia(adapter: Adapter, group: string, req: Pick<Request, "name" | "data">) {
    const name = String(req.name || "").trim();
    const ext = name.split(".").pop()?.toLowerCase() || "";
    const spec = types.get(ext);
    if (!spec || !/^[^\\/:*?"<>|\x00-\x1f]{1,96}\.[a-zA-Z0-9]+$/.test(name) ||
        !supported(adapter, group, spec[0], spec[1])) throw new Error("文件名或当前会话格式不支持");
    if (typeof req.data !== "string" || req.data.length > 7000000) throw new Error("文件超过限制");
    const bytes = Buffer.from(req.data, "base64");
    if (!bytes.length || bytes.length > limit || bytes.toString("base64") !== req.data || !signature(ext, bytes))
        throw new Error("请检查文件格式与大小，单个文件最大 5 MB");
    const id = randomUUID();
    const row: Meta = { id, name, kind: spec[0], mime: spec[1], size: bytes.length,
        digest: hash(bytes), group, binding: binding(adapter, group) };
    return { row, bytes };
}
function attachment(row: Meta, bytes: Buffer) {
    const source = "data:" + row.mime + ";base64," + bytes.toString("base64");
    if (row.kind === "image") return { images: [source] };
    if (row.kind === "audio") return { audio: { dataUrl: source } };
    return { files: [{ name: row.name, source, kind: row.kind }] };
}

export class ReplyMedia {
    private dir: string;
    constructor(root: string, adapterId: string) {
        this.dir = path.join(root, "reply-media", hash(adapterId));
    }
    private list(): Meta[] {
        if (!fs.existsSync(this.dir)) return [];
        const rows: Meta[] = [];
        for (const file of fs.readdirSync(this.dir)) {
            if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
            try {
                const p = path.join(this.dir, file);
                const stat = fs.lstatSync(p);
                if (!stat.isFile() || stat.size > 4096) continue;
                const row = JSON.parse(fs.readFileSync(p, "utf8"));
                if (row.id + ".json" === file && typeof row.name === "string" && typeof row.group === "string") rows.push(row);
            } catch { /* Ignore incomplete metadata. */ }
        }
        return rows;
    }
    manage(adapter: Adapter, req: Request) {
        const rows = this.list();
        if (req.action === "remove") {
            const row = rows.find(r => r.id === req.id);
            if (!row) throw new Error("找不到该素材");
            fs.unlinkSync(path.join(this.dir, row.id + ".json"));
            fs.rmSync(path.join(this.dir, row.id + ".bin"), { force: true });
        } else if (req.action === "add") {
            if (rows.length >= 40) throw new Error("每个适配器最多 40 个素材");
            if (req.group !== undefined && typeof req.group !== "string") throw new Error("群标识无效");
            const group = String(req.group || "").trim();
            if (group && !(adapter.type === "onebot" ? /^\d{1,20}$/ : /^[a-zA-Z0-9_-]{1,128}$/).test(group))
                throw new Error("群标识无效");
            if (!group && !adapter.ownerAccount) throw new Error("请先绑定主人");
            const { row, bytes } = parseMedia(adapter, group, req);
            const id = row.id;
            fs.mkdirSync(this.dir, { recursive: true });
            const file = path.join(this.dir, id + ".bin");
            fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
            try { fs.writeFileSync(path.join(this.dir, id + ".json"), JSON.stringify(row), { flag: "wx", mode: 0o600 }); }
            catch (e) { fs.unlinkSync(file); throw e; }
        } else if (req.action !== "list") throw new Error("未知素材操作");
        return this.list().map(({ id, name, kind, size, group, binding: saved }) =>
            ({ id, name, kind, size, group, active: saved === binding(adapter, group) }));
    }

    scope(current: () => Adapter | undefined, msg: { isGroup: boolean; replyGroupId?: string; senderId: string; conversationKey: string }) {
        const group = msg.isGroup ? msg.replyGroupId : "";
        const allowed = (row: Meta) => {
            const a = current();
            if (!a || row.group !== group || !supported(a, row.group, row.kind, row.mime)) return false;
            if (msg.isGroup ? !group || !msg.conversationKey.startsWith("group:" + group + ":") :
                !msg.senderId || a.ownerAccount !== msg.senderId || msg.conversationKey !== "private:" + msg.senderId) return false;
            return row.binding === binding(a, row.group);
        };
        let rows: Meta[] = [];
        try { rows = this.list().filter(allowed); }
        catch { /* An unavailable library must not interrupt normal conversation. */ }
        const initial = current();
        const key = initial && !msg.isGroup && msg.senderId && initial.ownerAccount === msg.senderId &&
            msg.conversationKey === "private:" + msg.senderId ? binding(initial, "") : undefined;
        const temporary = new Map<string, ReturnType<typeof parseMedia>>();
        const summary = ({ id, name, kind }: Meta) => ({ id, name, kind });
        let deadline = Infinity;
        let timer: ReturnType<typeof setTimeout> | undefined;
        function close() {
            temporary.clear();
            clearTimeout(timer);
            deadline = 0;
        }
        function active() {
            const a = current();
            return key && a && Date.now() < deadline && key === binding(a, "") ? a : undefined;
        }
        return {
            close,
            canRegister: !!key,
            get items() {
                const extra = active() ? Array.from(temporary.values(), entry => summary(entry.row)) : [];
                return rows.map(summary).concat(extra);
            },
            registerTemporary(input: unknown) {
                const a = active();
                if (!a || temporary.size >= 4 || !input || typeof input !== "object") return;
                const { name, dataUrl } = input as Record<string, unknown>;
                if (typeof name !== "string" || typeof dataUrl !== "string" || dataUrl.length > 7000000) return;
                const prefix = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/.exec(dataUrl);
                if (!prefix) return;
                const entry = parseMedia(a, "", { name, data: dataUrl.slice(prefix[0].length) });
                const total = Array.from(temporary.values()).reduce((n, e) => n + e.bytes.length, entry.bytes.length);
                if (total > limit || prefix[1] !== entry.row.mime || !allowed(entry.row)) return;
                if (!timer) {
                    deadline = Date.now() + 300000;
                    timer = setTimeout(close, 300000);
                    timer.unref?.();
                }
                temporary.set(entry.row.id, entry);
                return summary(entry.row);
            },
            resolve: (id: string) => {
                const entry = temporary.get(id);
                if (entry && active() && allowed(entry.row)) return attachment(entry.row, entry.bytes);
                const row = rows.find(r => r.id === id);
                if (!row || !allowed(row) || !fs.existsSync(path.join(this.dir, id + ".json"))) return;
                const file = path.join(this.dir, id + ".bin");
                const st = fs.lstatSync(file);
                if (!st.isFile() || st.size !== row.size || st.size > limit) return;
                const bytes = fs.readFileSync(file);
                if (hash(bytes) !== row.digest) return;
                return attachment(row, bytes);
            },
        };
    }
}
export type MediaScope = ReturnType<ReplyMedia["scope"]>;
