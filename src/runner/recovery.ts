import { clearReconciledSessionLeases } from "../lock-leases.js";
import { isWriteRole } from "../roles.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { isOwnerProcessAlive, type PersistedTaskRecord } from "../run-log.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { captureEvidenceSnapshot } from "./handoff-freshness.js";
import { buildManagedTask, buildPersistedRecord, buildReconstructedResult, resolveHydratedBaseRole } from "./persisted-record.js";
import { interruptAndGuard } from "./session-control.js";
import type { HydratedInFlightSession, ManagedTask, ReconcileResult, RunnerState } from "./types.js";

export { buildPersistedRecord, buildReconstructedResult } from "./persisted-record.js";

export function captureResultEvidence(managed: ManagedTask, result: TaskResult | undefined): void {
  if (!result) return;
  const refs = [
    ...(result.filesChanged ?? []),
    ...(result.structured?.findings ?? []).map((f) => f.file).filter((f): f is string => Boolean(f)),
  ];
  // For read-only workers, skip fingerprinting files modified during the run window so concurrent writes
  // cannot certify pre-edit findings as valid. Always overwrite prior-turn fingerprints cleanly.
  const maxMtimeMs = !isWriteRole(managed.baseRole) ? managed.execStartedAt : undefined;
  const snap = captureEvidenceSnapshot(
    managed.worktreeExecDir ?? managed.worktreePath ?? managed.cwd,
    refs,
    20,
    { maxMtimeMs },
  );
  managed.sourceRevision = snap.revision;
  managed.fileFingerprints = snap.fileFingerprints;
}

export function persistTask(
  state: RunnerState,
  managed: ManagedTask,
  result?: TaskResult,
  opts: { strict?: boolean } = {},
): void {
  const lockRoot = managed.lockRoot ?? state.fileLocks.resolveLockRoot(managed.cwd, managed.workspaceRoots);
  managed.lockRoot = lockRoot;
  // F09: a first turn (turnGeneration <= 1) can never be a session reuse; record
  // that genuine outcome instead of leaving initial execution to inference.
  // Later turns keep whatever resume committed (or legacy unknown when unset).
  if (typeof managed.sessionReused !== "boolean" && managed.turnGeneration <= 1) managed.sessionReused = false;
  const record = buildPersistedRecord(state, managed, result, lockRoot);
  state.runLogs.saveTaskRecord(record, { strict: opts.strict });
  state.liveStatus.sync(state.tasks.values(), { immediate: true });
}

export function registerUnreconciledSession(state: RunnerState, item: HydratedInFlightSession): void {
  if (!state.hydratedInFlightSessions.some((s) => s.sessionId === item.sessionId && s.leaseId === item.leaseId)) {
    state.hydratedInFlightSessions.push(item);
  }
  const managed = state.tasks.get(item.taskId);
  if (managed) {
    managed.needsReconciliation = true;
    try {
      persistTask(state, managed, managed.result, { strict: true });
    } catch {
      // Keep in-memory reconciliation queue + quarantine active even if disk write fails.
    }
  }
}

function isInFlightStatus(status: TaskStatus): boolean {
  return status === "queued" || status === "running";
}

// D004 + F51: Do NOT hijack, interrupt or archive any task/session still owned by another LIVE
// Maestro instance/process — including terminal-status records awaiting reconciliation.
function isOwnedByOtherLiveProcess(state: RunnerState, rec: PersistedTaskRecord): boolean {
  return (
    Boolean(rec.ownerInstanceId) &&
    rec.ownerInstanceId !== state.instanceId &&
    typeof rec.ownerPid === "number" &&
    isOwnerProcessAlive(rec.ownerPid, {
      expectedStartTime: rec.ownerPidStartTime,
      recordStartedAt: rec.updatedAt ?? rec.startedAt,
      sameProcessForeignInstance: true,
    })
  );
}

