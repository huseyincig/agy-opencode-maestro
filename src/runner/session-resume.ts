import fs from "node:fs";
import { getEffectiveRoleConfig, getUserConfigPath, isBuiltinRole, loadEffectiveConfig } from "../config.js";
import type { OpenCodeClient, PromptSkillAttachment } from "../opencode/client.js";
import { buildRoleInstructions, compileRolePermissions, isWriteRole } from "../roles.js";
import { formatModelRef, parseModelString, redactText, resolveSafeCwd } from "../security.js";
import { beginAttempt, cloneAttempts, credentialLabelForModel, finishAttempt, recordSkippedAttempt, statusFromTaskStatus } from "./attempt-ledger.js";
import { appendPreviousSession } from "./lineage.js";
import { extractStructuredOutput } from "../structured.js";
import type { RoleName, TaskResult, VerifiedCommandRecord } from "../types.js";
import { acquireExecutionSlots } from "./admission.js";
import { reconcileBatchManifestTask } from "./async-batch-manifest.js";
import { attachNextActions } from "./execution-finalize.js";
import { autoPublishCollaborationOutcome, prepareResumedCollaborationContext } from "./collaboration-auto.js";
import {
  buildSessionIdempotencyId, computePermissionHash, createExecutionDeadline,
  extractModelBaseKey, signalResumeChange, snapshotTaskProgress, type ExecutionDeadlineController,
} from "./helpers.js";
import { fenceRawUpstreamContext } from "./handoff.js";
import { lookupDefaultWriteAgent } from "./execution-helpers.js";
import { captureResultEvidence, hasUnreconciledWriteSessions, persistTask, reconcileHydratedTasks } from "./recovery.js";
import {
  absorbResumePartialEvidence, appendResumeRunLogSafely, archiveOrphanedFreshSession, assertResumedModelNotCoolingDown,
  boundedSkillsUsed, cleanupResumeWorktreeIfComplete, collectResumeFileAudit, injectResumedSkillInstructions,
  isPrevModelCoolingDown, isResumeModelAuthorized, isStateTaskActive, planResumedSkills, raceResumePrepWithAbort,
  reauditInheritedWorktreeViolation, reserveRotatedTurnGeneration, resolveResumePreferredVariant, resumePrepTimeout, verifySessionReusable,
  type RotationReason, type SteerTaskResult,
} from "./resume-helpers.js";
import { handleResumeFailure, buildResumePriorFailureResult, captureResumePriorEvidence, carryResumeAuditUncertainty, type ResumePriorEvidence } from "./resume-failure.js";
import { clearPendingTaskEvidence, setPendingTaskEvidence } from "./persisted-record.js";
import { runSessionTurn } from "./session-turn.js";
import { pruneTaskMap } from "./task-store.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { attachTaskWorktreeStatus } from "./worktree-status.js";

type Reconcile = Awaited<ReturnType<typeof reconcileHydratedTasks>>;

export interface PrepState {
  state: RunnerState; t: ManagedTask; taskId: string; message: string; delivery: "steer" | "queue";
  timeoutMsOverride?: number; liveMcpRoots?: string[]; allowCwdFallback: boolean; prepAbort: AbortController;
  client?: OpenCodeClient; userPolicy?: ReturnType<typeof loadEffectiveConfig>;
  config?: ReturnType<typeof loadEffectiveConfig>; roleCfg?: ReturnType<typeof getEffectiveRoleConfig>;
  baseRole?: RoleName; timeoutMs?: number; execDir?: string; currentHash?: string;
  resumedSessionId?: string; resumedModelUsed?: string; rotatedSession: boolean; rotationReason?: RotationReason;
  createdFreshSessionId?: string; prepWarnings: string[]; effectiveAgent?: string;
  configCapturedAtMs?: number; skillsInjected: string[]; skillsRecommended: string[]; nativeSkillAttachments: PromptSkillAttachment[];
  priorEvidence?: ResumePriorEvidence;
}

