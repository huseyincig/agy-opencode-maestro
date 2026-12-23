import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyOpencodeServeProcess } from "../../opencode/process.js";
import { buildAuthHeaders, sanitizeAuthUsername } from "../../opencode/process-helpers.js";

export interface VerifiedServiceRegistration {
  url: string;
  password?: string;
  username?: string;
  pid?: number;
  startId?: string;
  version?: string;
}

export interface SafeServiceRegistration {
  url: string;
  pid?: number;
  startId?: string;
  version?: string;
}

export type VerifiedServiceStatus = "verified" | "unverified" | "unavailable";

export interface VerifiedServiceResult {
  status: VerifiedServiceStatus;
  reason?: string;
  registration: VerifiedServiceRegistration | null;
  canSendCredentials: boolean;
}

export interface ServiceReadOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  homedir?: string;
  currentUid?: number;
}

export interface ServiceFetchReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): Promise<unknown>;
  releaseLock?(): void;
}

export interface ServiceFetchResponse {
  status: number;
  text(): Promise<string>;
  body?: { getReader?: () => ServiceFetchReader } | null;
}

export type ServiceFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<ServiceFetchResponse>;

const MAX_SERVICE_JSON_BYTES = 64 * 1024;
const MAX_SERVICE_RESPONSE_BYTES = 1024 * 1024;

async function readResponseTextCapped(
  res: ServiceFetchResponse,
  maxBytes: number,
  truncate: boolean,
): Promise<string> {
  const body = res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const remaining = maxBytes - total;
        if (buf.length > remaining) {
          try { await reader.cancel?.(); } catch { /* ignore */ }
          if (!truncate) throw new Error("Service response too large");
          if (remaining > 0) { chunks.push(buf.subarray(0, remaining)); total += remaining; }
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (!truncate) throw new Error("Service response too large");
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
}

export function resolveServiceJsonPath(
  env: NodeJS.ProcessEnv = process.env,
  homeOverride?: string,
): string {
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, "opencode", "service.json");
  const home = homeOverride || env.HOME?.trim() || os.homedir();
  return path.join(home, ".local", "state", "opencode", "service.json");
}

function rawAuthority(raw: string): string | null {
  const match = /^http:\/\/([^/?#]+)/i.exec(raw.trim());
  return match?.[1] ?? null;
}

function isDecimalOrShortIpHost(host: string): boolean {
  // Reject 2130706433, 0x7f000001, 127.1 style hosts before URL normalization hides them.
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^\d+\.\d+$/.test(host) || /^\d+\.\d+\.\d+$/.test(host)) return true;
  return false;
}

/** Strict loopback URL validation; returns normalized base `http://host:port` or null. */
export function validateLoopbackServiceUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 512) return null;
  if (/[\s\x00-\x1f\x7f]/.test(raw)) return null;
  const authority = rawAuthority(raw);
  if (!authority || authority.includes("@") || authority.includes(",")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  const hostname = url.hostname.toLowerCase();
  if (hostname.endsWith(".")) return null;
  if (!["127.0.0.1", "::1", "[::1]", "localhost"].includes(hostname)) return null;
  // Raw authority host (strip port / brackets) for decimal-IP rejection.
  const rawHost = authority.startsWith("[")
    ? authority.slice(0, authority.indexOf("]") + 1)
    : authority.slice(0, authority.lastIndexOf(":") === -1 ? undefined : authority.lastIndexOf(":"));
  if (isDecimalOrShortIpHost(rawHost.toLowerCase())) return null;
  if (!url.port) return null;
  const port = Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const hostForBase = hostname === "::1" ? "[::1]" : hostname;
  return `http://${hostForBase}:${port}`;
}

export const validateServiceUrl = validateLoopbackServiceUrl;

function unavailable(reason: string): VerifiedServiceResult {
  return { status: "unavailable", reason, registration: null, canSendCredentials: false };
}

