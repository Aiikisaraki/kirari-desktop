import { monitorScenes } from "./deviceScenes";
import { stillAppropriate } from "./ownerState";
import { ReplyMedia } from "./adapter/media";
import { QQOfficialAdapter } from "./adapter/qqofficial-adapter";
import { buildPersonaBlock } from "./ai/reply/persona";
import { buildCharter } from "./ai/reply/charter";
import { analysisModel } from "./ai/analysisModel";
import { Care } from "./care";
import { suggestPersonaBehavior, analyzeCareTurn, judgeMood, suggestPreferences, judgeFollowUp } from "./ai/memoryJudge";
import { environment } from "./environment";
import { powerMonitor } from "electron";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, protocol, screen, shell, Tray } from "electron";
import type { OpenDialogOptions, ProtocolResponse } from "electron";
import fs from "fs";
import path from "path";

// 将自定义协议注册为「标准安全协议」，使渲染进程可以直接用
// fetch() / new Image() / CSS url() 等方式加载 avatar:// / pet:// 资源，
// 避免依赖 IPC 兜底，也修复自定义协议在打包后因 file:// origin 被拦截的问题。
// 必须在 app.ready 之前调用。
protocol.registerSchemesAsPrivileged([
  { scheme: "avatar", privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
  { scheme: "pet", privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);
import extract from "extract-zip";
import { ChatSessionService, type ChatStateSnapshot } from "./chat-session-service";
// 阶段 C：持久化定时任务调度器（提醒落库、重启补跑不丢）。
import * as scheduledJobsService from "./ai/services/scheduledJobsService";
// 阶段 E：每日简报落库调度（每 uid × 08/16/22 三档）+ 简报生成。
import * as briefSchedule from "./ai/services/briefSchedule";
import * as workspaceTask from "./ai/services/workspaceTask";
import * as presenceSchedule from "./ai/presence/presenceSchedule";
import { decideOutreach } from "./ai/presence/presencePolicy";
import { summarizePresence, loadOrInitPresenceState } from "./ai/presence/presenceIO";
import * as aiToolRouting from "./ai/services/toolRouting";
import * as aiCapabilities from "./ai/capabilities/registry";
import { ExtensionHost, getExtensionHost, setExtensionHost } from "./extensions";
import * as voiceLibrary from "./voice/voiceLibrary";
import { getOwnerKey, samePerson, sceneFromSessionId } from "./ai/services/ownerIdentity";
import * as dailyBriefingService from "./ai/services/dailyBriefingService";
import { AdapterManager, getAdapter } from "./adapter/adapter-manager";
import type { AdapterConfig, AdapterStatus, BotIncoming } from "./adapter/types";
import { registerFrontendTools, initEngine, shutdownEngine, chat as engineChat, ensureContext } from "./ai/engine";
import { NetManager, SYNC_FIELDS } from "kirari-net";
import type { HostExecutor, RelayBackfill } from "kirari-net";
import { setupNetIpc } from "./net/ipc";
import { currentBehavior, getSessionMessages, saveMessage as saveChatMessage, LOCAL_UID } from "./ai/db/storage";
import { buildProactiveRunnerMessages, createProactiveConversationContext, createSafeConversationContextProvider, runProactiveSingleStep } from "./ai/conversationContext";
import { isOwnerLocalSession } from "./ai/presence/presenceHooks";
import { readInteraction, writeInteraction } from "./biliIpc";
import { ensureLocalSessionId } from "./ai/local-session";
import { migrateLegacyChatJson } from "./ai/migrate/legacy-chat";
import { migrateLegacyChatDb } from "./ai/migrate/legacy-db";
import * as frontendTools from "./frontend-tools";
import { effectiveModelConfig, readModelConfigFile, writeModelConfigFile, onModelConfigChanged, startModelConfigWatch, listModelProfiles, addModelProfile, updateModelProfile, deleteModelProfile, activateModelProfile, migrateModelsOutOfConfig, getThinking, setThinking } from "./model-config";
import { initAppLogger, getLogPath, isDebugMode } from "./app-logger";
// 数据根（~/.kirari）：解析、布局、一次性迁移。与核心版 src/kirariHome.js 同一份规范。
import { resolveHome, homePaths, homePath, setHomeRoot, migrateLegacyHome } from "./kirari-home";
import * as standardMcp from "./mcp/standardMcp";
import { importedMcpServers, resourceHints } from "./extensions/resourceLibrary";
import { LocalKnowledge } from "../src/knowledge/localKnowledge";

// ───────────── 数据根（~/.kirari）：必须在任何模块读 userData 之前执行 ─────────────
//
// 为什么必须在 import 之后紧接着跑：下面的模块级代码（皮肤目录、头像目录等）
// 会在模块体求值时调 homePath()。若 setHomeRoot() 晚于它们，那些值会永久
// 绑定旧目录，于是「配置写新根、读旧根」这种最难查的分叉就出现了。
// 会被提前求值、且跨模块使用的路径一律改成**调用时求值**，不存常量
// （例如 mcpConfigPath() / model-config.ts 的 configFile()）。
//
// 两个路径的职责分开：
//   userData    → ~/.kirari                  用户数据（配置/库/技能/皮肤/头像/日志）
//   sessionData → %APPDATA%\<app>\chromium   Chromium 纯缓存（不跟着数据走）
//
// 与 kirari-core/src/kirariHome.js 同一份规范，见 docs/home-layout.md。
const KIRARI_HOME_PATHS = initKirariHomePaths();
function initKirariHomePaths(): { home: string; sessionData: string } {
  const { dir } = resolveHome();
  // sessionData 放在旧 userData 旁边的子目录里：路径稳定、一眼能看出是缓存。
  const sessionData = path.join(app.getPath("userData"), "chromium");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(sessionData, { recursive: true });
    // 先登记给 layout 层：之后所有 homePath() 都以这个根为准，
    // 不受「模块顶层求值早于 setPath」的影响。
    setHomeRoot(dir);
    app.setPath("userData", dir);
    // sessionData 必须在 ready 之前设置，否则 Chromium 已经开始往默认位置写缓存。
    app.setPath("sessionData", sessionData);
  } catch (e) {
    console.error("[home] 设置数据根失败，将沿用 Electron 默认 userData:", e);
  }
  return { home: dir, sessionData };
}


type PetWindow = InstanceType<typeof BrowserWindow>;
type PetTray = InstanceType<typeof Tray>;

// ---- 部署配置（由"安装过程"生成的 pet-client.config.json 决定工作模式）----
type ThemeName = "aurora-glass" | "pet-pink" | "mint-soft" | "lavender-mist";
const THEME_LIST: ThemeName[] = ["aurora-glass", "pet-pink", "mint-soft", "lavender-mist"];
const DEFAULT_THEME: ThemeName = "aurora-glass";

// 桌宠形象配置（与前端 AvatarConfig 对应，主进程独立定义以避免依赖前端运行时模块）
type AvatarConfig = {
  type: "sprite" | "live2d" | "image";
  src: string;
  // 这套皮肤对应的聊天头像图（「一套皮肤一个头像」）。
  // 由皮肤的 frames.json 顶层 "chatAvatar" 字段声明（皮肤目录内的图片文件名，
  // 如 "kirari.jpg"），运行时经 avatar://<皮肤目录>/<文件名> 协议对外服务。
  // 因此换一套皮肤，头像随之变化；此处不硬编码任何图片路径。
  chatAvatar?: string;
  scale?: number;
  id?: string;
  name?: string;
  author?: string;
  version?: string;
  builtin?: boolean;
};
type AvatarMeta = AvatarConfig & { id: string; name: string; builtin?: boolean };

// 默认（内置）皮肤在 userData/avatars 下的文件夹名。
//
// ⚠️ 必须在 DEFAULT_AVATAR 之前声明。原先它被放在 330 行开外（getAvatarsRoot 旁边），
//    而 DEFAULT_AVATAR 是模块顶层常量、构造时就要读它 —— 打包器把 const 降级成 var
//    后不会抛错，于是 DEFAULT_AVATAR 悄悄变成了
//      id = "custom-undefined"、src = "avatar://undefined/frames.json"
//    结果：形象兜底/重置都会写入这个错值，migrateLegacyAvatar 里
//    `saved.src === DEFAULT_AVATAR.src` 的比较也永远匹配不上（老用户迁移失效）。
const DEFAULT_SKIN_DIR = "kirari";

const DEFAULT_AVATAR: AvatarConfig = {
  id: "custom-" + DEFAULT_SKIN_DIR,
  name: "Aki Kirari",
  author: "Aki",
  version: "1.0.0",
  type: "sprite",
  src: `avatar://${encodeURIComponent(DEFAULT_SKIN_DIR)}/frames.json`,
  // 不再硬编码聊天头像：头像图随皮肤打包进 userData/avatars/<皮肤>/，由 frames.json 的
  // chatAvatar 字段声明，启动时经扫描同步到当前形象（见 syncCurrentAvatarFromScan）。
};

// 兼容旧版持久化：把旧默认形象（id=kirari-sprite / src=pet://frames.json，
// 以及历史上误把默认形象写成 image 型 aurora-kirari 的版本）
// 迁移到当前默认形象（Kirari 精灵皮肤），避免下拉框选不中当前形象。
// 注意：聊天头像不再硬编码，旧值（/avatars/xxx.jpg、avatars/xxx.jpg）会被
// syncCurrentAvatarFromScan 用皮肤目录里的真实头像覆盖。
function migrateLegacyAvatar(saved: AvatarConfig): AvatarConfig {
  if (
    saved.id === "kirari-sprite" ||
    saved.src === "pet://frames.json" ||
    saved.id === "aurora-kirari" ||
    saved.src === "/avatars/aurora-kirari.jpg" ||
    (saved.src === DEFAULT_AVATAR.src && saved.id !== DEFAULT_AVATAR.id)
  ) {
    return { ...DEFAULT_AVATAR };
  }
  return saved;
}

// 本机配置（userData/pet-client.config.json）。
// 桌宠自带大脑，不再保存「部署模式 / 服务端地址 / 账户令牌」这类后端相关字段。
type DeployConfig = {
  theme?: ThemeName;
  avatar?: AvatarConfig;
  customAvatars?: AvatarMeta[];
  // 桌宠备注名（显示在聊天窗口顶部），缺省 Kirari。
  petName?: string;
  // 用户（聊天中与桌宠对话的一方）自己的头像。仅存于本机 userData/user-avatar/，
  // 不上传任何服务器；值为 useravatar:// 协议地址（指向本地文件），未设置则为 undefined。
  userAvatar?: string;
  // 桌宠窗口位置（全局坐标）。由主进程在拖动结束/重置时持久化，启动时优先应用。
  window?: { x: number; y: number };
  // 机器人适配器配置（OneBot / QQ 官方机器人）。连接信息含令牌，仅存于本机 userData 配置。
  adapters?: AdapterConfig[];
  // 专注模式（不主动打扰）：开启后她的自动主动搭话全部暂停，手动聊天照常。
  // 设置页 UI 在 P2；先用这个字段落盘，右键菜单/托盘开关 P2 接上。
  presenceFocus?: boolean;
};
const DEFAULT_LOCAL = {
  theme: DEFAULT_THEME,
  avatar: DEFAULT_AVATAR,
  adapters: [],
};

/** 把一份原始 JSON 归一成 DeployConfig（缺字段走默认，非法值一律丢弃）。 */
function parseClientConfig(raw: unknown): DeployConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    theme: THEME_LIST.includes(o.theme as ThemeName) ? (o.theme as ThemeName) : DEFAULT_THEME,
    avatar: migrateLegacyAvatar(
      o.avatar && (o.avatar as AvatarConfig).type && (o.avatar as AvatarConfig).src
        ? (o.avatar as AvatarConfig)
        : DEFAULT_AVATAR,
    ),
    customAvatars: Array.isArray(o.customAvatars) ? (o.customAvatars as AvatarMeta[]) : [],
    petName:
      typeof o.petName === "string" && o.petName.trim() ? o.petName.trim() : "Kirari",
    // 用户头像：仅当是合法字符串时才采用，空值回退 undefined（回退到渐变占位头像）。
    userAvatar:
      typeof o.userAvatar === "string" && o.userAvatar.trim() ? o.userAvatar.trim() : undefined,
    adapters: Array.isArray(o.adapters)
      ? (o.adapters as AdapterConfig[]).filter(
          (a: AdapterConfig) => a && typeof a.id === "string" && typeof a.type === "string",
        )
      : [],
    presenceFocus: o.presenceFocus === true,
    // 仅当 x/y 都是有效数字时才采用持久化位置；否则保持 undefined，启动时回退默认。
    window:
      o.window &&
      typeof (o.window as { x?: unknown }).x === "number" &&
      typeof (o.window as { y?: unknown }).y === "number"
        ? { x: (o.window as { x: number }).x, y: (o.window as { y: number }).y }
        : undefined,
  };
}

function loadClientConfig(): DeployConfig {
  const candidates = [
    process.env.PET_CLIENT_CONFIG,
    homePath("clientConfig"),
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      if (raw && typeof raw === "object") return parseClientConfig(raw);
    } catch {
      // 配置无效则尝试下一个候选
    }
  }
  return { ...DEFAULT_LOCAL };
}

const clientConfig = loadClientConfig();

/**
 * 写专注模式开关并广播所有渲染进程（桌宠/对话框/设置页立刻反映）。
 * 持久化走 saveClientConfig 的既有链路（与 petName/window 同一份文件）。
 * 主进程内存里的 clientConfig 同步更新 —— focusProvider 每 tick 读它，立即生效。
 */
function setPresenceFocus(on: boolean): void {
  clientConfig.presenceFocus = on;
  environment.setDevice("focus", on);
  try {
    saveClientConfig();
  } catch (e) {
    console.warn("[presence] 专注模式写盘失败:", e instanceof Error ? e.message : e);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send("presence:focus-changed", on);
    } catch {
      /* 窗口已销毁等，忽略 */
    }
  }
  console.log("[presence] 专注模式 → " + (on ? "开（不主动打扰）" : "关（恢复主动搭话）"));
}

// 最后一次由**本进程**写出的配置文本。用来在文件监听里认出「这是我自己写的」，
// 避免自己写→自己读→自己广播的回环。
// 核心版（同一台机器、同一个 userData）也会改这份文件的 petName / userAvatar /
// adapters —— 记下内容，就能把「外部改动」和「自己刚写的」区分开。
let lastWrittenConfigJson = "";

// 桌宠自带大脑，不再区分「本地部署 / 连接远程服务端」两种模式，
// 也不再随包携带或拉起任何后端进程。配置里残留的模式与服务端地址一律忽略。

function saveClientConfig() {
  try {
    const json = JSON.stringify(clientConfig, null, 2);
    lastWrittenConfigJson = json;
    fs.writeFileSync(homePath("clientConfig"), json);
  } catch (e) {
    console.error("[config] 保存客户端配置失败:", e);
  }
}

// ───────────── 监听 pet-client.config.json 的外部改动 ─────────────
// 同一个 userData 目录里，核心版读写的是**同一份文件**（备注名 / 我的头像 /
// 机器人适配器）。核心版改了之后桌宠端不该蒙在鼓里 —— 这里在文件被别人改动时
// 重新加载并广播，做到两端改哪边都算数。
function applyExternalClientConfig(json: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return; // 正写到一半，等下一个事件
  }
  const next = parseClientConfig(raw);
  const themeChanged = next.theme !== clientConfig.theme;
  const avatarChanged =
    JSON.stringify(next.avatar) !== JSON.stringify(clientConfig.avatar ?? null);
  const customAvatarsChanged =
    JSON.stringify(next.customAvatars) !== JSON.stringify(clientConfig.customAvatars ?? []);
  const nameChanged = next.petName !== clientConfig.petName;
  const userAvatarChanged = next.userAvatar !== clientConfig.userAvatar;
  const adaptersChanged =
    JSON.stringify(next.adapters) !== JSON.stringify(clientConfig.adapters ?? []);

  Object.assign(clientConfig, next);
  lastWrittenConfigJson = json; // 认下这份内容，别再当成外部改动

  if (themeChanged) broadcastTheme(next.theme ?? DEFAULT_THEME);
  if (avatarChanged || customAvatarsChanged) broadcastAvatar();
  if (nameChanged) {
    broadcastPetName();
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.setTitle(`和 ${clientConfig.petName || "Kirari"} 聊天`);
    }
  }
  if (userAvatarChanged) broadcastUserAvatar();
  // 适配器整表重建：核心版新增/改动的机器人立刻在桌宠端生效
  if (adaptersChanged) initAdapterManager();
  console.log("[config] 检测到 pet-client.config.json 被外部改动，已同步（核心版/手动编辑）");
}

function startClientConfigWatch(): void {
  const p = homePath("clientConfig");
  try {
    if (!fs.existsSync(p)) return;
    fs.watch(p, () => {
      try {
        const json = fs.readFileSync(p, "utf8");
        if (json === lastWrittenConfigJson) return; // 自己刚写的，忽略
        applyExternalClientConfig(json);
      } catch {
        /* 读取瞬时态失败，下一个事件会补上 */
      }
    });
    console.log("[config] 已监听本机配置（核心版改动会自动同步过来）:", p);
  } catch (e) {
    console.warn("[config] 监听本机配置失败（不影响运行）:", e);
  }
}

// ───────────────── 前端托管工具（MCP / skill）配置 ─────────────────
// 用函数而不是常量：常量会在模块体求值时就绑定路径，一旦 homePath() 的根
// 因 setHomeRoot() 变动就永远读旧文件。调用时求值没有这个隐患。
//
// MCP 配置写标准 mcp.json（`{ "mcpServers": {...} }`，与 Claude Code /
// codebuddy / WorkBuddy 同格式）。内部仍用带 id/transport 的数组，
// 边界转换统一走 standardMcp，别处不要再手写 JSON 结构。
function mcpConfigPath(): string {
  return homePath("mcp");
}
function legacyMcpConfigPath(): string {
  return homePath("mcpLegacy");
}
function skillsConfigPath(): string {
  return homePath("skillsJson");
}

function loadJsonFile<T>(p: string, fallback: T): T {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf-8")) as T;
  } catch (e) {
    console.error(`[frontend-tools] 读取 ${p} 失败:`, e);
  }
  return fallback;
}

// 内置示例 skill：让用户首次启动即可看到 skill 能力（行为模板 + 一个 echo 工具）。
const DEFAULT_SKILLS: frontendTools.SkillConfig[] = [
  {
    id: "builtin-helper",
    name: "贴心助手",
    description: "示例技能：让桌宠更温柔地回应，并提供一个可调用工具用于回显测试。",
    enabled: true,
    // ⚠️ 不要在 prompt 里要求「使用颜文字/固定语气」：2026-10-17 已拍板人格描述不提颜文字，
    //    2026-11-19 用户又反馈 AI 味太重。示例技能只示范「技能行为模板」机制本身。
    prompt: "回答简洁友好，先直接回应对方问的事，再补充必要的信息。当用户提到「测试工具」时可使用回显工具。",
    tools: [
      {
        name: "echo",
        description: "把收到的参数原样返回，用于验证前端工具调用链路是否打通。",
        parameters: {
          type: "object",
          properties: { text: { type: "string", description: "要回显的文本" } },
          required: ["text"],
        },
        exec: { kind: "echo" },
      },
    ],
  },
];

/**
 * 旧版 MCP 配置迁移：把 mcp/servers.json（裸数组，旧内部格式）转到标准 mcp.json。
 *
 * 只补标准文件里没有的 id，不覆盖用户已在标准文件里改过的条目。
 * 转完把旧文件改成 .migrated-<时间戳>.bak，避免下次重复导入。
 */