export interface TurnRunState {
  logPath: string; warnings: string[]; deadline: ExecutionDeadlineController;
  releaseSlots: (() => void) | null; capturedPreDirty?: Map<string, string>;
  ssePartial?: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] };
  capturedBaseline?: { count: number; ids: Set<string> };
  resumeExecStartMs?: number; resumeQueueMs?: number; turnDispatched: boolean;
  resumeAttemptSeq?: number;
}

async function runResumePrep(prep: PrepState, timeoutBudgetMs: number): Promise<void> {
  const { state, t, taskId, prepAbort } = prep;
  const client = await raceResumePrepWithAbort(
    state.getClient(), prepAbort.signal, "Resume preparation timed out while waiting for the OpenCode client.",
  );
  prep.client = client;
  if (prepAbort.signal.aborted) throw new Error("Resume was cancelled before starting.");
  const reconcileResult = await raceResumePrepWithAbort(
    reconcileHydratedTasks(state), prepAbort.signal, "Resume preparation timed out while reconciling OpenCode sessions.",
  );
  if (prepAbort.signal.aborted) throw new Error("Resume was cancelled before starting.");
  if (t.needsReconciliation) {
    throw new Error(`Cannot resume task "${taskId}" while its previous OpenCode session has not been confirmed stopped (reconciliation pending).`);
  }
  if (t.worktreePath && !fs.existsSync(t.worktreePath)) {
    throw new Error(`Cannot resume task "${taskId}": its isolated worktree "${t.worktreePath}" no longer exists.`);
  }
  if (t.worktreeExecDir && !fs.existsSync(t.worktreeExecDir)) {
    throw new Error(`Cannot resume task "${taskId}": its isolated worktree directory "${t.worktreeExecDir}" no longer exists.`);
  }
  loadResumeBasics(prep, reconcileResult, timeoutBudgetMs);
  await prepareResumedSession(prep);
  if (prepAbort.signal.aborted) throw new Error("Resume was cancelled before starting.");
  commitResumeState(prep);
}

function loadResumeBasics(prep: PrepState, reconcileResult: Reconcile, timeoutBudgetMs: number): void {
  const { state, t, taskId, liveMcpRoots } = prep;
  const userPolicy = loadEffectiveConfig({ dataDir: state.dataDir, strictUserPolicy: true });
  prep.userPolicy = userPolicy;
  // D009: Authorize resume against LIVE MCP roots (when provided) + LIVE userPolicy, never stale cached roots.
  const effectiveMcpRoots = liveMcpRoots !== undefined ? liveMcpRoots : t.mcpRoots;
  resolveSafeCwd({
    explicitCwd: t.cwd,
    mcpRoots: effectiveMcpRoots,
    pluginRoot: state.pluginRoot,
    fallbackCwd: prep.allowCwdFallback ? process.cwd() : undefined,
    allowExternalCwd: userPolicy.allowExternalCwd,
    allowedExternalRoots: userPolicy.allowedExternalRoots,
    requireAuthorizedRoot: true,
  });
  prep.execDir = t.worktreeExecDir ?? t.worktreePath ?? t.cwd;
  const config = loadEffectiveConfig({ dataDir: state.dataDir, cwd: t.cwd, strictUserPolicy: true });
  prep.config = config;
  prep.configCapturedAtMs = Date.now();
  prep.timeoutMs = timeoutBudgetMs;
  const roleCfg = getEffectiveRoleConfig(config, t.role);
  prep.roleCfg = roleCfg;
  prep.baseRole = roleCfg.baseRole;
  assertResumeRoleConfig(state, t, config, roleCfg.baseRole, taskId, reconcileResult);
}

