import type { BatchSlotLimiter } from "../batch.js";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../config.js";
import { validateWriteScope } from "../locks.js";
import { isCodeWriteRole, isDiffReviewRole, isWriteRole } from "../roles.js";
import { analyzeTaskRouting } from "../router.js";
import { formatModelRef, redactText, validateContextFiles } from "../security.js";
import type { ModelRef, RoleName, TaskResult, TokenUsage, VerifiedCommandRecord } from "../types.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { acquireExecutionSlots } from "./admission.js";
import {
  addTokens, buildSessionIdempotencyId, createExecutionDeadline, decideAttemptRecovery,
  emptyTokens, isRetryableProviderError, snapshotTaskProgress, toInstructionSkillKey,
  type ExecutionDeadlineController,
} from "./helpers.js";
import { mergeVerifiedCommands } from "./turn-helpers.js";
import {
  buildTerminalFailureResult, buildTurnParams, cooldownAction, prepareModelsAndSkills,
  preparePermissionsAndInstructions, safeRunLogAppend, type ExecCtx,
} from "./execution-helpers.js";
import { awaitDependencies, buildDependencyFailureResult, type AwaitDependenciesResult } from "./dependencies.js";
import { buildHandoffContext, fenceRawUpstreamContext } from "./handoff.js";
import { buildPartialStructured, collectPartialAttemptEvidence } from "./output.js";
import { hasUnreconciledWriteSessions, persistTask, reconcileHydratedTasks } from "./recovery.js";
import { captureReviewerGitDiff } from "./reviewer-diff.js";
import { runSessionTurn } from "./session-turn.js";
import type { ManagedTask, RunnerState, TaskInput } from "./types.js";
import { cleanupEmptyWorktree, createCoderWorktree, removeGitWorktree } from "./worktree.js";
import { attachTaskWorktreeStatus, hasUnintegratedWorktreeCommits } from "./worktree-status.js";

function createExecContext(
  state: RunnerState, managed: ManagedTask, input: TaskInput, batchLimiter?: BatchSlotLimiter,
): ExecCtx {
  // F27: capture the effective-config timestamp so stale admissions cannot raise newer lowered caps.
  const configCapturedAtMs = Date.now();
  const userPolicy = loadEffectiveConfig({ dataDir: state.dataDir, strictUserPolicy: true });
  const config = loadEffectiveConfig({ dataDir: state.dataDir, cwd: managed.cwd, strictUserPolicy: true });
  managed.stallThresholdMs = config.stallThresholdMs;
  const maxOutputChars = input.maxOutputChars ?? config.maxOutputChars;
  const explicitTimeout = input.timeoutMs !== undefined;
  const timeoutMs = Math.max(50, Math.min(1_800_000, Math.trunc(input.timeoutMs ?? 120_000)));
  const warnings: string[] = [...config.warnings];
  const logPath = state.runLogs.getLogPath(managed.taskId);
  const deadline = createExecutionDeadline({
    managed, baseTimeoutMs: timeoutMs, explicitTimeout,
    onExtend: ({ extendedByMs, totalExtendedMs, totalBudgetMs, count }) => {
      const logMsg = `Granted +${Math.round(extendedByMs / 1000)}s streaming finish grace (#${count}, +${Math.round(totalExtendedMs / 1000)}s total, cap ${Math.round(totalBudgetMs / 1000)}s) while worker actively streamed final output.`;
      safeRunLogAppend(state, managed.taskId, { ts: new Date().toISOString(), type: "progress", summary: logMsg }, warnings);
    },
    onWrapUp: ({ remainingMs }) => {
      if (!managed.sessionId) return;
      const secs = Math.round(remainingMs / 1000);
      const warnMsg = `Final wrap-up cue sent near execution deadline (~${secs}s remaining); verify summary and changed files before assuming full completion.`;
      warnings.push(warnMsg);
      const steerText = `Approaching execution time limit (~${secs}s remaining). Stop starting new tool calls and write your concise final response now with verified findings, changed paths, and remaining gaps.`;
      safeRunLogAppend(
        state, managed.taskId,
        { ts: new Date().toISOString(), type: "progress", summary: `Sent final wrap-up cue (~${secs}s remaining)` },
        warnings,
      );
      void state.getClient().then((c) => c.promptSession(managed.sessionId!, { text: steerText, delivery: "steer" }, AbortSignal.timeout(5000))).catch(() => undefined);
    },
  });
  return {
    state, managed, input, batchLimiter, userPolicy, config, configCapturedAtMs, maxOutputChars, warnings, logPath, deadline,
    routing: undefined, resolvedRole: managed.role, baseRole: managed.baseRole, fallbackRoleModel: "",
    fallbackUsed: false, fallbackReason: undefined, execDir: managed.cwd, worktreeRepoRoot: undefined,
    accTokens: emptyTokens(), accCostUsd: 0, skillsInjected: [], skillsRecommended: [], nativeSkillAttachments: [], skillBodies: [],
    partialSkillsUsed: new Set(), partialVerifiedCommands: [], partialSummaryText: "", firstExecStartMs: undefined,
    lastQueueMs: undefined, partialModifiedFiles: new Set(), priorBoundaryViolation: false,
    releaseOuterWriteLock: null, roleCfg: undefined as unknown as ExecCtx["roleCfg"],
    resolvedAgent: undefined, permissions: [], roleInstructions: "", attemptCandidates: [],
    lastError: undefined, goAccountRotations: 0, dispatchSeq: 0, validatedContextFiles: undefined, validatedWriteScope: undefined,
    useCodeWorktree: false, isWriteTask: false, needsWriteLock: false,
    client: undefined as unknown as OpenCodeClient, combinedUpstreamContext: undefined, fencedDiff: undefined,
  };
}

