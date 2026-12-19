import assert from "node:assert/strict";
import {
  assertOutboundUrlAllowed,
  guardedFetch,
  isBlockedIpAddress,
  OutboundUrlError,
  setOutboundDnsResolverForTests,
} from "../src/server/outboundUrlGuard";
import { proxyMcpRequest, validateMcpProxyUrl } from "../src/server/mcpProxy";
import { callTextProvider } from "../src/server/textProtocolAdapters";
import { generateImageWithProtocol } from "../src/server/imageProtocolAdapters";

// --- literal address classification ---------------------------------------
for (const blocked of [
  "0.0.0.0", "0.1.2.3", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.8.8.8",
  "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.170", "192.0.2.1", "192.168.1.1",
  "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
  "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1", "100::1",
  "2001:db8::1", "2001::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe",
  "64:ff9b::a9fe:a9fe", "64:ff9b:1::7f00:1", "2002:7f00:1::1", "2002:a9fe:a9fe::1",
  "not-an-ip", "",
]) {
  assert.equal(isBlockedIpAddress(blocked), true, `${blocked} must be blocked`);
}
for (const allowed of [
  "8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1",
  "169.253.0.1", "192.169.0.1", "223.255.255.1",
  "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1",
]) {
  assert.equal(isBlockedIpAddress(allowed), false, `${allowed} must be allowed`);
}
// Fake-ip DNS answers (198.18/15) are exempt only as DNS results, never literal.
assert.equal(isBlockedIpAddress("198.18.0.1", { dnsResolved: true }), false);
assert.equal(isBlockedIpAddress("198.18.0.1"), true);

// --- URL validation ---------------------------------------------------------
const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];
for (const bad of [
  "file:///etc/passwd", "gopher://example.com/", "https://user:pass@example.com/",
  "http://localhost:11434/v1", "http://api.localhost/v1", "http://nas.local/v1",
  "http://service.internal/v1", "http://metadata/v1", "http://169.254.169.254/latest/meta-data/",
  "http://0x7f000001/", "http://2130706433/", "http://0177.0.0.1/", "http://[::1]/",
  "http://[::ffff:7f00:1]/", "http://10.1.2.3:8080/", "not a url",
]) {
  await assert.rejects(assertOutboundUrlAllowed(bad, { resolver: publicResolver }), OutboundUrlError, bad);
}
await assertOutboundUrlAllowed("https://api.example.com/v1", { resolver: publicResolver });
await assertOutboundUrlAllowed("https://8.8.8.8/v1", { resolver: publicResolver });
await assertOutboundUrlAllowed("http://relay.example.com:8080/v1", { resolver: publicResolver });
// DNS answers: any private answer poisons the hostname; failure rejects.
await assert.rejects(
  assertOutboundUrlAllowed("https://rebind.example.com/", { resolver: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }] }),
  /内网或保留地址/,
);
await assert.rejects(
  assertOutboundUrlAllowed("https://v6.example.com/", { resolver: async () => [{ address: "fd00::1", family: 6 }] }),
  /内网或保留地址/,
);
await assert.rejects(
  assertOutboundUrlAllowed("https://gone.example.com/", { resolver: async () => { throw new Error("ENOTFOUND"); } }),
  /域名解析失败/,
);
await assert.rejects(
  assertOutboundUrlAllowed("https://empty.example.com/", { resolver: async () => [] }),
  /域名解析失败/,
);
// Explicit escape hatches.
await assertOutboundUrlAllowed("http://localhost:11434/v1", { allowPrivate: true });
await assertOutboundUrlAllowed("http://192.168.1.10:3000/", { privateHostAllowlist: ["192.168.1.10"] });
await assert.rejects(
  assertOutboundUrlAllowed("http://192.168.1.11:3000/", { privateHostAllowlist: ["192.168.1.10"] }),
  OutboundUrlError,
);

// --- guarded fetch: redirects ------------------------------------------------
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { Location: location } });

