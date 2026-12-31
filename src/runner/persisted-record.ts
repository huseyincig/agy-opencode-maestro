import { DEFAULT_STALL_THRESHOLD_MS, isBuiltinRole } from "../config.js";
import { CURRENT_PROCESS_START_TIME, type PersistedTaskRecord } from "../run-log.js";
import type { PersistedAttemptRecord, PersistedTokenPresence } from "../run-log-lock.js";
import { boundContractResult } from "../output-contract.js";
import { redactText } from "../security.js";
import { classifyErrorCategory } from "../structured.js";
import type { EffortLevel, RoleName, RoutingDecision, StructuredTaskOutput, TaskResult, TaskStatus, TokenUsage } from "../types.js";
import { ensureRequestedSkillsTracked } from "./execution-prepare.js";
import { emptyTokens } from "./helpers.js";
import { pickLineageFields } from "./lineage.js";
import type { ManagedTask, RunnerState } from "./types.js";

export type TaskResultWithExtensions = TaskResult & {
  tokenPresence?: PersistedTokenPresence;
  attempts?: PersistedAttemptRecord[];
  executionStartedAt?: number;
};

export interface PendingTaskEvidence {
  tokens: TokenUsage; costUsd: number; filesChanged: string[]; summary: string; boundaryViolation?: boolean;
  auditIncomplete?: boolean;
  auditUncertain?: boolean;
}

export const AUDIT_ERROR_MARKER = "BOUNDARY AUDIT ERROR:";
/** Puts the audit-error warning first so warning caps and cold compaction cannot drop it. */
export function leadWithAuditWarning(warnings: readonly string[], required = false): string[] {
  const marked = warnings.find((w) => w.includes(AUDIT_ERROR_MARKER)) ??
    (required ? `${AUDIT_ERROR_MARKER} prior session diff audit was incomplete.` : undefined);
  return marked === undefined ? [...warnings] : [marked, ...warnings.filter((w) => w !== marked)];
}
/** Non-violating, and matched by the "file audit timed out" checks so it keeps carrying over. */
export const AUDIT_UNCERTAIN_WARNING = "An earlier turn's file audit timed out; its file changes may be incompletely verified.";
export function leadWithAuditUncertainty(warnings: readonly string[]): string[] {
  return leadWithAuditWarning([AUDIT_UNCERTAIN_WARNING, ...warnings.filter((w) => w !== AUDIT_UNCERTAIN_WARNING)]);
}
const pendingTaskEvidenceByTask = new WeakMap<ManagedTask, PendingTaskEvidence>();
export function setPendingTaskEvidence(managed: ManagedTask, evidence: PendingTaskEvidence): void {
  pendingTaskEvidenceByTask.set(managed, {
    tokens: { ...evidence.tokens }, costUsd: evidence.costUsd,
    filesChanged: [...evidence.filesChanged], summary: evidence.summary,
    ...(evidence.boundaryViolation === true ? { boundaryViolation: true } : {}),
    ...(evidence.auditIncomplete === true ? { auditIncomplete: true } : {}),
    ...(evidence.auditUncertain === true ? { auditUncertain: true } : {}),
  });
}
export function clearPendingTaskEvidence(managed: ManagedTask): void {
  pendingTaskEvidenceByTask.delete(managed);
}

type PersistedRecordWithActions = PersistedTaskRecord & { nextActions?: string[] };

/** The run-log sanitizer passes this field through untouched, so it is bounded here, on write and on hydrate. */
function boundNextActions(actions: unknown): { nextActions?: string[] } {
  if (!Array.isArray(actions)) return {};
  const nextActions = actions.filter((a): a is string => typeof a === "string")
    .slice(0, 8).map((a) => redactText(a).slice(0, 500));
  return nextActions.length > 0 ? { nextActions } : {};
}

export function resultExtensions(result: TaskResult | undefined): TaskResultWithExtensions | undefined {
  return result as TaskResultWithExtensions | undefined;
}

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

