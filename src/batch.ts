import { DEFAULT_BATCH_TIMEOUT_MS, loadEffectiveConfig } from "./config.js";
import type { TaskInput, TaskRunner } from "./runner.js";
import { computeBatchStatus, createSyntheticBatchResult, isBatchTaskSuccess, orderBatchResults } from "./batch-result.js";
import { normalizeWorkspaceRoot, projectTaskResultToHandoffSource, type HandoffSource } from "./runner/handoff.js";
import { generateBatchId } from "./runner/lineage.js";
import { createBatchManifestTracker, type BatchManifestTracker } from "./runner/batch-manifest.js";

export { isBatchTaskSuccess };
import type { RoleId, TaskResult, TaskStatus } from "./types.js";
export interface BatchTaskInput extends TaskInput {
  id?: string;
  dependsOn?: string[];
}
export interface BatchResult {
  batchId: string;
  status: "completed" | "partial" | "failed";
  /** Number of topological waves in which at least one task was launched/attempted (A05 / D018). */
  wavesExecuted: number;
  /** Theoretical topological DAG depth computed during validation. */
  plannedWaves: number;
  durationMs: number;
  results: Array<TaskResult & { batchItemId: string }>;
  /** Collaboration group shared by every item when one was created or supplied (P02). */
  collaborationGroupId?: string;
}
export interface BatchOptions {
  tasks: BatchTaskInput[]; maxConcurrency?: number; timeoutMs?: number; failFast?: boolean; signal?: AbortSignal;
  mcpRoots?: string[]; allowCwdFallback?: boolean;
  /** Explicit existing group applied to every item (P02). */
  collaborationGroupId?: string;
  /** Create one group for the whole batch and pass it to every item (P02). */
  enableCollaborationGroup?: boolean;
  onTaskLaunched?: (taskId: string) => void;
}

export interface BatchSlotLimiter {
  acquire(signal?: AbortSignal): Promise<() => void>;
}

function acquireBatchGroupHold(runner: TaskRunner, groupId: string): () => void {
  const fn = (runner as Partial<Pick<TaskRunner, "acquireCollaborationGroupHold">>).acquireCollaborationGroupHold;
  if (typeof fn !== "function") return () => undefined;
  try { return fn.call(runner, groupId); } catch { return () => undefined; }
}

function resolveBatchWorkspaceRoot(tasks: BatchTaskInput[], mcpRoots?: string[]): string {
  const fromTasks = tasks.map((task) => normalizeWorkspaceRoot(task.cwd)).find((v): v is string => Boolean(v));
  const fromRoots = (mcpRoots ?? []).map((root) => normalizeWorkspaceRoot(root)).find((v): v is string => Boolean(v));
  return fromTasks ?? fromRoots ?? normalizeWorkspaceRoot(process.cwd()) ?? process.cwd();
}

function createBatchSlotLimiter(limit: number): BatchSlotLimiter {
  let active = 0;
  const max = Math.max(1, limit);
  const queue: Array<() => void> = [];
  const release = () => {
    active = Math.max(0, active - 1);
    while (active < max && queue.length > 0) {
      queue.shift()!();
    }
  };
  const makeReleaser = () => { let released = false; return () => { if (!released) { released = true; release(); } }; };
  return {
    async acquire(signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) throw signal.reason ?? new Error("Aborted while waiting for batch slot");
      if (active < max) { active++; return makeReleaser(); }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = queue.indexOf(grant);
          if (idx !== -1) queue.splice(idx, 1);
          reject(signal?.reason ?? new Error("Aborted while queued for batch slot"));
        };
        const grant = () => { signal?.removeEventListener("abort", onAbort); active++; resolve(); };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(grant);
      });
      return makeReleaser();
    },
  };
}
type BatchTaskNode = BatchTaskInput & { batchItemId: string };
type NormalizedBatchTask = BatchTaskNode & { dependsOn: string[] };