function withPassword(reg: VerifiedServiceRegistration, password: string | undefined): VerifiedServiceRegistration {
  if (password === undefined) return reg;
  // Non-enumerable: internal callers can read it, JSON.stringify / spreads never serialize it.
  Object.defineProperty(reg, "password", {
    value: password,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return reg;
}

export function toSafeServiceRegistration(
  reg: VerifiedServiceRegistration | null | undefined,
): SafeServiceRegistration | null {
  if (!reg) return null;
  return {
    url: reg.url,
    ...(reg.pid !== undefined ? { pid: reg.pid } : {}),
    ...(reg.startId !== undefined ? { startId: reg.startId } : {}),
    ...(reg.version !== undefined ? { version: reg.version } : {}),
  };
}

function parseRegistration(rawText: string, includePassword: boolean): VerifiedServiceRegistration | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const url = validateLoopbackServiceUrl(typeof rec.url === "string" ? rec.url : null);
  if (!url) return null;
  const pid =
    typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 1 ? rec.pid : undefined;
  const startIdRaw = typeof rec.startId === "string" ? rec.startId : typeof rec.pidStartTime === "string" ? rec.pidStartTime : undefined;
  const username = sanitizeAuthUsername(rec.username);
  const reg: VerifiedServiceRegistration = {
    url,
    ...(username ? { username } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(startIdRaw && startIdRaw.trim() ? { startId: startIdRaw } : {}),
    ...(typeof rec.version === "string" && rec.version.trim() ? { version: rec.version } : {}),
  };
  if (includePassword && typeof rec.password === "string" && rec.password.length > 0) {
    withPassword(reg, rec.password);
  }
  return reg;
}

function readWindowsRegistration(filePath: string): VerifiedServiceResult {
  const unverified = (registration: VerifiedServiceRegistration | null = null): VerifiedServiceResult =>
    ({ status: "unverified", reason: "windows_unverified", registration, canSendCredentials: false });
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return unverified();
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SERVICE_JSON_BYTES) return unverified();
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return unverified();
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SERVICE_JSON_BYTES) return unverified();
  const reg = parseRegistration(text, false);
  return unverified(reg);
}

/**
 * Tier 1: deterministic single-path, POSIX TOCTOU-closed `service.json` read.
 * On Windows the file is marked `unverified` and credentials are never sent.
 */
export function readVerifiedServiceRegistration(opts: ServiceReadOptions = {}): VerifiedServiceResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const filePath = resolveServiceJsonPath(env, opts.homedir);
  if (platform === "win32") return readWindowsRegistration(filePath);

  const dirPath = path.dirname(filePath);
  let dirStat: fs.Stats;
  let fileStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dirPath);
  } catch {
    return unavailable("not_found");
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return unavailable("symlink_rejected");
  try {
    fileStat = fs.lstatSync(filePath);
  } catch {
    return unavailable("not_found");
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return unavailable("symlink_rejected");

  const currentUid = opts.currentUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (currentUid !== undefined) {
    if (dirStat.uid !== currentUid || fileStat.uid !== currentUid) return unavailable("uid_rejected");
  }
  if ((dirStat.mode & 0o077) !== 0) return unavailable("mode_rejected");
  if ((fileStat.mode & 0o077) !== 0) return unavailable("mode_rejected");

  const nofollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
  } catch {
    return unavailable("open_rejected");
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return unavailable("not_regular_file");
    if (opened.ino !== fileStat.ino || opened.dev !== fileStat.dev || opened.uid !== fileStat.uid) {
      return unavailable("race_rejected");
    }
    if ((opened.mode & 0o077) !== 0) return unavailable("mode_rejected");
    if (opened.size > MAX_SERVICE_JSON_BYTES) return unavailable("too_large");
    const buf = Buffer.alloc(MAX_SERVICE_JSON_BYTES);
    let offset = 0;
    while (offset < MAX_SERVICE_JSON_BYTES) {
      const read = fs.readSync(fd, buf, offset, MAX_SERVICE_JSON_BYTES - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    const reg = parseRegistration(buf.subarray(0, offset).toString("utf8"), true);
    if (!reg) return unavailable("invalid_registration");
    return { status: "verified", registration: reg, canSendCredentials: reg.password !== undefined };
  } catch {
    return unavailable("read_rejected");
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // best effort
    }
  }
}

export function buildServiceAuthHeader(reg: VerifiedServiceRegistration | null | undefined): string | null {
  if (!reg?.password) return null;
  const headers = buildAuthHeaders(reg.password, undefined, reg.username);
  return headers.authorization ?? null;
}

export interface ServiceProbeResult {
  reachable: boolean;
  status: number | null;
  authenticated: boolean;
  sendCredentials: boolean;
  usable: boolean;
}

export interface ProbeOptions {
  fetchFn?: ServiceFetch;
  verifyProcess?: (pid: number, startId?: string) => boolean;
  timeoutMs?: number;
  platform?: string;
}

async function fetchInfo(
  baseUrl: string,
  fetchFn: ServiceFetch,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs));
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchFn(`${baseUrl}/api/info`, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal: controller.signal,
    });
    const text = await readResponseTextCapped(res, MAX_SERVICE_RESPONSE_BYTES, true);
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

