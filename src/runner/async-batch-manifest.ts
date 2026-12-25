import crypto from "node:crypto";
import { isBatchTaskSuccess } from "../batch-result.js";
import { CURRENT_PROCESS_START_TIME } from "../run-log-lock.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { BATCH_ID_RE, writeBatchManifest, type BatchManifest, type BatchManifestItem, type BatchManifestItemStatus, type BatchManifestStatus } from "./batch-manifest.js";
import { normalizeWorkspaceRoot } from "./handoff.js";
import type { TaskRunner } from "./index.js";
import type { TaskInput } from "./types.js";

export interface AsyncBatchTaskMeta { batchId: string; batchItemId: string; batchWave: number; }
export interface AsyncBatchLauncherOptions { cwds?: ReadonlyArray<string | undefined>; collaborationGroupId?: string; }
export interface AsyncBatchStartedLike { taskId: string; role?: string; model?: string; status?: TaskStatus; waitingForTaskIds?: string[]; }
export interface AsyncBatchLauncher { readonly batchId: string; metaAt(index: number): AsyncBatchTaskMeta; commit(started: ReadonlyArray<AsyncBatchStartedLike>): void; }

const TERMINAL_ITEM_STATUSES = new Set<BatchManifestItemStatus>(["completed", "failed", "timed_out", "cancelled", "skipped"]);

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

function resolveBatchStatus(items: ReadonlyArray<BatchManifestItem>): BatchManifestStatus {
  if (items.every((item) => item.status === "cancelled")) return "cancelled";
  const completed = items.filter((item) => item.status === "completed").length;
  if (completed === items.length) return "completed";
  return completed > 0 ? "partial_failure" : "failed";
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

export function createAsyncBatchLauncher(runner: TaskRunner, tasks: ReadonlyArray<TaskInput>, opts: AsyncBatchLauncherOptions = {}): AsyncBatchLauncher {
  const batchId = createAsyncBatchId();
  const itemIds = tasks.map((_, idx) => `task_${idx + 1}`);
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
      const persist = (): void => { try { writeBatchManifest(dataDir, manifest); } catch { /* best-effort observability */ } };
      let closed = false;
      const unsubscribers: Array<() => void> = [];
      const cleanup = (): void => { closed = true; for (const unsubscribe of unsubscribers.splice(0)) unsubscribe(); };
      const markRunning = (item: BatchManifestItem): void => {
        const at = Date.now();
        item.status = "running";
        if (!item.startedAt) item.startedAt = at;
        item.finishedAt = null; item.errorCategory = null; item.errorExcerpt = null;
        manifest.status = "running"; manifest.finishedAt = null; manifest.updatedAt = at;
        persist();
      };
      const handleProgressStatus = (item: BatchManifestItem, status: TaskStatus): void => {
        if (item.status === "planned") {
          if (status === "running") markRunning(item);
          return;
        }
        if (item.status === "running") return;
        if (status === "queued" || status === "running") markRunning(item);
      };
      persist();
      for (const item of manifest.items) {
        const taskId = item.taskId;
        if (!taskId) continue;
        const unsubscribe = runner.onTaskSettled(taskId, (result) => {
          if (closed || (result.taskId && result.taskId !== taskId)) return;
          const settledAt = Date.now();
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
          manifest.updatedAt = settledAt;
          if (manifest.items.every((entry) => TERMINAL_ITEM_STATUSES.has(entry.status))) {
            manifest.status = resolveBatchStatus(manifest.items);
            manifest.finishedAt = settledAt;
            persist();
            cleanup();
          } else persist();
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