function assertResumeRoleConfig(
  state: RunnerState, t: ManagedTask, config: ReturnType<typeof loadEffectiveConfig>, baseRole: RoleName,
  taskId: string, reconcileResult: Reconcile,
): void {
  if (!isBuiltinRole(t.role) && !Object.prototype.hasOwnProperty.call(config.customRoles, t.role)) {
    throw new Error(`Cannot resume task "${taskId}": custom role "${t.role}" no longer exists in configuration.`);
  }
  if (hasUnknownWriteResumeState(baseRole, t, reconcileResult, state)) {
    throw new Error(`Cannot safely resume ${baseRole} task "${taskId}" while OpenCode Server active session state is unknown (pre-restart write task reconciliation pending).`);
  }
  if (isWriteRole(baseRole) && !t.writeScopeRecorded) {
    throw new Error(`Cannot safely resume legacy ${baseRole} task "${taskId}": persisted record predates writeScope tracking. Start a fresh task with explicit writeScope instead.`);
  }
}

function hasUnknownWriteResumeState(baseRole: RoleName, t: ManagedTask, reconcileResult: Reconcile, state: RunnerState): boolean {
  if (!isWriteRole(baseRole) || t.worktreePath || reconcileResult.status !== "unknown") return false;
  return hasUnreconciledWriteSessions(state);
}

async function prepareResumedSession(prep: PrepState): Promise<void> {
  const { state, t, config, roleCfg, baseRole } = prep;
  const effectiveConfig = config!;
  const effectiveRoleCfg = roleCfg!;
  const currentPermissions = compileRolePermissions(baseRole!, {
    allowedWriteGlobs: effectiveRoleCfg.allowedWriteGlobs,
    allowedShellPatterns: effectiveRoleCfg.allowedShellPatterns,
    extraMcpAllows: effectiveRoleCfg.extraMcpAllows,
    writeScope: t.writeScope,
  });
  const explicitOrConfiguredAgent = t.explicitAgent ?? effectiveRoleCfg.agent ?? undefined;
  if (explicitOrConfiguredAgent !== undefined) prep.effectiveAgent = explicitOrConfiguredAgent;
  else {
    const lookup = await lookupDefaultWriteAgent(prep.client!, t.cwd, baseRole!, prep.prepAbort.signal);
    prep.effectiveAgent = lookup.ok ? lookup.agent : t.agent;
  }
  prep.currentHash = computePermissionHash(
    currentPermissions, effectiveConfig.strictModelPolicy, [effectiveRoleCfg.model, ...effectiveRoleCfg.fallbacks],
    { allowAdHocModelOverride: effectiveConfig.allowAdHocModelOverride, agent: prep.effectiveAgent ?? null,
      variantsByEffort: effectiveRoleCfg.variantsByEffort },
  );
  const modelStillAuthorized = isResumeModelAuthorized(effectiveConfig, effectiveRoleCfg, t.modelUsed);
  const prevModelCoolingDown = isPrevModelCoolingDown(state, t.modelUsed);
  const agentDrifted = (t.agent ?? undefined) !== prep.effectiveAgent;
  const policyDrifted = !t.permissionHash || t.permissionHash !== prep.currentHash ||
    !modelStillAuthorized || prevModelCoolingDown || agentDrifted;
  prep.resumedSessionId = t.sessionId!; prep.resumedModelUsed = t.modelUsed;
  prep.skillsInjected = [...(t.result?.skillsInjected ?? [])]; prep.skillsRecommended = [...(t.result?.skillsRecommended ?? [])];
  const priorSummary = t.result?.summary ?? ""; prep.prepWarnings = [...effectiveConfig.warnings];
  // An integrated/removed worktree leaves the old session bound to a directory that is gone.
  if (t.sessionDirectoryChanged === true || policyDrifted) {
    prep.rotationReason = t.sessionDirectoryChanged === true ? "worktree_removed" : "policy_or_model_drift";
    await rotateResumeSession(prep, currentPermissions, priorSummary);
    return;
  }
  const reuse = await verifySessionReusable({
    state, client: prep.client!, sessionId: t.sessionId!, cwd: t.cwd,
    modelUsed: t.modelUsed, signal: prep.prepAbort.signal,
  });
  if (!reuse.reusable) {
    prep.prepWarnings.push(reuse.warning);
    prep.rotationReason = reuse.reason;
    await rotateResumeSession(prep, currentPermissions, priorSummary);
  }
}