async function prepareRouting(ctx: ExecCtx): Promise<void> {
  const { state, managed, input, config } = ctx;
  const reconcileResult = await reconcileHydratedTasks(state);
  const routing = analyzeTaskRouting({
    prompt: input.prompt, requestedRole: input.role ?? "auto", requestedEffort: input.effort ?? "auto",
    contextFiles: input.contextFiles, writeScope: input.writeScope, gitDiffScope: input.gitDiffScope,
    config, explicitSkills: input.skills,
  });
  ctx.routing = routing;
  ctx.resolvedRole = routing.resolvedRole;
  ctx.baseRole = routing.baseRole;
  managed.role = routing.resolvedRole;
  managed.baseRole = routing.baseRole;
  const roleCfg = getEffectiveRoleConfig(config, routing.resolvedRole);
  ctx.roleCfg = roleCfg;
  managed.allowedWriteGlobs = [...roleCfg.allowedWriteGlobs];
  ctx.fallbackRoleModel = roleCfg.model;
  // D047: useWorktree=true is strictly limited to code-write tasks (coder/designer); writers never bypass recovery guards.
  if (input.useWorktree === true && !isCodeWriteRole(routing.baseRole)) {
    throw new Error(`Option useWorktree=true is only supported for "coder" or "designer" tasks (resolved baseRole="${routing.baseRole}").`);
  }
  ctx.useCodeWorktree = isCodeWriteRole(routing.baseRole) && input.useWorktree === true;
  ctx.isWriteTask = isWriteRole(routing.baseRole) && !ctx.useCodeWorktree;
  if (ctx.isWriteTask && reconcileResult.status === "unknown" && hasUnreconciledWriteSessions(state)) {
    throw new Error(
      `Cannot safely start ${routing.baseRole} task while OpenCode Server active session state is unknown (pre-restart write task reconciliation pending). Check connectivity via aom_doctor and retry.`,
    );
  }
}

