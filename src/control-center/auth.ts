import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./security/project.js";
import { getHeaderValue } from "./security/headers.js";
import { loadSessionRecords, saveSessionRecords } from "./auth-store.js";

export const SESSION_COOKIE_NAME = "aom_cc";
export const CSRF_HEADER_NAME = "x-maestro-csrf";
export const BOOTSTRAP_CODE_RE = /^[A-Z2-7]{26}$/;

const DEFAULT_BOOTSTRAP_TTL_MS = 300_000;
const DEFAULT_SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const MAX_BOOTSTRAP_POOL = 8;
const REISSUE_WINDOW_MS = 30_000;
const NONCE_TTL_MS = 60_000;
const MAX_NONCES = 1024;
const BASE_LOCKOUT_MS = 30_000;
const MAX_LOCKOUT_MS = 15 * 60 * 1000;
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

export function generateBootstrapCode(): string { return encodeBase32(crypto.randomBytes(16)); }
export function generateReissueSecret(): string { return crypto.randomBytes(32).toString("hex"); }

function sha256Hex(input: string): string { return crypto.createHash("sha256").update(input).digest("hex"); }
function hmacHex(key: Buffer, input: string): string { return crypto.createHmac("sha256", key).update(input).digest("hex"); }

function normalizeReissueSecret(input: string | Buffer): Buffer {
  if (Buffer.isBuffer(input)) return Buffer.from(input);
  const text = String(input).trim();
  return /^[0-9a-fA-F]+$/.test(text) && text.length >= 32 && text.length % 2 === 0
    ? Buffer.from(text, "hex")
    : Buffer.from(text, "utf8");
}

export function sessionCookieHeader(token: string, maxAgeSec = Math.floor(DEFAULT_SESSION_IDLE_TTL_MS / 1000)): string {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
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
  sessionId: string;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
}

interface StoredSession {
  sessionId: string;
  tokenHash: Buffer;
  csrfHash: Buffer;
  csrfToken: string;
  createdAt: number;
  lastSeenAt: number;
  flushedAt: number;
}

export interface AuthOptions {
  /** Persist hashed sessions here so they survive restarts. */
  sessionStorePath?: string;
  bootstrapTtlMs?: number;
  sessionIdleTtlMs?: number;
  /** Hard cap from sign-in that activity cannot extend. */
  sessionAbsoluteTtlMs?: number;
  maxFailedAttempts?: number;
  now?: () => number;
  serverKey?: Buffer | string;
  reissueSecret?: string | Buffer | null;
}

export interface ExchangeResult {
  token: string;
  csrfToken: string;
  cookieHeader: string;
  sessionId: string;
}

export class ControlCenterAuth {
  readonly #serverKey: Buffer;
  readonly #now: () => number;
  readonly #bootstrapTtlMs: number;
  readonly #sessionIdleTtlMs: number;
  readonly #sessionAbsoluteTtlMs: number;
  readonly #maxFailedAttempts: number;
  #bootstrapPool: Array<{ hashHex: string; expiresAt: number }> = [];
  #failedAttempts = 0;
  #lockoutCount = 0;
  #lockedUntil: number | null = null;
  #reissueSecret: Buffer | null = null;
  readonly #nonces = new Map<string, number>();
  readonly #sessionListeners = new Map<string, Set<(sessionId: string) => void>>();
  readonly #sessions = new Map<string, StoredSession>();
  readonly #sessionStorePath: string | null;

  constructor(opts: AuthOptions = {}) {
    const key = opts.serverKey;
    // Buffers are copied so later caller mutation cannot change the key.
    this.#serverKey = key === undefined ? crypto.randomBytes(32) : Buffer.isBuffer(key) ? Buffer.from(key) : Buffer.from(String(key), "utf8");
    this.#now = opts.now ?? (() => Date.now());
    this.#bootstrapTtlMs = Math.max(1, opts.bootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS);
    this.#sessionIdleTtlMs = Math.max(1, opts.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS);
    this.#sessionAbsoluteTtlMs = Math.max(1, opts.sessionAbsoluteTtlMs ?? Math.max(this.#sessionIdleTtlMs, DEFAULT_SESSION_IDLE_TTL_MS));
    this.#maxFailedAttempts = Math.max(1, opts.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS);
    this.#reissueSecret = opts.reissueSecret ? normalizeReissueSecret(opts.reissueSecret) : null;
    this.#sessionStorePath = opts.sessionStorePath || null;
    this.#hydrateSessions();
  }