async function rotateResumeSession(
  prep: PrepState,
  currentPermissions: ReturnType<typeof compileRolePermissions>,
  priorSummary: string,
): Promise<void> {
  const { state, t, client, config, roleCfg, baseRole, taskId, message, prepAbort } = prep;
  const resolvedModels = await state.models.resolveModelChain({
    directory: t.cwd,
    role: t.role,
    config: config!,
    preferredVariant: resolveResumePreferredVariant(t, roleCfg!, prep.rotationReason),
    userConfigPath: getUserConfigPath(state.dataDir),
    signal: prepAbort.signal,
  });
  if (resolvedModels.warnings.length > 0) prep.prepWarnings.push(...resolvedModels.warnings);
  const freshModel = resolvedModels.selected;
  const rotGen = reserveRotatedTurnGeneration(state, t);
  const freshSession = await client!.createSession(
    {
      id: buildSessionIdempotencyId(taskId, rotGen, "rot"),
      directory: prep.execDir!,
      title: `[aom:${t.role}:resumed] ${message.replace(/\s+/g, " ").slice(0, 50)}`,
      model: freshModel,
      agent: prep.effectiveAgent,
      permissions: currentPermissions,
      metadata: { source: "agy-opencode-maestro", role: t.role, baseRole: baseRole!, taskId, rotatedFrom: t.sessionId },
    },
    prepAbort.signal,
  );
  prep.createdFreshSessionId = freshSession.id;
  const roleInstructions = buildRoleInstructions(baseRole!, {
    roleDisplayName: t.role,
    customInstructions: roleCfg!.instructions ?? undefined,
    outputFormat: roleCfg!.outputFormat,
    writeScope: t.writeScope,
    upstreamContext: priorSummary
      ? `### Prior turn summary for task "${taskId}"\n${fenceRawUpstreamContext(priorSummary.slice(0, 4000))}`
      : undefined,
  });
  await client!.putSessionInstruction(freshSession.id, "agy-role", roleInstructions, prepAbort.signal);
  // F04: Re-inject the current role/task skills only for a freshly rotated session.
  const skillPlan = await planResumedSkills({
    state, client: client!, managed: t, roleDefaultSkills: roleCfg!.defaultSkills, signal: prepAbort.signal,
  });
  prep.prepWarnings.push(...skillPlan.warnings);
  await injectResumedSkillInstructions(client!, freshSession.id, skillPlan, prepAbort.signal);
  prep.skillsInjected = skillPlan.skillsInjected; prep.skillsRecommended = skillPlan.skillsRecommended;
  prep.nativeSkillAttachments = skillPlan.nativeSkillAttachments;
  prep.resumedSessionId = freshSession.id; prep.resumedModelUsed = formatModelRef(freshModel); prep.rotatedSession = true;
}

