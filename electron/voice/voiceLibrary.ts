// electron/voice/voiceLibrary.ts
// 音色库管理的宿主兼容入口。
// 音色目录与下载/删除/进度逻辑已迁到 kirari-ext-voice 插件（speech.tts 服务的
// listLibs / downloadLib / removeLib / progress / cancelDownload 方法）；
// 宿主只保留扩展发现、权限判断、IPC 与“打开目录”这类桌面壳能力。

import * as fs from "node:fs";
import * as path from "node:path";
import { getExtensionHost, getService } from "../extensions";

export interface VoiceLibInfo {
    id: string;
    name: string;
    sizeBytes: number;
    archive?: string;
    sources: string[];
    license: string;
    description: string;
}
export interface VoiceLibStatus extends VoiceLibInfo {
    installed: boolean;
    installedBytes?: number;
    manual?: boolean;
}

const DEFAULT_PACK = "com.akisaki.voice.aishell3";

function tts() {
    return getService<{
        listLibs(): Promise<VoiceLibStatus[]>;
        downloadLib(libId: string): Promise<{ ok: boolean; error?: string }>;
        removeLib(libId: string): Promise<{ ok: boolean; error?: string }>;
        progress(): Promise<string>;
        cancelDownload(libId: string): Promise<boolean>;
    }>("speech.tts");
}

async function resolvePackDir(packId = DEFAULT_PACK): Promise<string | null> {
    const host = getExtensionHost();
    if (!host) return null;
    const found = await host.scan();
    const hit = found.find((item) => !item.error && item.manifest.id === packId);
    return hit ? hit.dir : null;
}

export async function listVoiceLibs(): Promise<VoiceLibStatus[]> {
    const svc = tts();
    if (!svc) return [];
    return await svc.listLibs();
}

export async function getVoiceDownloadProgress(): Promise<string> {
    const svc = tts();
    if (!svc) return "";
    try { return await svc.progress(); } catch { return ""; }
}

export async function cancelVoiceDownload(libId: string): Promise<boolean> {
    const svc = tts();
    if (!svc) return false;
    try { return await svc.cancelDownload(libId); } catch { return false; }
}

export async function downloadVoiceLib(
    libId: string,
    _opts?: { onProgress?: (msg: string) => void } | string,
): Promise<{ ok: boolean; error?: string }> {
    const svc = tts();
    if (!svc) return { ok: false, error: "语音扩展包未安装或未加载" };
    return await svc.downloadLib(libId);
}

export async function removeVoiceLib(libId: string): Promise<{ ok: boolean; error?: string }> {
    const svc = tts();
    if (!svc) return { ok: false, error: "语音扩展包未安装或未加载" };
    return await svc.removeLib(libId);
}

/** 打开音色库目录（资源管理器），方便手动放置。 */
export async function openVoicesFolder(): Promise<boolean> {
    const packDir = await resolvePackDir();
    if (!packDir) return false;
    const dir = path.join(packDir, "voices");
    fs.mkdirSync(dir, { recursive: true });
    const { shell } = await import("electron");
    shell.openPath(dir);
    return true;
}