  #hydrateSessions(): void {
    if (!this.#sessionStorePath) return;
    const now = this.#now();
    for (const record of loadSessionRecords(this.#sessionStorePath)) {
      // Future timestamps must not extend either expiry window.
      const lastSeenAt = Math.min(record.lastSeenAt, now);
      const createdAt = Math.min(record.createdAt, lastSeenAt);
      if (this.#expired({ createdAt, lastSeenAt }, now)) continue;
      this.#sessions.set(record.tokenHashHex, {
        sessionId: record.sessionId,
        tokenHash: Buffer.from(record.tokenHashHex, "hex"),
        csrfHash: Buffer.from(record.csrfHashHex, "hex"),
        csrfToken: "",
        createdAt,
        lastSeenAt,
        flushedAt: lastSeenAt,
      });
    }
  }

  #persistSessions(): void {
    if (!this.#sessionStorePath) return;
    const records = [...this.#sessions].map(([tokenHashHex, stored]) => {
      stored.flushedAt = stored.lastSeenAt;
      const { sessionId, createdAt, lastSeenAt } = stored;
      return { sessionId, tokenHashHex, csrfHashHex: stored.csrfHash.toString("hex"), createdAt, lastSeenAt };
    });
    const now = this.#now();
    saveSessionRecords(this.#sessionStorePath, records.filter((r) => !this.#expired(r, now)), now - this.#sessionIdleTtlMs);
  }