function buildPersistedWorkspace(managed: ManagedTask, result: TaskResult | undefined) {
  const integrationState = result?.worktreeStatus?.integrationState;
  return {
    ...(integrationState ? { integrationState } : {}),
    ...(managed.workspaceRoots && managed.workspaceRoots.length > 0 ? { workspaceRoots: managed.workspaceRoots } : {}),
    ...(managed.worktreePath ? { worktreePath: managed.worktreePath } : {}),
    ...(managed.worktreeExecDir ? { worktreeExecDir: managed.worktreeExecDir } : {}),
    ...(managed.worktreeBase ? { worktreeBase: managed.worktreeBase } : {}),
    ...(managed.worktreeBaseRevision ? { worktreeBaseRevision: managed.worktreeBaseRevision } : {}),
    ...(managed.worktreeBaselineTree ? { worktreeBaselineTree: managed.worktreeBaselineTree } : {}),
    ...(managed.writeScope ? { writeScope: managed.writeScope } : {}),
    writeScopeRecorded: managed.writeScopeRecorded,
    ...(managed.agent ? { agent: managed.agent } : {}),
    ...(managed.explicitAgent ? { explicitAgent: managed.explicitAgent } : {}),
    ...(managed.requestedSkills !== undefined ? { requestedSkills: managed.requestedSkills } : {}),
  };
}

function buildPersistedOwnership(state: RunnerState, managed: ManagedTask) {
  return {
    ownerInstanceId: state.instanceId,
    ownerPid: process.pid,
    ...(CURRENT_PROCESS_START_TIME ? { ownerPidStartTime: CURRENT_PROCESS_START_TIME } : {}),
    ...(managed.writeLeaseId ? { writeLeaseId: managed.writeLeaseId } : {}),
  };
}

function buildPersistedExecution(managed: ManagedTask, result: TaskResult | undefined) {
  const ext = resultExtensions(result);
  const executionStartedAt = managed.executionStartedAt ?? ext?.executionStartedAt;
  const resolvedEffort =
    normalizeResolvedEffort(managed.resolvedEffort) ?? normalizeResolvedEffort(result?.routing?.resolvedEffort);
  return {
    turnGeneration: managed.turnGeneration,
    ...(typeof managed.sessionReused === "boolean" ? { sessionReused: managed.sessionReused } : {}),
    modelUsed: result?.modelUsed ?? managed.modelUsed,
    ...(result?.actualModelUsed ? { actualModelUsed: result.actualModelUsed } : {}),
    ...(resolvedEffort ? { resolvedEffort } : {}),
    ...(managed.permissionHash ? { permissionHash: managed.permissionHash } : {}),
    status: result?.status ?? managed.status,
    startedAt: managed.startedAt,
    updatedAt: Date.now(),
    ...(result ? { finishedAt: managed.finishedAt ?? Date.now() } : {}),
    durationMs: result?.durationMs ?? Date.now() - managed.startedAt,
    ...(result?.queueMs !== undefined ? { queueMs: result.queueMs } : {}),
    ...(result?.executionMs !== undefined ? { executionMs: result.executionMs } : {}),
    ...(executionStartedAt !== undefined ? { executionStartedAt } : {}),
    toolCount: result?.toolCount ?? managed.toolCount,
    ...(managed.permissionRejectionCount !== undefined ? { permissionRejectionCount: managed.permissionRejectionCount } : {}),
  };
}

