import type {
  ControlCenterSnapshot, SnapshotBatchManifest, SnapshotDelta, SnapshotInstance, SnapshotLease,
  SnapshotLiveTask, SnapshotTaskSummary, SnapshotWorkspace,
} from "./types.js";

// Pure snapshot diff + bounded replay ring (P03 §5.1): delta computation is a
// deterministic id-keyed comparison; the ring keeps at most 256 deltas /
// 512 KiB so Last-Event-ID replay either returns every missed delta or
// reports resyncRequired.

export const DELTA_RING_MAX_DELTAS = 256;
export const DELTA_RING_MAX_BYTES = 512 * 1024;

export type ReplayResult =
  | { resyncRequired: false; deltas: SnapshotDelta[] }
  | { resyncRequired: true; deltas: [] };

function leaseKey(lease: SnapshotLease): string {
  return lease.leaseId ?? `${lease.taskId}:${lease.ownerInstanceId}:${lease.acquiredAt}:${lease.ownerPid ?? ""}`;
}

function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}

function diffById<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  normalize?: (item: T) => unknown,
): { upserts: T[]; removals: string[] } {
  const prevMap = new Map<string, T>();
  for (const item of prev) prevMap.set(keyOf(item), item);
  const nextKeys = new Set<string>();
  const upserts: T[] = [];
  for (const item of next) {
    const key = keyOf(item);
    nextKeys.add(key);
    const before = prevMap.get(key);
    if (before === undefined || stableStringify(normalize ? normalize(before) : before) !== stableStringify(normalize ? normalize(item) : item)) {
      upserts.push(item);
    }
  }
  const removals = [...prevMap.keys()].filter((k) => !nextKeys.has(k)).sort();
  return { upserts, removals };
}

function withoutInstanceAge(instance: SnapshotInstance): unknown {
  const { ageMs: _ageMs, ...stable } = instance;
  return stable;
}

function emptyDeltaLike(next: ControlCenterSnapshot): Omit<SnapshotDelta, "seq" | "prevSeq" | "asOf"> {
  const taskDelta = diffById([], next.tasks, (t) => t.taskId);
  const liveDelta = diffById([], next.liveTasks, (t) => t.taskId);
  const instDelta = diffById([], next.instances, (i) => i.instanceId);
  const leaseDelta = diffById([], next.leases, leaseKey);
  const wsDelta = diffById([], next.workspaces, (w) => w.workspaceId);
  const batchDelta = diffById([], next.batches ?? [], (b) => b.batchId);
  return assemble(next, null, taskDelta, liveDelta, instDelta, leaseDelta, wsDelta, batchDelta);
}