function commitResumeState(prep: PrepState): void {
  const { state, t, baseRole, config, currentHash, resumedSessionId, resumedModelUsed, effectiveAgent } = prep;
  // D006: Commit in-memory task mutations ONLY together with strict persistence; rollback cleanly if persist fails!
  const snapshot = {
    baseRole: t.baseRole, agent: t.agent, stallThresholdMs: t.stallThresholdMs, sessionId: t.sessionId,
    modelUsed: t.modelUsed, permissionHash: t.permissionHash, status: t.status, phase: t.phase,
    finishedAt: t.finishedAt, pendingQuestion: t.pendingQuestion, result: t.result,
    sourceRevision: t.sourceRevision, fileFingerprints: t.fileFingerprints,
    execStartedAt: t.execStartedAt, turnStartedAt: t.turnStartedAt, hydratedFromDisk: t.hydratedFromDisk,
    previousSessionIds: t.previousSessionIds, rotationReason: t.rotationReason, sessionReused: t.sessionReused,
    sessionDirectoryChanged: t.sessionDirectoryChanged,
  };
  prep.priorEvidence = prep.priorEvidence ?? captureResumePriorEvidence(t);
  if (prep.priorEvidence) setPendingTaskEvidence(t, prep.priorEvidence);
  t.baseRole = baseRole!;
  t.agent = effectiveAgent;
  t.stallThresholdMs = config!.stallThresholdMs;
  // F09: record the genuine resume outcome before the strict persist below. A
  // rotated session is fresh (never reused) even though turnGeneration rose.
  if (prep.rotatedSession) {
    appendPreviousSession(t, t.sessionId, prep.rotationReason as never);
    t.sessionReused = false;
  } else {
    t.sessionReused = true;
  }
  t.sessionId = resumedSessionId;
  t.sessionDirectoryChanged = false;
  t.modelUsed = resumedModelUsed!;
  t.permissionHash = currentHash;
  t.status = "queued";
  t.phase = "queued";
  t.hydratedFromDisk = false;
  t.finishedAt = undefined;
  t.pendingQuestion = undefined;
  t.result = undefined;
  // F13: A resumed turn starts fresh; keep the prior turn's execution boundary out of its queue metric.
  t.execStartedAt = undefined;
  t.turnStartedAt = Date.now();
  t.lastEventAt = t.turnStartedAt;
  try {
    persistTask(state, t, undefined, { strict: true });
  } catch (persistErr) {
    Object.assign(t, snapshot);
    clearPendingTaskEvidence(t);
    throw persistErr;
  }
}

function checkResumeDispatchGates(prep: PrepState, needsWriteLock: boolean): void {
  const { state, t, taskId, resumedModelUsed } = prep;
  // D011 + D016: Final dispatch gate AFTER acquiring slots — verify quarantine, reconciliation, and live cooldown.
  if (needsWriteLock && state.fileLocks.isQuarantined(t.cwd, t.workspaceRoots)) {
    throw new Error(`Workspace "${t.cwd}" entered quarantine while resumed task was waiting for slots.`);
  }
  if (t.needsReconciliation) {
    throw new Error(`Task "${taskId}" has pending session reconciliation and cannot dispatch.`);
  }
  if (!resumedModelUsed) return;
  assertResumedModelNotCoolingDown(state, resumedModelUsed);
}

async function runResumedSessionTurn(prep: PrepState, run: TurnRunState): Promise<TaskResult> {
  const { state, t, client, config, roleCfg, baseRole, resumedSessionId, resumedModelUsed, execDir, message, delivery } = prep;
  const collab = prepareResumedCollaborationContext(state, t, { fullHistory: prep.rotatedSession });
  const promptText = [collab.block, message].filter(Boolean).join("\n\n");
  const inherited = prep.priorEvidence?.boundaryViolation === true;
  const incomplete = prep.priorEvidence?.auditIncomplete === true;
  const result = await runSessionTurn(state, {
    client: client!, managed: t, sessionId: resumedSessionId!, execDir: execDir!, promptText,
    delivery, sendPrompt: true, isReusedSession: !prep.rotatedSession, resolvedRole: t.role, baseRole: baseRole!,
    modelStr: resumedModelUsed!, fallbackUsed: false,
    skillsInjected: prep.skillsInjected, skillsRecommended: prep.skillsRecommended,
    skills: prep.nativeSkillAttachments.length > 0 ? prep.nativeSkillAttachments : undefined,
    allowedWriteGlobs: roleCfg!.allowedWriteGlobs, writeScope: t.writeScope, maxOutputChars: config!.maxOutputChars,
    logPath: run.logPath, warnings: run.warnings, queueMs: run.resumeQueueMs!, execStartMs: run.resumeExecStartMs!,
    onPreDirtySnapshot: (snap) => { run.capturedPreDirty = snap; },
    onPartialEvidence: (ev) => { run.ssePartial = ev; },
    onBaselineSnapshot: (b) => { run.capturedBaseline = b; },
    priorModifiedFiles: prep.priorEvidence ? new Set(prep.priorEvidence.filesChanged) : undefined,
    priorSkillsUsed: prep.priorEvidence?.skillsUsed,
    priorVerifiedCommands: prep.priorEvidence?.verifiedCommands,
    // A worktree can be remediated, so its inherited violation is re-checked against the live diff below.
    priorBoundaryViolation: inherited && (!t.worktreePath || incomplete),
  });
  collab.commit();
  return carryResumeAuditUncertainty(inherited && (t.worktreePath || incomplete)
    ? reauditInheritedWorktreeViolation(t, result, execDir!, roleCfg!.allowedWriteGlobs, prep.priorEvidence?.filesChanged ?? [], incomplete)
    : result, prep.priorEvidence);
}

