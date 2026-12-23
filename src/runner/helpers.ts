import crypto from "node:crypto";
import type { ProviderCooldownTracker } from "../models.js";
import { OpenCodeHttpError, type OpenCodeClient, type OpenCodeEvent } from "../opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../opencode/go-quota.js";
import { formatModelRef, parseModelString, redactText } from "../security.js";
import type { ModelRef, TaskPhase, TaskProgressInfo, TokenUsage } from "../types.js";
import type { ManagedTask, RunnerState } from "./types.js";

export function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function addTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  const input = a.input + b.input;
  const output = a.output + b.output;
  const reasoning = a.reasoning + b.reasoning;
  const cacheRead = a.cacheRead + b.cacheRead;
  const cacheWrite = a.cacheWrite + b.cacheWrite;
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
  };
}

export function extractModelBaseKey(modelStr: string | undefined): string | undefined {
  if (!modelStr) return undefined;
  try {
    const ref = parseModelString(modelStr);
    return `${ref.providerID}/${ref.modelID}`;
  } catch {
    return undefined;
  }
}

export function getEventPayload(event: OpenCodeEvent): Record<string, unknown> {
  if (event.data && typeof event.data === "object") {
    return event.data as Record<string, unknown>;
  }
  if (event.properties && typeof event.properties === "object") {
    return event.properties;
  }
  return event as Record<string, unknown>;
}

const asSessionId = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function nestedSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  return asSessionId((value as Record<string, unknown>).sessionID);
}

export function extractEventSessionId(event: OpenCodeEvent): string | undefined {
  const payload = getEventPayload(event);
  // OpenCode v2.4+ nests sessionID inside data.form (form.created) and data.info (experimental.job.updated).
  return asSessionId(event.sessionID) ?? asSessionId(payload.sessionID) ?? asSessionId(payload.sessionId)
    ?? nestedSessionId(payload.form) ?? nestedSessionId(payload.info);
}

const STRUCTURED_ERROR_FIELDS: ReadonlyArray<{ key: string; format: (value: unknown) => string | undefined }> = [
  { key: "type", format: (value) => (typeof value === "string" ? value : undefined) },
  { key: "status", format: (value) => (typeof value === "number" ? `HTTP ${value}` : undefined) },
  { key: "message", format: (value) => (typeof value === "string" ? value : undefined) },
];

function formatStructuredError(obj: Record<string, unknown>): string {
  const parts = STRUCTURED_ERROR_FIELDS
    .map(({ key, format }) => format(obj[key]))
    .filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join(": ") : safelyStringify(obj);
}

function safelyStringify(obj: Record<string, unknown>): string {
  try {
    return JSON.stringify(obj);
  } catch {
    return "Session execution failed";
  }
}

export function extractStructuredError(raw: unknown): string {
  if (!raw) return "Session execution failed";
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") return formatStructuredError(raw as Record<string, unknown>);
  return String(raw);
}

export function toInstructionSkillKey(skillName: string): string {
  // OpenCode v2.4.6 InstructionEntry.Key requires ^[a-z0-9][a-z0-9._-]*$
  // D031: Preserve backward-compatible key for already-canonical names, append a short deterministic hash when sanitization alters the name.
  const lower = skillName.toLowerCase();
  const safe = lower
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  if (safe && safe === lower) {
    return `agy-skill.${safe}`;
  }
  const suffix = crypto.createHash("sha256").update(skillName).digest("hex").slice(0, 6);
  return `agy-skill.${safe || "skill"}-${suffix}`;
}

export function formatToolBreadcrumb(event: OpenCodeEvent, toolNameByCallId: Map<string, string>): string {
  const payload = getEventPayload(event);
  const callId = typeof payload.id === "string" ? payload.id : "";
  const tool = String(
    payload.tool ?? payload.name ?? (callId ? toolNameByCallId.get(callId) : undefined) ?? "tool",
  );
  const input = (payload.input ?? {}) as Record<string, unknown>;
  const target =
    input.filePath ??
    input.path ??
    input.pattern ??
    input.command ??
    input.id ??
    input.name ??
    input.url ??
    input.query ??
    "";
  // N19: Redact full raw target before clipping so secrets spanning the 100-char boundary never leak.
  const shortTarget = redactText(String(target)).replace(/\s+/g, " ").slice(0, 100);
  return shortTarget ? `-> [${tool}] ${shortTarget}` : `-> [${tool}]`;
}

export function isShellToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "bash" || lower === "shell" || lower === "terminal" || lower === "run_command";
}

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["write", "edit", "multiedit", "patch", "apply_patch", "create", "delete", "file_write", "file_edit"]);