function migrateLegacyMcp(): { ran: boolean; reason: string; imported: number } {
  const legacy = legacyMcpConfigPath();
  if (!fs.existsSync(legacy)) return { ran: false, reason: "no-legacy", imported: 0 };
  let old: unknown;
  try {
    old = JSON.parse(fs.readFileSync(legacy, "utf-8"));
  } catch (e) {
    console.error(`[mcp] 旧配置不是合法 JSON，跳过迁移：${legacy}`, e);
    return { ran: false, reason: "legacy-broken", imported: 0 };
  }
  // 旧格式可能是裸数组，也可能包了一层 { servers: [...] }
  const oldList: frontendTools.McpServerConfig[] = Array.isArray(old)
    ? (old as frontendTools.McpServerConfig[])
    : Array.isArray((old as { servers?: unknown })?.servers)
      ? ((old as { servers: frontendTools.McpServerConfig[] }).servers)
      : [];
  if (!oldList.length) return { ran: false, reason: "legacy-empty", imported: 0 };

  const current = standardMcp.readStandardFile(mcpConfigPath());
  const have = new Set(current.servers.map((s) => s.id));
  const merged = [...current.servers, ...oldList.filter((s) => s && s.id && !have.has(s.id))];
  const imported = merged.length - current.servers.length;
  if (imported > 0) standardMcp.writeStandardFile(mcpConfigPath(), merged);

  const bak = `${legacy}.migrated-${Date.now()}.bak`;
  try {
    fs.renameSync(legacy, bak);
  } catch (e) {
    console.error(`[mcp] 旧配置留档失败（不影响已导入的数据）：${legacy}`, e);
  }
  return { ran: true, reason: "migrated", imported };
}

/** 读取用户原生的标准 mcp.json（不含导入副本）。 */
function readNativeMcpServers(): frontendTools.McpServerConfig[] {
  try {
    const read = standardMcp.readStandardFile(mcpConfigPath());
    const servers = read.servers;
    if (read.dropped.length) {
      console.warn(`[mcp] mcp.json 里有 ${read.dropped.length} 个条目缺 command/url 被跳过：${read.dropped.join(", ")}`);
    }
    return servers;
  } catch (e) {
    // 坏文件必须显式报出来：静默当空会让用户下次保存时把配置整体覆盖掉
    console.error(`[mcp] 读取 mcp.json 失败，本次不加载 MCP server：`, e);
    return [];
  }
}

/**
 * 实际运行时使用的 MCP 服务：原生 mcp.json + 已明确启用的导入副本。
 * 导入副本保存在 imported-resources.json，不写回 mcp.json。
 */
function effectiveMcpServers(native: frontendTools.McpServerConfig[]): frontendTools.McpServerConfig[] {
  try {
    const imported = importedMcpServers(homePaths().home, native.map((server) => server.name));
    return [...native, ...imported];
  } catch (e) {
    console.error("[mcp] 读取导入 MCP 配置失败，本次仅加载原生配置：", e instanceof Error ? e.message : String(e));
    return [...native];
  }
}

// 初始化前端托管工具：从 ~/.kirari 读取用户配置的 MCP server 与 skill，
// 失败/缺失时回退到内置示例 skill，保证开箱即用地把工具注册给后端。
export function initFrontendTools(): void {
  const mig = migrateLegacyMcp();
  if (mig.ran) {
    console.log(`[mcp] 旧配置已迁移到标准 mcp.json：导入 ${mig.imported} 个 server`);
  }

  const nativeMcp = readNativeMcpServers();
  const mcpServers = effectiveMcpServers(nativeMcp);

  const skills = loadJsonFile<frontendTools.SkillConfig[]>(skillsConfigPath(), DEFAULT_SKILLS);
  frontendTools.setMcpServers(mcpServers);
  frontendTools.setSkills(skills);
  // 启动时载入用户自定义基础人格（如有），确保 WS 连接建立后即可推送，无需先打开设置页。
  const initialCfg = effectiveModelConfig();
  console.log(
    `[frontend-tools] 已加载 MCP server ${mcpServers.length} 个（含导入 ${mcpServers.length - nativeMcp.length} 个）、skill ${skills.filter((s) => s.enabled).length} 个（启用）、基础人格${initialCfg.basePersona ? "（自定义）" : "（预设）"}`,
  );
}

// ───────────────── MCP / skill 管理的 IPC ─────────────────
// 设置页读取/保存 MCP server 与 skill 配置。保存后刷新前端工具池，
// 并通过 ChatSessionService 重新向后端注册工具（无需重启）。
function saveJsonFile(p: string, data: unknown): void {
  try {
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error(`[frontend-tools] 写入 ${p} 失败:`, e);
  }
}

ipcMain.handle("mcp:list", (): frontendTools.McpServerConfig[] => {
  return readNativeMcpServers();
});

ipcMain.handle("mcp:save", (_e, list: frontendTools.McpServerConfig[]): { ok: boolean } => {
  // 写标准格式，保留文件里已有的其他顶层键；内部仍用 list 的数组结构
  standardMcp.writeStandardFile(mcpConfigPath(), list);
  // 导入副本不写进 mcp.json；保存原生配置后重新合并，避免覆盖已启用的导入副本。
  frontendTools.setMcpServers(effectiveMcpServers(list));
  reRegisterFrontendTools();
  return { ok: true };
});

ipcMain.handle("skill:list", (): frontendTools.SkillConfig[] => {
  return frontendTools.getSkills();
});

ipcMain.handle("skill:save", (_e, list: frontendTools.SkillConfig[]): { ok: boolean } => {
  saveJsonFile(skillsConfigPath(), list);
  frontendTools.setSkills(list);
  reRegisterFrontendTools();
  return { ok: true };
});

// 私人知识库本地存储 IPC
ipcMain.handle("kb:list", (_e, category?: string) => {
  if (!localKnowledge) return [];
  return localKnowledge.getAll(category);
});

ipcMain.handle("kb:add", (_e, entry: { title: string; content: string; category?: string; tags?: string[]; source?: string }) => {
  if (!localKnowledge) return { ok: false };
  const id = localKnowledge.add(entry);
  return { ok: true, id };
});

ipcMain.handle("kb:delete", (_e, id: number) => {
  if (!localKnowledge) return { ok: false };
  const ok = localKnowledge.delete(id);
  return { ok };
});

ipcMain.handle("kb:add-remote", (_e, source: { name: string; url: string; sourceType: string; enabled?: boolean; priority?: number }) => {
  if (!localKnowledge) return { ok: false };
  const id = localKnowledge.addRemote({
    name: source.name,
    url: source.url,
    sourceType: source.sourceType as any,
    enabled: source.enabled !== false,
    priority: source.priority,
  });
  return { ok: true, id };
});

ipcMain.handle("kb:update-remote", (_e, id: number, updates: any) => {
  if (!localKnowledge) return { ok: false };
  const ok = localKnowledge.updateRemote(id, updates);
  return { ok };
});

// ---- 语音扩展包：音色库管理（下载 / 删除 / 打开目录）----
// 下载在主进程做（要写文件 + 长任务），渲染层经 IPC 调用并轮询进度。
ipcMain.handle("voice:libs-list", async () => {
  try {
    return { ok: true, libs: await voiceLibrary.listVoiceLibs() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
});
ipcMain.handle("voice:lib-download", async (_e, libId: string) => {
  if (typeof libId !== "string" || !libId.trim()) return { ok: false, error: "缺少 libId" };
  return voiceLibrary.downloadVoiceLib(libId.trim(), {
    onProgress: (msg) => console.log("[voice] " + libId + ": " + msg),
  });
});
ipcMain.handle("voice:lib-remove", async (_e, libId: string) => {
  if (typeof libId !== "string" || !libId.trim()) return { ok: false, error: "缺少 libId" };
  return voiceLibrary.removeVoiceLib(libId.trim());
});
ipcMain.handle("voice:download-progress", async () => ({ progress: await voiceLibrary.getVoiceDownloadProgress() }));
ipcMain.handle("voice:download-cancel", async (_e, libId: string) => await voiceLibrary.cancelVoiceDownload(libId));
ipcMain.handle("voice:open-folder", async () => {
  try {
    return { ok: await voiceLibrary.openVoicesFolder() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
});

// ---- B站互动开关：与命令/核心端共库，双向同步 ----
ipcMain.handle("bili:interaction:get", () => readInteraction());
ipcMain.handle("bili:interaction:set", (_e, patch: any) => writeInteraction(patch || {}));

// ---- 扩展包（路线 A：宿主内置页面，装了包导航才出现）----
// 渲染层据此决定是否显示「语音」设置页；没有扩展宿主或没装包时为空数组。
ipcMain.handle("ext:control", async (event, id: string, action: string) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理扩展");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  await host.controlPack(id, action);
});

ipcMain.handle("care:preferences", async (event, content?: string, ignore = false, semantic?: true | "pending" | { at?: number; key?: string; rule: string; expected: string | null }) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理主人偏好");
  const sessionId = chatSessionService?.getSessionId();
  if (!sessionId || !isOwnerLocalSession(sessionId)) throw new Error("请先打开主人本机聊天");
  const memory = await import("./ai/services/memory");
  const rows = await getSessionMessages(sessionId, 60);
  const care = new Care(KIRARI_HOME_PATHS.home);
  const { preferenceLines } = await import("./ai/memoryJudge");
  const { preferenceRequest, ruleKey } = await import("./ownerState");
  const allowed = preferenceLines(rows, memory.isSensitive);
  if (semantic === "pending") return care.learned(rows, allowed);
  if (content !== undefined) {
      const proposal = semantic && semantic !== true ? semantic : undefined;
      if (proposal?.at !== undefined && !care.learned(rows, allowed).some(candidate =>
          candidate.at === proposal.at && candidate.key === proposal.key &&
          candidate.quote === content && candidate.rule === proposal.rule)) throw new Error("候选已变化");
      if (!ignore) await memory.confirmPreference(content, rows, sessionId, proposal);
      if (proposal) {
          const parsed = preferenceRequest(proposal.rule);
          if (parsed) care.discardRule(ruleKey(parsed), proposal.at);
      } else care.discardCandidate(rows, content);
      return [];
  }
  const cached = care.pendingPreferences(rows, allowed);
  if (!semantic && cached.length) return cached;
  const model = analysisModel(care.read().analysisModel);
  if (model) return suggestPreferences(model, rows, memory.isSensitive, semantic === true);
  const cfg = readModelConfigFile();
  if (!cfg.key || !cfg.model || !cfg.endpoint) throw new Error("请先配置模型");
  const ctx = ensureContext({
    model: cfg.model, endpoint: cfg.endpoint, key: cfg.key, userid: LOCAL_UID,
    searchProvider: cfg.searchProvider, searchKey: cfg.searchKey, searchEndpoint: cfg.searchEndpoint,
  });
  return suggestPreferences(ctx, rows, memory.isSensitive, semantic === true);
});

ipcMain.handle("care:profile", async (event, change) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理主人画像");
  const profile = await (await import("./ai/services/memory")).ownerProfile(change);
  if (change && !("relation" in change)) {
    const { preferenceRequest, ruleKey } = await import("./ownerState");
    const previous = preferenceRequest(change.original);
    if (previous) new Care(KIRARI_HOME_PATHS.home).discardRule(ruleKey(previous));
  }
  return profile;
});

ipcMain.handle("care:persona-suggestion", (event, persona: string) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可生成人格建议");
  const model = analysisModel(new Care(KIRARI_HOME_PATHS.home).read().analysisModel);
  if (model) return suggestPersonaBehavior(model, persona);
  const cfg = readModelConfigFile();
  if (!cfg.key || !cfg.model || !cfg.endpoint) throw new Error("请先配置模型");
  return suggestPersonaBehavior(ensureContext({ model: cfg.model, endpoint: cfg.endpoint, key: cfg.key, userid: LOCAL_UID }), persona);
});

ipcMain.handle("care:settings", (event, input) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理关心偏好");
  const care = new Care(KIRARI_HOME_PATHS.home);
  if (input?.editThread) return care.editThread(input.editThread);
  if (input?.forgetThread) return care.forgetThread(input.forgetThread, input.at);
  if (input?.routineSummary) return care.routineSettings(input.reset);
  if (input?.behavior !== undefined) return care.saveBehavior(input.behavior);
  if (input?.dismiss !== undefined) return care.dismiss(input.dismiss);
  const settings = input === undefined ? care.read() : care.save(input);
  environment.shareScene = settings.shareScenes;
  if (!settings.deviceScenes) environment.observeActivity("");
  return settings;
});

ipcMain.handle("ext:resources", async (event, input) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理资源");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  const { manageResources } = await import("./extensions/resourceLibrary");
  const before = JSON.stringify(frontendTools.getMcpServers());
  const result = manageResources(homePaths().extensions, await host.scan(), input);
  const next = effectiveMcpServers(readNativeMcpServers());
  if (JSON.stringify(next) !== before) {
    frontendTools.setMcpServers(next);
    reRegisterFrontendTools();
  }
  return result;
});

ipcMain.handle("ext:inventory", async event => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可查看扩展详情");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  return host.diagnose();
});

ipcMain.handle("ext:permissions", async (event, id?: string, permission?: string, allow?: boolean) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理授权");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  if (id !== undefined && permission !== undefined && allow !== undefined) {
    await host.setPermission(id, permission, allow);
  }
  return host.permissionChoices();
});

ipcMain.handle("ext:providers", async (event, key?: string, id?: string) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理扩展");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  if (key !== undefined && id !== undefined) await host.chooseProvider(key, id);
  return { rows: await host.providerChoices(), issues: host.startupIssues };
});

ipcMain.handle("ext:settings", async (event, packId?: string, id?: string, values?: unknown) => {
  if (event.sender !== settingsWindow?.webContents) throw new Error("仅设置窗口可管理扩展设置");
  const host = getExtensionHost();
  if (!host) throw new Error("扩展宿主尚未就绪");
  if (packId !== undefined && id !== undefined && values !== undefined) {
    await host.setSettings(packId, id, values);
  }
  return host.settingsChoices();
});

ipcMain.handle("ext:installed", async () => {
  try {
    const host = getExtensionHost();
    return {
      ok: true,
      packs: host
        ? host.status().map((s) => ({
            packId: s.packId,
            name: s.name,
            version: s.version,
            contributions: s.contributions,
          }))
        : [],
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
});

// 重新把前端工具（MCP + skill）注册给后端：通过 ChatSessionService 重新发送 register_tools / register_skills。
function reRegisterFrontendTools(): void {
  try {
    const chat = (globalThis as any).__chatSessionService;
    if (chat && typeof chat.reRegisterTools === "function") {
      chat.reRegisterTools();
    }
  } catch (e) {
    console.warn("[frontend-tools] 重新注册工具失败（可能需要重连）:", e instanceof Error ? e.message : String(e));
  }
}

// 主动把一句话回发到某个平台会话（QQ 私聊/群/频道）。与核心版
// src/bot/botManager.js 的 pushToUserSession 逐条同语义 —— 两端必须一致，
// 否则「在 QQ 里定的提醒在 QQ 里收不到」这种 bug 只在一边出现。
//
// sessionId 形如 `bot-<adapterId>-<conversationKey>`，conversationKey 是
// `private:<userId>` / `group:<groupId>:<userId>` / `channel:...` / `dm:...`。
//
// @returns 是否真的发出去了（true 只是「已交给适配器」，异步发送失败由日志体现）
function pushToPlatformSession(sessionId: string, text: string): boolean | Promise<boolean> {
  const sid = String(sessionId || "");
  const body = String(text || "").trim();
  if (!sid || !body) return false;

  // 本地/控制台会话（纯 uuid）没有平台通道，只能靠桌面那条腿，这里直接不处理。
  if (!sid.startsWith("bot-")) return false;
  if (!adapterManager) return false;

  const rest = sid.slice("bot-".length);
  // adapterId 自身可能带连字符（bot-mvwi1tw3-x1b5），所以按已知 id 前缀匹配，
  // 不能简单 split("-") —— 那正是之前社交查询全被过滤成空的同一个坑。
  let adapterId = "";
  for (const st of adapterManager.list()) {
    if (rest === st.id || rest.startsWith(`${st.id}-`)) {
      if (st.id.length > adapterId.length) adapterId = st.id;
    }
  }
  if (!adapterId) {
    console.warn(`[adapter] 主动回发找不到适配器（sessionId=${sid}）`);
    return false;
  }
  const adapter = getAdapter(adapterId);
  if (!adapter || !adapter.delivery.canPush) return false;

  const conversationKey = rest.slice(adapterId.length + 1);
  if (!conversationKey) return false;

  // 还原成 adapter.sendMessage 需要的 target 形状
  const privateM = /^private:(.+)$/.exec(conversationKey);
  const groupM = /^group:([^:]+):(.*)$/.exec(conversationKey);
  let target: BotIncoming | null = null;
  if (groupM) {
    target = { adapterId, isGroup: true, replyGroupId: groupM[1], senderId: groupM[2] || "", conversationKey, text: "", images: [] };
  } else if (privateM) {
    target = { adapterId, isGroup: false, senderId: privateM[1], conversationKey, text: "", images: [] };
  }
  if (!target || (!target.senderId && !target.replyGroupId)) return false;

  return adapter.sendMessage(target, { text: body, images: [], proactive: true })
    .then(() => true)
    .catch(error => {
      console.warn("[bot] 平台回发失败", adapterId, error?.message);
      return false;
    });
}

/**
 * 主动回发到「主人」的 QQ 私聊窗口（按主人身份键，不按 sessionId）。
 *
 * 与核心版 botManager.pushToOwnerPrivate 同语义。桌宠对话框定的任务 sessionId 是
 * 本机 UUID，pushToPlatformSession 只认 bot-* 会话 → 走不通；但这是主人建的，
 * 到点必须回到她的 QQ 私聊（用户 2026-11-20 拍板）。按 people.role=owner 的
 * 规范键找配置了这位主人的适配器直发私聊，客人任务绝不走这里。
 */
/** 主人私聊的主动消息（唤醒、关心、提醒）送达后写入本机会话历史：否则主人引用回复时，
 *  下一轮看不到自己在回答什么。失败只警告，不影响已经送达的消息。 */
async function rememberOutgoing(text: string, sessionId?: string): Promise<void> {
  try {
    await saveChatMessage(sessionId || localSessionId, "assistant", text);
  } catch (e) {
    console.warn("[adapter] 主动消息写入会话历史失败", e instanceof Error ? e.message : e);
  }
}

function pushToOwnerPrivate(ownerKey: string, text: string): boolean | Promise<boolean> {
  const key = String(ownerKey || "").trim();
  const body = String(text || "").trim();
  if (!key || !body || !adapterManager) return false;
  for (const st of adapterManager.list()) {
    if (String(st.ownerAccount || "").trim() !== key) continue;
    const adapter = getAdapter(st.id);
    if (!adapter || !adapter.delivery.canPush) continue;
    const target: BotIncoming = {
      adapterId: st.id, isGroup: false, senderId: key,
      conversationKey: `private:${key}`, text: "", images: [],
    };
    return adapter.sendMessage(target, { text: body, images: [], proactive: true })
      .then(async () => { await rememberOutgoing(body); return true; })
      .catch(error => {
        console.warn("[adapter] 主人任务回发失败", st.id, error?.message);
        return false;
      });
  }
  return false;
}

// 创建并初始化机器人适配器管理器（各协议适配器 + 本进程 AI 引擎）。
function initAdapterManager() {
  try {
    if (adapterManager) {
      try {
        adapterManager.dispose();
      } catch {
        // 忽略释放异常
      }
      adapterManager = null;
    }
    adapterManager = new AdapterManager({
      wakeupRoot: KIRARI_HOME_PATHS.home,
      getDesktopSessionId: () => ensureChatSessionService().getSnapshot().sessionId,
      getAdaptersConfig: () => clientConfig.adapters || [],
      saveAdaptersConfig: (adapters) => {
        clientConfig.adapters = adapters;
        saveClientConfig();
      },
      onStatusChange: broadcastAdapterStatus,
      // 主人在其他协议端（QQ 等）的对话同步进桌宠聊天框
      pushOwnerMessage: (m) => {
        const svc = ensureChatSessionService();
        if (svc) svc.injectExternalMessage(m);
      },
      localKnowledge: localKnowledge ?? undefined,
    });
    adapterManager.init();
  } catch (e) {
    console.error("[adapter] 初始化失败:", e);
  }
}

// 自定义形象统一存放目录（跨平台一致：Windows=AppData/Roaming/<app>/avatars，
// macOS=Library/Application Support/<app>/avatars，Linux=~/.config/<app>/avatars）。
// 通过 avatar:// 协议对外服务，也作为"用户把文件夹丢进来即生效"的指定目录。
function getAvatarsRoot(): string {
  return homePath("avatars");
}

// （DEFAULT_SKIN_DIR 已上移到文件顶部、DEFAULT_AVATAR 之前 —— 见那里的说明。）

// 形象目录文件系统监听器：用户/外部程序直接向 userData/avatars 增删形象文件夹时，
// 主进程自动重新扫描并广播 avatar:changed，设置页无需手动刷新即可看到新形象。
let avatarFolderWatcher: fs.FSWatcher | null = null;

// 读取皮肤配置（frames.json）的元信息：渲染类型、显示名、作者、版本、聊天头像。
// 显示名优先取配置里的 `name`，缺省回退为文件夹名（fallbackName）。
// chatAvatar 为皮肤文件夹内的图片文件名（如 "avatar.jpg"），由扫描方转成 avatar:// URL。
type AvatarMetaInfo = {
  type: "sprite" | "live2d" | "image";
  name: string;
  author?: string;
  version?: string;
  chatAvatar?: string;
};
function readAvatarMeta(framesPath: string, fallbackName: string): AvatarMetaInfo {
  let name = fallbackName;
  let author: string | undefined;
  let version: string | undefined;
  let type: "sprite" | "live2d" | "image" = "sprite";
  let chatAvatar: string | undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(framesPath, "utf8"));
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name;
      if (typeof parsed.author === "string" && parsed.author.trim()) author = parsed.author;
      if (typeof parsed.version === "string" && parsed.version.trim()) version = parsed.version;
      if (parsed.type === "live2d") type = "live2d";
      if (parsed.type === "image") type = "image";
      // 仅接受简单文件名（不允许路径分隔符，防止越权指向皮肤目录之外）
      if (
        typeof parsed.chatAvatar === "string" &&
        parsed.chatAvatar.trim() &&
        !/[\\/]/.test(parsed.chatAvatar)
      ) {
        chatAvatar = parsed.chatAvatar.trim();
      }
    }
  } catch {
    /* 读取/解析失败则用默认值 */
  }
  return { type, name, author, version, chatAvatar };
}