function assemble(
  next: ControlCenterSnapshot,
  prevSeq: number | null,
  taskDelta: { upserts: SnapshotTaskSummary[]; removals: string[] },
  liveDelta: { upserts: SnapshotLiveTask[]; removals: string[] },
  instDelta: { upserts: SnapshotInstance[]; removals: string[] },
  leaseDelta: { upserts: SnapshotLease[]; removals: string[] },
  wsDelta: { upserts: SnapshotWorkspace[]; removals: string[] },
  batchDelta: { upserts: SnapshotBatchManifest[]; removals: string[] } = { upserts: [], removals: [] },
): Omit<SnapshotDelta, "seq" | "prevSeq" | "asOf"> {
  const changedTaskIds = [...new Set([...taskDelta.upserts.map((t) => t.taskId), ...taskDelta.removals])].sort();
  const changedInstanceIds = [...new Set([...instDelta.upserts.map((i) => i.instanceId), ...instDelta.removals])].sort();
  void prevSeq;
  return {
    resyncRequired: false,
    taskUpserts: taskDelta.upserts,
    tasksUpserted: taskDelta.upserts,
    upsertedTasks: taskDelta.upserts,
    taskRemovals: taskDelta.removals,
    tasksRemoved: taskDelta.removals,
    removedTaskIds: taskDelta.removals,
    liveTaskUpserts: liveDelta.upserts,
    liveTasksUpserted: liveDelta.upserts,
    liveTaskRemovals: liveDelta.removals,
    liveTasksRemoved: liveDelta.removals,
    instanceUpserts: instDelta.upserts,
    instancesUpserted: instDelta.upserts,
    instanceRemovals: instDelta.removals,
    instancesRemoved: instDelta.removals,
    leaseUpserts: leaseDelta.upserts,
    leasesUpserted: leaseDelta.upserts,
    leaseRemovals: leaseDelta.removals,
    leasesRemoved: leaseDelta.removals,
    workspaceUpserts: wsDelta.upserts,
    workspacesUpserted: wsDelta.upserts,
    workspaceRemovals: wsDelta.removals,
    upsertedBatches: batchDelta.upserts,
    removedBatchIds: batchDelta.removals,
    degraded: next.degraded === true,
    sources: next.sources,
    attention: next.attention,
    retentionStats: next.retentionStats,
    counts: next.counts,
    changedTaskIds,
    changedInstanceIds,
    meta: {
      changedTasks: taskDelta.upserts.length + taskDelta.removals.length,
      changedLiveTasks: liveDelta.upserts.length + liveDelta.removals.length,
      changedInstances: instDelta.upserts.length + instDelta.removals.length,
      changedLeases: leaseDelta.upserts.length + leaseDelta.removals.length,
    },
  };
}

export function computeSnapshotDelta(
  prev: ControlCenterSnapshot | null | undefined,
  next: ControlCenterSnapshot,
): SnapshotDelta {
  if (!prev) {
    return { seq: next.seq, prevSeq: null, asOf: next.asOf, ...emptyDeltaLike(next) };
  }
  const taskDelta = diffById(prev.tasks ?? [], next.tasks ?? [], (t) => t.taskId);
  const liveDelta = diffById(prev.liveTasks ?? [], next.liveTasks ?? [], (t) => t.taskId);
  const instDelta = diffById(prev.instances ?? [], next.instances ?? [], (i) => i.instanceId, withoutInstanceAge);
  const leaseDelta = diffById(prev.leases ?? [], next.leases ?? [], leaseKey);
  const wsDelta = diffById(prev.workspaces ?? [], next.workspaces ?? [], (w) => w.workspaceId);
  const batchDelta = diffById(prev.batches ?? [], next.batches ?? [], (b) => b.batchId);
  return {
    seq: next.seq,
    prevSeq: prev.seq,
    asOf: next.asOf,
    ...assemble(next, prev.seq, taskDelta, liveDelta, instDelta, leaseDelta, wsDelta, batchDelta),
  };
}

export class DeltaRingBuffer {
  readonly #maxDeltas: number;
  readonly #maxBytes: number;
  #deltas: SnapshotDelta[] = [];
  #bytes = 0;
  #latestSeq = 0;

  constructor(maxDeltas: number = DELTA_RING_MAX_DELTAS, maxBytes: number = DELTA_RING_MAX_BYTES) {
    this.#maxDeltas = Math.max(1, Math.trunc(maxDeltas));
    this.#maxBytes = Math.max(1, Math.trunc(maxBytes));
  }

  get size(): number {
    return this.#deltas.length;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get latestSeq(): number {
    return this.#latestSeq;
  }

  get floorSeq(): number {
    return this.#deltas[0]?.seq ?? this.#latestSeq + 1;
  }

  get oldestSeq(): number {
    return this.floorSeq;
  }

