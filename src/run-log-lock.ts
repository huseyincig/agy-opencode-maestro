import crypto from "node:crypto";
import fs from "node:fs";
import type { EffortLevel, ErrorCategory, RoleId, RoleName, RoutingDecision, StructuredTaskOutput, TaskStatus, TokenUsage } from "./types.js";
import { isPersistedTaskRecord } from "./run-log-validation.js";
export { isPersistedAttemptRecord, isPersistedTaskRecord, isTokenPresence } from "./run-log-validation.js";

export type SessionRotationReason =
  | "policy_or_model_drift" | "context_saturated"
  | "session_unarchive_failed" | "session_unavailable" | "worktree_removed";

export interface PersistedLineageFields {
  batchId?: string;
  batchItemId?: string;
  batchWave?: number;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  dependencyWaitMs?: number;
  previousSessionIds?: string[];
  rotationReason?: SessionRotationReason;
}

export type TokenField = "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite";

export interface PersistedTokenPresence {
  reported: TokenField[];
  omitted: TokenField[];
}

export type AttemptStatus = "completed" | "failed" | "timed_out" | "cancelled" | "needs_input" | "empty" | "skipped";

export interface PersistedAttemptRecord {
  seq: number;
  model: string;
  credentialLabel?: string;
  status: AttemptStatus;
  errorCategory?: ErrorCategory;
  durationMs: number;
  queueMs?: number;
  startedAt?: number;
  endedAt?: number;
  sessionId?: string;
  retryOfSeq?: number;
}

export interface PersistedVerificationSummary {
  ok: boolean;
  commands?: string[];
  failedTests?: string[];
  verifiedByToolEvents?: boolean;
}

export interface PersistedTaskRecord extends PersistedLineageFields {
  taskId: string;
  sessionId?: string;
  role: RoleId;
  baseRole: RoleName;
  cwd: string;
  lockRoot?: string;
  workspaceRoots?: string[];
  worktreePath?: string;
  worktreeExecDir?: string;
  worktreeBase?: "head" | "working-tree";
  worktreeBaseRevision?: string;
  worktreeBaselineTree?: string;
  writeScope?: string[];
  writeScopeRecorded?: boolean;
  collaborationGroupId?: string;
  agent?: string;
  explicitAgent?: string;
  /** Empty array is meaningful (modern task with no explicit skills); undefined means legacy. */
  requestedSkills?: string[];
  resolvedEffort?: EffortLevel;
  ownerInstanceId?: string;
  ownerPid?: number;
  ownerPidStartTime?: string;
  writeLeaseId?: string;
  turnGeneration?: number;
  /** True only when the runtime genuinely reused an existing OpenCode session (not inferred from turnGeneration). */
  sessionReused?: boolean;
  modelUsed: string;
  actualModelUsed?: string;
  permissionHash?: string;
  status: TaskStatus;
  startedAt: number;
  updatedAt?: number;
  finishedAt?: number;
  durationMs: number;
  queueMs?: number;
  executionMs?: number;
  toolCount: number;
  permissionRejectionCount?: number;
  tokens: TokenUsage;
  costUsd: number;
  costProvenance?: "measured" | "unknown";
  filesChanged: string[];
  summaryExcerpt: string;
  logPath: string;
  routing?: RoutingDecision;
  pendingQuestion?: string;
  needsReconciliation?: boolean;
  error?: string;
  errorCategory?: ErrorCategory;
  boundaryViolation?: boolean;
  /** F15: bounded recovery/status evidence persisted alongside the task identity. */
  fallbackUsed?: boolean;
  fallbackReason?: string;
  skillsInjected?: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
  truncated?: boolean;
  warnings?: string[];
  structured?: StructuredTaskOutput;
  verification?: PersistedVerificationSummary;
  contract?: { ok: boolean };
  integrationState?: string;
  sourceRevision?: string;
  fileFingerprints?: Record<string, string>;
  executionStartedAt?: number;
  tokenPresence?: PersistedTokenPresence;
  attempts?: PersistedAttemptRecord[];
}

export interface IndexLockHandle {
  fd: number;
  path: string;
  token: string;
  ino: number;
  dev: number;
}

export interface StaleLockInfo {
  pid: number;
  pidStartTime?: string;
  token?: string;
  raw: string;
  dev: number;
  ino: number;
}

