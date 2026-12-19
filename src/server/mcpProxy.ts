import { guardedFetch, isBlockedIpAddress, OutboundUrlError } from "./outboundUrlGuard";

const LOOPBACK_HOST = /^(?:localhost|localhost\.localdomain|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\])$/iu;

export class McpProxyError extends Error {
  constructor(message: string, readonly status: 400 | 502) {
    super(message);
    this.name = "McpProxyError";
  }
}

export function validateMcpProxyUrl(value: unknown): URL {
  if (typeof value !== "string" || !value.trim()) throw new Error("MCP 地址不能为空。");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("MCP 地址无效。"); }
  const runtimeMode = typeof process !== "undefined" ? process.env.NODE_ENV : "production";
  const localDev = runtimeMode !== "production" && LOOPBACK_HOST.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localDev)) throw new Error("代理仅允许 HTTPS；HTTP 只可用于本机开发地址。");
  // Literal private/reserved addresses (v4+v6, incl. CGNAT and mapped
  // forms) are rejected here; hostname DNS answers and every redirect hop
  // are re-checked by guardedFetch in proxyMcpRequest.
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalBlocked = (hostname.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) && isBlockedIpAddress(hostname);
  const nameBlocked = /\.(?:localhost|local|internal|home\.arpa)$/iu.test(hostname)
    || (!hostname.includes(".") && !hostname.includes(":") && !LOOPBACK_HOST.test(url.hostname));
  if (url.username || url.password || (literalBlocked && !localDev) || nameBlocked || (LOOPBACK_HOST.test(url.hostname) && !localDev)) throw new Error("MCP 地址指向了不允许的主机。");
  return url;
}

export async function proxyMcpRequest(input: { url: unknown; body: unknown; headers?: unknown }): Promise<Response> {
  const target = validateMcpProxyUrl(input.url);
  const incoming = input.headers && typeof input.headers === "object" ? input.headers as Record<string, unknown> : {};
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  for (const key of ["authorization", "mcp-session-id"]) {
    // JSON-serialized Fetch headers can arrive with any casing (for example
    // `Mcp-Session-Id`). Resolve them case-insensitively so streamable HTTP
    // sessions survive the same-origin proxy hop.
    const matchingKey = Object.keys(incoming).find((candidate) => candidate.toLowerCase() === key);
    const value = matchingKey ? incoming[matchingKey] : undefined;
    if (typeof value === "string" && value.length <= 2048) headers[key] = value;
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/u.test(key) || /^(?:host|content-length|content-type|cookie|origin|referer|authorization|mcp-session-id)$/iu.test(key)) continue;
    if (typeof value === "string" && value.length <= 2_048 && Object.keys(headers).length < 40) headers[key] = value;
  }
  let upstream: Response;
  try {
    // Dev loopback targets are allowlisted by exact host; a redirect to any
    // other private address is still blocked, and credential/session
    // headers are stripped if a redirect leaves the origin.
    const runtimeMode = typeof process !== "undefined" ? process.env.NODE_ENV : "production";
    const localDev = runtimeMode !== "production" && LOOPBACK_HOST.test(target.hostname);
    upstream = await guardedFetch(target, { method: "POST", headers, body: JSON.stringify(input.body) }, {
      timeoutMs: 120_000,
      ...(localDev ? { privateHostAllowlist: [target.hostname] } : {}),
    });
  } catch (error) {
    if (error instanceof OutboundUrlError) throw new McpProxyError(error.message, 400);
    throw new McpProxyError("MCP 上游连接失败，请检查服务地址或网络。", 502);
  }
  const text = await upstream.text();
  if (text.length > 1_500_000) return Response.json({ error: "MCP 响应过大。" }, { status: 502 });
  const responseHeaders = new Headers({ "Content-Type": upstream.headers.get("content-type") || "application/json", "Cache-Control": "no-store" });
  const sessionId = upstream.headers.get("mcp-session-id");
  if (sessionId) responseHeaders.set("Mcp-Session-Id", sessionId);
  return new Response(text, { status: upstream.status, headers: responseHeaders });
}
