import type { BatchSlotLimiter } from "../batch.js";
import { acquireSharedWriteOwnership } from "../lock-leases.js";
import type { RunnerState } from "./types.js";

export class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  setLimit(limit: number): void {
    this.limit = Math.max(1, limit);
    this.drain();
  }

  stats(): { active: number; limit: number; waiting: number } {
    return { active: this.active, limit: this.limit, waiting: this.queue.length };
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted while waiting for semaphore");
    }
    const createRelease = (): (() => void) => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    };
    if (this.active < this.limit) {
      this.active++;
      return createRelease();
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(grant);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject(signal?.reason ?? new Error("Aborted while queued"));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.active++;
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(grant);
    });
    return createRelease();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next();
    }
  }
}

export function getModelSemaphore(
  state: RunnerState, modelKey: string, limit: number, updateLimit = true,
): AsyncSemaphore {
  let sem = state.modelSemaphores.get(modelKey);
  if (!sem) {
    sem = new AsyncSemaphore(limit);
    state.modelSemaphores.set(modelKey, sem);
  } else if (updateLimit) {
    sem.setLimit(limit);
  }
  return sem;
}

export function getWorkspaceSemaphore(
  state: RunnerState, workspaceKey: string, limit: number, updateLimit = true,
): AsyncSemaphore {
  let sem = state.workspaceSemaphores.get(workspaceKey);
  if (!sem) {
    sem = new AsyncSemaphore(limit);
    state.workspaceSemaphores.set(workspaceKey, sem);
  } else if (updateLimit) {
    sem.setLimit(limit);
  }
  return sem;
}

/**
 * F27: Tracks the newest effective-config capture applied to each runner's admission limits.
 * A task that captured config before a newer task must never raise a limit the newer config lowered.
 */
const latestConfigCaptureByState = new WeakMap<RunnerState, number>();
const activeModelCapKeysByState = new WeakMap<RunnerState, Set<string>>();
const activeWorkspaceCapKeysByState = new WeakMap<RunnerState, Set<string>>();

function getCapSet(map: WeakMap<RunnerState, Set<string>>, state: RunnerState): Set<string> {
  let set = map.get(state);
  if (!set) {
    set = new Set();
    map.set(state, set);
  }
  return set;
}

function canApplyLimits(state: RunnerState, configCapturedAtMs: number | undefined): boolean {
  if (typeof configCapturedAtMs !== "number" || !Number.isFinite(configCapturedAtMs)) return true;
  const latest = latestConfigCaptureByState.get(state);
  if (latest !== undefined && configCapturedAtMs < latest) return false;
  latestConfigCaptureByState.set(state, configCapturedAtMs);
  return true;
}

interface ExecutionSlotOptions {
  needsWriteLock: boolean;
  taskId?: string;
  sessionId?: string;
  isSessionUnconfirmed?: () => boolean;
  onWriteLeaseAcquired?: (leaseId: string) => void;
  onWriteLeaseReleased?: () => void;
  lockDir: string;
  writeScope: string[];
  workspaceRoots?: string[];
  modelBaseKey?: string;
  userModelCap?: number;
  workspaceModelCap?: number;
  modelCap?: number;
  workspaceLimit?: number;
  configCapturedAtMs?: number;
  globalLimit?: number;
  batchLimiter?: BatchSlotLimiter;
  signal: AbortSignal;
}

type SlotPromise = Promise<() => void> | null;

function releaseAll(releases: Array<() => void>): void {
  for (let i = releases.length - 1; i >= 0; i--) releases[i]();
}

function startWriteLock(state: RunnerState, opts: ExecutionSlotOptions): SlotPromise {
  if (!opts.needsWriteLock) return null;
  if (opts.taskId) {
    return acquireSharedWriteOwnership(state, {
      taskId: opts.taskId,
      sessionId: opts.sessionId,
      dir: opts.lockDir,
      writeScope: opts.writeScope,
      workspaceRoots: opts.workspaceRoots,
      signal: opts.signal,
      isSessionUnconfirmed: opts.isSessionUnconfirmed,
      onLeaseReleased: opts.onWriteLeaseReleased,
    }).then((owned) => {
      opts.onWriteLeaseAcquired?.(owned.leaseId);
      return owned.release;
    });
  }
  return state.fileLocks.acquire(opts.lockDir, opts.writeScope, opts.signal, opts.workspaceRoots);
}