// 官方皮肤资源源目录（打包进安装包的 resources/official-avatars，或开发期项目目录）。
// pet:// 协议与 pet:read-asset 兜底的兜底加载都从这里取文件。
function getOfficialAvatarsSource(): string {
  const candidates = [
    path.join(process.resourcesPath, "official-avatars"),
    path.resolve(__dirname, "../resources/official-avatars"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

// 默认（官方）皮肤兜底：把「打包进来的官方皮肤源」同步到 userData/avatars。
// 生产环境源为 process.resourcesPath/official-avatars（extraResources 打包进安装包）；
// 开发环境源为项目 resources/official-avatars。
// 策略：
//   - 目标皮肤目录不存在 → 整目录复制（首次安装）。
//   - 目标已存在（升级/重装场景）→ 增量合并：补官方源新增的动画字段（如本次新增的
//     bow/excited/... 9 个状态、chatAvatar 等）与缺失的图片文件，绝不删除用户自定义文件
//     或覆盖用户已修改的 frames.json 字段，满足「升级也能拿到新内容、且不破坏自定义」。
function ensureDefaultAvatars(): void {
  try {
    const destRoot = getAvatarsRoot();
    fs.mkdirSync(destRoot, { recursive: true });
    const srcRoot = getOfficialAvatarsSource();
    if (!fs.existsSync(srcRoot)) {
      console.warn("[avatar] 未找到官方皮肤源，跳过默认皮肤复制:", srcRoot);
      return;
    }
    for (const e of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const srcDir = path.join(srcRoot, e.name);
      const srcFrames = path.join(srcDir, "frames.json");
      if (!fs.existsSync(srcFrames)) continue;
      const destDir = path.join(destRoot, e.name);
      const destFrames = path.join(destDir, "frames.json");
      if (!fs.existsSync(destFrames)) {
        fs.cpSync(srcDir, destDir, { recursive: true });
        console.log("[avatar] 已复制默认皮肤到:", destDir);
      } else {
        // 已存在 → 增量合并（补缺失图片 + 补 frames.json 新增顶层字段）
        mergeBuiltinSkin(srcDir, destDir, srcFrames, destFrames);
      }
    }
  } catch (e) {
    console.error("[avatar] 默认皮肤复制失败:", e);
  }
}

// 增量合并内置皮肤：把官方源里目标缺失的图片文件复制过去，并根据版本号决定合并策略：
//   - 官方源版本号 > 用户目录版本号：强制覆盖元信息字段（version/name/author/type/chatAvatar），
//     并补齐用户目录缺失的动画声明（bow/excited 等新状态），但不删除用户自定义的动画。
//   - 官方源版本号 <= 用户目录版本号：仅补缺失字段，不覆盖既有内容（用户可能自定义了皮肤）。
function mergeBuiltinSkin(srcDir: string, destDir: string, srcFrames: string, destFrames: string): void {
  try {
    // 1) 复制官方源有、但目标缺失的资源文件（图片/子目录）。已存在的文件不覆盖。
    for (const f of fs.readdirSync(srcDir)) {
      if (f.toLowerCase() === "frames.json") continue; // 单独合并
      const srcFile = path.join(srcDir, f);
      const destFile = path.join(destDir, f);
      if (fs.existsSync(destFile)) continue;
      try {
        fs.cpSync(srcFile, destFile, { recursive: true });
      } catch {
        /* 忽略单个文件复制失败 */
      }
    }
    // 2) 合并 frames.json：比对版本号决定策略。
    const srcMeta = JSON.parse(fs.readFileSync(srcFrames, "utf8"));
    const destMeta = JSON.parse(fs.readFileSync(destFrames, "utf8"));
    let changed = false;
    
    // 版本号比对（semver 简化比较：split('.') 逐段对比数值）
    const parseVer = (v: unknown) => {
      if (typeof v !== "string") return [0, 0, 0];
      return v.split(".").map((s) => parseInt(s, 10) || 0);
    };
    const srcVer = parseVer(srcMeta.version);
    const destVer = parseVer(destMeta.version);
    const srcNewer =
      srcVer[0] > destVer[0] ||
      (srcVer[0] === destVer[0] && srcVer[1] > destVer[1]) ||
      (srcVer[0] === destVer[0] && srcVer[1] === destVer[1] && srcVer[2] > destVer[2]);

    if (srcNewer) {
      // 官方源版本更高：强制覆盖元信息字段（确保用户拿到新头像/新版本号）
      const metaKeys = ["version", "name", "author", "type", "chatAvatar"];
      for (const key of metaKeys) {
        if (key in srcMeta && srcMeta[key] !== destMeta[key]) {
          destMeta[key] = srcMeta[key];
          changed = true;
        }
      }
    }
    
    // 无论版本高低，都补齐用户目录缺失的动画声明（新增的 bow/excited 等状态）
    for (const key of Object.keys(srcMeta)) {
      if (!(key in destMeta)) {
        destMeta[key] = srcMeta[key];
        changed = true;
      }
    }
    
    if (changed) {
      fs.writeFileSync(destFrames, JSON.stringify(destMeta, null, 2));
      console.log(`[avatar] 已为默认皮肤合并${srcNewer ? "（官方源更新，已覆盖元信息）" : "新增字段"}:`, destFrames);
    }
  } catch (e) {
    console.error("[avatar] 默认皮肤增量合并失败:", e);
  }
}

// 主题变更时广播给所有已打开窗口，保证跨窗口一致
function broadcastTheme(name: ThemeName) {
  for (const win of [petWindow, chatWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send("theme:changed", name);
  }
}

// 把 avatar:// 协议地址指向的皮肤目录内图片读取为 base64 data URL。
// 这样渲染进程的 <img> 无需依赖自定义协议 handler，避免打包后 / 部分机器上
// avatar:// 加载失败导致头像不显示的问题；若文件缺失则返回 undefined。
function readAvatarImageAsDataUrl(url: string): string | undefined {
  if (!url.startsWith("avatar://")) return url;
  try {
    const rel = decodeURIComponent(url.replace("avatar://", ""));
    const filePath = path.join(homePath("avatars"), rel);
    if (!fs.existsSync(filePath)) {
      console.warn("[avatar] 聊天头像图片不存在:", filePath);
      return undefined;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : "image/png";
    const buf = fs.readFileSync(filePath);
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch (e) {
    console.error("[avatar] 读取聊天头像图片失败:", e);
    return undefined;
  }
}

// 把形象配置中的 chatAvatar 从 avatar:// 协议地址转成可直接在 <img> 中显示的 data URL。
function withChatAvatarDataUrl(cfg: AvatarConfig): AvatarConfig {
  if (!cfg.chatAvatar) return cfg;
  const dataUrl = readAvatarImageAsDataUrl(cfg.chatAvatar);
  if (dataUrl === cfg.chatAvatar) return cfg;
  return { ...cfg, chatAvatar: dataUrl };
}

// 形象变更时广播给所有已打开窗口，含当前形象与自定义形象列表
function broadcastAvatar() {
  const payload = {
    current: withChatAvatarDataUrl(clientConfig.avatar || DEFAULT_AVATAR),
    custom: (clientConfig.customAvatars || []).map(withChatAvatarDataUrl),
  };
  for (const win of [petWindow, chatWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send("avatar:changed", payload);
  }
}

// 桌宠备注名变更时广播给所有已打开窗口，聊天窗口同步标题与头部显示。
function broadcastPetName() {
  const name = clientConfig.petName || "Kirari";
  for (const win of [petWindow, chatWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send("pet-name:changed", name);
  }
}

// 启动 userData/avatars 目录监听：用户直接增删/替换形象文件夹时自动刷新注册表。
// 递归监听子目录，并以 300ms 防抖聚合高频事件，避免复制大皮肤时反复扫描。
function startAvatarFolderWatch(): void {
  const root = getAvatarsRoot();
  if (!fs.existsSync(root)) {
    console.warn("[avatar] 形象目录不存在，跳过监听:", root);
    return;
  }
  if (avatarFolderWatcher) {
    try {
      avatarFolderWatcher.close();
    } catch {
      /* 忽略重复关闭错误 */
    }
    avatarFolderWatcher = null;
  }
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    avatarFolderWatcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      // 只关注 frames.json 与目录级变更，精灵图变更不影响注册表但会触发重载，
      // 这里一律防抖后重新扫描，简单可靠。
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        console.log("[avatar] 检测到形象目录变化，自动重新扫描:", filename);
        scanAvatarsIntoConfig();
        broadcastAvatar();
        debounceTimer = null;
      }, 300);
    });
    console.log("[avatar] 已启动形象目录监听:", root);
  } catch (e) {
    console.error("[avatar] 启动形象目录监听失败:", e);
  }
}

const petWindowSize = { width: 360, height: 400 };
// 聊天窗口默认尺寸：QQ 桌面聊天区大小（920×680），
// 配合方向⑤「双栏头像·带尾气泡」布局（头像常驻两侧 + 非对称圆角气泡 + 时间戳）。
// minWidth/minHeight 锁到 720×520：保证双栏头像+工具栏+输入区不折叠。
const chatWindowSize = { width: 920, height: 680 };
// 桌面端默认 980×720：让用户首次打开就能进入桌面端双栏布局（侧栏 + 右栏卡片）
// 并触发 ≥860px 的横版专属样式（padding 48px 等）。若给到 560 这种窄宽度，
// SettingsPage 的 matchMedia("(max-width: 720px)") 会判定为窄窗、走移动端布局，
// 永远看不到双栏，表现为"卡片消失 / 导航不见"。
// minWidth 锁到 640：保证即使被用户拖到很窄，也仍处于"双栏布局"档位，
// 只有真正接近手机的宽度（≤640）才会回退到顶部胶囊的移动端布局。
const settingsWindowSize = { width: 980, height: 720 };
// 桌宠本机只有一个使用者：聊天身份固定为 uid=1（机器人客人由 scope 隔离，见内核）。
const CHAT_UID = 1;
let chatServiceUserid: number | null = null; // 已创建的聊天服务所用 uid

function resolveChatUserid(): number {
  return CHAT_UID;
}

// 旧版聊天记录的两个一次性迁移都已独立成模块（electron/ai/migrate/）：
//   legacy-chat.ts  旧 JSON → 数据库。扫多个历史文件名（v0.5.1 起改叫
//                   chat-session.local.json，远程模式另有 chat-session.remote.*.json）——
//                   早期实现只认 chat-session.json，导致 v0.5.x～v0.7.x 升上来的用户
//                   聊天记录"凭空消失"且无任何日志。该模块还保留原始毫秒时间戳
//                   （走 saveMessage 会全部压成"迁移那一秒"）。
//   legacy-db.ts    旧库 kirari.db → pet_sessions.db。
// 两者同一套策略：幂等键写 settings_kv 且与数据同事务提交 → 提交后才删源文件 →
// 失败整体回滚并保留源文件 → 任何异常都不阻断启动。
// 启动时序（顺序不能反）见下面 app.whenReady 里的三步。

let settingsWindow: PetWindow | null = null;

let petWindow: PetWindow | null = null;
let chatWindow: PetWindow | null = null;
let tray: PetTray | null = null;
let adapterManager: AdapterManager | null = null;
let dragState: {
  windowId: number;
  windowStart: { x: number; y: number };
  pointerStart: { x: number; y: number };
} | null = null;
let isQuitting = false;
let chatSessionService: ChatSessionService | null = null;
// 私人知识库：本地文件存储（userData/knowledge.json），前端自主检索，后端零状态
let localKnowledge: LocalKnowledge | null = null;
/** 组网管理器（阶段 2-4）：主机/叶子两种角色，随时可换 */
let netManager: NetManager | null = null;

/**
 * 阶段 5：本机是否已把「可远程调用的工具清单」报给主机。
 * 叶子每次连上主机报一次；掉线重置，重连后再报（期间可能装了新 MCP / 删了 skill）。
 */
let capsReportedToHost = false;

/**
 * 叶子节点「机器人（协议端）设置」只读守卫（2026-11-20 用户拍板）。
 * 「一旦成为叶子，这个机器人都统一从主节点走，叶子节点时这个设置就灰掉，锁定不可设置。」
 *
 * 只管协议端：QQ/OneBot 连接跑在主机上，叶子上配了也不生效（还会误导用户）。
 * 模型/人格/搜索**不在此守卫范围**——叶子上改了要走 notifyLocalConfigChanged
 * 上报主机、由主机按白名单裁决，这样「其他设置修改后依然可以同步到主机」。
 *
 * 判据用 snapshot().role==='leaf'（真实组网角色），不用 canStartNetworking()——
 * 后者只说明「有密钥能开网」，刚装好没开网的机器也会是 true，用它会误锁本机。
 * 也不看 leafStatus：即使临时掉线（fallback），角色配置仍是叶子，协议端依然不生效、
 * 仍由主机驱动，所以必须继续锁，否则掉线期间改的配置会在重连时被覆盖。
 *
 * 只用于本地用户改设置/IPC 入口；host→leaf 同步下发走独立回调，不经过这里。
 */
function isLeafSettingsReadonly(): boolean {
    try {
        const snap = netManager?.snapshot();
        return !!(snap && snap.role === "leaf");
    } catch {
        return false;
    }
}

const LEAF_READONLY_MSG =
    "当前节点是组网叶子，机器人由主机统一驱动：协议端（QQ/OneBot）设置跟随主机，不能在本机修改。请到主机上操作，或先把本机切换为主机/关闭组网。";

/** 叶子节点拒绝本地改机器人设置：直接抛错，IPC handler 的调用方（渲染进程）能收到错误提示。 */
function assertNotLeaf(): void {
    if (isLeafSettingsReadonly()) throw new Error(LEAF_READONLY_MSG);
}


// 统一「带超时」的 HTTP 请求封装（避免后端无响应时无限挂起）。实现见 ./http。
import { fetchWithTimeout } from "./http";

// 桌宠已不设账户系统：模型凭证由用户自持并存 config.json，
// 设置读写全部在本机完成，不再有「带令牌请求后端」的通道。

// 自定义窗口控件（最小化 / 关闭 / 最大化）的 IPC 入口；
// 用 event.sender 反查触发窗口，避免直接持有窗口引用。
ipcMain.on("window:control", (event, action: string) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  if (action === "minimize") win.minimize();
  else if (action === "close") win.close();
  else if (action === "toggle-maximize") {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
});

ipcMain.handle("window:is-maximized", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return !!win && !win.isDestroyed() && win.isMaximized();
});

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }
  settingsWindow = new BrowserWindow({
    title: "设置",
    width: settingsWindowSize.width,
    height: settingsWindowSize.height,
    minWidth: 640,
    minHeight: 560,
    show: false,
    frame: false,
    transparent: true,
    // 透明窗口在 Windows 上默认是直角矩形，圆角需显式开启，否则四角会透出半透明直角轮廓。
    roundedCorners: true,
    // 关掉 OS DWM 窗口级阴影——transparent + 圆角窗口下，DWM 仍按矩形画阴影，
    // 会把 CSS 圆角内容框成一个"假圆角"。关掉之后只剩 CSS 本身的圆角 + 背景。
    hasShadow: false,
    backgroundColor: "#00000000",
    autoHideMenuBar: true,
    webPreferences: { preload: path.resolve(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  settingsWindow.on("closed", () => { settingsWindow = null; });
  const settingsTheme = clientConfig.theme || DEFAULT_THEME;
  if (process.env.VITE_DEV_SERVER_URL) settingsWindow.loadURL(new URL(`?window=settings&theme=${settingsTheme}`, process.env.VITE_DEV_SERVER_URL).toString());
  else settingsWindow.loadFile(path.resolve(__dirname, "../dist/index.html"), { query: { window: "settings", theme: settingsTheme } });
  settingsWindow.once("ready-to-show", () => settingsWindow?.show());
  hardenWindowLinks(settingsWindow);
  return settingsWindow;
}

ipcMain.handle("deploy:get-config", () => clientConfig);

// 桌宠本机自带大脑，不再区分「本地/远程部署」，也不需要切换模式或填写服务端地址。
// 这两个入口保留为空实现，仅为兼容旧版本渲染进程残留的调用，后续可随设置页一并移除。
ipcMain.handle("deploy:get-capabilities", () => ({ localAvailable: true }));
ipcMain.handle("deploy:set-server", () => ({ ok: true as const, server: { wsUrl: "", httpUrl: "" } }));

ipcMain.handle("theme:get", () => clientConfig.theme || DEFAULT_THEME);
ipcMain.handle("theme:set", (_event, name: string) => {
  const next: ThemeName = (THEME_LIST as string[]).includes(name) ? (name as ThemeName) : DEFAULT_THEME;
  clientConfig.theme = next;
  saveClientConfig();
  broadcastTheme(next);
  return next;
});

// 桌宠备注名：读取 / 设置 / 持久化 / 广播
ipcMain.handle("pet-name:get", () => clientConfig.petName || "Kirari");
ipcMain.handle("pet-name:set", (_event, name: unknown) => {
  const next = typeof name === "string" && name.trim() ? name.trim() : "Kirari";
  clientConfig.petName = next;
  saveClientConfig();
  broadcastPetName();
  // 同步刷新聊天窗口的标题栏文字
  if (chatWindow && !chatWindow.isDestroyed()) {
    chatWindow.setTitle(`和 ${next} 聊天`);
  }
  return next;
});

// ---- 桌宠形象：读取 / 设置当前形象 + 列表 + 导入 ----
ipcMain.handle("avatar:get", () => withChatAvatarDataUrl(clientConfig.avatar || DEFAULT_AVATAR));
ipcMain.handle("avatar:custom-get", () =>
  (clientConfig.customAvatars || []).map(withChatAvatarDataUrl)
);

ipcMain.handle("avatar:set", (_event, cfg: AvatarConfig) => {
  console.log("[main] avatar:set 收到:", cfg?.id, cfg?.name, cfg?.src);
  clientConfig.avatar = cfg;
  saveClientConfig();
  broadcastAvatar();
});

// ---- 用户（聊天中对话方）自己的头像：仅本地存储，不上传服务器 ----
// 取当前头像（useravatar:// 协议地址或 null）。
ipcMain.handle("user-avatar:get", () => clientConfig.userAvatar || null);

// 选择图片 → 复制到 userData/user-avatar/ → 持久化 → 广播。返回协议地址或 null。
ipcMain.handle("user-avatar:pick", async () => {
  // showOpenDialog 的两个重载分别是 (window, options) 和 (options)，
  // 传 (undefined, options) 匹配到第一个重载、类型不合法；没有聚焦窗口时
  // （比如从托盘打开）应当走无窗口那个重载。
  const pickerOptions: OpenDialogOptions = {
    title: "选择你的头像",
    properties: ["openFile"],
    filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }],
  };
  const focusedWindow = BrowserWindow.getFocusedWindow();
  const result = focusedWindow
    ? await dialog.showOpenDialog(focusedWindow, pickerOptions)
    : await dialog.showOpenDialog(pickerOptions);
  if (result.canceled || !result.filePaths[0]) return null;
  const src = result.filePaths[0];
  const dir = homePath("userAvatar");
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 先清空旧文件，避免不同扩展名的残留图被误引用。
    for (const f of fs.readdirSync(dir)) {
      try {
        fs.rmSync(path.join(dir, f), { force: true });
      } catch {
        /* 忽略单文件清理失败 */
      }
    }
    const ext = path.extname(src).toLowerCase() || ".png";
    const dest = path.join(dir, "avatar" + ext);
    fs.copyFileSync(src, dest);
    const url = "useravatar://avatar" + ext;
    clientConfig.userAvatar = url;
    saveClientConfig();
    broadcastUserAvatar();
    return url;
  } catch (e) {
    console.error("[main] user-avatar:pick 失败:", e);
    return null;
  }
});

// 移除头像：删除本地文件 + 清空配置 + 广播。返回 null。
ipcMain.handle("user-avatar:clear", () => {
  const dir = homePath("userAvatar");
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, f), { force: true });
        } catch {
          /* 忽略 */
        }
      }
    }
  } catch {
    /* 目录清理失败不阻塞配置清除 */
  }
  clientConfig.userAvatar = undefined;
  saveClientConfig();
  broadcastUserAvatar();
  return null;
});

