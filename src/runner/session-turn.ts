import { dispatchPromptWithNativeAttachments } from "../attachments.js";
import type { OpenCodeClient, PromptFileAttachment, PromptSkillAttachment } from "../opencode/client.js";
import { isWriteRole } from "../roles.js";
import { truncateSummary } from "../run-log.js";
import { redactText } from "../security.js";
import { extractNeedsInputQuestion, extractStructuredOutput } from "../structured.js";
import type { RoleId, RoleName, RoutingDecision, StructuredTaskOutput, TaskResult, TaskStatus, TokenUsage, VerifiedCommandRecord } from "../types.js";
import { addTokens, buildPromptMessageId, emptyTokens } from "./helpers.js";
import { extractAssistantOutput, extractMessageId } from "./output.js";
import { persistTask } from "./recovery.js";
import { interruptAndGuard } from "./session-control.js";
import { subscribeTurnEvents, type TurnEventTracker } from "./session-events.js";
import {
  appendTurnTelemetryWarnings, AUTO_CONTINUE_PROMPT, buildPartialSummaryEvidence, classifyTurnStatus, combineTurnUsage,
  hasStreamTruncationError, isSilentTurn, resolveTurnEvidence, shouldAutoContinueIncompleteTurn, turnSummaryText,
} from "./turn-helpers.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { auditSessionFiles, capturePreDirtySnapshot, normalizeRelRepoPath } from "./write-audit.js";

interface TurnParams {
  client: OpenCodeClient;
  managed: ManagedTask;
  sessionId: string;
  execDir: string;
  promptText: string;
  attempt?: number;
  files?: PromptFileAttachment[];
  revalidateFiles?: () => PromptFileAttachment[];
  skills?: PromptSkillAttachment[];
  delivery?: "steer" | "queue";
  sendPrompt: boolean;
  isReusedSession?: boolean;
  allowAutoContinue?: boolean;
  resolvedRole: RoleId;
  baseRole: RoleName;
  modelStr: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  routing?: RoutingDecision;
  skillsInjected: string[];
  skillsRecommended: string[];
  allowedWriteGlobs: string[];
  writeScope?: string[];
  maxOutputChars: number;
  logPath: string;
  warnings: string[];
  queueMs: number;
  execStartMs: number;
  priorTokens?: TokenUsage;
  priorCostUsd?: number;
  priorModifiedFiles?: ReadonlySet<string>;
  priorBoundaryViolation?: boolean;
  priorSkillsUsed?: ReadonlySet<string> | string[];
  priorVerifiedCommands?: VerifiedCommandRecord[];
  onPreDirtySnapshot?: (snap: Map<string, string>) => void;
  onPartialEvidence?: (evidence: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] }) => void;
  onBaselineSnapshot?: (baseline: { count: number; ids: Set<string> }) => void;
}

interface TurnCtx {
  state: RunnerState;
  params: TurnParams;
  client: OpenCodeClient;
  managed: ManagedTask;
  sessionId: string;
  execDir: string;
  resolvedRole: RoleId;
  baseRole: RoleName;
  signal: AbortSignal;
  waitAbort: AbortController;
  tracker: TurnEventTracker;
  preDirtySnapshot?: Map<string, string>;
  baselineMessageCount: number;
  baselineMessageIds: Set<string>;
  turnGen: number; promptDispatched: boolean; sessionConfirmedTerminal: boolean;
  autoContinue?: { tokens: TokenUsage; costUsd: number; skillsUsed: string[]; verifiedCommands: VerifiedCommandRecord[]; summaryLen: number; toolCalls: number; streamTruncated: boolean; finishReason?: string };
}

type Extracted = ReturnType<typeof extractAssistantOutput>;
type ErrorCategory = ReturnType<typeof classifyTurnStatus>["errorCategory"];

