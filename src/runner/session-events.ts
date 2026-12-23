import type { OpenCodeClient, OpenCodeEvent } from "../opencode/client.js";
import { redactExcerpt, redactText } from "../security.js";
import type { RoleName, VerifiedCommandRecord } from "../types.js";
import { extractEventSessionId, extractStructuredError, formatToolBreadcrumb, getEventPayload, isShellToolName, isWriteToolName, notifyTaskProgress } from "./helpers.js";
import { interruptAndGuard } from "./session-control.js";
import { extractEventMessageId, extractShellOutput, isToolEventFailed, normalizeToolErrorDetail, recordToolCount, shellExitCode } from "./turn-helpers.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { normalizeRelRepoPath } from "./write-audit.js";

export interface DeferredTerminal { outcome: "failed" | "interrupted"; errText?: string }

export interface TurnEventTracker {
  sseDonePromise: Promise<void>;
  markPromptDispatched: () => void; markPromptAccepted: () => void;
  getTurnToolCount: () => number; getSuccessfulToolCount: () => number;
  getOutcome: () => TurnOutcome | null; getDeferredTerminal: () => DeferredTerminal | undefined;
  setOutcome: (v: TurnOutcome) => void;
  getExecutionError: () => string | undefined; getFormPendingQuestion: () => string | undefined;
  sseSkillsUsed: Set<string>; sseTouchedPaths: Set<string>; sseVerifiedCommands: VerifiedCommandRecord[];
  cleanup: () => void;
}

type TurnOutcome = "succeeded" | "failed" | "interrupted" | "form_blocked";
type EventHandler = (
  ctx: EventCtx, event: OpenCodeEvent, payload: Record<string, unknown>, evMsgId: string | undefined, now: number,
) => void;

interface EventCtx {
  state: RunnerState; client: OpenCodeClient; managed: ManagedTask; sessionId: string;
  baseRole: RoleName; execDir: string; waitAbort: AbortController; warnings: string[];
  isReusedSession?: boolean; baselineMessageIds?: ReadonlySet<string>;
  promptDispatched: boolean; promptAccepted: boolean; turnToolCount: number;
  successfulToolCalls: number;
  outcome: TurnOutcome | null; deferredTerminal?: DeferredTerminal; execError?: string; formQuestion?: string;
  resolveDone: () => void; sseDonePromise: Promise<void>;
  toolNameByCallId: Map<string, string>; shellCmdByCallId: Map<string, string>;
  skillNameByCallId: Map<string, string>; writePathByCallId: Map<string, string>;
  activeToolIds: Set<string>; seenToolCallIds: Set<string>;
  /** F47: callIDs that already reached a terminal status; late starts must be ignored. */
  terminalToolIds: Set<string>;
  activeJobIds: Set<string>;
  sseSkillsUsed: Set<string>; sseTouchedPaths: Set<string>; sseVerifiedCommands: VerifiedCommandRecord[];
  lastProgressLogAt: number; loggedOutputStart: boolean;
}

const NON_TERMINAL_TOOL_STATUSES = new Set(["pending", "running"]);
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "canceled", "ended", "stopped", "error"]);

function latchOutcome(ctx: EventCtx, next: TurnOutcome, errText?: string): boolean {
  if (ctx.outcome !== null) return false;
  ctx.outcome = next;
  if (errText !== undefined) ctx.execError = errText;
  return true;
}

function safeAppendEventLog(ctx: EventCtx, entry: { ts: string; type: string; summary: string; data?: Record<string, unknown> }): void {
  try { ctx.state.runLogs.append(ctx.managed.taskId, entry); } catch { /* N17: diagnostic log errors must never break event handling */ }
}

