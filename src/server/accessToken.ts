/**
 * Optional access-token gate for the /api proxy routes.
 *
 * When FANFANJI_ACCESS_TOKEN is set on the server, every /api request must
 * carry the same token in the `x-access-token` header (or as an
 * `Authorization: Bearer <token>` header). When it is unset the routes keep
 * their previous open behaviour, which is only safe for local/private use.
 *
 * This module is shared by the Express server and the Cloudflare Worker, so
 * it must stay free of Node-only APIs.
 */

/** Constant-time string comparison (length difference is folded in). */
export function timingSafeTokenEqual(candidate: string, expected: string): boolean {
  const maxLength = Math.max(candidate.length, expected.length);
  let diff = candidate.length ^ expected.length;
  for (let index = 0; index < maxLength; index += 1) {
    const a = index < candidate.length ? candidate.charCodeAt(index) : 0;
    const b = index < expected.length ? expected.charCodeAt(index) : 0;
    diff |= a ^ b;
  }
  return diff === 0;
}

export function extractAccessToken(headers: {
  get(name: string): string | null | undefined;
}): string {
  const direct = headers.get("x-access-token")?.trim();
  if (direct) return direct;
  const authorization = headers.get("authorization")?.trim() || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
  return bearer ? bearer[1].trim() : "";
}

/**
 * Returns true when the request may proceed: either no token is configured
 * (open local mode) or the presented token matches.
 */
export function isAccessTokenAuthorized(
  configuredToken: string | undefined,
  headers: { get(name: string): string | null | undefined },
  queryToken?: string | null,
): boolean {
  const expected = (configuredToken || "").trim();
  if (!expected) return true;
  const presented = extractAccessToken(headers) || (queryToken || "").trim();
  if (!presented) return false;
  return timingSafeTokenEqual(presented, expected);
}

export const ACCESS_TOKEN_UNAUTHORIZED_BODY = {
  success: false,
  code: "access_token_required",
  error: "需要访问令牌：请在设置页填写与服务器 FANFANJI_ACCESS_TOKEN 相同的令牌。",
} as const;
