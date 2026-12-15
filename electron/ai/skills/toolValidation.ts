import type { SkillToolDef } from "../../frontend-tools";

export function validSkillTool(tool: SkillToolDef | null | undefined) {
    if (typeof tool?.name !== "string" || !tool.name.trim()) return false;
    const exec = tool.exec;
    if (exec?.kind === "echo") return true;
    if (exec?.kind !== "http" || typeof exec.url !== "string") return false;
    try {
        const url = new URL(exec.url);
        return !!url.hostname && (url.protocol === "http:" || url.protocol === "https:");
    } catch {
        return false;
    }
}
