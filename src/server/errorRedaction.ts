/**
 * Redaction for anything the proxy routes echo back to the caller.
 *
 * Upstream error bodies and SDK exceptions routinely contain the very
 * credential that was just used (echoed Authorization headers, `?key=`
 * URLs, provider key formats), internal filesystem paths, or stack traces.
 * Error responses keep a short, useful excerpt with those parts removed;
 * known secret values (the key used for the request) are scrubbed exactly.
 */

const REDACTED = "[REDACTED]";

export function redactSensitiveText(
  value: string,
  knownSecrets: readonly (string | undefined | null)[] = [],
): string {
  let text = String(value ?? "");
  for (const secret of knownSecrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) text = text.split(trimmed).join(REDACTED);
  }
  return text
    // Authorization schemes and credential headers echoed verbatim.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, `Bearer ${REDACTED}`)
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/giu, `Basic ${REDACTED}`)
    .replace(
      /\b(authorization|proxy-authorization|cookie|set-cookie|xi-api-key|x-goog-api-key|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;}"']+|[^\s,;}"']+)/giu,
      `$1$2${REDACTED}`,
    )
    // Credential query parameters in echoed URLs.
    .replace(/([?&](?:key|api[-_]?key|access[-_]?token|token|secret|password)=)[^&\s"']+/giu, `$1${REDACTED}`)
    // Well-known provider key shapes.
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/gu, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu, REDACTED)
    // Internal filesystem paths.
    .replace(/(?:\/home|\/Users|\/root|\/tmp|\/var|\/etc|\/opt|\/usr\/local)\/[^\s"':)]*/gu, REDACTED)
    .replace(/\b[A-Za-z]:\\[^\s"']*/gu, REDACTED)
    // Stack frames.
    .replace(/\n\s*at\s+[^\n]*/gu, "")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

/** Safe one-line message for an error response; never a raw exception dump. */
export function safeErrorMessage(
  error: unknown,
  fallback: string,
  knownSecrets: readonly (string | undefined | null)[] = [],
): string {
  const raw = error instanceof Error && error.message ? error.message : "";
  const cleaned = redactSensitiveText(raw, knownSecrets);
  return (cleaned || fallback).slice(0, 500);
}

/**
 * Short excerpt of an upstream error body: prefer the provider's structured
 * message field, otherwise a redacted, truncated slice of the raw body.
 */
export function upstreamErrorExcerpt(
  raw: string,
  knownSecrets: readonly (string | undefined | null)[] = [],
  maxLength = 300,
): string {
  const text = String(raw ?? "").trim();
  if (!text) return "服务器未响应";
  try {
    const parsed = JSON.parse(text) as Record<string, any>;
    const candidate = parsed?.error?.message
      || (typeof parsed?.error === "string" ? parsed.error : undefined)
      || parsed?.message
      || parsed?.msg
      || parsed?.detail
      || parsed?.base_resp?.status_msg;
    if (typeof candidate === "string" && candidate.trim()) {
      return redactSensitiveText(candidate, knownSecrets).slice(0, maxLength);
    }
  } catch { /* fall through to the raw excerpt */ }
  return redactSensitiveText(text, knownSecrets).slice(0, maxLength);
}
