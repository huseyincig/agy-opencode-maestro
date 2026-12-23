// Pure layered SVG DAG layout calculator (zero DOM dependency, Node-safe).
// Dependency edges (dependsOnTaskIds) and handoff edges (handoffFromTaskIds)
// stay distinct. Missing/pruned prerequisites are reported in
// missingReferences (and per-node) instead of crashing or fabricating nodes.
// Layering is Kahn topological levels with a bounded deterministic fallback,
// so a malformed cycle sets hasCycle and still terminates.

export interface DagInputNode {
  taskId: string;
  label: string;
  role: string;
  status: string;
  batchId?: string;
  batchWave?: number;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  selectable?: boolean;
}

export type DagEdgeKind = "dependency" | "handoff";

export interface DagLayoutNode {
  taskId: string;
  label: string;
  role: string;
  status: string;
  batchId?: string;
  batchWave?: number;
  selectable?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  row: number;
  missingDependencies: string[];
  missingHandoffs: string[];
}

export interface DagPoint {
  x: number;
  y: number;
}

export interface DagEdge {
  fromTaskId: string;
  toTaskId: string;
  kind: DagEdgeKind;
  path: string;
  d: string;
  points: DagPoint[];
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface DagMissingReference {
  taskId: string;
  missingTaskId: string;
  referencedByTaskId: string;
  kind: DagEdgeKind;
}

export interface DagLayout {
  width: number;
  height: number;
  nodes: DagLayoutNode[];
  edges: DagEdge[];
  hasCycle: boolean;
  edgeCount: number;
  missingReferences: DagMissingReference[];
  missingTaskIds: string[];
}

export interface DagLayoutOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  colGap?: number;
  rowGap?: number;
}

const DEFAULT_NODE_WIDTH = 160;
const DEFAULT_NODE_HEIGHT = 48;
const DEFAULT_COL_GAP = 96;
const DEFAULT_ROW_GAP = 36;

function cleanPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function cleanNonNegative(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface ParsedNode {
  input: DagInputNode;
  index: number;
  dependsOn: string[];
  handoffFrom: string[];
  missingDependencies: string[];
  missingHandoffs: string[];
}

function dedupePreserveOrder(ids: string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids ?? []) {
    if (typeof id === "string" && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Layer assignment by longest-path Kahn levels. Sources are layer 0; a node
 * enters the ready queue once all present predecessors are layered.
 * Unlayered remnants imply a cycle: they are layered deterministically in
 * input order (each after its already-layered predecessors) — bounded work,
 * never an infinite loop.
 */
function assignLayers(parsed: ParsedNode[], present: Set<string>): { layers: Map<string, number>; hasCycle: boolean } {
  const layers = new Map<string, number>();
  const indegree = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const node of parsed) {
    const preds = new Set<string>();
    for (const id of [...node.dependsOn, ...node.handoffFrom]) {
      if (present.has(id) && id !== node.input.taskId) preds.add(id);
    }
    indegree.set(node.input.taskId, preds.size);
    for (const pred of preds) {
      const list = successors.get(pred) ?? [];
      list.push(node.input.taskId);
      successors.set(pred, list);
    }
  }

  const byId = new Map(parsed.map((node) => [node.input.taskId, node]));
  const ready: string[] = parsed
    .filter((node) => (indegree.get(node.input.taskId) ?? 0) === 0)
    .map((node) => node.input.taskId);
  // Deterministic ready order: input index.
  const sortReady = (): void => {
    ready.sort((a, b) => (byId.get(a)?.index ?? 0) - (byId.get(b)?.index ?? 0));
  };
  sortReady();
  while (ready.length > 0) {
    const current = ready.shift() as string;
    if (layers.has(current)) continue;
    const currentNode = byId.get(current);
    let layer = layers.get(current) ?? 0;
    if (currentNode) {
      for (const pred of [...currentNode.dependsOn, ...currentNode.handoffFrom]) {
        const predLayer = layers.get(pred);
        if (present.has(pred) && pred !== current && predLayer !== undefined) {
          layer = Math.max(layer, predLayer + 1);
        }
      }
    }
    layers.set(current, layer);
    for (const succ of successors.get(current) ?? []) {
      const remaining = (indegree.get(succ) ?? 0) - 1;
      indegree.set(succ, remaining);
      if (remaining <= 0 && !layers.has(succ)) ready.push(succ);
    }
    sortReady();
  }

  let hasCycle = layers.size !== parsed.length;
  // Self-loops are cycles too (their self-edge is not drawn).
  if (!hasCycle) {
    hasCycle = parsed.some(
      (node) => node.dependsOn.includes(node.input.taskId) || node.handoffFrom.includes(node.input.taskId),
    );
  }
  if (layers.size < parsed.length) {
    // Bounded fallback for cycle remnants, in input order.
    for (const node of parsed) {
      const id = node.input.taskId;
      if (layers.has(id)) continue;
      let layer = 0;
      for (const pred of [...node.dependsOn, ...node.handoffFrom]) {
        const predLayer = layers.get(pred);
        if (present.has(pred) && pred !== id && predLayer !== undefined) {
          layer = Math.max(layer, predLayer + 1);
        }
      }
      layers.set(id, layer);
    }
  }
  return { layers, hasCycle };
}

function edgePath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = x2 - x1;
  const bend = Math.max(28, Math.abs(dx) * 0.5);
  const c1x = round2(x1 + bend);
  const c2x = round2(x2 - bend);
  if (dx >= 0) {
    return `M ${round2(x1)} ${round2(y1)} C ${c1x} ${round2(y1)}, ${c2x} ${round2(y2)}, ${round2(x2)} ${round2(y2)}`;
  }
  // Back edges (cycle fallback) bow out cleanly instead of collapsing onto a line.
  const lift = round2(Math.max(24, Math.min(90, Math.abs(dx) * 0.3 + Math.abs(y2 - y1) * 0.25)));
  return `M ${round2(x1)} ${round2(y1)} C ${c1x} ${round2(y1 + lift)}, ${c2x} ${round2(y2 + lift)}, ${round2(x2)} ${round2(y2)}`;
}

interface EdgeSpec {
  fromTaskId: string;
  toTaskId: string;
  kind: DagEdgeKind;
}

function edgePortY(node: DagLayoutNode, list: EdgeSpec[], edge: EdgeSpec): number {
  const index = Math.max(0, list.indexOf(edge));
  const count = Math.max(1, list.length);
  return round2(node.y + (node.height * (index + 1)) / (count + 1));
}

/** Pure DAG layout: layered left-to-right; nodes preserve input order within a layer. */
export function computeDagLayout(
  nodes: DagInputNode[],
  options?: DagLayoutOptions,
): DagLayout {
  const nodeWidth = cleanPositive(options?.nodeWidth, DEFAULT_NODE_WIDTH);
  const nodeHeight = cleanPositive(options?.nodeHeight, DEFAULT_NODE_HEIGHT);
  const colGap = cleanNonNegative(options?.colGap, DEFAULT_COL_GAP);
  const rowGap = cleanNonNegative(options?.rowGap, DEFAULT_ROW_GAP);

  // First occurrence wins for duplicate taskIds (never crash on bad input).
  const unique: DagInputNode[] = [];
  const seenIds = new Set<string>();
  for (const node of nodes) {
    if (typeof node?.taskId !== "string" || node.taskId.length === 0) continue;
    if (seenIds.has(node.taskId)) continue;
    seenIds.add(node.taskId);
    unique.push(node);
  }
  if (unique.length === 0) {
    return {
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
      hasCycle: false,
      edgeCount: 0,
      missingReferences: [],
      missingTaskIds: [],
    };
  }

  const present = new Set(unique.map((node) => node.taskId));
  const missingReferences: DagMissingReference[] = [];
  const parsed: ParsedNode[] = unique.map((input, index) => {
    const dependsOn = dedupePreserveOrder(input.dependsOnTaskIds);
    const handoffFrom = dedupePreserveOrder(input.handoffFromTaskIds);
    const missingDependencies = dependsOn.filter((id) => !present.has(id));
    const missingHandoffs = handoffFrom.filter((id) => !present.has(id));
    for (const missingTaskId of missingDependencies) {
      missingReferences.push({
        taskId: missingTaskId,
        missingTaskId,
        referencedByTaskId: input.taskId,
        kind: "dependency",
      });
    }
    for (const missingTaskId of missingHandoffs) {
      missingReferences.push({
        taskId: missingTaskId,
        missingTaskId,
        referencedByTaskId: input.taskId,
        kind: "handoff",
      });
    }
    return { input, index, dependsOn, handoffFrom, missingDependencies, missingHandoffs };
  });

  const { layers, hasCycle } = assignLayers(parsed, present);

  // Positions: layer -> x, order within layer (input order) -> y/row.
  const rowCounters = new Map<number, number>();
  const layoutNodes: DagLayoutNode[] = parsed.map((entry) => {
    const layer = layers.get(entry.input.taskId) ?? 0;
    const row = rowCounters.get(layer) ?? 0;
    rowCounters.set(layer, row + 1);
    const layoutNode: DagLayoutNode = {
      taskId: entry.input.taskId,
      label: entry.input.label,
      role: entry.input.role,
      status: entry.input.status,
      ...(typeof entry.input.batchId === "string" ? { batchId: entry.input.batchId } : {}),
      ...(typeof entry.input.batchWave === "number" ? { batchWave: entry.input.batchWave } : {}),
      ...(entry.input.selectable !== undefined ? { selectable: entry.input.selectable } : {}),
      x: round2(layer * (nodeWidth + colGap)),
      y: round2(row * (nodeHeight + rowGap)),
      width: nodeWidth,
      height: nodeHeight,
      layer,
      row,
      missingDependencies: entry.missingDependencies,
      missingHandoffs: entry.missingHandoffs,
    };
    return layoutNode;
  });
  const byId = new Map(layoutNodes.map((node) => [node.taskId, node]));

  const maxLayer = Math.max(...layoutNodes.map((node) => node.layer), 0);
  const maxRows = Math.max(...rowCounters.values(), 0);
  const width = (maxLayer + 1) * nodeWidth + maxLayer * colGap;
  const height = maxRows * nodeHeight + Math.max(0, maxRows - 1) * rowGap;

  const edgeSpecs: EdgeSpec[] = [];
  const seenEdges = new Set<string>();
  const addSpec = (fromTaskId: string, toTaskId: string, kind: DagEdgeKind): void => {
    if (fromTaskId === toTaskId) return; // self-loop: flagged via hasCycle, not drawn
    if (!present.has(fromTaskId)) return; // missing parent: reported, not drawn
    const key = `${kind}:${fromTaskId}->${toTaskId}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    if (!byId.has(fromTaskId) || !byId.has(toTaskId)) return;
    edgeSpecs.push({ fromTaskId, toTaskId, kind });
  };
  for (const entry of parsed) {
    for (const fromTaskId of entry.dependsOn) addSpec(fromTaskId, entry.input.taskId, "dependency");
    for (const fromTaskId of entry.handoffFrom) addSpec(fromTaskId, entry.input.taskId, "handoff");
  }

  // Distribute shared endpoints along the node side so multiple edges fan out
  // cleanly instead of piling into a single overlapping black bundle.
  const outgoing = new Map<string, EdgeSpec[]>();
  const incoming = new Map<string, EdgeSpec[]>();
  for (const spec of edgeSpecs) {
    const out = outgoing.get(spec.fromTaskId) ?? [];
    out.push(spec);
    outgoing.set(spec.fromTaskId, out);
    const inc = incoming.get(spec.toTaskId) ?? [];
    inc.push(spec);
    incoming.set(spec.toTaskId, inc);
  }
  const nodeY = (id: string): number => byId.get(id)?.y ?? 0;
  for (const list of outgoing.values()) {
    list.sort((a, b) => nodeY(a.toTaskId) - nodeY(b.toTaskId) || a.kind.localeCompare(b.kind) || a.toTaskId.localeCompare(b.toTaskId));
  }
  for (const list of incoming.values()) {
    list.sort((a, b) => nodeY(a.fromTaskId) - nodeY(b.fromTaskId) || a.kind.localeCompare(b.kind) || a.fromTaskId.localeCompare(b.fromTaskId));
  }

  const edges: DagEdge[] = edgeSpecs.map((spec) => {
    const from = byId.get(spec.fromTaskId) as DagLayoutNode;
    const to = byId.get(spec.toTaskId) as DagLayoutNode;
    const x1 = round2(from.x + from.width);
    const y1 = edgePortY(from, outgoing.get(spec.fromTaskId) ?? [spec], spec);
    const x2 = round2(to.x);
    const y2 = edgePortY(to, incoming.get(spec.toTaskId) ?? [spec], spec);
    const path = edgePath(x1, y1, x2, y2);
    return {
      fromTaskId: spec.fromTaskId,
      toTaskId: spec.toTaskId,
      kind: spec.kind,
      path,
      d: path,
      points: [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ],
      x1,
      y1,
      x2,
      y2,
    };
  });

  return {
    width: round2(width),
    height: round2(height),
    nodes: layoutNodes,
    edges,
    hasCycle,
    edgeCount: edges.length,
    missingReferences,
    missingTaskIds: [...new Set(missingReferences.map((ref) => ref.missingTaskId))],
  };
}
