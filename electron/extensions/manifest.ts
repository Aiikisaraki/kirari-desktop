// electron/extensions/manifest.ts
//
// 清单校验 + 目录扫描。
//
// manifest 是**扩展包提供的**数据，属于不可信输入。这里默认严格：
//   · engine.command 只允许包目录内相对路径（否则一个"扩展包"就能 spawn 任意可执行文件）
//   · 贡献 id 必须是命名空间风格，避免两个包抢同一个 service id 时静默互相覆盖
//   · 认不出的贡献类型直接忽略，不因此拒绝整包（向前兼容）

import * as fs from "fs";
import * as path from "path";
import { parseManifest, type ExtensionManifest } from "./protocol";
export { parseManifest, ExtensionManifestError, ALLOWED_PERMISSIONS } from "./protocol";

/** 扫出的一枚候选扩展包。 */
export interface DiscoveredExtension {
    manifest: ExtensionManifest;
    /** 扩展包根目录（绝对路径），sidecar 的 cwd 就是它 */
    dir: string;
    /** 校验失败的包也返回，好让设置页能显示"这个包装不上、原因是什么" */
    error?: string;
}

/**
 * 扫描扩展根目录下的一层子目录，找 manifest.json。
 *
 * 只扫一层：不允许"包里的包"，避免出现来路不明的执行入口。
 * 目录不存在返回空数组（首次启动的常见状态，不是错误）。
 */
export async function discoverExtensions(rootDir: string): Promise<DiscoveredExtension[]> {
    const out: DiscoveredExtension[] = [];
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(rootDir, entry.name);
        const manifestPath = path.join(dir, "manifest.json");
        let text: string;
        try {
            text = await fs.promises.readFile(manifestPath, "utf-8");
        } catch {
            continue; // 没有 manifest.json 的目录不是扩展包
        }
        try {
            out.push({ manifest: parseManifest(JSON.parse(text)), dir });
        } catch (err) {
            out.push({
                // 校验失败也给个占位清单，设置页才能显示目录名与原因
                manifest: {
                    id: entry.name,
                    name: entry.name,
                    version: "0.0.0",
                    apiVersion: 0,
                    engine: { runtime: "sidecar", protocol: "jsonrpc-stdio@1", command: "" },
                    contributions: [],
                },
                dir,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return out;
}
