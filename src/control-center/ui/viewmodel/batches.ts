// Pure batch-manifest view-model + DAG merge helpers (zero DOM, Node-safe).
// Reads persisted SnapshotBatchManifest projections so skipped, pre-launch
// failed and pruned child items remain visible and honestly labeled.
import type {
  ControlCenterSnapshot,
  SnapshotBatchItem,
  SnapshotBatchManifest,
} from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import type { DagInputNode } from "../layout/dag.js";
import { scopeCutoffMs, statusMatches } from "./overview.js";

export interface BatchManifestItemView {
  itemId: string;
  role: string;
  dependsOn: string[];
  wave: number;
  taskId: string | null;
  taskAvailable: boolean;
  status: string;
  modelUsed: string | null;
  durationMs: number | null;
  errorCategory: string | null;
  errorExcerpt: string | null;
}

export interface BatchHistoryCounts {
  completed: number;
  failed: number;
  skipped: number;
  running: number;
  planned: number;
  cancelled?: number;
  needs_input?: number;
}

export interface BatchHistoryCardView {
  batchId: string;
  status: string;
  createdAt: number;
  finishedAt: number | null;
  plannedWaves: string[][];
  counts: BatchHistoryCounts;
  items: BatchManifestItemView[];
}

/** Filter persisted manifests by the read-only scope facets (ws, instance, batch, range). */
export function filterBatchManifests(
  manifests: SnapshotBatchManifest[] | undefined | null,
  snapshot: ControlCenterSnapshot | null | undefined,
  scope: ScopeParams = {},
): SnapshotBatchManifest[] {
  const list = Array.isArray(manifests) ? manifests : [];
  const cutoff = snapshot ? scopeCutoffMs(snapshot, scope) : null;
  return list.filter((manifest) => {
    if (!manifest || typeof manifest.batchId !== "string") return false;
    if (scope.ws !== undefined && manifest.workspaceId !== scope.ws) return false;
    if (scope.instance !== undefined && manifest.instanceId !== scope.instance) return false;
    if (scope.batch !== undefined && manifest.batchId !== scope.batch) return false;
    if (cutoff !== null) {
      const at = manifest.finishedAt ?? manifest.updatedAt ?? manifest.createdAt;
      if (typeof at !== "number" || !Number.isFinite(at) || at < cutoff) return false;
    }
    return true;
  });
}

function itemView(item: SnapshotBatchItem): BatchManifestItemView {
  const taskId = typeof item.taskId === "string" && item.taskId.length > 0 ? item.taskId : null;
  const modelUsed = typeof item.modelUsed === "string" && item.modelUsed.length > 0 ? item.modelUsed : null;
  const durationMs =
    typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : null;
  return {
    itemId: item.itemId,
    role: item.role,
    dependsOn: [...(Array.isArray(item.dependsOn) ? item.dependsOn : [])],
    wave: typeof item.wave === "number" && Number.isFinite(item.wave) ? item.wave : 0,
    taskId,
    taskAvailable: item.taskAvailable === true && taskId !== null,
    status: item.status,
    modelUsed,
    durationMs,
    errorCategory: typeof item.errorCategory === "string" ? item.errorCategory : null,
    errorExcerpt: typeof item.errorExcerpt === "string" ? item.errorExcerpt : null,
  };
}

function countItems(items: BatchManifestItemView[]): BatchHistoryCounts {
  const counts: BatchHistoryCounts = { completed: 0, failed: 0, skipped: 0, running: 0, planned: 0 };
  for (const item of items) {
    if (item.status === "completed") counts.completed += 1;
    else if (item.status === "failed" || item.status === "timed_out") counts.failed += 1;
    else if (item.status === "skipped") counts.skipped += 1;
    else if (item.status === "running") counts.running += 1;
    else if (item.status === "planned") counts.planned += 1;
    else if (item.status === "cancelled") counts.cancelled = (counts.cancelled ?? 0) + 1;
    else if (item.status === "needs_input") counts.needs_input = (counts.needs_input ?? 0) + 1;
  }
  return counts;
}

/** Project one persisted manifest into the read-only card view. */
export function toBatchHistoryCardView(manifest: SnapshotBatchManifest): BatchHistoryCardView {
  const items = (Array.isArray(manifest.items) ? manifest.items : []).map(itemView);
  return {
    batchId: manifest.batchId,
    status: manifest.status,
    createdAt: manifest.createdAt,
    finishedAt: manifest.finishedAt ?? null,
    plannedWaves: (Array.isArray(manifest.plannedWaves) ? manifest.plannedWaves : []).map((wave) => [...wave]),
    counts: countItems(items),
    items,
  };
}

/** Filter + project manifests matching the current scope. */
export function buildBatchHistoryCards(
  manifests: SnapshotBatchManifest[] | undefined | null,
  snapshot: ControlCenterSnapshot | null | undefined,
  scope: ScopeParams = {},
): BatchHistoryCardView[] {
  return filterBatchManifests(manifests, snapshot, scope).map(toBatchHistoryCardView);
}

const MANIFEST_NODE_PREFIX = "batch-item:";

/** Deterministic synthetic node id for a manifest item that has no clickable task. */
export function manifestItemNodeId(batchId: string, itemId: string): string {
  return `${MANIFEST_NODE_PREFIX}${batchId}:${itemId}`;
}