function prepareInputContexts(ctx: ExecCtx): void {
  const { managed, input, config } = ctx;
  if (input.contextFiles && input.contextFiles.length > 0) {
    ctx.validatedContextFiles = validateContextFiles(managed.cwd, input.contextFiles);
  }
  if (input.writeScope && input.writeScope.length > 0) {
    ctx.validatedWriteScope = validateWriteScope(managed.cwd, input.writeScope);
    managed.writeScope = ctx.validatedWriteScope;
  }
  const handoffContext = buildHandoffContext(
    ctx.state,
    input.handoffFromTaskIds,
    ctx.warnings,
    { cwd: managed.cwd, workspaceRoots: managed.workspaceRoots },
    input.upstreamSources,
  );
  const rawUpstream = input.upstreamContext ? fenceRawUpstreamContext(input.upstreamContext) : undefined;
  const groupContext = managed.collaborationGroupId
    ? ctx.state.collaboration?.buildInitialGroupContext(
        managed.collaborationGroupId,
        managed.taskId,
        managed.cwd,
        managed.workspaceRoots,
      )
    : undefined;
  ctx.combinedUpstreamContext = [handoffContext, rawUpstream, groupContext].filter(Boolean).join("\n\n") || undefined;
  if (isDiffReviewRole(ctx.baseRole) && input.gitDiffScope) {
    const mergedExcludePaths = Array.from(new Set([...config.diffExcludePaths, ...(input.gitDiffScope.excludePaths ?? [])]));
    const captured = captureReviewerGitDiff(managed.cwd, {
      ...input.gitDiffScope, ...(mergedExcludePaths.length > 0 ? { excludePaths: mergedExcludePaths } : {}),
    });
    ctx.fencedDiff = captured.fenced;
    if (captured.warning) ctx.warnings.push(captured.warning);
  }
}

function acquireAttemptSlots(ctx: ExecCtx, modelBaseKey: string): Promise<() => void> {
  return acquireExecutionSlots(ctx.state, {
    needsWriteLock: false, lockDir: ctx.managed.cwd, writeScope: ctx.validatedWriteScope ?? [],
    workspaceRoots: ctx.managed.workspaceRoots, modelBaseKey,
    userModelCap: ctx.userPolicy.modelConcurrency[modelBaseKey],
    workspaceModelCap: ctx.config.modelConcurrency[modelBaseKey],
    globalLimit: ctx.userPolicy.maxConcurrency, workspaceLimit: ctx.config.maxConcurrency,
    configCapturedAtMs: ctx.configCapturedAtMs,
    batchLimiter: ctx.batchLimiter, signal: ctx.managed.abortController.signal,
  });
}

type AttemptAction = { kind: "result"; result: TaskResult } | { kind: "retry"; nextAttempt: number };

function recordPartialHandoffWarning(ctx: ExecCtx, fromAttempt: number, nextAttempt: number): void {
  if (!isWriteRole(ctx.baseRole) || ctx.partialModifiedFiles.size === 0) return;
  const files = Array.from(ctx.partialModifiedFiles).join(", ");
  const current = ctx.attemptCandidates[fromAttempt];
  const next = ctx.attemptCandidates[nextAttempt];
  const currentRef = current ? formatModelRef(current) : "current model";
  const sameModel = Boolean(
    current && next && current.providerID === next.providerID && current.modelID === next.modelID,
  );
  if (sameModel) {
    ctx.warnings.push(
      `Prior attempt on "${currentRef}" modified [${files}] before failing; retrying the same model with preserved partial state.`,
    );
  } else if (next) {
    ctx.warnings.push(
      `Prior attempt on "${currentRef}" modified [${files}] before failing; handing off partial state to fallback "${formatModelRef(next)}".`,
    );
  }
}

async function runAttemptWithSlots(
  ctx: ExecCtx, attempt: number, chosenModel: ModelRef, modelStr: string, modelBaseKey: string, slotWaitStart: number,
): Promise<AttemptAction> {
  const { state, managed } = ctx;
  try {
    // D001 + D011: Final pre-dispatch guard — verify no pending reconciliation, abort, or quarantine arose while waiting.
    if (managed.needsReconciliation) {
      throw new Error("Previous OpenCode session termination could not be confirmed; refusing to launch fallback session.");
    }
    if (ctx.needsWriteLock && state.fileLocks.isQuarantined(managed.cwd, managed.workspaceRoots)) {
      throw new Error(`Write operations in "${managed.cwd}" were quarantined while waiting for execution slots.`);
    }
    if (cooldownAction(ctx, chosenModel, attempt, modelBaseKey, "slot") === "skip") {
      return { kind: "retry", nextAttempt: attempt + 1 };
    }
    return { kind: "result", result: await dispatchAttempt(ctx, attempt, chosenModel, modelStr, slotWaitStart) };
  } catch (err) {
    ctx.lastError = err;
    if (managed.needsReconciliation) throw err;
    // F05: A detected partial boundary violation is terminal — never dispatch another retry session.
    if (ctx.priorBoundaryViolation) throw err;
    const recovery = await decideAttemptRecovery({
      err, client: ctx.client, cooldowns: state.cooldowns, goQuotaRotator: state.goQuotaRotator,
      chosenModel, attempt, attemptCandidates: ctx.attemptCandidates, goAccountRotations: ctx.goAccountRotations,
      autoRotateGoAccounts: ctx.config.autoRotateGoAccounts,
      signal: managed.abortController.signal, warnings: ctx.warnings,
    });
    ctx.goAccountRotations = recovery.goAccountRotations;
    if (recovery.nextAttempt !== null) {
      recordPartialHandoffWarning(ctx, attempt, recovery.nextAttempt);
      return { kind: "retry", nextAttempt: recovery.nextAttempt };
    }
    throw recovery.overrideError ?? err;
  }
}