function recordProgress(ctx: EventCtx, now: number, logOpts?: { forceLog?: boolean; note?: string }): void {
  const { managed } = ctx;
  managed.lastProgressAt = now;
  notifyTaskProgress(ctx.state, managed.taskId);
  if (!logOpts?.forceLog && now - ctx.lastProgressLogAt < 60_000) return;
  ctx.lastProgressLogAt = now;
  const summary = [
    logOpts?.note, `phase=${managed.phase}`, `reasoningChars=${managed.reasoningChars ?? 0}`,
    `outputChars=${managed.outputChars ?? 0}`, `tools=${managed.toolCount}`,
    ...(managed.activeBackgroundJobs ? [`bgJobs=${managed.activeBackgroundJobs}`] : []),
  ].filter(Boolean).join(" ");
  safeAppendEventLog(ctx, { ts: new Date(now).toISOString(), type: "progress", summary });
}

function finishTurn(ctx: EventCtx, reason: string): void {
  ctx.waitAbort.abort(reason);
  ctx.resolveDone();
}

function handlePermissionEvent(ctx: EventCtx, payload: Record<string, unknown>): void {
  const reqId = String(payload.id ?? payload.requestID ?? "");
  if (!reqId) return;
  ctx.managed.permissionRejectionCount = (ctx.managed.permissionRejectionCount ?? 0) + 1;
  safeAppendEventLog(ctx, {
    ts: new Date().toISOString(), type: "permission.rejected",
    summary: `Auto-rejected interactive permission request ${reqId}`,
  });
  void ctx.client
    .replyPermission(
      ctx.sessionId, reqId, "reject",
      "Antigravity OpenCode Maestro workers run non-interactively; disallowed actions are rejected.",
    )
    .catch(() => undefined);
}

function handleFormEvent(ctx: EventCtx, payload: Record<string, unknown>): void {
  const formWarning =
    "Worker triggered an interactive OpenCode form in non-interactive mode; stopped waiting and surfaced needs_input (workers should end with [NEEDS_INPUT]: <question>).";
  const formObj = payload.form && typeof payload.form === "object" ? (payload.form as Record<string, unknown>) : payload;
  const rawQ = String(
    formObj.question ?? formObj.title ?? formObj.prompt ?? formObj.message ?? "Worker requested interactive form input",
  );
  // Check outcome latch BEFORE mutating visible task state so late form events cannot pollute completed turns.
  if (!latchOutcome(ctx, "form_blocked")) return;
  ctx.warnings.push(formWarning);
  ctx.formQuestion = redactText(rawQ).slice(0, 1000);
  ctx.managed.pendingQuestion = ctx.formQuestion;
  ctx.managed.phase = "needs_input";
  notifyTaskProgress(ctx.state, ctx.managed.taskId);
  ctx.state.liveStatus.sync(ctx.state.tasks.values(), { immediate: true });
  safeAppendEventLog(ctx, {
    ts: new Date().toISOString(), type: "needs_input", summary: `${formWarning} Question: ${ctx.formQuestion}`,
  });
  ctx.waitAbort.abort("form-blocked");
  void interruptAndGuard(ctx.state, ctx.client, ctx.sessionId, ctx.baseRole, ctx.execDir, ctx.managed.workspaceRoots, ctx.managed);
  ctx.resolveDone();
}

