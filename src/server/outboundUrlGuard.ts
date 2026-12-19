import { ApiRequestError, fetchWithTimeout } from "../utils/fetchWithTimeout";

/**
 * SSRF guard for every outbound request the proxy routes make.
 *
 * Policy (default): only http/https, no embedded credentials, and the target
 * must not be — or resolve to — a loopback / private / link-local /
 * cloud-metadata / reserved address. Redirects are followed manually so
 * every hop is re-validated and credential headers are stripped when the
 * origin changes or the scheme downgrades.
 *
 * Escape hatches, both explicit and off by default:
 * - `ALLOW_PRIVATE_UPSTREAM=1` (server environment) lets a self-hoster point
 *   a custom endpoint at a LAN/local model server (e.g. Ollama on
 *   localhost). It disables the address checks for user-supplied URLs, so
 *   only enable it on a deployment strangers cannot reach.
 * - `privateHostAllowlist` names specific hosts the *operator* configured
 *   (e.g. a self-hosted NetEase-compatible API on the same machine). User
 *   input never populates it; a redirect away from an allowlisted host is
 *   validated normally.
 *
 * DNS note: hostnames are resolved and *every* A/AAAA answer must be
 * public, which blunts DNS-rebinding to internal addresses. It is
 * best-effort — the subsequent fetch resolves again — but combined with
 * per-hop redirect validation it closes the practical holes. When the
 * runtime has no DNS module (Cloudflare Workers), the literal checks still
 * apply and the platform itself refuses private-IP fetches.
 */

export class OutboundUrlError extends Error {
  readonly status = 400;
  readonly code = "outbound_url_blocked";
  constructor(message: string) {
    super(message);
    this.name = "OutboundUrlError";
  }
}

export type OutboundDnsResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface OutboundGuardOptions {
  /** Allow private/loopback targets. Defaults to the ALLOW_PRIVATE_UPSTREAM env switch. */
  allowPrivate?: boolean;
  /** Operator-configured hostnames exempt from the address checks. */
  privateHostAllowlist?: readonly string[];
  /** Injectable resolver (tests). */
  resolver?: OutboundDnsResolver;
  maxRedirects?: number;
}

let resolverOverrideForTests: OutboundDnsResolver | null = null;
/** Test seam: stub DNS so fixtures with unresolvable hostnames stay hermetic. */
export function setOutboundDnsResolverForTests(resolver: OutboundDnsResolver | null): void {
  resolverOverrideForTests = resolver;
  dnsCache.clear();
}

const envFlag = (name: string): boolean => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  return value === "1" || value?.toLowerCase() === "true";
};

export const privateUpstreamAllowedByEnv = (): boolean => envFlag("ALLOW_PRIVATE_UPSTREAM");

// ---------------------------------------------------------------- IP checks

const parseIpv4 = (value: string): number[] | null => {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : null;
};

const ipv4In = (octets: number[], base: number[], prefix: number): boolean => {
  const toInt = (parts: number[]) => ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (toInt(octets) & mask) === (toInt(base) & mask);
};

/** [network, prefix, dnsResolvedExempt] — see the 198.18 note below. */
const BLOCKED_IPV4: ReadonlyArray<readonly [number[], number, boolean?]> = [
  [[0, 0, 0, 0], 8],          // "this network", includes 0.0.0.0
  [[10, 0, 0, 0], 8],         // private
  [[100, 64, 0, 0], 10],      // CGNAT shared address space (incl. Tailscale)
  [[127, 0, 0, 0], 8],        // loopback
  [[169, 254, 0, 0], 16],     // link-local, includes cloud metadata 169.254.169.254
  [[172, 16, 0, 0], 12],      // private
  [[192, 0, 0, 0], 24],       // IETF special registry (incl. NAT64 DNS64 well-known)
  [[192, 0, 2, 0], 24],       // TEST-NET-1 documentation
  [[192, 31, 196, 0], 24],    // AS112
  [[192, 52, 193, 0], 24],    // AMT
  [[192, 88, 99, 0], 24],     // deprecated 6to4 relay anycast
  [[192, 168, 0, 0], 16],     // private
  // Benchmarking. Exempt when it appears as a *DNS answer*: fake-ip proxy
  // clients (Clash etc., common for self-hosters reaching third-party API
  // relays) answer every lookup from 198.18.0.0/15 and intercept the
  // connection themselves, so the answer is not the real destination.
  // A literal 198.18.x URL host stays blocked.
  [[198, 18, 0, 0], 15, true],
  [[198, 51, 100, 0], 24],    // TEST-NET-2 documentation
  [[203, 0, 113, 0], 24],     // TEST-NET-3 documentation
  [[224, 0, 0, 0], 4],        // multicast
  [[240, 0, 0, 0], 4],        // reserved, includes 255.255.255.255
];

const isBlockedIpv4 = (octets: number[], dnsResolved: boolean): boolean =>
  BLOCKED_IPV4.some(([base, prefix, dnsExempt]) => !(dnsResolved && dnsExempt) && ipv4In(octets, base, prefix));

