import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scopesConflict, toAbsoluteScopes } from "./locks.js";
import {
  acquireIndexLock,
  CURRENT_PROCESS_START_TIME,
  isOwnerProcessAlive,
  releaseIndexLock,
} from "./run-log-lock.js";
import { interruptAndGuard } from "./runner/session-control.js";
import type { RunnerState } from "./runner/types.js";

export interface WriteLeaseRecord {
  leaseId: string;
  pid: number;
  pidStartTime?: string;
  instanceId: string;
  taskId: string;
  sessionId?: string;
  needsReconciliation?: boolean;
  lockRoot: string;
  canonicalDir: string;
  canonicalScopes: string[];
  startedAt: number;
}

export interface ReconciledLeaseFilter {
  sessionId: string;
  taskId?: string;
  leaseId?: string;
  ownerInstanceId?: string;
  ownerPid?: number;
  currentInstanceId?: string;
  maxStartedAt?: number;
}

export interface CrossProcessLeaseHandle {
  leaseId: string;
  bindSession: (sessionId: string) => void;
  retainForReconciliation: () => void;
  release: () => boolean;
}

export interface AcquireCrossProcessLeaseOptions {
  dataDir: string;
  instanceId: string;
  taskId: string;
  sessionId?: string;
  lockRoot: string;
  canonicalDir: string;
  canonicalScopes: string[];
  signal?: AbortSignal;
  pollMs?: number;
  verifyDeadOwnerSession: (lease: WriteLeaseRecord) => Promise<{ canEvict: boolean; reason?: string }>;
}

const activeOwnedLeases = new Map<string, { dataDir: string; lockRoot: string; hasSession: boolean }>();
let exitHookRegistered = false;

function registerExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const [leaseId, info] of activeOwnedLeases) {
      // Never delete a lease with a bound OpenCode session on abrupt exit; leave it
      // on disk so the next process verifies/interrupts the session before reclaiming.
      if (info.hasSession) continue;
      try {
        removeLeaseRecord(info.dataDir, info.lockRoot, leaseId);
      } catch {
        // best-effort exit cleanup for pre-session leases only
      }
    }
    activeOwnedLeases.clear();
  });
}

function leaseFilePath(dataDir: string, lockRoot: string): string {
  const dir = path.join(dataDir, "locks");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = crypto.createHash("sha256").update(lockRoot).digest("hex").slice(0, 24);
  return path.join(dir, `${hash}.json`);
}

function isValidLeaseRecord(entry: unknown): entry is WriteLeaseRecord {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const r = entry as Record<string, unknown>;
  return (
    typeof r.leaseId === "string" && r.leaseId.length > 0 &&
    typeof r.pid === "number" && Number.isFinite(r.pid) &&
    typeof r.instanceId === "string" &&
    typeof r.taskId === "string" &&
    typeof r.lockRoot === "string" &&
    typeof r.canonicalDir === "string" &&
    Array.isArray(r.canonicalScopes) && r.canonicalScopes.every((s) => typeof s === "string") &&
    typeof r.startedAt === "number" && Number.isFinite(r.startedAt)
  );
}

function parseLeaseArray(filePath: string, opts: { strict?: boolean } = {}): WriteLeaseRecord[] {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    if (opts.strict) throw new Error(`Write lease file "${filePath}" is unreadable: ${(err as Error).message}`);
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    if (opts.strict) throw new Error(`Write lease file "${filePath}" contains invalid JSON: ${(err as Error).message}`);
    return [];
  }
  if (!Array.isArray(raw)) {
    if (opts.strict) throw new Error(`Write lease file "${filePath}" root must be a JSON array.`);
    return [];
  }
  const valid: WriteLeaseRecord[] = [];
  let malformed = 0;
  for (const entry of raw) {
    if (isValidLeaseRecord(entry)) valid.push(entry);
    else malformed++;
  }
  if (opts.strict && malformed > 0) {
    throw new Error(`Write lease file "${filePath}" contains ${malformed} malformed lease record(s); refusing write admission.`);
  }
  return valid;
}