/** Unauthenticated probe first; Basic Auth only on 401 + verified PID. */
export async function probeVerifiedService(
  reg: VerifiedServiceRegistration | null | undefined,
  opts: ProbeOptions = {},
): Promise<ServiceProbeResult> {
  const fetchFn: ServiceFetch = opts.fetchFn ?? (fetch as unknown as ServiceFetch);
  const verifyProcess = opts.verifyProcess ?? verifyOpencodeServeProcess;
  const timeoutMs = opts.timeoutMs ?? 2000;
  const platform = opts.platform ?? process.platform;
  if (!reg) return { reachable: false, status: null, authenticated: false, sendCredentials: false, usable: false };
  let first: { status: number; text: string };
  try {
    first = await fetchInfo(reg.url, fetchFn, {}, timeoutMs);
  } catch {
    return { reachable: false, status: null, authenticated: false, sendCredentials: false, usable: false };
  }
  if (first.status === 200) {
    return { reachable: true, status: 200, authenticated: false, sendCredentials: false, usable: true };
  }
  if (first.status !== 401) {
    return { reachable: true, status: first.status, authenticated: false, sendCredentials: false, usable: false };
  }
  const pidOk =
    platform !== "win32" &&
    reg.password !== undefined &&
    typeof reg.pid === "number" &&
    verifyProcess(reg.pid, reg.startId);
  if (!pidOk) {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: false, usable: false };
  }
  const authHeader = buildServiceAuthHeader(reg);
  if (!authHeader) {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: false, usable: false };
  }
  try {
    const second = await fetchInfo(reg.url, fetchFn, { authorization: authHeader }, timeoutMs);
    const usable = second.status === 200;
    return { reachable: true, status: second.status, authenticated: usable, sendCredentials: true, usable };
  } catch {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: true, usable: false };
  }
}

export async function fetchServiceJson(
  reg: VerifiedServiceRegistration,
  route: string,
  opts: { fetchFn?: ServiceFetch; sendCredentials?: boolean; timeoutMs?: number } = {},
): Promise<unknown> {
  if (!route.startsWith("/") || route.includes("..") || /[\s\x00-\x1f\x7f]/.test(route)) {
    throw new Error("Invalid service route");
  }
  const fetchFn: ServiceFetch = opts.fetchFn ?? (fetch as unknown as ServiceFetch);
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.sendCredentials) {
    const authHeader = buildServiceAuthHeader(reg);
    if (authHeader) headers.authorization = authHeader;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, opts.timeoutMs ?? 4000));
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchFn(`${reg.url}${route}`, { method: "GET", headers, signal: controller.signal });
    const text = await readResponseTextCapped(res, MAX_SERVICE_RESPONSE_BYTES, false);
    if (res.status < 200 || res.status >= 300) throw new Error(`Service request failed (${res.status})`);
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}
