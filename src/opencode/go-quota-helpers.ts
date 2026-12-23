import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { acquireIndexLock, isOwnerProcessAlive, releaseIndexLock, type StaleLockInfo } from "../run-log-lock.js";
import type { GoAccountStatusSummary, GoAccountUsage, GoUsageWindow, OpenCodeCredentialEntry } from "./go-quota.js";

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
export const GO_ROTATION_LOCK_TIMEOUT_MS = 1_500;
export const GO_ROTATION_LOCK_STALE_MS = 40_000;
const GO_ROTATION_LOCK_BACKOFF_START_MS = 20;
const GO_ROTATION_LOCK_BACKOFF_MAX_MS = 250;

export function extractApiKey(cred: OpenCodeCredentialEntry): string | null {
  for (const candidate of [cred.value?.key, cred.value?.apiKey]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

/** N41: Non-reversible credential fingerprint so key material changes invalidate cache without logging keys. */
export function hashCredentialKey(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

export async function defaultFetchGoUsage(apiKey: string, signal?: AbortSignal): Promise<GoAccountUsage> {
  const timeout = AbortSignal.timeout(5000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(OPENCODE_GO_USAGE_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    redirect: "error",
    signal: combined,
  });
  if (!res.ok) throw new Error(`OpenCode Go usage API returned HTTP ${res.status}`);
  const parsed = parseGoUsagePayload(await res.json());
  if (!parsed) throw new Error("OpenCode Go usage API returned unexpected schema");
  return parsed;
}

const RECOGNIZED_WINDOW_STATUSES = new Set(["ok", "rate-limited"]);

function parseWindow(raw: unknown): GoUsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const status = typeof r.status === "string" ? r.status.trim().toLowerCase() : "";
  if (!RECOGNIZED_WINDOW_STATUSES.has(status)) return null;
  const percent = r.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const resetsAt = typeof r.resetsAt === "string" && r.resetsAt.trim() ? r.resetsAt.trim() : null;
  return { status, percent, resetsAt };
}

export function parseGoUsagePayload(raw: unknown): GoAccountUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const u = (root.usage && typeof root.usage === "object" ? root.usage : root) as Record<string, unknown>;
  const rolling = parseWindow(u.rolling);
  const weekly = parseWindow(u.weekly);
  const monthly = parseWindow(u.monthly);
  if (!rolling || !weekly || !monthly) return null;
  return { rolling, weekly, monthly };
}

export function isWindowDepleted(win: GoUsageWindow): boolean {
  return win.status.toLowerCase() === "rate-limited" || win.percent >= 100;
}

export function isAccountHealthy(usage: GoAccountUsage): boolean {
  return !isWindowDepleted(usage.rolling) && !isWindowDepleted(usage.weekly) && !isWindowDepleted(usage.monthly);
}

export function getDepletedResetTimestamp(usage: GoAccountUsage, nowMs: number): number | null {
  const candidates: number[] = [];
  for (const win of [usage.rolling, usage.weekly, usage.monthly]) {
    if (!isWindowDepleted(win) || !win.resetsAt) continue;
    const ts = Date.parse(win.resetsAt);
    if (Number.isFinite(ts) && ts > nowMs) candidates.push(ts);
  }
  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

export function computeBottleneckPercent(usage: GoAccountUsage): number {
  return Math.max(usage.rolling.percent, usage.weekly.percent, usage.monthly.percent);
}

function compareResetTs(a: GoUsageWindow, b: GoUsageWindow): number {
  const ta = a.resetsAt ? Date.parse(a.resetsAt) : Number.NaN;
  const tb = b.resetsAt ? Date.parse(b.resetsAt) : Number.NaN;
  const va = Number.isFinite(ta) ? ta : Number.POSITIVE_INFINITY;
  const vb = Number.isFinite(tb) ? tb : Number.POSITIVE_INFINITY;
  return va === vb ? 0 : va < vb ? -1 : 1;
}

export function sortHealthyAccounts<T extends { id: string; usage: GoAccountUsage }>(candidates: T[]): T[] {
  const healthy = candidates.filter((c) => isAccountHealthy(c.usage));
  healthy.sort(
    (a, b) =>
      compareResetTs(a.usage.monthly, b.usage.monthly) ||
      compareResetTs(a.usage.weekly, b.usage.weekly) ||
      computeBottleneckPercent(a.usage) - computeBottleneckPercent(b.usage) ||
      a.usage.monthly.percent - b.usage.monthly.percent ||
      a.usage.weekly.percent - b.usage.weekly.percent ||
      a.usage.rolling.percent - b.usage.rolling.percent,
  );
  return healthy;
}

export function selectBestHealthyAccount<T extends { id: string; usage: GoAccountUsage }>(candidates: T[]): T | null {
  return sortHealthyAccounts(candidates)[0] ?? null;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function quotaMetadata(meta: unknown): { text: string; retryAfterMs?: number } {
  if (typeof meta === "string") return { text: meta };
  if (!meta || typeof meta !== "object") return { text: "" };
  const m = meta as Record<string, unknown>;
  const text = [m.type, m.code, m.message, m.reason, m.name]
    .filter((v): v is string => typeof v === "string")
    .join(" ");
  return { text, retryAfterMs: positiveNumber(m.retryAfterMs) };
}

export function isExplicitGoQuotaError(err: unknown): { explicit: boolean; retryAfterMs?: number } {
  const msg = String((err as Error)?.message ?? err ?? "");
  const meta = quotaMetadata((err as { quotaMeta?: unknown } | null)?.quotaMeta);
  const messageRetry = msg.match(/["']?retryAfterMs["']?\s*[:=]\s*(\d+)/i);
  const retryAfterMs =
    meta.retryAfterMs ??
    positiveNumber((err as { retryAfterMs?: unknown } | null)?.retryAfterMs) ??
    (messageRetry ? positiveNumber(Number(messageRetry[1])) : undefined);
  const lower = `${msg} ${meta.text}`.toLowerCase();
  const rawMeta = (err as { quotaMeta?: unknown } | null)?.quotaMeta;
  const metaObj = rawMeta && typeof rawMeta === "object" ? (rawMeta as Record<string, unknown>) : null;
  // N44: Bare retryAfterMs delay hints or generic upstream rate-limit JSON (e.g. code="rate_limit_exceeded")
  // are NOT proof of Go account exhaustion. Require an explicit Go quota marker, or an unqualified
  // structured quotaMeta carrying retryAfterMs without generic upstream/saturation labels.
  const hasGoMarker =
    lower.includes("provider.go-limit") ||
    lower.includes("gousagelimiterror") ||
    (lower.includes("opencode go") && lower.includes("usage limit reached"));
  const hasNonGoLabel = Boolean(
    (typeof metaObj?.type === "string" && metaObj.type.trim()) ||
    (typeof metaObj?.code === "string" && metaObj.code.trim()),
  );
  const isGenericUpstream =
    lower.includes("upstream") || lower.includes("saturation") || lower.includes("model-level");
  const explicit =
    hasGoMarker ||
    (Boolean(metaObj) && !hasNonGoLabel && !isGenericUpstream && retryAfterMs !== undefined);
  if (!explicit) return { explicit: false };
  return { explicit: true, ...(retryAfterMs ? { retryAfterMs } : {}) };
}

export function awaitWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isFreshLegacyRotationLock(lockPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; ts?: unknown };
    if (typeof parsed.pid === "number") return false;
    const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts)
      ? parsed.ts
      : fs.statSync(lockPath).mtimeMs;
    return Date.now() - ts < GO_ROTATION_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function isRotationLockStale(info: StaleLockInfo): boolean {
  if (typeof info.pid === "number") {
    return !isOwnerProcessAlive(info.pid, { expectedStartTime: info.pidStartTime });
  }
  try {
    const parsed = JSON.parse(info.raw) as { ts?: unknown };
    if (typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
      return Date.now() - parsed.ts >= GO_ROTATION_LOCK_STALE_MS;
    }
  } catch {
    return false;
  }
  return false;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted while waiting for Go rotation lock"));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted while waiting for Go rotation lock"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Coordinates cross-process OpenCode Go credential activation around the brief
 * re-check + activateCredential critical section so concurrent Maestro processes
 * never thrash shared OpenCode Server credentials. Acquisition never spins the
 * Node event loop synchronously; contention sleeps asynchronously with backoff.
 */
export async function withGoRotationLock<T>(
  dataDir: string | undefined,
  fn: () => Promise<T>,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ locked: true; value: T } | { locked: false; reason: string }> {
  if (!dataDir) return { locked: true, value: await fn() };
  const dir = path.join(dataDir, "locks");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, "go-rotation.lock");
  const timeoutMs = Math.max(0, opts.timeoutMs ?? GO_ROTATION_LOCK_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const lockOptions = { timeoutMs: 0, isStaleLock: isRotationLockStale };
  let handle: ReturnType<typeof acquireIndexLock> | null = null;
  let lastError: Error | null = null;
  let delayMs = GO_ROTATION_LOCK_BACKOFF_START_MS;
  while (!handle) {
    if (opts.signal?.aborted) {
      return {
        locked: false,
        reason: `Aborted while waiting for cross-process OpenCode Go rotation lock (${String(opts.signal.reason ?? "aborted")}); deferring credential activation.`,
      };
    }
    if (isFreshLegacyRotationLock(lockPath)) {
      lastError = new Error(`lock "${lockPath}" is still fresh (stale threshold ${GO_ROTATION_LOCK_STALE_MS}ms)`);
    } else {
      try {
        handle = acquireIndexLock(lockPath, lockOptions);
        break;
      } catch (err) {
        lastError = err as Error;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        locked: false,
        reason: `Could not acquire cross-process OpenCode Go rotation lock (${lastError?.message ?? "timed out"}); deferring credential activation.`,
      };
    }
    try {
      await sleepAbortable(Math.min(delayMs, remaining), opts.signal);
    } catch (err) {
      return {
        locked: false,
        reason: `Could not acquire cross-process OpenCode Go rotation lock (${(err as Error).message}); deferring credential activation.`,
      };
    }
    delayMs = Math.min(GO_ROTATION_LOCK_BACKOFF_MAX_MS, delayMs * 2);
  }
  try {
    return { locked: true, value: await fn() };
  } finally {
    releaseIndexLock(handle);
  }
}

/** T4-safe credential projection: only display-safe fields, never value/key/apiKey/hash. */
export interface SafeCredentialSummary {
  id: string;
  label: string;
  active: boolean;
  integrationID?: string;
  healthy: boolean;
  bottleneckPercent: number | null;
  rolling?: GoUsageWindow;
  weekly?: GoUsageWindow;
  monthly?: GoUsageWindow;
  rateLimitedUntil?: string;
}

type CredentialSummaryExtras = Partial<GoAccountStatusSummary> & Partial<GoAccountUsage>;

/**
 * Single T4 boundary for credential display. Accepts a raw credential entry plus
 * optional pre-computed summary/usage extras; raw `value` material is never copied.
 */
export function toSafeCredentialSummary(
  cred: OpenCodeCredentialEntry & Partial<GoAccountStatusSummary>,
  extras?: CredentialSummaryExtras,
): SafeCredentialSummary {
  const usage = extras && "rolling" in extras && extras.rolling && extras.weekly && extras.monthly
    ? (extras as GoAccountUsage)
    : undefined;
  const healthy = extras?.healthy ?? cred.healthy ?? (usage ? isAccountHealthy(usage) : false);
  const bottleneckPercent = extras?.bottleneckPercent ?? cred.bottleneckPercent
    ?? (usage ? computeBottleneckPercent(usage) : null);
  const windows = usage ?? (extras?.rolling && extras?.weekly && extras?.monthly
    ? { rolling: extras.rolling, weekly: extras.weekly, monthly: extras.monthly }
    : undefined);
  return {
    id: String(cred.id ?? ""),
    label: String(cred.label ?? "").slice(0, 64),
    active: cred.active === true,
    ...(cred.integrationID ? { integrationID: cred.integrationID } : {}),
    healthy,
    bottleneckPercent,
    ...(windows ? { rolling: windows.rolling, weekly: windows.weekly, monthly: windows.monthly } : {}),
    ...(extras?.rateLimitedUntil ?? cred.rateLimitedUntil ? { rateLimitedUntil: extras?.rateLimitedUntil ?? cred.rateLimitedUntil } : {}),
  };
}

export interface RotationCandidateLike { id: string; label: string; usage: GoAccountUsage }

/** Collects healthy non-active Go account candidates, pushing observed reset timestamps for locked/depleted accounts. */
export async function collectCandidateAccounts(opts: {
  creds: OpenCodeCredentialEntry[];
  activeId: string;
  nowMs: number;
  signal?: AbortSignal;
  resetTimestamps: number[];
  lockedUntil: (credId: string, nowMs: number) => number | null;
  getUsage: (cred: OpenCodeCredentialEntry, forceRefresh: boolean, signal?: AbortSignal) => Promise<GoAccountUsage | null>;
}): Promise<{ candidates: RotationCandidateLike[]; unverifiedCount: number }> {
  const candidates: RotationCandidateLike[] = [];
  let unverifiedCount = 0;
  for (const cred of opts.creds) {
    if (cred.id === opts.activeId) continue;
    const lockedTs = opts.lockedUntil(cred.id, opts.nowMs);
    if (lockedTs) { opts.resetTimestamps.push(lockedTs); continue; }
    try {
      const usage = await opts.getUsage(cred, false, opts.signal);
      if (!usage) { unverifiedCount++; continue; }
      if (isAccountHealthy(usage)) candidates.push({ id: cred.id, label: cred.label, usage });
      else {
        const resetTs = getDepletedResetTimestamp(usage, opts.nowMs);
        if (resetTs) opts.resetTimestamps.push(resetTs);
      }
    } catch {
      unverifiedCount++;
    }
  }
  return { candidates, unverifiedCount };
}

export async function verifyAndActivateGoCredential(opts: {
  dataDir?: string;
  listGoCredentials: () => Promise<OpenCodeCredentialEntry[]>;
  activateCredential: (id: string) => Promise<void>;
  expectedActiveId: string;
  bestId: string;
  candidateIds?: string[];
  verifyCandidateHealthy?: (credential: OpenCodeCredentialEntry) => Promise<boolean>;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<
  | { status: "activated"; activatedId: string }
  | { status: "already_changed"; current: OpenCodeCredentialEntry }
  | { status: "deferred"; reason: string }
> {
  const locked = await withGoRotationLock(opts.dataDir, async () => {
    let liveCreds: OpenCodeCredentialEntry[];
    try {
      liveCreds = await opts.listGoCredentials();
    } catch (err) {
      return {
        status: "deferred" as const,
        reason: `Failed to re-verify OpenCode Go credentials under rotation lock (${(err as Error).message}); preserving active credential.`,
      };
    }
    const liveActive = liveCreds.filter((c) => c.active);
    if (liveActive.length !== 1) {
      return {
        status: "deferred" as const,
        reason: `Ambiguous OpenCode Go active credential state during rotation re-check (${liveActive.length} active); preserving credentials.`,
      };
    }
    if (liveActive[0].id !== opts.expectedActiveId) {
      return { status: "already_changed" as const, current: liveActive[0] };
    }
    const orderedIds = opts.candidateIds && opts.candidateIds.length > 0 ? opts.candidateIds : [opts.bestId];
    const liveById = new Map(liveCreds.map((cred) => [cred.id, cred]));
    let activatedId: string | null = null;
    for (const id of orderedIds) {
      const liveCred = liveById.get(id);
      if (!liveCred || liveCred.id === opts.expectedActiveId) continue;
      if (opts.verifyCandidateHealthy) {
        let healthy = false;
        try {
          healthy = await opts.verifyCandidateHealthy(liveCred);
        } catch {
          healthy = false;
        }
        if (!healthy) continue;
      }
      activatedId = liveCred.id;
      break;
    }
    if (!activatedId) {
      return {
        status: "deferred" as const,
        reason: "No verified healthy OpenCode Go candidate remained under the rotation lock; preserving active credential.",
      };
    }
    await opts.activateCredential(activatedId);
    return { status: "activated" as const, activatedId };
  }, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  if (!locked.locked) return { status: "deferred", reason: locked.reason };
  return locked.value;
}
