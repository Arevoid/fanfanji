import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveApiKeyWithServerDefault, serverDefaultApiKeyEnabled } from "../src/server/defaultApiKey";
import { redactSensitiveText, safeErrorMessage, upstreamErrorExcerpt } from "../src/server/errorRedaction";
import {
  buildNeteaseQrBindingCookie,
  isNeteaseQrConsumed,
  markNeteaseQrConsumed,
  verifyNeteaseQrBinding,
} from "../src/server/neteaseMusicSession";
import worker from "../src/cloudflare/worker";

// --- server default key is opt-in -------------------------------------------
assert.equal(serverDefaultApiKeyEnabled({}), false);
assert.equal(serverDefaultApiKeyEnabled({ ALLOW_DEFAULT_API_KEY: "1" }), true);
assert.equal(serverDefaultApiKeyEnabled({ ALLOW_DEFAULT_API_KEY: "true" }), true);
assert.equal(serverDefaultApiKeyEnabled({ ALLOW_DEFAULT_API_KEY: "false" }), false);
// A stranger's keyless request must not spend the server key by default.
assert.equal(resolveApiKeyWithServerDefault("", "server-key", {}), undefined);
assert.equal(resolveApiKeyWithServerDefault(undefined, "server-key", {}), undefined);
assert.equal(resolveApiKeyWithServerDefault("  ", "server-key", {}), undefined);
// The user's own key always wins; the default applies only when opted in.
assert.equal(resolveApiKeyWithServerDefault("user-key", "server-key", {}), "user-key");
assert.equal(resolveApiKeyWithServerDefault("", "server-key", { ALLOW_DEFAULT_API_KEY: "1" }), "server-key");
assert.equal(resolveApiKeyWithServerDefault("user-key", "server-key", { ALLOW_DEFAULT_API_KEY: "1" }), "user-key");
assert.equal(resolveApiKeyWithServerDefault("", undefined, { ALLOW_DEFAULT_API_KEY: "1" }), undefined);

// Every Express route that read an env key now goes through the gate.
const serverSource = readFileSync("server.ts", "utf8");
assert.doesNotMatch(serverSource, /\|\| process\.env\.(?:GEMINI_API_KEY|MINIMAX_API_KEY|MINIMAX_GROUP_ID)/);
assert.ok((serverSource.match(/resolveApiKeyWithServerDefault/g) || []).length >= 8);
assert.match(serverSource, /verifyNeteaseQrBinding/);

// --- error redaction ----------------------------------------------------------
const secret = "sk-live-1234567890abcdef";
assert.equal(redactSensitiveText(`failed with ${secret} ok`, [secret]).includes(secret), false);
assert.equal(redactSensitiveText("Authorization: Bearer abc.def-123"), "Authorization: [REDACTED]");
assert.match(redactSensitiveText("sent Bearer abc.def-123 upstream"), /Bearer \[REDACTED\]/);
assert.equal(redactSensitiveText("xi-api-key: eleven-secret-value").includes("eleven-secret-value"), false);
assert.equal(redactSensitiveText("x-goog-api-key=goog-secret").includes("goog-secret"), false);
assert.equal(redactSensitiveText("GET https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyD1234567890abcd failed").includes("AIza"), false);
assert.equal(redactSensitiveText("cookie: MUSIC_U=session-value; Path=/").includes("session-value"), false);
assert.equal(redactSensitiveText("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart").includes("eyJ"), false);
assert.equal(redactSensitiveText("ENOENT /home/deploy/app/server-dist/server.cjs").includes("/home/deploy"), false);
assert.equal(redactSensitiveText("Error: boom\n    at handler (/srv/app.js:1:1)").includes("at handler"), false);
// Ordinary provider messages survive.
assert.equal(redactSensitiveText("模型不存在，请检查模型名称。"), "模型不存在，请检查模型名称。");
assert.equal(safeErrorMessage(new Error(`bad key ${secret}`), "fallback", [secret]).includes(secret), false);
assert.equal(safeErrorMessage(undefined, "fallback"), "fallback");
assert.equal(upstreamErrorExcerpt(JSON.stringify({ error: { message: `invalid key ${secret}` } }), [secret]).includes(secret), false);
assert.equal(upstreamErrorExcerpt("<html>gateway error</html>").includes("gateway"), true);
assert.ok(upstreamErrorExcerpt("x".repeat(1000)).length <= 300);
assert.equal(upstreamErrorExcerpt(""), "服务器未响应");