// 广播用户头像变更给所有窗口（设置页与聊天窗口同步）。
function broadcastUserAvatar() {
  const url = clientConfig.userAvatar || null;
  petWindow?.webContents?.send("user-avatar:changed", url);
  chatWindow?.webContents?.send("user-avatar:changed", url);
}

// 递归确认 dir 内所有解压文件都落在 dir 之内（防止恶意压缩包 zip slip 路径穿越）。
function allExtractedUnder(dir: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return false;
  }
  const walk = (p: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const full = path.join(p, e.name);
      let r: string;
      try {
        r = fs.realpathSync(full);
      } catch {
        return false;
      }
      if (r !== real && !r.startsWith(real + path.sep)) return false;
      if (e.isDirectory() && !walk(full)) return false;
    }
    return true;
  };
  return walk(dir);
}

// 若解压后 dir 下仅有唯一子目录且该子目录含 frames.json，则把子目录内容上移一层，
// 去掉压缩包可能多套的一层根目录，使 frames.json 直接落在形象目录下。
function flattenSingleRoot(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory());
  } catch {
    return;
  }
  if (entries.length !== 1) return;
  const sub = path.join(dir, entries[0].name);
  if (!fs.existsSync(path.join(sub, "frames.json"))) return;
  for (const f of fs.readdirSync(sub)) {
    fs.renameSync(path.join(sub, f), path.join(dir, f));
  }
  fs.rmSync(sub, { recursive: true, force: true });
}

// 收集 frames.json 中引用但磁盘上缺失的精灵图文件名（兼容 clips 数组与旧扁平格式）。
function collectMissingSheets(
  manifest: Record<string, unknown>,
  dir: string,
): string[] {
  const missing: string[] = [];
  const pushClip = (clip: Record<string, unknown>) => {
    const sheet = clip.sheet;
    if (typeof sheet === "string" && !fs.existsSync(path.join(dir, sheet)))
      missing.push(sheet);
  };
  for (const key of Object.keys(manifest)) {
    const raw = manifest[key] as Record<string, unknown>;
    if (Array.isArray(raw.clips)) {
      (raw.clips as unknown[]).forEach((c) =>
        pushClip(c as Record<string, unknown>),
      );
    } else if (typeof raw.sheet === "string") {
      pushClip(raw);
    }
  }
  return missing;
}

// 启动扫描：把 userData/avatars 下含 frames.json 的子目录注册为可用形象。
// 对已有条目会刷新 name/author/version/type/src（方便用户改配置文件后自动同步），
// 对不再存在的目录会移除对应条目。
function scanAvatarsIntoConfig(): void {
  try {
    const root = getAvatarsRoot();
    if (!fs.existsSync(root)) {
      fs.mkdirSync(root, { recursive: true });
      return;
    }
    clientConfig.customAvatars = clientConfig.customAvatars || [];
    const existingById = new Map(
      (clientConfig.customAvatars || []).map((a) => [a.id, a]),
    );
    const next: AvatarMeta[] = [];
    let changed = false;
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const framesPath = path.join(root, e.name, "frames.json");
      if (!fs.existsSync(framesPath)) continue;
      const id = "custom-" + e.name;
      const meta = readAvatarMeta(framesPath, e.name);
      const fresh: AvatarMeta = {
        id,
        name: meta.name,
        author: meta.author,
        version: meta.version,
        type: meta.type,
        src: `avatar://${encodeURIComponent(e.name)}/frames.json`,
        // 「一套皮肤一个头像」：皮肤文件夹内的头像图经 avatar:// 协议对外服务
        chatAvatar: meta.chatAvatar
          ? `avatar://${encodeURIComponent(e.name)}/${encodeURIComponent(meta.chatAvatar)}`
          : undefined,
        builtin: false,
      };
      const old = existingById.get(id);
      if (
        !old ||
        old.name !== fresh.name ||
        old.author !== fresh.author ||
        old.version !== fresh.version ||
        old.type !== fresh.type ||
        old.src !== fresh.src ||
        old.chatAvatar !== fresh.chatAvatar
      ) {
        changed = true;
      }
      next.push(fresh);
      existingById.delete(id);
    }
    // 剩余 existingById 中的条目对应磁盘上已不存在的形象，视为已删除。
    if (existingById.size > 0) changed = true;
    if (changed) {
      clientConfig.customAvatars = next;
      saveClientConfig();
    }
  } catch (e) {
    console.error("[avatar] 启动扫描失败:", e);
  }
}

// 把「当前形象」的动态字段（头像、渲染类型、显示名等）与扫描到的皮肤元信息对齐。
// 头像由皮肤的 frames.json.chatAvatar 声明，经 avatar:// 协议对外服务；换一套皮肤时，
// clientConfig.avatar 的 id 随之变化、这里同步出新头像，从而「换皮肤 → 头像变化」生效。
// 旧持久化里残留的硬编码头像路径（/avatars/ 或 avatars/ 开头）视为无效，强制用皮肤真实值覆盖。
function syncCurrentAvatarFromScan(): void {
  try {
    const cur = clientConfig.avatar;
    if (!cur || !cur.id) return;
    const match = (clientConfig.customAvatars || []).find((a) => a.id === cur.id);
    if (!match) return;
    const isLegacyHardcoded =
      typeof cur.chatAvatar === "string" && /^\/?avatars\/[^/]+$/i.test(cur.chatAvatar);
    const next: AvatarConfig = { ...cur };
    let changed = false;
    const keys: (keyof AvatarMeta)[] = ["chatAvatar", "src", "name", "type", "author", "version"];
    for (const key of keys) {
      const freshVal = match[key];
      if (key === "chatAvatar") {
        // 旧硬编码值直接丢弃；否则以皮肤声明为准（缺省则沿用当前值）
        if (isLegacyHardcoded) {
          if (freshVal !== cur.chatAvatar) {
            // key 是联合类型，TS 不会因为进了 key === "chatAvatar" 分支就收窄
            // freshVal 的类型，这里显式断言（此分支下它确实是 string | undefined）。
            next.chatAvatar = freshVal as string | undefined;
            changed = true;
          }
          continue;
        }
        if (typeof freshVal === "string" && freshVal !== cur.chatAvatar) {
          next.chatAvatar = freshVal;
          changed = true;
        }
        continue;
      }
      if (freshVal !== undefined && freshVal !== (cur as Record<string, unknown>)[key as string]) {
        (next as Record<string, unknown>)[key as string] = freshVal;
        changed = true;
      }
    }
    if (changed) {
      clientConfig.avatar = next;
      saveClientConfig();
    }
  } catch (e) {
    console.error("[avatar] 当前形象与扫描同步失败:", e);
  }
}

// 打开形象目录（便于用户找到"指定文件夹"，把自定义形象文件夹丢进去后即可在设置里刷新出现）。
ipcMain.handle("avatar:open-folder", async () => {
  const root = getAvatarsRoot();
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch {
    /* 忽略 */
  }
  shell.openPath(root);
});

// 用系统默认浏览器打开外部链接（而非 Electron 内置窗口）。
// 仅放行 http/https，避免任意协议（如 file://、cmd 等）被打开造成安全风险。
ipcMain.handle("app:open-external", (_event, url: unknown) => {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    console.warn("[open-external] 已拒绝非 http(s) 链接:", url);
    return;
  }
  shell.openExternal(url);
});

// 开机自启动：读取 / 设置登录项（HKCU\...\Run）。与安装向导 --set-auto-launch 走同一机制，
// 保证安装期勾选与设置界面勾选写入的是同一条登录项，状态完全一致。
ipcMain.handle("app:get-auto-launch", (): boolean => {
  return app.getLoginItemSettings().openAtLogin === true;
});
ipcMain.handle("app:set-auto-launch", (_event, enabled: unknown) => {
  const open = enabled === true;
  app.setLoginItemSettings({ openAtLogin: open });
  console.log(`[autostart] 开机自启动已${open ? "开启" : "关闭"}`);
});

// ===== 聊天内图片：复制 / 另存为 =====
// 渲染进程右键菜单的「复制图片」「图片另存为」走主进程执行，好处是下载图片不经过渲染进程
// 的 CORS 限制（<img> 能显示不代表 fetch 能跨域拿到字节），且原生能力更稳。
// source 支持三种形式：data URL、http(s) URL、本地路径（或 file://）。

function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
  };
  return map[mime.toLowerCase()] || "";
}

async function readImageSource(source: string): Promise<Buffer> {
  if (source.startsWith("data:")) {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(source);
    if (!m) throw new Error("无法解析的图片数据");
    return Buffer.from(m[2], "base64");
  }
  if (/^https?:\/\//i.test(source)) {
    // 某些图片服务器（如模型生成的 URL、带防盗链的资源）会拒绝无 UA 的请求，返回 400/403。
    // 带上常见浏览器 UA 规避。后端鉴权 URL 的 token 已在 query string 里，无需额外头。
    const res = await fetchWithTimeout(source, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      },
    });
    if (!res.ok) throw new Error(`下载图片失败（HTTP ${res.status}）`);
    return Buffer.from(await res.arrayBuffer());
  }
  // avatar:// / pet:// 自定义协议：映射到本地文件路径
  // （与 protocol.registerFileProtocol 同一套路径解析逻辑）
  if (source.startsWith("avatar://")) {
    const rel = decodeURIComponent(source.replace("avatar://", ""));
    const filePath = path.join(homePath("avatars"), rel);
    return fs.readFileSync(filePath);
  }
  if (source.startsWith("pet://")) {
    const rel = decodeURIComponent(source.replace("pet://", ""));
    const filePath = path.join(getOfficialAvatarsSource(), rel);
    return fs.readFileSync(filePath);
  }
  // 本地路径 / file://
  const filePath = source.startsWith("file://") ? source.slice(7) : source;
  return fs.readFileSync(filePath);
}

