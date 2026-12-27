import crypto from "node:crypto";
import { isBatchTaskSuccess } from "../batch-result.js";
import { CURRENT_PROCESS_START_TIME, isOwnerProcessAlive } from "../run-log-lock.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { BATCH_ID_RE, refreshBatchState, updateBatchManifest, writeBatchManifest, type BatchManifest, type BatchManifestItem, type BatchManifestItemStatus } from "./batch-manifest.js";
import { normalizeWorkspaceRoot } from "./handoff.js";
import type { TaskRunner } from "./index.js";
import type { TaskInput } from "./types.js";

export interface AsyncBatchTaskMeta { batchId: string; batchItemId: string; batchWave: number; }
export interface AsyncBatchLauncherOptions { cwds?: ReadonlyArray<string | undefined>; collaborationGroupId?: string; }
export interface AsyncBatchStartedLike { taskId: string; role?: string; model?: string; status?: TaskStatus; waitingForTaskIds?: string[]; }
export interface AsyncBatchLauncher { readonly batchId: string; metaAt(index: number): AsyncBatchTaskMeta; commit(started: ReadonlyArray<AsyncBatchStartedLike>): void; }

export function createAsyncBatchId(startedAt: number = Date.now()): string {
  const candidate = `bat_${Math.trunc(startedAt).toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  if (BATCH_ID_RE.test(candidate)) return candidate;
  return `bat_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function mapTaskStatus(status: TaskStatus): BatchManifestItemStatus {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "empty") return "failed";
  if (status === "timed_out") return "timed_out";
  if (status === "cancelled") return "cancelled";
  if (status === "needs_input") return "needs_input";
  if (status === "running") return "running";
  return "planned";
}

function applyRunning(item: BatchManifestItem, at: number): void {
  item.status = "running";
  if (!item.startedAt) item.startedAt = at;
  item.finishedAt = null; item.errorCategory = null; item.errorExcerpt = null;
}

function applyResult(item: BatchManifestItem, result: TaskResult, settledAt: number): void {
  const failedCompletion = result.status === "completed" && !isBatchTaskSuccess(result);
  item.status = failedCompletion ? "failed" : mapTaskStatus(result.status);
  item.modelUsed = result.actualModelUsed || result.modelUsed || item.modelUsed || null;
  item.durationMs = typeof result.durationMs === "number" && Number.isFinite(result.durationMs) ? Math.trunc(result.durationMs) : null;
  item.errorCategory = failedCompletion
    ? (result.structured?.contract?.ok === false ? "contract_failed" : "verification_failed")
    : (result.errorCategory ?? null);
  item.errorExcerpt = result.error ?? result.pendingQuestion ?? (failedCompletion ? "Structured verification or output contract failed" : null);
  item.finishedAt = item.status === "running" || item.status === "planned" ? null : settledAt;
  if (!item.startedAt) item.startedAt = item.durationMs !== null ? Math.max(0, settledAt - item.durationMs) : settledAt;
}

export type BatchTaskReconcileUpdate = { status: "running" } | { result: TaskResult };

/** Re-syncs one item of a persisted manifest after its task was resumed or cancelled. Never throws. */
export function reconcileBatchManifestTask(dataDir: string, batchId: string, taskId: string, update: BatchTaskReconcileUpdate, instanceId?: string): void {
  try {
    updateBatchManifest(dataDir, batchId, (manifest, now) => {
      const item = manifest.items.find((entry) => entry.taskId === taskId);
      if (!item) return false;
      if ("result" in update) applyResult(item, update.result, now);
      else applyRunning(item, now);
      item.reconciledAt = now;
      // A reopened batch with a dead owner would be pruned as abandoned by the next batch write.
      if (!refreshBatchState(manifest, now) && manifest.ownerPid !== undefined &&
        !isOwnerProcessAlive(manifest.ownerPid, { expectedStartTime: manifest.ownerPidStartTime })) {
        manifest.ownerPid = process.pid;
        manifest.ownerPidStartTime = CURRENT_PROCESS_START_TIME;
        if (instanceId) manifest.instanceId = instanceId;
      }
      return true;
    });
  } catch { /* best-effort observability */ }
}