function buildPersistedMetrics(state: RunnerState, managed: ManagedTask, result: TaskResult | undefined) {
  const ext = resultExtensions(result);
  const pending = result ? undefined : pendingTaskEvidenceByTask.get(managed);
  const tokenPresence = ext?.tokenPresence ?? managed.tokenPresence;
  return {
    tokens: result?.tokens ?? pending?.tokens ?? emptyTokens(),
    ...(tokenPresence ? { tokenPresence } : {}),
    costUsd: result?.costUsd ?? pending?.costUsd ?? 0,
    ...(result?.costProvenance ? { costProvenance: result.costProvenance } : {}),
    filesChanged: result?.filesChanged ?? pending?.filesChanged ?? [],
    summaryExcerpt: result?.summary ?? pending?.summary ?? "",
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

function boundStructured(structured: StructuredTaskOutput): StructuredTaskOutput {
  if (!structured.contract) return structured;
  const bounded = boundContractResult(structured.contract);
  if (bounded) return { ...structured, contract: bounded };
  const { contract: _contract, ...rest } = structured;
  return rest;
}

function buildPersistedOutcome(managed: ManagedTask, result: TaskResult | undefined) {
  const verification = buildPersistedVerification(result);
  const ext = resultExtensions(result);
  const attempts = ext?.attempts ?? managed.attempts;
  // An in-flight resume has no result yet; a crash must not lose the earlier turn's violation.
  const pending = result ? undefined : pendingTaskEvidenceByTask.get(managed);
  const pendingViolation = pending?.boundaryViolation === true || pending?.auditIncomplete === true;
  const warnings = result ? leadWithAuditWarning(result.warnings ?? [])
    : pending?.auditUncertain ? leadWithAuditUncertainty([]) : leadWithAuditWarning([], pending?.auditIncomplete);
  const contractOk = result?.structured?.contract?.ok;
  return {
    ...(typeof contractOk === "boolean" ? { contract: { ok: contractOk } } : {}),
    ...(pendingViolation ? { boundaryViolation: true, errorCategory: "boundary_violation" as const } : {}),
    ...(result?.routing ? { routing: result.routing } : {}),
    ...(managed.collaborationGroupId ?? result?.collaborationGroupId
      ? { collaborationGroupId: managed.collaborationGroupId ?? result?.collaborationGroupId }
      : {}),
    ...(result?.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
    ...(managed.needsReconciliation ? { needsReconciliation: true } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.errorCategory ? { errorCategory: result.errorCategory } : {}),
    ...(result?.boundaryViolation ? { boundaryViolation: true } : {}),
    ...(result?.fallbackUsed !== undefined ? { fallbackUsed: result.fallbackUsed } : {}),
    ...(result?.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    ...(result?.skillsInjected && result.skillsInjected.length > 0 ? { skillsInjected: result.skillsInjected } : {}),
    ...(result?.skillsRecommended && result.skillsRecommended.length > 0 ? { skillsRecommended: result.skillsRecommended } : {}),
    ...(result?.skillsUsed && result.skillsUsed.length > 0 ? { skillsUsed: result.skillsUsed } : {}),
    ...(result?.truncated !== undefined ? { truncated: result.truncated } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(result?.structured ? { structured: boundStructured(result.structured) } : {}),
    ...(verification ? { verification } : {}),
    ...boundNextActions(result?.nextActions),
    ...(managed.sourceRevision ? { sourceRevision: managed.sourceRevision } : {}),
    ...(managed.fileFingerprints && Object.keys(managed.fileFingerprints).length > 0
      ? { fileFingerprints: managed.fileFingerprints }
      : {}),
    ...(attempts && attempts.length > 0 ? { attempts } : {}),
  };
}

export function buildPersistedRecord(
  state: RunnerState,
  managed: ManagedTask,
  result: TaskResult | undefined,
  lockRoot: string,
): PersistedTaskRecord {
  ensureRequestedSkillsTracked(managed);
  return {
    ...buildPersistedIdentity(managed, result, lockRoot),
    ...buildPersistedWorkspace(managed, result),
    ...buildPersistedOwnership(state, managed),
    ...buildPersistedExecution(managed, result),
    ...buildPersistedMetrics(state, managed, result),
    ...pickLineageFields(managed),
    ...buildPersistedOutcome(managed, result),
  };
}

export function resolveHydratedBaseRole(rec: PersistedTaskRecord): RoleName {
  if (isBuiltinRole(rec.baseRole)) return rec.baseRole;
  if (isBuiltinRole(rec.role)) return rec.role;
  return "coder";
}

// F15-recovery: Merge the persisted bounded verification summary back into the structured output.
function reconstructStructured(
  structured: PersistedTaskRecord["structured"],
  verification: PersistedTaskRecord["verification"],
): TaskResult["structured"] {
  if (!structured && !verification) return undefined;
  const merged: NonNullable<TaskResult["structured"]> = structured ? { ...structured } : {};
  if (merged.contract) {
    const bounded = boundContractResult(merged.contract);
    if (bounded) merged.contract = bounded;
    else delete merged.contract;
  }
  if (!verification) return merged;
  const existing = merged.verification;
  const hasRichCommands = Array.isArray(existing?.verifiedCommands) && existing.verifiedCommands.length > 0;
  merged.verification = {
    ...existing,
    ...(verification.ok !== undefined ? { ok: verification.ok } : {}),
    ...(verification.verifiedByToolEvents !== undefined ? { verifiedByToolEvents: verification.verifiedByToolEvents } : {}),
    failingTests: verification.failedTests ?? existing?.failingTests ?? [],
    ...(!hasRichCommands && verification.commands
      ? { verifiedCommands: verification.commands.map((command) => ({ command })) }
      : {}),
  };
  return merged;
}

function normalizeRouting(rec: PersistedTaskRecord): RoutingDecision | undefined {
  if (!rec.routing) return undefined;
  const resolvedEffort =
    normalizeResolvedEffort(rec.routing.resolvedEffort) ?? normalizeResolvedEffort(rec.resolvedEffort);
  return resolvedEffort ? { ...rec.routing, resolvedEffort } : undefined;
}

export function buildReconstructedResult(
  rec: PersistedTaskRecord,
  baseRole: RoleName,
  status: TaskStatus,
  error: string | undefined,
): TaskResultWithExtensions {
  const structured = reconstructStructured(rec.structured, rec.verification);
  const routing = normalizeRouting(rec);
  return {
    taskId: rec.taskId,
    sessionId: rec.sessionId,
    role: rec.role,
    baseRole,
    status,
    modelUsed: rec.modelUsed,
    ...(rec.actualModelUsed ? { actualModelUsed: rec.actualModelUsed } : {}),
    fallbackUsed: rec.fallbackUsed === true,
    ...(rec.fallbackReason ? { fallbackReason: rec.fallbackReason } : {}),
    durationMs: rec.durationMs,
    ...(rec.queueMs !== undefined ? { queueMs: rec.queueMs } : {}),
    ...(rec.executionMs !== undefined ? { executionMs: rec.executionMs } : {}),
    ...(rec.executionStartedAt !== undefined ? { executionStartedAt: rec.executionStartedAt } : {}),
    ...(rec.tokenPresence ? { tokenPresence: rec.tokenPresence } : {}),
    ...(rec.attempts && rec.attempts.length > 0 ? { attempts: rec.attempts } : {}),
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
    ...boundNextActions((rec as PersistedRecordWithActions).nextActions),
    ...(error ? { error } : {}),
    ...(rec.boundaryViolation ? { boundaryViolation: true } : {}),
    ...(rec.errorCategory
      ? { errorCategory: rec.errorCategory }
      : error ? { errorCategory: classifyErrorCategory({ status, error }) } : {}),
    ...(routing ? { routing } : {}),
  };
}

function normalizeResolvedEffort(value: unknown): EffortLevel | undefined {
  return value === "fast" || value === "balanced" || value === "deep" ? value : undefined;
}

export function buildManagedTask(
  rec: PersistedTaskRecord,
  baseRole: RoleName,
  status: TaskStatus,
  recoveryRoots: string[] | undefined,
  pendingReconcile: boolean,
  reconstructed: TaskResult,
): ManagedTask {
  const resolvedEffort =
    normalizeResolvedEffort(rec.resolvedEffort) ??
    normalizeResolvedEffort(rec.routing?.resolvedEffort) ??
    normalizeResolvedEffort(reconstructed.routing?.resolvedEffort);
  const managed: ManagedTask = {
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
    worktreeBaselineTree: rec.worktreeBaselineTree,
    writeScope: rec.writeScope,
    writeScopeRecorded: rec.writeScopeRecorded === true,
    ...(rec.collaborationGroupId ? { collaborationGroupId: rec.collaborationGroupId } : {}),
    agent: rec.agent,
    explicitAgent: rec.explicitAgent,
    ...(rec.requestedSkills !== undefined ? { requestedSkills: [...rec.requestedSkills] } : {}),
    ...(rec.requestedSkills === undefined ? { legacySkillsUntracked: true } : {}),
    ...(resolvedEffort ? { resolvedEffort } : {}),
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
    ...(rec.writeLeaseId ? { writeLeaseId: rec.writeLeaseId } : {}),
    ...pickLineageFields(rec),
    ...(rec.executionStartedAt !== undefined ? { executionStartedAt: rec.executionStartedAt } : {}),
    ...(rec.tokenPresence ? { tokenPresence: rec.tokenPresence } : {}),
    ...(rec.attempts && rec.attempts.length > 0 ? { attempts: [...rec.attempts] } : {}),
    turnGeneration: typeof rec.turnGeneration === "number" && rec.turnGeneration >= 1
      ? Math.trunc(rec.turnGeneration)
      : (rec.sessionId ? 1000 : 0),
    ...(typeof rec.sessionReused === "boolean" ? { sessionReused: rec.sessionReused } : {}),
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
  return managed;
}
