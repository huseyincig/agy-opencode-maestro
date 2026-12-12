import crypto from "node:crypto";
import fs from "node:fs";
import type { ErrorCategory, RoleId, RoleName, RoutingDecision, StructuredTaskOutput, TaskStatus, TokenUsage } from "./types.js";

export interface PersistedVerificationSummary {
  ok: boolean;
  commands?: string[];
  failedTests?: string[];
  verifiedByToolEvents?: boolean;
}

export interface PersistedTaskRecord {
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
  writeScope?: string[];
  writeScopeRecorded?: boolean;
  collaborationGroupId?: string;
  agent?: string;
  explicitAgent?: string;
  requestedSkills?: string[];
  ownerInstanceId?: string;
  ownerPid?: number;
  ownerPidStartTime?: string;
  writeLeaseId?: string;
  turnGeneration?: number;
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
  sourceRevision?: string;
  fileFingerprints?: Record<string, string>;
}

export interface IndexLockHandle {
  fd: number;
  path: string;
  token: string;
  ino: number;
  dev: number;
}

interface LockSnapshot {
  token: string;
  pid?: number;
  ts?: number;
  ino: number;
  dev: number;
  mtimeMs: number;
}

const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const TASK_STATUSES = new Set<TaskStatus>([
  "queued",
  "running",
  "needs_input",
  "completed",
  "empty",
  "failed",
  "timed_out",
  "cancelled",
]);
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
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8")) as { token?: unknown; pid?: unknown; ts?: unknown };
    return {
      token: typeof parsed.token === "string" ? parsed.token : "",
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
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

function isLockOwnerDead(snapshot: LockSnapshot): boolean {
  return typeof snapshot.pid === "number" && snapshot.pid !== process.pid && !isProcessAlive(snapshot.pid);
}

function isStaleLockSnapshot(snapshot: LockSnapshot): boolean {
  // N33: Never evict a lock owned by a live process merely because of elapsed lock age.
  if (typeof snapshot.pid === "number") {
    if (snapshot.pid === process.pid || isProcessAlive(snapshot.pid)) return false;
    return true;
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
    fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, ts: Date.now() }), "utf8");
    const st = fs.fstatSync(fd);
    return { fd, path: lockPath, token, ino: st.ino, dev: st.dev };
  } catch (writeErr) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw writeErr;
  }
}

/**
 * F31: atomically move a stale lock aside, verify it is still the exact inode we judged stale,
 * and only then discard the renamed file. A replacement lock created by a contender is restored
 * instead of being deleted.
 */
function reclaimIfStale(lockPath: string): void {
  const before = readLockSnapshot(lockPath);
  if (!before || !isStaleLockSnapshot(before)) return;

  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${makeNonce()}`;
  try {
    fs.renameSync(lockPath, reclaimPath);
  } catch {
    return; // another contender moved/replaced it first
  }

  const moved = readLockSnapshot(reclaimPath);
  if (!moved || moved.ino !== before.ino || moved.dev !== before.dev) {
    // The lock was replaced between the stale check and our rename. Restore the replacement
    // without clobbering a newer lock; if it cannot be restored, leave it untouched.
    try {
      fs.linkSync(reclaimPath, lockPath);
      fs.unlinkSync(reclaimPath);
    } catch {
      // Keep the displaced file rather than deleting an unverified owner's lock.
    }
    return;
  }

  try {
    fs.unlinkSync(reclaimPath);
  } catch {
    // A leftover reclaim file is safer than deleting an unverified lock.
  }
}

export function acquireIndexLock(lockPath: string): IndexLockHandle {
  const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
  const token = makeOwnerToken();
  while (true) {
    const handle = tryCreateLockFile(lockPath, token);
    if (handle) return handle;
    reclaimIfStale(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring run-log index lock "${lockPath}".`);
    }
    sleepSyncMs(15);
  }
}

/** F31: release only when the path still points at our own token AND our own inode. */
export function releaseIndexLock(handle: IndexLockHandle): void {
  try {
    fs.closeSync(handle.fd);
  } catch {
    // ignore close errors
  }
  const current = readLockSnapshot(handle.path);
  if (!current) return;
  if (current.ino !== handle.ino || current.dev !== handle.dev) return;
  if (current.token !== handle.token) return;
  try {
    fs.unlinkSync(handle.path);
  } catch {
    // ignore unlink errors
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (!value || typeof value !== "object") return false;
  const tokens = value as Record<string, unknown>;
  return ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"].every((key) =>
    isFiniteNumber(tokens[key]),
  );
}

function isVerificationSummary(value: unknown): value is PersistedVerificationSummary {
  if (!value || typeof value !== "object") return false;
  const summary = value as Record<string, unknown>;
  if (typeof summary.ok !== "boolean") return false;
  if (summary.commands !== undefined && !isStringArray(summary.commands)) return false;
  if (summary.failedTests !== undefined && !isStringArray(summary.failedTests)) return false;
  if (summary.verifiedByToolEvents !== undefined && typeof summary.verifiedByToolEvents !== "boolean") return false;
  return true;
}

function isStructuredFinding(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.severity !== "string" || typeof item.message !== "string") return false;
  if (item.file !== undefined && typeof item.file !== "string") return false;
  if (item.line !== undefined && !isFiniteNumber(item.line)) return false;
  return true;
}

