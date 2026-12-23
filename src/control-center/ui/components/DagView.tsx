// Pure-SVG DAG wrapper. Geometry comes from ui/layout/dag.ts; this file
// only paints with P04 .cc-dag-* classes. Dependency (solid) and handoff
// (dashed) edges are never merged into one style.
import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { computeDagLayout } from "../layout/dag";
import type { DagInputNode } from "../layout/dag";

function shortLabel(label: string): string {
  return label.length > 18 ? `${label.slice(0, 17)}…` : label;
}

function connectedNodeIds(nodes: DagInputNode[]): Set<string> {
  const present = new Set<string>();
  const connected = new Set<string>();
  const batchCounts = new Map<string, number>();
  for (const node of nodes) {
    if (typeof node.taskId === "string" && node.taskId.length > 0) present.add(node.taskId);
    if (typeof node.batchId === "string" && node.batchId.length > 0) {
      batchCounts.set(node.batchId, (batchCounts.get(node.batchId) ?? 0) + 1);
    }
  }
  for (const node of nodes) {
    const references = [...(node.dependsOnTaskIds ?? []), ...(node.handoffFromTaskIds ?? [])];
    if (references.length === 0) continue;
    connected.add(node.taskId);
    for (const id of references) {
      if (present.has(id)) connected.add(id);
    }
  }
  for (const node of nodes) {
    const batchId = node.batchId;
    if (typeof batchId === "string" && (batchCounts.get(batchId) ?? 0) > 1) connected.add(node.taskId);
  }
  return connected;
}

export function DagView({
  nodes,
  activeTaskId,
  onSelect,
}: {
  nodes: DagInputNode[];
  activeTaskId?: string;
  onSelect?: (taskId: string) => void;
}): JSX.Element {
  const [showStandalone, setShowStandalone] = useState(false);
  const groups = useMemo(() => {
    const connectedIds = connectedNodeIds(nodes);
    const connected = nodes.filter((node) => connectedIds.has(node.taskId));
    const standalone = nodes.filter((node) => !connectedIds.has(node.taskId));
    return { connected, standalone };
  }, [nodes]);
  const canToggle = groups.connected.length > 0 && groups.standalone.length > 0;
  const visibleNodes = canToggle && !showStandalone ? groups.connected : nodes;
  const layout = useMemo(() => computeDagLayout(visibleNodes), [visibleNodes]);

  if (layout.nodes.length === 0) {
    return <div class="cc-empty">No lineage to graph yet.</div>;
  }

  const pad = 12;
  const totalWidth = layout.width + pad * 2;
  const totalHeight = layout.height + pad * 2;

  return (
    <div class="cc-dag-wrap">
      {canToggle ? (
        <div class="cc-filter-bar" role="group" aria-label="DAG node visibility">
          <button
            type="button"
            class="cc-btn cc-btn-small"
            aria-pressed={showStandalone}
            onClick={() => setShowStandalone((value) => !value)}
          >
            {showStandalone ? "Connected only" : `Show standalone tasks (${groups.standalone.length})`}
          </button>
          <span class="cc-muted">{`Showing ${visibleNodes.length} of ${nodes.length} tasks`}</span>
        </div>
      ) : null}
      {layout.hasCycle ? (
        <div class="cc-banner cc-banner-warn">Dependency cycle detected — layout is best-effort, edges kept as recorded.</div>
      ) : null}
      {layout.missingReferences.length > 0 ? (
        <div class="cc-banner cc-banner-info">
          {`${layout.missingReferences.length} reference(s) point at pruned or unknown tasks (${layout.missingTaskIds.slice(0, 4).join(", ")}). Edges omitted, nothing fabricated.`}
        </div>
      ) : null}
      <div class="cc-scroll-x">
        <svg
          class="cc-dag"
          viewBox={`0 0 ${totalWidth} ${totalHeight}`}
          width={totalWidth}
          height={Math.max(totalHeight, 80)}
          style={{ width: `${totalWidth}px`, maxWidth: "none" }}
          role="group"
          aria-label={`Dependency graph, ${layout.nodes.length} nodes, ${layout.edgeCount} edges`}
        >
          {layout.edges.map((edge) => (
            <path
              key={`${edge.kind}:${edge.fromTaskId}->${edge.toTaskId}`}
              d={edge.path}
              class={edge.kind === "dependency" ? "cc-dag-edge-dep" : "cc-dag-edge-handoff"}
            >
              <title>{`${edge.fromTaskId} → ${edge.toTaskId} (${edge.kind})`}</title>
            </path>
          ))}
          {layout.nodes.map((node) => {
            const isActive = node.taskId === activeTaskId;
            const clickable = onSelect !== undefined && node.selectable !== false;
            return (
              <g
                key={node.taskId}
                role={clickable ? "button" : undefined}
                tabIndex={clickable ? 0 : undefined}
                aria-label={`${node.label}, ${node.status}`}
                aria-current={isActive ? "true" : undefined}
                style={{ cursor: clickable ? "pointer" : "default" }}
                onClick={clickable && onSelect ? () => onSelect(node.taskId) : undefined}
                onKeyDown={
                  clickable && onSelect
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelect(node.taskId);
                        }
                      }
                    : undefined
                }
              >
                <rect
                  class={isActive ? "cc-dag-node cc-is-active" : "cc-dag-node"}
                  x={node.x + pad}
                  y={node.y + pad}
                  width={node.width}
                  height={node.height}
                  rx={8}
                />
                <text class="cc-dag-node-title" x={node.x + pad + 10} y={node.y + pad + 20}>
                  {shortLabel(node.label)}
                  <title>{node.label}</title>
                </text>
                <text x={node.x + pad + 10} y={node.y + pad + 36} fontSize={11} fill="currentColor" opacity={0.75}>
                  {shortLabel(`${node.role} · ${node.status}`)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div class="cc-dag-legend" aria-label="DAG legend">
        <span><svg width="28" height="8" aria-hidden="true"><line x1="0" y1="4" x2="28" y2="4" stroke="currentColor" strokeWidth="2" /></svg> Dependency (prerequisite)</span>
        <span><svg width="28" height="8" aria-hidden="true"><line x1="0" y1="4" x2="28" y2="4" stroke="currentColor" strokeWidth="2" strokeDasharray="6 4" /></svg> Handoff (evidence)</span>
      </div>
    </div>
  );
}
