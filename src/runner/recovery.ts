import { DEFAULT_STALL_THRESHOLD_MS, isBuiltinRole } from "../config.js";
import { clearReconciledSessionLeases } from "../lock-leases.js";
import { isWriteRole } from "../roles.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { isProcessAlive, type PersistedTaskRecord } from "../run-log.js";
import { classifyErrorCategory } from "../structured.js";
import type { RoleName, TaskResult, TaskStatus } from "../types.js";
import { captureEvidenceSnapshot } from "./handoff-freshness.js";
import { emptyTokens } from "./helpers.js";
import { interruptAndGuard } from "./session-control.js";
import type { HydratedInFlightSession, ManagedTask, ReconcileResult, RunnerState } from "./types.js";

function buildPersistedIdentity(managed: ManagedTask, result: TaskResult | undefined, lockRoot: string) {
  return {
    taskId: managed.taskId,
    sessionId: result?.sessionId ?? managed.sessionId,
    role: result?.role ?? managed.role,
    baseRole: result?.baseRole ?? managed.baseRole,
    cwd: managed.cwd,
    lockRoot,
  };
}

function buildPersistedWorkspace(managed: ManagedTask) {
  return {
    ...(managed.workspaceRoots && managed.workspaceRoots.length > 0 ? { workspaceRoots: managed.workspaceRoots } : {}),
    ...(managed.worktreePath ? { worktreePath: managed.worktreePath } : {}),
    ...(managed.worktreeExecDir ? { worktreeExecDir: managed.worktreeExecDir } : {}),
    ...(managed.worktreeBase ? { worktreeBase: managed.worktreeBase } : {}),
    ...(managed.worktreeBaseRevision ? { worktreeBaseRevision: managed.worktreeBaseRevision } : {}),
    ...(managed.writeScope ? { writeScope: managed.writeScope } : {}),
    writeScopeRecorded: managed.writeScopeRecorded,
    ...(managed.agent ? { agent: managed.agent } : {}),
    ...(managed.explicitAgent ? { explicitAgent: managed.explicitAgent } : {}),
    ...(managed.requestedSkills && managed.requestedSkills.length > 0 ? { requestedSkills: managed.requestedSkills } : {}),
  };
}

function buildPersistedOwnership(state: RunnerState) {
  return {
    ownerInstanceId: state.instanceId,
    ownerPid: process.pid,
  };
}

function buildPersistedExecution(managed: ManagedTask, result: TaskResult | undefined) {
  return {
    modelUsed: result?.modelUsed ?? managed.modelUsed,
    ...(result?.actualModelUsed ? { actualModelUsed: result.actualModelUsed } : {}),
    ...(managed.permissionHash ? { permissionHash: managed.permissionHash } : {}),
    status: result?.status ?? managed.status,
    startedAt: managed.startedAt,
    updatedAt: Date.now(),
    ...(result ? { finishedAt: managed.finishedAt ?? Date.now() } : {}),
    durationMs: result?.durationMs ?? Date.now() - managed.startedAt,
    ...(result?.queueMs !== undefined ? { queueMs: result.queueMs } : {}),
    ...(result?.executionMs !== undefined ? { executionMs: result.executionMs } : {}),
    toolCount: result?.toolCount ?? managed.toolCount,
    ...(managed.permissionRejectionCount !== undefined ? { permissionRejectionCount: managed.permissionRejectionCount } : {}),
  };
}

function buildPersistedMetrics(state: RunnerState, managed: ManagedTask, result: TaskResult | undefined) {
  return {
    tokens: result?.tokens ?? emptyTokens(),
    costUsd: result?.costUsd ?? 0,
    filesChanged: result?.filesChanged ?? [],
    summaryExcerpt: result?.summary ?? "",
    logPath: result?.logPath ?? state.runLogs.getLogPath(managed.taskId),
  };
}

function buildPersistedVerification(result: TaskResult | undefined): PersistedTaskRecord["verification"] {
  const v = result?.structured?.verification;
  if (!v || typeof v.ok !== "boolean") return undefined;
  return {
    ok: v.ok,
    ...(v.verifiedCommands && v.verifiedCommands.length > 0 ? { commands: v.verifiedCommands.map((c) => c.command) } : {}),
    ...(v.failingTests && v.failingTests.length > 0 ? { failedTests: v.failingTests } : {}),
    ...(v.verifiedByToolEvents !== undefined ? { verifiedByToolEvents: v.verifiedByToolEvents } : {}),
  };
}

