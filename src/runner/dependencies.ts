import { isBatchTaskSuccess } from "../batch.js";
import { isProcessAlive } from "../run-log.js";
import { redactText } from "../security.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { emptyTokens } from "./helpers.js";
import { projectTaskResultToHandoffSource, resolveHandoffSourceById, type HandoffSource } from "./handoff.js";
import type { ManagedTask, RunnerState } from "./types.js";

export const MAX_ASYNC_DEPENDENCIES = 10;

export interface AsyncDependencyConsumer {
  taskId: string;
  cwd: string;
  workspaceRoots?: string[];
}

export interface AwaitDependenciesOptions {
  budgetMs: number;
  signal: AbortSignal;
}

export type AwaitDependenciesResult =
  | { ok: true; sources: HandoffSource[]; remainingBudgetMs: number; depWaitMs: number }
  | { ok: false; status: "failed" | "cancelled" | "timed_out"; error: string; depWaitMs: number };

interface DependencyDetail {
  source: HandoffSource;
}
type DependencyCompletion =
  | { kind: "ok"; sources: HandoffSource[] }
  | { kind: "failed"; id: string; detail: DependencyDetail };
type DependencyStop = { kind: "cancelled" } | { kind: "timed_out" };

function normalizeIds(rawDepIds: string[] | undefined): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawDepIds ?? []) {
    if (typeof raw !== "string") throw new Error("Async dependency taskIds must be non-empty strings.");
    const id = raw.trim();
    if (!id) throw new Error("Async dependency taskIds must be non-empty strings.");
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

function assertKnownDependency(state: RunnerState, id: string): void {
  if (state.tasks.has(id) || state.runLogs.getTaskRecord(id) !== undefined) return;
  throw new Error(`Unknown async dependency taskId "${id}": it is neither an active task nor present in task history.`);
}

// A persisted in-flight record owned by another live Maestro process cannot be awaited across
// processes: this runner has no promise or resumption state for it. Reject at validation instead
// of blocking the successor until its dependency-wait budget expires.
function assertNoLiveForeignDependency(state: RunnerState, id: string): void {
  if (state.tasks.has(id)) return;
  let record: ReturnType<RunnerState["runLogs"]["getTaskRecord"]>;
  try {
    record = state.runLogs.getTaskRecord(id);
  } catch {
    return;
  }
  if (!record) return;
  const inFlight = record.status === "queued" || record.status === "running";
  if (!inFlight) return;
  if (!record.ownerInstanceId || record.ownerInstanceId === state.instanceId) return;
  if (typeof record.ownerPid !== "number" || !isProcessAlive(record.ownerPid)) return;
  throw new Error(
    `Async dependency taskId "${id}" is ${record.status} in another live Maestro process ` +
      `(pid=${record.ownerPid}); cross-process live async dependencies are not supported. ` +
      "Wait for that process to finish the task, or depend on a completed task instead.",
  );
}

function consumerOf(cwd: string, workspaceRoots?: string[]) {
  return { cwd, ...(workspaceRoots ? { workspaceRoots } : {}) };
}

function assertAuthorizedDependency(state: RunnerState, id: string, consumer: AsyncDependencyConsumer): void {
  const warnings: string[] = [];
  if (resolveHandoffSourceById(state, id, consumerOf(consumer.cwd, consumer.workspaceRoots), warnings)) return;
  const reason = warnings.join(" ") || "the dependency could not be resolved for this workspace";
  throw new Error(
    `Dependency taskId "${id}" is not accessible from the consumer workspace "${consumer.cwd}": ${reason} ` +
      "Async dependencies must share the consumer's authorized workspace boundary.",
  );
}

/** Validates optional async dependencies before any task is registered or launched. */
export function validateAsyncDependencies(
  state: RunnerState,
  rawDepIds: string[] | undefined,
  consumer: AsyncDependencyConsumer,
): string[] {
  const ids = normalizeIds(rawDepIds);
  if (ids.length > MAX_ASYNC_DEPENDENCIES) {
    throw new Error(
      `Too many async dependencies: received ${ids.length} distinct taskIds (maximum is ${MAX_ASYNC_DEPENDENCIES}).`,
    );
  }
  for (const id of ids) {
    if (id === consumer.taskId) {
      throw new Error(`Task "${consumer.taskId}" cannot depend on itself; remove it from dependsOnTaskIds.`);
    }
    assertKnownDependency(state, id);
    assertNoLiveForeignDependency(state, id);
    assertAuthorizedDependency(state, id, consumer);
  }
  return ids;
}

function sourceSuccess(source: HandoffSource): boolean {
  return isBatchTaskSuccess({
    status: source.status,
    ...(source.verification ? { structured: { verification: source.verification } } : {}),
  });
}

function managedSource(dep: ManagedTask, result: TaskResult): HandoffSource {
  const isolatedWorktree = Boolean(dep.worktreePath ?? result.worktreePath);
  return projectTaskResultToHandoffSource(result, {
    sourceWorkspace: dep.cwd,
    sourceTurn: dep.turnGeneration,
    isolatedWorktree,
  });
}

function failureDetail(id: string, status: TaskStatus, error: string): DependencyDetail {
  return {
    source: {
      taskId: id, role: "explorer", status, summary: "", truncated: false, findings: [],
      filesChanged: [], warnings: [], error: redactText(error), references: [],
    },
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  if (!signal) return promise.catch(() => undefined);
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      () => { signal.removeEventListener("abort", onAbort); resolve(undefined); },
    );
  });
}