async function dispatchAttempt(
  ctx: ExecCtx, attempt: number, chosenModel: ModelRef, modelStr: string, slotWaitStart: number,
): Promise<TaskResult> {
  const { state, managed, input, client, baseRole, resolvedRole } = ctx;
  const dispatchSeq = ctx.dispatchSeq++;
  const execStartMs = Date.now();
  const queueMs = Math.max(0, execStartMs - managed.startedAt);
  if (ctx.firstExecStartMs === undefined) ctx.firstExecStartMs = execStartMs;
  ctx.lastQueueMs = queueMs;
  ctx.deadline.startExecution(execStartMs);
  if (isCodeWriteRole(baseRole) && input.useWorktree === true && !managed.worktreePath) {
    const wt = createCoderWorktree(managed.cwd, state.dataDir, managed.taskId, {
      base: input.worktreeBase,
      writeScope: ctx.validatedWriteScope,
    });
    ctx.execDir = wt.worktreeExecDir; ctx.worktreeRepoRoot = wt.repoRoot;
    managed.worktreePath = wt.worktreePath; managed.worktreeExecDir = wt.worktreeExecDir;
    managed.worktreeBase = wt.worktreeBase; managed.worktreeBaseRevision = wt.baseRevision;
    ctx.warnings.push(...wt.warnings);
  }
  managed.status = "running"; managed.phase = "running"; managed.lastEventAt = execStartMs;
  safeRunLogAppend(state, managed.taskId, {
    ts: new Date().toISOString(), type: "start",
    summary: `role=${resolvedRole} baseRole=${baseRole} effort=${ctx.routing!.resolvedEffort} model=${modelStr} cwd=${ctx.execDir}`,
    data: {
      attempt, dispatchSeq, queueMs: execStartMs - slotWaitStart, skills: ctx.skillsInjected,
      skillsRecommended: ctx.skillsRecommended, agent: ctx.resolvedAgent, routing: ctx.routing,
    },
  }, ctx.warnings);
  const shortTitle = `[aom:${resolvedRole}] ${input.prompt.replace(/\s+/g, " ").slice(0, 60)}`;
  const session = await client.createSession(
    {
      id: buildSessionIdempotencyId(managed.taskId, dispatchSeq),
      directory: ctx.execDir, title: shortTitle, model: chosenModel, agent: ctx.resolvedAgent,
      permissions: ctx.permissions,
      metadata: {
        source: "agy-opencode-maestro", role: resolvedRole, baseRole,
        effort: ctx.routing!.resolvedEffort, taskId: managed.taskId,
      },
    },
    managed.abortController.signal,
  );
  managed.sessionId = session.id;
  ctx.bindWriteLeaseSession?.(session.id);
  return runTurnForAttempt(ctx, session.id, modelStr, dispatchSeq, queueMs, execStartMs);
}

async function injectAttemptInstructions(ctx: ExecCtx, sessionId: string, instructions: string): Promise<void> {
  persistTask(ctx.state, ctx.managed, undefined, { strict: true });
  await ctx.client.putSessionInstruction(
    sessionId, "agy-role", instructions, ctx.managed.abortController.signal,
  );
  for (const sk of ctx.skillBodies) {
    await ctx.client.putSessionInstruction(
      sessionId, toInstructionSkillKey(sk.name), sk.content, ctx.managed.abortController.signal,
    );
  }
}