function computeDependencies(tasks: ReadonlyArray<TaskInput>, itemIds: ReadonlyArray<string>): string[][] {
  const aliasToItem = new Map<string, string>();
  tasks.forEach((task, idx) => {
    const itemId = itemIds[idx]!;
    aliasToItem.set(itemId, itemId);
    for (const value of [task.id, task.batchItemId]) {
      if (typeof value === "string" && value.trim()) aliasToItem.set(value.trim(), itemId);
    }
  });
  return tasks.map((task, idx) => {
    const ownId = itemIds[idx]!;
    const extraDeps = (task as unknown as { dependsOn?: unknown }).dependsOn;
    const raw = [...(Array.isArray(task.dependsOnTaskIds) ? task.dependsOnTaskIds : []),
      ...(Array.isArray(extraDeps) ? extraDeps : [])];
    const deps = new Set<string>();
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const mapped = aliasToItem.get(entry.trim());
      if (mapped && mapped !== ownId) deps.add(mapped);
    }
    return Array.from(deps);
  });
}

function computeWaves(itemIds: ReadonlyArray<string>, dependsOn: ReadonlyArray<ReadonlyArray<string>>): Map<string, number> {
  const indexById = new Map(itemIds.map((id, idx) => [id, idx]));
  const waves = new Map<string, number>();
  const visiting = new Set<string>();
  const waveOf = (id: string): number => {
    const cached = waves.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    const idx = indexById.get(id);
    let wave = 1;
    if (idx !== undefined) for (const dep of dependsOn[idx] ?? []) wave = Math.max(wave, waveOf(dep) + 1);
    visiting.delete(id);
    waves.set(id, wave);
    return wave;
  };
  for (const id of itemIds) waveOf(id);
  return waves;
}

function plannedWavesFrom(itemIds: ReadonlyArray<string>, waves: ReadonlyMap<string, number>): string[][] {
  const planned: string[][] = Array.from({ length: Math.max(1, ...itemIds.map((id) => waves.get(id) ?? 1)) }, () => []);
  for (const id of itemIds) planned[(waves.get(id) ?? 1) - 1]!.push(id);
  return planned;
}

/** Declared ids win; `task_N` fallbacks and collisions are suffixed so every item id stays unique. */
export function assignBatchItemIds(tasks: ReadonlyArray<{ id?: string }>): string[] {
  const used = new Set<string>();
  const claim = (base: string): string => {
    let candidate = base;
    for (let n = 2; used.has(candidate); n++) candidate = `${base.slice(0, 60)}_${n}`;
    used.add(candidate);
    return candidate;
  };
  const declared = tasks.map((task) => {
    const id = typeof task.id === "string" ? task.id.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64) : "";
    return id ? claim(id) : undefined;
  });
  return declared.map((id, idx) => id ?? claim(`task_${idx + 1}`));
}