async function resolveManagedDependency(
  state: RunnerState, managed: ManagedTask, signal?: AbortSignal,
): Promise<DependencyDetail> {
  // A producer mid-resume still exposes its previous terminal result until prep commits; waiting on
  // that stale result would let the successor start against pre-resume evidence. Wait for prep and
  // then the resumed turn, stopping immediately if the consumer's wait signal aborts/times out.
  if (state.resumingTasks?.has(managed.taskId) || managed.resumePrepPromise) {
    let prep = managed.resumePrepPromise;
    while (!prep && state.resumingTasks?.has(managed.taskId) && !signal?.aborted) {
      await sleepAbortable(5, signal);
      prep = managed.resumePrepPromise;
    }
    if (signal?.aborted) {
      return failureDetail(managed.taskId, "cancelled", "Dependency wait stopped.");
    }
    if (prep) await awaitWithSignal(prep, signal);
    if (signal?.aborted) {
      return failureDetail(managed.taskId, "cancelled", "Dependency wait stopped.");
    }
    await awaitWithSignal(managed.promise, signal);
  }
  if (signal?.aborted) {
    return failureDetail(managed.taskId, "cancelled", "Dependency wait stopped.");
  }
  const result = managed.result ?? (await awaitWithSignal(managed.promise, signal)) ?? managed.result;
  if (!result) {
    return failureDetail(managed.taskId, "failed", `Dependency task "${managed.taskId}" produced no result.`);
  }
  return { source: managedSource(managed, result) };
}

async function resolveDependency(
  state: RunnerState, id: string, consumer: AsyncDependencyConsumer, signal?: AbortSignal,
): Promise<DependencyDetail> {
  const managed = state.tasks.get(id);
  if (managed) return resolveManagedDependency(state, managed, signal);
  const source = resolveHandoffSourceById(state, id, consumerOf(consumer.cwd, consumer.workspaceRoots), []);
  return source
    ? { source }
    : failureDetail(id, "failed", `Dependency task "${id}" disappeared before its result could be read.`);
}

function failureMessage(id: string, detail: DependencyDetail): string {
  const source = detail.source, bits = [`status=${source.status}`];
  if (source.verification?.ok === false) bits.push("verification.ok=false");
  if (source.pendingQuestion) bits.push("pendingQuestion=true");
  if (source.error) bits.push(`error=${redactText(source.error).slice(0, 300)}`);
  return (
    `Blocked because upstream dependency "${id}" did not complete successfully (${bits.join(", ")}). ` +
    "Dependency tasks must finish with status=completed and passing verification before this task can start."
  );
}

function syncWaiting(state: RunnerState): void {
  try {
    state.liveStatus.sync(state.tasks.values(), { immediate: true });
  } catch {
    // Live status is advisory; dependency admission must not fail because of it.
  }
}

function clearWaiting(state: RunnerState, managed: ManagedTask): void {
  managed.waitingForTaskIds = undefined;
  managed.waitReason = undefined;
  syncWaiting(state);
}

function stopKindForSignal(signal: AbortSignal): DependencyStop {
  // Preserve the caller's timeout reason instead of collapsing it into cancellation.
  return signal.reason === "timeout" ? { kind: "timed_out" } : { kind: "cancelled" };
}

function createStopRace(opts: AwaitDependenciesOptions): {
  stop: Promise<DependencyStop>;
  waitSignal: AbortSignal;
  cleanup: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
  let resolveStop!: (stop: DependencyStop) => void;
  const localAbort = new AbortController();
  const stop = new Promise<DependencyStop>((resolve) => { resolveStop = resolve; });
  if (opts.signal.aborted) {
    localAbort.abort(opts.signal.reason);
    resolveStop(stopKindForSignal(opts.signal));
  } else {
    onAbort = () => {
      localAbort.abort(opts.signal.reason);
      resolveStop(stopKindForSignal(opts.signal));
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      localAbort.abort("timeout");
      resolveStop({ kind: "timed_out" });
    }, Math.max(1, Math.trunc(opts.budgetMs)));
  }
  return {
    stop,
    waitSignal: localAbort.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (onAbort) opts.signal.removeEventListener("abort", onAbort);
      if (!localAbort.signal.aborted) localAbort.abort("settled");
    },
  };
}