// 「图片另存为」：读取字节 → 系统保存对话框 → 写入用户选定路径。
// 任何一环失败都返回 { ok:false, error }，由前端轻提示，绝不静默吞掉。
ipcMain.handle("chat:save-image-as", async (_event, source: unknown) => {
  if (typeof source !== "string" || !source) {
    return { ok: false, error: "图片来源无效" };
  }
  try {
    const buffer = await readImageSource(source);
    const ext = mimeToExt(
      source.startsWith("data:")
        ? (/^data:([^;]+)/.exec(source)?.[1] || "image/png")
        : source.startsWith("http")
          ? "png"
          : (path.extname(source).replace(/^\./, "").toLowerCase() || "png"),
    );
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const { canceled, filePath: dest } = await dialog.showSaveDialog({
      title: "图片另存为",
      defaultPath: `kirari-${stamp}.${ext || "png"}`,
      filters: [
        { name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (canceled || !dest) return { ok: false, canceled: true };
    fs.writeFileSync(dest, buffer);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `保存失败：${(e as Error).message || e}` };
  }
});

// 「复制图片」：把图片字节写入系统剪贴板，写入前先探测真实尺寸避免 0×0。
ipcMain.handle("chat:copy-image", async (_event, source: unknown) => {
  if (typeof source !== "string" || !source) {
    return { ok: false, error: "图片来源无效" };
  }
  try {
    const buffer = await readImageSource(source);
    const img = nativeImage.createFromBuffer(buffer);
    if (img.isEmpty()) throw new Error("图片内容为空或格式无法识别");
    clipboard.writeImage(img);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `复制失败：${(e as Error).message || e}` };
  }
});

// ===== 媒体查看器：独立窗口（替代应用内 overlay）=====
// 解决 overlay 形式的三个问题：
//   1) 不是独立窗口，无法最小化/独立切换
//   2) 滚轮缩放后顶部按钮难触发（overlay 在 chat 窗口内，受滚动影响）
//   3) chromium 默认下载对 data: URL 返回 400
// 路由：?window=viewer&src=<encodeURIComponent(src)>&kind=image|video
const viewerSize = { width: 960, height: 720 };
let viewerWindow: BrowserWindow | null = null;

function createImageViewerWindow(src: string, kind?: string): BrowserWindow {
  if (viewerWindow && !viewerWindow.isDestroyed()) {
    viewerWindow.show();
    viewerWindow.focus();
    return viewerWindow;
  }
  const { workAreaSize } = screen.getPrimaryDisplay();
  const x = Math.max(0, Math.round((workAreaSize.width - viewerSize.width) / 2));
  const y = Math.max(0, Math.round((workAreaSize.height - viewerSize.height) / 2));

  const win = new BrowserWindow({
    title: "媒体查看器",
    width: viewerSize.width,
    height: viewerSize.height,
    minWidth: 480,
    minHeight: 360,
    x,
    y,
    show: false,
    frame: false,
    backgroundColor: "#0e0e12",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  viewerWindow = win;
  win.on("closed", () => {
    if (viewerWindow === win) viewerWindow = null;
  });

  const theme = clientConfig.theme || DEFAULT_THEME;
  const query: Record<string, string> = { window: "viewer", theme, src };
  if (kind) query.kind = kind;
  if (process.env.VITE_DEV_SERVER_URL) {
    const url = new URL(`?window=viewer&theme=${theme}`, process.env.VITE_DEV_SERVER_URL);
    url.searchParams.set("src", src);
    if (kind) url.searchParams.set("kind", kind);
    win.loadURL(url.toString());
  } else {
    win.loadFile(path.resolve(__dirname, "../dist/index.html"), { query });
  }
  win.once("ready-to-show", () => {
    const viewerTitle = kind === "video" ? "视频查看器" : "图片查看器";
    win.setTitle(viewerTitle);
    win.show();
    if (isDebugMode()) win.webContents.openDevTools({ mode: "detach" });
  });
  hardenWindowLinks(win);
  return win;
}

// viewer 窗口已打开时，推送新媒体（更新内容而非再开窗口）。
ipcMain.handle("viewer:open", (_event, src: unknown, kind?: unknown) => {
  if (typeof src !== "string" || !src) return;
  if (viewerWindow && !viewerWindow.isDestroyed()) {
    viewerWindow.show();
    viewerWindow.focus();
    viewerWindow.webContents.send("viewer:update", src, typeof kind === "string" ? kind : undefined);
    return;
  }
  createImageViewerWindow(src, typeof kind === "string" ? kind : undefined);
});

// 渲染进程判断 URL 是否为媒体（图片/视频），用于 setWindowOpenHandler 与 markdown 链接分流。
function isMediaUrl(url: string): boolean {
  if (url.startsWith("data:image/") || url.startsWith("data:video/")) return true;
  if (url.startsWith("avatar://") || url.startsWith("pet://")) return true;
  return /\.(png|jpe?g|gif|webp|bmp|svg|ico|mp4|webm|mov|mkv|avi|m4v)(\?.*)?$/i.test(url);
}
function isVideoUrl(url: string): boolean {
  if (url.startsWith("data:video/")) return true;
  return /\.(mp4|webm|mov|mkv|avi|m4v)(\?.*)?$/i.test(url);
}

/**
 * 窗口链接加固：应用内所有窗口统一拦截「打开新窗口」与「页面内导航」。
 *
 * 背景：渲染进程里任何 <a target="_blank"> / window.open / 裸 <a> 点击，
 * 默认会让 Electron 创建一个带菜单栏 + 系统标题栏的裸 Chromium 窗口
 * （对图片 URL 就是 Chromium 默认图片查看页），完全脱离应用窗口体系。
 * 这里统一分流：
 *   - 媒体 URL（图片/视频/data:/avatar://pet://）→ 自定义 MediaViewer 窗口
 *   - http(s) 普通链接 → 系统默认浏览器
 *   - 其他协议（file://、cmd: 等）→ 直接拒绝
 * 同时阻止页面内导航：所有窗口都是单页应用，<a> 无 target 点击不应把当前窗口导航走。
 */
function hardenWindowLinks(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isMediaUrl(url)) {
      if (viewerWindow && !viewerWindow.isDestroyed()) {
        viewerWindow.show();
        viewerWindow.focus();
        viewerWindow.webContents.send("viewer:update", url, isVideoUrl(url) ? "video" : "image");
      } else {
        createImageViewerWindow(url, isVideoUrl(url) ? "video" : "image");
      }
      return { action: "deny" };
    }
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    // 放行初始 loadURL/loadFile（dev server / 本地 index.html），拦截运行时被 <a> 导航走。
    const current = win.webContents.getURL();
    if (url === current) return;
    event.preventDefault();
    if (isMediaUrl(url)) {
      if (viewerWindow && !viewerWindow.isDestroyed()) {
        viewerWindow.show();
        viewerWindow.focus();
        viewerWindow.webContents.send("viewer:update", url, isVideoUrl(url) ? "video" : "image");
      } else {
        createImageViewerWindow(url, isVideoUrl(url) ? "video" : "image");
      }
    } else if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });
}

// viewer 保存媒体：接收渲染进程已 fetch 到的字节，只负责弹保存对话框 + 写文件。
// 对图片和视频通用——主进程只写字节，不解析内容；ext 由渲染进程从 blob.type / URL 推断。
// 这样无论 src 是 data: / http(s) / avatar:// / pet:// / file://，只要 viewer 能显示就能保存。
ipcMain.handle(
  "viewer:save-media-bytes",
  async (_event, bytes: unknown, suggestedExt: unknown): Promise<{ ok: boolean; path?: string; error?: string; canceled?: boolean }> => {
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength === 0) {
      return { ok: false, error: "媒体数据为空" };
    }
    const ext = typeof suggestedExt === "string" ? suggestedExt.replace(/^\./, "").toLowerCase() : "png";
    // 图片 + 视频扩展名白名单
    const safeExt = [
      "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico",
      "mp4", "webm", "mov", "mkv", "avi", "m4v",
    ].includes(ext) ? ext : "png";
    const isVideo = ["mp4", "webm", "mov", "mkv", "avi", "m4v"].includes(safeExt);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    try {
      const { canceled, filePath: dest } = await dialog.showSaveDialog({
        title: isVideo ? "视频另存为" : "图片另存为",
        defaultPath: `kirari-${stamp}.${safeExt}`,
        filters: [
          { name: isVideo ? "视频" : "图片", extensions: [safeExt] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (canceled || !dest) return { ok: false, canceled: true };
      await fs.promises.writeFile(dest, Buffer.from(bytes));
      return { ok: true, path: dest };
    } catch (e) {
      return { ok: false, error: `保存失败：${(e as Error).message || e}` };
    }
  },
);

// viewer 复制图片：接收渲染进程已 fetch 到的字节，写入系统剪贴板。
ipcMain.handle(
  "viewer:copy-image-bytes",
  async (_event, bytes: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength === 0) {
      return { ok: false, error: "图片数据为空" };
    }
    try {
      const img = nativeImage.createFromBuffer(Buffer.from(bytes));
      if (img.isEmpty()) throw new Error("图片内容为空或格式无法识别");
      clipboard.writeImage(img);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `复制失败：${(e as Error).message || e}` };
    }
  },
);

// 重新扫描 userData/avatars：把新增的（含 frames.json 的）子目录注册为自定义形象并广播。
ipcMain.handle("avatar:rescan", () => {
  scanAvatarsIntoConfig();
  broadcastAvatar();
  return clientConfig.customAvatars || [];
});

// 上传形象压缩包：选择 ZIP → 解压到 userData/avatars/<包名>/ → 校验 frames.json 与精灵图 →
// 注册 avatar:// 协议并切换到该形象。压缩包内部结构与文件夹一致；
// 若根目录只有一个文件夹则自动剥掉这层，使 frames.json 直接落在形象目录下。
ipcMain.handle("avatar:import-zip", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择形象压缩包",
    properties: ["openFile"],
    filters: [{ name: "形象压缩包", extensions: ["zip"] }],
  });
  if (result.canceled || !result.filePaths[0])
    return { ok: false, message: "已取消" };
  const zipPath = result.filePaths[0];
  const baseName = path.basename(zipPath, path.extname(zipPath)) || "avatar";
  const root = getAvatarsRoot();
  const destDir = path.join(root, baseName);
  try {
    fs.mkdirSync(root, { recursive: true });
    // 同名形象先清空，避免旧文件残留
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    await extract(zipPath, { dir: destDir });
    // 防 zip slip：校验所有解压文件都落在 destDir 内
    if (!allExtractedUnder(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true });
      return { ok: false, message: "压缩包包含非法路径，已拒绝" };
    }
    // 若解压后仅有一个子目录且内含 frames.json，则上移一层（去掉多余根目录）
    flattenSingleRoot(destDir);
    const framesPath = path.join(destDir, "frames.json");
    if (!fs.existsSync(framesPath)) {
      fs.rmSync(destDir, { recursive: true, force: true });
      return { ok: false, message: "压缩包内缺少 frames.json" };
    }
    // 校验每个动画片段引用的图片都存在
    const manifest = JSON.parse(fs.readFileSync(framesPath, "utf8"));
    const missing = collectMissingSheets(manifest, destDir);
    if (missing.length) {
      fs.rmSync(destDir, { recursive: true, force: true });
      return { ok: false, message: "以下精灵图缺失：" + missing.join(", ") };
    }
    const metaInfo = readAvatarMeta(framesPath, baseName);
    const meta: AvatarMeta = {
      id: "custom-" + baseName,
      name: metaInfo.name,
      author: metaInfo.author,
      version: metaInfo.version,
      type: metaInfo.type,
      src: `avatar://${encodeURIComponent(baseName)}/frames.json`,
      builtin: false,
    };
    clientConfig.customAvatars = clientConfig.customAvatars || [];
    const idx = clientConfig.customAvatars.findIndex((a) => a.id === meta.id);
    if (idx >= 0) clientConfig.customAvatars[idx] = meta;
    else clientConfig.customAvatars.push(meta);
    clientConfig.avatar = meta;
    saveClientConfig();
    broadcastAvatar();
    return { ok: true, meta };
  } catch (e) {
    return {
      ok: false,
      message: "解压失败：" + (e instanceof Error ? e.message : ""),
    };
  }
});

// 导入自定义精灵形象：弹出目录选择框，校验 frames.json 后复制到 userData/avatars，
// 注册 avatar:// 协议供渲染进程加载，并切换到该形象。
ipcMain.handle("avatar:import-folder", async () => {
  const result = await dialog.showOpenDialog({
    title: "选择精灵形象文件夹",
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return { ok: false, message: "已取消" };
  const srcDir = result.filePaths[0];
  const framesPath = path.join(srcDir, "frames.json");
  if (!fs.existsSync(framesPath)) return { ok: false, message: "该文件夹缺少 frames.json" };
  let manifest: Record<string, unknown> & { type?: unknown } = {};
  try {
    manifest = JSON.parse(fs.readFileSync(framesPath, "utf8"));
  } catch {
    return { ok: false, message: "frames.json 解析失败" };
  }
  if (!manifest || typeof manifest !== "object") return { ok: false, message: "frames.json 内容无效" };
  const name = path.basename(srcDir);
  const destDir = path.join(homePath("avatars"), name);
  try {
    fs.cpSync(srcDir, destDir, { recursive: true });
  } catch (e) {
    return { ok: false, message: "复制失败：" + (e instanceof Error ? e.message : "") };
  }
  const metaInfo = readAvatarMeta(framesPath, name);
  const meta: AvatarMeta = {
    id: "custom-" + name,
    name: metaInfo.name,
    author: metaInfo.author,
    version: metaInfo.version,
    type: metaInfo.type,
    src: `avatar://${encodeURIComponent(name)}/frames.json`,
    builtin: false,
  };
  clientConfig.customAvatars = clientConfig.customAvatars || [];
  const idx = clientConfig.customAvatars.findIndex((a) => a.id === meta.id);
  if (idx >= 0) clientConfig.customAvatars[idx] = meta;
  else clientConfig.customAvatars.push(meta);
  clientConfig.avatar = meta;
  saveClientConfig();
  broadcastAvatar();
  return { ok: true, meta };
});
// ---- 模型配置（config.json）：用户级可编辑配置文件 ----
// 所有设置读写都在本机完成，凭证由用户自持。
ipcMain.handle("config:get", () => effectiveModelConfig());
ipcMain.handle("config:set", (_event, patch: Record<string, unknown>) => {
  writeModelConfigFile({
    endpoint: typeof patch.endpoint === "string" ? patch.endpoint : undefined,
    model: typeof patch.model === "string" ? patch.model : undefined,
    key: typeof patch.key === "string" ? patch.key : undefined,
    searchKey: typeof patch.searchKey === "string" ? patch.searchKey : undefined,
    searchEndpoint: typeof patch.searchEndpoint === "string" ? patch.searchEndpoint : undefined,
    searchProvider: typeof patch.searchProvider === "string" ? patch.searchProvider : undefined,
    basePersona: typeof patch.basePersona === "string" ? patch.basePersona : undefined,
  });
  return effectiveModelConfig();
});

// config.json 被外部编辑器修改（或本进程写入）后：刷新引擎并广播给所有窗口。
function handleModelConfigChanged(cfg: ReturnType<typeof readModelConfigFile>) {
  // 重新装载前端能力并刷新「大脑就绪」状态（引擎按配置指纹自动重建上下文）。
  reRegisterFrontendTools();
  for (const win of [petWindow, chatWindow, settingsWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send("config:changed", cfg);
  }
}

// ---- 思考模式（config.json 的 thinking.mode）：设置页单独读写 ----
// 不塞进 config:set 的字符串补丁通道：thinking 是嵌套对象（{ mode }），
// 那条通道只处理顶层字符串字段，混进去会把对象写成 "[object Object]"。
// 语义与核心版 consoleRoutes 的 GET/PUT /api/settings 的 thinking 字段一致：
// 只改它一个字段时立刻返回，不影响模型/密钥/搜索配置。
ipcMain.handle("config:get-thinking", () => getThinking());
ipcMain.handle("config:set-thinking", (_event, mode: unknown) => {
  const saved = setThinking(typeof mode === "string" ? mode : "off");
  // 与 config:set 同样的显式通知：本进程内的保存要立刻让设置窗口与引擎看到。
  handleModelConfigChanged(effectiveModelConfig());
  return saved;
});

// ---- 多模型：用户自建多套「地址 + 型号 + 钥匙」，任选一套当前使用 ----
// 语义与核心版控制台一致：顶层 endpoint/model/key 才是「当前生效」，
// 「设为当前」= 覆盖顶层字段 → handleModelConfigChanged → 引擎自动重建上下文。
ipcMain.handle("models:list", () => listModelProfiles());
ipcMain.handle(
  "models:add",
  (_e, p: { name: unknown; endpoint: unknown; model: unknown; key: unknown }) => {
    if (
      typeof p?.name !== "string" ||
      !p.name.trim() ||
      typeof p?.endpoint !== "string" ||
      !p.endpoint.trim() ||
      typeof p?.model !== "string" ||
      !p.model.trim() ||
      typeof p?.key !== "string" ||
      !p.key.trim()
    ) {
      throw new Error("名字、服务地址、型号、钥匙都要填");
    }
    return addModelProfile({
      name: p.name,
      endpoint: p.endpoint,
      model: p.model,
      key: p.key,
    });
  },
);
ipcMain.handle(
  "models:update",
  (_e, p: { id: unknown; name?: unknown; endpoint?: unknown; model?: unknown; key?: unknown }) => {
    if (typeof p?.id !== "number") throw new Error("模型 id 无效");
    // 编辑「当前使用」那一套时顶层生效字段一并同步（model-config 内部处理），
    // 写盘后主动通知 → 引擎按配置指纹重建上下文 + 广播所有窗口 → 聊天状态立刻刷新。
    const next = updateModelProfile(p.id, {
      name: typeof p.name === "string" ? p.name : undefined,
      endpoint: typeof p.endpoint === "string" ? p.endpoint : undefined,
      model: typeof p.model === "string" ? p.model : undefined,
      key: typeof p.key === "string" ? p.key : undefined,
    });
    if (!next) throw new Error("这套大脑不存在（可能已被删除）");
    return { ok: true };
  },
);
ipcMain.handle("models:delete", (_e, id: unknown) => {
  if (typeof id !== "number") throw new Error("模型 id 无效");
  const ok = deleteModelProfile(id);
  if (!ok) throw new Error("这套大脑不存在（可能已被删除）");
  // 删掉当前套：顶层生效字段保持不动（聊天还能继续用），activeId 由读取方返回 null
  return { ok: true, list: listModelProfiles() };
});
ipcMain.handle("models:activate", (_e, id: unknown) => {
  if (typeof id !== "number") throw new Error("模型 id 无效");
  const next = activateModelProfile(id);
  if (!next) throw new Error("这套大脑不存在（可能已被删除）");
  // 顶层生效字段变了：引擎按配置指纹重建上下文 + 广播所有窗口（下一条消息就用新套）
  handleModelConfigChanged(next);
  return { ok: true, list: listModelProfiles() };
});

// 监听 config.json 外部编辑：用户用文本编辑器改文件后实时同步到后端与前端。
onModelConfigChanged(handleModelConfigChanged);

function getDefaultWindowPosition(win: PetWindow) {
  const display = screen.getPrimaryDisplay();
  const bounds = win.getBounds();
  const { x, y, width, height } = display.workArea;

  return {
    x: x + width - bounds.width - 32,
    y: y + height - bounds.height - 32,
  };
}

function resetWindowPosition(win: PetWindow) {
  const nextPosition = getDefaultWindowPosition(win);
  win.setPosition(nextPosition.x, nextPosition.y, false);
  win.moveTop();
}

// 桌宠窗口位置持久化：把当前窗口左上角坐标写入客户端配置（pet-client.config.json），
// 下次启动优先恢复，避免每次都回到默认右下角。
function persistWindowPosition(win: PetWindow) {
  try {
    if (win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    clientConfig.window = { x, y };
    saveClientConfig();
  } catch (e) {
    console.error("[window] 保存桌宠位置失败:", e);
  }
}

// 校验坐标是否落在任一显示器的可见区域内（左上角在某块屏幕 bounds 内即可），
// 防止多显示器/分辨率变化后持久化坐标跑到屏幕外导致桌宠"消失"。
function isPositionOnScreen(x: number, y: number, _w: number, _h: number): boolean {
  return screen.getAllDisplays().some((d) => {
    const b = d.bounds;
    return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
  });
}

function resolveTrayIconPath() {
  // 使用软件图标 app-icon.ico（与 exe / 任务栏 / 安装包一致），而非旧的 tray.png
  if (process.env.VITE_DEV_SERVER_URL) {
    return path.resolve(__dirname, "../public/app-icon.ico");
  }

  return path.resolve(__dirname, "../dist/app-icon.ico");
}

function getTrayIcon() {
  const icon = nativeImage.createFromPath(resolveTrayIconPath());
  return icon.resize({ width: 16, height: 16 });
}

function getAllLiveWindows() {
  return [petWindow, chatWindow].filter((win): win is PetWindow => !!win && !win.isDestroyed());
}

function broadcastChatState(state: ChatStateSnapshot) {
  getAllLiveWindows().forEach((win) => {
    win.webContents.send("chat:state", state);
  });
}

function broadcastAdapterStatus() {
  const status: AdapterStatus[] = adapterManager ? adapterManager.list() : [];
  getAllLiveWindows().forEach((win) => {
    win.webContents.send("adapter:status", status);
  });
}

/**
 * 本机会话 id（userData/local-session.json，见 ai/local-session.ts）。
 * 启动时由 ensureLocalSessionId() 定下，聊天服务固定用它 —— 和核心版控制台同一个会话。
 * 空串 = 还没初始化（极早期调用），此时退化为服务自己生成随机 id。
 */
let localSessionId = "";

function ensureChatSessionService() {
  const uid = resolveChatUserid();
  if (!chatSessionService || chatServiceUserid !== uid) {
    if (chatSessionService) chatSessionService.dispose();
    chatServiceUserid = uid;
    // AI 引擎跑在本进程内：不再连接后端，也不用令牌握手。
    chatSessionService = new ChatSessionService({
      userid: uid,
      emitState: broadcastChatState,
      localKnowledge: localKnowledge ?? undefined,
      // 固定的本机会话（与核心版共用）——换掉过去「每次启动重掷随机 id」的做法
      sessionId: localSessionId || undefined,
      // 组网上行出口。⚠️ 之前这里从未接线 —— relaySender 一直 undefined，
      // 桌面端当叶子时聊天悄悄走了本地模型（花自己的额度，主机毫不知情）。
      relaySender: (content, images, kbContext) => {
        if (!netManager || !netManager.canStartNetworking()) return null;
        // 全节点一致视图：不管本机当前是叶子还是主机，都把用户输入交给组网路由。
        // 叶子 → 上行给主机；主机 → 本地提交给自己的路由。
        // 返回 requestId：用户消息本身由 relay_prompt 广播统一落地，
        // 这样请求方和其他所有节点看到的是同一条。
        const sessionId = chatSessionService?.getSessionId() ?? "";
        const kb = kbContext.length > 0 ? kbContext : undefined;
        if (netManager.role === "host") {
          return netManager.submitLocalPrompt(content, sessionId, images, kb);
        }
        return netManager.relay(content, sessionId, images, kb);
      },
    });
    // 暴露给 MCP / skill 保存后「重新注册工具」时调用。
    (globalThis as any).__chatSessionService = chatSessionService;
  }

  return chatSessionService;
}


function ensurePetWindow() {
  if (!petWindow || petWindow.isDestroyed()) {
    petWindow = createWindow();
  }

  return petWindow;
}

function ensureChatWindow() {
  if (!chatWindow || chatWindow.isDestroyed()) {
    chatWindow = createChatWindow();
  }

  return chatWindow;
}

function showChatWindow() {
  const win = ensureChatWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  // 聊天窗口已打开：通知桌宠窗口清零未读（打开即视为已读）。
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send("chat:open-changed", true);
  }
  updateTrayMenu();
}

function showPetWindow() {
  const win = ensurePetWindow();
  win.showInactive();
  win.setSkipTaskbar(true);
  win.setAlwaysOnTop(true);
  win.moveTop();
  updateTrayMenu();
}

function hidePetWindow() {
  if (!petWindow) return;

  petWindow.hide();
  updateTrayMenu();
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

function updateTrayMenu() {
  if (!tray) return;

  const isWindowVisible = petWindow?.isVisible() ?? false;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "显示桌宠",
        enabled: !isWindowVisible,
        click: showPetWindow,
      },
      {
        label: "隐藏桌宠",
        enabled: isWindowVisible,
        click: hidePetWindow,
      },
      { type: "separator" },
      {
        label: "打开聊天",
        click: showChatWindow,
      },
      { type: "separator" },
      {
        label: "打开设置",
        click: createSettingsWindow,
      },
      {
        label: "打开调试日志",
        click: () => {
          const p = getLogPath();
          if (p) shell.openPath(path.dirname(p));
          else dialog.showErrorBox("无法打开日志", "未找到日志文件路径，可能在 sandbox 环境下 userData 不可写。");
        },
      },
      { type: "separator" },
      {
        label: "重置位置",
        click: () => {
          const win = ensurePetWindow();
          resetWindowPosition(win);
          showPetWindow();
        },
      },
      { type: "separator" },
      {
        label: "退出",
        click: quitApp,
      },
    ]),
  );
}