export function isWriteToolName(name: string): boolean {
  return WRITE_TOOL_NAMES.has(name.toLowerCase());
}

export function parseExitCodeFromUnknown(val: unknown): number | undefined {
  // F60 + N24: Only finite safe integers are valid process exit codes; reject overflowed strings and fractions.
  if (typeof val === "number") return Number.isSafeInteger(val) ? val : undefined;
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

const RATE_LIMIT_SUBSTRINGS: readonly string[] = ["429", "rate limit", "rate-limit", "go-limit", "gousagelimiterror", "usage limit", "quota"];

const LOCAL_DISK_QUOTA_SUBSTRINGS: readonly string[] = ["disk quota exceeded", "no space left on device", "enospc", "edquot"];

// F59: Local filesystem/OS quota errors (EDQUOT/ENOSPC) are NOT provider rate-limit/quota errors.
function isLocalDiskQuotaError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
    ?? ((err as { cause?: NodeJS.ErrnoException } | undefined)?.cause)?.code;
  if (code === "EDQUOT" || code === "ENOSPC") return true;
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  return LOCAL_DISK_QUOTA_SUBSTRINGS.some((needle) => msg.includes(needle));
}

export function isRateLimitOrQuotaError(err: unknown): boolean {
  if (err instanceof OpenCodeHttpError && err.status === 429) return true;
  if (isLocalDiskQuotaError(err)) return false;
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  return RATE_LIMIT_SUBSTRINGS.some((needle) => msg.includes(needle));
}