async function raceDependencies(
  state: RunnerState, depIds: string[], consumer: AsyncDependencyConsumer,
  stop: Promise<DependencyStop>, waitSignal: AbortSignal,
): Promise<DependencyCompletion | DependencyStop> {
  let resolveFailure!: (completion: Extract<DependencyCompletion, { kind: "failed" }>) => void;
  const failure = new Promise<Extract<DependencyCompletion, { kind: "failed" }>>((resolve) => {
    resolveFailure = resolve;
  });
  const settlements = depIds.map(async (id) => {
    const detail = await resolveDependency(state, id, consumer, waitSignal).catch((err) =>
      failureDetail(id, "failed", err instanceof Error ? err.message : String(err)),
    );
    if (!waitSignal.aborted && !sourceSuccess(detail.source)) resolveFailure({ kind: "failed", id, detail });
    return detail;
  });
  const all: Promise<DependencyCompletion> = Promise.all(settlements).then((details) => ({
    kind: "ok",
    sources: details.map((detail) => detail.source),
  }));
  return Promise.race([all, failure, stop]);
}

/** Builds the terminal TaskResult for a dependency wait that never launched a worker. */
export function buildDependencyFailureResult(
  state: RunnerState,
  managed: ManagedTask,
  failure: Extract<AwaitDependenciesResult, { ok: false }>,
): TaskResult {
  const now = Date.now();
  managed.dependencyWaitMs = failure.depWaitMs;
  managed.status = failure.status;
  managed.phase = failure.status;
  managed.finishedAt = now;
  managed.activeToolCalls = 0;
  managed.activeBackgroundJobs = 0;
  const errorCategory: TaskResult["errorCategory"] =
    failure.status === "cancelled" ? "cancelled" : failure.status === "timed_out" ? "timeout" : "validation";
  return {
    taskId: managed.taskId, sessionId: managed.sessionId, role: managed.role, baseRole: managed.baseRole,
    status: failure.status, modelUsed: managed.modelUsed, fallbackUsed: false,
    durationMs: Math.max(0, now - managed.startedAt), queueMs: Math.max(0, now - managed.startedAt),
    skillsInjected: [], summary: "", truncated: false, logPath: state.runLogs.getLogPath(managed.taskId),
    toolCount: managed.toolCount, tokens: emptyTokens(), costUsd: 0, filesChanged: [], warnings: [],
    error: failure.error, errorCategory,
  };
}

/** Waits for launched dependencies without taking any slot, lock, session, or worktree. */
export async function awaitDependencies(
  state: RunnerState,
  managed: ManagedTask,
  depIds: string[],
  opts: AwaitDependenciesOptions,
): Promise<AwaitDependenciesResult> {
  const startedAt = Date.now(), ids = [...new Set(depIds)], budgetMs = Math.max(0, Math.trunc(opts.budgetMs));
  managed.waitingForTaskIds = [...ids];
  managed.waitReason = `Waiting for dependencies: ${ids.join(", ")}`;
  managed.status = "queued";
  managed.phase = "queued";
  syncWaiting(state);
  const { stop, waitSignal, cleanup } = createStopRace(opts);
  try {
    const outcome = await raceDependencies(
      state, ids, { taskId: managed.taskId, cwd: managed.cwd, workspaceRoots: managed.workspaceRoots }, stop, waitSignal,
    );
    const depWaitMs = Math.max(0, Date.now() - startedAt);
    if (outcome.kind === "cancelled") {
      return {
        ok: false, status: "cancelled", depWaitMs,
        error: `Task cancelled while waiting for dependencies [${ids.join(", ")}].`,
      };
    }
    if (outcome.kind === "timed_out") {
      return {
        ok: false, status: "timed_out", depWaitMs,
        error: `Task timed out after ${budgetMs}ms while waiting for dependencies [${ids.join(", ")}].`,
      };
    }
    if (outcome.kind === "failed") {
      return { ok: false, status: "failed", error: failureMessage(outcome.id, outcome.detail), depWaitMs };
    }
    managed.dependencyWaitMs = depWaitMs;
    return {
      ok: true, sources: outcome.sources, depWaitMs,
      remainingBudgetMs: Math.max(50, budgetMs - depWaitMs),
    };
  } finally {
    clearWaiting(state, managed);
    cleanup();
  }
}