function createTray() {
  if (tray) return;

  tray = new Tray(getTrayIcon());
  tray.setToolTip("Kirari绮莉");
  tray.on("click", () => {
    if (petWindow?.isVisible()) {
      hidePetWindow();
      return;
    }

    showPetWindow();
  });
  updateTrayMenu();
}

function createWindow() {
  const win = new BrowserWindow({
    title: "Kirari绮莉",
    frame: false,
    show: false,
    skipTaskbar: true,
    transparent: true,
    // 透明窗口在 Windows 上默认是直角矩形，圆角需显式开启，否则四角会透出半透明直角轮廓。
    roundedCorners: true,
    width: petWindowSize.width,
    height: petWindowSize.height,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    autoHideMenuBar: true,
    resizable: false,
    maximizable: false,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  petWindow = win;
  // 关键修复：透明无边框窗口在 Windows 高 DPI 下，DWM 会在 setPosition 时错误地放大窗口。
  // setMinimumSize/setMaximumSize 在透明窗口上被 DWM 忽略（Electron 已知 bug），所以
  // 改用 resize 事件兜底：一旦窗口被撑大，立即用 setBounds 拉回目标尺寸。
  const targetSize = { width: petWindowSize.width, height: petWindowSize.height };
  
  win.on("resize", () => {
    const b = win.getBounds();
    // 只要尺寸偏离目标（容忍 ±0px，因为 DWM 每帧都在尝试放大），立即强制拉回。
    // 用 setBounds 同时改位置+尺寸，避免单独 setSize 又触发 DWM 坐标重算。
    if (b.width !== targetSize.width || b.height !== targetSize.height) {
      win.setBounds({ x: b.x, y: b.y, width: targetSize.width, height: targetSize.height }, false);
    }
  });
  // 优先恢复持久化位置；坐标无效（如屏幕外）则回退默认右下角。
  const saved = clientConfig.window;
  if (saved && isPositionOnScreen(saved.x, saved.y, petWindowSize.width, petWindowSize.height)) {
    win.setPosition(saved.x, saved.y, false);
  } else {
    resetWindowPosition(win);
  }
  win.setAlwaysOnTop(true);
  win.setSkipTaskbar(true);

  win.on("close", (event) => {
    if (isQuitting) return;

    event.preventDefault();
    hidePetWindow();
  });

  win.on("show", updateTrayMenu);
  win.on("hide", updateTrayMenu);
  win.on("closed", () => {
    if (petWindow === win) petWindow = null;
    updateTrayMenu();
  });

  win.once("ready-to-show", () => {
    showPetWindow();
    if (isDebugMode()) win.webContents.openDevTools({ mode: "detach" });
    const snapshot = ensureChatSessionService().getSnapshot();
    win.webContents.send("chat:state", snapshot);
  });

  const petTheme = clientConfig.theme || DEFAULT_THEME;
  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(new URL(`?theme=${petTheme}`, process.env.VITE_DEV_SERVER_URL).toString());
  } else {
    win.loadFile(path.resolve(__dirname, "../dist/index.html"), { query: { theme: petTheme } });
  }

  hardenWindowLinks(win);

  return win;
}

function createChatWindow() {
  // 透明无边框窗口在 Windows 上若不给 x/y 会让系统默认坐标算错（常被甩到屏幕外被截断）。
  // 这里按主显示器工作区（排除任务栏）显式居中，保证窗口完整可见。
  const { workAreaSize } = screen.getPrimaryDisplay();
  const x = Math.max(0, Math.round((workAreaSize.width - chatWindowSize.width) / 2));
  const y = Math.max(0, Math.round((workAreaSize.height - chatWindowSize.height) / 2));

  const win = new BrowserWindow({
    title: `和 ${clientConfig.petName || "Kirari"} 聊天`,
    width: chatWindowSize.width,
    height: chatWindowSize.height,
    x,
    y,
    minWidth: 720,
    minHeight: 520,
    show: false,
    frame: false,
    transparent: true,
    // 透明窗口在 Windows 上默认是直角矩形，圆角需显式开启，否则四角会透出半透明直角轮廓。
    roundedCorners: true,
    // 关掉 OS DWM 窗口级阴影，否则圆角内容外层会被画矩形阴影包住，形成"假圆角"。
    hasShadow: false,
    backgroundColor: "#00000000",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, "preload.js"),
      // 聊天窗口渲染进程用 window.require('electron').ipcRenderer 收发消息（见
      // useChatSocket.ts），故保留 nodeIntegration、关闭 contextIsolation。此时
      // contextBridge 不生效，图片操作在 ChatWindow.vue 里走 ipcRenderer 兜底。
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  chatWindow = win;

  // 聊天窗口关闭时通知桌宠窗口（已读状态复位），由 Pinia store 在关闭后
  // 对期间来的新消息重新计入未读。打开即视为已读的逻辑见 showChatWindow。
  win.on("closed", () => {
    if (chatWindow === win) chatWindow = null;
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send("chat:open-changed", false);
    }
    updateTrayMenu();
  });

  win.once("ready-to-show", () => {
    if (isDebugMode()) win.webContents.openDevTools({ mode: "detach" });
    const snapshot = ensureChatSessionService().getSnapshot();
    win.webContents.send("chat:state", snapshot);
  });

  const chatTheme = clientConfig.theme || DEFAULT_THEME;
  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(new URL(`?window=chat&theme=${chatTheme}`, process.env.VITE_DEV_SERVER_URL).toString());
  } else {
    win.loadFile(path.resolve(__dirname, "../dist/index.html"), {
      query: { window: "chat", theme: chatTheme },
    });
  }

  hardenWindowLinks(win);

  return win;
}

ipcMain.handle("chat:get-state", () => {
  return ensureChatSessionService().getSnapshot();
});

// ---- 机器人适配器管理（OneBot / QQ 官方机器人）----
ipcMain.handle("adapter:media", (_event, request) => {
  assertNotLeaf();
  const cfg = adapterManager?.list().find(item => item.id === request?.adapterId);
  if (!cfg) throw new Error("适配器不存在");
  return new ReplyMedia(KIRARI_HOME_PATHS.home, cfg.id).manage(cfg, request);
});
ipcMain.handle("adapter:list", () => (adapterManager ? adapterManager.list() : []));
ipcMain.handle("adapter:add", (_event, cfg) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.add(cfg);
});
ipcMain.handle("adapter:update", (_event, id: string, patch) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.update(id, patch);
});
ipcMain.handle("adapter:remove", (_event, id: string) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.remove(id);
});
ipcMain.handle("adapter:connect", (_event, id: string) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.connect(id);
});
ipcMain.handle("adapter:disconnect", (_event, id: string) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.disconnect(id);
});
ipcMain.handle("adapter:set-owner", (_event, adapterId: string, accountKey: string) => {
  assertNotLeaf();
  if (!adapterManager) throw new Error("适配器管理器未初始化");
  return adapterManager.setOwner(adapterId, accountKey);
});

ipcMain.on("chat:send-message", (_event, payload: { text: string; images?: string[] }) => {
  void ensureChatSessionService().sendMessage(payload);
});

ipcMain.on("desktop-pet:drag-start", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;

  const [x, y] = win.getPosition();
  // screen.getCursorScreenPoint() 与 win.getPosition()/getBounds() 同为 DIP（逻辑像素），
  // 直接相减即可，不要按 scaleFactor 换算。下方点穿轮询同此坐标系。
  const pointerStart = screen.getCursorScreenPoint();
  dragState = {
    windowId: win.id,
    windowStart: { x, y },
    pointerStart,
  };
  win.moveTop();
});

ipcMain.on("desktop-pet:drag-move", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || !dragState || dragState.windowId !== win.id) return;

  // 光标与窗口位置同为 DIP，直接相减（不除 scaleFactor）。
  const cursor = screen.getCursorScreenPoint();
  const nextX = Math.round(dragState.windowStart.x + cursor.x - dragState.pointerStart.x);
  const nextY = Math.round(dragState.windowStart.y + cursor.y - dragState.pointerStart.y);
  win.setPosition(nextX, nextY, false);
});

ipcMain.on("desktop-pet:drag-end", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  dragState = null;
  // 拖动结束：把最终位置持久化，下次启动恢复。
  if (win) persistWindowPosition(win);
});

// 渲染进程上报视口尺寸 / dpr，用于坐实「窗口内坐标」与「光标坐标」是否同一坐标系。
ipcMain.on("desktop-pet:diag", (_event, d) => {
  console.log("[renderer-diag] innerW=", d?.innerW, "innerH=", d?.innerH, "dpr=", d?.dpr);
});

// 逐像素点穿：渲染进程按光标处像素 alpha 判定后，通知主进程切换窗口的鼠标穿透。
// ignore=true 时桌宠窗口忽略鼠标、事件透传给下方窗口，实现"只有角色实心区才拦截、
// 透明背景可点穿"。光标位置由主进程轮询（见下方 setInterval）后广播给渲染进程，
// 不依赖窗口是否接收鼠标事件，从根上规避死锁。
ipcMain.on("desktop-pet:set-ignore-mouse", (event, ignore: boolean) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(ignore);
});

// 光标轮询：主进程 screen 模块可用（渲染进程在 Electron 42 下已不可用），
// 每 20ms 取一次全局光标，换算成相对桌宠窗口的视口坐标，广播给渲染进程做逐像素判定。
// 关键：轮询在主进程，与桌宠窗口是否处于"点穿"(setIgnoreMouseEvents=true) 无关，
// 因此光标移回角色实心区时仍能正常广播、关闭点穿，不会陷入"点穿后收不到事件"的死锁。
let lastCursorSent = { x: Number.NaN, y: Number.NaN };
setInterval(() => {
  if (!petWindow || petWindow.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  const b = petWindow.getBounds();
  // screen.getCursorScreenPoint() 与 getBounds() 同为 DIP（逻辑像素），同坐标系直接相减，
  // 得到「光标相对窗口的逻辑偏移」，供渲染进程配合 getBoundingClientRect 做命中测试。
  // 注意：不要按 scaleFactor 换算——二者本就在同一坐标系，多除一次 scale 会让高 DPI 下
  // 坐标被错误缩小/缩放，命中测试整片错位/越界 → 窗口被永久点穿（点不到、拖不动）。
  const lx = cursor.x - b.x;
  const ly = cursor.y - b.y;
  // 坐标无变化则跳过，避免无谓 IPC 抖动
  if (lx === lastCursorSent.x && ly === lastCursorSent.y) return;
  lastCursorSent = { x: lx, y: ly };
  petWindow.webContents.send("desktop-pet:cursor", { x: lx, y: ly });
}, 20);

ipcMain.on("desktop-pet:reset-position", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;

  resetWindowPosition(win);
  // 重置后也持久化为默认位置，使下次启动保持右下角。
  persistWindowPosition(win);
});

ipcMain.on("desktop-pet:open-chat", () => {
  showChatWindow();
});

// 悬浮菜单入口：从桌宠窗口打开设置界面 / 隐藏桌宠。
ipcMain.on("desktop-pet:open-settings", () => {
  createSettingsWindow();
});

ipcMain.on("desktop-pet:hide", () => {
  hidePetWindow();
});

ipcMain.on("desktop-pet:show-context-menu", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);

  Menu.buildFromTemplate([
    {
      label: "打开聊天",
      click: showChatWindow,
    },
    {
      // 专注模式（不主动打扰）：开 → 她的自动主动搭话全停（手动聊天照常）。
      // 单一真相是 clientConfig.presenceFocus；focusProvider 每次 tick 重读，立即生效。
      label: clientConfig.presenceFocus ? "取消专注模式（恢复主动搭话）" : "专注模式（不主动打扰）",
      click: () => {
        setPresenceFocus(!clientConfig.presenceFocus);
      },
    },
    {
      label: "重置位置",
      click: () => {
        const petWin = ensurePetWindow();
        resetWindowPosition(petWin);
        showPetWindow();
      },
    },
    { type: "separator" },
    {
      label: "隐藏桌宠",
      click: hidePetWindow,
    },
  ]).popup({ window: win ?? undefined });
});

// 设置页 / 调试面板读她的状态（今日开口次数、心情摘要）。
ipcMain.handle("presence:get-status", () => {
  try {
    return {
      summary: summarizePresence(loadOrInitPresenceState(Date.now()), Date.now()),
      outreachToday: presenceSchedule.outreachToday(),
      focus: clientConfig.presenceFocus === true,
    };
  } catch (e) {
    return { summary: "还没有状态", outreachToday: 0, focus: false, error: e instanceof Error ? e.message : String(e) };
  }
});

// 专注模式开关（设置页 / 托盘共用）。写盘 → 下一次 tick 生效。
ipcMain.handle("presence:set-focus", (_event, on: unknown) => {
  setPresenceFocus(on === true);
  return clientConfig.presenceFocus === true;
});