export interface IndexLockOptions {
  isStaleLock?: (info: StaleLockInfo) => boolean;
  timeoutMs?: number;
  /** Deterministic test seam: invoked after the stale snapshot/decision, before the rename. */
  onLockSnapshot?: (info: StaleLockInfo) => void;
  /** Deterministic test seam: invoked after the rename, before identity re-verification/unlink. */
  onLockRenamed?: (info: StaleLockInfo & { lockPath: string; reclaimPath: string }) => void;
}

interface LockSnapshot {
  token: string;
  pid?: number;
  pidStartTime?: string;
  ts?: number;
  ino: number;
  dev: number;
  mtimeMs: number;
  raw: string;
}

const INDEX_LOCK_STALE_MS = 15_000;
const INDEX_LOCK_TIMEOUT_MS = 1_500;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export const PROCESS_BOOT_MS = Date.now() - Math.floor(process.uptime() * 1000);

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function readProcessStartTime(pid: number): string | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return undefined;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // Field 22 in /proc/<pid>/stat (starttime) is index 19 after comm (field 2).
    return fields[19] || undefined;
  } catch {
    return undefined;
  }
}

export const CURRENT_PROCESS_START_TIME = readProcessStartTime(process.pid);

export function isOwnerProcessAlive(
  pid: number,
  opts: { expectedStartTime?: string; recordStartedAt?: number; sameProcessForeignInstance?: boolean } = {},
): boolean {
  if (!isProcessAlive(pid)) return false;
  // Fail closed (R01): a live PID whose start-time is absent/unavailable
  // (e.g. Windows) is unverifiable, NOT dead — only a proven mismatch counts.
  if (opts.expectedStartTime) {
    const liveStart = readProcessStartTime(pid);
    if (liveStart && liveStart !== opts.expectedStartTime) return false;
  }
  if (
    opts.sameProcessForeignInstance &&
    pid === process.pid &&
    typeof opts.recordStartedAt === "number" &&
    opts.recordStartedAt > 1_000_000_000_000 &&
    opts.recordStartedAt < PROCESS_BOOT_MS - 1000
  ) {
    return false;
  }
  return true;
}

function makeNonce(): string {
  return crypto.randomBytes(8).toString("hex");
}

function makeOwnerToken(): string {
  return `${process.pid}:${makeNonce()}:${Date.now()}`;
}

/** Snapshot the lock through an open descriptor so stat/content always describe the same file. */
function readLockSnapshot(lockPath: string): LockSnapshot | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const raw = fs.readFileSync(fd, "utf8");
    let parsed: { token?: unknown; pid?: unknown; pidStartTime?: unknown; ts?: unknown };
    try { parsed = (JSON.parse(raw) ?? {}) as typeof parsed; } catch { parsed = { ts: st.mtimeMs }; }
    return {
      raw,
      token: typeof parsed.token === "string" ? parsed.token : "",
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.pidStartTime === "string" ? { pidStartTime: parsed.pidStartTime } : {}),
      ...(typeof parsed.ts === "number" ? { ts: parsed.ts } : {}),
      ino: st.ino,
      dev: st.dev,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    // Transient/unreadable lock: never reclaim it blindly; the caller stays bounded by its deadline.
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** R01: live-but-unverifiable owners (alive PID, no provable start-time) are never "dead". */
export function isLockOwnerDead(snapshot: { pid?: number; pidStartTime?: string }): boolean {
  return typeof snapshot.pid === "number" && snapshot.pid !== process.pid
    && !isOwnerProcessAlive(snapshot.pid, { expectedStartTime: snapshot.pidStartTime });
}

function staleLockInfo(snapshot: LockSnapshot): StaleLockInfo {
  return {
    pid: snapshot.pid as number, raw: snapshot.raw, dev: snapshot.dev, ino: snapshot.ino,
    ...(snapshot.pidStartTime ? { pidStartTime: snapshot.pidStartTime } : {}),
    ...(snapshot.token ? { token: snapshot.token } : {}),
  };
}