function writeLeaseArrayAtomic(filePath: string, records: WriteLeaseRecord[]): void {
  if (records.length === 0) {
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
    return;
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function withLeaseFileLock<T>(dataDir: string, lockRoot: string, fn: (filePath: string) => T): T {
  const filePath = leaseFilePath(dataDir, lockRoot);
  const handle = acquireIndexLock(`${filePath}.lock`);
  try {
    return fn(filePath);
  } finally {
    releaseIndexLock(handle);
  }
}

export function readActiveWriteLeases(dataDir: string, lockRoot: string): WriteLeaseRecord[] {
  const filePath = leaseFilePath(dataDir, lockRoot);
  return parseLeaseArray(filePath);
}

export function writeLeaseRecordForTest(dataDir: string, lockRoot: string, record: WriteLeaseRecord): void {
  withLeaseFileLock(dataDir, lockRoot, (filePath) => {
    const list = parseLeaseArray(filePath);
    list.push(record);
    writeLeaseArrayAtomic(filePath, list);
  });
}

function removeLeaseRecord(dataDir: string, lockRoot: string, leaseId: string): void {
  withLeaseFileLock(dataDir, lockRoot, (filePath) => {
    const list = parseLeaseArray(filePath, { strict: true }).filter((r) => r.leaseId !== leaseId);
    writeLeaseArrayAtomic(filePath, list);
  });
}

function updateLeaseRecord(
  dataDir: string,
  lockRoot: string,
  leaseId: string,
  patch: Partial<Pick<WriteLeaseRecord, "sessionId" | "needsReconciliation">>,
): boolean {
  return withLeaseFileLock(dataDir, lockRoot, (filePath) => {
    const list = parseLeaseArray(filePath, { strict: true });
    let updated = false;
    for (const rec of list) {
      if (rec.leaseId === leaseId) {
        Object.assign(rec, patch);
        updated = true;
      }
    }
    if (updated) writeLeaseArrayAtomic(filePath, list);
    return updated;
  });
}

function isLeaseOwnerAlive(rec: WriteLeaseRecord, currentInstanceId?: string): boolean {
  return isOwnerProcessAlive(rec.pid, {
    expectedStartTime: rec.pidStartTime,
    recordStartedAt: rec.startedAt,
    sameProcessForeignInstance: currentInstanceId !== undefined && rec.instanceId !== currentInstanceId,
  });
}

function matchesReconciledLease(r: WriteLeaseRecord, filter: ReconciledLeaseFilter): boolean {
  if (r.sessionId !== filter.sessionId) return false;
  // Never evict an active healthy lease owned by a live process not awaiting reconciliation.
  const awaitingReconcile = r.needsReconciliation === true || !isLeaseOwnerAlive(r, filter.currentInstanceId);
  if (!awaitingReconcile) return false;
  if (filter.leaseId && r.leaseId !== filter.leaseId) return false;
  if (filter.taskId && r.taskId !== filter.taskId) return false;
  if (filter.ownerInstanceId && r.instanceId !== filter.ownerInstanceId) return false;
  if (filter.ownerPid !== undefined && r.pid !== filter.ownerPid) return false;
  if (filter.maxStartedAt !== undefined && r.startedAt > filter.maxStartedAt) return false;
  return true;
}

export function clearReconciledSessionLeases(dataDir: string, target: string | ReconciledLeaseFilter): void {
  const filter: ReconciledLeaseFilter = typeof target === "string" ? { sessionId: target } : target;
  if (!filter.sessionId) return;
  const dir = path.join(dataDir, "locks");
  if (!fs.existsSync(dir)) return;
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return;
  }
  for (const file of files) {
    const filePath = path.join(dir, file);
    try {
      const handle = acquireIndexLock(`${filePath}.lock`);
      try {
        const list = parseLeaseArray(filePath, { strict: true });
        const filtered = list.filter((r) => !matchesReconciledLease(r, filter));
        if (filtered.length !== list.length) writeLeaseArrayAtomic(filePath, filtered);
      } finally {
        releaseIndexLock(handle);
      }
    } catch {
      // Leave unreadable/corrupt lease files intact; never wipe on error.
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted while waiting for write lease"));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted while waiting for write lease"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function tryClaimOrFindBlockers(opts: AcquireCrossProcessLeaseOptions, leaseId: string, verifiedDeadIds: Set<string>): {
  claimed: boolean;
  liveConflicts: WriteLeaseRecord[];
  deadWithSession: WriteLeaseRecord[];
} {
  return withLeaseFileLock(opts.dataDir, opts.lockRoot, (filePath) => {
    const existing = parseLeaseArray(filePath, { strict: true });
    const kept: WriteLeaseRecord[] = [];
    const liveConflicts: WriteLeaseRecord[] = [];
    const deadWithSession: WriteLeaseRecord[] = [];
    for (const rec of existing) {
      if (rec.instanceId === opts.instanceId) {
        kept.push(rec);
        continue;
      }
      const overlaps = scopesConflict(rec.canonicalScopes, opts.canonicalScopes);
      const alive = isLeaseOwnerAlive(rec, opts.instanceId);
      if (!alive || rec.needsReconciliation === true) {
        if (!rec.sessionId || verifiedDeadIds.has(rec.leaseId)) continue; // safe to drop verified/sessionless lease
        kept.push(rec);
        if (overlaps) deadWithSession.push(rec);
        continue;
      }
      kept.push(rec);
      if (overlaps) liveConflicts.push(rec);
    }
    if (liveConflicts.length > 0 || deadWithSession.length > 0) {
      writeLeaseArrayAtomic(filePath, kept);
      return { claimed: false, liveConflicts, deadWithSession };
    }
    kept.push({
      leaseId,
      pid: process.pid,
      ...(CURRENT_PROCESS_START_TIME ? { pidStartTime: CURRENT_PROCESS_START_TIME } : {}),
      instanceId: opts.instanceId,
      taskId: opts.taskId,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      lockRoot: opts.lockRoot,
      canonicalDir: opts.canonicalDir,
      canonicalScopes: opts.canonicalScopes,
      startedAt: Date.now(),
    });
    writeLeaseArrayAtomic(filePath, kept);
    return { claimed: true, liveConflicts: [], deadWithSession: [] };
  });
}

export async function acquireCrossProcessWriteLease(
  opts: AcquireCrossProcessLeaseOptions,
): Promise<CrossProcessLeaseHandle> {
  const leaseId = `lease_${process.pid}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const verifiedDeadIds = new Set<string>();
  const pollMs = Math.max(25, opts.pollMs ?? 80);

  while (true) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new Error("Aborted before acquiring cross-process write lease");
    }
    const attempt = tryClaimOrFindBlockers(opts, leaseId, verifiedDeadIds);
    if (attempt.claimed) break;

    if (attempt.deadWithSession.length > 0) {
      for (const dead of attempt.deadWithSession) {
        const verdict = await opts.verifyDeadOwnerSession(dead);
        if (!verdict.canEvict) {
          throw new Error(
            verdict.reason ??
              `Cannot reclaim write lease from dead process pid=${dead.pid} (task=${dead.taskId}, session=${dead.sessionId}): OpenCode session could not be confirmed stopped.`,
          );
        }
        verifiedDeadIds.add(dead.leaseId);
      }
      continue;
    }

    await sleepAbortable(pollMs, opts.signal);
  }

  registerExitCleanup();
  const leaseState = { dataDir: opts.dataDir, lockRoot: opts.lockRoot, hasSession: Boolean(opts.sessionId) };
  activeOwnedLeases.set(leaseId, leaseState);
  let released = false;
  return {
    leaseId,
    bindSession(sessionId: string) {
      if (released || !sessionId) return;
      const updated = updateLeaseRecord(opts.dataDir, opts.lockRoot, leaseId, { sessionId });
      if (!updated) {
        throw new Error(`Failed to persist OpenCode session "${sessionId}" onto write lease "${leaseId}".`);
      }
      leaseState.hasSession = true;
    },
    retainForReconciliation() {
      if (released) return;
      released = true;
      activeOwnedLeases.delete(leaseId);
      try {
        updateLeaseRecord(opts.dataDir, opts.lockRoot, leaseId, { needsReconciliation: true });
      } catch {
        // Leave existing on-disk lease record intact for reconciliation.
      }
    },
    release() {
      if (released) return false;
      try {
        removeLeaseRecord(opts.dataDir, opts.lockRoot, leaseId);
      } catch {
        // Keep the lease tracked so shutdown/exit cleanup can retry removal later.
        return false;
      }
      released = true;
      activeOwnedLeases.delete(leaseId);
      return true;
    },
  };
}

export async function acquireSharedWriteOwnership(
  state: RunnerState,
  opts: {
    taskId: string;
    sessionId?: string;
    dir: string;
    writeScope: string[];
    workspaceRoots?: string[];
    signal?: AbortSignal;
    isSessionUnconfirmed?: () => boolean;
    onLeaseReleased?: () => void;
  },
): Promise<{ leaseId: string; release: () => void; bindSession: (sessionId: string) => void }> {
  const releaseInProcess = await state.fileLocks.acquire(opts.dir, opts.writeScope, opts.signal, opts.workspaceRoots);
  const canonicalDir = state.fileLocks.canonicalDir(opts.dir);
  const lockRoot = state.fileLocks.resolveLockRoot(opts.dir, opts.workspaceRoots);
  const canonicalScopes = toAbsoluteScopes(canonicalDir, opts.writeScope);
  try {
    const lease = await acquireCrossProcessWriteLease({
      dataDir: state.dataDir,
      instanceId: state.instanceId,
      taskId: opts.taskId,
      sessionId: opts.sessionId,
      lockRoot,
      canonicalDir,
      canonicalScopes,
      signal: opts.signal,
      verifyDeadOwnerSession: async (dead) => verifyOrInterruptDeadOwnerSession(state, dead),
    });
    let released = false;
    return {
      leaseId: lease.leaseId,
      bindSession: (sid: string) => lease.bindSession(sid),
      release: () => {
        if (released) return;
        released = true;
        if (opts.isSessionUnconfirmed?.()) {
          lease.retainForReconciliation();
        } else {
          const removed = lease.release();
          if (removed) opts.onLeaseReleased?.();
        }
        releaseInProcess();
      },
    };
  } catch (err) {
    releaseInProcess();
    throw err;
  }
}

async function verifyOrInterruptDeadOwnerSession(
  state: RunnerState,
  dead: WriteLeaseRecord,
): Promise<{ canEvict: boolean; reason?: string }> {
  if (!dead.sessionId) return { canEvict: true };
  let client;
  let activeSessions: string[];
  try {
    client = await state.getClient();
    activeSessions = typeof client.listActiveSessions === "function" ? await client.listActiveSessions() : [];
  } catch {
    return {
      canEvict: false,
      reason: `Cannot safely reclaim write lease from dead process pid=${dead.pid} (session=${dead.sessionId}): OpenCode active session state is unreachable.`,
    };
  }
  if (!activeSessions.includes(dead.sessionId)) {
    return { canEvict: true };
  }
  const confirmed = await interruptAndGuard(
    state,
    client,
    dead.sessionId,
    "coder",
    dead.canonicalDir,
    [dead.lockRoot],
    undefined,
    { taskId: dead.taskId, leaseId: dead.leaseId, ownerInstanceId: dead.instanceId, ownerPid: dead.pid },
  );
  if (confirmed) return { canEvict: true };
  return {
    canEvict: false,
    reason: `Dead process pid=${dead.pid} still has active OpenCode session "${dead.sessionId}" that could not be confirmed interrupted; workspace quarantined.`,
  };
}