// D003: Restore persisted recovery workspaceRoots/lockRoot solely for lock namespace reconciliation (never as live auth).
function resolveRecoveryRoots(rec: PersistedTaskRecord): string[] | undefined {
  if (rec.workspaceRoots && rec.workspaceRoots.length > 0) return rec.workspaceRoots;
  if (rec.lockRoot) return [rec.lockRoot];
  return undefined;
}

function hydratePersistedRecord(state: RunnerState, rec: PersistedTaskRecord): void {
  const baseRole = resolveHydratedBaseRole(rec);
  const wasInFlight = isInFlightStatus(rec.status);
  const ownsLiveWork = wasInFlight || rec.needsReconciliation === true;
  if (ownsLiveWork && isOwnedByOtherLiveProcess(state, rec)) return;

  const pendingReconcile = (wasInFlight || rec.needsReconciliation === true) && Boolean(rec.sessionId);
  const status: TaskStatus = wasInFlight ? "cancelled" : rec.status;
  const error = wasInFlight ? (rec.error ?? "MCP server restarted while task was in progress") : rec.error;
  const recoveryRoots = resolveRecoveryRoots(rec);

  if (pendingReconcile && rec.sessionId) {
    state.hydratedInFlightSessions.push({
      taskId: rec.taskId, sessionId: rec.sessionId, baseRole,
      execDir: rec.worktreeExecDir ?? rec.worktreePath ?? rec.cwd, workspaceRoots: recoveryRoots,
      ...(rec.writeLeaseId ? { leaseId: rec.writeLeaseId } : {}),
      ...(rec.ownerInstanceId ? { ownerInstanceId: rec.ownerInstanceId } : {}),
      ...(rec.ownerPid !== undefined ? { ownerPid: rec.ownerPid } : {}),
    });
  }

  const reconstructed = buildReconstructedResult(rec, baseRole, status, error);
  const managed = buildManagedTask(rec, baseRole, status, recoveryRoots, pendingReconcile, reconstructed);
  // F09: restore the genuine persisted outcome; legacy records stay unknown.
  if (typeof rec.sessionReused === "boolean") managed.sessionReused = rec.sessionReused;
  state.tasks.set(rec.taskId, managed);

  if (wasInFlight) {
    state.runLogs.saveTaskRecord({
      ...rec,
      baseRole,
      status,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
      ...(pendingReconcile ? { needsReconciliation: true } : {}),
      error,
    });
  }
}

export function hydratePersistedTasks(state: RunnerState): void {
  const records = state.runLogs.loadIndex();
  for (const rec of records) {
    if (state.tasks.has(rec.taskId)) continue;
    hydratePersistedRecord(state, rec);
  }
}

export function hasUnreconciledWriteSessions(state: RunnerState): boolean {
  return state.hydratedInFlightSessions.some((s) => isWriteRole(s.baseRole));
}

interface ReconcileClient {
  client: OpenCodeClient;
  activeSessions: string[];
}

async function resolveReconcileClient(state: RunnerState): Promise<ReconcileClient | null> {
  try {
    const client = await state.getClient();
    const activeSessions = typeof client.listActiveSessions === "function" ? await client.listActiveSessions() : [];
    return { client, activeSessions };
  } catch {
    return null;
  }
}

function clearScopedReconciledLease(
  state: RunnerState, item: HydratedInFlightSession, managed: ManagedTask | undefined, maxStartedAt: number,
): void {
  clearReconciledSessionLeases(state.dataDir, {
    sessionId: item.sessionId, taskId: item.taskId, currentInstanceId: state.instanceId, maxStartedAt,
    ...(item.leaseId ? { leaseId: item.leaseId } : {}),
    ...(item.ownerInstanceId ? { ownerInstanceId: item.ownerInstanceId } : {}),
    ...(item.ownerPid !== undefined ? { ownerPid: item.ownerPid } : {}),
  });
  if (managed && managed.needsReconciliation) {
    managed.needsReconciliation = false;
    if (item.leaseId && managed.writeLeaseId === item.leaseId) managed.writeLeaseId = undefined;
    persistTask(state, managed, managed.result);
  }
}

