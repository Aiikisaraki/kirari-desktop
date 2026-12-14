import { expect, it } from "vitest";
import { buildDeviceBlock, type DeviceBrief } from "./deviceBlock";

it("设备摘要区分待上报、空清单和离线，限制工具名数量", () => {
    const device: DeviceBrief = { deviceId: "leaf", name: "书房", online: true };
    const render = () => buildDeviceBlock({ devices: [device] });
    expect(render()).toContain("能力尚未上报");
    device.caps = { deviceId: "leaf", skills: [], mcpServers: [], toolNames: [] };
    expect(render()).toContain("已上报工具 0 个");
    device.runtime = { product: "desktop", version: "1.4.0" };
    device.caps.environment = ["display-layout"];
    device.caps.toolNames = Array.from({ length: 13 }, (_, i) => ({
        name: "mcp__demo__tool" + i, source: "mcp", owner: "demo",
    }));
    expect(render()).toContain("桌宠版 1.4.0");
    expect(render()).toContain("显示器布局");
    expect(render()).toContain("共 13 个");
    expect(render()).not.toContain("mcp__demo__tool12");
    device.online = false;
    expect(render()).not.toContain("mcp__demo");
});
