import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./security/project.js";
import { getHeaderValue } from "./security/headers.js";

export const SESSION_COOKIE_NAME = "aom_cc";
export const CSRF_HEADER_NAME = "x-maestro-csrf";
export const BOOTSTRAP_CODE_RE = /^[A-Z2-7]{26}$/;

const DEFAULT_BOOTSTRAP_TTL_MS = 300_000;
const DEFAULT_SESSION_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  return out;
}

export function generateBootstrapCode(): string {
  return encodeBase32(crypto.randomBytes(16));
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function hmacHex(key: Buffer, input: string): string {
  return crypto.createHmac("sha256", key).update(input).digest("hex");
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export function parseCookieHeader(header: string | string[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  const raw = Array.isArray(header) ? header.join("; ") : header;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || /[\s\x00-\x1f\x7f,"]/.test(name)) continue;
    if (/[\x00-\x1f\x7f,]/.test(value) || value.length > 512) continue;
    if (!out.has(name)) out.set(name, value.replace(/^"|"$/g, ""));
  }
  return out;
}

export interface AuthSession {
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
}

interface StoredSession {
  tokenHash: Buffer;
  csrfHash: Buffer;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface AuthOptions {
  bootstrapTtlMs?: number;
  sessionIdleTtlMs?: number;
  maxFailedAttempts?: number;
  now?: () => number;
  serverKey?: Buffer | string;
}

export interface ExchangeResult {
  token: string;
  csrfToken: string;
  cookieHeader: string;
}

export class ControlCenterAuth {
  readonly #serverKey: Buffer;
  readonly #now: () => number;
  readonly #bootstrapTtlMs: number;
  readonly #sessionIdleTtlMs: number;
  readonly #maxFailedAttempts: number;
  #bootstrapHashHex: string | null = null;
  #bootstrapExpiresAt = 0;
  #bootstrapConsumed = false;
  #failedAttempts = 0;
  #lockedOut = false;
  readonly #sessions = new Map<string, StoredSession>();

  constructor(opts: AuthOptions = {}) {
    this.#serverKey =
      opts.serverKey !== undefined
        ? Buffer.isBuffer(opts.serverKey)
          ? Buffer.from(opts.serverKey)
          : Buffer.from(String(opts.serverKey), "utf8")
        : crypto.randomBytes(32);
    this.#now = opts.now ?? (() => Date.now());
    this.#bootstrapTtlMs = Math.max(1, opts.bootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS);
    this.#sessionIdleTtlMs = Math.max(1, opts.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS);
    this.#maxFailedAttempts = Math.max(1, opts.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS);
  }

  /** Generates a fresh code; only its HMAC is retained. Lockout is never reset by re-issuing. */
  issueBootstrapCode(): string {
    const code = generateBootstrapCode();
    this.#bootstrapHashHex = hmacHex(this.#serverKey, code);
    this.#bootstrapExpiresAt = this.#now() + this.#bootstrapTtlMs;
    this.#bootstrapConsumed = false;
    return code;
  }

  isLockedOut(): boolean {
    return this.#lockedOut;
  }

  failedAttemptCount(): number {
    return this.#failedAttempts;
  }

  #recordFailure(): void {
    this.#failedAttempts += 1;
    if (this.#failedAttempts >= this.#maxFailedAttempts) {
      this.#lockedOut = true;
      this.#bootstrapHashHex = null;
    }
  }

  exchangeBootstrapCode(code: unknown): ExchangeResult {
    if (this.#lockedOut) throw new ApiError("unauthorized", "Bootstrap exchange locked out");
    const fail = (message: string): never => {
      this.#recordFailure();
      throw new ApiError("unauthorized", message);
    };
    if (typeof code !== "string") return fail("Invalid bootstrap code");
    const normalized = code.trim().toUpperCase();
    if (!BOOTSTRAP_CODE_RE.test(normalized)) return fail("Invalid bootstrap code");
    if (!this.#bootstrapHashHex || this.#bootstrapConsumed) return fail("Invalid bootstrap code");
    if (this.#now() > this.#bootstrapExpiresAt) return fail("Bootstrap code expired");
    const candidate = Buffer.from(hmacHex(this.#serverKey, normalized), "hex");
    const expected = Buffer.from(this.#bootstrapHashHex, "hex");
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
      return fail("Invalid bootstrap code");
    }
    this.#bootstrapConsumed = true;
    this.#bootstrapHashHex = null;
    return this.#createSession();
  }

  #createSession(): ExchangeResult {
    this.#pruneExpiredSessions();
    const token = crypto.randomBytes(32).toString("base64url");
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    const tokenHashHex = sha256Hex(token);
    const now = this.#now();
    this.#sessions.set(tokenHashHex, {
      tokenHash: Buffer.from(tokenHashHex, "hex"),
      csrfHash: Buffer.from(sha256Hex(csrfToken), "hex"),
      csrfToken,
      createdAt: now,
      lastSeenAt: now,
    });
    return { token, csrfToken, cookieHeader: sessionCookieHeader(token) };
  }

  createSession(): ExchangeResult {
    return this.#createSession();
  }

  #pruneExpiredSessions(): void {
    const now = this.#now();
    for (const [key, session] of this.#sessions) {
      if (now - session.lastSeenAt > this.#sessionIdleTtlMs) this.#sessions.delete(key);
    }
  }

  sessionCount(): number {
    this.#pruneExpiredSessions();
    return this.#sessions.size;
  }

  /** Cookie-only authentication. Query parameters are deliberately never consulted. */
  authenticateRequest(req: Pick<IncomingMessage, "headers">): AuthSession | null {
    const cookies = parseCookieHeader(getHeaderValue(req.headers, "cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token || token.length < 20 || token.length > 200 || /[\s\x00-\x1f\x7f,]/.test(token)) return null;
    const hashHex = sha256Hex(token);
    const stored = this.#sessions.get(hashHex);
    if (!stored) return null;
    const candidate = Buffer.from(hashHex, "hex");
    if (candidate.length !== stored.tokenHash.length || !crypto.timingSafeEqual(candidate, stored.tokenHash)) {
      return null;
    }
    const now = this.#now();
    if (now - stored.lastSeenAt > this.#sessionIdleTtlMs) {
      this.#sessions.delete(hashHex);
      return null;
    }
    stored.lastSeenAt = now;
    return { csrfToken: stored.csrfToken, createdAt: stored.createdAt, lastSeenAt: now };
  }

  verifyCsrfHeader(req: Pick<IncomingMessage, "headers">, session?: AuthSession | null): boolean {
    const header = getHeaderValue(req.headers, CSRF_HEADER_NAME);
    if (typeof header !== "string" || !header) return false;
    const expectedToken = session?.csrfToken;
    if (!expectedToken) return header === "1";
    if (header === "1") return false;
    const candidate = Buffer.from(sha256Hex(header), "hex");
    const expected = Buffer.from(sha256Hex(expectedToken), "hex");
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  }

  requiresCsrfHeaderOne(req: Pick<IncomingMessage, "headers">): boolean {
    return getHeaderValue(req.headers, CSRF_HEADER_NAME) === "1";
  }

  revokeRequest(req: Pick<IncomingMessage, "headers">): boolean {
    const cookies = parseCookieHeader(getHeaderValue(req.headers, "cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token) return false;
    return this.#sessions.delete(sha256Hex(token));
  }

  revokeByToken(token: string): boolean {
    return this.#sessions.delete(sha256Hex(token));
  }
}

export const AuthStore = ControlCenterAuth;

export function createControlCenterAuth(opts: AuthOptions = {}): ControlCenterAuth {
  return new ControlCenterAuth(opts);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new ApiError("validation", "Request body too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) throw new ApiError("validation", "JSON body required");
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError("validation", "Invalid JSON body");
  }
}

/** Handles `POST /api/auth/session`. Host/Origin middleware must run before this. */
export async function handleAuthExchange(req: IncomingMessage, res: ServerResponse, auth: ControlCenterAuth): Promise<void> {
  try {
    if (!auth.requiresCsrfHeaderOne(req)) {
      throw new ApiError("forbidden_origin", "Missing CSRF header");
    }
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError("validation", "JSON object body required");
    }
    // Tokens in query strings are never accepted; the code comes from the body only.
    const result = auth.exchangeBootstrapCode(body.code);
    res.setHeader("Set-Cookie", result.cookieHeader);
    sendJson(res, 200, { ok: true, csrfToken: result.csrfToken });
  } catch (err) {
    if (err instanceof ApiError) sendJson(res, err.status, err.toEnvelope());
    else sendJson(res, 500, new ApiError("internal", "Internal error").toEnvelope());
  }
}

/** Handles `DELETE /api/auth/session` (session + CSRF already checked by caller or here). */
export async function handleAuthDelete(req: IncomingMessage, res: ServerResponse, auth: ControlCenterAuth): Promise<void> {
  const session = auth.authenticateRequest(req);
  if (!session) {
    sendJson(res, 401, new ApiError("unauthorized", "Unauthorized").toEnvelope());
    return;
  }
  if (!auth.verifyCsrfHeader(req, session)) {
    sendJson(res, 403, new ApiError("forbidden_origin", "Missing CSRF header").toEnvelope());
    return;
  }
  auth.revokeRequest(req);
  res.setHeader("Set-Cookie", clearSessionCookieHeader());
  sendJson(res, 200, { ok: true });
}