function finalizeAttemptSuccess(ctx: ExecCtx, runOutcome: TaskResult): void {
  const { managed, input } = ctx;
  if (!ctx.worktreeRepoRoot || !managed.worktreePath || managed.needsReconciliation) return;
  // F02/F66: A resumable task still needs its worktree; never clean it up on an intermediate/retry path.
  if (runOutcome.status === "needs_input") { attachTaskWorktreeStatus(managed, runOutcome); return; }
  if (input.worktreeBase === "working-tree") {
    if (runOutcome.filesChanged.length === 0 && !hasUnintegratedWorktreeCommits(managed.worktreePath)) {
      removeGitWorktree(ctx.worktreeRepoRoot, managed.worktreePath);
      managed.worktreePath = undefined; managed.worktreeExecDir = undefined; delete runOutcome.worktreePath;
    } else {
      runOutcome.worktreePath = managed.worktreePath; attachTaskWorktreeStatus(managed, runOutcome);
    }
    return;
  }
  const wtCleanup = cleanupEmptyWorktree(ctx.worktreeRepoRoot, managed.worktreePath);
  if (!wtCleanup.kept) {
    managed.worktreePath = undefined; managed.worktreeExecDir = undefined; delete runOutcome.worktreePath;
    return;
  }
  runOutcome.worktreePath = managed.worktreePath;
  if (runOutcome.filesChanged.length === 0 && wtCleanup.changedPaths.length > 0) runOutcome.filesChanged = wtCleanup.changedPaths;
  attachTaskWorktreeStatus(managed, runOutcome);
}

function shouldRetryAttemptSuccess(ctx: ExecCtx, runOutcome: TaskResult): boolean {
  return Boolean(
    runOutcome.status === "failed" && !runOutcome.boundaryViolation && runOutcome.error &&
      !ctx.managed.needsReconciliation && !ctx.managed.abortController.signal.aborted &&
      isRetryableProviderError(runOutcome.error),
  );
}

function buildPartialHandoffInstructions(ctx: ExecCtx, base: string): string {
  if (ctx.partialModifiedFiles.size === 0) return base;
  const files = Array.from(ctx.partialModifiedFiles).join(", ");
  return `${base}\n\n### Prior Attempt Handoff (Partial Workspace Changes)\nA previous model attempt failed mid-execution after modifying these file(s): ${files}.\nInspect their current on-disk contents with the read tool first so you preserve completed work, finish remaining changes cleanly, and avoid duplicating edits.`;
}

async function runTurnForAttempt(
  ctx: ExecCtx, sessionId: string, modelStr: string, attempt: number, queueMs: number, execStartMs: number,
): Promise<TaskResult> {
  let attemptPreDirty: Map<string, string> | undefined;
  let ssePartial: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] } | undefined;
  try {
    // F01: Hand off partial writes on every new session, including same-model account recovery at attempt 0.
    await injectAttemptInstructions(ctx, sessionId, buildPartialHandoffInstructions(ctx, ctx.roleInstructions));
    const params = buildTurnParams(
      ctx, sessionId, modelStr, attempt, queueMs, execStartMs,
      (snap) => { attemptPreDirty = snap; }, (ev) => { ssePartial = ev; },
    );
    const runOutcome = await runSessionTurn(ctx.state, params);
    if (shouldRetryAttemptSuccess(ctx, runOutcome)) {
      // runOutcome.tokens/costUsd already include priorTokens/priorCostUsd; adopt them so retryable failures never lose accounting.
      ctx.accTokens = runOutcome.tokens;
      ctx.accCostUsd = runOutcome.costUsd;
      for (const f of runOutcome.filesChanged) ctx.partialModifiedFiles.add(f);
      const retryErr = new Error(runOutcome.error!) as Error & { alreadyAccounted?: boolean };
      retryErr.alreadyAccounted = true;
      throw retryErr;
    }
    finalizeAttemptSuccess(ctx, runOutcome);
    return runOutcome;
  } catch (attemptErr) {
    await handleAttemptFailure(ctx, sessionId, attemptErr, attemptPreDirty, ssePartial);
    throw attemptErr;
  } finally {
    // F03: Only archive when interruption/completion is confirmed; never archive an unresolved session.
    if (!ctx.managed.needsReconciliation && ctx.managed.confirmedSessionTerminal !== false) {
      await ctx.client.updateSession(sessionId, { archived: true }).catch(() => undefined);
    }
  }
}