function isStructuredVerification(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.ok !== undefined && typeof v.ok !== "boolean") return false;
  if (v.passed !== undefined && !isFiniteNumber(v.passed)) return false;
  if (v.failed !== undefined && !isFiniteNumber(v.failed)) return false;
  if (v.skipped !== undefined && !isFiniteNumber(v.skipped)) return false;
  if (v.failingTests !== undefined && !isStringArray(v.failingTests)) return false;
  if (v.verifiedByToolEvents !== undefined && typeof v.verifiedByToolEvents !== "boolean") return false;
  if (v.verificationEvidence !== undefined && !["complete", "partial", "none"].includes(String(v.verificationEvidence))) {
    return false;
  }
  if (v.verifiedCommands !== undefined) {
    if (!Array.isArray(v.verifiedCommands)) return false;
    for (const cmd of v.verifiedCommands) {
      if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) return false;
      const rec = cmd as Record<string, unknown>;
      if (typeof rec.command !== "string") return false;
      if (rec.exitCode !== undefined && !isFiniteNumber(rec.exitCode)) return false;
    }
  }
  return true;
}

function isStructuredTaskOutput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const out = value as Record<string, unknown>;
  if (out.findings !== undefined && (!Array.isArray(out.findings) || !out.findings.every(isStructuredFinding))) {
    return false;
  }
  if (out.verification !== undefined && !isStructuredVerification(out.verification)) return false;
  return true;
}

const OPTIONAL_STRING_RECORD_KEYS = [
  "sessionId", "lockRoot", "worktreePath", "worktreeExecDir", "worktreeBase", "worktreeBaseRevision",
  "collaborationGroupId", "agent", "explicitAgent", "ownerInstanceId", "ownerPidStartTime", "writeLeaseId", "actualModelUsed", "permissionHash",
  "costProvenance", "pendingQuestion", "error", "errorCategory", "fallbackReason", "sourceRevision",
] as const;
const OPTIONAL_NUMBER_RECORD_KEYS = ["updatedAt", "finishedAt", "ownerPid", "turnGeneration", "queueMs", "executionMs", "permissionRejectionCount"] as const;
const OPTIONAL_BOOL_RECORD_KEYS = ["writeScopeRecorded", "needsReconciliation", "boundaryViolation", "fallbackUsed", "truncated"] as const;
const OPTIONAL_STRING_ARRAY_RECORD_KEYS = [
  "workspaceRoots", "writeScope", "requestedSkills", "skillsInjected", "skillsRecommended", "skillsUsed", "warnings",
] as const;

function hasRequiredTaskFields(record: Record<string, unknown>): boolean {
  return (
    typeof record.taskId === "string" &&
    SAFE_TASK_ID_RE.test(record.taskId) &&
    typeof record.role === "string" &&
    record.role.length > 0 &&
    typeof record.baseRole === "string" &&
    record.baseRole.length > 0 &&
    typeof record.cwd === "string" &&
    typeof record.modelUsed === "string" &&
    typeof record.status === "string" &&
    TASK_STATUSES.has(record.status as TaskStatus) &&
    isFiniteNumber(record.startedAt) &&
    isFiniteNumber(record.durationMs) &&
    isFiniteNumber(record.toolCount) &&
    isTokenUsage(record.tokens) &&
    isFiniteNumber(record.costUsd) &&
    isStringArray(record.filesChanged) &&
    typeof record.summaryExcerpt === "string" &&
    typeof record.logPath === "string"
  );
}

function hasValidOptionalTaskFields(record: Record<string, unknown>): boolean {
  if (!OPTIONAL_NUMBER_RECORD_KEYS.every((k) => record[k] === undefined || isFiniteNumber(record[k]))) return false;
  if (!OPTIONAL_STRING_RECORD_KEYS.every((k) => record[k] === undefined || typeof record[k] === "string")) return false;
  if (!OPTIONAL_BOOL_RECORD_KEYS.every((k) => record[k] === undefined || typeof record[k] === "boolean")) return false;
  if (!OPTIONAL_STRING_ARRAY_RECORD_KEYS.every((k) => record[k] === undefined || isStringArray(record[k]))) return false;
  if (record.routing !== undefined && (!record.routing || typeof record.routing !== "object" || Array.isArray(record.routing))) {
    return false;
  }
  if (record.structured !== undefined && !isStructuredTaskOutput(record.structured)) return false;
  if (record.verification !== undefined && !isVerificationSummary(record.verification)) return false;
  if (record.fileFingerprints !== undefined) {
    if (!record.fileFingerprints || typeof record.fileFingerprints !== "object" || Array.isArray(record.fileFingerprints)) {
      return false;
    }
    for (const v of Object.values(record.fileFingerprints as Record<string, unknown>)) {
      if (typeof v !== "string") return false;
    }
  }
  return true;
}

/** F22 + N36: validate record identity and nested durable shapes without dropping damaged records in strict mode. */
function isPersistedTaskRecord(value: unknown): value is PersistedTaskRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return hasRequiredTaskFields(record) && hasValidOptionalTaskFields(record);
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