export function isRetryableProviderError(err: unknown): boolean {
  if (err instanceof OpenCodeHttpError) {
    return err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (isRateLimitOrQuotaError(err)) return true;
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  return msg.includes("unavailable") || msg.includes("overloaded");
}

const PROVIDER_WIDE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const PROVIDER_WIDE_SUBSTRINGS: readonly string[] = ["provider", "account", "organization", "billing", "service unavailable", "bad gateway"];

export function isProviderWideError(err: unknown): boolean {
  if (err instanceof OpenCodeHttpError && PROVIDER_WIDE_STATUSES.has(err.status)) return true;
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  return PROVIDER_WIDE_SUBSTRINGS.some((needle) => msg.includes(needle));
}

interface AttemptRecoveryOptions {
  err: unknown; client: OpenCodeClient; cooldowns: ProviderCooldownTracker; goQuotaRotator: OpenCodeGoQuotaRotator;
  chosenModel: ModelRef; attempt: number; attemptCandidates: ModelRef[]; goAccountRotations: number;
  autoRotateGoAccounts?: boolean; signal: AbortSignal; warnings: string[];
}

interface RecoveryResult { nextAttempt: number | null; goAccountRotations: number; overrideError?: Error }

function shouldAttemptGoRotation(opts: AttemptRecoveryOptions): boolean {
  return (
    opts.autoRotateGoAccounts !== false &&
    opts.chosenModel.providerID === "opencode-go" &&
    isRateLimitOrQuotaError(opts.err) &&
    opts.goAccountRotations < 3
  );
}

function findNextNonGoCandidate(candidates: ModelRef[], attempt: number): number | null {
  const idx = candidates.findIndex((c, idx) => idx > attempt && c.providerID !== "opencode-go");
  return idx === -1 ? null : idx;
}

async function applyGoRotation(opts: AttemptRecoveryOptions): Promise<{ handled: boolean; result?: RecoveryResult }> {
  if (!shouldAttemptGoRotation(opts)) return { handled: false };
  const rot = await opts.goQuotaRotator.handleRateLimitError(opts.client, opts.err, opts.signal);
  if (rot.action === "retry_same_model") {
    // F57: Rotation only proves the provider/account is reachable again; keep unrelated model-scoped cooldowns.
    opts.cooldowns.clearProviderOnly("opencode-go");
    opts.warnings.push(rot.reason);
    return { handled: true, result: { nextAttempt: opts.attempt, goAccountRotations: opts.goAccountRotations + 1 } };
  }
  if (rot.action === "all_exhausted") {
    opts.warnings.push(rot.reason);
    opts.cooldowns.markCooldown("opencode-go", 45_000);
    const nextNonGo = findNextNonGoCandidate(opts.attemptCandidates, opts.attempt);
    return {
      handled: true,
      result: {
        nextAttempt: nextNonGo, goAccountRotations: opts.goAccountRotations,
        ...(nextNonGo === null ? { overrideError: new Error(rot.reason) } : {}),
      },
    };
  }
  // model_fallback: active Go account quota is healthy (e.g. DeepSeek burst 429) -> model-scoped cooldown only!
  // F07: Unverified candidates never prove all accounts are exhausted, so surface the reason and never
  // apply a provider-wide cooldown that would strand the whole provider.
  if (rot.unverifiedCandidates === true) opts.warnings.push(rot.reason);
  opts.cooldowns.markModelCooldown(opts.chosenModel.providerID, opts.chosenModel.modelID, 45_000);
  return { handled: true };
}

function markCooldownForError(err: unknown, chosenModel: ModelRef, cooldowns: ProviderCooldownTracker): void {
  if (isProviderWideError(err)) cooldowns.markCooldown(chosenModel.providerID, 45_000);
  else cooldowns.markModelCooldown(chosenModel.providerID, chosenModel.modelID, 45_000);
}

function advanceFallbackAttempt(opts: AttemptRecoveryOptions, modelBaseKey: string): RecoveryResult {
  if (opts.attempt + 1 >= opts.attemptCandidates.length) {
    return { nextAttempt: null, goAccountRotations: opts.goAccountRotations };
  }
  opts.warnings.push(
    `Model "${modelBaseKey}" returned retryable error (${redactText((opts.err as Error).message)}); retrying with "${formatModelRef(opts.attemptCandidates[opts.attempt + 1])}".`,
  );
  return { nextAttempt: opts.attempt + 1, goAccountRotations: opts.goAccountRotations };
}

export async function decideAttemptRecovery(opts: AttemptRecoveryOptions): Promise<RecoveryResult> {
  const { err, chosenModel, signal } = opts;
  const modelBaseKey = `${chosenModel.providerID}/${chosenModel.modelID}`;
  if (signal.aborted || !isRetryableProviderError(err)) {
    return { nextAttempt: null, goAccountRotations: opts.goAccountRotations };
  }
  const rotation = await applyGoRotation(opts);
  if (rotation.result) return rotation.result;
  if (!rotation.handled) markCooldownForError(err, chosenModel, opts.cooldowns);
  return advanceFallbackAttempt(opts, modelBaseKey);
}

export function snapshotTaskProgress(managed: ManagedTask, now = Date.now()): TaskProgressInfo {
  return {
    phase: managed.phase,
    reasoningChars: managed.reasoningChars ?? 0,
    outputChars: managed.outputChars ?? 0,
    activeTools: managed.activeToolCalls ?? 0,
    activeBackgroundJobs: managed.activeBackgroundJobs ?? 0,
    lastEventAgeMs: Math.max(0, now - managed.lastEventAt),
    ...(managed.timeoutExtendedMs ? { timeoutExtendedMs: managed.timeoutExtendedMs } : {}),
    ...(managed.budgetExtensions ? { budgetExtensions: managed.budgetExtensions } : {}),
  };
}

export interface ExecutionDeadlineController {
  startExecution(execStartMs: number): void; pauseStall(): void; resumeStall(): void;
  clear(): void; getEffectiveBudgetMs(): number;
}

/** Queue wait is separate from execution; stall watchdog and streaming grace stay bounded by hard cap. */
interface ExecutionDeadlineOptions {
  managed: ManagedTask; baseTimeoutMs: number; explicitTimeout: boolean; hardCapMs?: number;
  streamingGraceMs?: number; streamingGraceMaxMs?: number; wrapUpLeadMs?: number;
  onExtend?: (info: { extendedByMs: number; totalExtendedMs: number; totalBudgetMs: number; count: number; phase: TaskPhase }) => void;
  onWrapUp?: (info: { remainingMs: number; phase: TaskPhase }) => void;
}
export function effectiveStallWindowMs(
  baseStallMs: number, phase: string, activeTools: number, activeBackgroundJobs: number,
): number {
  const extended = phase === "receiving_reasoning" || phase === "streaming_output" ||
    phase === "compacting" || activeTools > 0 || activeBackgroundJobs > 0;
  return extended ? baseStallMs * 3 : baseStallMs;
}

function computeActiveWindowMs(managed: ManagedTask): number {
  const base = Math.max(10, managed.stallThresholdMs || 120_000);
  return effectiveStallWindowMs(base, managed.phase, managed.activeToolCalls ?? 0, managed.activeBackgroundJobs ?? 0);
}

export function createExecutionDeadline(opts: ExecutionDeadlineOptions): ExecutionDeadlineController {
  const { managed, baseTimeoutMs, explicitTimeout } = opts;
  const hardCapMs = explicitTimeout ? Math.max(10, baseTimeoutMs) : Math.max(10, opts.hardCapMs ?? 1_800_000);
  const defaultStreamingGrace = (explicitTimeout ? baseTimeoutMs >= 60_000 : hardCapMs >= 180_000) ? 30_000 : 0;
  const streamingGraceMs = Math.max(0, opts.streamingGraceMs ?? defaultStreamingGrace);
  const defaultStreamingGraceMax = opts.streamingGraceMs !== undefined ? streamingGraceMs : streamingGraceMs * 4;
  const streamingGraceMaxMs = Math.max(0, opts.streamingGraceMaxMs ?? defaultStreamingGraceMax);
  const defaultWrapUpLead = explicitTimeout
    ? baseTimeoutMs >= 90_000 ? Math.min(60_000, Math.floor(baseTimeoutMs * 0.2)) : 0
    : hardCapMs >= 180_000 ? 60_000 : 0;
  const wrapUpLeadMs = Math.max(0, opts.wrapUpLeadMs ?? defaultWrapUpLead);
  let effectiveBudgetMs = hardCapMs;
  let extensionCount = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wrapUpTimer: ReturnType<typeof setTimeout> | null = null;
  let execStartedAt: number | null = null;
  let hardCapAt = 0;
  let cleared = false;
  let wrapUpSent = false;
  let streamingGraceTotalMs = 0;
  let lastGraceOutputChars = -1;
  let stallPaused = false;

  const arm = (delayMs: number, cb: () => void) => {
    if (timer) clearTimeout(timer);
    if (cleared) return;
    timer = setTimeout(cb, Math.max(1, delayMs));
  };

  // Guard queue/lock waiting separately: default tasks can wait up to hardCapMs while active slots finish,
  // whereas explicit caller/batch timeouts retain bounded queue wait matching baseTimeoutMs.
  const queueBudgetMs = explicitTimeout ? baseTimeoutMs : Math.max(baseTimeoutMs, hardCapMs);
  arm(queueBudgetMs, () => {
    if (!cleared && execStartedAt === null) managed.abortController.abort("timeout");
  });

  const handleBudgetExhausted = (now: number) => {
    if (cleared || execStartedAt === null) return;
    const lastProg = managed.lastProgressAt ?? execStartedAt;
    const remainingGrace = streamingGraceMaxMs - streamingGraceTotalMs;
    const curOutput = managed.outputChars ?? 0;
    const outputGrowing = streamingGraceTotalMs === 0 || curOutput > lastGraceOutputChars;
    if (
      remainingGrace > 0 && streamingGraceMs > 0 && managed.phase === "streaming_output" &&
      outputGrowing && now - lastProg <= computeActiveWindowMs(managed)
    ) {
      const graceStep = Math.min(streamingGraceMs, remainingGrace);
      streamingGraceTotalMs += graceStep;
      lastGraceOutputChars = curOutput;
      effectiveBudgetMs += graceStep;
      extensionCount += 1;
      managed.timeoutExtendedMs = streamingGraceTotalMs;
      managed.budgetExtensions = extensionCount;
      opts.onExtend?.({ extendedByMs: graceStep, totalExtendedMs: streamingGraceTotalMs, totalBudgetMs: effectiveBudgetMs, count: extensionCount, phase: managed.phase });
      arm(graceStep, () => handleBudgetExhausted(Date.now()));
      return;
    }
    managed.abortController.abort("timeout");
  };

  const onWatchdogTick = () => {
    if (cleared || execStartedAt === null) return;
    const now = Date.now();
    if (now >= hardCapAt) { handleBudgetExhausted(now); return; }
    if (stallPaused) { arm(Math.max(1, hardCapAt - now), onWatchdogTick); return; }
    const activeWindow = computeActiveWindowMs(managed);
    const lastProg = managed.lastProgressAt ?? execStartedAt;
    const idleMs = Math.max(0, now - lastProg);
    if (managed.phase !== "needs_input" && idleMs >= activeWindow) {
      effectiveBudgetMs = Math.max(1, now - execStartedAt);
      managed.abortController.abort("timeout");
      return;
    }
    const remainingToCap = Math.max(1, hardCapAt - now);
    const untilStall = managed.phase === "needs_input" ? activeWindow : Math.max(10, activeWindow - idleMs);
    arm(Math.min(untilStall, remainingToCap), onWatchdogTick);
  };

  const scheduleWatchdog = (retry: boolean) => {
    const remainingToCap = retry ? Math.max(1, hardCapAt - Date.now()) : hardCapMs;
    if (explicitTimeout) { arm(remainingToCap, () => handleBudgetExhausted(Date.now())); return; }
    arm(Math.min(Math.max(10, computeActiveWindowMs(managed)), remainingToCap), onWatchdogTick);
  };

  return {
    startExecution(startMs: number) {
      if (cleared) return;
      const retry = execStartedAt !== null;
      if (!retry) {
        execStartedAt = startMs;
        hardCapAt = startMs + hardCapMs;
        managed.execStartedAt = startMs;
        managed.timeoutExtendedMs = 0;
        managed.budgetExtensions = 0;
        if (wrapUpLeadMs > 0 && hardCapMs > wrapUpLeadMs) {
          wrapUpTimer = setTimeout(() => {
            if (!cleared && !wrapUpSent && managed.phase !== "streaming_output") {
              wrapUpSent = true;
              opts.onWrapUp?.({ remainingMs: wrapUpLeadMs, phase: managed.phase });
            }
          }, hardCapMs - wrapUpLeadMs);
        }
      }
      // Each attempt gets a fresh progress/grace baseline, while hardCapAt stays anchored to the first attempt.
      managed.lastProgressAt = startMs;
      lastGraceOutputChars = 0;
      stallPaused = false;
      if (timer) { clearTimeout(timer); timer = null; }
      scheduleWatchdog(retry);
    },
    pauseStall() {
      stallPaused = true;
      if (cleared || execStartedAt === null) return;
      // Keep only the overall hard-cap timer armed while a task waits between attempts/slots.
      arm(Math.max(1, hardCapAt - Date.now()), onWatchdogTick);
    },
    resumeStall() {
      stallPaused = false;
      if (cleared || execStartedAt === null) return;
      const now = Date.now();
      if (now >= hardCapAt) { handleBudgetExhausted(now); return; }
      if (timer) { clearTimeout(timer); timer = null; }
      scheduleWatchdog(true);
    },
    clear() {
      cleared = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (wrapUpTimer) { clearTimeout(wrapUpTimer); wrapUpTimer = null; }
    },
    getEffectiveBudgetMs() { return effectiveBudgetMs; },
  };
}
function sanitizeIdempotencyToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "task";
}
/** Deterministic OpenCode Session.ID (^ses) scoped per task and attempt. */
export function buildSessionIdempotencyId(taskId: string, attempt: number, suffix?: string): string {
  const base = sanitizeIdempotencyToken(taskId).slice(0, 42);
  const tag = suffix ? `_${sanitizeIdempotencyToken(suffix).slice(0, 8)}` : "";
  return `ses_${base}_a${Math.max(0, Math.trunc(attempt))}${tag}`;
}
/** Unique OpenCode Session.Message.ID (^msg_) scoped per task, attempt, and turn generation. */
export function buildPromptMessageId(taskId: string, turnGen: number, attempt = 0): string {
  const base = sanitizeIdempotencyToken(taskId).slice(0, 38);
  return `msg_${base}_a${Math.max(0, Math.trunc(attempt))}_t${Math.max(0, Math.trunc(turnGen))}`;
}
export function notifyTaskProgress(state: RunnerState, taskId: string): void {
  const listeners = state.progressListeners;
  if (!listeners || listeners.size === 0) return;
  for (const fn of Array.from(listeners)) {
    try { fn(taskId); } catch { /* listener errors must not affect task execution */ }
  }
}
export function subscribeTaskProgress(state: RunnerState, listener: (taskId: string) => void): () => void {
  if (!state.progressListeners) state.progressListeners = new Set();
  state.progressListeners.add(listener);
  return () => { state.progressListeners?.delete(listener); };
}
export function signalResumeChange(state: RunnerState, taskId: string): void {
  const waiters = state.resumeSignals?.get(taskId);
  if (!waiters || waiters.size === 0) return;
  state.resumeSignals?.delete(taskId);
  for (const wake of waiters) {
    try { wake(); } catch { /* ignore */ }
  }
}
export function awaitResumeChange(state: RunnerState, taskId: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (!state.resumeSignals) state.resumeSignals = new Map();
    let waiters = state.resumeSignals.get(taskId);
    if (!waiters) {
      waiters = new Set();
      state.resumeSignals.set(taskId, waiters);
    }
    const done = () => {
      waiters?.delete(done);
      if (waiters && waiters.size === 0) state.resumeSignals?.delete(taskId);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export { buildTerminalFailureResult, computePermissionHash } from "./execution-helpers.js";
export type { TerminalFailureOptions } from "./execution-helpers.js";
