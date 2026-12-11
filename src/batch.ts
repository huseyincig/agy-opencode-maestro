import { classifyRole } from "./router.js";
import type { TaskInput, TaskRunner } from "./runner.js";
import { normalizeWorkspaceRoot, projectTaskResultToHandoffSource, type HandoffSource } from "./runner/handoff.js";
import type { RoleId, TaskResult, TaskStatus } from "./types.js";
export interface BatchTaskInput extends TaskInput {
  id?: string;
  dependsOn?: string[];
}
export interface BatchResult {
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
  tasks: BatchTaskInput[];
  maxConcurrency?: number;
  timeoutMs?: number;
  failFast?: boolean;
  signal?: AbortSignal;
  mcpRoots?: string[];
  allowCwdFallback?: boolean;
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
/**
 * Single consistent success predicate used across dependency unlocking, failFast, and final batch status (F06 / D043).
 * Silent no-op (`empty`), `needs_input`, `failed`, `timed_out`, `cancelled`, and completed coder/designer tasks
 * whose structured verification explicitly failed (`structured.verification.ok === false`) are all non-success.
 */
export function isBatchTaskSuccess(input: TaskStatus | Pick<TaskResult, "status" | "structured">): boolean {
  if (typeof input === "string") {
    return input === "completed";
  }
  return input.status === "completed" && input.structured?.verification?.ok !== false;
}
type BatchTaskNode = BatchTaskInput & { batchItemId: string };
type NormalizedBatchTask = BatchTaskNode & { dependsOn: string[] };

function assertBatchSize(tasks: BatchTaskInput[]): void {
  if (tasks.length === 0) {
    throw new Error("Batch must contain at least one task.");
  }
  if (tasks.length > 10) {
    throw new Error(`Batch limit exceeded: received ${tasks.length} tasks (maximum is 10).`);
  }
}
function normalizeBatchTasks(tasks: BatchTaskInput[]): NormalizedBatchTask[] {
  return tasks.map((t, idx) => ({
    ...t,
    batchItemId: t.id?.trim() || `task_${idx + 1}`,
    dependsOn: t.dependsOn ? Array.from(new Set(t.dependsOn)) : [],
  }));
}
function buildBatchIdMap(normalized: NormalizedBatchTask[]): Map<string, BatchTaskNode> {
  const idMap = new Map<string, BatchTaskNode>();
  for (const item of normalized) {
    if (idMap.has(item.batchItemId)) {
      throw new Error(`Duplicate batch task id: "${item.batchItemId}"`);
    }
    idMap.set(item.batchItemId, item);
  }
  return idMap;
}
function validateBatchDependencies(normalized: NormalizedBatchTask[], idMap: Map<string, BatchTaskNode>): void {
  for (const item of normalized) {
    for (const dep of item.dependsOn) {
      if (!idMap.has(dep)) {
        throw new Error(`Batch task "${item.batchItemId}" depends on unknown task id "${dep}".`);
      }
      if (dep === item.batchItemId) {
        throw new Error(`Cycle detected: task "${item.batchItemId}" depends on itself.`);
      }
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
      if (state === 1) {
        throw new Error(`Cycle detected in batch dependsOn graph: ${[...stack, id, dep].join(" -> ")}`);
      }
      if (state === 0) {
        visit(dep, [...stack, id]);
      }
    }
    color.set(id, 2);
  };

  for (const item of normalized) {
    if ((color.get(item.batchItemId) ?? 0) === 0) {
      visit(item.batchItemId, []);
    }
  }
}

function collectReadyWave(
  remaining: Set<string>,
  idMap: Map<string, BatchTaskNode>,
  completed: Set<string>,
): BatchTaskNode[] {
  const wave: BatchTaskNode[] = [];
  for (const id of remaining) {
    const node = idMap.get(id)!;
    if ((node.dependsOn ?? []).every((d) => completed.has(d))) {
      wave.push(node);
    }
  }
  return wave;
}

function buildTopologicalWaves(
  normalized: NormalizedBatchTask[],
  idMap: Map<string, BatchTaskNode>,
): Array<Array<BatchTaskNode>> {
  // Compute topological waves (for validation & depth metric)
  const remaining = new Set(normalized.map((t) => t.batchItemId));
  const completed = new Set<string>();
  const waves: Array<Array<BatchTaskNode>> = [];

  while (remaining.size > 0) {
    const wave = collectReadyWave(remaining, idMap, completed);
    if (wave.length === 0) {
      throw new Error("Cycle detected while constructing topological waves.");
    }
    for (const item of wave) {
      remaining.delete(item.batchItemId);
      completed.add(item.batchItemId);
    }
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

function resolveBatchFallbackRole(item: BatchTaskNode): RoleId {
  if (item.role && item.role !== "auto") return item.role;
  return classifyRole({
    prompt: item.prompt,
    gitDiffScope: item.gitDiffScope,
    contextFiles: item.contextFiles,
    writeScope: item.writeScope,
  }).role;
}

function createSyntheticBatchResult(
  item: BatchTaskNode,
  taskId: string,
  status: TaskStatus,
  error: string,
): TaskResult & { batchItemId: string } {
  return {
    batchItemId: item.batchItemId,
    taskId,
    role: resolveBatchFallbackRole(item),
    status,
    modelUsed: item.model ?? "",
    fallbackUsed: false,
    durationMs: 0,
    skillsInjected: [],
    summary: "",
    truncated: false,
    logPath: "",
    toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0,
    filesChanged: [],
    warnings: [],
    error,
  };
}

interface BatchRunContext {
  runner: TaskRunner;
  mcpRoots?: string[];
  allowCwdFallback?: boolean;
  resultsById: Map<string, TaskResult & { batchItemId: string }>;
  idMap: Map<string, BatchTaskNode>;
  pending: Set<string>;
  waveDepthById: Map<string, number>;
  executedWaves: Set<number>;
  batchLimiter: BatchSlotLimiter;
  batchAbort: AbortController;
  deadline: number;
  failFast: boolean;
  collaborationGroupId?: string;
  onTaskLaunched?: (taskId: string) => void;
}

function markBatchItemSkipped(
  ctx: BatchRunContext,
  item: BatchTaskNode,
  reason: string,
  status: TaskStatus,
): void {
  ctx.pending.delete(item.batchItemId);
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
        markBatchItemSkipped(
          ctx,
          item,
          `Skipped because upstream dependency did not complete successfully: ${failedDeps.join(", ")}`,
          "failed",
        );
        changed = true;
        continue;
      }
      if (ctx.batchAbort.signal.aborted) {
        markBatchItemSkipped(ctx, item, "Batch aborted or timed out before task started", "cancelled");
        changed = true;
        continue;
      }
      ctx.pending.delete(id);
      launch(item);
      changed = true;
    }
  }
}

