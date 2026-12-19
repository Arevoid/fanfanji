/**
 * Server-side default API keys (GEMINI_API_KEY / MINIMAX_* environment
 * variables) are opt-in: the proxy routes have no authentication, so a
 * default key that silently kicks in whenever a request omits its own key
 * can be spent by any stranger who can reach the deployment. The operator
 * must explicitly set ALLOW_DEFAULT_API_KEY=1 to share the server key with
 * keyless requests (e.g. a private, single-user deployment). A key the
 * user configured themselves is always used as-is.
 */

type EnvLike = Record<string, string | undefined>;

const processEnv = (): EnvLike =>
  (globalThis as { process?: { env?: EnvLike } }).process?.env || {};

export function serverDefaultApiKeyEnabled(env: EnvLike = processEnv()): boolean {
  const value = env.ALLOW_DEFAULT_API_KEY;
  return value === "1" || value?.toLowerCase() === "true";
}

/**
 * Resolve the key for a request: the user's own key wins; the server
 * default is used only when the operator opted in. Returns undefined when
 * neither is available, so callers reject with a clear "fill in your key"
 * error instead of spending the server key.
 */
export function resolveApiKeyWithServerDefault(
  userValue: unknown,
  serverDefault: string | undefined,
  env: EnvLike = processEnv(),
): string | undefined {
  const userKey = typeof userValue === "string" ? userValue.trim() : "";
  if (userKey) return userKey;
  const fallback = serverDefault?.trim();
  if (fallback && serverDefaultApiKeyEnabled(env)) return fallback;
  return undefined;
}
