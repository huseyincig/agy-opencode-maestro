import { redactText } from "../security.js";
import type { TaskPhase, TaskResult } from "../types.js";
import { awaitResumeChange, subscribeTaskProgress } from "./helpers.js";
import type { ManagedTask, RunnerState, TaskSnapshot } from "./types.js";
import { attachTaskWorktreeStatus } from "./worktree-status.js";

const IN_FLIGHT_PHASES: ReadonlySet<TaskPhase> = new Set(["receiving_reasoning", "streaming_output", "compacting"]);

function isInFlightWork(t: ManagedTask): boolean {
  return IN_FLIGHT_PHASES.has(t.phase) || (t.activeToolCalls ?? 0) > 0 || (t.activeBackgroundJobs ?? 0) > 0;
}

function formatStallDetails(t: ManagedTask, activeTools: number, activeBg: number): string {
  const counters: ReadonlyArray<readonly [string, number]> = [
    ["reasoningChars", t.reasoningChars ?? 0],
    ["outputChars", t.outputChars ?? 0],
    ["activeTools", activeTools],
    ["activeBgJobs", activeBg],
  ];
  return [
    `phase=${t.phase}`,
    ...counters.filter(([, value]) => Boolean(value)).map(([label, value]) => `${label}=${value}`),
  ].join(", ");
}

export function computeStallState(t: ManagedTask, now: number): { stale: boolean; staleWarning?: string } {
  if (t.status !== "running") return { stale: false };
  const age = now - t.lastEventAt;
  const effectiveThreshold = isInFlightWork(t) ? t.stallThresholdMs * 3 : t.stallThresholdMs;
  if (age >= effectiveThreshold) {
    const details = formatStallDetails(t, t.activeToolCalls ?? 0, t.activeBackgroundJobs ?? 0);
    return {
      stale: true,
      staleWarning: `Worker "${t.taskId}" (${t.role}, ${details}) has produced no events for ${Math.round(age / 1000)}s. Consider checking aom_task_logs, sending aom_steer_task, or cancelling.`,
    };
  }
  return { stale: false };
}

function redactOptional(text: string | undefined): string | undefined {
  return text ? redactText(text) : undefined;
}

/** Drops absent/falsy keys so snapshots keep the original conditional-spread shape. */
function compactFields<T extends object>(entries: T): Partial<T> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => Boolean(value))) as Partial<T>;
}

interface SnapshotTiming {
  endRef: number;
  elapsedMs: number;
  queueMs: number;
  executionMs: number;
}

function computeSnapshotTiming(t: ManagedTask, now: number): SnapshotTiming {
  // B15.4: Freeze elapsed time once a task finishes instead of drifting upward forever.
  const endRef = t.finishedAt ?? now;
  // F13: A resumed turn reports queue/execution relative to turnStartedAt, never the original start.
  const turnStart = t.turnStartedAt ?? t.startedAt;
  const queueMs = t.execStartedAt !== undefined ? Math.max(0, t.execStartedAt - turnStart) : Math.max(0, endRef - turnStart);
  const executionMs = t.execStartedAt !== undefined ? Math.max(0, endRef - t.execStartedAt) : 0;
  return { endRef, elapsedMs: Math.max(0, endRef - t.startedAt), queueMs, executionMs };
}

export function toSnapshot(t: ManagedTask, opts: { resuming?: boolean } = {}): TaskSnapshot {
  const now = Date.now();
  const resuming = opts.resuming === true;
  const stall = computeStallState(t, now);
  const timing = computeSnapshotTiming(t, now);
  return {
    taskId: t.taskId,
    sessionId: t.sessionId,
    role: t.role,
    baseRole: t.baseRole,
    status: resuming ? "queued" : t.status,
    phase: resuming ? "queued" : t.phase,
    modelUsed: t.modelUsed || undefined,
    ...compactFields({ worktreePath: t.worktreePath }),
    elapsedMs: timing.elapsedMs,
    queueMs: timing.queueMs,
    executionMs: timing.executionMs,
    lastEventAgeMs: Math.max(0, timing.endRef - t.lastEventAt),
    stale: stall.stale,
    ...compactFields({
      staleWarning: redactOptional(stall.staleWarning),
      pendingQuestion: redactOptional(t.pendingQuestion),
    }),
    toolCount: t.toolCount,
    ...(t.permissionRejectionCount !== undefined ? { permissionRejectionCount: t.permissionRejectionCount } : {}),
    ...compactFields({
      reasoningChars: t.reasoningChars,
      outputChars: t.outputChars,
      activeTools: t.activeToolCalls,
      activeBackgroundJobs: t.activeBackgroundJobs,
    }),
    recentBreadcrumbs: t.recentBreadcrumbs.map((b) => redactText(b)),
    ...compactFields({
      waitingForTaskIds: t.waitingForTaskIds ? [...t.waitingForTaskIds] : undefined,
      waitReason: redactOptional(t.waitReason),
      dependencyWaitMs: t.dependencyWaitMs,
    }),
    // F63: A task mid-resume must not expose its previous terminal result as the current outcome.
    ...compactFields({ result: resuming ? undefined : t.result }),
  };
}

