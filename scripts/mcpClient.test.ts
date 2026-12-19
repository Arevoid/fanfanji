import assert from "node:assert/strict";
import { storageKeys } from "../src/core/storage/storageKeys";
import { loadMcpServers, saveMcpServers } from "../src/core/storage/repositories/mcpServerRepository";
import { callMcpTool, discoverMcpTools, setMcpSessionToken } from "../src/features/mcp/mcpClient";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const localStorage = new MemoryStorage();
Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
const server = { id: "demo", name: "Demo", url: "https://mcp.example.test/mcp", enabled: true, directFetch: true, readOnlyOnly: true as const, discoveredTools: [], updatedAt: Date.now() };
assert.equal(saveMcpServers([server]).success, true);
assert.equal(loadMcpServers()[0]?.id, "demo");
assert.equal(localStorage.getItem(storageKeys.mcpServers)?.includes("readOnlyOnly"), true);

const calls: Array<{ body: any; headers: HeadersInit }> = [];
const previousFetch = globalThis.fetch;
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  calls.push({ body: JSON.parse(String(init?.body || "{}")), headers: init?.headers || {} });
  const body = calls.at(-1)?.body;
  if (body?.method === "initialize") {
    const payload = { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "demo", version: "1" } } };
    return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "session-1" } });
  }
  if (body?.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "lookup", description: "Read data", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }, { name: "write", annotations: { readOnlyHint: false } }] } }), { headers: { "Content-Type": "application/json" } });
  if (body?.method === "tools/call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "safe result" }] } }), { headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify({ jsonrpc: "2.0", result: {} }), { headers: { "Content-Type": "application/json" } });
}) as typeof fetch;
try {
  setMcpSessionToken("demo", "session-token");
  const tools = await discoverMcpTools(server);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].readOnly, true);
  assert.equal(tools[0].access, "read");
  assert.equal(tools[0].enabled, false, "新发现的只读工具也默认关");
  assert.equal(tools[1].access, "operate");
  assert.equal(tools[1].enabled, false);
  const allowlistedTools = await discoverMcpTools({ ...server, readOnlyToolAllowlist: ["write"] });
  assert.equal(allowlistedTools[1].access, "read");
  assert.equal(allowlistedTools[1].enabled, false, "白名单只读工具新发现时同样默认关");
  const ready = { ...server, discoveredTools: tools.map((tool) => tool.name === "lookup" ? { ...tool, enabled: true } : tool), connectionStatus: "connected" as const };
  const initializeCallsBeforeTool = calls.filter((call) => call.body?.method === "initialize").length;
  const result = await callMcpTool(ready, { serverId: "demo", toolName: "lookup", arguments: { q: "x" } });
  assert.equal(result.content[0].text, "safe result");
  assert.equal(calls.filter((call) => call.body?.method === "initialize").length, initializeCallsBeforeTool, "tool calls should reuse the discovered MCP session");
  assert.equal(calls.some((call) => String((call.headers as Record<string, string>).Authorization || "").includes("session-token")), true);
  await assert.rejects(() => callMcpTool({ ...ready, permissionMode: "operate" }, { serverId: "demo", toolName: "write", arguments: { value: "x" } }), /not authorized|未获授权/);
  const operated = await callMcpTool({ ...ready, permissionMode: "operate", discoveredTools: tools.map((tool) => tool.name === "write" ? { ...tool, enabled: true } : tool) }, { serverId: "demo", toolName: "write", arguments: { value: "x" }, confirmed: true });
  assert.equal(operated.content[0].text, "safe result");
} finally {
  globalThis.fetch = previousFetch;
}
console.log("PASS MCP persistence, read-only discovery, JSON-RPC call, and session-only token behavior");