function assertBatchSize(tasks: BatchTaskInput[]): void {
  if (tasks.length === 0) throw new Error("Batch must contain at least one task.");
  if (tasks.length > 10) throw new Error(`Batch limit exceeded: received ${tasks.length} tasks (maximum is 10).`);
}
function normalizeBatchTasks(tasks: BatchTaskInput[]): NormalizedBatchTask[] {
  return tasks.map((t, idx) => {
    const batchItemId = t.id?.trim() || `task_${idx + 1}`;
    if (batchItemId.length > 64 || /[\u0000-\u001f\u007f]/.test(batchItemId)) {
      throw new Error(`Invalid batch task id "${batchItemId.slice(0, 80)}" (max 64 chars, no control characters).`);
    }
    const rawDeps = t.dependsOn ?? [];
    if (!Array.isArray(rawDeps)) throw new Error(`Invalid dependsOn for batch task "${batchItemId}".`);
    const deps = rawDeps.map((entry) => {
      if (typeof entry !== "string") throw new Error(`Batch task "${batchItemId}" has an invalid dependsOn entry.`);
      if (!entry.trim()) throw new Error(`Batch task "${batchItemId}" has an empty dependsOn entry.`);
      return entry.trim();
    });
    return { ...t, batchItemId, dependsOn: Array.from(new Set(deps)) };
  });
}
function buildBatchIdMap(normalized: NormalizedBatchTask[]): Map<string, BatchTaskNode> {
  const idMap = new Map<string, BatchTaskNode>();
  for (const item of normalized) {
    if (idMap.has(item.batchItemId)) throw new Error(`Duplicate batch task id: "${item.batchItemId}"`);
    idMap.set(item.batchItemId, item);
  }
  return idMap;
}
function validateBatchDependencies(normalized: NormalizedBatchTask[], idMap: Map<string, BatchTaskNode>): void {
  for (const item of normalized) {
    for (const dep of item.dependsOn) {
      if (!idMap.has(dep)) throw new Error(`Batch task "${item.batchItemId}" depends on unknown task id "${dep}".`);
      if (dep === item.batchItemId) throw new Error(`Cycle detected: task "${item.batchItemId}" depends on itself.`);
    }
  }
}
function detectBatchCycles(normalized: NormalizedBatchTask[], idMap: Map<string, BatchTaskNode>): void {
  // 3-color DFS cycle detection (0=unvisited, 1=visiting, 2=visited)
  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string, stack: string[]) => {
    color.set(id, 1);
    const node = idMap.get(id)!;
    for (const dep of node.dependsOn ?? []) {
      const state = color.get(dep) ?? 0;
      if (state === 1) throw new Error(`Cycle detected in batch dependsOn graph: ${[...stack, id, dep].join(" -> ")}`);
      if (state === 0) visit(dep, [...stack, id]);
    }
    color.set(id, 2);
  };
  for (const item of normalized) {
    if ((color.get(item.batchItemId) ?? 0) === 0) visit(item.batchItemId, []);
  }
}
function collectReadyWave(remaining: Set<string>, idMap: Map<string, BatchTaskNode>, completed: Set<string>): BatchTaskNode[] {
  const wave: BatchTaskNode[] = [];
  for (const id of remaining) {
    const node = idMap.get(id)!;
    if ((node.dependsOn ?? []).every((d) => completed.has(d))) wave.push(node);
  }
  return wave;
}
function buildTopologicalWaves(normalized: NormalizedBatchTask[], idMap: Map<string, BatchTaskNode>): Array<Array<BatchTaskNode>> {
  // Compute topological waves (for validation & depth metric)
  const remaining = new Set(normalized.map((t) => t.batchItemId));
  const completed = new Set<string>();
  const waves: Array<Array<BatchTaskNode>> = [];
  while (remaining.size > 0) {
    const wave = collectReadyWave(remaining, idMap, completed);
    if (wave.length === 0) throw new Error("Cycle detected while constructing topological waves.");
    for (const item of wave) { remaining.delete(item.batchItemId); completed.add(item.batchItemId); }
    waves.push(wave);
  }
  return waves;
}

