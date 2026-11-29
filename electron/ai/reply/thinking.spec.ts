// electron/ai/reply/thinking.spec.ts
// 思考模式的回归测试，逐条对应核心版 scripts/smoke-thinking.js 的 25 项断言。
//
// 背景（2026-11-26 用户报障，2026-11-30 定为最终实现）：
//   「思考模式的开关在哪里，我感觉它只能一问一答，不能进一步推理，感觉略蠢」
//
// 四轮实测才定下来的结论（每一条都对应一次方向修正，别轻易推翻）：
//   · reasoning_effort 在这个代理上**无效**（none/low/high 随机重叠）→ 不用它
//   · thinking:{type:'disabled'} 是**唯一真正能关掉**思考的参数（reasoning_tokens 归 0）
//   · 开思考时复杂问题会吃 2700~12850 token，预算不足 → 正文 0 字 + 兜底模板话
//   · 关掉思考后复杂问题仍能答好（12s/1961字 vs 32s/2685字），快 3 倍且不截断
// 所以：off = 关思考（桌宠默认），auto/on = 开思考并给足预算。
import { describe, expect, it } from "vitest";
import {
    shouldDisableThinking,
    withReasoning,
    tokensForMode,
    isTruncated,
    starvedByReasoning,
    type ChatRequestParams,
} from "./thinking";

describe("关思考：只有 thinking.type=disabled 真正有效", () => {
    it("off 关思考", () => {
        expect(shouldDisableThinking("off")).toBe(true);
    });

    it("auto 不关", () => {
        expect(shouldDisableThinking("auto")).toBe(false);
    });

    it("on 不关", () => {
        expect(shouldDisableThinking("on")).toBe(false);
    });

    it("未知值按不关处理（保守）", () => {
        expect(shouldDisableThinking("nonsense")).toBe(false);
    });

    it("off 发 thinking.type=disabled", () => {
        const offParams = withReasoning({ model: "x" }, "off");
        expect(offParams.thinking).toEqual({ type: "disabled" });
    });

    it("off 不发 reasoning_effort（实测无效）", () => {
        expect(withReasoning({ model: "x" }, "off").reasoning_effort).toBeUndefined();
    });

    it("on 发 thinking.type=enabled", () => {
        expect(withReasoning({ model: "x" }, "on").thinking).toEqual({ type: "enabled" });
    });

    it("auto 不加任何 thinking 字段（用供应商默认）", () => {
        expect(withReasoning({ model: "x" }, "auto").thinking).toBeUndefined();
    });

    it("所有档位都不发 reasoning_effort", () => {
        for (const m of ["off", "auto", "on"]) {
            expect(withReasoning({}, m).reasoning_effort).toBeUndefined();
        }
    });
});

describe("token 预算托底（防「想了半天没说话」）", () => {
    it("off 保底 2500（关思考后够写完整回答）", () => {
        expect(tokensForMode(1500, "off")).toBe(2500);
    });

    it("auto 保底 6000（实测思考要 2700+）", () => {
        expect(tokensForMode(1500, "auto")).toBe(6000);
    });

    it("on 保底 10000（实测最长 12850）", () => {
        expect(tokensForMode(1500, "on")).toBe(10000);
    });

    it("用户配得更大时尊重配置", () => {
        expect(tokensForMode(20000, "off")).toBe(20000);
    });

    it("坏值回落到该模式保底", () => {
        expect(tokensForMode(0, "auto")).toBe(6000);
    });

    it("预算随档位单调递增", () => {
        expect(tokensForMode(1, "off")).toBeLessThan(tokensForMode(1, "auto"));
        expect(tokensForMode(1, "auto")).toBeLessThan(tokensForMode(1, "on"));
    });
});

describe("截断与饿死判定", () => {
    it("finish=length 判截断", () => {
        expect(isTruncated("length")).toBe(true);
    });

    it("finish=stop 不算截断", () => {
        expect(isTruncated("stop")).toBe(false);
    });

    it("null 不算截断", () => {
        expect(isTruncated(null)).toBe(false);
    });

    it("空正文+长思考=饿死", () => {
        expect(starvedByReasoning("", "x".repeat(300))).toBe(true);
    });

    it("支持传 token 数", () => {
        expect(starvedByReasoning("", 3000)).toBe(true);
    });

    it("有正文就不饿死", () => {
        expect(starvedByReasoning("有话说", 3000)).toBe(false);
    });

    it("短思考不误报", () => {
        expect(starvedByReasoning("", 50)).toBe(false);
    });
});

describe("参数形状安全", () => {
    // ChatRequestParams 带索引签名：与真实调用点（streamChatCompletion 收 Record<string, unknown>）同形，
    // 所以这里能直接断言「只多出 thinking 一个键」，不用把类型放宽成 any。
    const base: ChatRequestParams = { model: "m", messages: [], max_tokens: 2500 };

    it("原有字段全部保留", () => {
        const merged = withReasoning(base, "off");
        expect(merged.model).toBe("m");
        expect(merged.max_tokens).toBe(2500);
    });

    it("不修改入参对象", () => {
        withReasoning(base, "off");
        expect(base.thinking).toBeUndefined();
    });

    it("只新增 thinking 一个键", () => {
        const merged = withReasoning(base, "off");
        expect(Object.keys(merged).length).toBe(Object.keys(base).length + 1);
    });
});