// Redirect into the metadata service is blocked before the second request.
{
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return redirect("http://169.254.169.254/latest/meta-data/");
  }) as typeof fetch;
  await assert.rejects(guardedFetch("https://api.example.com/v1", {}, { fetchImpl }), /内网或保留地址/);
  assert.equal(seen.length, 1);
}
// Relative same-origin redirect keeps credentials; cross-origin strips them.
{
  const seen: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    if (seen.length === 1) return redirect("/v2/chat", 307);
    if (seen.length === 2) return redirect("https://other.example.net/chat", 307);
    return Response.json({ ok: true });
  }) as typeof fetch;
  const response = await guardedFetch("https://api.example.com/v1/chat", {
    method: "POST",
    headers: { Authorization: "Bearer secret", Cookie: "a=b", "xi-api-key": "k", "Content-Type": "application/json" },
    body: "{}",
  }, { fetchImpl });
  assert.equal(response.status, 200);
  assert.equal(seen[1].headers.get("authorization"), "Bearer secret", "same-origin redirect keeps auth");
  assert.equal(seen[2].headers.get("authorization"), null, "cross-origin redirect strips auth");
  assert.equal(seen[2].headers.get("cookie"), null);
  assert.equal(seen[2].headers.get("xi-api-key"), null);
  assert.equal(seen[2].headers.get("content-type"), "application/json");
}
// https -> http downgrade on the same host also strips credentials.
{
  const seen: Headers[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return seen.length === 1 ? redirect("http://api.example.com/v1") : Response.json({});
  }) as typeof fetch;
  await guardedFetch("https://api.example.com/v1", { headers: { Authorization: "Bearer secret" } }, { fetchImpl });
  assert.equal(seen[1].get("authorization"), null);
}
// 303 rewrites POST to GET without a body; redirect loops are capped.
{
  const seen: Array<{ method?: string; body?: unknown }> = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ method: init?.method, body: init?.body });
    return seen.length === 1 ? redirect("/done", 303) : Response.json({});
  }) as typeof fetch;
  await guardedFetch("https://api.example.com/submit", { method: "POST", body: "x=1" }, { fetchImpl });
  assert.deepEqual(seen[1], { method: "GET", body: undefined });

  const loop = (async () => redirect("/again")) as typeof fetch;
  await assert.rejects(guardedFetch("https://api.example.com/", {}, { fetchImpl: loop }), /重定向次数过多/);
}
// A caller-supplied transport skips DNS but not literal-address checks.
{
  const fetchImpl = (async () => Response.json({ ok: true })) as typeof fetch;
  const response = await guardedFetch("https://unresolvable.fixture.invalid/", {}, { fetchImpl });
  assert.equal(response.status, 200);
  await assert.rejects(guardedFetch("http://127.0.0.1:2375/version", {}, { fetchImpl }), OutboundUrlError);
}

// --- MCP proxy: stricter scheme policy + redirect guard ----------------------
assert.throws(() => validateMcpProxyUrl("https://100.64.0.1/mcp"), /不允许/);
assert.throws(() => validateMcpProxyUrl("https://[fd00::1]/mcp"), /不允许/);
assert.throws(() => validateMcpProxyUrl("https://nas.local/mcp"), /不允许/);
{
  const previousFetch = globalThis.fetch;
  setOutboundDnsResolverForTests(publicResolver);
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return redirect("https://169.254.169.254/mcp"); }) as typeof fetch;
  try {
    await assert.rejects(proxyMcpRequest({ url: "https://mcp.example.com/mcp", body: {} }), /内网或保留地址/);
    assert.equal(calls, 1, "metadata redirect target is never fetched");
  } finally {
    globalThis.fetch = previousFetch;
    setOutboundDnsResolverForTests(null);
  }
}

// --- adapter level: user endpoint + image result URL -------------------------
{
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return Response.json({ choices: [{ message: { content: "hi" } }] }); }) as typeof fetch;
  try {
    await assert.rejects(
      callTextProvider({ message: "hi", apiKey: "k", model: "m", apiEndpoint: "http://127.0.0.1:11434/v1" }),
      (error: any) => error.status === 400 && /内网或保留地址/.test(error.message),
    );
    assert.equal(calls, 0);
    // The explicit self-host switch re-enables a local model endpoint.
    process.env.ALLOW_PRIVATE_UPSTREAM = "1";
    assert.equal(await callTextProvider({ message: "hi", apiKey: "k", model: "m", apiEndpoint: "http://127.0.0.1:11434/v1" }), "hi");
  } finally {
    delete process.env.ALLOW_PRIVATE_UPSTREAM;
    globalThis.fetch = previousFetch;
  }
}
{
  const previousFetch = globalThis.fetch;
  setOutboundDnsResolverForTests(publicResolver);
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return Response.json({ data: [{ url: "http://169.254.169.254/latest/meta-data/iam/" }] });
  }) as typeof fetch;
  try {
    await assert.rejects(
      generateImageWithProtocol({ apiKey: "k", apiEndpoint: "https://img.example.com/v1", model: "m", prompt: "cat" }),
      /内网或保留地址/,
    );
    assert.equal(seen.length, 1, "image result URL pointing at metadata is never fetched");
  } finally {
    globalThis.fetch = previousFetch;
    setOutboundDnsResolverForTests(null);
  }
}

console.log("PASS outbound URL guard blocks private/metadata targets, DNS rebinding and redirect escapes");
