/**
 * Client side of the optional /api access-token gate.
 *
 * The token is stored only in this browser's localStorage and is attached
 * exclusively to same-origin /api requests, never to third-party provider
 * endpoints. Leave it empty when the server has no FANFANJI_ACCESS_TOKEN set.
 */
import { readString, remove, writeString } from "../core/storage/storageAdapter";

export const ACCESS_TOKEN_STORAGE_KEY = "fanfanji_access_token";

export function getAccessToken(): string {
  return (readString(ACCESS_TOKEN_STORAGE_KEY).value || "").trim();
}

export function setAccessToken(token: string): void {
  const normalized = token.trim();
  if (normalized) writeString(ACCESS_TOKEN_STORAGE_KEY, normalized, { notifyOnFailure: false });
  else remove(ACCESS_TOKEN_STORAGE_KEY, { notifyOnFailure: false });
}

/** True for same-origin /api paths, the only requests that get the token. */
export function isSameOriginApiUrl(input: RequestInfo | URL): boolean {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (raw.startsWith("/api/") || raw === "/api") return true;
    if (typeof window === "undefined") return false;
    const url = new URL(raw, window.location.href);
    return url.origin === window.location.origin && (url.pathname.startsWith("/api/") || url.pathname === "/api");
  } catch {
    return false;
  }
}

/** Headers to merge into a same-origin /api request, or {} when unset. */
export function accessTokenHeaders(input: RequestInfo | URL): Record<string, string> {
  if (!isSameOriginApiUrl(input)) return {};
  const token = getAccessToken();
  return token ? { "x-access-token": token } : {};
}
