/**
 * Outbound URL & SSRF safety guards for untrusted manuscript/citation URLs.
 *
 * Unconditionally blocks non-HTTP(S) schemes (e.g. `data:`, `file:`), loopback,
 * RFC1918 private networks, link-local / cloud metadata endpoints, CGNAT, ULA,
 * and IPv4-mapped IPv6 addresses. On real network fetches, also resolves DNS
 * and validates every redirect hop manually (`redirect: "manual"`).
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const NATIVE_FETCH = globalThis.fetch;
const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function expandIpv6ToWords(raw: string): number[] | null {
  let ip = raw.toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1) into two hex 16-bit words
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = ip.slice(lastColon + 1);
    const octets = v4.split(".").map((s) => Number(s));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const tokens = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (tokens.length !== 8) return null;

  const words: number[] = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    words.push(parseInt(token, 16));
  }
  return words;
}

function wordsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const version = isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) {
    const g = expandIpv6ToWords(ip);
    if (!g) return true;
    const allZero = g.every((w) => w === 0);
    if (allZero) return true; // ::
    const firstSixZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (firstSixZero && g[6] === 0 && g[7] === 1) return true; // ::1 loopback
    if (firstSixZero && (g[6] !== 0 || g[7] > 1)) {
      return isPrivateOrReservedIpv4(wordsToIpv4(g[6], g[7])); // IPv4-compatible ::w.x.y.z
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4(wordsToIpv4(g[6], g[7])); // ::ffff:0:0/96 IPv4-mapped
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateOrReservedIpv4(wordsToIpv4(g[6], g[7])); // 64:ff9b::/96 NAT64
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4(wordsToIpv4(g[1], g[2])); // 2002::/16 6to4
    }
    if (g[0] === 0x2001 && g[1] === 0) return true; // 2001::/32 Teredo
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

function validateUrlStatic(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked non-HTTP(S) URL scheme: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) {
    throw new Error("URL hostname is empty.");
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new Error(`Blocked private/local hostname: ${hostname}`);
  }
  const unbracketed = hostname.replace(/^\[|\]$/g, "");
  if (isIP(unbracketed) !== 0) {
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new Error(`Blocked private/reserved IP address: ${unbracketed}`);
    }
  }
  return parsed;
}

/** Synchronous static check: allows only public `http:`/`https:` URLs (no private IPs or local hostnames). */
export function isSafePublicHttpUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false;
  try {
    validateUrlStatic(rawUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate that a URL uses `http:`/`https:` and does not point to a private,
 * loopback, link-local, or local hostname/IP (including resolved DNS records
 * when `resolveDns` is enabled).
 */
export async function assertSafePublicHttpUrl(
  rawUrl: string,
  options: { resolveDns?: boolean } = {}
): Promise<URL> {
  const parsed = validateUrlStatic(rawUrl);
  const unbracketed = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (options.resolveDns !== false && isIP(unbracketed) === 0) {
    const records = await lookup(unbracketed, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      throw new Error(`DNS resolution returned no records for ${unbracketed}`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(`Blocked URL resolving to private/reserved IP (${rec.address})`);
      }
    }
  }
  return parsed;
}

/** Safely cancel/release an unconsumed fetch response body to prevent socket/buffer leaks. */
export async function cancelResponseBody(res: Response | null | undefined): Promise<void> {
  try {
    if (res?.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {
    // Ignore already-closed or errored streams
  }
}

export interface SafeFetchOptions extends Omit<RequestInit, "redirect"> {
  maxRedirects?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  resolveDns?: boolean;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch an untrusted URL safely: validates every hop against SSRF rules using
 * `redirect: "manual"` and bounded redirect count. Skips live DNS lookup when
 * a custom/mocked `fetch` implementation is active (so offline tests work).
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<Response> {
  const {
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    timeoutMs,
    fetchFn,
    resolveDns,
    signal: callerSignal,
    ...restInit
  } = options;

  const fetchImpl = fetchFn ?? globalThis.fetch;
  const isMockedFetch = Boolean(fetchFn) || globalThis.fetch !== NATIVE_FETCH;
  const shouldResolveDns = resolveDns ?? !isMockedFetch;

  const safeTimeout =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : undefined;
  const signal =
    callerSignal ?? (safeTimeout !== undefined ? AbortSignal.timeout(safeTimeout) : undefined);

  let currentUrl = (
    await assertSafePublicHttpUrl(rawUrl, { resolveDns: shouldResolveDns })
  ).href;
  let method = (restInit.method || "GET").toUpperCase();
  let body = restInit.body;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetchImpl(currentUrl, {
      ...restInit,
      method,
      body,
      redirect: "manual",
      signal,
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) {
      return response;
    }
    await cancelResponseBody(response);

    if (hop === maxRedirects) {
      throw new Error(`Too many redirects (>${maxRedirects}) fetching ${rawUrl}`);
    }

    let nextHref: string;
    try {
      nextHref = new URL(location, currentUrl).href;
    } catch {
      throw new Error(`Invalid redirect target: ${location}`);
    }
    currentUrl = (
      await assertSafePublicHttpUrl(nextHref, { resolveDns: shouldResolveDns })
    ).href;

    if (response.status === 303 && method !== "GET" && method !== "HEAD") {
      method = "GET";
      body = undefined;
    }
  }

  throw new Error(`Too many redirects fetching ${rawUrl}`);
}