export function createAsyncBatchLauncher(runner: TaskRunner, tasks: ReadonlyArray<TaskInput>, opts: AsyncBatchLauncherOptions = {}): AsyncBatchLauncher {
  const batchId = createAsyncBatchId();
  const itemIds = assignBatchItemIds(tasks);
  const dependsOn = computeDependencies(tasks, itemIds);
  const waves = computeWaves(itemIds, dependsOn);
  const plannedWaves = plannedWavesFrom(itemIds, waves);
  return {
    batchId,
    metaAt(index: number): AsyncBatchTaskMeta {
      const itemId = itemIds[index] ?? `task_${index + 1}`;
      return { batchId, batchItemId: itemId, batchWave: waves.get(itemId) ?? 1 };
    },
    commit(started: ReadonlyArray<AsyncBatchStartedLike>): void {
      const runnerState = (runner as unknown as { state?: { dataDir?: unknown; instanceId?: unknown } }).state;
      const dataDir = typeof runnerState?.dataDir === "string" && runnerState.dataDir.trim() ? runnerState.dataDir : null;
      if (!dataDir) return;
      const now = Date.now();
      const items: BatchManifestItem[] = tasks.map((task, idx) => {
        const itemId = itemIds[idx]!;
        const info = started[idx];
        const wave = waves.get(itemId) ?? 1;
        const workspaceId = normalizeWorkspaceRoot(opts.cwds?.[idx] ?? task.cwd) ?? null;
        const waiting = Boolean(info?.waitingForTaskIds?.length || task.dependsOnTaskIds?.length || wave > 1);
        const status: BatchManifestItemStatus = waiting || !info || !info.status || info.status === "queued"
          ? "planned"
          : mapTaskStatus(info.status);
        return {
          itemId, role: String(info?.role ?? task.role ?? "auto"), dependsOn: [...(dependsOn[idx] ?? [])], wave,
          taskId: info?.taskId ?? null, status, workspaceId,
          modelUsed: info?.model ?? task.model ?? null,
          ...(status === "running" ? { startedAt: now } : {}),
        };
      });
      const manifest: BatchManifest = {
        version: 1, batchId, workspaceId: items.find((item) => item.workspaceId)?.workspaceId ?? null,
        instanceId: typeof runnerState?.instanceId === "string" && runnerState.instanceId ? runnerState.instanceId.slice(0, 200) : "unknown",
        ownerPid: process.pid, ...(CURRENT_PROCESS_START_TIME ? { ownerPidStartTime: CURRENT_PROCESS_START_TIME } : {}),
        ...(opts.collaborationGroupId ? { collaborationGroupId: opts.collaborationGroupId } : {}),
        createdAt: now, updatedAt: now, finishedAt: null, status: "running", plannedWaves, items,
      };
      if (typeof runner.onTaskSettled !== "function") return;
      // Writes only the changed item so sibling reconciliations on disk survive; returns true once all are terminal.
      const persist = (item: BatchManifestItem, at: number): boolean => {
        let settled = refreshBatchState(manifest, at);
        try {
          const found = updateBatchManifest(dataDir, batchId, (disk) => {
            const index = disk.items.findIndex((entry) => entry.itemId === item.itemId);
            if (index < 0) return false;
            disk.items[index] = { ...item };
            settled = refreshBatchState(disk, at);
            return true;
          }, {});
          if (!found) writeBatchManifest(dataDir, manifest);
        } catch { /* best-effort observability */ }
        return settled;
      };
      let closed = false;
      const unsubscribers: Array<() => void> = [];
      const cleanup = (): void => { closed = true; for (const unsubscribe of unsubscribers.splice(0)) unsubscribe(); };
      const markRunning = (item: BatchManifestItem): void => {
        const at = Date.now();
        applyRunning(item, at);
        persist(item, at);
      };
      const handleProgressStatus = (item: BatchManifestItem, status: TaskStatus): void => {
        if (item.status === "planned") {
          if (status === "running") markRunning(item);
          return;
        }
        if (item.status === "running") return;
        if (status === "queued" || status === "running") markRunning(item);
      };
      try { writeBatchManifest(dataDir, manifest); } catch { /* best-effort observability */ }
      for (const item of manifest.items) {
        const taskId = item.taskId;
        if (!taskId) continue;
        const unsubscribe = runner.onTaskSettled(taskId, (result) => {
          if (closed || (result.taskId && result.taskId !== taskId)) return;
          const settledAt = Date.now();
          applyResult(item, result, settledAt);
          if (persist(item, settledAt)) cleanup();
        });
        if (closed) unsubscribe();
        else unsubscribers.push(unsubscribe);
        if (!closed && typeof runner.subscribeProgress === "function" && typeof runner.getStatus === "function") {
          const unsubscribeProgress = runner.subscribeProgress((id) => {
            if (closed || id !== taskId) return;
            try {
              const snap = runner.getStatus(taskId, { includeResult: false });
              if (!Array.isArray(snap)) handleProgressStatus(item, snap.status);
            } catch { /* best-effort observability */ }
          });
          if (closed) unsubscribeProgress();
          else unsubscribers.push(unsubscribeProgress);
        }
        if (!closed && typeof runner.getStatus === "function") {
          try {
            const snap = runner.getStatus(taskId, { includeResult: false });
            if (!Array.isArray(snap)) handleProgressStatus(item, snap.status);
          } catch { /* best-effort observability */ }
        }
      }
    },
  };
}