function isStaleLockSnapshot(snapshot: LockSnapshot, options: IndexLockOptions = {}): boolean {
  // N33: Never evict a lock owned by a live process merely because of elapsed lock age.
  // Legacy locks without pidStartTime fall back to plain liveness (expectedStartTime undefined),
  // which is fail-closed: a live PID with no verifiable start-time still counts as alive.
  if (typeof snapshot.pid === "number") {
    if (snapshot.pid === process.pid) {
      return Boolean(snapshot.pidStartTime && CURRENT_PROCESS_START_TIME && snapshot.pidStartTime !== CURRENT_PROCESS_START_TIME);
    }
    if (options.isStaleLock) return options.isStaleLock(staleLockInfo(snapshot));
    return !isOwnerProcessAlive(snapshot.pid, { expectedStartTime: snapshot.pidStartTime });
  }
  return Date.now() - snapshot.mtimeMs > INDEX_LOCK_STALE_MS;
}

function tryCreateLockFile(lockPath: string, token: string): IndexLockHandle | null {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return null;
    throw err;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify({
      token, pid: process.pid, ts: Date.now(),
      ...(CURRENT_PROCESS_START_TIME ? { pidStartTime: CURRENT_PROCESS_START_TIME } : {}),
    }), "utf8");
    const st = fs.fstatSync(fd);
    return { fd, path: lockPath, token, ino: st.ino, dev: st.dev };
  } catch (writeErr) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw writeErr;
  }
}

const GATE_SUFFIX = ".gate";
const GATE_RELEASE_TIMEOUT_MS = 2_000;

function lockGatePath(lockPath: string): string {
  return `${lockPath}${GATE_SUFFIX}`;
}

function isHandleStillOwned(handle: IndexLockHandle): boolean {
  const current = readLockSnapshot(handle.path);
  return Boolean(current && current.ino === handle.ino && current.dev === handle.dev && current.token === handle.token);
}

function releaseLockFileDirect(handle: IndexLockHandle): void {
  try { fs.closeSync(handle.fd); } catch { /* ignore */ }
  if (!isHandleStillOwned(handle)) return;
  try { fs.unlinkSync(handle.path); } catch { /* ignore */ }
}

function isStaleGateSnapshot(snapshot: LockSnapshot): boolean {
  if (typeof snapshot.pid === "number") {
    if (snapshot.pid === process.pid) {
      return Boolean(snapshot.pidStartTime && CURRENT_PROCESS_START_TIME && snapshot.pidStartTime !== CURRENT_PROCESS_START_TIME);
    }
    return !isOwnerProcessAlive(snapshot.pid, { expectedStartTime: snapshot.pidStartTime });
  }
  return Date.now() - snapshot.mtimeMs > INDEX_LOCK_STALE_MS;
}

function reclaimDeadGate(gatePath: string): boolean {
  const before = readLockSnapshot(gatePath);
  if (!before || !isStaleGateSnapshot(before)) return false;
  const reclaimPath = `${gatePath}.reclaim.${process.pid}.${makeNonce()}`;
  try { fs.renameSync(gatePath, reclaimPath); } catch { return false; }
  const moved = readLockSnapshot(reclaimPath);
  if (!moved || moved.ino !== before.ino || moved.dev !== before.dev
    || moved.token !== before.token || moved.raw !== before.raw) {
    try { fs.linkSync(reclaimPath, gatePath); fs.unlinkSync(reclaimPath); } catch { /* keep displaced */ }
    return false;
  }
  try { fs.unlinkSync(reclaimPath); } catch { return false; }
  return true;
}

function acquireGateLock(lockPath: string, deadline: number): IndexLockHandle | null {
  const gatePath = lockGatePath(lockPath);
  const gateToken = makeOwnerToken();
  while (true) {
    const handle = tryCreateLockFile(gatePath, gateToken);
    if (handle) return handle;
    reclaimDeadGate(gatePath);
    if (Date.now() >= deadline) return null;
    sleepSyncMs(10);
  }
}

function withLockGate<T>(lockPath: string, deadline: number, fn: (gate: IndexLockHandle) => T): { acquired: true; value: T } | { acquired: false } {
  const gate = acquireGateLock(lockPath, deadline);
  if (!gate) return { acquired: false };
  try {
    return { acquired: true, value: fn(gate) };
  } finally {
    releaseLockFileDirect(gate);
  }
}