async function reconcileOneSession(
  state: RunnerState,
  client: OpenCodeClient,
  item: HydratedInFlightSession,
  activeSet: Set<string>,
  reconcileStartedAt: number,
): Promise<"inactive" | "interrupted" | "quarantined"> {
  const managed = state.tasks.get(item.taskId);
  if (!activeSet.has(item.sessionId)) {
    clearScopedReconciledLease(state, item, managed, reconcileStartedAt);
    return "inactive";
  }
  const confirmed = await interruptAndGuard(
    state, client, item.sessionId, item.baseRole, item.execDir, item.workspaceRoots ?? managed?.workspaceRoots,
    managed, { taskId: item.taskId, leaseId: item.leaseId, ownerInstanceId: item.ownerInstanceId, ownerPid: item.ownerPid },
  );
  if (!confirmed) return "quarantined";
  clearScopedReconciledLease(state, item, managed, reconcileStartedAt);
  return "interrupted";
}

// B02: Retain unresolved sessions in the reconciliation queue (deduped) until confirmed stopped.
function requeueUnresolvedSessions(state: RunnerState, stillPending: HydratedInFlightSession[]): void {
  for (const item of stillPending) {
    if (!state.hydratedInFlightSessions.some((s) => s.sessionId === item.sessionId && s.leaseId === item.leaseId)) {
      state.hydratedInFlightSessions.push(item);
    }
  }
}

// B02: Lift workspace quarantine for any root that now has zero unresolved write sessions.
function liftResolvedWorkspaceQuarantine(state: RunnerState, pending: HydratedInFlightSession[]): void {
  const stillQuarantinedRoots = new Set(
    state.hydratedInFlightSessions
      .filter((s) => isWriteRole(s.baseRole))
      .map((s) => state.fileLocks.resolveLockRoot(s.execDir, s.workspaceRoots)),
  );
  for (const item of pending) {
    if (!isWriteRole(item.baseRole)) continue;
    const rootKey = state.fileLocks.resolveLockRoot(item.execDir, item.workspaceRoots);
    if (!stillQuarantinedRoots.has(rootKey)) {
      state.fileLocks.unquarantine(item.execDir, item.workspaceRoots);
    }
  }
}

async function reconcilePendingSessions(
  state: RunnerState,
  pending: HydratedInFlightSession[],
): Promise<ReconcileResult> {
  const interrupted: string[] = [];
  const quarantined: string[] = [];
  const stillPending: HydratedInFlightSession[] = [];
  const reconcileStartedAt = Date.now();
  const resolved = await resolveReconcileClient(state);
  if (!resolved) {
    state.hydratedInFlightSessions.unshift(...pending);
    return { status: "unknown", checked: pending.length, interrupted, quarantined };
  }

  const activeSet = new Set(resolved.activeSessions);
  for (const item of pending) {
    const outcome = await reconcileOneSession(state, resolved.client, item, activeSet, reconcileStartedAt);
    if (outcome === "interrupted") {
      interrupted.push(item.sessionId);
    } else if (outcome === "quarantined") {
      quarantined.push(item.sessionId);
      stillPending.push(item);
    }
  }

  requeueUnresolvedSessions(state, stillPending);
  liftResolvedWorkspaceQuarantine(state, pending);

  const status: ReconcileResult["status"] = quarantined.length > 0 ? "quarantined" : "clean";
  return { status, checked: pending.length, interrupted, quarantined };
}

export async function reconcileHydratedTasks(state: RunnerState): Promise<ReconcileResult> {
  if (state.reconcilePromise) return state.reconcilePromise;
  if (state.hydratedInFlightSessions.length === 0) {
    return { status: "clean", checked: 0, interrupted: [], quarantined: [] };
  }

  const pending = state.hydratedInFlightSessions.splice(0);
  state.reconcilePromise = reconcilePendingSessions(state, pending).finally(() => {
    state.reconcilePromise = null;
  });

  return state.reconcilePromise;
}