function createTurnContext(state: RunnerState, params: TurnParams): TurnCtx {  const { client, managed, sessionId, execDir, resolvedRole, baseRole } = params;
  const preDirtySnapshot = isWriteRole(baseRole) ? capturePreDirtySnapshot(execDir) : undefined;
  if (preDirtySnapshot) params.onPreDirtySnapshot?.(preDirtySnapshot);
  // D010 + N23: Preserve turnStartedAt (falling back to startedAt on turn 1) so live snapshot keeps real queueMs.
  managed.confirmedTouchedPaths.clear();
  managed.confirmedTouchedPathsAt = new Map<string, number>();
  managed.execStartedAt = params.execStartMs;
  if (managed.turnStartedAt === undefined) managed.turnStartedAt = managed.startedAt ?? params.execStartMs;
  managed.reasoningChars = 0;
  managed.outputChars = 0;
  managed.activeToolCalls = 0;
  managed.activeBackgroundJobs = 0;
  return {
    state, params, client, managed, sessionId, execDir, resolvedRole, baseRole,
    signal: managed.abortController.signal,
    waitAbort: new AbortController(),
    tracker: undefined as unknown as TurnEventTracker,
    preDirtySnapshot,
    baselineMessageCount: 0,
    baselineMessageIds: new Set(),
    turnGen: 0,
    promptDispatched: !params.sendPrompt,
    sessionConfirmedTerminal: false,
  };
}

/** F03: keep the managed task's confirmed-terminal flag in sync with the turn. */
function markSessionConfirmed(ctx: TurnCtx): void {
  ctx.sessionConfirmedTerminal = true;
  ctx.managed.confirmedSessionTerminal = true;
}

async function snapshotReusedBaseline(ctx: TurnCtx): Promise<void> {
  const { params, client, sessionId, signal } = ctx;
  if (!params.sendPrompt || !params.isReusedSession) return;
  // B07 + D008: On reused sessions, strictly snapshot existing message boundary before dispatching the new prompt.
  const priorMessages = await client.getSessionContext(sessionId, signal);
  ctx.baselineMessageCount = priorMessages.length;
  for (const m of priorMessages) {
    const mid = extractMessageId(m);
    if (mid) ctx.baselineMessageIds.add(mid);
  }
  params.onBaselineSnapshot?.({ count: ctx.baselineMessageCount, ids: ctx.baselineMessageIds });
}

async function setupTurnEvents(ctx: TurnCtx): Promise<void> {
  const { state, params, client, managed, sessionId, baseRole, execDir } = ctx;
  ctx.tracker = subscribeTurnEvents(state, {
    client, managed, sessionId, baseRole, execDir,
    waitAbort: ctx.waitAbort,
    warnings: params.warnings,
    waitForPromptDispatch: params.sendPrompt,
    isReusedSession: params.isReusedSession,
    baselineMessageIds: ctx.baselineMessageIds,
  });
  params.onPartialEvidence?.({ skillsUsed: ctx.tracker.sseSkillsUsed, verifiedCommands: ctx.tracker.sseVerifiedCommands });
  // D035: Wait briefly for shared SSE handshake before prompting so early permission/form/tool events aren't missed.
  if (typeof client.waitEventStreamReady === "function") {
    await client.waitEventStreamReady(1000, ctx.signal).catch(() => false);
  }
  // B06 + D007: Monotonically increasing turn generation (never reused across turns).
  ctx.turnGen = ++managed.turnGeneration;
  managed.activeTurnGeneration = ctx.turnGen;
}

