// Reactive Control Center store: framework-light state container plus a
// pure snapshot-delta applier (unit-testable in Node without a DOM).
// Preact wiring is a thin subscription hook over the same store instance.
import { useEffect, useState } from "preact/hooks";
import type {
  AttentionItem,
  ControlCenterSnapshot,
  SnapshotBatchManifest,
  SnapshotDelta,
  SnapshotInstance,
  SnapshotLease,
  SnapshotLiveTask,
  SnapshotTaskSummary,
  SnapshotWorkspace,
} from "../snapshot/types.js";

export type ConnectionState = "live" | "reconnecting" | "stale" | "offline" | "shutdown";
export type ControlCenterConnectionState = ConnectionState;
export type AuthState = "checking" | "authenticated" | "unauthenticated" | "locked";
export type Theme = "auto" | "light" | "dark";

export interface ControlCenterCapabilities {
  readOnly?: boolean;
  resolvedTier?: number | null;
  tier?: number | null;
  nativeTier?: number | string | null;
  version?: string;
  protocolVersion?: number | string;
  experimental?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface ControlCenterStoreState {
  snapshot: ControlCenterSnapshot | null;
  capabilities: ControlCenterCapabilities | null;
  connectionState: ConnectionState;
  authState: AuthState;
  error: string | null;
  theme: Theme;
}

export type ControlCenterState = ControlCenterStoreState;
export type StoreListener = (state: ControlCenterStoreState) => void;

export interface SetSnapshotOptions {
  /** Authoritative server snapshot (e.g. full SSE snapshot event): accepts seq reset. */
  authoritative?: boolean;
}

export interface ControlCenterStore {
  getState: () => ControlCenterStoreState;
  subscribe: (listener: StoreListener) => () => void;
  setSnapshot: (snapshot: ControlCenterSnapshot | null, options?: SetSnapshotOptions) => void;
  applyDelta: (delta: SnapshotDelta) => void;
  setConnectionState: (state: ConnectionState) => void;
  setAuthState: (state: AuthState) => void;
  setTheme: (theme: Theme) => void;
  setCapabilities: (capabilities: ControlCenterCapabilities | null) => void;
  setError: (error: string | null) => void;
}

export const DEFAULT_STORE_STATE: ControlCenterStoreState = {
  snapshot: null,
  capabilities: null,
  connectionState: "offline",
  authState: "checking",
  error: null,
  theme: "auto",
};

function leaseKey(lease: SnapshotLease): string {
  return (
    lease.leaseId ??
    `${lease.taskId}:${lease.ownerInstanceId}:${lease.acquiredAt}:${lease.ownerPid ?? ""}`
  );
}

function mergeByKey<T>(
  current: readonly T[],
  upserts: readonly T[],
  removals: ReadonlySet<string>,
  keyOf: (item: T) => string,
): T[] {
  const byKey = new Map<string, T>();
  for (const item of current) {
    const key = keyOf(item);
    if (!removals.has(key)) byKey.set(key, item);
  }
  for (const item of upserts) {
    const key = keyOf(item);
    if (key.length > 0) byKey.set(key, item);
  }
  return [...byKey.values()];
}

function unionStrings(...lists: Array<readonly string[] | undefined>): Set<string> {
  const out = new Set<string>();
  for (const list of lists) for (const value of list ?? []) out.add(value);
  return out;
}

function unionBy<T>(...lists: Array<readonly T[] | undefined>): T[] {
  const all: T[] = [];
  for (const list of lists) all.push(...(list ?? []));
  return all;
}

/**
 * Pure delta application: returns a new snapshot with upserts merged by id
 * and removals applied. Alias fields on SnapshotDelta (taskUpserts /
 * tasksUpserted / upsertedTasks etc.) are unioned and de-duplicated by id,
 * so diff payloads that mirror the same array under several keys apply once.
 * Inputs are never mutated.
 */
export function applySnapshotDelta(
  snapshot: ControlCenterSnapshot,
  delta: SnapshotDelta,
): ControlCenterSnapshot {
  const taskUpserts = unionBy<SnapshotTaskSummary>(
    delta.taskUpserts,
    delta.tasksUpserted,
    delta.upsertedTasks,
  );
  const taskRemovals = unionStrings(delta.taskRemovals, delta.tasksRemoved, delta.removedTaskIds);
  const liveCanonical = unionBy<SnapshotLiveTask>(delta.liveTaskUpserts, delta.liveTasksUpserted);
  const liveRemovals = unionStrings(delta.liveTaskRemovals, delta.liveTasksRemoved);
  const instances = mergeByKey(
    snapshot.instances ?? [],
    unionBy<SnapshotInstance>(delta.instanceUpserts, delta.instancesUpserted),
    unionStrings(delta.instanceRemovals, delta.instancesRemoved),
    (i) => i.instanceId,
  );
  const leases = mergeByKey(
    snapshot.leases ?? [],
    unionBy<SnapshotLease>(delta.leaseUpserts, delta.leasesUpserted),
    unionStrings(delta.leaseRemovals, delta.leasesRemoved),
    leaseKey,
  );
  const workspaces = mergeByKey(
    snapshot.workspaces ?? [],
    unionBy<SnapshotWorkspace>(delta.workspaceUpserts, delta.workspacesUpserted),
    unionStrings(delta.workspaceRemovals),
    (w) => w.workspaceId,
  );
  const batches = mergeByKey(
    snapshot.batches ?? [],
    delta.upsertedBatches ?? [],
    new Set(delta.removedBatchIds ?? []),
    (b) => b.batchId,
  );
  const tasks = mergeByKey(
    snapshot.tasks ?? snapshot.taskSummaries ?? [],
    taskUpserts,
    taskRemovals,
    (t) => t.taskId,
  );
  const liveTasks = mergeByKey(
    snapshot.liveTasks ?? [],
    liveCanonical,
    liveRemovals,
    (t) => t.taskId,
  );
  const attention: AttentionItem[] = Array.isArray(delta.attention)
    ? delta.attention
    : (snapshot.attention ?? snapshot.attentionItems ?? []);
  return {
    ...snapshot,
    seq: delta.seq,
    asOf: delta.asOf,
    resync: delta.resyncRequired === true,
    tasks,
    taskSummaries: tasks,
    liveTasks,
    instances,
    leases,
    workspaces,
    attention,
    attentionItems: attention,
    ...(snapshot.batches !== undefined || delta.upsertedBatches !== undefined || delta.removedBatchIds !== undefined
      ? { batches: batches as SnapshotBatchManifest[] }
      : {}),
    ...(delta.degraded !== undefined ? { degraded: delta.degraded } : {}),
    ...(delta.sources !== undefined ? { sources: delta.sources } : {}),
    ...(delta.retentionStats ? { retentionStats: delta.retentionStats } : {}),
    ...(delta.counts ? { counts: delta.counts } : {}),
  };
}

export function createControlCenterStore(
  initial?: Partial<ControlCenterStoreState>,
): ControlCenterStore {
  let state: ControlCenterStoreState = { ...DEFAULT_STORE_STATE, ...initial };
  const listeners = new Set<StoreListener>();

  const emit = (): void => {
    for (const listener of listeners) listener(state);
  };
  const setState = (patch: Partial<ControlCenterStoreState>): void => {
    state = { ...state, ...patch };
    emit();
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSnapshot: (snapshot, options) => {
      if (snapshot === null) {
        setState({ snapshot: null, error: null });
        return;
      }
      const current = state.snapshot;
      const explicitReset =
        options?.authoritative === true || snapshot.resync === true || snapshot.seq === 0;
      if (current !== null && snapshot.seq < current.seq && !explicitReset) return;
      setState({ snapshot, error: null });
    },
    applyDelta: (delta) => {
      const current = state.snapshot;
      if (current === null) {
        setState({
          error: "Delta received before any snapshot; resync required",
          connectionState: "reconnecting",
        });
        return;
      }
      if (delta.prevSeq !== null && delta.prevSeq !== current.seq) {
        setState({
          error: `Delta sequence gap (expected seq ${current.seq}, got prevSeq ${delta.prevSeq}); resync required`,
          connectionState: "reconnecting",
        });
        return;
      }
      if (delta.seq <= current.seq) return; // duplicate / replayed delta
      setState({ snapshot: applySnapshotDelta(current, delta), error: null });
    },
    setConnectionState: (connectionState) => setState({ connectionState }),
    setAuthState: (authState) => setState({ authState }),
    setTheme: (theme) => setState({ theme }),
    setCapabilities: (capabilities) => setState({ capabilities }),
    setError: (error) => setState({ error }),
  };
}

/** Process-wide default store used by the Preact hook when none is passed. */
export const controlCenterStore: ControlCenterStore = createControlCenterStore();
export function getControlCenterStore(): ControlCenterStore {
  return controlCenterStore;
}

/** Preact hook: subscribes to the given (or default) store and re-renders on change. */
export function useControlCenterStore(
  store: ControlCenterStore = controlCenterStore,
): ControlCenterStoreState {
  const [state, setState] = useState<ControlCenterStoreState>(() => store.getState());
  useEffect(() => {
    setState(store.getState());
    return store.subscribe(setState);
  }, [store]);
  return state;
}