  push(delta: SnapshotDelta): void {
    const bytes = Buffer.byteLength(JSON.stringify(delta), "utf8");
    this.#latestSeq = Math.max(this.#latestSeq, delta.seq);
    if (bytes > this.#maxBytes) return; // single oversized delta cannot be replayed
    this.#deltas.push(delta);
    this.#bytes += bytes;
    while (this.#deltas.length > this.#maxDeltas || this.#bytes > this.#maxBytes) {
      const evicted = this.#deltas.shift();
      if (!evicted) break;
      this.#bytes -= Buffer.byteLength(JSON.stringify(evicted), "utf8");
    }
    if (this.#bytes < 0) this.#bytes = 0;
  }

  append(delta: SnapshotDelta): void {
    this.push(delta);
  }

  replay(lastEventId: number): ReplayResult {
    if (!Number.isFinite(lastEventId) || lastEventId < 0) return { resyncRequired: true, deltas: [] };
    if (lastEventId > this.#latestSeq) return { resyncRequired: true, deltas: [] };
    if (lastEventId === this.#latestSeq) return { resyncRequired: false, deltas: [] };
    const needed = lastEventId + 1;
    if (this.#deltas.length === 0) return { resyncRequired: true, deltas: [] };
    if ((this.#deltas[0]?.seq ?? Number.POSITIVE_INFINITY) > needed) {
      return { resyncRequired: true, deltas: [] };
    }
    const missed = this.#deltas.filter((d) => d.seq > lastEventId);
    // Require a contiguous chain from needed through latestSeq.
    for (let i = 0; i < missed.length; i++) {
      if (missed[i]?.seq !== needed + i) return { resyncRequired: true, deltas: [] };
    }
    if (missed.length === 0 || missed[missed.length - 1]?.seq !== this.#latestSeq) {
      return { resyncRequired: true, deltas: [] };
    }
    return { resyncRequired: false, deltas: missed };
  }

  since(lastEventId: number): ReplayResult {
    return this.replay(lastEventId);
  }

  getSince(lastEventId: number): ReplayResult {
    return this.replay(lastEventId);
  }

  clear(): void {
    this.#deltas = [];
    this.#bytes = 0;
  }

  reset(latestSeq = 0): void {
    this.clear();
    this.#latestSeq = Math.max(0, Math.trunc(latestSeq));
  }
}

// Generic batch-manifest scope filter shared by snapshot authorization and export.
export function filterBatchManifests<T extends Record<string, any>>(
  manifests: readonly T[],
  isManifestAllowed: (m: T) => boolean,
  isItemAllowed: (item: Record<string, any>, m: T) => boolean,
): T[] {
  const out: T[] = [];
  for (const m of manifests) {
    if (!m || typeof m !== "object" || Array.isArray(m) || !Array.isArray(m.items)) continue;
    const items: Record<string, any>[] = m.items
      .filter((it: unknown) => it && typeof it === "object" && !Array.isArray(it) && isItemAllowed(it as Record<string, any>, m))
      .map((it: Record<string, any>) => ({ ...it }));
    if (items.length === 0) continue;
    const ids = new Set(items.map((it) => it.itemId));
    const cleanItems: Record<string, any>[] = items.map((it) => ({
      ...it,
      dependsOn: Array.isArray(it.dependsOn) ? it.dependsOn.filter((d: unknown) => ids.has(d)) : [],
    }));
    const plannedWaves = Array.isArray(m.plannedWaves)
      ? m.plannedWaves
          .map((w: unknown) => (Array.isArray(w) ? w.filter((id: unknown) => ids.has(id)) : []))
          .filter((w: unknown[]) => w.length > 0)
      : m.plannedWaves;
    const workspaceId = isManifestAllowed(m) ? m.workspaceId : (cleanItems[0]?.workspaceId ?? m.workspaceId ?? null);
    out.push({ ...m, workspaceId, items: cleanItems, plannedWaves } as T);
  }
  return out;
}

export function createDeltaRingBuffer(
  maxDeltas: number = DELTA_RING_MAX_DELTAS,
  maxBytes: number = DELTA_RING_MAX_BYTES,
): DeltaRingBuffer {
  return new DeltaRingBuffer(maxDeltas, maxBytes);
}