async function executeResumedAttempt(prep: PrepState, run: TurnRunState, turnStartMs: number): Promise<TaskResult> {
  const { state, t, userPolicy, config, baseRole, resumedModelUsed } = prep;
  const modelBaseKey = extractModelBaseKey(resumedModelUsed!);
  const needsWriteLock = !t.worktreePath && isWriteRole(baseRole!);
  let acquiredLeaseId: string | undefined;
  run.releaseSlots = await acquireExecutionSlots(state, {
    needsWriteLock, taskId: t.taskId, sessionId: prep.resumedSessionId,
    isSessionUnconfirmed: () => Boolean(t.needsReconciliation || t.confirmedSessionTerminal === false),
    onWriteLeaseAcquired: (id) => { acquiredLeaseId = id; t.writeLeaseId = id; },
    onWriteLeaseReleased: () => { if (acquiredLeaseId && t.writeLeaseId === acquiredLeaseId) t.writeLeaseId = undefined; },
    lockDir: t.cwd, writeScope: t.writeScope ?? [], workspaceRoots: t.workspaceRoots, modelBaseKey,
    userModelCap: modelBaseKey ? userPolicy!.modelConcurrency[modelBaseKey] : undefined,
    workspaceModelCap: modelBaseKey ? config!.modelConcurrency[modelBaseKey] : undefined,
    globalLimit: userPolicy!.maxConcurrency, workspaceLimit: config!.maxConcurrency,
    configCapturedAtMs: prep.configCapturedAtMs, signal: t.abortController.signal,
  });
  try {
    checkResumeDispatchGates(prep, needsWriteLock);
  } catch (gateErr) {
    if (/cooldown/i.test(gateErr instanceof Error ? gateErr.message : String(gateErr))) {
      recordSkippedAttempt(t.attempts ??= [], { model: resumedModelUsed!, errorCategory: "rate_limit" });
    }
    throw gateErr;
  }
  const execStartMs = Date.now();
  const queueMs = Math.max(0, execStartMs - turnStartMs);
  t.executionStartedAt = execStartMs;
  let credentialLabel: string | undefined;
  try { credentialLabel = credentialLabelForModel(parseModelString(resumedModelUsed!), () => state.goQuotaRotator.getActiveCredentialLabel()); } catch { credentialLabel = undefined; }
  const attemptRecord = beginAttempt(t.attempts ??= [], {
    model: resumedModelUsed!, credentialLabel, queueMs, startedAt: execStartMs, sessionId: prep.resumedSessionId,
  });
  run.resumeAttemptSeq = attemptRecord.seq;
  run.resumeExecStartMs = execStartMs;
  run.resumeQueueMs = queueMs;
  run.deadline.startExecution(execStartMs);
  t.status = "running";
  t.phase = "running";
  t.lastEventAt = execStartMs;
  persistTask(state, t, undefined, { strict: true });
  if (t.batchId) reconcileBatchManifestTask(state.dataDir, t.batchId, t.taskId, { status: "running" }, state.instanceId);
  run.turnDispatched = true;
  return runResumedSessionTurn(prep, run);
}