function startWorkspaceModelSlot(
  state: RunnerState,
  opts: ExecutionSlotOptions,
  wsKey: string,
  wsModelCap: number | undefined,
  globalModelCap: number | undefined,
  applyLimits: boolean,
): SlotPromise {
  if (!opts.modelBaseKey) return null;
  const semKey = `${wsKey}::${opts.modelBaseKey}`;
  const activeCaps = getCapSet(activeModelCapKeysByState, state);
  const wanted = typeof wsModelCap === "number" && wsModelCap > 0 && wsModelCap !== globalModelCap;
  if (applyLimits) {
    if (!wanted) {
      activeCaps.delete(semKey);
      return null;
    }
    activeCaps.add(semKey);
    return getModelSemaphore(state, semKey, wsModelCap as number, true).acquire(opts.signal);
  }
  // N14: Stale captures must still honor a newly installed workspace model cap.
  if (activeCaps.has(semKey)) {
    const existing = state.modelSemaphores.get(semKey);
    if (existing) return existing.acquire(opts.signal);
  }
  if (!wanted) return null;
  return getModelSemaphore(state, semKey, wsModelCap as number, false).acquire(opts.signal);
}

function startGlobalModelSlot(
  state: RunnerState,
  opts: ExecutionSlotOptions,
  globalModelCap: number | undefined,
  applyLimits: boolean,
): SlotPromise {
  if (!opts.modelBaseKey) return null;
  const semKey = opts.modelBaseKey;
  const activeCaps = getCapSet(activeModelCapKeysByState, state);
  const wanted = typeof globalModelCap === "number" && globalModelCap > 0;
  if (applyLimits) {
    if (!wanted) {
      activeCaps.delete(semKey);
      return null;
    }
    activeCaps.add(semKey);
    return getModelSemaphore(state, semKey, globalModelCap as number, true).acquire(opts.signal);
  }
  // N14: Stale captures without a cap must not bypass a newly installed cap on this model.
  if (activeCaps.has(semKey)) {
    const existing = state.modelSemaphores.get(semKey);
    if (existing) return existing.acquire(opts.signal);
  }
  if (!wanted) return null;
  return getModelSemaphore(state, semKey, globalModelCap as number, false).acquire(opts.signal);
}

function startWorkspaceSlot(
  state: RunnerState,
  opts: ExecutionSlotOptions,
  wsKey: string,
  applyLimits: boolean,
): SlotPromise {
  const activeCaps = getCapSet(activeWorkspaceCapKeysByState, state);
  const wanted =
    typeof opts.workspaceLimit === "number" &&
    opts.workspaceLimit > 0 &&
    (typeof opts.globalLimit !== "number" || opts.workspaceLimit < opts.globalLimit);
  if (applyLimits) {
    if (!wanted) {
      activeCaps.delete(wsKey);
      return null;
    }
    activeCaps.add(wsKey);
    return getWorkspaceSemaphore(state, wsKey, opts.workspaceLimit as number, true).acquire(opts.signal);
  }
  if (activeCaps.has(wsKey)) {
    const existing = state.workspaceSemaphores.get(wsKey);
    if (existing) return existing.acquire(opts.signal);
  }
  if (!wanted) return null;
  return getWorkspaceSemaphore(state, wsKey, opts.workspaceLimit as number, false).acquire(opts.signal);
}

function startBatchSlot(opts: ExecutionSlotOptions): SlotPromise {
  if (!opts.batchLimiter) return null;
  return opts.batchLimiter.acquire(opts.signal);
}

/**
 * M03 + M04 + A01 + B08 + D015: Unified slot admission order:
 * 1. File ownership lock (if requested)
 * 2. Per-model concurrency cap (workspace-local + user-global)
 * 3. Optional stricter workspace concurrency cap (acquired BEFORE batch/global so workspace waiters never starve other workspaces)
 * 4. Per-batch concurrency cap (when called from executeBatch)
 * 5. Global worker concurrency cap (authoritatively set from user config only)
 */
export async function acquireExecutionSlots(
  state: RunnerState,
  opts: ExecutionSlotOptions,
): Promise<() => void> {
  // F27: A stale config capture must never raise limits that a newer capture already lowered.
  const applyLimits = canApplyLimits(state, opts.configCapturedAtMs);
  if (applyLimits && typeof opts.globalLimit === "number" && opts.globalLimit > 0) {
    state.semaphore.setLimit(opts.globalLimit);
  }
  const wsKey = state.fileLocks.resolveLockRoot(opts.lockDir, opts.workspaceRoots);
  const globalModelCap = opts.userModelCap ?? opts.modelCap;
  const wsModelCap = opts.workspaceModelCap;

  const releases: Array<() => void> = [];
  const steps: Array<() => SlotPromise> = [
    () => startWriteLock(state, opts),
    () => startWorkspaceModelSlot(state, opts, wsKey, wsModelCap, globalModelCap, applyLimits),
    () => startGlobalModelSlot(state, opts, globalModelCap, applyLimits),
    () => startWorkspaceSlot(state, opts, wsKey, applyLimits),
    () => startBatchSlot(opts),
    () => state.semaphore.acquire(opts.signal),
  ];
  try {
    for (const step of steps) {
      const pending = step();
      if (pending) releases.push(await pending);
    }
  } catch (err) {
    releaseAll(releases);
    throw err;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseAll(releases);
  };
}