function buildUpstreamSources(ctx: BatchRunContext, item: BatchTaskNode): HandoffSource[] {
  const sources: HandoffSource[] = [];
  for (const depId of item.dependsOn ?? []) {
    const depRes = ctx.resultsById.get(depId);
    if (!depRes) continue;
    const producer = ctx.idMap.get(depId);
    const producerWorkspace =
      normalizeWorkspaceRoot(producer?.cwd) ??
      (producer ? resolveBatchWorkspaceRoot([producer], ctx.mcpRoots) : resolveBatchWorkspaceRoot([], ctx.mcpRoots));
    const evidence = typeof ctx.runner.getTaskEvidence === "function" ? ctx.runner.getTaskEvidence(depRes.taskId) : undefined;
    sources.push(
      projectTaskResultToHandoffSource(depRes, {
        sourceWorkspace: producerWorkspace, batchItemId: depId, isolatedWorktree: Boolean(depRes.worktreePath),
        sourceRevision: evidence?.sourceRevision, fileFingerprints: evidence?.fileFingerprints,
      }),
    );
  }
  return sources;
}

function mergeUpstreamSources(item: BatchTaskNode, upstreamSources: HandoffSource[]): HandoffSource[] | undefined {
  const merged = [...(item.upstreamSources ?? []), ...upstreamSources];
  return merged.length > 0 ? merged : undefined;
}