/** Expand an IPv6 literal to eight 16-bit groups, or null if unparseable. */
const parseIpv6 = (value: string): number[] | null => {
  let rest = value.toLowerCase();
  const zoneIndex = rest.indexOf("%");
  if (zoneIndex >= 0) rest = rest.slice(0, zoneIndex); // zone ids never make a public target
  // Embedded dotted IPv4 tail, e.g. ::ffff:127.0.0.1
  const lastColon = rest.lastIndexOf(":");
  if (lastColon >= 0 && rest.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(rest.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    rest = `${rest.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (!half) return [];
    const groups = half.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
    return groups.every((group) => Number.isInteger(group)) ? groups : null;
  };
  const head = parseHalf(halves[0]);
  const tail = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
};

const embeddedIpv4 = (groups: number[], offset: number): number[] => [
  groups[offset] >> 8, groups[offset] & 0xff, groups[offset + 1] >> 8, groups[offset + 1] & 0xff,
];

const isBlockedIpv6 = (groups: number[], dnsResolved: boolean): boolean => {
  const [g0, g1] = groups;
  if (groups.every((group) => group === 0)) return true;                    // :: unspecified
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1 loopback
  if ((g0 & 0xfe00) === 0xfc00) return true;                                 // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true;                                 // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return true;                                 // ff00::/8 multicast
  if (g0 === 0x0100 && (g1 & 0xffc0) === 0) return true;                     // 100::/64 discard-only
  if (g0 === 0x2001 && g1 === 0x0db8) return true;                           // documentation
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return true;                // ORCHIDv2 / Drone ID space
  if (g0 === 0x2001 && (g1 === 0x0002 || g1 === 0x0003 || g1 === 0x0004)) return true; // benchmarking/AMT/AS112
  if (g0 === 0x5f00) return true;                                            // SRv6 SIDs
  // Translation/transition forms that embed an IPv4 destination: judge the
  // embedded address, so ::ffff:7f00:1 or a NAT64/6to4/Teredo spelling of
  // 169.254.169.254 cannot slip past.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isBlockedIpv4(embeddedIpv4(groups, 6), dnsResolved);             // IPv4-mapped
  }
  if (groups.slice(0, 6).every((group) => group === 0)) {
    return isBlockedIpv4(embeddedIpv4(groups, 6), dnsResolved);             // deprecated IPv4-compatible
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    return isBlockedIpv4(embeddedIpv4(groups, 6), dnsResolved);             // NAT64 well-known/local-use
  }
  if (g0 === 0x2002) return isBlockedIpv4(embeddedIpv4(groups, 1), dnsResolved); // 6to4
  if (g0 === 0x2001 && g1 === 0x0000) return true;                           // Teredo: server+client v4 embedded, never a legit API host
  return false;
};

/** True when the address must never be an outbound target. Unparseable input is blocked. */
export function isBlockedIpAddress(address: string, options: { dnsResolved?: boolean } = {}): boolean {
  const value = address.trim().replace(/^\[|\]$/g, "");
  const dnsResolved = options.dnsResolved === true;
  const v4 = parseIpv4(value);
  if (v4) return isBlockedIpv4(v4, dnsResolved);
  const v6 = parseIpv6(value);
  if (v6) return isBlockedIpv6(v6, dnsResolved);
  return true;
}

const isIpLiteral = (hostname: string): boolean =>
  parseIpv4(hostname) !== null || hostname.includes(":");

const normalizeHostname = (hostname: string): string =>
  hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();

const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

// ------------------------------------------------------------------ DNS check

const DNS_CACHE_TTL_MS = 30_000;
const dnsCache = new Map<string, { expiresAt: number; addresses: Array<{ address: string; family: number }> }>();

async function defaultResolver(hostname: string): Promise<Array<{ address: string; family: number }> | null> {
  let dns: typeof import("node:dns/promises");
  try {
    dns = await import("node:dns/promises");
  } catch {
    return null; // runtime without DNS (Workers): literal checks + platform fetch policy still apply
  }
  if (typeof dns.lookup !== "function") return null;
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.addresses;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("dns lookup timed out")), 5_000);
      }),
    ]);
    if (dnsCache.size > 512) dnsCache.clear();
    dnsCache.set(hostname, { expiresAt: Date.now() + DNS_CACHE_TTL_MS, addresses });
    return addresses;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- validation

export async function assertOutboundUrlAllowed(
  input: string | URL,
  options: OutboundGuardOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    throw new OutboundUrlError("接口地址无效，请填写完整的 http(s) 地址。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OutboundUrlError("接口地址只允许 http 或 https。");
  }
  if (url.username || url.password) {
    throw new OutboundUrlError("接口地址不能包含用户名或密码。");
  }
  const hostname = normalizeHostname(url.hostname);
  if (!hostname) throw new OutboundUrlError("接口地址缺少主机名。");

  const allowPrivate = options.allowPrivate ?? privateUpstreamAllowedByEnv();
  if (allowPrivate) return url;
  const allowlist = new Set((options.privateHostAllowlist || []).map(normalizeHostname));
  if (allowlist.has(hostname)) return url;

  const blocked = () => new OutboundUrlError(
    "接口地址指向了内网或保留地址，已被拦截。如需连接本机或局域网模型服务，请由管理员开启 ALLOW_PRIVATE_UPSTREAM。",
  );

  if (hostname === "localhost" || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw blocked();
  }
  if (isIpLiteral(hostname)) {
    if (isBlockedIpAddress(hostname)) throw blocked();
    return url;
  }
  if (!hostname.includes(".")) {
    // Single-label names resolve through search domains / mDNS to LAN hosts.
    throw blocked();
  }

  const resolver = options.resolver || resolverOverrideForTests;
  let addresses: Array<{ address: string; family: number }> | null;
  try {
    addresses = resolver ? await resolver(hostname) : await defaultResolver(hostname);
  } catch {
    throw new OutboundUrlError("接口域名解析失败，请检查接口地址。");
  }
  if (addresses === null) return url; // no DNS in this runtime; see header note
  if (!addresses.length) throw new OutboundUrlError("接口域名解析失败，请检查接口地址。");
  if (addresses.some(({ address }) => isBlockedIpAddress(address, { dnsResolved: true }))) {
    throw blocked();
  }
  return url;
}

// -------------------------------------------------------------------- fetch

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADER = /^(?:authorization|cookie|proxy-authorization)$|api[-_]?key|session|token|secret/iu;

export interface GuardedFetchOptions extends OutboundGuardOptions {
  /** Caller-supplied transport. When set, DNS checks are skipped (the
   *  caller controls resolution — test doubles, platform fetch); literal
   *  address, scheme and redirect validation still apply. */
  fetchImpl?: typeof fetch;
  /** Overall deadline across redirect hops. */
  timeoutMs?: number;
}

export async function guardedFetch(
  input: string | URL,
  init: RequestInit = {},
  options: GuardedFetchOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl;
  const resolver = options.resolver || (fetchImpl ? async () => null : undefined);
  const guardOptions: OutboundGuardOptions = { ...options, ...(resolver ? { resolver: resolver as OutboundDnsResolver } : {}) };
  const maxRedirects = options.maxRedirects ?? 5;
  const deadline = options.timeoutMs !== undefined ? Date.now() + Math.max(1, options.timeoutMs) : undefined;

  let url = await assertOutboundUrlAllowed(input, guardOptions);
  let method = (init.method || "GET").toUpperCase();
  let methodExplicit = init.method !== undefined;
  let body = init.body;
  // Pass the caller's headers through untouched on the first hop; only a
  // redirect that needs stripping/rewrite materializes a Headers copy.
  let headersInit: HeadersInit | undefined = init.headers;

  for (let hop = 0; ; hop += 1) {
    const requestInit: RequestInit = { ...init, headers: headersInit, redirect: "manual" };
    if (methodExplicit) requestInit.method = method;
    else delete requestInit.method;
    if (body === undefined || body === null) delete requestInit.body;
    else requestInit.body = body;

    let response: Response;
    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ApiRequestError("timeout", `Request timed out after ${options.timeoutMs}ms.`, { timeoutMs: options.timeoutMs });
      response = await fetchWithTimeout(url, requestInit, remaining, fetchImpl);
    } else if (fetchImpl) {
      response = await fetchImpl(url, requestInit);
    } else {
      response = await fetch(url, requestInit);
    }

    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
    if (!location) return response;
    await response.body?.cancel().catch(() => undefined);
    if (hop >= maxRedirects) {
      throw new OutboundUrlError("接口重定向次数过多，已停止请求。");
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new OutboundUrlError("接口返回了无效的重定向地址。");
    }
    await assertOutboundUrlAllowed(next, guardOptions);

    const crossOrigin = next.origin !== url.origin;
    const downgrade = url.protocol === "https:" && next.protocol === "http:";
    const headers = new Headers(headersInit);
    if (crossOrigin || downgrade) {
      for (const name of [...headers.keys()]) {
        if (SENSITIVE_HEADER.test(name)) headers.delete(name);
      }
    }
    const rewriteToGet = response.status === 303
      ? method !== "HEAD"
      : (response.status === 301 || response.status === 302) && method === "POST";
    if (rewriteToGet) {
      method = "GET";
      methodExplicit = true;
      body = undefined;
      for (const name of [...headers.keys()]) {
        if (/^content-/iu.test(name)) headers.delete(name);
      }
    } else if (body !== undefined && body !== null && typeof body === "object" && "getReader" in (body as object)) {
      throw new OutboundUrlError("接口发生重定向，但请求内容无法重发。");
    }
    headersInit = headers;
    url = next;
  }
}

/** guardedFetch with the shared API timeout semantics. */
export async function guardedFetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number,
  options: GuardedFetchOptions = {},
): Promise<Response> {
  return guardedFetch(input, init, { ...options, timeoutMs });
}
