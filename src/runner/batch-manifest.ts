import fs from "node:fs";
import path from "node:path";
import { isBatchTaskSuccess } from "../batch-result.js";
import { loadEffectiveConfig } from "../config.js";
import { acquireIndexLock, CURRENT_PROCESS_START_TIME, releaseIndexLock, type IndexLockHandle } from "../run-log-lock.js";
import { ensurePrivateDir, redactText, resolveCanonicalPath, writeFileAtomicPrivate } from "../security.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { normalizeWorkspaceRoot } from "./handoff.js";
import { pruneBatchDirUnlocked } from "./batch-manifest-prune.js";

export const BATCH_MANIFEST_VERSION = 1;
export const BATCH_ID_RE = /^bat_[a-zA-Z0-9_-]{4,80}$/;
export const BATCH_MANIFEST_MAX_BYTES = 64 * 1024;
export const BATCH_MANIFEST_MAX_RETAINED = 200;
const MAX_ERROR_EXCERPT = 240;
const BATCH_LOCK_NAME = "batches.lock";

export type BatchManifestStatus = "running" | "completed" | "partial_failure" | "failed" | "cancelled";
export type BatchManifestItemStatus =
  | "planned" | "running" | "completed" | "failed" | "timed_out"
  | "cancelled" | "skipped" | "needs_input";

export interface BatchManifestItem {
  itemId: string;
  role: string;
  dependsOn: string[];
  wave: number;
  taskId: string | null;
  status: BatchManifestItemStatus;
  workspaceId?: string | null;
  modelUsed?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  durationMs?: number | null;
  errorCategory?: string | null;
  errorExcerpt?: string | null;
  /** Set after a resume/cancel; such an item is newer than any original batch snapshot. */
  reconciledAt?: number | null;
}

export interface BatchManifest {
  version: 1;
  batchId: string;
  workspaceId: string | null;
  instanceId: string;
  ownerPid?: number; ownerPidStartTime?: string;
  collaborationGroupId?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  status: BatchManifestStatus;
  plannedWaves: string[][];
  items: BatchManifestItem[];
}

export interface WriteBatchManifestOptions {
  maxRetainedRuns?: number;
  prune?: boolean;
}