async function auditAndMergeFiles(
  ctx: TurnCtx, extraTouched: string[], auditSignal?: AbortSignal,
): Promise<{ filesChanged: string[]; currentTurnFiles: string[]; boundaryViolation: boolean }> {
  const { state, params, client, managed, sessionId, baseRole, execDir } = ctx;
  const mergedTouched = Array.from(new Set([...extraTouched, ...ctx.tracker.sseTouchedPaths]));
  for (const tp of mergedTouched) {
    const norm = normalizeRelRepoPath(execDir, tp);
    if (!norm) continue;
    managed.confirmedTouchedPaths.add(norm);
    // F49: tracked confirmation timestamps for turn-window peer filtering.
    managed.confirmedTouchedPathsAt?.set(norm, Date.now());
  }
  const audit = await auditSessionFiles(state, {
    client, managed, sessionId, baseRole, execDir,
    allowedWriteGlobs: params.allowedWriteGlobs,
    writeScope: params.writeScope,
    sessionTouchedPaths: mergedTouched,
    preDirtySnapshot: ctx.preDirtySnapshot,
    turnStartedAtMs: params.execStartMs,
    signal: auditSignal,
    warnings: params.warnings,
  });
  const currentTurnFiles = audit.filesChanged;
  const combinedFiles = new Set<string>(params.priorModifiedFiles ?? []);
  for (const f of currentTurnFiles) combinedFiles.add(f);
  return {
    filesChanged: Array.from(combinedFiles),
    currentTurnFiles,
    boundaryViolation: audit.boundaryViolation || params.priorBoundaryViolation === true,
  };
}

async function dispatchPromptIfNeeded(ctx: TurnCtx): Promise<void> {
  const { params, client, sessionId, signal } = ctx;
  if (!params.sendPrompt) return;
  // Durably record the incremented turnGeneration before sending the prompt so a crash/restart cannot reuse the message ID.
  persistTask(ctx.state, ctx.managed, undefined, { strict: true });
  ctx.promptDispatched = true;
  ctx.tracker.markPromptDispatched();
  await dispatchPromptWithNativeAttachments({
    client, sessionId, text: params.promptText, delivery: params.delivery,
    messageId: buildPromptMessageId(ctx.managed.taskId, ctx.turnGen, params.attempt ?? 0),
    files: params.files, revalidateFiles: params.revalidateFiles, skills: params.skills, warnings: params.warnings, signal,
  });
  ctx.tracker.markPromptAccepted();
}

async function waitForTurnCompletion(ctx: TurnCtx): Promise<void> {
  const { client, sessionId, signal, waitAbort, tracker } = ctx;
  await Promise.race([
    tracker.sseDonePromise,
    client
      .waitSession(sessionId, { signal: waitAbort.signal })
      .then(async () => {
        // Yield one microtask so any simultaneously-delivered SSE failure/interrupt latches first.
        await Promise.resolve();
        if (!signal.aborted && !waitAbort.signal.aborted && !tracker.getOutcome()) tracker.setOutcome("succeeded");
      })
      .catch((err) => {
        if (!signal.aborted && !waitAbort.signal.aborted && !tracker.getOutcome()) throw err;
      }),
  ]);
}

async function collectPartial(ctx: TurnCtx): Promise<{
  partialExt: Extracted | null; filesChanged: string[]; boundaryViolation: boolean;
  combinedTokens: TokenUsage; combinedCostUsd: number;
}> {
  const { params, client, sessionId } = ctx;
  const partialMsgs = await client.getSessionContext(sessionId, AbortSignal.timeout(1500)).catch(() => [] as unknown[]);
  const partialExt = partialMsgs.length > 0
    ? extractAssistantOutput(partialMsgs, {
        baselineMessageCount: ctx.baselineMessageCount,
        baselineMessageIds: ctx.baselineMessageIds,
      })
    : null;
  const { filesChanged, boundaryViolation } = await auditAndMergeFiles(
    ctx, partialExt?.touchedPaths ?? [], AbortSignal.timeout(2000),
  );
  const combinedTokens = partialExt
    ? addTokens(params.priorTokens ?? emptyTokens(), partialExt.tokens)
    : (params.priorTokens ?? emptyTokens());
  const combinedCostUsd = (params.priorCostUsd ?? 0) + (partialExt?.costUsd ?? 0);
  return { partialExt, filesChanged, boundaryViolation, combinedTokens, combinedCostUsd };
}