export function isManifestItemNodeId(taskId: string): boolean {
  return typeof taskId === "string" && taskId.startsWith(MANIFEST_NODE_PREFIX);
}

/**
 * Resolve a DagView node id to the task detail id that may actually be opened.
 * Real task ids pass through; manifest-only nodes map to their taskId only when
 * the task exists (taskAvailable === true), otherwise null (no broken links).
 */
export function resolveManifestDagSelection(
  nodeTaskId: string,
  manifests: SnapshotBatchManifest[] | undefined | null,
): string | null {
  if (typeof nodeTaskId !== "string" || nodeTaskId.length === 0) return null;
  if (!isManifestItemNodeId(nodeTaskId)) return nodeTaskId;
  for (const manifest of manifests ?? []) {
    for (const item of manifest?.items ?? []) {
      if (manifestItemNodeId(manifest.batchId, item.itemId) !== nodeTaskId) continue;
      return item.taskAvailable === true && typeof item.taskId === "string" && item.taskId.length > 0
        ? item.taskId
        : null;
    }
  }
  return null;
}

function dedupeIds(ids: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function manifestStatusFor(item: SnapshotBatchItem, taskAvailable: boolean): string {
  if (item.status === "skipped") return "skipped";
  if (typeof item.taskId === "string" && item.taskId.length > 0 && !taskAvailable) return "pruned";
  return item.status;
}

function manifestNodeLabel(item: SnapshotBatchItem, status: string, taskAvailable: boolean): string {
  if (taskAvailable && typeof item.taskId === "string" && item.taskId.length > 0) return item.taskId;
  if (status === "pruned") return `${item.itemId} (Pruned)`;
  if (status === "skipped" || !item.taskId) return `${item.itemId} (Not launched)`;
  return item.itemId;
}

function manifestItemMatchesScope(item: SnapshotBatchItem, scope: ScopeParams): boolean {
  if (scope.role !== undefined && item.role !== scope.role) return false;
  if (scope.status !== undefined && !statusMatches(item.status, scope.status)) return false;
  return true;
}

/**
 * Merge manifest-only skipped/pruned items into existing DAG nodes so the
 * graph preserves the planned batch and real dependsOn edges without
 * resurrecting available tasks already excluded by scope or time window.
 * Existing task nodes win; manifest dependencies map itemIds to node taskIds.
 */
export function mergeManifestDagNodes(
  existingDagNodes: DagInputNode[],
  manifests: SnapshotBatchManifest[] | undefined | null,
  scope: ScopeParams = {},
): DagInputNode[] {
  const existing = Array.isArray(existingDagNodes) ? existingDagNodes : [];
  const nodes: DagInputNode[] = existing.map((node) => ({
    ...node,
    ...(node.dependsOnTaskIds ? { dependsOnTaskIds: [...node.dependsOnTaskIds] } : {}),
    ...(node.handoffFromTaskIds ? { handoffFromTaskIds: [...node.handoffFromTaskIds] } : {}),
  }));
  const byTaskId = new Map<string, DagInputNode>();
  for (const node of nodes) if (!byTaskId.has(node.taskId)) byTaskId.set(node.taskId, node);

  for (const manifest of manifests ?? []) {
    if (!manifest || !Array.isArray(manifest.items)) continue;
    const itemToNodeId = new Map<string, string>();
    const itemTaskIdToNodeId = new Map<string, string>();
    for (const item of manifest.items) {
      if (!item || typeof item.itemId !== "string") continue;
      const hasTaskId = typeof item.taskId === "string" && item.taskId.length > 0;
      const available = item.taskAvailable === true && hasTaskId;
      const existingNodeId = hasTaskId && byTaskId.has(item.taskId as string) ? (item.taskId as string) : null;
      const nodeId = available && hasTaskId
        ? (item.taskId as string)
        : existingNodeId ?? manifestItemNodeId(manifest.batchId, item.itemId);
      itemToNodeId.set(item.itemId, nodeId);
      if (hasTaskId) itemTaskIdToNodeId.set(item.taskId as string, nodeId);
    }

    for (const item of manifest.items) {
      if (!item || typeof item.itemId !== "string") continue;
      const nodeId = itemToNodeId.get(item.itemId) as string;
      const existingNode = byTaskId.get(nodeId);
      const hasTaskId = typeof item.taskId === "string" && item.taskId.length > 0;
      const available = item.taskAvailable === true && hasTaskId;
      const mappedDeps = (Array.isArray(item.dependsOn) ? item.dependsOn : []).map((dep) =>
        itemToNodeId.get(dep) ?? itemTaskIdToNodeId.get(dep) ?? dep,
      );
      if (existingNode) {
        existingNode.dependsOnTaskIds = dedupeIds([
          ...(existingNode.dependsOnTaskIds ?? []),
          ...mappedDeps.filter((id) => id !== existingNode.taskId),
        ]);
        continue;
      }
      if (available || !manifestItemMatchesScope(item, scope)) continue;
      const status = manifestStatusFor(item, false);
      const node: DagInputNode = {
        taskId: nodeId,
        label: manifestNodeLabel(item, status, available),
        role: item.role,
        status,
        batchId: manifest.batchId,
        batchWave: item.wave,
        dependsOnTaskIds: dedupeIds(mappedDeps.filter((id) => id !== nodeId)),
        selectable: false,
      };
      nodes.push(node);
      byTaskId.set(nodeId, node);
    }
  }
  return nodes;
}