// --- QR binding unit ----------------------------------------------------------
const bindingCookie = buildNeteaseQrBindingCookie("qr-key-1", "https://ncm.example.test", true, "test-secret");
assert.match(bindingCookie, /HttpOnly/);
assert.match(bindingCookie, /SameSite=Lax/);
assert.match(bindingCookie, /Secure/);
const bindingHeader = bindingCookie.split(";")[0];
assert.deepEqual(verifyNeteaseQrBinding(bindingHeader, "qr-key-1", "test-secret"), { ok: true, upstreamId: "https://ncm.example.test" });
assert.equal(verifyNeteaseQrBinding(bindingHeader, "qr-key-2", "test-secret").ok, false, "binding is per key");
assert.equal(verifyNeteaseQrBinding(bindingHeader, "qr-key-1", "other-secret").ok, false, "forged secret rejected");
assert.equal(verifyNeteaseQrBinding(undefined, "qr-key-1", "test-secret").ok, false, "no cookie, no claim");
assert.equal(verifyNeteaseQrBinding("fanfanji_netease_qr=forged.value", "qr-key-1", "test-secret").ok, false);
markNeteaseQrConsumed("qr-key-1");
assert.equal(isNeteaseQrConsumed("qr-key-1"), true);
assert.equal(isNeteaseQrConsumed("qr-key-2"), false);

// --- QR binding end-to-end through the Worker routes --------------------------
{
  const previousFetch = globalThis.fetch;
  const upstreamCalls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    upstreamCalls.push(url);
    if (url.endsWith("/login/qr/key")) return Response.json({ code: 200, data: { unikey: "worker-qr-key" } });
    if (url.includes("/login/qr/create")) return Response.json({ code: 200, data: { qrurl: "https://music.163.com/qr", qrimg: "data:image/png;base64,x" } });
    if (url.includes("/login/qr/check")) {
      return Response.json({ code: 803 }, { headers: { "Set-Cookie": "MUSIC_U=account-session; Path=/; HttpOnly" } });
    }
    throw new Error(`unexpected upstream ${url}`);
  }) as typeof fetch;
  const env = {
    ASSETS: { fetch: async () => new Response("asset") },
    NETEASE_API_BASE_URL: "https://ncm.example.test",
    NETEASE_QR_BINDING_SECRET: "worker-test-secret",
  };
  try {
    const created = await worker.fetch(new Request("https://app.example/api/music/netease/qr/create", { method: "POST" }), env);
    assert.equal(created.status, 200);
    const setCookies = created.headers.getSetCookie();
    const binding = setCookies.find((cookie) => cookie.startsWith("fanfanji_netease_qr="));
    assert.ok(binding, "create sets the binding cookie");
    const cookieHeader = setCookies.map((cookie) => cookie.split(";")[0]).join("; ");

    // A stranger who only learned the key cannot claim the session.
    const stolen = await worker.fetch(new Request("https://app.example/api/music/netease/qr/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "worker-qr-key" }),
    }), env);
    assert.equal(stolen.status, 401);
    assert.equal((await stolen.json() as any).code, "netease_qr_binding_required");
    assert.equal(upstreamCalls.filter((url) => url.includes("/login/qr/check")).length, 0, "unbound check never reaches upstream");

    // The creating browser completes login and receives the session cookie.
    const checked = await worker.fetch(new Request("https://app.example/api/music/netease/qr/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ key: "worker-qr-key" }),
    }), env);
    assert.equal(checked.status, 200);
    assert.equal((await checked.json() as any).status, "authorized");
    assert.ok(checked.headers.getSetCookie().some((cookie) => cookie.startsWith("fanfanji_netease_session=")));

    // Replay of the same key+cookie is consumed.
    const replay = await worker.fetch(new Request("https://app.example/api/music/netease/qr/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ key: "worker-qr-key" }),
    }), env);
    assert.equal(replay.status, 401);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

console.log("PASS server default key opt-in, error redaction and QR browser binding");