function baseTurnResult(ctx: TurnCtx, status: TaskStatus): TaskResult {
  const { managed, params } = ctx;
  const now = Date.now();
  return {
    taskId: managed.taskId,
    sessionId: ctx.sessionId,
    role: ctx.resolvedRole,
    baseRole: ctx.baseRole,
    status,
    modelUsed: params.modelStr,
    fallbackUsed: params.fallbackUsed,
    fallbackReason: params.fallbackReason,
    durationMs: now - managed.startedAt,
    queueMs: params.queueMs,
    executionMs: Math.max(0, now - params.execStartMs),
    skillsInjected: params.skillsInjected,
    ...(params.skillsRecommended.length > 0 ? { skillsRecommended: params.skillsRecommended } : {}),
    summary: "",
    truncated: false,
    logPath: params.logPath,
    toolCount: managed.toolCount,
    tokens: emptyTokens(),
    costUsd: 0,
    filesChanged: [],
    ...(managed.worktreePath ? { worktreePath: managed.worktreePath } : {}),
    ...(managed.collaborationGroupId ? { collaborationGroupId: managed.collaborationGroupId } : {}),
    warnings: params.warnings.map((w) => redactText(w)),
    ...(params.routing ? { routing: params.routing } : {}),
  };
}

function buildPartialTurnResult(
  ctx: TurnCtx,
  partial: Awaited<ReturnType<typeof collectPartial>>,
  status: TaskStatus,
  fallbackSummary?: string,
): TaskResult {
  const { state, params, managed, tracker } = ctx;
  const evidence = buildPartialSummaryEvidence({
    baseRole: ctx.baseRole, partialExt: partial.partialExt, sseSkills: tracker.sseSkillsUsed,
    sseVerified: tracker.sseVerifiedCommands, priorSkills: params.priorSkillsUsed,
    maxOutputChars: params.maxOutputChars, logPath: params.logPath,
  });
  if (partial.partialExt?.text.trim()) {
    try {
      state.runLogs.append(managed.taskId, {
        ts: new Date().toISOString(), type: "result", summary: redactText(partial.partialExt.text),
        data: { status, partial: true },
      });
    } catch { /* diagnostic */ }
  }
  managed.activeToolCalls = 0;
  managed.activeBackgroundJobs = 0;
  return {
    ...baseTurnResult(ctx, status),
    tokens: partial.combinedTokens, costUsd: partial.combinedCostUsd, filesChanged: partial.filesChanged,
    ...(evidence.skillsUsed.length > 0 ? { skillsUsed: evidence.skillsUsed } : {}),
    summary: evidence.summary || fallbackSummary || "",
    truncated: evidence.truncated,
    ...(evidence.structured ? { structured: evidence.structured } : {}),
  };
}

async function handleFormBlocked(ctx: TurnCtx): Promise<TaskResult> {
  const { state, client, managed, sessionId, baseRole, execDir, tracker } = ctx;
  const confirmed = await interruptAndGuard(state, client, sessionId, baseRole, execDir, managed.workspaceRoots, managed);
  if (confirmed) markSessionConfirmed(ctx);
  const formQ = tracker.getFormPendingQuestion() ?? "Worker requested interactive form input";
  const partial = await collectPartial(ctx);
  const status: TaskStatus = partial.boundaryViolation ? "failed" : "needs_input";
  const error = partial.boundaryViolation
    ? "Boundary violation: worker modified files outside allowed write scope before requesting form input."
    : undefined;
  return {
    ...buildPartialTurnResult(ctx, partial, status, `[NEEDS_INPUT]: ${formQ}`),
    pendingQuestion: redactText(formQ),
    ...(error ? { error: redactText(error), errorCategory: "boundary_violation" as const, boundaryViolation: true } : {}),
  };
}

