import OpenAI from "openai";
import { analysisProfile } from "../model-config";

export function analysisModel(id: number) {
    if (!id) return null;
    const profile = analysisProfile(id);
    if (!profile?.key || !profile.endpoint || !profile.model) throw new Error("认知分析模型不可用，请重新选择");
    const baseURL = profile.endpoint.trim().replace(/\/chat\/completions\/?$/, "");
    const openai = new OpenAI({ apiKey: profile.key, baseURL, timeout: 30000, maxRetries: 0 });
    return { model: profile.model, openai };
}
