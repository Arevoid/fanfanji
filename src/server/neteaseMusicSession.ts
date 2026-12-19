import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const NETEASE_SESSION_COOKIE = "fanfanji_netease_session";
const NETEASE_UPSTREAM_COOKIE = "fanfanji_netease_upstream";
export const NETEASE_QR_BINDING_COOKIE = "fanfanji_netease_qr";

const cookiePair = (name: string, value: string, options: { maxAge?: number; secure?: boolean; path?: string } = {}) => [
  `${name}=${encodeURIComponent(value)}`,
  `Path=${options.path || "/"}`,
  "HttpOnly",
  "SameSite=Lax",
  options.maxAge === undefined ? "" : `Max-Age=${options.maxAge}`,
  options.secure ? "Secure" : "",
].filter(Boolean).join("; ");

export const getCookie = (header: string | null | undefined, name: string): string | undefined => {
  if (!header) return undefined;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = header.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]); } catch { return undefined; }
};

/** Keep only upstream name=value pairs; never forward Set-Cookie attributes upstream. */
export const normalizeUpstreamCookie = (setCookie: string | null | undefined): string | undefined => {
  if (!setCookie) return undefined;
  const pairs = Array.from(setCookie.matchAll(/(?:^|,\s*)([A-Za-z0-9_\-]+=[^;,]*)/g))
    .map((match) => match[1]?.trim())
    .filter(Boolean);
  return pairs.length ? pairs.join("; ") : undefined;
};

export const buildNeteaseSessionCookie = (upstreamSetCookie: string | null | undefined, secure = false): string | undefined => {
  const normalized = normalizeUpstreamCookie(upstreamSetCookie);
  return normalized ? cookiePair(NETEASE_SESSION_COOKIE, normalized, { maxAge: 60 * 60 * 24 * 30, secure }) : undefined;
};

export const clearNeteaseSessionCookie = (secure = false): string => cookiePair(NETEASE_SESSION_COOKIE, "", { maxAge: 0, secure });

export const getNeteaseUpstreamCookie = (cookieHeader: string | null | undefined): string | undefined =>
  getCookie(cookieHeader, NETEASE_SESSION_COOKIE);

export const buildNeteaseUpstreamCookie = (upstreamId: string | undefined, secure = false): string | undefined =>
  upstreamId?.trim() ? cookiePair(NETEASE_UPSTREAM_COOKIE, upstreamId.trim(), { maxAge: 60 * 60 * 24 * 30, secure }) : undefined;

export const clearNeteaseUpstreamCookie = (secure = false): string => cookiePair(NETEASE_UPSTREAM_COOKIE, "", { maxAge: 0, secure });

export const getNeteaseUpstreamId = (cookieHeader: string | null | undefined): string | undefined =>
  getCookie(cookieHeader, NETEASE_UPSTREAM_COOKIE);

/**
 * QR login binding.
 *
 * The QR key alone used to be a bearer credential: anyone who learned it
 * could poll /qr/check and receive the authorized session cookie in their
 * own browser. Creating a QR session now also sets a short-lived,
 * HMAC-signed HttpOnly cookie binding that key (by hash) and its upstream
 * to the browser that created it; /qr/check requires a matching cookie,
 * and a key that reached "authorized" is consumed so it cannot be
 * replayed. The signing secret comes from NETEASE_QR_BINDING_SECRET when
 * set (required for multi-isolate Cloudflare deployments, where each
 * isolate would otherwise mint its own secret and checks would fail
 * closed with a regenerate prompt), otherwise a per-process random value.
 */
const QR_BINDING_TTL_MS = 5 * 60_000;
const QR_BINDING_PATH = "/api/music/netease";
let processQrSecret: Buffer | null = null;

const qrBindingSecret = (explicit?: string): string | Buffer => {
  const fromEnv = explicit?.trim()
    || (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NETEASE_QR_BINDING_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (!processQrSecret) processQrSecret = randomBytes(32);
  return processQrSecret;
};

const qrKeyHash = (key: string): string => createHash("sha256").update(key).digest("hex");

const signQrBinding = (body: string, secret?: string): string =>
  createHmac("sha256", qrBindingSecret(secret)).update(body).digest("base64url");

export const buildNeteaseQrBindingCookie = (
  key: string,
  upstreamId: string | undefined,
  secure = false,
  secret?: string,
): string => {
  const payload = { k: qrKeyHash(key), u: upstreamId || "", exp: Date.now() + QR_BINDING_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return cookiePair(NETEASE_QR_BINDING_COOKIE, `${body}.${signQrBinding(body, secret)}`, {
    maxAge: Math.floor(QR_BINDING_TTL_MS / 1000),
    secure,
    path: QR_BINDING_PATH,
  });
};

export const clearNeteaseQrBindingCookie = (secure = false): string =>
  cookiePair(NETEASE_QR_BINDING_COOKIE, "", { maxAge: 0, secure, path: QR_BINDING_PATH });

export type NeteaseQrBindingResult = { ok: true; upstreamId?: string } | { ok: false };

export const verifyNeteaseQrBinding = (
  cookieHeader: string | null | undefined,
  key: string,
  secret?: string,
): NeteaseQrBindingResult => {
  const value = getCookie(cookieHeader, NETEASE_QR_BINDING_COOKIE);
  if (!value || !key) return { ok: false };
  const [body, signature] = value.split(".");
  if (!body || !signature) return { ok: false };
  const expected = Buffer.from(signQrBinding(body, secret));
  const presented = Buffer.from(signature);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return { ok: false };
  let payload: { k?: unknown; u?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof payload;
  } catch {
    return { ok: false };
  }
  if (payload.k !== qrKeyHash(key)) return { ok: false };
  if (typeof payload.exp !== "number" || payload.exp <= Date.now()) return { ok: false };
  return { ok: true, ...(typeof payload.u === "string" && payload.u ? { upstreamId: payload.u } : {}) };
};

/** Best-effort one-time consumption of authorized QR keys (per process). */
const consumedQrKeys = new Map<string, number>();

export const markNeteaseQrConsumed = (key: string): void => {
  const now = Date.now();
  for (const [hash, expiresAt] of consumedQrKeys) {
    if (expiresAt <= now) consumedQrKeys.delete(hash);
  }
  consumedQrKeys.set(qrKeyHash(key), now + QR_BINDING_TTL_MS);
};

export const isNeteaseQrConsumed = (key: string): boolean => {
  const expiresAt = consumedQrKeys.get(qrKeyHash(key));
  return expiresAt !== undefined && expiresAt > Date.now();
};