async function handleInterruptedTurn(ctx: TurnCtx): Promise<TaskResult> {
  const { state, managed } = ctx;
  markSessionConfirmed(ctx);
  const errMsg = "OpenCode session was interrupted before completion.";
  const partial = await collectPartial(ctx);
  const status: TaskStatus = partial.boundaryViolation ? "failed" : "cancelled";
  const base = buildPartialTurnResult(ctx, partial, status);
  try { state.runLogs.append(managed.taskId, { ts: new Date().toISOString(), type: "cancelled", summary: errMsg }); } catch { /* diagnostic */ }
  const finalError = partial.boundaryViolation ? `${errMsg} Boundary violation detected in modified files.` : errMsg;
  return {
    ...base,
    error: redactText(finalError),
    errorCategory: partial.boundaryViolation ? "boundary_violation" : "cancelled",
    ...(partial.boundaryViolation ? { boundaryViolation: true } : {}),
  };
}

function logTurnResult(ctx: TurnCtx, data: {
  status: TaskStatus; tokens: TokenUsage; costUsd: number; filesChanged: string[]; boundaryViolation: boolean;
  skillsUsed: string[]; actualModelUsed?: string; pendingQuestion?: string; errorCategory?: ErrorCategory; summary: string;
}): void {
  try {
    ctx.state.runLogs.append(ctx.managed.taskId, {
      ts: new Date().toISOString(), type: "result", summary: data.summary,
      data: {
        status: data.status, tokens: data.tokens, costUsd: data.costUsd,
        filesChanged: data.filesChanged, boundaryViolation: data.boundaryViolation,
        ...(data.skillsUsed.length > 0 ? { skillsUsed: data.skillsUsed } : {}),
        ...(data.actualModelUsed ? { actualModelUsed: data.actualModelUsed } : {}),
        ...(data.pendingQuestion ? { pendingQuestion: data.pendingQuestion } : {}),
        ...(data.errorCategory ? { errorCategory: data.errorCategory } : {}),
      },
    });
  } catch (err) {
    ctx.params.warnings.push(`Failed to append diagnostic result log (${(err as NodeJS.ErrnoException)?.code ?? "append error"}); result preserved.`);
  }
}

function redactOptional(text: string | undefined): string | undefined {
  return text ? redactText(text) : undefined;
}

/** Keeps only present keys so emitted results keep the original conditional-spread shape. */
function presentFields<T extends object>(entries: T): Partial<T> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => Boolean(value))) as Partial<T>;
}

interface CompletedTurnData {
  status: TaskStatus;
  tokens: TokenUsage;
  costUsd: number;
  filesChanged: string[];
  boundaryViolation: boolean;
  redactedQuestion?: string;
  summary: string;
  truncated: boolean;
  actualModelUsed?: string;
  skillsUsed: string[];
  structured?: StructuredTaskOutput;
  finalError?: string;
  errorCategory?: ErrorCategory;
}

function completedTurnResult(ctx: TurnCtx, data: CompletedTurnData): TaskResult {
  return {
    ...baseTurnResult(ctx, data.status),
    ...presentFields({ actualModelUsed: data.actualModelUsed }),
    ...presentFields({ skillsUsed: data.skillsUsed.length > 0 ? data.skillsUsed : undefined }),
    summary: redactText(data.summary),
    truncated: data.truncated,
    tokens: data.tokens,
    costUsd: data.costUsd,
    costProvenance: data.costUsd > 0 ? "measured" : "unknown",
    filesChanged: data.filesChanged,
    ...presentFields({
      pendingQuestion: data.redactedQuestion,
      structured: data.structured,
      error: data.finalError,
      errorCategory: data.errorCategory,
      boundaryViolation: data.boundaryViolation || undefined,
    }),
  };
}