function reclaimIfStaleUnderGate(lockPath: string, options: IndexLockOptions, gate: IndexLockHandle): boolean {
  const before = readLockSnapshot(lockPath);
  if (!before || !isStaleLockSnapshot(before, options)) return false;
  const info = staleLockInfo(before);
  options.onLockSnapshot?.(info);
  if (!isHandleStillOwned(gate)) return false;

  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${makeNonce()}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
  } catch {
    return false; // another contender moved/replaced it first
  }
  options.onLockRenamed?.({ ...info, lockPath, reclaimPath });

  const moved = readLockSnapshot(reclaimPath);
  if (!moved || moved.ino !== before.ino || moved.dev !== before.dev
    || moved.token !== before.token || moved.raw !== before.raw) {
    // The lock was replaced between the stale check and our rename. Because we hold
    // the per-lock gate, no other contender can claim the vacant path before restore.
    try {
      fs.linkSync(reclaimPath, lockPath);
      fs.unlinkSync(reclaimPath);
    } catch {
      // Keep the displaced file rather than deleting an unverified owner's lock.
    }
    return false;
  }

  try {
    fs.unlinkSync(reclaimPath);
  } catch {
    // A leftover reclaim file is safer than deleting an unverified lock.
    return false;
  }
  return true;
}

/**
 * F31/R01: serialize stale-lock reclamation with acquisition and release behind a
 * short-lived per-lock gate so no contender can claim a temporarily vacant lock path
 * while ownership verification or restoration is in progress.
 */
export function reclaimIfStale(lockPath: string, options: IndexLockOptions = {}): boolean {
  const deadline = Date.now() + (options.timeoutMs ?? INDEX_LOCK_TIMEOUT_MS);
  const res = withLockGate(lockPath, deadline, (gate) => reclaimIfStaleUnderGate(lockPath, options, gate));
  return res.acquired ? res.value : false;
}

export function acquireIndexLock(lockPath: string, options: IndexLockOptions = {}): IndexLockHandle {
  const deadline = Date.now() + (options.timeoutMs ?? INDEX_LOCK_TIMEOUT_MS);
  const token = makeOwnerToken();
  while (true) {
    const step = withLockGate(lockPath, deadline, (gate) => {
      const handle = tryCreateLockFile(lockPath, token);
      if (handle) return handle;
      if (reclaimIfStaleUnderGate(lockPath, options, gate) && isHandleStillOwned(gate)) {
        return tryCreateLockFile(lockPath, token);
      }
      return null;
    });
    if (step.acquired && step.value) return step.value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring run-log index lock "${lockPath}".`);
    }
    sleepSyncMs(15);
  }
}

/** F31/R01: release under the lock gate only when the path still points at our own token and inode. */
export function releaseIndexLock(handle: IndexLockHandle): void {
  try {
    fs.closeSync(handle.fd);
  } catch {
    // ignore close errors
  }
  try {
    withLockGate(handle.path, Date.now() + GATE_RELEASE_TIMEOUT_MS, () => {
      if (!isHandleStillOwned(handle)) return;
      try {
        fs.unlinkSync(handle.path);
      } catch {
        // ignore unlink errors
      }
    });
  } catch {
    // Parent directory already removed or inaccessible; nothing safe to unlink.
  }
}

export function parseIndexRecords(rawText: string, strict: boolean, indexPath: string): PersistedTaskRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    if (strict) throw new Error(`Run-log index "${indexPath}" contains invalid JSON: ${(err as Error).message}`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    if (strict) throw new Error(`Run-log index "${indexPath}" root must be a JSON array.`);
    return [];
  }

  const records: PersistedTaskRecord[] = [];
  const seen = new Set<string>();
  let malformed = 0;
  let duplicates = 0;
  for (const item of parsed) {
    if (!isPersistedTaskRecord(item)) {
      malformed++;
      continue;
    }
    if (seen.has(item.taskId)) {
      duplicates++;
      continue;
    }
    seen.add(item.taskId);
    records.push(item);
  }
  if (strict && malformed > 0) {
    throw new Error(
      `Run-log index "${indexPath}" contains ${malformed} malformed record(s); refusing to treat it as authoritative.`,
    );
  }
  if (strict && duplicates > 0) {
    throw new Error(`Run-log index "${indexPath}" contains ${duplicates} duplicate taskId record(s).`);
  }
  return records.sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
}
