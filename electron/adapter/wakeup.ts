import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const day = 86400000;
const localDay = (at: number) => Math.floor((at + 8 * 3600000) / day);

// QQ documents "当天" without a timezone. Use China calendar days.
export function wakeupWindow(at: number, now: number) {
    if (!Number.isFinite(at) || at <= 0 || now < at) return -1;
    const age = localDay(now) - localDay(at);
    return age === 0 ? 0 : age < 3 ? 1 : age < 7 ? 2 : age < 30 ? 3 : -1;
}

export class WakeupLedger {
    private dir: string;
    constructor(root: string, appId: string, owner: string) {
        if (!appId?.trim() || !owner?.trim()) throw new Error("缺少召回身份");
        const key = createHash("sha256").update(JSON.stringify([appId.trim(), owner.trim()])).digest("hex");
        this.dir = path.join(root, "qq-wakeup", key);
    }

    private anchor() {
        try { return Number(fs.readFileSync(path.join(this.dir, "interaction"), "utf8")); }
        catch { return 0; }
    }

    observe(at: number, now = Date.now()) {
        if (wakeupWindow(at, now) < 0 || at <= this.anchor()) return;
        fs.mkdirSync(this.dir, { recursive: true });
        const tmp = path.join(this.dir, randomUUID());
        fs.writeFileSync(tmp, String(at), { mode: 0o600 });
        fs.renameSync(tmp, path.join(this.dir, "interaction"));
    }

    available(now = Date.now()) {
        const at = this.anchor();
        const window = wakeupWindow(at, now);
        if (window < 0) return;
        const file = path.join(this.dir, localDay(at) + "-" + window + ".used");
        if (!fs.existsSync(file)) return { at, window, file };
    }

    claim(expected: number, now = Date.now()) {
        const slot = this.available(now);
        if (!slot || slot.at !== expected) return false;
        try {
            fs.writeFileSync(slot.file, String(now), { flag: "wx", mode: 0o600 });
            return true;
        } catch { return false; }
    }
}