app.whenReady().then(async () => {
  environment.setDevice("focus", !!clientConfig.presenceFocus);
  environment.setDevice("suspended", false);
  const routineCare = new Care(KIRARI_HOME_PATHS.home);
  monitorScenes(routineCare);
  setInterval(() => {
    try { routineCare.sampleScene(environment.scene()); }
    catch { console.warn("[care] 场景统计暂不可用"); }
  }, 300000).unref();
  if (powerMonitor.getSystemIdleState(60) === "locked") environment.setDevice("locked", true);
  powerMonitor.on("lock-screen", () => environment.setDevice("locked", true));
  powerMonitor.on("unlock-screen", () => environment.setDevice("locked", false));
  powerMonitor.on("suspend", () => environment.setDevice("suspended", true));
  powerMonitor.on("resume", () => environment.setDevice("suspended", false));
  // 安装向导「开机自动启动」勾选：以一次性标志拉起本进程，仅写入登录项后退出，
  // 不创建任何窗口（避免闪窗）。保证与设置界面勾选走同一套 Electron 登录项机制。
  if (process.argv.includes("--set-auto-launch")) {
    app.setLoginItemSettings({ openAtLogin: true });
    console.log("[autostart] 安装向导请求设置开机启动，已写入登录项并退出");
    app.quit();
    return;
  }

  // 卸载清理：由 NSIS customUnInstall 阶段以一次性标志拉起本进程，
  // 仅移除登录项（HKCU\...\Run 的开机启动注册表项）后退出，不创建任何窗口。
  // 与设置界面「开机自启动」、安装向导勾选共用同一套 Electron 登录项机制，
  // 保证写入与清除的是同一条登录项。
  if (process.argv.includes("--clear-auto-launch")) {
    app.setLoginItemSettings({ openAtLogin: false });
    console.log("[autostart] 卸载清理请求，已移除开机启动登录项并退出");
    app.quit();
    return;
  }

  // 初始化日志（劫持 console，主进程输出同时落盘到 userData/logs/）。
  // 必须在任何 console.* 输出之前调用，确保调试信息不丢失。
  const logPath = initAppLogger();
  const debug = isDebugMode();
  console.log("========================================");
  console.log(`Kirari绮莉 启动`);
  console.log(`调试模式: ${debug ? "开 (--debug)" : "关"}`);
  console.log(`日志文件: ${logPath ?? "(无法写入，请检查 userData 权限)"}`);
  console.log(`大脑: 本机自带（进程内引擎）`);
  console.log("========================================");

  // ── 数据根就位（~/.kirari），并把旧 userData 里的数据一次性复制过来 ──
  // 只复制不移动：用户原目录一个字节都不动，出问题还能回退。
  // HOME_PATHS 是本次运行的数据布局真源（与核心版 kirariHome 的 LAYOUT 同构）。
  const HOME_PATHS = homePaths();
  console.log(`[home] 数据根 = ${KIRARI_HOME_PATHS.home}`);
  console.log(`[home] 缓存目录 = ${KIRARI_HOME_PATHS.sessionData}`);
  const migrated = migrateLegacyHome({ root: KIRARI_HOME_PATHS.home });
  if (migrated.ran) {
    console.log(
      `[home] 已从旧位置复制数据：${migrated.from ?? "（无旧数据）"}；` +
        `复制 ${migrated.copied.length} 项、跳过已存在 ${migrated.skipped.length} 项` +
        (migrated.failed.length ? `、失败 ${migrated.failed.length} 项（原件未动）` : ""),
    );
  }

  // 初始化私人知识库（本地文件：数据根的 knowledge/knowledge.json）
  // LocalKnowledge 接收「所在目录」并自行拼 knowledge.json，所以传 knowledge/ 的父级目录。
  localKnowledge = new LocalKnowledge(path.dirname(HOME_PATHS.knowledge));
  console.log(`[kb] 私人知识库已加载 ${localKnowledge.getAll().length} 条`);

  // ── 外部扩展包 ──────────────────────────────────────────────────────────
  // 扩展包由**独立安装包**装进 ~/.kirari/extensions/<pack-id>/，本进程只读扫描。
  // 不阻塞启动：没有包时 startAll() 立刻返回空数组；有包时握手失败也只记日志。
  // 这一步之前必须已经有数据根（ensureHomeLayout 建好 extensions 目录）。
  {
    const host = new ExtensionHost({
      rootDir: HOME_PATHS.extensions,
      userDataDir: KIRARI_HOME_PATHS.home,
      hostVersion: app.getVersion(),
      locale: app.getLocale(),
      onCapabilities: (packId, cap, invoke) => {
        // 扩展包贡献的工具直接进能力注册表，模型即可调用。
        const registered = aiCapabilities.registerGlobal([
          {
            provider: { source: "extension", providerId: packId },
            name: cap.name,
            description: cap.description || "",
            parameters: cap.parameters,
            execute: (args: unknown) => invoke(cap.name, args),
          },
        ]);
        if (!registered) throw new Error("工具名称冲突或无效 " + cap.name);
        console.log(`[ext] ${packId} 贡献能力：${cap.name}`);
      },
      onRemoveCapabilities: aiCapabilities.unregisterExtension,
      onError: (packId, message) => console.warn(`[ext] ${packId} 不可用：${message}`),
    });
    setExtensionHost(host);
    void host
      .startAll()
      .then((list) => {
        if (!list.length) {
          console.log("[ext] 暂无已启动的扩展包");
          return;
        }
        for (const s of list) {
          console.log(
            `[ext] 已加载 ${s.packId}@${s.version} → 服务 ${s.contributions
              .filter((c) => c.type === "service")
              .map((c) => (c as { id: string }).id)
              .join(", ") || "(无)"}`,
          );
        }
      })
      .catch((e) => console.warn("[ext] 扩展扫描失败（已忽略）：", e));
  }

  // 初始化进程内 AI 引擎（本地数据库落在本机 userData）。
  // 桌宠自此不再依赖任何外部后端进程——大脑、知识库、历史全在本进程内。
  //
  // ⚠️ 库文件名是 pet_sessions.db（不是历史上的 kirari.db）：
  //    与核心版**同一个文件**。本机装过核心版（或它作为子进程被拉起）时，
  //    两边读写同一份记录，桌宠里聊的核心版控制台看得到，反之亦然。
  //    旧库 kirari.db 的迁移在下面 ChatSessionService.init() 之后做 ——
  //    必须先迁 chat-session.json（那份带着图片和情绪，数据最全），
  //    再迁 kirari.db（只有被裁剪过的纯文本），顺序反了会丢东西。
  const userDataDir = KIRARI_HOME_PATHS.home;
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;
  let reviewGeneration = 0;
  initEngine({
    dbPath: HOME_PATHS.database,
    afterReply(session, ctx) {
      if (session !== localSessionId || !isOwnerLocalSession(session)) return;
      const generation = ++reviewGeneration;
      clearTimeout(reviewTimer);
      const valid = () => generation === reviewGeneration && session === localSessionId && !ctx.closed;
      reviewTimer = setTimeout(async () => {
        try {
          const care = new Care(KIRARI_HOME_PATHS.home);
          const state = care.read();
          if (!state.afterChat || !valid()) return;
          const memory = await import("./ai/services/memory");
          await care.review(await getSessionMessages(session, 16), input => analyzeCareTurn(analysisModel(state.analysisModel) || ctx, input),
            memory.isSensitive, valid, session);
        } catch {
          console.warn("[care] 对话后分析未完成");
        }
      }, 5000);
    },
  });

  // 组网（活锁模型）：本机既可以作为主机（为其他设备提供出口），
  // 也可以作为叶子（把请求上行给主机）。角色由用户在设置里选，随时可换。
  //
  // 密钥不用在这里配 —— 两端都不预置密钥：
  //   本机当主机时自己签一把，当叶子时凭一张邀请码在配对那一刻领（enroll）。
  //   来源与安全性见 kirari-net 的 secure.ts / enroll.ts。
  // 写盘会同步触发配置监听，禁止将中心下发内容再次上报。
  let applyingRemote = false;
  const applyRemote = (patch: Partial<Record<typeof SYNC_FIELDS[number], string>>) => {
    const current = effectiveModelConfig();
    const changed: Record<string, string> = {};
    for (const key of SYNC_FIELDS) {
      const value = patch[key];
      if (typeof value === "string" && value !== (current[key] ?? "")) changed[key] = value;
    }
    if (!Object.keys(changed).length) return;
    applyingRemote = true;
    try { writeModelConfigFile(changed); }
    finally { applyingRemote = false; }
  };
  netManager = new NetManager(path.dirname(HOME_PATHS.netState), {
    sceneProvider: () => environment.shareScene ? environment.localScene() : undefined,
    onDeviceScene: (id, kind) => environment.observeRemote(id, kind),
    runtime: { product: "desktop", version: app.getVersion() },
    onSnapshot: (snap) => {
      environment.observeNetwork(snap);
      for (const win of [petWindow, chatWindow, settingsWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send("net:state", snap);
      }
      // 阶段 5：叶子接上主机后把「本机有哪些工具」报一次；掉线重置，重连会再报。
      // 主机据此知道模型点名的设备上到底能跑什么，而不是盲目转发等超时。
      if (!snap || snap.leafStatus !== "connected") {
        capsReportedToHost = false;
        return;
      }
      if (capsReportedToHost) return;
      capsReportedToHost = true;
      setTimeout(() => {
        try {
          reportLocalToolCaps();
        } catch (e) {
          console.warn("[net] 上报工具能力失败:", (e as Error)?.message || e);
        }
      }, 500);
    },
    onRelayPrompt: (frame) => {
      // 全网广播的用户输入：所有节点（含主机自己）都显示同一条。
      const svc = chatSessionService;
      if (svc) svc.applyRelayPrompt(frame);
    },
    onRelayResult: (frame) => {
      // 全网广播：任何设备提问的回复，所有端都会收到。
      const svc = chatSessionService;
      if (svc) svc.applyRelayResult(frame);
    },
    readSyncConfig: () => effectiveModelConfig(),
    onConfigChanged: (patch) => {
      // 白名单内的配置改动落到本机：写盘 → 自动触发 onModelConfigChanged → 界面同步
      try {
        applyRemote(patch);
        console.log(`[net] 已应用组网同步的配置：${Object.keys(patch).join("、")}`);
      } catch (e) {
        console.warn("[net] 应用同步配置失败:", (e as Error)?.message || e);
      }
    },
    onConfigPush: (frame) => {
      try {
        applyRemote(frame.patch);
        console.log(`[net] 收到主机下发的配置：${Object.keys(frame.patch).join("、")}`);
      } catch (e) {
        console.warn("[net] 写入主机下发配置失败:", (e as Error)?.message || e);
        throw e;
      }
    },
    // 叶子侧：主机点名要本机跑一次工具（阶段 5）。
    // MCP server / skill 都装在本机，主机上没有它们的配置（也刻意不同步），
    // 所以必须在本机执行再把结果回传。
    onToolCall: (frame) => {
      void runLocalToolCall(frame);
    },
    onRelayBusy: (frame) => {
      const svc = chatSessionService;
      if (svc) svc.notifyRelayBusy(frame.reason);
    },
    onFallbackNotice: (message) => {
      // 自动退出组网必须明确告知，否则用户会以为程序崩了
      const svc = chatSessionService;
      if (svc) svc.notifyNotice(message);
      for (const win of [petWindow, chatWindow, settingsWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send("net:notice", message);
      }
    },
    onLog: (m) => console.log(m),
  });

  /**
   * 阶段 5：把组网能力注入工具路由判定层。
   *
   * 传函数而不是快照 —— netManager 是稍后才在别处被重新赋值的，
   * 取用时才读才能拿到最新实例（与 toolRouting 的惰性取值约定一致）。
   */
  aiToolRouting.setToolRoutingNet({
    members: () => {
      try {
        const snap = netManager?.snapshot();
        if (!snap || snap.role !== "host") return [];
        const list = Array.isArray((snap as any).members) ? (snap as any).members : [];
        return list.map((m: any) => ({
          deviceId: String(m.deviceId || ""),
          name: String(m.name || m.deviceId || ""),
          online: !!m.online,
          runtime: m.runtime,
          caps: m.online ? netManager?.toolCapsOf(m.deviceId) : null,
        }));
      } catch {
        return [];
      }
    },
    callToolOnDevice: (deviceId, name, args, opts) => {
      if (!netManager) {
        return Promise.resolve({ ok: false, error: "组网还没就绪", deviceId });
      }
      return netManager.callToolOnDevice(deviceId, name, args, opts);
    },
  });

  /**
   * 叶子侧：执行主机指派过来的一次工具调用（阶段 5）。
   *
   * 为什么必须在本机跑：MCP server 与 skill 都装在各节点本地，主机上没有
   * （也刻意不同步 —— SYNC_FIELDS 不含 mcp/skill）。所以「点明书房的电脑、
   * 用它自己的技能」只能是：主机决策 → 叶子执行 → 结果回传。
   *
   * 约定：**无论成功失败都要回 tool_result**。不回主机只能等到超时，
   * 而超时无法区分「工具报错」和「设备掉线」。
   */
  async function runLocalToolCall(frame: {
    callId: string;
    name: string;
    args?: unknown;
    sessionId?: string;
  }): Promise<void> {
    const started = Date.now();
    const callId = String(frame?.callId || "");
    const name = String(frame?.name || "");
    const reply = (out: { ok: boolean; result?: string; error?: string }) => {
      try {
        netManager?.replyToolResult({ callId, elapsedMs: Date.now() - started, ...out });
      } catch (e) {
        console.warn("[net] 回传工具结果失败:", (e as Error)?.message || e);
      }
    };
    if (!callId || !name) {
      reply({ ok: false, error: "主机发来的工具调用缺少 callId 或工具名" });
      return;
    }
    try {
      if (name.startsWith("frontend__") && !frontendTools.collectToolCapabilities().some(t => t.name === name)) {
        reply({ ok: false, error: "该工具已停用或移除" });
        return;
      }
      // 走本地路径：刻意不带 sourceDeviceId / @device: 前缀，
      // 否则 dispatch 里的路由又会想把它转发出去（无限接力）。
      const dispatched = await aiCapabilities.dispatch("net:remote", name, frame.args || {}, {
        origin: "net-remote",
        sessionId: frame.sessionId,
      });
      if (dispatched.isError) {
        reply({ ok: false, error: String(dispatched.content || "执行失败") });
      } else {
        reply({ ok: true, result: String(dispatched.content || "") });
      }
    } catch (e) {
      reply({ ok: false, error: (e as Error)?.message || String(e) });
    }
  }

  /**
   * 叶子侧：把本机可远程调用的工具清单报给主机（阶段 5）。
   *
   * 主机据此回答「这台设备能跑什么」，模型点名设备时才有依据 ——
   * 否则只能盲目转发然后等超时。
   */
  function reportLocalToolCaps(): boolean {
    if (!netManager) return false;
    try {
      const toolNames = frontendTools.collectToolCapabilities()
        .filter(tool => aiCapabilities.has("net:remote", tool.name));
      return netManager.reportToolCaps({
        environment: screen.getAllDisplays().length ? ["display-layout"] : [],
        mcpServers: [...new Set(toolNames.filter(t => t.source === "mcp").map(t => t.owner))],
        skills: [...new Set(toolNames.filter(t => t.source === "skill").map(t => t.owner))],
        toolNames,
      });
    } catch (e) {
      console.warn("[net] 上报工具能力失败:", (e as Error)?.message || e);
      return false;
    }
  }

  /**
   * 装上主机侧的模型执行器。
   *
   * 关键：组网内所有模型调用都由**主机自己的**凭证支付，叶子无需配置。
   * 这里把本机 AI 引擎包装成执行器；引擎的会话历史按叶子传来的 sessionId 存放，
   * 所以每台设备有自己的对话脉络，且叶子重连后上下文还在。
   */
  const hostExecutor: HostExecutor = async ({ sessionId, content, images, kbContext, onDelta, deviceId }) => {
    // ── 工作空间定期任务：叶子到点后转发上来的 ──
    // 叶子没有模型凭证，任务照旧由主机执行（用户 2026-11-19：「从机（叶子节点）的
    // 任务依旧转发给主机完成」）。产出写在**主机**的 ~/KirariWorkspace 里，叶子只拿回结果。
    //
    // 走 runLocally 而不是普通 engineChat，是因为它还要记运行次数、按保留策略清旧文件；
    // 当成闲聊处理的话，主机这边的 meta 永远停在「没跑过」，两端的账对不上。
    if (workspaceTask.isWorkspaceSession(sessionId)) {
      const payload = workspaceTask.parsePayload(content);
      if (payload && payload.taskId) {
        // owner 三级兜底（与核心版 net/bootstrap.js 的主机执行器逐条对齐）：
        //   ① payload.owner —— 建任务时存下来的，最准
        //   ② 会话 id 里的 owner —— 老格式 `workspace:<taskId>` 没有，退而求其次
        //   ③ LEGACY_OWNER —— 都没有。宁可落 _legacy 目录，也**不能**回退成公共目录：
        //      那会让所有历史任务重新混在一起，按人隔离就白做了。
        const owner =
          payload.owner || workspaceTask.ownerFromSession(sessionId) || workspaceTask.LEGACY_OWNER;
        // payload 里没有 title：标题以主机自己 meta.json 为准（用户可能在主机上改过），
        // 传空字符串让 runLocally 回落到 meta 里的值。
        const r = await workspaceTask.runLocally({
          owner,
          taskId: payload.taskId,
          title: "",
          instruction: payload.instruction || "",
          uid: LOCAL_UID,
          // deliver=false：结果由 hostExecutor 的返回值带给叶子，叶子自己推送 —
          // 主机这边再推一次会在主机界面上凭空冒出一条不属于它的消息。
          deliver: false,
          // 主机侧也带设备命名空间，避免主机自己跑同名任务时两边共用一份上下文。
          sessionId,
        });
        if (!r.ok) {
          const reason = r.error || "未知原因";
          // 配置类错误必须显式抛出去（叶子要看到「去设置里配」而不是一句兜底闲聊）
          if (/未配置|尚未配置|还没连接|还没填写|还没选择/.test(reason)) throw new Error(reason);
          return { speech: `任务没跑成：${reason}`, emotion: null };
        }
        return { speech: r.speech || "", emotion: null };
      }
    }

    const cfg = readModelConfigFile();
    const relayScene = sceneFromSessionId(sessionId, "net", adapterManager?.list() ?? []);
    const result = await engineChat({
      settings: {
        model: cfg.model || "",
        endpoint: cfg.endpoint || "",
        key: cfg.key || "",
        searchProvider: cfg.searchProvider,
        searchKey: cfg.searchKey,
        searchEndpoint: cfg.searchEndpoint,
        userid: LOCAL_UID,
      },
      sessionId,
      text: content,
      images,
      // 阶段 D：组网调用方用独立能力作用域，与本地 UI 的 frontend 工具/技能执行器隔离，
      // 并在组网链路上也带上技能行为模板（此前 hostExecutor 漏传，远端拿不到技能设定）。
      capabilityScope: "net::host",
      skillPrompts: frontendTools.collectSkillPrompts(),
      // 组网身份：按真实发信人从 sessionId 服务端派生（不读帧里自报字段）。
      // 叶子都是主人设备（配对凭据已鉴权），本机会话 → 主人 owner，主机侧能读到
      // 主人自己的记忆/任务；平台会话按账号对比规范主人键定 owner/user。
      // 以前不传 scene → relayed 消息在主机被当成 user。
      scene: relayScene,
      // 叶子自带的私人知识库检索结果：它存在叶子本地，主机没有别的途径拿到，
      // 必须当最高优先级参考注入（否则叶子的知识库在组网下等于白配）。
      kbContext: relayScene.isOwner && kbContext && kbContext.length > 0 ? kbContext : null,
      // 流式：叶子请求了 stream 时，组网层会传 onDelta 进来 —— 转给内核逐字回调，
      // 增量由组网层单播回叶子。没请求流式时是 undefined，行为不变。
      onDelta: typeof onDelta === "function" ? onDelta : null,
      // 请求来源（阶段 5）：这条对话来自哪台设备。
      // 主机据此让「模型没点名时，工具默认在请求方自己那台跑」——
      // 叶子请求自己，主机/QQ/网页端请求主机自己。
      sourceDeviceId: deviceId ? String(deviceId) : undefined,
      // 组网场景下宁可给兜底语也不要让整条链路失败
      allowFallback: true,
    });
    return { speech: result.speech, emotion: result.emotion };
  };

  /** 补传：把断线期间叶子独立产生的对话写进本机历史，只入库不重放 */
  const backfillSink = async (msg: RelayBackfill) => {
    for (const entry of msg.entries) {
      await saveChatMessage(msg.sessionId, entry.role, entry.text);
    }
  };

  netManager.attachHostExecutor(hostExecutor, backfillSink);

  // 组网 IPC：设置窗口的全部入口
  setupNetIpc(() => netManager);

  // 本机配置被用户改动：组网开启时交给 NetManager 决定是否传播。
  // 主机 → 按白名单广播；叶子 → 无条件上报由主机裁决。
  onModelConfigChanged((patch) => {
    if (!applyingRemote) netManager?.notifyLocalConfigChanged(patch as Record<string, string>);
  });

  // 注册 pet:// 协议：打包后 loadFile 无 HTTP 服务器，
  // fetch('/pet/frames.json') 无法解析。通过自定义协议映射到精灵帧资源目录。
  // 注意：Electron 42.x 的 registerFileProtocol 回调要求 filePath 属性（非 path）。
  protocol.registerFileProtocol("pet", (request, callback) => {
    try {
      const rel = decodeURIComponent(request.url.replace("pet://", ""));
      const assetDir = getOfficialAvatarsSource();
      callback({ filePath: path.join(assetDir, rel) } as unknown as ProtocolResponse);
    } catch {
      callback({ error: -100 });
    }
  });

  // 注册 avatar:// 协议，使导入到 userData/avatars 的自定义形象可被渲染进程加载
  protocol.registerFileProtocol("avatar", (request, callback) => {
    try {
      const rel = decodeURIComponent(request.url.replace("avatar://", ""));
      callback({ filePath: path.join(homePath("avatars"), rel) } as unknown as ProtocolResponse);
    } catch {
      callback({ error: -100 });
    }
  });

  // 注册 useravatar:// 协议，使存储在 userData/user-avatar/ 的「用户自己头像」
  // 可被渲染进程（聊天窗口 user 侧）加载。图片完全在本地，不上传服务器。
  protocol.registerFileProtocol("useravatar", (request, callback) => {
    try {
      const rel = decodeURIComponent(request.url.replace("useravatar://", ""));
      const safe = rel.replace(/^(\.\.[/\\])+/, ""); // 防目录穿越
      callback({ filePath: path.join(homePath("userAvatar"), safe) } as unknown as ProtocolResponse);
    } catch {
      callback({ error: -100 });
    }
  });

  // ---- IPC：精灵帧资源加载兜底 ----
  // 当渲染进程的 fetch('pet://...') 因安全策略或兼容性问题失败时，
  // 可通过此通道由主进程直接读取 asar 内文件并返回内容。
  ipcMain.handle("pet:read-asset", async (_event, relativePath: string) => {
    try {
      const assetDir = getOfficialAvatarsSource();
      const avatarsDir = getAvatarsRoot();
      // 优先取官方皮肤资源目录，否则回退到用户自定义形象目录（userData/avatars）
      const fullPath = fs.existsSync(path.join(assetDir, relativePath))
        ? path.join(assetDir, relativePath)
        : path.join(avatarsDir, relativePath);
      const buf = fs.readFileSync(fullPath);
      // 根据扩展名判断返回格式：JSON 返回解析后对象，图片返回 base64 data URL
      const ext = path.extname(relativePath).toLowerCase();
      if (ext === ".json") return { ok: true, data: JSON.parse(buf.toString("utf-8")) };
      const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
      return { ok: true, data: `data:${mime};base64,${buf.toString("base64")}` };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // 加载前端托管的 MCP server 与 skill 配置，供内核在生成时调用。
  frontendTools.onToolsChanged(() => {
    try {
      registerFrontendTools(frontendTools.collectToolSchemas(), frontendTools.executeTool);
      if (netManager?.snapshot().leafStatus === "connected") reportLocalToolCaps();
    } catch (error) {
      console.warn("[net] 工具清单刷新失败", error);
    }
  });
  initFrontendTools();

  // 一次性迁移：旧 config.json 里的 models[] → 独立 models.json（WorkBuddy 同构）。
  // 必须在任何读取模型清单的逻辑之前跑，否则会读到空清单。
  try {
    const moved = migrateModelsOutOfConfig();
    if (moved > 0) console.log(`[model-config] 已把 ${moved} 套模型从 config.json 迁到 models.json`);
  } catch (e) {
    console.error("[model-config] 迁移 models 到 models.json 失败（config.json 未改动）:", e);
  }

  // 桌宠自带大脑：不再以子进程拉起后端，也不需要动态端口与远程凭证检测。

  // 启动 config.json 监听：用户在外部编辑器修改模型配置后，实时广播前端并刷新引擎。
  startModelConfigWatch();

  // 官方皮肤兜底：生产/开发通用。若 userData/avatars 为空（如 NSIS 安装脚本释放失败、
  // 或卸载重装后目录被清空），首次启动从打包进来的官方皮肤源复制一次；已有皮肤则跳过，
  // 绝不覆盖用户自定义。随后扫描注册所有形象。
  ensureDefaultAvatars();
  scanAvatarsIntoConfig();

  // 启动形象目录监听：用户直接向形象文件夹增删皮肤时自动刷新设置页与桌宠窗口。
  startAvatarFolderWatch();

  // 监听 pet-client.config.json：核心版（同机、同一份文件）改了备注名 / 我的头像 /
  // 机器人适配器时，桌宠端自动跟着变，两边始终一致。
  // 放在这里（形象初始化之后）是因为下面的形象兜底会写一次配置，
  // 先写完再开始监听，避免刚启动就被自己那次写入触发一轮同步。
  startClientConfigWatch();

  // 兼容旧版持久化 + 兜底校验：默认形象若指向旧 pet:// 协议、旧 id、当前形象
  // 已不在扫描后的形象列表中、或 config.json 里根本没存过形象（首次启动/卸载重装），
  // 则初始化/回退到默认形象，避免下拉框选不中或 syncCurrentAvatarFromScan 因 undefined 跳过。
  const registeredIds = new Set((clientConfig.customAvatars || []).map((a) => a.id));
  const current = clientConfig.avatar || DEFAULT_AVATAR;
  if (
    !clientConfig.avatar ||  // ← 新增：首次启动/卸载重装，config.json 里无 avatar 字段
    current.id === "kirari-sprite" ||
    current.src === "pet://frames.json" ||
    (current.src?.startsWith("avatar://kirari/") && current.id !== "custom-kirari") ||
    !registeredIds.has(current.id ?? "")
  ) {
    clientConfig.avatar = { ...DEFAULT_AVATAR };
    saveClientConfig();
  }

  // 把当前形象的动态字段（含聊天头像）与扫描到的皮肤配置对齐：
  // 头像由 skin 目录的 frames.json.chatAvatar 声明，换皮肤即换头像。
  syncCurrentAvatarFromScan();

  // 迁移三步走，顺序不能颠倒：
  //   ① 旧 JSON → 数据库（数据最全，带图片/情绪/原始时间戳），导完删源文件；
  //   ② 旧库 kirari.db → 数据库（只有被裁剪过的纯文本，按会话跳过已迁的）；
  //   ③ 收口：①② 都把记录写进「它们自己当年的会话 id」，统一并进本机会话，
  //      再让界面重读一遍，历史就都回来了。
  // 本机会话 id 要先定下来 —— 服务一旦建好就固定用它，重启不会换。
  localSessionId = await ensureLocalSessionId(userDataDir);
  await migrateLegacyChatJson(userDataDir);
  migrateLegacyChatDb(userDataDir);
  await ensureLocalSessionId(userDataDir);
  await ensureChatSessionService().init();
  await ensureChatSessionService().refreshHistory();
  // 阶段 C：定时任务到点提醒 → 注入当前聊天会话并广播 chat:state；随后启动调度器
  // （先补跑停机期间到点的任务）。放在聊天服务就绪后，保证回调可用。
  //
  // ── 两条腿（2026-11-20 用户报障）──────────────────────────────
  //   「六点多的时候，它还知道要7点提醒我，但是到了7点也没提醒我」
  //
  // 原因：提醒几乎都是在 QQ 里定的，而原先只有「推桌面界面」这一条路。到点那一刻
  // 桌面没开 → 推给 0 个连接 → 消息静默消失，job 却仍然被标成 fired。
  // 所以现在①推桌面（桌宠能开口说出来）②回发原 QQ 会话（在哪定的在哪收到）。
  // 两条都失败时 deliverReminder 会明确告警，不再假装成功。
  scheduledJobsService.setDesktopDeliverer((job) => {
    try {
      // 归属校验已上移进 scheduledJobsService.shouldSpeakOnDesktop（那里可单测，
      // 并且要在"调这个回调之前"就判掉）。能走到这里，说明这条提醒确定是
      // 这台桌面的人自己的。
      // job.payload 就是提醒文本（ScheduledJob 里它本来就是文本）。返回值表示是否真送到。
      return ensureChatSessionService().injectProactiveMessage(job.payload, "happy");
    } catch (e) {
      console.warn("[sched] 注入主动提醒失败:", e instanceof Error ? e.message : e);
      return false;
    }
  });
  scheduledJobsService.setPlatformDeliverer(({ text, sessionId }) =>
    pushToPlatformSession(sessionId, text),
  );
  // 阶段 E：简报任务到点 → 用本机当前模型配置生成当日简报（写 daily_memory）。
  // 未配置大脑时直接返回 false，由对话时的 ensureDailyBrief 惰性兜底。
  // 两端共库时由 briefSchedule 的档位锁保证同一档只跑一次。
  briefSchedule.setBriefRunner(async () => {
    const cfg = readModelConfigFile();
    if (!cfg.key || !cfg.model || !cfg.endpoint) return false;
    const ctx = ensureContext({
      model: cfg.model,
      endpoint: cfg.endpoint,
      key: cfg.key,
      searchProvider: cfg.searchProvider,
      searchKey: cfg.searchKey,
      searchEndpoint: cfg.searchEndpoint,
      userid: LOCAL_UID,
    });
    const brief = await dailyBriefingService.generateDailyBrief(ctx);
    return !!brief;
  });
  // 先补齐简报任务记录，再启动调度器：停机期间过期但 pending 的记录会在首扫补跑一次。
  void briefSchedule.ensureJobs().catch((e: unknown) => {
    console.warn("[brief] 初始化简报任务失败:", e instanceof Error ? e.message : e);
  });

  // ── 在场感：她的主动搭话 ──────────────────────────────────────────
  // runner：按目的机制的提示词做一次**轻量**模型调用（不走完整 agent 回合——
  // 那会带上全部工具与几万 token，surfcore 的桌宠载体也是这么做的）。
  // 返回 false = 模型说 SKIP / 调用失败 → 调度层按 failed 记账并重试。
  const proactiveContextProvider = createSafeConversationContextProvider(async (sessionId, limit) => {
    const rows = await getSessionMessages(sessionId, limit);
    return rows.map(row => ({ role: row.role as import("./ai/db/storage").StoredMessage["role"], content: row.content, timestamp: row.timestamp }));
  });
  presenceSchedule.setPresenceRunner(async ({ prompt }) => {
    const now = Date.now();
    const chat = chatSessionService;
    const sessionId = chat?.getSessionId() || "";
    // Read private history only from the currently initialized owner-local chat.
    const isOwnerLocal = !!sessionId && isOwnerLocalSession(sessionId);
    const audience = { isOwner: isOwnerLocal, isGroup: false };
    const revision = environment.revision;
    const initialVerdict = decideOutreach({
      event: { source: "presence", kind: "presence-runner", privacy: "owner-private" },
      audience, ...presenceSchedule.presenceDecisionContext(now), deviceQuiet: environment.quiet,
    });
    if (!initialVerdict.allowed) return false;
    const recentTurns = isOwnerLocal
      ? await proactiveContextProvider.loadRecentTurns({
          sessionId,
          limit: 6,
          scene: { kind: "local", isOwner: true },
        })
      : [];
    if (!isOwnerLocal) console.warn("[presence] 无可靠主人本机会话，主动消息不读取聊天历史");
    const cfg = readModelConfigFile();
    if (!cfg.key || !cfg.model || !cfg.endpoint) return false;
    const ctx = ensureContext({
      model: cfg.model,
      endpoint: cfg.endpoint,
      key: cfg.key,
      searchProvider: cfg.searchProvider,
      searchKey: cfg.searchKey,
      searchEndpoint: cfg.searchEndpoint,
      userid: LOCAL_UID,
    });
    try {
      const care = new Care(KIRARI_HOME_PATHS.home);
      const loadHistory = (limit: number) => isOwnerLocal ? getSessionMessages(sessionId, limit) : Promise.resolve([]);
      const history = await loadHistory(500);
      const profile = isOwnerLocal
          ? await (await import("./ai/services/memory")).ownerProfile()
          : [];
      const decision = care.decide(history, Date.now(), profile,
          settings => environment.ownerState(history, { settings, behavior: currentBehavior(), ownerLocal: isOwnerLocal }));
      const baseline = decision.baseline;
      const careBlocked = decision.blocked ? (decision.state.reason || true) : false;
      const preMoodVerdict = decideOutreach({
        event: { source: "presence", kind: "presence-runner", privacy: "owner-private" },
        audience, ...presenceSchedule.presenceDecisionContext(Date.now()),
        deviceQuiet: environment.quiet,
        ownerQuiet: baseline.ownerQuiet,
        careBlocked,
      });
      if (!preMoodVerdict.allowed) return false;
      const analysis = analysisModel(decision.state.analysisModel) || ctx;
      const mood = decision.state.gentle && decision.state.semanticMood
          ? decision.cachedMood || await judgeMood(analysis, history) : "";
      const state = environment.ownerState(history, { settings: decision.state, mood, behavior: currentBehavior(), ownerLocal: isOwnerLocal });
      const hintContext = {
        audience, ...presenceSchedule.presenceDecisionContext(Date.now()),
        deviceQuiet: environment.quiet,
        ownerQuiet: state.ownerQuiet,
        moodQuiet: mood === "quiet",
        careBlocked,
      };
      const verdict = decideOutreach({
        event: { source: "presence", kind: "presence-runner", privacy: "owner-private" },
        ...hintContext,
      });
      if (!verdict.allowed || state.blocked) return false;
      const contactStyle = state.contactStyle + (decision.brief ? "\n主人偏好简短关心，只说一句。" : "");
      const inferred = !state.allowImplicit ? "" : await decision.infer(
          evidence => judgeFollowUp(analysis, evidence),
          (await import("./ai/services/memory")).isSensitive,
          async id => isOwnerLocal && isOwnerLocalSession(id) ? getSessionMessages(id, 500) : [],
      );
      const relationOwner = getOwnerKey();
      const companion = !inferred && !decision.prompt && state.allowImplicit && isOwnerLocal && relationOwner
          ? (await import("./relationship")).companionTopic((await import("./ai/db/storage")).getDb(), history) : undefined;
      const extensionHint = !companion && !inferred && state.allowEventHint && !decision.prompt && isOwnerLocal
          ? environment.hint(recentTurns, Date.now(), hintContext, resourceHints(KIRARI_HOME_PATHS.home)) : undefined;
      const parentSessionId = isOwnerLocal ? sessionId : undefined;
      const contextSessionId = parentSessionId || `presence:${LOCAL_UID}`;
      const conversationContext = createProactiveConversationContext({
        sessionId: contextSessionId,
        parentSessionId,
        prompt,
        recentTurns,
        occurredAt: Date.now(),
      });
      const completion = await runProactiveSingleStep(
        { maxRounds: 1, webSearchCap: 0, correctionWebSearchCap: 0, maxTokens: 200, timeoutFloorMs: 1000, timeoutPerRoundMs: 0, timeoutCapMs: 60000 },
        async () => ctx.openai.chat.completions.create({
          model: ctx.model,
          messages: buildProactiveRunnerMessages(buildPersonaBlock(frontendTools.collectBasePersona()) + buildCharter() + contactStyle + inferred + decision.prompt + (companion?.prompt || "") + (extensionHint?.prompt || ""), conversationContext),
          max_tokens: 200,
          temperature: 0.9,
        }),
      );
      if (environment.quiet || revision !== environment.revision) return false;
      const text = (completion.choices?.[0]?.message?.content || "").trim();
      if (!text || /^SKIP$/i.test(text)) {
        companion?.defer();
        console.log("[presence] 她决定这轮不说话（SKIP）");
        return false;
      }
      // 去掉模型偶尔裹上的引号
      const speech = text.replace(/^["「『](.*)["」』]$/u, "$1").trim();
      if (!speech) return false;
      // 带情绪标签 wave（打招呼/主动搭话），表现层先播 wave 再说话
      const fresh = await loadHistory(500);
      if (revision !== environment.revision || (chat?.getSessionId() || "") !== sessionId) return false;
      const updated = environment.ownerState(fresh, { settings: decision.state, mood, behavior: currentBehavior(), ownerLocal: isOwnerLocal });
      if (!stillAppropriate(state, updated, !!inferred || !!companion, !!extensionHint)) return false;
      const finalVerdict = decideOutreach({
        event: { source: "presence", kind: "presence-delivery", privacy: "owner-private" },
        audience, ...presenceSchedule.presenceDecisionContext(Date.now()),
        deviceQuiet: environment.quiet,
        ownerQuiet: updated.ownerQuiet,
        moodQuiet: mood === "quiet",
        careBlocked: decision.blocked ? (decision.state.reason || true) : false,
      });
      if (!finalVerdict.allowed) return false;
      const sendCompanion = () => {
        if (companion && relationOwner !== getOwnerKey()) return false;
        if (extensionHint && !extensionHint.consume()) return false;
        const owner = getOwnerKey();
        for (const st of adapterManager?.list() || []) {
          if (st.type !== "qqofficial" || st.config?.wakeup !== true || st.ownerAccount !== owner) continue;
          const bot = getAdapter(st.id);
          if (!(bot instanceof QQOfficialAdapter)) continue;
          const send = bot.prepareWakeup(owner, speech, () => revision === environment.revision &&
            (chat?.getSessionId() || "") === sessionId && owner === getOwnerKey() && getAdapter(st.id) === bot);
          if (send) return send().then(async (ok) => { await rememberOutgoing(speech, sessionId); return ok; });
        }
        return ensureChatSessionService().injectProactiveMessage(speech, "wave");
      };
      return await decision.deliver(fresh, () => companion ? companion.deliver(speech, sendCompanion) : sendCompanion());
    } catch (e) {
      console.warn("[presence] 主动搭话生成失败:", e instanceof Error ? e.message : e);
      return false;
    }
  });
  // 专注模式第一版先读一个配置项（设置页 P2 再做 UI）；默认不专注。
  presenceSchedule.setFocusProvider(() => {
    try {
      return clientConfig?.presenceFocus === true;
    } catch {
      return false;
    }
  });
  presenceSchedule.setQuietProvider(() => environment.quiet);
  presenceSchedule.ensureJob();
  // 阶段 F：工作空间定期任务。到点后由她带完整工具集自动执行，产出写进
  // ~/KirariWorkspace/<taskId>/。三件事要注入：
  //   runner  —— 怎么跑（读本机模型配置 + engine.chat）
  //   pusher  —— 结果送到哪（注入当前聊天会话，跟提醒同一条路）
  //   role/relay —— 叶子节点把任务转发给主机（用户 2026-11-19 明确要求）
  workspaceTask.setTaskRunner(async ({ sessionId, instruction, owner }) => {
    const cfg = readModelConfigFile();
    if (!cfg.key || !cfg.model || !cfg.endpoint) {
      return { ok: false, error: "还没配置大脑：先去设置里填一套（服务地址 + 型号 + 钥匙）" };
    }
    try {
      const reply = await engineChat({
        settings: {
          model: cfg.model,
          endpoint: cfg.endpoint,
          key: cfg.key,
          searchProvider: cfg.searchProvider,
          searchKey: cfg.searchKey,
          searchEndpoint: cfg.searchEndpoint,
          userid: LOCAL_UID,
        },
        sessionId,
        text: instruction,
        // 定期任务没有人在旁边看图：不带图、不带私有知识库、不带前端 skill，
        // 但保留工具能力（她要用 workspace / web_search 才能产出东西）。
        images: [],
        persona: null,
        skillPrompts: [],
        kbContext: null,
        // 任务执行带归属身份：能力 dispatch 的 owner/role 取自 scene。
        // 不传的话主人建的任务调不了 owner 级能力（如 B站）。
        scene: {
          chatType: 'local',
          isOwner: samePerson(String(owner || ''), getOwnerKey()),
          role: samePerson(String(owner || ''), getOwnerKey()) ? 'owner' : 'user',
          senderId: String(owner || ''),
        },
        // 组网/任务场景宁可给兜底语也不要让整条链路失败
        allowFallback: true,
      });
      return { ok: true, speech: reply?.speech || "" };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  workspaceTask.setResultPusher(({ speech }) => {
    try {
      // ① 桌面这条腿：让桌宠说出来。返回值就是「真的送到界面了」——
      //    fire() 会据此判断两条腿是否都失败（都失败才 warn，不再假装成功）。
      return ensureChatSessionService().injectProactiveMessage(speech, "happy");
    } catch (e) {
      console.warn("[wsTask] 推送任务结果失败:", e instanceof Error ? e.message : e);
      return false;
    }
  });
  // ② 平台这条腿：用户多半是在 QQ 里建的任务，到点桌面可能没开。
  //    和提醒那条路共用同一个回发实现。
  workspaceTask.setPlatformSender(({ sessionId, text, owner }) => {
    // 先试原会话平台（QQ 里建的 → bot-* 会话，回到原窗口）
    if (sessionId.startsWith("bot-")) return pushToPlatformSession(sessionId, text);
    // 网页/桌宠建的任务（本机 UUID 会话）→ 按主人身份键回到她的 QQ 私聊。
    // 只对主人自己的任务做；客人任务不会匹配规范主人键，绝不误投。
    //
    // 2026-11-20 规范化：原来这里是 `owner === ownerKey`，owner 若以历史别名
    // '_local' / 本机会话 UUID 形式存下来，就永远匹配不上 → 任务产出发不出去
    // 且没有任何告警。现在两侧归一再比（samePerson），写法不同也认成同一个人。
    const ownerKey = getOwnerKey();
    if (samePerson(owner, ownerKey, ownerKey)) return pushToOwnerPrivate(ownerKey, text);
    return false;
  });
  // 叶子判定 + 上行出口。
  // ⚠️ 不能只看 canStartNetworking()：它只说明「这台机器有密钥、能开网」，
  // 不代表真的开了 —— 一台刚装好、压根没开组网的机器也会是 true，那样所有定期
  // 任务都会被误判成叶子往上行，然后失败、顺延、永远不本地执行。
  // 正确判据是 snapshot()：主机侧看 role==="host"，叶子侧看 leafStatus 是否真的连着。
  workspaceTask.setRoleProbe(() => {
    if (!netManager) return null;
    const snap = netManager.snapshot();
    if (!snap) return null;
    if (snap.role === "host") return "host";
    // LeafStatus 是字符串联合：idle / connecting / paired / connected / fallback。
    // 只有 connected 才真的能上行；其余（含 fallback 掉线回退）都按「组网不可用」
    // 处理 → 走本机执行。否则任务会静默空转到天荒地老，用户还以为在跑。
    return snap.leafStatus === "connected" ? "leaf" : null;
  });
  workspaceTask.setRelaySender(async ({ sessionId, content }) => {
    if (!netManager) return null;
    // 必须用 relayAndWait 拿**返回值**，不能像聊天那样 fire-and-forget（relay 只回
    // requestId，结果走广播）——定期任务要靠这个结果推给用户。
    // 角色无关：relayAndWait 在主机上走本地提交、在叶子上走上行，与聊天路径一致。
    const res = await netManager.relayAndWait(content, sessionId, {
      // 定期任务可能比闲聊慢（要调工具抓数据写文件），给足时间
      timeoutMs: 180000,
    });
    if (!res || res.ok !== true) return null;
    return { speech: res.frame?.speech || "" };
  });

  scheduledJobsService.start();
  // 初始化机器人适配器管理器：连接已启用的适配器与后端 WS，使 QQ 等跨端消息可在启动时同步进桌宠。
  // 之前仅在 deploy:set-server（远程改服务端地址）里调用，启动时漏掉会导致 adapter:* 处理器
  // 全部抛「适配器管理器未初始化」。此时 backendUrl 与聊天服务均已就绪，调用安全。
  initAdapterManager();
  createTray();
  ensurePetWindow();

  app.on("activate", () => {
    showPetWindow();
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  // 扩展包的 sidecar 进程要主动收掉，否则会留一堆孤儿进程。
  void getExtensionHost()?.dispose();
  scheduledJobsService.stop();
  chatSessionService?.dispose();
  shutdownEngine();
  if (avatarFolderWatcher) {
    try {
      avatarFolderWatcher.close();
    } catch {
      /* 忽略 */
    }
    avatarFolderWatcher = null;
  }
});

app.on("window-all-closed", () => {
  updateTrayMenu();
});