async function handleSuccessfulTurn(ctx: TurnCtx): Promise<TaskResult> {
  const { params, client, managed, sessionId, tracker } = ctx;
  markSessionConfirmed(ctx);
  // Use a detached bounded signal for post-completion reads/audits so a late deadline tick cannot fail a completed turn.
  const postSignal = AbortSignal.timeout(10_000);
  const messages = await client.getSessionContext(sessionId, postSignal);
  const extracted = extractAssistantOutput(messages, {
    baselineMessageCount: ctx.baselineMessageCount, baselineMessageIds: ctx.baselineMessageIds,
  });
  // D008: Use turn-local tool count for empty/noop detection so prior turns never mask an empty resumed turn.
  const turnToolCalls = Math.max(tracker.getTurnToolCount(), extracted.toolCallsFromMessages);
  managed.toolCount = Math.max(managed.toolCount, turnToolCalls);
  const executedToolCalls = Math.max(tracker.getSuccessfulToolCount(), extracted.successfulToolCalls);
  const { filesChanged, currentTurnFiles, boundaryViolation } = await auditAndMergeFiles(ctx, extracted.touchedPaths, postSignal);
  const pendingQuestion = extractNeedsInputQuestion(extracted.text);
  const redactedQuestion = redactOptional(pendingQuestion);
  if (redactedQuestion) managed.pendingQuestion = redactedQuestion;
  const { verifiedCommands, skillsUsed } = resolveTurnEvidence({
    extractedSkills: extracted.skillsUsed, sseSkills: tracker.sseSkillsUsed, priorSkills: params.priorSkillsUsed,
    extractedVerified: extracted.verifiedCommands, sseVerified: tracker.sseVerifiedCommands, priorVerified: params.priorVerifiedCommands,
    currentTurnFileCount: currentTurnFiles.length,
    warnings: params.warnings,
  });
  // F67-turn: cumulative filesChanged (prior attempts) must not mask an empty current turn.
  const isSilentNoop = isSilentTurn({
    text: extracted.text,
    executedToolCalls,
    currentTurnFileCount: currentTurnFiles.length,
    pendingQuestion,
  });
  // If a pre-accept failure/interruption arrived during reused-session dispatch and this turn produced
  // no text/tool/file work and no assistant error, surface that deferred terminal outcome instead of empty/completed.
  const deferred = isSilentNoop && !extracted.error ? ctx.tracker.getDeferredTerminal() : undefined;
  if (deferred) {
    if (deferred.outcome === "interrupted") return handleInterruptedTurn(ctx);
    throw new Error(deferred.errText ?? "OpenCode session execution failed");
  }
  const { finalStatus, finalError, errorCategory } = classifyTurnStatus(extracted, boundaryViolation, pendingQuestion, isSilentNoop);
  const { tokens: combinedTokens, costUsd: combinedCostUsd } = combineTurnUsage(params, extracted);
  if (params.allowAutoContinue !== false && !ctx.signal.aborted && shouldAutoContinueIncompleteTurn({ finalStatus, boundaryViolation, pendingQuestion, currentTurnFileCount: currentTurnFiles.length, text: extracted.text, toolCalls: turnToolCalls, finishReason: extracted.lastFinishReason, recoveredErrors: extracted.recoveredErrors })) {
    if (extracted.recoveredErrors && extracted.recoveredErrors.length > 0) appendTurnTelemetryWarnings(params.warnings, { recoveredErrors: extracted.recoveredErrors, reasoningTokens: extracted.tokens.reasoning });
    ctx.autoContinue = { tokens: combinedTokens, costUsd: combinedCostUsd, skillsUsed, verifiedCommands, summaryLen: extracted.text.trim().length, toolCalls: turnToolCalls, streamTruncated: hasStreamTruncationError(extracted.recoveredErrors), finishReason: extracted.lastFinishReason };
    return baseTurnResult(ctx, finalStatus);
  }
  appendTurnTelemetryWarnings(params.warnings, { recoveredErrors: extracted.recoveredErrors, reasoningChars: managed.reasoningChars, reasoningTokens: extracted.tokens.reasoning, finalStatus, text: extracted.text, toolCalls: turnToolCalls, currentTurnFileCount: currentTurnFiles.length, finishReason: extracted.lastFinishReason });
  const structured = extractStructuredOutput(ctx.baseRole, redactText(extracted.text), verifiedCommands.map((c) => ({ ...c, command: redactText(c.command) })));
  logTurnResult(ctx, { status: finalStatus, tokens: combinedTokens, costUsd: combinedCostUsd, filesChanged, boundaryViolation, skillsUsed, actualModelUsed: extracted.actualModelUsed, pendingQuestion, errorCategory, summary: turnSummaryText(extracted, pendingQuestion, isSilentNoop) });
  const { summary, truncated } = truncateSummary(redactText(extracted.text), params.maxOutputChars, params.logPath);
  managed.activeToolCalls = 0; managed.activeBackgroundJobs = 0;
  return completedTurnResult(ctx, { status: finalStatus, tokens: combinedTokens, costUsd: combinedCostUsd, filesChanged, boundaryViolation, redactedQuestion, summary, truncated, actualModelUsed: extracted.actualModelUsed, skillsUsed, structured, finalError, errorCategory });
}