export function validateBatchDag(tasks: BatchTaskInput[]): {
  waves: Array<Array<BatchTaskInput & { batchItemId: string }>>;
  idMap: Map<string, BatchTaskInput & { batchItemId: string }>;
} {
  assertBatchSize(tasks);
  const normalized = normalizeBatchTasks(tasks);
  const idMap = buildBatchIdMap(normalized);
  validateBatchDependencies(normalized, idMap);
  detectBatchCycles(normalized, idMap);
  const waves = buildTopologicalWaves(normalized, idMap);
  return { waves, idMap };
}

function buildWaveDepthMap(waves: Array<Array<BatchTaskNode>>): Map<string, number> {
  const waveDepthById = new Map<string, number>();
  waves.forEach((wave, idx) => {
    for (const item of wave) waveDepthById.set(item.batchItemId, idx + 1);
  });
  return waveDepthById;
}

function linkAbortSignal(outer: AbortSignal | undefined, inner: AbortController, onAbort: () => void): void {
  if (!outer) return;
  if (outer.aborted) inner.abort(outer.reason);
  else outer.addEventListener("abort", onAbort, { once: true });
}

interface BatchRunContext {
  batchId: string; manifest?: BatchManifestTracker | null; runner: TaskRunner; mcpRoots?: string[];
  allowCwdFallback?: boolean; resultsById: Map<string, TaskResult & { batchItemId: string }>;
  idMap: Map<string, BatchTaskNode>; pending: Set<string>; waveDepthById: Map<string, number>;
  executedWaves: Set<number>; batchLimiter: BatchSlotLimiter; batchAbort: AbortController;
  deadline: number; failFast: boolean; collaborationGroupId?: string; onTaskLaunched?: (taskId: string) => void;
  launchedTaskIds: Map<string, string>;
}
function markBatchItemSkipped(ctx: BatchRunContext, item: BatchTaskNode, reason: string, status: TaskStatus): void {
  ctx.pending.delete(item.batchItemId);
  ctx.manifest?.markSkipped(item.batchItemId, reason);
  ctx.resultsById.set(item.batchItemId, createSyntheticBatchResult(item, `skipped_${item.batchItemId}`, status, reason));
}
function batchDependenciesSettled(ctx: BatchRunContext, item: BatchTaskNode): boolean {
  return (item.dependsOn ?? []).every((d) => ctx.resultsById.has(d));
}
function batchFailedDependencies(ctx: BatchRunContext, item: BatchTaskNode): string[] {
  return (item.dependsOn ?? []).filter((d) => !isBatchTaskSuccess(ctx.resultsById.get(d)!));
}
function promoteReadyBatchItems(ctx: BatchRunContext, launch: (item: BatchTaskNode) => void): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Array.from(ctx.pending)) {
      const item = ctx.idMap.get(id)!;
      if (!batchDependenciesSettled(ctx, item)) continue;
      const failedDeps = batchFailedDependencies(ctx, item);
      if (failedDeps.length > 0) {
        markBatchItemSkipped(ctx, item, `Skipped because upstream dependency did not complete successfully: ${failedDeps.join(", ")}`, "failed");
        changed = true; continue;
      }
      if (ctx.batchAbort.signal.aborted) {
        markBatchItemSkipped(ctx, item, "Batch aborted or timed out before task started", "cancelled");
        changed = true; continue;
      }
      ctx.pending.delete(id); launch(item); changed = true;
    }
  }
}
function buildUpstreamSources(ctx: BatchRunContext, item: BatchTaskNode): HandoffSource[] {
  const sources: HandoffSource[] = [];
  for (const depId of item.dependsOn ?? []) {
    const depRes = ctx.resultsById.get(depId);
    if (!depRes) continue;
    const producer = ctx.idMap.get(depId);
    const producerWorkspace = normalizeWorkspaceRoot(producer?.cwd) ??
      (producer ? resolveBatchWorkspaceRoot([producer], ctx.mcpRoots) : resolveBatchWorkspaceRoot([], ctx.mcpRoots));
    const evidence = typeof ctx.runner.getTaskEvidence === "function" ? ctx.runner.getTaskEvidence(depRes.taskId) : undefined;
    sources.push(projectTaskResultToHandoffSource(depRes, {
      sourceWorkspace: producerWorkspace, batchItemId: depId, isolatedWorktree: Boolean(depRes.worktreePath),
      sourceRevision: evidence?.sourceRevision, fileFingerprints: evidence?.fileFingerprints,
    }));
  }
  return sources;
}
function mergeUpstreamSources(item: BatchTaskNode, upstreamSources: HandoffSource[]): HandoffSource[] | undefined {
  const merged = [...(item.upstreamSources ?? []), ...upstreamSources];
  return merged.length > 0 ? merged : undefined;
}
function computeEffectiveTimeout(item: BatchTaskNode, deadline: number): { timeoutMs?: number; hardCapMs: number } {
  const remainingMs = Math.max(50, deadline - Date.now());
  return {
    ...(item.timeoutMs !== undefined ? { timeoutMs: Math.min(item.timeoutMs, remainingMs) } : {}),
    hardCapMs: remainingMs,
  };
}

