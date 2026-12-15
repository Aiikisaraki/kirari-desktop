import { expect, it, vi } from "vitest";
import { setSkills, executeTool, discoveryHealth, setMcpServers, collectToolCapabilities } from "./frontend-tools";

vi.mock("./http", () => ({
  fetchWithTimeout: vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith("/auth")) return new Response("sensitive", { status: 403 });
    const { method } = JSON.parse(String(options.body));
    const tools = url.endsWith("/empty") ? [] : [{ name: "demo" }];
    return Response.json({ result: method === "tools/list" ? { tools } : {} });
  }),
}));

it("MCP 发现区分授权错误、空清单和停用，移除后清除诊断", async () => {
  setMcpServers(["ok", "empty", "auth", "off"].map(id => ({
    id, name: id, enabled: id !== "off", url: "https://example.invalid/" + id, transport: "http",
  })));
  await vi.waitFor(() => expect(collectToolCapabilities()).toHaveLength(1));
  const states = new Map(discoveryHealth());
  expect(states.get("auth")).toContain("认证失败");
  expect(states.get("empty")).toContain("清单为空");
  expect(states.get("off")).toContain("已停用");
  expect(JSON.stringify(discoveryHealth())).not.toMatch(/sensitive|example.invalid/);
  setMcpServers([]);
  expect(discoveryHealth()).toEqual([]);
});

it("MCP 复检仅允许主人私聊，重新发现单个服务并保留其他服务", async () => {
  const { dispatch } = await import("./ai/capabilities/builtin/mcp_recheck");
  const { fetchWithTimeout } = await import("./http");
  const request = vi.mocked(fetchWithTimeout);
  setMcpServers(["one", "two", "off"].map(id => ({
    id, name: id, enabled: id !== "off", transport: "http", url: "https://example.invalid/" + id,
  })));
  await vi.waitFor(() => expect(collectToolCapabilities()).toHaveLength(2));
  request.mockClear();
  const owner = { isOwner: true };
  const args = { serverId: "one" };
  expect(await dispatch(args, { ...owner, isGroup: true })).toContain("仅限");
  expect(await dispatch(args, { role: "user" })).toContain("仅限");
  expect(await dispatch({ serverId: "off" }, owner)).toContain("已停用");
  expect(request).not.toHaveBeenCalled();
  expect(await dispatch(args, owner)).toContain("发现工具");
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("https://example.invalid/one"));
  expect(collectToolCapabilities()).toHaveLength(2);
  setMcpServers([]);
});

it("技能只注册有效工具，HTTP 失败不回显响应正文", async () => {
  const tool = { description: "", parameters: {} };
  setSkills([{ id: "demo", name: "demo", description: "", enabled: true, tools: [
    { ...tool, name: "echo", exec: { kind: "echo" } },
    { ...tool, name: "bad", exec: { kind: "http", url: "https://" } },
    { ...tool, name: "local", exec: { kind: "http", url: "file:///private" } },
    { ...tool, name: "auth", exec: { kind: "http", url: "https://example.invalid/auth" } },
  ] }]);
  try {
    expect(collectToolCapabilities().map(tool => tool.name)).toEqual(["frontend__skill_demo_echo", "frontend__skill_demo_auth"]);
    expect(await executeTool("frontend__skill_demo_auth", {})).toBe("HTTP 403");
  } finally {
    setSkills([]);
  }
});