async function resolveTurnOutcome(ctx: TurnCtx): Promise<TaskResult> {
  const { state, client, managed, sessionId, baseRole, execDir, signal, tracker } = ctx;
  const latchedOutcome = tracker.getOutcome();
  if (signal.aborted && latchedOutcome !== "succeeded") {
    const confirmed = await interruptAndGuard(state, client, sessionId, baseRole, execDir, managed.workspaceRoots, managed);
    if (confirmed) markSessionConfirmed(ctx);
    const reason = signal.reason;
    throw new Error(reason === "timeout" ? "timeout" : "cancelled");
  }
  if (latchedOutcome === "failed") {
    markSessionConfirmed(ctx);
    throw new Error(tracker.getExecutionError() ?? "OpenCode session execution failed");
  }
  if (latchedOutcome === "form_blocked") return handleFormBlocked(ctx);
  if (latchedOutcome === "interrupted") return handleInterruptedTurn(ctx);
  return handleSuccessfulTurn(ctx);
}

export async function runSessionTurn(state: RunnerState, params: TurnParams): Promise<TaskResult> {
  const ctx = createTurnContext(state, params);
  await snapshotReusedBaseline(ctx);
  await setupTurnEvents(ctx);
  let outcome: TaskResult;
  try {
    await dispatchPromptIfNeeded(ctx);
    await waitForTurnCompletion(ctx);
    outcome = await resolveTurnOutcome(ctx);
  } catch (err) {
    if (ctx.promptDispatched && !ctx.sessionConfirmedTerminal) {
      const confirmed = await interruptAndGuard(state, ctx.client, ctx.sessionId, ctx.baseRole, ctx.execDir, ctx.managed.workspaceRoots, ctx.managed);
      if (confirmed) markSessionConfirmed(ctx);
    }
    throw err;
  } finally {
    ctx.managed.confirmedSessionTerminal = ctx.sessionConfirmedTerminal;
    if (ctx.managed.activeTurnGeneration === ctx.turnGen) ctx.managed.activeTurnGeneration = undefined;
    ctx.tracker.cleanup();
  }
  if (ctx.autoContinue && !ctx.signal.aborted) {
    const ac = ctx.autoContinue;
    const cause = ac.finishReason && ac.finishReason !== "stop" ? ` finish=${ac.finishReason}` : ac.streamTruncated ? " following stream truncation" : "";
    const msg = `Detected incomplete output (${ac.summaryLen} chars after ${ac.toolCalls} tool calls${cause}); automatically sent 1 continuation cue in the same session.`;
    params.warnings.push(msg);
    try { state.runLogs.append(ctx.managed.taskId, { ts: new Date().toISOString(), type: "progress", summary: msg }); } catch { /* diagnostic */ }
    return runSessionTurn(state, { ...params, allowAutoContinue: false, isReusedSession: true, sendPrompt: true, delivery: "steer", promptText: AUTO_CONTINUE_PROMPT, files: undefined, revalidateFiles: undefined, skills: undefined, priorTokens: ac.tokens, priorCostUsd: ac.costUsd, priorSkillsUsed: ac.skillsUsed, priorVerifiedCommands: ac.verifiedCommands });
  }
  return outcome;
}