async function runBatchItem(ctx: BatchRunContext, item: BatchTaskNode): Promise<void> {
  let launchedTaskId: string | undefined;
  try {
    ctx.manifest?.markStarted(item.batchItemId);
    const waveNum = ctx.waveDepthById.get(item.batchItemId);
    if (waveNum !== undefined) ctx.executedWaves.add(waveNum);
    const upstreamSources = mergeUpstreamSources(item, buildUpstreamSources(ctx, item));
    const { timeoutMs: effectiveTimeout, hardCapMs } = computeEffectiveTimeout(item, ctx.deadline);
    const itemGroupId = item.collaborationGroupId ?? ctx.collaborationGroupId;
    const onTaskLaunched = (taskId: string): void => {
      launchedTaskId = taskId;
      ctx.launchedTaskIds.set(item.batchItemId, taskId);
      ctx.manifest?.markLaunched(item.batchItemId, taskId);
      ctx.onTaskLaunched?.(taskId);
    };
    let res: TaskResult;
    try {
      res = await ctx.runner.runSync({
        ...item, batchId: ctx.batchId, batchItemId: item.batchItemId,
        ...(waveNum !== undefined ? { batchWave: waveNum } : {}), hardCapMs,
        ...(effectiveTimeout !== undefined ? { timeoutMs: effectiveTimeout } : {}),
        ...(itemGroupId ? { collaborationGroupId: itemGroupId } : {}),
        ...(upstreamSources ? { upstreamSources } : {}),
      }, {
        signal: ctx.batchAbort.signal, mcpRoots: ctx.mcpRoots, allowCwdFallback: ctx.allowCwdFallback,
        batchLimiter: ctx.batchLimiter, onTaskLaunched,
      });
    } catch (err) {
      res = createSyntheticBatchResult(item, launchedTaskId ?? `failed_${item.batchItemId}`, "failed", err instanceof Error ? err.message : String(err));
    }
    ctx.resultsById.set(item.batchItemId, { ...res, batchItemId: item.batchItemId });
    if (ctx.failFast && !isBatchTaskSuccess(res)) ctx.batchAbort.abort("failFast");
  } catch (err) {
    ctx.resultsById.set(item.batchItemId, createSyntheticBatchResult(
      item, launchedTaskId ?? `failed_${item.batchItemId}`, "failed", err instanceof Error ? err.message : String(err),
    ));
    if (ctx.failFast) ctx.batchAbort.abort("failFast");
  } finally {
    if (!ctx.resultsById.has(item.batchItemId)) {
      ctx.resultsById.set(item.batchItemId, createSyntheticBatchResult(
        item, launchedTaskId ?? `failed_${item.batchItemId}`, "failed", "Batch item ended without producing a result",
      ));
    }
  }
}
function runBatchExecution(ctx: BatchRunContext): Promise<void> {
  // F05: Event-driven ready-queue DAG scheduler — tasks launch the instant their own dependencies finish
  return new Promise<void>((resolveAll) => {
    let activeTasks = 0;
    const checkDone = () => {
      promoteReadyBatchItems(ctx, launch);
      if (activeTasks === 0 && ctx.pending.size === 0) resolveAll();
    };
    const launch = (item: BatchTaskNode) => {
      activeTasks++;
      void runBatchItem(ctx, item).finally(() => { activeTasks--; checkDone(); });
    };
    checkDone();
  });
}
const ABORT_SETTLE_GRACE_MS = 150;
function settleUnsettledItemsAfterAbort(ctx: BatchRunContext, abortReason: string): void {
  const timedOut = abortReason === "timeout" || Date.now() >= ctx.deadline;
  const status: TaskStatus = timedOut ? "timed_out" : "cancelled";
  const error = timedOut ? "Batch deadline exceeded before task completed" : `Batch aborted (${abortReason}) before task completed`;
  for (const [id, item] of ctx.idMap) {
    if (ctx.resultsById.has(id) || ctx.pending.has(id)) continue;
    ctx.resultsById.set(id, createSyntheticBatchResult(item, ctx.launchedTaskIds.get(id) ?? `${status}_${id}`, status, error));
  }
  promoteReadyBatchItems(ctx, () => undefined);
  for (const id of Array.from(ctx.pending)) {
    markBatchItemSkipped(ctx, ctx.idMap.get(id)!, "Batch aborted or timed out before task started", status);
  }
}
function waitForBatchSettlement(ctx: BatchRunContext): Promise<{ completed: boolean; abortReason?: string }> {
  const execution = runBatchExecution(ctx);
  return new Promise((resolve) => {
    let done = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      ctx.batchAbort.signal.removeEventListener("abort", onAbort);
      if (graceTimer) clearTimeout(graceTimer);
    };
    const finish = (completed: boolean, abortReason?: string) => {
      if (done) return;
      done = true; cleanup();
      resolve({ completed, ...(abortReason !== undefined ? { abortReason } : {}) });
    };
    const onAbort = () => {
      if (done || graceTimer) return;
      const reason = String(ctx.batchAbort.signal.reason ?? "cancelled");
      graceTimer = setTimeout(() => finish(false, reason), ABORT_SETTLE_GRACE_MS);
    };
    void execution.then(() => finish(true));
    if (ctx.batchAbort.signal.aborted) onAbort();
    else ctx.batchAbort.signal.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveBatchDefaultTimeoutMs(runner: TaskRunner, opts: BatchOptions): number {
  const withConfig = runner as unknown as {
    getConfig?: () => { global?: { batchDefaultTimeoutMs?: number }; batchDefaultTimeoutMs?: number } | undefined;
  };
  let configured: number | undefined;
  try {
    const cfg = withConfig.getConfig?.();
    configured = cfg?.global?.batchDefaultTimeoutMs ?? cfg?.batchDefaultTimeoutMs;
  } catch {
    configured = undefined;
  }
  if (typeof configured !== "number" || !Number.isFinite(configured)) {
    try {
      const dataDir = (runner as unknown as { state?: { dataDir?: string } }).state?.dataDir;
      if (dataDir) {
        const cwd = resolveBatchWorkspaceRoot(opts.tasks, opts.mcpRoots);
        configured = loadEffectiveConfig({ dataDir, cwd }).batchDefaultTimeoutMs;
      }
    } catch {
      configured = undefined;
    }
  }
  return typeof configured === "number" && Number.isFinite(configured)
    ? configured
    : DEFAULT_BATCH_TIMEOUT_MS;
}

export async function executeBatch(
  runner: TaskRunner,
  opts: BatchOptions,
): Promise<BatchResult> {
  const startedAt = Date.now();
  const { waves, idMap } = validateBatchDag(opts.tasks);
  const defaultTimeoutMs = resolveBatchDefaultTimeoutMs(runner, opts);
  const overallTimeoutMs = Math.max(50, Math.min(1_800_000, Math.trunc(opts.timeoutMs ?? defaultTimeoutMs)));
  const deadline = startedAt + overallTimeoutMs;
  const failFast = opts.failFast === true;
  const batchConcurrency = Math.max(1, Math.min(10, Math.trunc(opts.maxConcurrency ?? 5)));

  let collaborationGroupId = opts.collaborationGroupId;
  if (!collaborationGroupId && opts.enableCollaborationGroup === true) {
    const workspaceRoot = resolveBatchWorkspaceRoot(opts.tasks, opts.mcpRoots);
    collaborationGroupId = runner.createCollaborationGroup({ workspaceRoot, kind: "batch" }).groupId;
  }
  const releaseGroupHold = collaborationGroupId ? acquireBatchGroupHold(runner, collaborationGroupId) : () => undefined;

  const batchAbort = new AbortController();
  const onOuterAbort = () => batchAbort.abort(opts.signal?.reason ?? "cancelled");
  linkAbortSignal(opts.signal, batchAbort, onOuterAbort);

  const overallTimer = setTimeout(() => batchAbort.abort("timeout"), overallTimeoutMs);

  const resultsById = new Map<string, TaskResult & { batchItemId: string }>();
  const pending = new Set<string>(Array.from(idMap.values()).map((t) => t.batchItemId));
  const waveDepthById = buildWaveDepthMap(waves);
  const executedWaves = new Set<number>();
  // A01: Share one batch slot limiter with runner admission (acquired AFTER file lock & modelCap)
  // so tasks waiting on a busy file or modelConcurrency cap never block independent models in the batch.
  const batchLimiter = createBatchSlotLimiter(batchConcurrency);

  const ctx: BatchRunContext = {
    batchId: generateBatchId(startedAt),
    runner,
    mcpRoots: opts.mcpRoots,
    allowCwdFallback: opts.allowCwdFallback,
    resultsById,
    idMap,
    pending,
    waveDepthById,
    executedWaves,
    batchLimiter,
    batchAbort,
    deadline,
    failFast,
    launchedTaskIds: new Map<string, string>(),
    ...(collaborationGroupId ? { collaborationGroupId } : {}),
    ...(opts.onTaskLaunched ? { onTaskLaunched: opts.onTaskLaunched } : {}),
  };
  ctx.manifest = createBatchManifestTracker({
    runner, batchId: ctx.batchId, workspaceRoot: resolveBatchWorkspaceRoot(opts.tasks, opts.mcpRoots),
    collaborationGroupId: ctx.collaborationGroupId, waves, startedAt,
  });

  let batchResult: BatchResult | null = null;
  try {
    const outcome = await waitForBatchSettlement(ctx);
    if (!outcome.completed) {
      settleUnsettledItemsAfterAbort(ctx, outcome.abortReason ?? "aborted");
    }
    const orderedResults = orderBatchResults(opts.tasks, resultsById);
    batchResult = {
      batchId: ctx.batchId, status: computeBatchStatus(orderedResults),
      wavesExecuted: executedWaves.size, plannedWaves: waves.length,
      durationMs: Date.now() - startedAt, results: orderedResults,
      ...(collaborationGroupId ? { collaborationGroupId } : {}),
    };
    return batchResult;
  } finally {
    ctx.manifest?.finish(batchResult ?? {
      status: opts.signal?.aborted ? "cancelled" : "failed",
      results: Array.from(resultsById.values()),
    });
    releaseGroupHold();
    clearTimeout(overallTimer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}