async function runResumedTurnAndFinalize(prep: PrepState, turnStartMs: number): Promise<TaskResult> {
  const { state, t } = prep;
  const run: TurnRunState = {
    logPath: state.runLogs.getLogPath(prep.taskId), warnings: [...prep.prepWarnings],
    deadline: undefined as unknown as ExecutionDeadlineController, releaseSlots: null, turnDispatched: false,
  };
  if (prep.rotatedSession && prep.rotationReason === "policy_or_model_drift") {
    run.warnings.push("Permissions, agent, cooldown, or model policy changed since original session; started a fresh OpenCode session with updated rules.");
  }
  run.deadline = createExecutionDeadline({
    managed: t, baseTimeoutMs: prep.timeoutMs!, explicitTimeout: prep.timeoutMsOverride !== undefined,
    onExtend: ({ extendedByMs, totalExtendedMs, totalBudgetMs, count }) => {
      appendResumeRunLogSafely(prep.state, prep.taskId, { ts: new Date().toISOString(), type: "progress", summary: `Granted +${Math.round(extendedByMs / 1000)}s resumed streaming finish grace (#${count}, +${Math.round(totalExtendedMs / 1000)}s total, cap ${Math.round(totalBudgetMs / 1000)}s).` }, run.warnings);
    },
    onWrapUp: ({ remainingMs }) => {
      if (!prep.resumedSessionId || !prep.client) return;
      const secs = Math.round(remainingMs / 1000);
      run.warnings.push(`Final wrap-up cue sent near resumed execution deadline (~${secs}s remaining).`);
      appendResumeRunLogSafely(prep.state, prep.taskId, { ts: new Date().toISOString(), type: "progress", summary: `Sent final wrap-up cue (~${secs}s remaining)` }, run.warnings);
      void prep.client.promptSession(prep.resumedSessionId, { text: `Approaching execution time limit (~${secs}s remaining). Stop starting new tool calls and write your concise final response now.`, delivery: "steer" }, AbortSignal.timeout(5000)).catch(() => undefined);
    },
  });
  // Clear prior turn's touched paths before dispatch gates so pre-dispatch failures never inherit old edits.
  t.confirmedTouchedPaths.clear();
  let finalResult: TaskResult;
  try {
    finalResult = await executeResumedAttempt(prep, run, turnStartMs);
  } catch (err) {
    finalResult = await handleResumeFailure(prep, run, err, turnStartMs);
  } finally {
    run.deadline.clear();
    if (run.releaseSlots) run.releaseSlots();
  }
  if (run.resumeAttemptSeq !== undefined) {
    finishAttempt(t.attempts, run.resumeAttemptSeq, {
      status: statusFromTaskStatus(finalResult.status), endedAt: Date.now(), sessionId: prep.resumedSessionId,
      durationMs: run.resumeExecStartMs !== undefined ? Math.max(0, Date.now() - run.resumeExecStartMs) : 0,
      ...(finalResult.errorCategory ? { errorCategory: finalResult.errorCategory } : {}),
    });
    const ext = finalResult as TaskResult & { attempts?: import("../run-log-lock.js").PersistedAttemptRecord[] };
    if (t.attempts) ext.attempts = cloneAttempts(t.attempts);
  }
  // Archive BEFORE publishing terminal status so a follow-up resume's archived:false cannot race this turn's archived:true.
  cleanupResumeWorktreeIfComplete(state, t, finalResult.status, run.warnings);
  if (!t.worktreePath) { delete finalResult.worktreePath; delete finalResult.worktreeStatus; }
  else if (finalResult.worktreePath) attachTaskWorktreeStatus(t, finalResult);
  if (!t.needsReconciliation && t.confirmedSessionTerminal !== false) {
    await prep.client!.updateSession(prep.resumedSessionId!, { archived: true }).catch(() => undefined);
  }
  finalizeResumedBookkeeping(state, t, finalResult, prep.priorEvidence);
  return finalResult;
}