  #expired({ createdAt, lastSeenAt }: { createdAt: number; lastSeenAt: number }, now: number): boolean {
    return now - lastSeenAt > this.#sessionIdleTtlMs || now - createdAt > this.#sessionAbsoluteTtlMs;
  }

  #touchSession(stored: StoredSession, now: number): void {
    stored.lastSeenAt = now;
    if (now - stored.flushedAt >= SESSION_FLUSH_INTERVAL_MS) this.#persistSessions();
  }

  hasReissueSecret(): boolean { return this.#reissueSecret !== null && this.#reissueSecret.length > 0; }

  configureReissueSecret(secret: string | Buffer | null): void {
    this.#reissueSecret = secret ? normalizeReissueSecret(secret) : null;
    this.#nonces.clear();
  }

  getBootstrapTtlMs(): number { return this.#bootstrapTtlMs; }

  #pruneBootstrap(): void { this.#bootstrapPool = this.#bootstrapPool.filter((e) => this.#now() <= e.expiresAt); }

  /** Generates a fresh code into the bounded pool; only its HMAC is retained. Lockout is never reset by re-issuing. */
  issueBootstrapCode(): string {
    const code = generateBootstrapCode();
    this.#pruneBootstrap();
    this.#bootstrapPool.push({ hashHex: hmacHex(this.#serverKey, code), expiresAt: this.#now() + this.#bootstrapTtlMs });
    while (this.#bootstrapPool.length > MAX_BOOTSTRAP_POOL) this.#bootstrapPool.shift();
    return code;
  }

  verifyReissueRequest(req: Pick<IncomingMessage, "headers">): boolean {
    if (!this.hasReissueSecret()) return false;
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
    if (getHeaderValue(headers, "origin") !== undefined || getHeaderValue(headers, "sec-fetch-site") !== undefined) return false;
    const tsRaw = getHeaderValue(headers, "x-maestro-reissue-ts");
    const nonce = getHeaderValue(headers, "x-maestro-reissue-nonce");
    const hmac = getHeaderValue(headers, "x-maestro-reissue-hmac");
    if (typeof tsRaw !== "string" || typeof nonce !== "string" || typeof hmac !== "string") return false;
    const ts = tsRaw.trim(); const nonceText = nonce.trim(); const hmacText = hmac.trim();
    if (!/^-?\d+$/.test(ts) || !/^[0-9a-fA-F]{4,128}$/.test(nonceText) || !/^[0-9a-fA-F]{64}$/.test(hmacText)) return false;
    const tsNum = Number(ts); const now = this.#now();
    if (!Number.isFinite(tsNum) || Math.min(Math.abs(now - tsNum), Math.abs(now - tsNum * 1000)) > REISSUE_WINDOW_MS) return false;
    const nonceKey = nonceText.toLowerCase();
    for (const [key, exp] of this.#nonces) if (exp <= now) this.#nonces.delete(key);
    if (this.#nonces.has(nonceKey)) return false;
    const expected = crypto.createHmac("sha256", this.#reissueSecret as Buffer).update(`${ts}.${nonceText}`).digest();
    const candidate = Buffer.from(hmacText, "hex");
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) return false;
    while (this.#nonces.size >= MAX_NONCES) { const first = this.#nonces.keys().next().value; if (first === undefined) break; this.#nonces.delete(first); }
    this.#nonces.set(nonceKey, now + NONCE_TTL_MS);
    return true;
  }

  #lockoutActive(): boolean {
    if (this.#lockedUntil === null) return false;
    if (this.#now() < this.#lockedUntil) return true;
    this.#lockedUntil = null;
    this.#failedAttempts = 0;
    return false;
  }

  isLockedOut(): boolean { return this.#lockoutActive(); }

  failedAttemptCount(): number { return this.#lockoutActive() ? this.#failedAttempts : 0; }

  clearLockout(): void {
    this.#failedAttempts = 0;
    this.#lockoutCount = 0;
    this.#lockedUntil = null;
  }

  clearBootstrapLockout(): void { this.clearLockout(); }

  #recordFailure(): void {
    this.#failedAttempts += 1;
    if (this.#failedAttempts < this.#maxFailedAttempts) return;
    this.#lockoutCount += 1;
    const cooldownMs = Math.min(MAX_LOCKOUT_MS, BASE_LOCKOUT_MS * 2 ** (this.#lockoutCount - 1));
    this.#lockedUntil = this.#now() + cooldownMs;
    this.#bootstrapPool = [];
  }

  exchangeBootstrapCode(code: unknown): ExchangeResult {
    if (this.#lockoutActive()) throw new ApiError("unauthorized", "Bootstrap exchange locked out");
    const fail = (message: string): never => {
      this.#recordFailure();
      throw new ApiError("unauthorized", message);
    };
    if (typeof code !== "string") return fail("Invalid bootstrap code");
    const normalized = code.trim().toUpperCase();
    if (!BOOTSTRAP_CODE_RE.test(normalized)) return fail("Invalid bootstrap code");
    this.#pruneBootstrap();
    if (this.#bootstrapPool.length === 0) return fail("Invalid bootstrap code");
    const candidate = Buffer.from(hmacHex(this.#serverKey, normalized), "hex");
    const index = this.#bootstrapPool.findIndex((entry) => {
      const expected = Buffer.from(entry.hashHex, "hex");
      return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
    });
    if (index === -1) return fail("Invalid bootstrap code");
    this.#bootstrapPool.splice(index, 1);
    this.clearLockout();
    return this.#createSession();
  }

  #createSession(): ExchangeResult {
    this.#pruneExpiredSessions();
    const token = crypto.randomBytes(32).toString("base64url");
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    const tokenHashHex = sha256Hex(token);
    const sessionId = tokenHashHex.slice(0, 24);
    const now = this.#now();
    this.#sessions.set(tokenHashHex, {
      sessionId,
      tokenHash: Buffer.from(tokenHashHex, "hex"),
      csrfHash: Buffer.from(sha256Hex(csrfToken), "hex"),
      csrfToken,
      createdAt: now,
      lastSeenAt: now,
      flushedAt: now,
    });
    this.#persistSessions();
    const maxAgeSec = Math.max(1, Math.floor(Math.min(this.#sessionIdleTtlMs, this.#sessionAbsoluteTtlMs) / 1000));
    return { token, csrfToken, cookieHeader: sessionCookieHeader(token, maxAgeSec), sessionId };
  }

  createSession(): ExchangeResult { return this.#createSession(); }

  #fireSessionEnd(sessionId: string): void {
    const listeners = this.#sessionListeners.get(sessionId);
    if (!listeners) return;
    this.#sessionListeners.delete(sessionId);
    for (const listener of [...listeners]) { try { listener(sessionId); } catch { /* ignore */ } }
  }

  #deleteSession(key: string): boolean {
    const stored = this.#sessions.get(key);
    if (!stored) return false;
    this.#sessions.delete(key);
    this.#persistSessions();
    this.#fireSessionEnd(stored.sessionId);
    return true;
  }

  #pruneExpiredSessions(): void {
    const now = this.#now();
    for (const [key, session] of [...this.#sessions]) {
      if (this.#expired(session, now)) this.#deleteSession(key);
    }
  }

  isSessionActive(sessionId: string, opts: { touch?: boolean } = {}): boolean {
    if (typeof sessionId !== "string" || !sessionId) return false;
    this.#pruneExpiredSessions();
    for (const stored of this.#sessions.values()) {
      if (stored.sessionId !== sessionId) continue;
      if (opts.touch === true) this.#touchSession(stored, this.#now());
      return true;
    }
    return false;
  }

  onSessionEnd(sessionId: string, listener: (sessionId: string) => void): () => void {
    let set = this.#sessionListeners.get(sessionId);
    if (!set) { set = new Set(); this.#sessionListeners.set(sessionId, set); }
    set.add(listener);
    return () => {
      const current = this.#sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.#sessionListeners.delete(sessionId);
    };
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
    if (candidate.length !== stored.tokenHash.length || !crypto.timingSafeEqual(candidate, stored.tokenHash)) return null;
    const now = this.#now();
    if (this.#expired(stored, now)) {
      this.#deleteSession(hashHex);
      return null;
    }
    this.#touchSession(stored, now);
    return { sessionId: stored.sessionId, csrfToken: stored.csrfToken, createdAt: stored.createdAt, lastSeenAt: now };
  }

  /** Reuses the in-memory token so other tabs keep working; only a restored session gets a new one. */
  getOrIssueCsrfToken(session: AuthSession): string | null {
    this.#pruneExpiredSessions();
    const stored = [...this.#sessions.values()].find((s) => s.sessionId === session.sessionId);
    if (!stored) return null;
    if (stored.csrfToken) return stored.csrfToken;
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    stored.csrfToken = csrfToken;
    stored.csrfHash = Buffer.from(sha256Hex(csrfToken), "hex");
    stored.lastSeenAt = stored.flushedAt = this.#now();
    this.#persistSessions();
    return csrfToken;
  }

  verifyCsrfHeader(req: Pick<IncomingMessage, "headers">, session?: AuthSession | null): boolean {
    const header = getHeaderValue(req.headers, CSRF_HEADER_NAME);
    if (typeof header !== "string" || !header) return false;
    if (!session) return header === "1";
    if (header === "1") return false;
    // Restored sessions have no plaintext token, so compare against the stored hash.
    const stored = [...this.#sessions.values()].find((s) => s.sessionId === session.sessionId);
    const expected = stored?.csrfHash ?? (session.csrfToken ? Buffer.from(sha256Hex(session.csrfToken), "hex") : null);
    if (!expected) return false;
    const candidate = Buffer.from(sha256Hex(header), "hex");
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  }

  requiresCsrfHeaderOne(req: Pick<IncomingMessage, "headers">): boolean {
    return getHeaderValue(req.headers, CSRF_HEADER_NAME) === "1";
  }

  revokeRequest(req: Pick<IncomingMessage, "headers">): boolean {
    const cookies = parseCookieHeader(getHeaderValue(req.headers, "cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token) return false;
    return this.#deleteSession(sha256Hex(token));
  }

  revokeByToken(token: string): boolean { return this.#deleteSession(sha256Hex(token)); }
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

/** Handles `POST /api/auth/csrf`. Host/Origin middleware must run before this. */
export function handleAuthCsrf(req: IncomingMessage, res: ServerResponse, auth: ControlCenterAuth): void {
  if (!auth.requiresCsrfHeaderOne(req)) {
    sendJson(res, 403, new ApiError("forbidden_origin", "Missing CSRF header").toEnvelope());
    return;
  }
  const session = auth.authenticateRequest(req);
  const csrfToken = session ? auth.getOrIssueCsrfToken(session) : null;
  if (!csrfToken) {
    sendJson(res, 401, new ApiError("unauthorized", "Unauthorized").toEnvelope());
    return;
  }
  sendJson(res, 200, { ok: true, csrfToken });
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