function buildPersistedOutcome(managed: ManagedTask, result: TaskResult | undefined) {
  const verification = buildPersistedVerification(result);
  return {
    ...(result?.routing ? { routing: result.routing } : {}),
    ...(managed.collaborationGroupId ?? result?.collaborationGroupId
      ? { collaborationGroupId: managed.collaborationGroupId ?? result?.collaborationGroupId }
      : {}),
    ...(result?.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
    ...(managed.needsReconciliation ? { needsReconciliation: true } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.fallbackUsed !== undefined ? { fallbackUsed: result.fallbackUsed } : {}),
    ...(result?.skillsInjected && result.skillsInjected.length > 0 ? { skillsInjected: result.skillsInjected } : {}),
    ...(result?.skillsRecommended && result.skillsRecommended.length > 0 ? { skillsRecommended: result.skillsRecommended } : {}),
    ...(result?.skillsUsed && result.skillsUsed.length > 0 ? { skillsUsed: result.skillsUsed } : {}),
    ...(result?.truncated !== undefined ? { truncated: result.truncated } : {}),
    ...(result?.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    ...(result?.structured ? { structured: result.structured } : {}),
    ...(verification ? { verification } : {}),
    ...(managed.sourceRevision ? { sourceRevision: managed.sourceRevision } : {}),
    ...(managed.fileFingerprints && Object.keys(managed.fileFingerprints).length > 0
      ? { fileFingerprints: managed.fileFingerprints }
      : {}),
  };
}

function captureResultEvidence(managed: ManagedTask, result: TaskResult | undefined): void {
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
  captureResultEvidence(managed, result);
  const lockRoot = managed.lockRoot ?? state.fileLocks.resolveLockRoot(managed.cwd, managed.workspaceRoots);
  managed.lockRoot = lockRoot;
  const record: PersistedTaskRecord = {
    ...buildPersistedIdentity(managed, result, lockRoot),
    ...buildPersistedWorkspace(managed),
    ...buildPersistedOwnership(state),
    ...buildPersistedExecution(managed, result),
    ...buildPersistedMetrics(state, managed, result),
    ...buildPersistedOutcome(managed, result),
  };
  state.runLogs.saveTaskRecord(record, { strict: opts.strict });
  state.liveStatus.sync(state.tasks.values(), { immediate: true });
}

export function registerUnreconciledSession(
  state: RunnerState,
  item: {
    taskId: string;
    sessionId: string;
    baseRole: RoleName;
    execDir: string;
    workspaceRoots?: string[];
  },
): void {
  if (!state.hydratedInFlightSessions.some((s) => s.sessionId === item.sessionId)) {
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

function resolveHydratedBaseRole(rec: PersistedTaskRecord): RoleName {
  if (isBuiltinRole(rec.baseRole)) return rec.baseRole;
  if (isBuiltinRole(rec.role)) return rec.role;
  return "explorer";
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
    isProcessAlive(rec.ownerPid)
  );
}

// D003: Restore persisted recovery workspaceRoots/lockRoot solely for lock namespace reconciliation (never as live auth).
function resolveRecoveryRoots(rec: PersistedTaskRecord): string[] | undefined {
  if (rec.workspaceRoots && rec.workspaceRoots.length > 0) return rec.workspaceRoots;
  if (rec.lockRoot) return [rec.lockRoot];
  return undefined;
}

// F15-recovery: Merge the persisted bounded verification summary back into the structured
// output (TaskResult has no separate top-level verification field).
function reconstructStructured(
  structured: PersistedTaskRecord["structured"],
  verification: PersistedTaskRecord["verification"],
): TaskResult["structured"] {
  if (!structured && !verification) return undefined;
  const merged: NonNullable<TaskResult["structured"]> = structured ? { ...structured } : {};
  if (!verification) return merged;
  const existing = merged.verification;
  const hasRichCommands = Array.isArray(existing?.verifiedCommands) && existing.verifiedCommands.length > 0;
  merged.verification = {
    ...existing,
    ...(verification.ok !== undefined ? { ok: verification.ok } : {}),
    ...(verification.verifiedByToolEvents !== undefined
      ? { verifiedByToolEvents: verification.verifiedByToolEvents }
      : {}),
    failingTests: verification.failedTests ?? existing?.failingTests ?? [],
    ...(!hasRichCommands && verification.commands
      ? { verifiedCommands: verification.commands.map((command) => ({ command })) }
      : {}),
  };
  return merged;
}

function buildReconstructedResult(
  rec: PersistedTaskRecord,
  baseRole: RoleName,
  status: TaskStatus,
  error: string | undefined,
): TaskResult {
  const structured = reconstructStructured(rec.structured, rec.verification);
  return {
    taskId: rec.taskId,
    sessionId: rec.sessionId,
    role: rec.role,
    baseRole,
    status,
    modelUsed: rec.modelUsed,
    ...(rec.actualModelUsed ? { actualModelUsed: rec.actualModelUsed } : {}),
    // F15-recovery: Restore persisted evidence fields, with safe defaults for legacy records.
    fallbackUsed: rec.fallbackUsed === true,
    durationMs: rec.durationMs,
    ...(rec.queueMs !== undefined ? { queueMs: rec.queueMs } : {}),
    ...(rec.executionMs !== undefined ? { executionMs: rec.executionMs } : {}),
    skillsInjected: rec.skillsInjected ?? [],
    ...(rec.skillsRecommended !== undefined ? { skillsRecommended: rec.skillsRecommended } : {}),
    ...(rec.skillsUsed !== undefined ? { skillsUsed: rec.skillsUsed } : {}),
    summary: rec.summaryExcerpt,
    truncated: rec.truncated === true,
    logPath: rec.logPath,
    toolCount: rec.toolCount,
    tokens: rec.tokens ?? emptyTokens(),
    costUsd: rec.costUsd ?? 0,
    filesChanged: rec.filesChanged ?? [],
    ...(rec.worktreePath ? { worktreePath: rec.worktreePath } : {}),
    ...(rec.collaborationGroupId ? { collaborationGroupId: rec.collaborationGroupId } : {}),
    ...(rec.pendingQuestion ? { pendingQuestion: rec.pendingQuestion } : {}),
    warnings: rec.warnings ?? [],
    ...(structured ? { structured } : {}),
    ...(error ? { error } : {}),
    ...(error ? { errorCategory: classifyErrorCategory({ status, error }) } : {}),
    ...(rec.routing ? { routing: rec.routing } : {}),
  };
}

function buildManagedTask(
  rec: PersistedTaskRecord,
  baseRole: RoleName,
  status: TaskStatus,
  recoveryRoots: string[] | undefined,
  pendingReconcile: boolean,
  reconstructed: TaskResult,
): ManagedTask {
  return {
    taskId: rec.taskId,
    role: rec.role,
    baseRole,
    cwd: rec.cwd,
    lockRoot: rec.lockRoot,
    workspaceRoots: recoveryRoots,
    worktreePath: rec.worktreePath,
    worktreeExecDir: rec.worktreeExecDir,
    worktreeBase: rec.worktreeBase,
    worktreeBaseRevision: rec.worktreeBaseRevision,
    writeScope: rec.writeScope,
    writeScopeRecorded: rec.writeScopeRecorded === true,
    ...(rec.collaborationGroupId ? { collaborationGroupId: rec.collaborationGroupId } : {}),
    agent: rec.agent,
    explicitAgent: rec.explicitAgent,
    requestedSkills: rec.requestedSkills,
    sourceRevision: rec.sourceRevision,
    fileFingerprints: rec.fileFingerprints,
    hydratedFromDisk: true,
    sessionId: rec.sessionId,
    modelUsed: rec.modelUsed,
    permissionHash: rec.permissionHash,
    stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    status,
    phase: status,
    pendingQuestion: rec.pendingQuestion,
    needsReconciliation: pendingReconcile,
    turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(),
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt ?? rec.updatedAt ?? rec.startedAt,
    lastEventAt: rec.updatedAt ?? rec.finishedAt ?? rec.startedAt,
    lastProgressAt: rec.updatedAt ?? rec.finishedAt ?? rec.startedAt,
    toolCount: rec.toolCount ?? 0,
    ...(rec.permissionRejectionCount !== undefined ? { permissionRejectionCount: rec.permissionRejectionCount } : {}),
    reasoningChars: 0,
    outputChars: 0,
    activeToolCalls: 0,
    activeBackgroundJobs: 0,
    timeoutExtendedMs: 0,
    recentBreadcrumbs: [],
    abortController: new AbortController(),
    promise: Promise.resolve(reconstructed),
    result: reconstructed,
  };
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
      taskId: rec.taskId,
      sessionId: rec.sessionId,
      baseRole,
      execDir: rec.worktreeExecDir ?? rec.worktreePath ?? rec.cwd,
      workspaceRoots: recoveryRoots,
    });
  }

  const reconstructed = buildReconstructedResult(rec, baseRole, status, error);
  const managed = buildManagedTask(rec, baseRole, status, recoveryRoots, pendingReconcile, reconstructed);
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

async function reconcileOneSession(
  state: RunnerState,
  client: OpenCodeClient,
  item: HydratedInFlightSession,
  activeSet: Set<string>,
): Promise<"inactive" | "interrupted" | "quarantined"> {
  const managed = state.tasks.get(item.taskId);
  if (!activeSet.has(item.sessionId)) {
    clearReconciledSessionLeases(state.dataDir, item.sessionId);
    if (managed && managed.needsReconciliation) {
      managed.needsReconciliation = false;
      persistTask(state, managed, managed.result);
    }
    return "inactive";
  }
  const confirmed = await interruptAndGuard(
    state,
    client,
    item.sessionId,
    item.baseRole,
    item.execDir,
    item.workspaceRoots ?? managed?.workspaceRoots,
    managed,
  );
  if (!confirmed) return "quarantined";
  clearReconciledSessionLeases(state.dataDir, item.sessionId);
  if (managed) {
    managed.needsReconciliation = false;
    persistTask(state, managed, managed.result);
  }
  return "interrupted";
}

// B02: Retain unresolved sessions in the reconciliation queue (deduped) until confirmed stopped.
function requeueUnresolvedSessions(state: RunnerState, stillPending: HydratedInFlightSession[]): void {
  for (const item of stillPending) {
    if (!state.hydratedInFlightSessions.some((s) => s.sessionId === item.sessionId)) {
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
  const resolved = await resolveReconcileClient(state);
  if (!resolved) {
    state.hydratedInFlightSessions.unshift(...pending);
    return { status: "unknown", checked: pending.length, interrupted, quarantined };
  }

  const activeSet = new Set(resolved.activeSessions);
  for (const item of pending) {
    const outcome = await reconcileOneSession(state, resolved.client, item, activeSet);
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