function finalizeResumedBookkeeping(
  state: RunnerState, t: ManagedTask, finalResult: TaskResult, prior?: ResumePriorEvidence,
): void {
  if (t.collaborationGroupId) finalResult.collaborationGroupId = t.collaborationGroupId;
  t.result = attachNextActions(finalResult);
  t.status = finalResult.status;
  t.phase = finalResult.status;
  t.activeToolCalls = 0;
  t.activeBackgroundJobs = 0;
  t.finishedAt = Date.now();
  try {
    const failed = finalResult.status === "failed" || finalResult.status === "cancelled" || finalResult.status === "timed_out";
    if (prior && failed) {
      t.sourceRevision = prior.sourceRevision;
      t.fileFingerprints = prior.fileFingerprints ? { ...prior.fileFingerprints } : undefined;
    } else {
      captureResultEvidence(t, finalResult);
    }
    persistTask(state, t, finalResult);
    pruneTaskMap(state);
  } catch { /* In-memory terminal state remains authoritative if local persistence fails. */ }
  finally { clearPendingTaskEvidence(t); }
  if (t.batchId) reconcileBatchManifestTask(state.dataDir, t.batchId, t.taskId, { result: finalResult }, state.instanceId);
  autoPublishCollaborationOutcome(state, t, finalResult);
  try { state.collaboration?.onTaskTerminal(t.taskId, (id) => isStateTaskActive(state, id)); } catch { /* non-fatal */ }
}

export async function resumeTask(
  state: RunnerState,
  t: ManagedTask,
  taskId: string,
  message: string,
  delivery: "steer" | "queue",
  timeoutMsOverride?: number,
  liveMcpRoots?: string[],
  allowCwdFallback = true,
): Promise<SteerTaskResult> {
  // D006: Caller (steerTask) synchronously claimed state.resumingTasks BEFORE any await.
  const prevAbortController = t.abortController;
  const prepAbort = new AbortController();
  t.abortController = prepAbort;
  const prep: PrepState = {
    state, t, taskId, message, delivery, timeoutMsOverride, liveMcpRoots, allowCwdFallback, prepAbort,
    rotatedSession: false, prepWarnings: [], skillsInjected: [], skillsRecommended: [], nativeSkillAttachments: [],
  };
  const timeoutBudgetMs = resumePrepTimeout(timeoutMsOverride);
  const prepWork = runResumePrep(prep, timeoutBudgetMs);
  t.resumePrepPromise = prepWork;
  signalResumeChange(state, taskId);
  // Guard hung prep calls (getClient, reconcile, model chain, createSession, putSessionInstruction) from blocking resume indefinitely.
  const prepTimer = setTimeout(() => prepAbort.abort("timeout"), timeoutBudgetMs);
  try {
    await prepWork;
  } catch (prepErr) {
    await archiveOrphanedFreshSession(prep.client, prep.createdFreshSessionId);
    if (prep.t.abortController === prep.prepAbort) prep.t.abortController = prevAbortController;
    throw prepErr;
  } finally {
    clearTimeout(prepTimer);
    if (t.resumePrepPromise === prepWork) t.resumePrepPromise = undefined;
    state.resumingTasks.delete(taskId);
    signalResumeChange(state, taskId);
  }
  // F38: A failed diagnostic append must never leave the persisted queued task without a live promise.
  appendResumeRunLogSafely(state, taskId, {
    ts: new Date().toISOString(),
    type: "steer",
    summary: `resume${prep.rotatedSession ? "(rotated-policy)" : ""} delivery=${delivery} ${message.slice(0, 200)}`,
  }, prep.prepWarnings);
  const turnStartMs = Date.now();
  // F13: Scope queue/execution metrics to this resumed turn, not the original (possibly hours-old) start.
  t.turnStartedAt = turnStartMs;
  t.promise = runResumedTurnAndFinalize(prep, turnStartMs).catch((err) => {
    const result = buildResumePriorFailureResult(prep, err, turnStartMs);
    finalizeResumedBookkeeping(state, t, result, prep.priorEvidence);
    return result;
  });
  return {
    taskId,
    sessionId: prep.resumedSessionId!,
    status: t.status,
    delivery,
    sessionReused: !prep.rotatedSession,
    ...(prep.rotatedSession ? { rotatedSession: true, ...(prep.rotationReason ? { rotationReason: prep.rotationReason } : {}) } : {}),
  };
}