async function handleAttemptFailure(
  ctx: ExecCtx, sessionId: string, attemptErr: unknown, preDirty: Map<string, string> | undefined,
  ssePartial: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] } | undefined,
): Promise<void> {
  const collected = await collectPartialAttemptEvidence({
    state: ctx.state, client: ctx.client, managed: ctx.managed, sessionId, baseRole: ctx.baseRole,
    execDir: ctx.execDir, allowedWriteGlobs: ctx.roleCfg.allowedWriteGlobs, writeScope: ctx.validatedWriteScope,
    preDirtySnapshot: preDirty, turnStartedAtMs: ctx.managed.execStartedAt,
    alreadyAccounted: Boolean((attemptErr as { alreadyAccounted?: boolean })?.alreadyAccounted),
    isWrite: isWriteRole(ctx.baseRole), ssePartial, warnings: ctx.warnings,
  });
  ctx.accTokens = addTokens(ctx.accTokens, collected.tokens);
  ctx.accCostUsd += collected.costUsd;
  if (collected.summaryText) ctx.partialSummaryText = collected.summaryText;
  for (const s of collected.skillsUsed) ctx.partialSkillsUsed.add(s);
  if (collected.verifiedCommands.length > 0) {
    ctx.partialVerifiedCommands = mergeVerifiedCommands(ctx.partialVerifiedCommands, collected.verifiedCommands);
  }
  for (const f of collected.filesChanged) ctx.partialModifiedFiles.add(f);
  if (collected.boundaryViolation) ctx.priorBoundaryViolation = true;
}

async function runAttempts(ctx: ExecCtx): Promise<TaskResult> {
  for (let attempt = 0; attempt < ctx.attemptCandidates.length; attempt++) {
    const chosenModel = ctx.attemptCandidates[attempt];
    const modelStr = formatModelRef(chosenModel);
    const modelBaseKey = `${chosenModel.providerID}/${chosenModel.modelID}`;
    if (cooldownAction(ctx, chosenModel, attempt, modelBaseKey, "queued") === "skip") continue;
    ctx.managed.modelUsed = modelStr;
    if (attempt > 0) {
      ctx.fallbackUsed = true;
      ctx.fallbackReason = `Runtime fallback to "${modelStr}" after retryable provider error on "${formatModelRef(ctx.attemptCandidates[attempt - 1])}".`;
    }
    const slotWaitStart = Date.now();
    const releaseSlots = await acquireAttemptSlots(ctx, modelBaseKey);
    try {
      const action = await runAttemptWithSlots(ctx, attempt, chosenModel, modelStr, modelBaseKey, slotWaitStart);
      if (action.kind === "result") return action.result;
      attempt = action.nextAttempt - 1;
    } finally {
      releaseSlots();
    }
  }
  throw ctx.lastError ?? new Error("All model candidates failed.");
}

