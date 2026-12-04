/** Serialize structured tool results without losing their JSON fields in event history. */
export function serializeCapabilityResult(value: unknown): string {
    if (typeof value === "string") return value;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