const MANIFEST_STATUSES = new Set<string>(["running", "completed", "partial_failure", "failed", "cancelled"]);
const ITEM_STATUSES = new Set<string>([
  "planned", "running", "completed", "failed", "timed_out", "cancelled", "skipped", "needs_input",
]);

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function redactExcerpt(value: string): string {
  return redactText(value).replace(/(\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
}

function clipText(value: unknown, max = MAX_ERROR_EXCERPT): string | null {
  if (typeof value !== "string" || !value) return null;
  return redactExcerpt(value).slice(0, max);
}

function normalizeRoot(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    return resolveCanonicalPath(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

export function isValidBatchId(batchId: unknown): batchId is string {
  return typeof batchId === "string" && BATCH_ID_RE.test(batchId);
}

export function assertValidBatchId(batchId: unknown): asserts batchId is string {
  if (!isValidBatchId(batchId)) {
    throw new Error(`Invalid batchId for manifest storage: "${String(batchId)}"`);
  }
}

export function getBatchManifestPath(dataDir: string, batchId: string): string {
  if (typeof dataDir !== "string" || !dataDir.trim()) throw new Error("dataDir is required");
  assertValidBatchId(batchId);
  return path.join(dataDir, "runs", "batches", `${batchId}.json`);
}

function sanitizeItem(raw: unknown, index: number, fallbackWave: number): BatchManifestItem {
  const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const itemId = typeof item.itemId === "string" && item.itemId.trim()
    ? item.itemId.trim().slice(0, 200)
    : `task_${index + 1}`;
  const role = typeof item.role === "string" && item.role ? redactText(item.role).slice(0, 100) : "auto";
  const dependsOn = Array.isArray(item.dependsOn)
    ? item.dependsOn.filter((d): d is string => typeof d === "string" && d.length > 0).slice(0, 50).map((d) => d.slice(0, 200))
    : [];
  const waveRaw = finiteOrNull(item.wave);
  const wave = waveRaw !== null && waveRaw >= 1 ? Math.max(1, Math.trunc(waveRaw)) : fallbackWave;
  const taskId = typeof item.taskId === "string" && item.taskId ? item.taskId.slice(0, 200) : null;
  const status = typeof item.status === "string" && ITEM_STATUSES.has(item.status)
    ? (item.status as BatchManifestItemStatus)
    : "planned";
  const out: BatchManifestItem = { itemId, role, dependsOn, wave, taskId, status };
  if (item.workspaceId !== undefined) {
    out.workspaceId = typeof item.workspaceId === "string" ? normalizeRoot(item.workspaceId) : null;
  }
  if (item.modelUsed !== undefined) {
    out.modelUsed = clipText(item.modelUsed, 200);
  }
  for (const key of ["startedAt", "finishedAt", "durationMs", "reconciledAt"] as const) {
    if (item[key] !== undefined) out[key] = finiteOrNull(item[key]);
  }
  if (item.errorCategory !== undefined) {
    out.errorCategory = clipText(item.errorCategory, 64);
  }
  if (item.errorExcerpt !== undefined) {
    out.errorExcerpt = clipText(item.errorExcerpt, MAX_ERROR_EXCERPT);
  }
  return out;
}

function sanitizeManifest(raw: unknown, nowMs: number): BatchManifest {
  const manifest = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  assertValidBatchId(manifest.batchId);
  const rawWaves = Array.isArray(manifest.plannedWaves) ? manifest.plannedWaves : [];
  const plannedWaves = rawWaves
    .slice(0, 50)
    .map((wave) => Array.isArray(wave)
      ? wave.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 50).map((id) => id.slice(0, 200))
      : []);
  const rawItems = Array.isArray(manifest.items) ? manifest.items.slice(0, 200) : [];
  const items = rawItems.map((item, index) => sanitizeItem(item, index, 1));
  const createdAt = finiteOrNull(manifest.createdAt) ?? nowMs;
  const updatedAt = finiteOrNull(manifest.updatedAt) ?? nowMs;
  const status = typeof manifest.status === "string" && MANIFEST_STATUSES.has(manifest.status)
    ? (manifest.status as BatchManifestStatus)
    : "running";
  const groupId = clipText(manifest.collaborationGroupId, 200);
  return {
    version: 1,
    batchId: manifest.batchId,
    workspaceId: normalizeRoot(manifest.workspaceId),
    instanceId: typeof manifest.instanceId === "string" && manifest.instanceId
      ? manifest.instanceId.slice(0, 200)
      : "unknown",
    ...(finiteOrNull(manifest.ownerPid) !== null ? { ownerPid: finiteOrNull(manifest.ownerPid)! } : {}),
    ...(typeof manifest.ownerPidStartTime === "string" && manifest.ownerPidStartTime ? { ownerPidStartTime: manifest.ownerPidStartTime.slice(0, 64) } : {}),
    ...(groupId ? { collaborationGroupId: groupId } : {}),
    createdAt,
    updatedAt,
    finishedAt: finiteOrNull(manifest.finishedAt),
    status,
    plannedWaves,
    items,
  };
}

function encodeManifest(manifest: BatchManifest): string {
  let text = JSON.stringify(manifest);
  if (Buffer.byteLength(text, "utf8") <= BATCH_MANIFEST_MAX_BYTES) return text;
  const trimmed = {
    ...manifest,
    items: manifest.items.map((item) => ({
      ...item,
      errorExcerpt: item.errorExcerpt ? item.errorExcerpt.slice(0, 60) : item.errorExcerpt,
    })),
  };
  text = JSON.stringify(trimmed);
  if (Buffer.byteLength(text, "utf8") <= BATCH_MANIFEST_MAX_BYTES) return text;
  const minimal = {
    ...manifest,
    items: manifest.items.map((item) => ({
      ...item,
      errorExcerpt: null,
      errorCategory: null,
      modelUsed: null,
    })),
  };
  delete (minimal as { collaborationGroupId?: string }).collaborationGroupId;
  text = JSON.stringify(minimal);
  if (Buffer.byteLength(text, "utf8") <= BATCH_MANIFEST_MAX_BYTES) return text;
  throw new Error(`Batch manifest exceeds ${BATCH_MANIFEST_MAX_BYTES} byte cap.`);
}

function resolveMaxRetainedRuns(dataDir: string, explicit?: number): number {
  let limit = explicit;
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    try {
      limit = loadEffectiveConfig({ dataDir }).maxRetainedRuns;
    } catch {
      limit = BATCH_MANIFEST_MAX_RETAINED;
    }
  }
  if (typeof limit !== "number" || !Number.isFinite(limit)) limit = BATCH_MANIFEST_MAX_RETAINED;
  return Math.max(1, Math.min(BATCH_MANIFEST_MAX_RETAINED, Math.trunc(limit)));
}

export function pruneBatchManifests(dataDir: string, maxRetainedRuns?: number): string[] {
  if (typeof dataDir !== "string" || !dataDir.trim()) return [];
  const batchesDir = path.join(dataDir, "runs", "batches");
  if (!fs.existsSync(batchesDir)) return [];
  let handle: IndexLockHandle | null = null;
  try {
    ensurePrivateDir(batchesDir);
    handle = acquireIndexLock(path.join(batchesDir, BATCH_LOCK_NAME), { timeoutMs: 2_000 });
    return pruneBatchDirUnlocked(batchesDir, resolveMaxRetainedRuns(dataDir, maxRetainedRuns));
  } catch {
    return [];
  } finally {
    if (handle) releaseIndexLock(handle);
  }
}

export function writeBatchManifest(
  dataDir: string,
  manifest: BatchManifest | Record<string, unknown>,
  opts: WriteBatchManifestOptions = {},
): string {
  if (typeof dataDir !== "string" || !dataDir.trim()) throw new Error("dataDir is required");
  const nowMs = Date.now();
  const sanitized = sanitizeManifest(manifest, nowMs);
  const encoded = encodeManifest(sanitized);
  const batchesDir = path.join(dataDir, "runs", "batches");
  ensurePrivateDir(batchesDir);
  let handle: IndexLockHandle | null = null;
  try {
    handle = acquireIndexLock(path.join(batchesDir, BATCH_LOCK_NAME), { timeoutMs: 2_000 });
    const filePath = path.join(batchesDir, `${sanitized.batchId}.json`);
    writeFileAtomicPrivate(filePath, `${encoded}\n`);
    if (opts.prune !== false) {
      pruneBatchDirUnlocked(batchesDir, resolveMaxRetainedRuns(dataDir, opts.maxRetainedRuns));
    }
    return filePath;
  } finally {
    if (handle) releaseIndexLock(handle);
  }
}

const TERMINAL_ITEM_STATUSES = new Set<BatchManifestItemStatus>(["completed", "failed", "timed_out", "cancelled", "skipped"]);

/** Derives batch status and timestamps from item states; true when every item is terminal. */
export function refreshBatchState(manifest: BatchManifest, nowMs: number): boolean {
  const { items } = manifest;
  const settled = items.every((item) => TERMINAL_ITEM_STATUSES.has(item.status));
  const completed = items.filter((item) => item.status === "completed").length;
  manifest.status = !settled ? "running"
    : items.every((item) => item.status === "cancelled") ? "cancelled"
      : completed === items.length ? "completed" : completed > 0 ? "partial_failure" : "failed";
  manifest.finishedAt = settled ? nowMs : null;
  manifest.updatedAt = nowMs;
  return settled;
}

/** Lock-protected read-modify-write; false when no manifest exists. `mutate` returns false to skip the write. */
export function updateBatchManifest(
  dataDir: string, batchId: string, mutate: (manifest: BatchManifest, nowMs: number) => boolean,
  prune?: WriteBatchManifestOptions,
): boolean {
  if (!dataDir || !isValidBatchId(batchId)) return false;
  const filePath = getBatchManifestPath(dataDir, batchId);
  if (!fs.existsSync(filePath)) return false;
  const batchesDir = path.dirname(filePath);
  const handle = acquireIndexLock(path.join(batchesDir, BATCH_LOCK_NAME), { timeoutMs: 2_000 });
  try {
    const nowMs = Date.now();
    const manifest = sanitizeManifest(JSON.parse(fs.readFileSync(filePath, "utf8")), nowMs);
    if (manifest.batchId === batchId && mutate(manifest, nowMs)) {
      writeFileAtomicPrivate(filePath, `${encodeManifest(sanitizeManifest(manifest, nowMs))}\n`);
      if (prune) pruneBatchDirUnlocked(batchesDir, resolveMaxRetainedRuns(dataDir, prune.maxRetainedRuns));
    }
    return true;
  } finally {
    releaseIndexLock(handle);
  }
}

export interface BatchManifestTracker {
  markStarted(itemId: string, atMs?: number): void;
  markLaunched(itemId: string, taskId: string): void;
  markSkipped(itemId: string, reason: string, atMs?: number): void;
  finish(result: {
    status: "completed" | "partial" | "failed" | "cancelled";
    results: Array<{
      batchItemId: string;
      taskId: string;
      status: TaskStatus;
      modelUsed?: string;
      actualModelUsed?: string;
      durationMs?: number;
      error?: string;
      errorCategory?: string;
      structured?: TaskResult["structured"];
    }>;
  }): void;
}

interface TrackerWaveNode { batchItemId: string; role?: string; dependsOn?: string[]; cwd?: string | null; }

function contractFailureExcerpt(res: { structured?: TaskResult["structured"]; error?: string }): string {
  const errors = res.structured?.contract?.errors;
  if (Array.isArray(errors) && errors.length > 0) return errors.slice(0, 5).map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join("; ");
  return res.error ?? "Output contract check failed";
}
function verificationFailureExcerpt(res: { structured?: TaskResult["structured"]; error?: string }): string {
  const tests = res.structured?.verification?.failingTests;
  return Array.isArray(tests) && tests.length > 0 ? `Verification failed: ${tests.slice(0, 5).join(", ")}` : (res.error ?? "Structured verification failed");
}

function mapResultStatus(status: string): BatchManifestItemStatus {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "empty") return "failed";
  if (status === "timed_out") return "timed_out";
  if (status === "cancelled") return "cancelled";
  if (status === "needs_input") return "needs_input";
  if (status === "running") return "running";
  return "planned";
}

function syntheticTaskIdToNull(taskId: string): string | null {
  if (!taskId || /^(?:skipped|failed|cancelled|timed_out)_/.test(taskId)) return null;
  return taskId.slice(0, 200);
}

export function createBatchManifestTracker(opts: {
  runner: unknown;
  batchId: string;
  workspaceRoot?: string | null;
  collaborationGroupId?: string;
  waves: ReadonlyArray<ReadonlyArray<TrackerWaveNode>>;
  startedAt: number;
}): BatchManifestTracker | null {
  const runnerState = (opts.runner as { state?: { dataDir?: unknown; instanceId?: unknown } } | null)?.state;
  const dataDir = typeof runnerState?.dataDir === "string" && runnerState.dataDir.trim() ? runnerState.dataDir : null;
  if (!dataDir) return null;
  if (!isValidBatchId(opts.batchId)) return null;
  const instanceId = typeof runnerState?.instanceId === "string" && runnerState.instanceId
    ? runnerState.instanceId.slice(0, 200)
    : "unknown";
  const plannedWaves = opts.waves.map((wave) => wave.map((node) => node.batchItemId));
  const batchWorkspaceRoot = normalizeWorkspaceRoot(opts.workspaceRoot ?? undefined) ?? normalizeRoot(opts.workspaceRoot);
  const items: BatchManifestItem[] = [];
  opts.waves.forEach((wave, waveIdx) => {
    for (const node of wave) {
      items.push({
        itemId: node.batchItemId,
        role: typeof node.role === "string" && node.role ? node.role : "auto",
        dependsOn: Array.isArray(node.dependsOn) ? [...node.dependsOn] : [],
        wave: waveIdx + 1,
        taskId: null,
        status: "planned",
        workspaceId: normalizeWorkspaceRoot(node.cwd ?? undefined) ?? batchWorkspaceRoot,
      });
    }
  });
  const manifest: BatchManifest = {
    version: 1,
    batchId: opts.batchId,
    workspaceId: normalizeRoot(opts.workspaceRoot),
    instanceId,
    ownerPid: process.pid,
    ...(CURRENT_PROCESS_START_TIME ? { ownerPidStartTime: CURRENT_PROCESS_START_TIME } : {}),
    ...(opts.collaborationGroupId ? { collaborationGroupId: opts.collaborationGroupId } : {}),
    createdAt: opts.startedAt,
    updatedAt: opts.startedAt,
    finishedAt: null,
    status: "running",
    plannedWaves,
    items,
  };
  let maxRetainedRuns: number | undefined;
  try {
    maxRetainedRuns = (opts.runner as { getConfig?: () => { maxRetainedRuns?: number } | undefined }).getConfig?.()?.maxRetainedRuns;
  } catch { /* fall back to the configured default */ }
  let closed = false;
  const persist = (): boolean => {
    try {
      const merged = updateBatchManifest(dataDir, opts.batchId, (disk, nowMs) => {
        const reconciled = new Map(disk.items.filter((i) => i.reconciledAt).map((i) => [i.itemId, i]));
        Object.assign(disk, manifest, { items: manifest.items.map((i) => reconciled.get(i.itemId) ?? i) });
        if (reconciled.size > 0 && disk.status !== "running") refreshBatchState(disk, nowMs);
        return true;
      }, { maxRetainedRuns });
      if (!merged) writeBatchManifest(dataDir, manifest, { maxRetainedRuns });
      return true;
    } catch { return false; /* best-effort observability must never throw into a batch */ }
  };
  const byId = new Map(items.map((item) => [item.itemId, item]));
  persist();
  let queuedPersist = false;
  const persistSoon = (): void => {
    if (closed || queuedPersist) return;
    queuedPersist = true;
    queueMicrotask(() => { queuedPersist = false; if (!closed) persist(); });
  };
  return {
    markStarted(itemId: string, atMs: number = Date.now()): void {
      if (closed) return;
      const item = byId.get(itemId);
      if (!item || item.status !== "planned") return;
      item.status = "running";
      item.startedAt = atMs;
      persistSoon();
    },
    markLaunched(itemId: string, taskId: string): void {
      if (closed) return;
      const item = byId.get(itemId);
      if (!item || !taskId) return;
      item.taskId = taskId.slice(0, 200);
      persistSoon();
    },
    markSkipped(itemId: string, reason: string, atMs: number = Date.now()): void {
      if (closed) return;
      const item = byId.get(itemId);
      if (!item) return;
      item.status = "skipped";
      item.taskId = null;
      item.startedAt = item.startedAt ?? atMs;
      item.finishedAt = atMs;
      item.durationMs = 0;
      item.errorExcerpt = clipText(reason, MAX_ERROR_EXCERPT);
      persistSoon();
    },
    finish(result): void {
      if (closed) return;
      const nowMs = Date.now();
      try {
        const resultsById = new Map(result.results.map((r) => [r.batchItemId, r]));
        for (const item of manifest.items) {
          const res = resultsById.get(item.itemId);
          if (item.status === "skipped") {
            item.finishedAt = item.finishedAt ?? nowMs;
            continue;
          }
          if (!res) continue;
          const failedCompletion = res.status === "completed" && !isBatchTaskSuccess(res);
          if (failedCompletion && res.structured?.contract?.ok === false) {
            item.status = "failed"; item.errorCategory = "contract_failed";
            item.errorExcerpt = clipText(contractFailureExcerpt(res), MAX_ERROR_EXCERPT);
          } else if (failedCompletion && res.structured?.verification?.ok === false) {
            item.status = "failed"; item.errorCategory = "verification_failed";
            item.errorExcerpt = clipText(verificationFailureExcerpt(res), MAX_ERROR_EXCERPT);
          } else {
            item.status = mapResultStatus(res.status);
            item.errorExcerpt = clipText(res.error ?? null, MAX_ERROR_EXCERPT);
            item.errorCategory = clipText(res.errorCategory ?? null, 64);
          }
          const resolvedTaskId = syntheticTaskIdToNull(res.taskId);
          if (resolvedTaskId !== null) item.taskId = resolvedTaskId;
          const model = res.actualModelUsed || res.modelUsed || "";
          item.modelUsed = model ? redactText(model).slice(0, 200) : null;
          item.durationMs = finiteOrNull(res.durationMs);
          item.finishedAt = item.status === "completed" || item.status === "failed" || item.status === "timed_out" ||
            item.status === "cancelled" || item.status === "needs_input" ? nowMs : null;
          if (item.startedAt === undefined || item.startedAt === null) {
            item.startedAt = item.durationMs !== null
              ? Math.max(0, nowMs - Math.trunc(item.durationMs))
              : (item.finishedAt ?? nowMs);
          }
        }
        if (result.status === "completed") manifest.status = "completed";
        else if (result.status === "partial") manifest.status = "partial_failure";
        else if (result.status === "cancelled") manifest.status = "cancelled";
        else manifest.status = manifest.items.length > 0 && manifest.items.every((i) => i.status === "cancelled") ? "cancelled" : "failed";
        for (const item of manifest.items) {
          if (item.status !== "planned" && item.status !== "running") continue;
          const outcome = manifest.status === "cancelled" ? "cancelled" : manifest.status === "failed" ? "failed" : "skipped";
          item.status = outcome;
          item.finishedAt = item.finishedAt ?? nowMs;
          item.errorExcerpt ||= outcome === "cancelled" ? "Batch cancelled before item finished"
            : outcome === "failed" ? "Batch failed before item finished" : "Batch finished before item produced a result";
        }
        manifest.updatedAt = nowMs;
        manifest.finishedAt = nowMs;
        if (persist()) closed = true;
      } catch {
        // Best-effort persistence must never affect batch completion.
      }
    },
  };
}
