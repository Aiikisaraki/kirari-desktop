// electron/ai/reply/thinking.ts
// 思考模式：控制「她要不要先在心里推演，再开口」。
// 与核心版 src/services/reply/thinking.js 逐字对齐，改一端必须同步另一端。
//
// ── 用户报障（2026-11-26）──────────────────────────────────────────
//   「我一直说的思考模式的开关在哪里，我感觉它只能一问一答，不能进行进一步推理感觉略蠢」
//
// ── 实测结论（全部是直连线上模型跑出来的，不是推测）────────────────
// 下面每一条都改过一次实现方向，别凭直觉推翻，先重跑一遍探测：
//
// 1) 旧实现只往 system prompt 加一句「先在心里列思路」，**从不传任何请求参数**。
//    开关是假的 —— 这是第一层问题。
//
// 2) `reasoning_effort`（low/medium/high）在这个中转代理上**完全无效**：
//    实测 none/minimal/low/medium/high 全都在 30~36 reasoning_tokens 上下浮动，
//    没有单调关系。所以**不要**用它做开关。
//
// 3) 真正能关掉思考的是 `thinking: { type: "disabled" }`：
//    实测 reasoning_tokens 从 30+ 直接归 0，prompt_tokens 也从 39 降到 13。
//    （`thinking: false` 同样有效，但对象写法更贴 OpenAI 兼容约定。）
//
// 4) **致命的是预算**。开启思考时，复杂问题会想 2700~12850 token：
//      max=1500 → content=0    finish=length  ← 想了半天一个字没说，走兜底模板话
//      max=4000 → content=1604 finish=length  ← 被砍断
//      max=8000 → content=4652 finish=stop    ← 正常
//    而闲聊只要 100~200 reasoning，1500 都绰绰有余。
//    这解释了为什么「略蠢」只在深入聊时出现 —— 用户描述的正是这个。
//
// 5) 关掉思考后，复杂问题依然答得很好：
//      关闭 → 12 秒 / content 1961 字 / finish=stop
//      开启 → 32~42 秒 / content 2685 字 / finish=length
//    质量没明显差别，但快 3 倍、不截断。**桌宠场景默认该关**。
//
// ── 因此三档的语义 ───────────────────────────────────────────────
//   off  关掉思考 + 给足基础预算 → 日常闲聊默认，快且稳
//   auto 开思考 + 充足预算       → 需要她认真想的时候
//   on   开思考 + 更大预算       → 明确要她深想（慢、贵，但不容易被截断）

/** 思考模式三档：off / auto / on。 */
export type ThinkingMode = "off" | "auto" | "on";

/** 发给模型的请求参数（只要可索引即可，这里不约束具体字段）。 */
export type ChatRequestParams = Record<string, unknown>;

/** 各模式是否关闭模型思考。 */
export const DISABLE_THINKING: Record<string, boolean> = {
    off: true,
    auto: false,
    on: false,
};

/**
 * 各模式的最小输出预算。
 *
 * off 是 1500：关掉思考后 reasoning_tokens=0，1500 足够写完一段像样的回答
 * （实测复杂问题 1961 字也能在 1500→实际按 token 计约 2200 时写完…
 *  所以 off 给 2500 留余量，仍比开思考省很多）。
 * auto/on 必须大：实测思考会吃 2700~12000，预算不足就正文为 0。
 */
export const MIN_TOKENS_BY_MODE: Record<string, number> = {
    off: 2500,
    auto: 6000,
    on: 10000,
};

/**
 * 这个模式要不要关掉模型思考。
 * @param mode off | auto | on
 */
export function shouldDisableThinking(mode: string | null | undefined): boolean {
    const m = String(mode || "off").toLowerCase();
    return DISABLE_THINKING[m] === true;
}

/**
 * 这一轮实际要用的 max_tokens：取「配置值」与「该模式保底」的较大者。
 * 用户配得更大就尊重配置；配得太小则托底，避免正文被思考挤没。
 *
 * @param baseTokens 配置里的 maxTokens
 * @param mode 思考模式
 */
export function tokensForMode(
    baseTokens: number | null | undefined,
    mode: string | null | undefined,
): number {
    const m = String(mode || "off").toLowerCase();
    const configured = Number(baseTokens) > 0 ? Number(baseTokens) : 1500;
    const floor = MIN_TOKENS_BY_MODE[m] !== undefined ? MIN_TOKENS_BY_MODE[m] : MIN_TOKENS_BY_MODE.off;
    return Math.max(configured, floor);
}

/**
 * 这轮的输出是不是被预算截断了（finish_reason === "length"）。
 *
 * 为什么单独暴露：截断时用户只看到半句话，下一轮她又没有完整上文 ——
 * 这正是「感觉她蠢」的现场。上层要能记录，必要时提示调预算。
 *
 * @param finishReason
 */
export function isTruncated(finishReason: string | null | undefined): boolean {
    return String(finishReason || "").toLowerCase() === "length";
}

/**
 * 正文为空、思考却很长 → 预算被思考吃光（典型 finish=length + content=""）。
 *
 * @param content 正文
 * @param reasoning 思考内容或其 token 数
 */
export function starvedByReasoning(
    content: string | null | undefined,
    reasoning: string | number | null | undefined,
): boolean {
    const c = String(content || "").trim().length;
    const r = typeof reasoning === "number" ? reasoning : String(reasoning || "").length;
    return c === 0 && r > 200;
}

/**
 * 把思考模式写进请求参数。
 *
 * 只动两处：
 *   · off  → 加 thinking:{type:"disabled"}（实测唯一真正生效的关法）
 *   · on   → 加 thinking:{type:"enabled"}（显式要求，对支持的代理更稳）
 *   · auto → 什么都不加，用供应商默认（通常就是开着）
 * 不传 reasoning_effort：实测在这个代理上无效，传了只是噪音。
 *
 * @param params 原始请求参数
 * @param mode 思考模式
 * @returns 新请求参数（不修改入参）
 */
export function withReasoning(params: ChatRequestParams, mode: string | null | undefined): ChatRequestParams {
    const m = String(mode || "off").toLowerCase();
    if (m === "off") return Object.assign({}, params, { thinking: { type: "disabled" } });
    if (m === "on") return Object.assign({}, params, { thinking: { type: "enabled" } });
    return params;
}