async function finalizeTaskError(ctx: ExecCtx, err: unknown): Promise<TaskResult> {
  const { state, managed, baseRole, resolvedRole, deadline } = ctx;
  if (ctx.worktreeRepoRoot && managed.worktreePath && !managed.needsReconciliation) {
    const wtCleanup = cleanupEmptyWorktree(ctx.worktreeRepoRoot, managed.worktreePath);
    if (!wtCleanup.kept) {
      managed.worktreePath = undefined;
      managed.worktreeExecDir = undefined;
    }
  }
  const now = Date.now();
  const progressSnap = snapshotTaskProgress(managed, now);
  managed.activeToolCalls = 0;
  managed.activeBackgroundJobs = 0;
  const { status, finalError, result } = buildTerminalFailureResult({
    taskId: managed.taskId, sessionId: managed.sessionId, role: resolvedRole, baseRole,
    modelUsed: managed.modelUsed || ctx.fallbackRoleModel, fallbackUsed: ctx.fallbackUsed,
    fallbackReason: ctx.fallbackReason, startedAt: managed.startedAt,
    queueMs: ctx.lastQueueMs ?? Math.max(0, now - managed.startedAt),
    executionMs: ctx.firstExecStartMs !== undefined ? Math.max(0, now - ctx.firstExecStartMs) : undefined,
    timeoutMs: deadline.getEffectiveBudgetMs(), stallThresholdMs: managed.stallThresholdMs,
    signal: managed.abortController.signal, err, logPath: ctx.logPath, toolCount: managed.toolCount,
    tokens: ctx.accTokens, costUsd: ctx.accCostUsd, skillsInjected: ctx.skillsInjected,
    skillsUsed: Array.from(ctx.partialSkillsUsed), partialSummary: ctx.partialSummaryText,
    maxOutputChars: ctx.maxOutputChars,
    structured: buildPartialStructured(baseRole, ctx.partialSummaryText, ctx.partialVerifiedCommands),
    progress: progressSnap, filesChanged: Array.from(ctx.partialModifiedFiles),
    boundaryViolation: ctx.priorBoundaryViolation, worktreePath: managed.worktreePath,
    warnings: ctx.warnings, routing: ctx.routing,
  });
  if (result.worktreePath) attachTaskWorktreeStatus(managed, result);
  if (ctx.partialSummaryText.trim()) {
    safeRunLogAppend(state, managed.taskId, {
      ts: new Date().toISOString(), type: "result", summary: redactText(ctx.partialSummaryText),
      data: {
        status, partial: true, tokens: ctx.accTokens, costUsd: ctx.accCostUsd,
        filesChanged: result.filesChanged, boundaryViolation: result.boundaryViolation ?? false,
      },
    }, ctx.warnings);
  }
  safeRunLogAppend(state, managed.taskId, { ts: new Date().toISOString(), type: status, summary: finalError }, ctx.warnings);
  return result;
}

function finalizeDependencyFailure(
  state: RunnerState,
  managed: ManagedTask,
  failure: Extract<AwaitDependenciesResult, { ok: false }>,
): TaskResult {
  if (failure.status === "cancelled" && !managed.abortController.signal.aborted) {
    managed.abortController.abort("cancelled");
  } else if (failure.status === "timed_out" && !managed.abortController.signal.aborted) {
    managed.abortController.abort("timeout");
  }
  safeRunLogAppend(state, managed.taskId, {
    ts: new Date().toISOString(),
    type: failure.status,
    summary: failure.error,
  });
  return buildDependencyFailureResult(state, managed, failure);
}

async function resolveDependencyInput(
  state: RunnerState, managed: ManagedTask, input: TaskInput,
): Promise<{ input: TaskInput; failure?: Extract<AwaitDependenciesResult, { ok: false }> }> {
  if (!input.dependsOnTaskIds || input.dependsOnTaskIds.length === 0) return { input };
  const budgetMs = Math.max(50, Math.min(1_800_000, Math.trunc(input.timeoutMs ?? 1_800_000)));
  const outcome = await awaitDependencies(state, managed, input.dependsOnTaskIds, {
    budgetMs,
    signal: managed.abortController.signal,
  });
  if (!outcome.ok) return { input, failure: outcome };
  return {
    input: {
      ...input,
      upstreamSources: [...outcome.sources, ...(input.upstreamSources ?? [])],
      ...(input.timeoutMs !== undefined ? { timeoutMs: outcome.remainingBudgetMs } : {}),
    },
  };
}
export async function executeManaged(
  state: RunnerState, managed: ManagedTask, input: TaskInput, batchLimiter?: BatchSlotLimiter,
): Promise<TaskResult> {
  const dependency = await resolveDependencyInput(state, managed, input);
  if (dependency.failure) return finalizeDependencyFailure(state, managed, dependency.failure);
  const ctx = createExecContext(state, managed, dependency.input, batchLimiter);
  try {
    await prepareRouting(ctx);
    prepareInputContexts(ctx);
    await prepareModelsAndSkills(ctx);
    await preparePermissionsAndInstructions(ctx);
    return await runAttempts(ctx);
  } catch (err) {
    return await finalizeTaskError(ctx, err);
  } finally {
    ctx.deadline.clear();
    if (ctx.releaseOuterWriteLock) ctx.releaseOuterWriteLock();
  }
}
