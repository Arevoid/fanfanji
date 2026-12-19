import assert from "node:assert/strict";
import { storageKeys } from "../src/core/storage/storageKeys";
import {
  isCharacterMcpEnabled,
  isMcpEnabledForScope,
  isMcpServerAllowedForScope,
  loadMcpPolicy,
  setCharacterMcpEnabled,
  setMcpMasterEnabled,
} from "../src/core/storage/repositories/mcpPolicyRepository";
import { loadMcpServers } from "../src/core/storage/repositories/mcpServerRepository";
import { preserveDiscoveredToolEnabled } from "../src/features/mcp/mcpClient";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}
const localStorage = new MemoryStorage();
Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });

// 无记录：总开关与每角色都关。
assert.equal(loadMcpPolicy().enabled, false);
assert.equal(isMcpEnabledForScope(), false);
assert.equal(isMcpEnabledForScope({ characterId: "char-a" }), false);
assert.equal(isCharacterMcpEnabled("char-a"), false);

// 存量记录：明确 true 保留，明确 false/缺失关；allowedServerIds undefined=全部、[]=全拒。
localStorage.setItem(storageKeys.mcpPolicy, JSON.stringify({
  enabled: true,
  characterPolicies: {
    "char-a": { enabled: true },
    "char-b": { enabled: false },
    "char-c": {},
    "char-d": { enabled: true, allowedServerIds: [] },
    "char-e": { enabled: true, allowedServerIds: ["s1"] },
  },
}));
assert.equal(loadMcpPolicy().enabled, true);
assert.equal(isMcpEnabledForScope({ characterId: "char-a" }), true);
assert.equal(isMcpEnabledForScope({ characterId: "char-b" }), false);
assert.equal(isMcpEnabledForScope({ characterId: "char-c" }), false);
assert.equal(isMcpEnabledForScope({ characterId: "char-unknown" }), false);
assert.equal(isMcpServerAllowedForScope("anything", { characterId: "char-a" }), true, "undefined=全部");
assert.equal(isMcpServerAllowedForScope("s1", { characterId: "char-d" }), false, "[]=全拒");
assert.equal(isMcpServerAllowedForScope("s1", { characterId: "char-e" }), true);
assert.equal(isMcpServerAllowedForScope("s2", { characterId: "char-e" }), false);

// 总开关存量缺失 enabled 字段也关；拨开关后如实保存。
localStorage.setItem(storageKeys.mcpPolicy, JSON.stringify({ characterPolicies: { "char-a": { enabled: true } } }));
assert.equal(loadMcpPolicy().enabled, false);
assert.equal(isMcpEnabledForScope({ characterId: "char-a" }), false);
setMcpMasterEnabled(true);
assert.equal(isMcpEnabledForScope({ characterId: "char-a" }), true);
setCharacterMcpEnabled("char-new", true);
assert.equal(isCharacterMcpEnabled("char-new"), true);
setCharacterMcpEnabled("char-new", false);
assert.equal(isCharacterMcpEnabled("char-new"), false);

// 服务/工具：缺失=关，明确 true 保留，未知权限恒关。
localStorage.setItem(storageKeys.mcpServers, JSON.stringify([
  {
    id: "legacy", name: "Legacy", url: "https://mcp.example.test/mcp", directFetch: true, updatedAt: 1,
    discoveredTools: [
      { name: "read-missing", readOnly: true, access: "read" },
      { name: "read-on", readOnly: true, access: "read", enabled: true },
      { name: "read-off", readOnly: true, access: "read", enabled: false },
      { name: "unknown-on", readOnly: false, access: "unknown", enabled: true },
      { name: "operate-on", readOnly: false, access: "operate", enabled: true },
    ],
  },
  { id: "explicit", name: "Explicit", url: "https://mcp.example.test/mcp", enabled: true, directFetch: true, discoveredTools: [], updatedAt: 1 },
]));
const servers = loadMcpServers();
assert.equal(servers[0]?.enabled, false, "服务缺失开关=关");
assert.deepEqual(servers[0]?.discoveredTools.map((tool) => tool.enabled), [false, true, false, false, true]);
assert.equal(servers[1]?.enabled, true, "服务明确 true 保留");

// refreshTools 保留：同名保留旧开关，新工具关。
const merged = preserveDiscoveredToolEnabled(
  [
    { name: "lookup", readOnly: true, access: "read", enabled: true },
    { name: "write", readOnly: false, access: "operate", enabled: false },
  ],
  [
    { name: "lookup", readOnly: true, access: "read", enabled: false },
    { name: "write", readOnly: false, access: "operate", enabled: false },
    { name: "brand-new", readOnly: true, access: "read", enabled: false },
  ],
);
assert.deepEqual(merged.map((tool) => tool.enabled), [true, false, false]);

console.log("PASS MCP master/character/server/tool default-off, legacy explicit values, allow-list and refresh preservation");