function handleReasoningEvent(ctx: EventCtx, payload: Record<string, unknown>, now: number): void {
  ctx.managed.phase = "receiving_reasoning";
  if (typeof payload.delta === "string" && payload.delta.length > 0) {
    ctx.managed.reasoningChars = (ctx.managed.reasoningChars ?? 0) + payload.delta.length;
  }
  recordProgress(ctx, now);
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function handleTextEvent(ctx: EventCtx, payload: Record<string, unknown>, now: number): void {
  ctx.managed.phase = "streaming_output";
  if (typeof payload.delta === "string" && payload.delta.length > 0) {
    ctx.managed.outputChars = (ctx.managed.outputChars ?? 0) + payload.delta.length;
  }
  const firstAfterHeavyReasoning = !ctx.loggedOutputStart && (ctx.managed.reasoningChars ?? 0) >= 2000;
  if (firstAfterHeavyReasoning) ctx.loggedOutputStart = true;
  recordProgress(ctx, now, firstAfterHeavyReasoning ? { forceLog: true, note: "streaming_output started" } : undefined);
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function handleCompactionEvent(ctx: EventCtx, now: number): void {
  const entering = ctx.managed.phase !== "compacting";
  ctx.managed.phase = "compacting";
  recordProgress(ctx, now, entering ? { forceLog: true, note: "compaction started" } : undefined);
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function handleCompactionEnded(ctx: EventCtx, now: number): void {
  if (ctx.managed.phase === "compacting") ctx.managed.phase = "running";
  ctx.managed.lastProgressAt = now;
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function handleJobUpdated(ctx: EventCtx, payload: Record<string, unknown>, now: number): void {
  const jobObj = payload.info && typeof payload.info === "object" ? (payload.info as Record<string, unknown>) : payload;
  const jobId = String(jobObj.id ?? jobObj.jobID ?? "").trim();
  const jobStatus = String(jobObj.status ?? jobObj.state ?? "").toLowerCase();
  if (jobId) {
    if (TERMINAL_JOB_STATUSES.has(jobStatus)) ctx.activeJobIds.delete(jobId);
    else ctx.activeJobIds.add(jobId);
    ctx.managed.activeBackgroundJobs = ctx.activeJobIds.size;
  }
  ctx.managed.lastProgressAt = now;
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function handleSkillActivated(ctx: EventCtx, payload: Record<string, unknown>, now: number): void {
  const sName = String(payload.name ?? "").trim();
  if (sName) ctx.sseSkillsUsed.add(sName);
  ctx.managed.lastProgressAt = now;
}

function handleRetryScheduled(ctx: EventCtx, payload: Record<string, unknown>, now: number): void {
  ctx.managed.lastProgressAt = now;
  const attemptNum = typeof payload.attempt === "number" ? payload.attempt : undefined;
  safeAppendEventLog(ctx, {
    ts: new Date(now).toISOString(), type: "progress",
    summary: `OpenCode scheduled retry${attemptNum ? ` #${attemptNum}` : ""}: ${redactText(extractStructuredError(payload.error)).slice(0, 160)}`,
  });
}

function handleToolInputStarted(ctx: EventCtx, payload: Record<string, unknown>): void {
  const callId = typeof payload.id === "string" ? payload.id : "";
  const toolName = typeof payload.name === "string" ? payload.name : typeof payload.tool === "string" ? payload.tool : "";
  if (callId && toolName) ctx.toolNameByCallId.set(callId, toolName);
}

function registerToolStart(ctx: EventCtx, callId: string, isDuplicate: boolean): void {
  const { managed } = ctx;
  if (!isDuplicate) {
    if (callId) ctx.seenToolCallIds.add(callId);
    managed.toolCount++;
    ctx.turnToolCount++;
  }
  if (callId) {
    ctx.activeToolIds.add(callId);
    managed.activeToolCalls = ctx.activeToolIds.size;
  } else if (!isDuplicate) {
    managed.activeToolCalls = (managed.activeToolCalls ?? 0) + 1;
  }
}
function recordSkillInput(ctx: EventCtx, toolName: string, callId: string, input: Record<string, unknown>): void {
  if (toolName.toLowerCase() !== "skill") return;
  const sName = String(input.id ?? input.name ?? input.skill ?? "").trim();
  if (sName && callId) ctx.skillNameByCallId.set(callId, sName);
}

function recordWriteInput(ctx: EventCtx, toolName: string, callId: string, input: Record<string, unknown>): void {
  if (!isWriteToolName(toolName)) return;
  const fp = String(input.filePath ?? input.path ?? input.file ?? "").trim();
  // D010/F43: remember the target so completion can confirm it, but never
  // attribute the write before the tool has actually completed successfully.
  if (!fp) return;
  if (callId) ctx.writePathByCallId.set(callId, fp);
}

function recordShellInput(ctx: EventCtx, toolName: string, callId: string, input: Record<string, unknown>): void {
  if (!isShellToolName(toolName)) return;
  const cmd = String(input.command ?? input.cmd ?? "").trim();
  if (cmd && callId) ctx.shellCmdByCallId.set(callId, cmd);
}

function recordToolInputMeta(ctx: EventCtx, toolName: string, callId: string, input: Record<string, unknown>): void {
  recordSkillInput(ctx, toolName, callId, input);
  recordWriteInput(ctx, toolName, callId, input);
  recordShellInput(ctx, toolName, callId, input);
}

function handleToolStarted(ctx: EventCtx, event: OpenCodeEvent, payload: Record<string, unknown>, now: number): void {
  const callId = typeof payload.id === "string" ? payload.id : "";
  // F47: a duplicate/late pending or running event must not resurrect a callID
  // that already reached a terminal status.
  if (callId && ctx.terminalToolIds.has(callId)) return;
  const { managed } = ctx;
  managed.phase = "running";
  managed.lastProgressAt = now;
  const isDuplicate = Boolean(callId && ctx.seenToolCallIds.has(callId));
  registerToolStart(ctx, callId, isDuplicate);
  const toolName = String(payload.tool ?? payload.name ?? (callId ? ctx.toolNameByCallId.get(callId) : undefined) ?? "");
  if (toolName) managed.lastTool = toolName;
  if (!isDuplicate && toolName) recordToolCount(managed, toolName);
  const input = (payload.input && typeof payload.input === "object" ? payload.input : {}) as Record<string, unknown>;
  recordToolInputMeta(ctx, toolName, callId, input);
  const crumb = formatToolBreadcrumb(event, ctx.toolNameByCallId);
  managed.recentBreadcrumbs.push(crumb);
  if (managed.recentBreadcrumbs.length > 12) managed.recentBreadcrumbs.shift();
  safeAppendEventLog(ctx, { ts: new Date().toISOString(), type: "tool", summary: crumb });
  ctx.state.liveStatus.sync(ctx.state.tasks.values());
}

function decrementActiveTool(ctx: EventCtx, callId: string): void {
  if (callId) {
    if (ctx.activeToolIds.delete(callId)) ctx.managed.activeToolCalls = ctx.activeToolIds.size;
  } else if (ctx.activeToolIds.size === 0) {
    ctx.managed.activeToolCalls = Math.max(0, (ctx.managed.activeToolCalls ?? 0) - 1);
  }
}

function recordSkillCompletion(
  ctx: EventCtx, toolName: string, callId: string, payload: Record<string, unknown>, toolFailed: boolean,
): void {
  if (toolName.toLowerCase() !== "skill" && !(callId && ctx.skillNameByCallId.has(callId))) return;
  if (toolFailed) return;
  const input = payload.input as Record<string, unknown> | undefined;
  const sName =
    ctx.skillNameByCallId.get(callId) ?? String(input?.id ?? input?.name ?? input?.skill ?? "").trim();
  if (sName) ctx.sseSkillsUsed.add(sName);
}

function recordWriteCompletion(
  ctx: EventCtx, toolName: string, callId: string, payload: Record<string, unknown>, toolFailed: boolean,
): void {
  if (!isWriteToolName(toolName) && !(callId && ctx.writePathByCallId.has(callId))) return;
  const input = payload.input as Record<string, unknown> | undefined;
  const fp = ctx.writePathByCallId.get(callId) ?? String(input?.filePath ?? input?.path ?? input?.file ?? "").trim();
  if (!fp) return;
  if (toolFailed) {
    ctx.sseTouchedPaths.delete(fp);
    return;
  }
  ctx.sseTouchedPaths.add(fp);
  const norm = normalizeRelRepoPath(ctx.execDir, fp);
  if (norm) {
    // F43: only a completed write/edit/patch is confirmed as touching the path.
    ctx.managed.confirmedTouchedPaths.add(norm);
    // F49: record when the confirmation happened for turn-window peer filtering.
    if (ctx.managed.confirmedTouchedPathsAt) ctx.managed.confirmedTouchedPathsAt.set(norm, Date.now());
    else ctx.managed.confirmedTouchedPathsAt = new Map([[norm, Date.now()]]);
  }
}

function shellCommandForCall(ctx: EventCtx, callId: string, payload: Record<string, unknown>): string {
  const cached = ctx.shellCmdByCallId.get(callId);
  if (cached !== undefined) return cached;
  const input = payload.input as Record<string, unknown> | undefined;
  return String(input?.command ?? "").trim();
}

function recordShellCompletion(ctx: EventCtx, toolName: string, callId: string, payload: Record<string, unknown>): void {
  if (!isShellToolName(toolName) && !(callId && ctx.shellCmdByCallId.has(callId))) return;
  const evStatus = String(payload.status ?? "").toLowerCase();
  // F46: rejected/denied/unexecuted shell calls are never verified commands.
  if (evStatus === "rejected" || evStatus === "denied" || evStatus === "pending" || evStatus === "running") return;
  const cmd = shellCommandForCall(ctx, callId, payload);
  if (!cmd) return;
  const exitCode = shellExitCode(payload);
  // Only executed shell invocations with a valid integer exit code are verified.
  if (exitCode === undefined) return;
  const rawOut = extractShellOutput(payload);
  ctx.sseVerifiedCommands.push({
    command: redactExcerpt(cmd, 300), exitCode,
    ...(callId ? { callID: callId } : {}),
    ...(rawOut ? { outputExcerpt: redactExcerpt(rawOut, 300) } : {}),
  });
}

function handleToolCompleted(ctx: EventCtx, event: OpenCodeEvent, payload: Record<string, unknown>, now: number): void {
  const callId = typeof payload.id === "string" ? payload.id : "";
  const evStatus = String(payload.status ?? "").toLowerCase();
  // F43/F47: a pending/running "completion" is not terminal; a duplicate or
  // late terminal event for an already-finished callID is ignored.
  if (NON_TERMINAL_TOOL_STATUSES.has(evStatus)) return;
  if (callId && ctx.terminalToolIds.has(callId)) return;
  if (callId) ctx.terminalToolIds.add(callId);
  ctx.managed.lastProgressAt = now;
  decrementActiveTool(ctx, callId);
  const toolName = String(payload.tool ?? payload.name ?? (callId ? ctx.toolNameByCallId.get(callId) : undefined) ?? "");
  const toolFailed = isToolEventFailed(event.type, payload, evStatus);
  // F67-output/F67-turn: track meaningful successful calls separately from rejected/denied/errored attempts.
  if (!toolFailed) {
    ctx.successfulToolCalls++;
  } else {
    const statusLabel = evStatus || (event.type === "session.tool.failed" ? "failed" : "error");
    const exitCode = isShellToolName(toolName) ? shellExitCode(payload) : undefined;
    const label = toolName || "unknown";
    const errDetail = normalizeToolErrorDetail(ctx.baseRole, label, redactText(extractStructuredError(payload.error ?? payload.reason ?? payload.message)).slice(0, 160));
    safeAppendEventLog(ctx, {
      ts: new Date(now).toISOString(), type: "tool_error",
      summary: `[${label}] ${statusLabel}${exitCode !== undefined ? ` (exit ${exitCode})` : ""}${errDetail && errDetail !== "Unknown OpenCode execution error" ? `: ${errDetail}` : ""}`,
      data: { tool: label, status: statusLabel, ...(exitCode !== undefined ? { exitCode } : {}) },
    });
  }
  recordSkillCompletion(ctx, toolName, callId, payload, toolFailed);
  recordWriteCompletion(ctx, toolName, callId, payload, toolFailed);
  recordShellCompletion(ctx, toolName, callId, payload);
}

function isStaleReusedIdle(ctx: EventCtx, evMsgId: string | undefined): boolean {
  return Boolean(ctx.isReusedSession && !evMsgId && !ctx.promptAccepted);
}

function handleTerminalCompletion(
  ctx: EventCtx, evMsgId: string | undefined, next: TurnOutcome, errText?: string,
): void {
  if (isStaleReusedIdle(ctx, evMsgId)) {
    // Stash pre-accept failures/interruptions so a genuine fast failure is not silently masked as empty/completed
    // if the new turn produces no text or tool activity, while still ignoring stale pre-accept failures when the
    // new turn executes normally.
    if ((next === "failed" || next === "interrupted") && !ctx.deferredTerminal) {
      ctx.deferredTerminal = { outcome: next, errText };
    }
    return;
  }
  if (latchOutcome(ctx, next, errText)) finishTurn(ctx, "sse-done");
}

function handleCompletionEvent(
  ctx: EventCtx, event: OpenCodeEvent, payload: Record<string, unknown>, evMsgId: string | undefined,
): void {
  if (event.type === "session.execution.failed") {
    handleTerminalCompletion(ctx, evMsgId, "failed", extractStructuredError(payload.error ?? payload.message));
    return;
  }
  if (event.type === "session.execution.interrupted") {
    handleTerminalCompletion(ctx, evMsgId, "interrupted");
    return;
  }
  handleTerminalCompletion(ctx, evMsgId, "succeeded");
}

const markProgress: EventHandler = (ctx, _event, _payload, _evMsgId, now) => {
  ctx.managed.lastProgressAt = now;
};

const formHandler: EventHandler = (ctx, _e, payload) => handleFormEvent(ctx, payload);
const reasoningHandler: EventHandler = (ctx, _e, payload, _m, now) => handleReasoningEvent(ctx, payload, now);
const textHandler: EventHandler = (ctx, _e, payload, _m, now) => handleTextEvent(ctx, payload, now);
const compactionHandler: EventHandler = (ctx, _e, _p, _m, now) => handleCompactionEvent(ctx, now);
const compactionEndHandler: EventHandler = (ctx, _e, _p, _m, now) => handleCompactionEnded(ctx, now);
const toolStartedHandler: EventHandler = (ctx, event, payload, _m, now) => handleToolStarted(ctx, event, payload, now);
const toolCompletedHandler: EventHandler = (ctx, event, payload, _m, now) => handleToolCompleted(ctx, event, payload, now);
const completionHandler: EventHandler = (ctx, event, payload, evMsgId) => handleCompletionEvent(ctx, event, payload, evMsgId);

const HANDLERS: Readonly<Record<string, EventHandler>> = {
  "permission.asked": (ctx, _e, payload) => handlePermissionEvent(ctx, payload),
  "form.created": formHandler, "form.asked": formHandler, "session.form": formHandler,
  "session.reasoning.started": reasoningHandler, "session.reasoning.delta": reasoningHandler,
  "session.text.started": textHandler, "session.text.delta": textHandler,
  "session.compaction.started": compactionHandler, "session.compaction.delta": compactionHandler,
  "session.compaction.ended": compactionEndHandler, "session.compaction.failed": compactionEndHandler,
  "experimental.job.updated": (ctx, _e, payload, _m, now) => handleJobUpdated(ctx, payload, now),
  "session.skill.activated": (ctx, _e, payload, _m, now) => handleSkillActivated(ctx, payload, now),
  "session.retry.scheduled": (ctx, _e, payload, _m, now) => handleRetryScheduled(ctx, payload, now),
  "session.tool.progress": markProgress, "session.tool.input.delta": markProgress,
  "session.tool.input.ended": markProgress, "session.reasoning.ended": markProgress,
  "session.text.ended": markProgress, "session.step.started": markProgress,
  "session.step.first-token": markProgress, "session.step.streamed": markProgress,
  "session.step.ended": markProgress, "session.usage.updated": markProgress,
  "session.tool.input.started": (ctx, _e, payload) => handleToolInputStarted(ctx, payload),
  "session.tool.called": toolStartedHandler, "session.tool.started": toolStartedHandler,
  "session.tool.success": toolCompletedHandler, "session.tool.failed": toolCompletedHandler,
  "session.tool.completed": toolCompletedHandler, "session.tool.finished": toolCompletedHandler,
  "session.tool.result": toolCompletedHandler,
  "session.execution.succeeded": completionHandler, "session.idle": completionHandler,
  "session.execution.failed": completionHandler, "session.execution.interrupted": completionHandler,
};

function onManagedAbort(ctx: EventCtx): void {
  ctx.waitAbort.abort(ctx.managed.abortController.signal.reason);
  void interruptAndGuard(
    ctx.state, ctx.client, ctx.sessionId, ctx.baseRole, ctx.execDir, ctx.managed.workspaceRoots, ctx.managed,
  );
  ctx.resolveDone();
}

function createEventContext(
  state: RunnerState,
  opts: {
    client: OpenCodeClient; managed: ManagedTask; sessionId: string; baseRole: RoleName; execDir: string;
    waitAbort: AbortController; warnings: string[]; waitForPromptDispatch?: boolean;
    isReusedSession?: boolean; baselineMessageIds?: ReadonlySet<string>;
  },
): EventCtx {
  let resolveDone!: () => void;
  const sseDonePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const initial = opts.waitForPromptDispatch !== true;
  return {
    state, client: opts.client, managed: opts.managed, sessionId: opts.sessionId, baseRole: opts.baseRole,
    execDir: opts.execDir, waitAbort: opts.waitAbort, warnings: opts.warnings,
    isReusedSession: opts.isReusedSession, baselineMessageIds: opts.baselineMessageIds,
    promptDispatched: initial, promptAccepted: initial, turnToolCount: 0, successfulToolCalls: 0, outcome: null,
    resolveDone, sseDonePromise,
    toolNameByCallId: new Map(), shellCmdByCallId: new Map(), skillNameByCallId: new Map(),
    writePathByCallId: new Map(), activeToolIds: new Set(), seenToolCallIds: new Set(),
    terminalToolIds: new Set(), activeJobIds: new Set(),
    sseSkillsUsed: new Set(), sseTouchedPaths: new Set(), sseVerifiedCommands: [],
    lastProgressLogAt: Date.now(), loggedOutputStart: false,
  };
}

function handleIncomingEvent(ctx: EventCtx, event: OpenCodeEvent): void {
  if (event.type === "model.updated" || event.type === "provider.updated") ctx.state.models.invalidate();
  if (extractEventSessionId(event) !== ctx.sessionId) return;
  const payload = getEventPayload(event);
  const evMsgId = extractEventMessageId(payload);
  // B07 + D008: Ignore late events belonging to a prior turn's message ID or arriving before prompt dispatch.
  if (evMsgId && ctx.baselineMessageIds?.has(evMsgId)) return;
  if (!ctx.promptDispatched) return;
  const now = Date.now();
  ctx.managed.lastEventAt = now;
  HANDLERS[event.type]?.(ctx, event, payload, evMsgId, now);
}

function buildTracker(ctx: EventCtx, unsub: () => void, onAbort: () => void): TurnEventTracker {
  return {
    sseDonePromise: ctx.sseDonePromise,
    markPromptDispatched: () => { ctx.promptDispatched = true; },
    markPromptAccepted: () => { ctx.promptAccepted = true; },
    getTurnToolCount: () => ctx.turnToolCount,
    getSuccessfulToolCount: () => ctx.successfulToolCalls,
    getOutcome: () => ctx.outcome,
    getDeferredTerminal: () => ctx.deferredTerminal,
    setOutcome: (v) => { latchOutcome(ctx, v); },
    getExecutionError: () => ctx.execError,
    getFormPendingQuestion: () => ctx.formQuestion,
    sseSkillsUsed: ctx.sseSkillsUsed, sseTouchedPaths: ctx.sseTouchedPaths,
    sseVerifiedCommands: ctx.sseVerifiedCommands,
    cleanup: () => {
      ctx.waitAbort.abort("cleanup");
      unsub();
      ctx.managed.abortController.signal.removeEventListener("abort", onAbort);
    },
  };
}

export function subscribeTurnEvents(
  state: RunnerState,
  opts: {
    client: OpenCodeClient; managed: ManagedTask; sessionId: string; baseRole: RoleName; execDir: string;
    waitAbort: AbortController; warnings: string[]; waitForPromptDispatch?: boolean;
    isReusedSession?: boolean; baselineMessageIds?: ReadonlySet<string>;
  },
): TurnEventTracker {
  const ctx = createEventContext(state, opts);
  const onAbort = () => onManagedAbort(ctx);
  ctx.managed.abortController.signal.addEventListener("abort", onAbort, { once: true });
  const unsub = ctx.client.subscribeEvents((event) => handleIncomingEvent(ctx, event));
  return buildTracker(ctx, unsub, onAbort);
}
