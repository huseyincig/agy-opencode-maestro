import type { IncomingMessage, ServerResponse } from "node:http";

export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";

export const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;
export const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;

export interface HostValidationOptions {
  /** Extra exact `host:port` values, or bare hostnames allowed on any valid port. */
  allowHosts?: readonly string[];
}

export type HeaderValues = Record<string, string | string[] | undefined>;

function firstHeaderValue(headers: HeaderValues, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  return value;
}

export function getHeaderValue(headers: HeaderValues, name: string): string | undefined {
  return firstHeaderValue(headers, name);
}

export function headerFromRequest(req: IncomingMessage, name: string): string | undefined {
  return getHeaderValue(req.headers as HeaderValues, name);
}

function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number.parseInt(raw, 10);
  return port >= 1 && port <= 65535 ? port : null;
}

function splitHostPort(value: string): { host: string; port: number } | null {
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1 || value[close + 1] !== ":") return null;
    const port = parsePort(value.slice(close + 2));
    return port === null ? null : { host: value.slice(0, close + 1).toLowerCase(), port };
  }
  const colon = value.lastIndexOf(":");
  if (colon <= 0) return null;
  const port = parsePort(value.slice(colon + 1));
  return port === null ? null : { host: value.slice(0, colon).toLowerCase(), port };
}

function hasForbiddenHostChars(value: string): boolean {
  // Commas (multi-value), userinfo, whitespace/control, path/query/fragment, underscores in IP-ish hosts.
  return /[\s\x00-\x1f\x7f,@/\\?#[\]]/.test(value.replace(/^\[::1\]/, "")) || value.includes("..");
}

function isAllowedByAllowlist(hostValue: string, allowHosts: readonly string[] | undefined): boolean {
  if (!allowHosts || allowHosts.length === 0) return false;
  const parsed = splitHostPort(hostValue);
  if (!parsed || parsed.host.endsWith(".")) return false;
  const lower = hostValue.toLowerCase();
  for (const rawEntry of allowHosts) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || /[\s\x00-\x1f\x7f,@/\\?#]/.test(entry) || entry.endsWith(".")) continue;
    if (entry === lower) return true;
    // Bare hostname (no port) matches any syntactically valid port; bracketed IPv6 bare form too.
    const entryParsed = splitHostPort(entry);
    if (!entryParsed && parsed.host === entry) return true;
    if (entry.startsWith("[") && !entry.includes("]:") && parsed.host === entry) return true;
  }
  return false;
}

/**
 * Loopback Host validator for `ssh -L` topologies: the hostname is pinned to
 * loopback but any valid numeric port is accepted, because the client-facing
 * forwarded port differs from the listen port.
 */
export function isValidLoopbackHost(
  host: string | string[] | undefined,
  opts: HostValidationOptions = {},
): boolean {
  if (typeof host !== "string" || host.length === 0 || host.length > 128) return false;
  if (Array.isArray(host)) return false;
  const value = host.trim();
  if (value !== host || hasForbiddenHostChars(value)) return false;
  if (value.includes("@") || value.includes(",")) return false;
  const parsed = splitHostPort(value);
  if (!parsed || parsed.host.endsWith(".")) return false;
  if (LOOPBACK_HOST_RE.test(value)) return parsePort(value.slice(value.lastIndexOf(":") + 1)) !== null;
  // Reject decimal / hex / short-form IPs even if an allowlist might be tempted: only exact allowlist below.
  return isAllowedByAllowlist(value, opts.allowHosts);
}

export function isValidHostHeader(
  headers: HeaderValues,
  opts: HostValidationOptions = {},
): boolean {
  return isValidLoopbackHost(firstHeaderValue(headers, "host"), opts);
}

export function isValidLoopbackOrigin(
  origin: string | string[] | undefined,
  opts: HostValidationOptions = {},
): boolean {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 256) return false;
  const value = origin.trim();
  if (value !== origin || value === "null") return false;
  if (/[\s\x00-\x1f\x7f,@/\\?#]/.test(value.replace(/^http:\/\//i, "").replace(/:\d{1,5}$/, ""))) return false;
  if (!/^http:\/\//i.test(value)) return false;
  const authority = value.slice("http://".length);
  if (authority.includes("/") || authority.includes("@") || authority.includes(",")) return false;
  if (LOOPBACK_ORIGIN_RE.test(value)) {
    return parsePort(authority.slice(authority.lastIndexOf(":") + 1)) !== null;
  }
  // Allowlist entries may be full origins or bare hosts.
  if (opts.allowHosts?.some((e) => e.trim().toLowerCase() === value.toLowerCase())) {
    return splitHostPort(authority) !== null;
  }
  return isAllowedByAllowlist(authority, opts.allowHosts);
}

export function isSecFetchSiteAllowed(headers: HeaderValues): boolean {
  const site = firstHeaderValue(headers, "sec-fetch-site");
  return site === undefined || site.toLowerCase() === "same-origin";
}

export interface RequestOriginResult {
  ok: boolean;
  code: "forbidden_host" | "forbidden_origin";
  message: string;
}

export function validateRequestHost(
  headers: HeaderValues,
  opts: HostValidationOptions = {},
): boolean {
  return isValidHostHeader(headers, opts);
}

export function validateRequestOrigin(
  headers: HeaderValues,
  method: string,
  opts: HostValidationOptions = {},
): RequestOriginResult {
  if (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") {
    return { ok: true, code: "forbidden_origin", message: "Origin not required for GET" };
  }
  const origin = firstHeaderValue(headers, "origin");
  if (!isValidLoopbackOrigin(origin, opts) || !isSecFetchSiteAllowed(headers)) {
    return { ok: false, code: "forbidden_origin", message: "Forbidden Origin" };
  }
  return { ok: true, code: "forbidden_origin", message: "Origin accepted" };
}

export function securityHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
}

export function applySecurityHeaders(
  res: ServerResponse,
  opts: { cacheControl?: string | null } = {},
): void {
  for (const [name, value] of Object.entries(securityHeaders())) res.setHeader(name, value);
  if (opts.cacheControl === null) res.removeHeader("Cache-Control");
  else if (opts.cacheControl) res.setHeader("Cache-Control", opts.cacheControl);
  // Never emit CORS origin headers: this server is same-origin loopback only.
  if (typeof res.removeHeader === "function") res.removeHeader("Access-Control-Allow-Origin");
}