function computeEffectiveTimeout(item: BatchTaskNode, deadline: number): number {
  const remainingMs = Math.max(50, deadline - Date.now());
  return item.timeoutMs ? Math.min(item.timeoutMs, remainingMs) : remainingMs;
}

async function runBatchItem(ctx: BatchRunContext, item: BatchTaskNode): Promise<void> {
  const waveNum = ctx.waveDepthById.get(item.batchItemId);
  if (waveNum !== undefined) ctx.executedWaves.add(waveNum);
  const upstreamSources = mergeUpstreamSources(item, buildUpstreamSources(ctx, item));
  const effectiveTimeout = computeEffectiveTimeout(item, ctx.deadline);
  const itemGroupId = item.collaborationGroupId ?? ctx.collaborationGroupId;

  let res: TaskResult;
  try {
    res = await ctx.runner.runSync(
      {
        ...item,
        timeoutMs: effectiveTimeout,
        ...(itemGroupId ? { collaborationGroupId: itemGroupId } : {}),
        ...(upstreamSources ? { upstreamSources } : {}),
      },
      {
        signal: ctx.batchAbort.signal, mcpRoots: ctx.mcpRoots, allowCwdFallback: ctx.allowCwdFallback,
        batchLimiter: ctx.batchLimiter, onTaskLaunched: ctx.onTaskLaunched,
      },
    );
  } catch (err) {
    res = createSyntheticBatchResult(
      item,
      `failed_${item.batchItemId}`,
      "failed",
      err instanceof Error ? err.message : String(err),
    );
  }

  ctx.resultsById.set(item.batchItemId, { ...res, batchItemId: item.batchItemId });

  if (ctx.failFast && !isBatchTaskSuccess(res)) {
    ctx.batchAbort.abort("failFast");
  }
}

function runBatchExecution(ctx: BatchRunContext): Promise<void> {
  // F05: Event-driven ready-queue DAG scheduler — tasks launch the instant their own dependencies finish
  return new Promise<void>((resolveAll) => {
    let activeTasks = 0;

    const checkDone = () => {
      promoteReadyBatchItems(ctx, launch);
      if (activeTasks === 0 && ctx.pending.size === 0) {
        resolveAll();
      }
    };

    const launch = (item: BatchTaskNode) => {
      activeTasks++;
      void runBatchItem(ctx, item).finally(() => {
        activeTasks--;
        checkDone();
      });
    };

    checkDone();
  });
}

function orderBatchResults(
  tasks: BatchTaskInput[],
  resultsById: Map<string, TaskResult & { batchItemId: string }>,
): Array<TaskResult & { batchItemId: string }> {
  return tasks.map((t, idx) => {
    const id = t.id?.trim() || `task_${idx + 1}`;
    return resultsById.get(id)!;
  });
}

function computeBatchStatus(orderedResults: Array<TaskResult & { batchItemId: string }>): BatchResult["status"] {
  const okCount = orderedResults.filter((r) => isBatchTaskSuccess(r)).length;
  return okCount === orderedResults.length ? "completed" : okCount > 0 ? "partial" : "failed";
}

export async function executeBatch(
  runner: TaskRunner,
  opts: BatchOptions,
): Promise<BatchResult> {
  const startedAt = Date.now();
  const { waves, idMap } = validateBatchDag(opts.tasks);
  const overallTimeoutMs = Math.max(50, Math.min(1_800_000, Math.trunc(opts.timeoutMs ?? 240_000)));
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
    ...(collaborationGroupId ? { collaborationGroupId } : {}),
    ...(opts.onTaskLaunched ? { onTaskLaunched: opts.onTaskLaunched } : {}),
  };

  try {
    await runBatchExecution(ctx);
  } finally {
    releaseGroupHold();
    clearTimeout(overallTimer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }

  const orderedResults = orderBatchResults(opts.tasks, resultsById);
  return {
    status: computeBatchStatus(orderedResults),
    wavesExecuted: executedWaves.size,
    plannedWaves: waves.length,
    durationMs: Date.now() - startedAt,
    results: orderedResults,
    ...(collaborationGroupId ? { collaborationGroupId } : {}),
  };
}