export function pruneTaskMap(state: RunnerState): void {
  if (state.tasks.size <= state.maxRetainedTasks) return;
  // D019: Never evict tasks that are active, pending input, pending reconciliation, or mid-resume preparation.
  const done = Array.from(state.tasks.values())
    .filter(
      (t) =>
        t.status !== "queued" &&
        t.status !== "running" &&
        t.status !== "needs_input" &&
        !t.needsReconciliation &&
        !state.resumingTasks.has(t.taskId),
    )
    .sort((a, b) => a.startedAt - b.startedAt);
  while (state.tasks.size > state.maxRetainedTasks && done.length > 0) {
    const oldest = done.shift()!;
    state.tasks.delete(oldest.taskId);
  }
}

function ensureHydratedWorktreeStatus(t: ManagedTask): void {
  const res = t.result;
  if (t.hydratedFromDisk && res?.worktreePath && !res.worktreeStatus) {
    attachTaskWorktreeStatus(t, res);
  }
}

export interface TaskStatusFilter {
  activeOnly?: boolean;
  taskIds?: string[];
  limit?: number;
}

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "needs_input"]);

export function getStatus(
  state: RunnerState,
  taskId?: string,
  filter: TaskStatusFilter = {},
): TaskSnapshot | TaskSnapshot[] {
  if (taskId) {
    const t = state.tasks.get(taskId);
    if (!t) throw new Error(`Unknown taskId: "${taskId}"`);
    ensureHydratedWorktreeStatus(t);
    return toSnapshot(t, { resuming: state.resumingTasks.has(taskId) });
  }
  let tasks = Array.from(state.tasks.values());
  if (filter.taskIds !== undefined) {
    const wanted = new Set(filter.taskIds);
    tasks = tasks.filter((t) => wanted.has(t.taskId));
  }
  if (filter.activeOnly === true) {
    tasks = tasks.filter((t) => ACTIVE_STATUSES.has(state.resumingTasks.has(t.taskId) ? "queued" : t.status));
  }
  tasks.sort((a, b) => b.startedAt - a.startedAt);
  if (filter.limit !== undefined) {
    const limit = Math.max(0, Math.trunc(filter.limit));
    tasks = tasks.slice(0, limit);
  }
  return tasks.map((t) => toSnapshot(t, { resuming: state.resumingTasks.has(t.taskId) }));
}

function formatCharCount(chars: number): string {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : `${chars}c`;
}

function formatStreamTag(t: ManagedTask): string {
  if (t.phase === "streaming_output" && t.outputChars) return ` writing ${t.outputChars}c`;
  if (t.phase === "receiving_reasoning" && t.reasoningChars) {
    return ` thinking ${formatCharCount(t.reasoningChars)}`;
  }
  if (t.activeBackgroundJobs) return ` bg:${t.activeBackgroundJobs}`;
  return "";
}

function formatStaleTag(t: ManagedTask, now: number): string {
  return computeStallState(t, now).stale ? ` [UNRESPONSIVE ${Math.round((now - t.lastEventAt) / 1000)}s]` : "";
}

function formatActiveCrumb(t: ManagedTask, now: number): string {
  const lastCrumb = t.recentBreadcrumbs.at(-1);
  const suffix = lastCrumb ? ` ${lastCrumb}` : "";
  return `${t.taskId}(${t.role}:${t.phase}${formatStreamTag(t)}${formatStaleTag(t, now)}${suffix})`;
}

function sleepUntilSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function waitForTrackedOutcome(state: RunnerState, t: ManagedTask, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    // F63: A committed resume preparation means the old terminal result is stale; wait for the new generation.
    if (state.resumingTasks.has(t.taskId)) {
      const prep = t.resumePrepPromise;
      if (prep) await Promise.race([prep.catch(() => undefined), sleepUntilSignal(2 ** 31 - 1, signal)]);
      else await awaitResumeChange(state, t.taskId, signal);
      continue;
    }
    if (t.result !== undefined) return;
    const activePromise = t.promise;
    await Promise.race([activePromise.catch(() => undefined), sleepUntilSignal(2 ** 31 - 1, signal)]);
    if (signal.aborted) return;
    if (t.promise !== activePromise || state.resumingTasks.has(t.taskId)) continue;
    if (t.result !== undefined) return;
    await awaitResumeChange(state, t.taskId, signal);
  }
}

export async function waitTasks(
  state: RunnerState,
  taskIds: string[],
  opts: {
    mode?: "all" | "any";
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: { completed: number; total: number; message: string }) => void;
  } = {},
): Promise<{ completed: TaskResult[]; running: TaskSnapshot[]; missing: string[] }> {
  const mode = opts.mode ?? "all";
  const timeoutMs = Math.max(50, Math.min(300_000, Math.trunc(opts.timeoutMs ?? 60_000)));
  const uniqueIds = Array.from(new Set(taskIds));
  const missing = uniqueIds.filter((id) => !state.tasks.has(id));
  const tracked = uniqueIds
    .map((id) => state.tasks.get(id))
    .filter((t): t is ManagedTask => Boolean(t));

  if (tracked.length === 0) {
    return { completed: [], running: [], missing };
  }

  const isDone = (t: ManagedTask) => t.result !== undefined && !state.resumingTasks.has(t.taskId);

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const now = Date.now();
    const doneCount = tracked.filter(isDone).length;
    const activeCrumbs = tracked
      .filter((t) => !isDone(t))
      .map((t) => formatActiveCrumb(t, now))
      .join("; ");
    opts.onProgress({
      completed: doneCount,
      total: tracked.length,
      message: activeCrumbs || `${doneCount}/${tracked.length} tasks finished`,
    });
  };

  const trackedSet = new Set(tracked.map((t) => t.taskId));
  let lastProgressEmitAt = 0;
  const emitProgressThrottled = (changedTaskId?: string) => {
    if (!opts.onProgress) return;
    if (changedTaskId && !trackedSet.has(changedTaskId)) return;
    const now = Date.now();
    if (changedTaskId && now - lastProgressEmitAt < 500) return;
    lastProgressEmitAt = now;
    emitProgress();
  };

  const progressTimer = setInterval(() => emitProgressThrottled(), 10_000);
  const unsubscribeProgress = opts.onProgress ? subscribeTaskProgress(state, (id) => emitProgressThrottled(id)) : () => undefined;
  emitProgressThrottled();

  const waitCtl = new AbortController();
  const stopWait = () => {
    if (!waitCtl.signal.aborted) waitCtl.abort("wait-finished");
  };
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let onSignalAbort: (() => void) | undefined;
  const deadlinePromise = new Promise<void>((resolve) => {
    deadlineTimer = setTimeout(() => { stopWait(); resolve(); }, timeoutMs);
    onSignalAbort = () => { stopWait(); resolve(); };
    if (opts.signal?.aborted) {
      onSignalAbort();
    } else {
      opts.signal?.addEventListener("abort", onSignalAbort, { once: true });
    }
  });

  try {
    const waitTarget =
      mode === "any"
        ? Promise.race(tracked.map((t) => waitForTrackedOutcome(state, t, waitCtl.signal)))
        : Promise.all(tracked.map((t) => waitForTrackedOutcome(state, t, waitCtl.signal)));
    await Promise.race([waitTarget.catch(() => undefined), deadlinePromise]);
    emitProgress();
  } finally {
    stopWait();
    unsubscribeProgress();
    clearInterval(progressTimer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (onSignalAbort) opts.signal?.removeEventListener("abort", onSignalAbort);
  }

  const completed: TaskResult[] = [];
  const running: TaskSnapshot[] = [];
  for (const t of tracked) {
    if (isDone(t)) {
      ensureHydratedWorktreeStatus(t);
      completed.push(t.result!);
    } else {
      running.push(toSnapshot(t, { resuming: state.resumingTasks.has(t.taskId) }));
    }
  }
  return { completed, running, missing };
}
