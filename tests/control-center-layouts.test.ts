import { describe, expect, it } from "vitest";
import {
  computeCacheHitRate,
  formatCostDisplay,
  formatReasoningNote,
  formatSampleDenominator,
  percentile,
  safePercent,
  safeRatio,
} from "../src/control-center/metrics/stats.js";
import { computeGanttLayout } from "../src/control-center/ui/layout/gantt.js";
import type { GanttInputItem } from "../src/control-center/ui/layout/gantt.js";
import { computeDagLayout } from "../src/control-center/ui/layout/dag.js";
import type { DagInputNode } from "../src/control-center/ui/layout/dag.js";

describe("stats: safeRatio / safePercent (missing is not zero)", () => {
  it("divides finite values and preserves a genuine zero numerator", () => {
    expect(safeRatio(1, 4)).toBe(0.25);
    expect(safeRatio(0, 4)).toBe(0);
    expect(safePercent(1, 4)).toBe(25);
  });

  it("returns null (never NaN/Infinity) for window.limit-style zero denominators", () => {
    expect(safeRatio(5, 0)).toBeNull();
    expect(safePercent(5, 0)).toBeNull();
    expect(safeRatio(5, -2)).toBeNull();
  });

  it("returns null for null/undefined/NaN/Infinity operands", () => {
    expect(safeRatio(null, 4)).toBeNull();
    expect(safeRatio(4, undefined)).toBeNull();
    expect(safeRatio(Number.NaN, 4)).toBeNull();
    expect(safeRatio(4, Number.POSITIVE_INFINITY)).toBeNull();
    expect(safePercent(undefined, undefined)).toBeNull();
  });

  it("rounds percents to one decimal", () => {
    expect(safePercent(1, 3)).toBe(33.3);
    expect(safePercent(2, 3)).toBe(66.7);
  });
});

describe("stats: percentile", () => {
  it("returns null on an empty array", () => {
    expect(percentile([], 50)).toBeNull();
  });

  it("computes linear-interpolated p50/p95 without mutating input", () => {
    const values = [40, 10, 30, 20];
    expect(percentile(values, 50)).toBe(25);
    expect(percentile(values, 95)).toBeCloseTo(38.5);
    expect(percentile([10, 20, 30, 40], 0)).toBe(10);
    expect(percentile([10, 20, 30, 40], 100)).toBe(40);
    expect(values).toEqual([40, 10, 30, 20]);
  });

  it("handles a single value and rejects non-finite p", () => {
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([1, 2], Number.NaN)).toBeNull();
  });
});

describe("stats: cost display provenance (measured $0.00 vs unknown)", () => {
  it("measured zero is distinct from unknown cost", () => {
    expect(formatCostDisplay(0, "measured")).toEqual({
      label: "Measured $0.00",
      kind: "measured_zero",
      value: 0,
    });
  });

  it("measured positive cost renders $X.XX", () => {
    expect(formatCostDisplay(0.5, "measured")).toEqual({
      label: "Measured $0.50",
      kind: "measured",
      value: 0.5,
    });
    expect(formatCostDisplay(12.345, "measured").label).toBe("Measured $12.35");
  });

  it("unknown provenance never renders $0.00 or Free, even with a 0 cost", () => {
    for (const [cost, provenance] of [
      [0, "unknown"],
      [0, undefined],
      [9.99, "unknown"],
      [null, "unknown"],
      [null, "measured"],
      [undefined, undefined],
    ] as const) {
      const display = formatCostDisplay(cost, provenance);
      expect(display).toEqual({ label: "Subscription / Unknown", kind: "unknown", value: null });
      expect(display.label).not.toContain("$0.00");
      expect(display.label).not.toContain("Free");
    }
  });
});

describe("stats: reasoning note (0 reported is not omitted)", () => {
  it("omitted or missing reasoning tokens render Not reported", () => {
    expect(formatReasoningNote(500, true)).toEqual({ label: "Not reported", kind: "omitted" });
    expect(formatReasoningNote(null, false)).toEqual({ label: "Not reported", kind: "omitted" });
    expect(formatReasoningNote(undefined, false).kind).toBe("omitted");
  });

  it("reported zero carries the provider-accounting caveat even with streamed chars", () => {
    const note = formatReasoningNote(0, false, 5000);
    expect(note.kind).toBe("reported_zero");
    expect(note.label).toBe(
      "0 reported (provider accounting unknown — may be folded into output or omitted)",
    );
  });

  it("positive reported reasoning renders a formatted count", () => {
    const note = formatReasoningNote(12345, false);
    expect(note.kind).toBe("reported");
    expect(note.label).toContain("12,345");
  });
});

describe("stats: sample denominators and cache hit rate", () => {
  it("formats K/N sample denominators", () => {
    expect(formatSampleDenominator(12, 15)).toBe("12/15");
    expect(formatSampleDenominator(0, 15)).toBe("0/15");
  });

  it("computes hit rate strictly from reported tokens", () => {
    expect(computeCacheHitRate(20, 80)).toBe(80);
    expect(computeCacheHitRate(100, 0)).toBe(0);
    expect(computeCacheHitRate(1, 2)).toBe(66.7);
  });

  it("returns null when tokens are missing or omitted, however the session was reused", () => {
    expect(computeCacheHitRate(null, 80)).toBeNull();
    expect(computeCacheHitRate(20, undefined)).toBeNull();
    expect(computeCacheHitRate(0, 0)).toBeNull();
    expect(computeCacheHitRate(20, 80, ["cacheRead"])).toBeNull();
    expect(computeCacheHitRate(20, 80, ["input"])).toBeNull();
  });
});

function ganttItem(overrides: Partial<GanttInputItem>): GanttInputItem {
  return {
    taskId: "tsk_1",
    label: "Task 1",
    role: "coder",
    status: "completed",
    startedAt: 0,
    finishedAt: 10_000,
    ...overrides,
  };
}

describe("gantt: segment math", () => {
  it("splits dependencyWait, queue and execution with exact geometry", () => {
    const layout = computeGanttLayout(
      [
        ganttItem({
          startedAt: 0,
          dependencyWaitMs: 1000,
          queueMs: 3000,
          executionStartedAt: 4000,
          finishedAt: 10_000,
        }),
      ],
      { width: 1000, rowHeight: 20 },
    );
    expect(layout.isEmpty).toBe(false);
    expect(layout.minMs).toBe(0);
    expect(layout.maxMs).toBe(10_000);
    expect(layout.rows).toHaveLength(1);
    const row = layout.rows[0];
    expect(row?.y).toBe(0);
    expect(row?.height).toBe(20);
    expect(row?.segments.map((segment) => segment.kind)).toEqual([
      "dependencyWait",
      "queue",
      "execution",
    ]);
    const [dep, queue, exec] = row?.segments ?? [];
    expect(dep).toMatchObject({ x: 0, width: 100, durationMs: 1000 });
    expect(queue).toMatchObject({ x: 100, width: 300, durationMs: 3000 });
    expect(exec).toMatchObject({ x: 400, width: 600, durationMs: 6000 });
    expect(row?.dependencyWaitMs).toBe(1000);
    expect(row?.queueMs).toBe(3000);
    expect(row?.executionMs).toBe(6000);
  });

  it("renders a single execution bar for legacy items with no split recorded", () => {
    const layout = computeGanttLayout([ganttItem({ startedAt: 0, finishedAt: 5000 })], {
      width: 500,
    });
    const row = layout.rows[0];
    expect(row?.segments).toHaveLength(1);
    expect(row?.segments[0]).toMatchObject({ kind: "execution", x: 0, width: 500 });
    expect(row?.queueMs).toBeNull();
    expect(row?.dependencyWaitMs).toBeNull();
  });

  it("uses nowMs as the end of still-running tasks", () => {
    const layout = computeGanttLayout(
      [ganttItem({ startedAt: 0, finishedAt: undefined })],
      { width: 800, nowMs: 8000 },
    );
    expect(layout.maxMs).toBe(8000);
    expect(layout.rows[0]?.segments[0]).toMatchObject({ kind: "execution", width: 800 });
  });

  it("normalizes the time axis with anchored tick labels", () => {
    const layout = computeGanttLayout([ganttItem({ startedAt: 0, finishedAt: 60_000 })], {
      width: 600,
    });
    expect(layout.ticks.length).toBeGreaterThanOrEqual(2);
    expect(layout.ticks[0]).toMatchObject({ ms: 0, x: 0, label: "00:00:00" });
    const last = layout.ticks[layout.ticks.length - 1];
    expect(last).toMatchObject({ ms: 60_000, x: 600 });
    for (const tick of layout.ticks) expect(tick.label).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it("handles zero items cleanly", () => {
    expect(computeGanttLayout([], { width: 640, rowHeight: 18 })).toEqual({
      width: 640,
      height: 0,
      rowHeight: 18,
      minMs: null,
      maxMs: null,
      durationMs: 0,
      ticks: [],
      rows: [],
      hasLegacyOverlapOnly: false,
      isEmpty: true,
    });
  });
});

describe("gantt: pre-G02 overlap-only detection", () => {
  it("flags overlapping tasks that lack batch lineage", () => {
    const layout = computeGanttLayout([
      ganttItem({ taskId: "tsk_a", startedAt: 0, finishedAt: 10_000 }),
      ganttItem({ taskId: "tsk_b", startedAt: 5000, finishedAt: 15_000 }),
    ]);
    expect(layout.hasLegacyOverlapOnly).toBe(true);
  });

  it("does not flag overlapping tasks with batch lineage", () => {
    const layout = computeGanttLayout([
      ganttItem({ taskId: "tsk_a", startedAt: 0, finishedAt: 10_000, batchId: "bat_1" }),
      ganttItem({ taskId: "tsk_b", startedAt: 5000, finishedAt: 15_000, batchId: "bat_1" }),
    ]);
    expect(layout.hasLegacyOverlapOnly).toBe(false);
  });

  it("does not flag non-overlapping tasks or a single task", () => {
    const sequential = computeGanttLayout([
      ganttItem({ taskId: "tsk_a", startedAt: 0, finishedAt: 5000 }),
      ganttItem({ taskId: "tsk_b", startedAt: 5000, finishedAt: 10_000 }),
    ]);
    expect(sequential.hasLegacyOverlapOnly).toBe(false);
    expect(computeGanttLayout([ganttItem({})]).hasLegacyOverlapOnly).toBe(false);
  });
});

function dagNode(overrides: Partial<DagInputNode>): DagInputNode {
  return {
    taskId: "tsk_1",
    label: "Task 1",
    role: "coder",
    status: "completed",
    ...overrides,
  };
}

describe("dag: dependency vs handoff edges and layering", () => {
  it("layers a dependency chain left-to-right with dependency edges", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a" }),
      dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a"] }),
      dagNode({ taskId: "tsk_c", dependsOnTaskIds: ["tsk_b"] }),
    ]);
    expect(layout.hasCycle).toBe(false);
    expect(layout.edgeCount).toBe(2);
    expect(layout.edges.map((edge) => edge.kind)).toEqual(["dependency", "dependency"]);
    expect(layout.nodes.map((node) => node.layer)).toEqual([0, 1, 2]);
    const xs = layout.nodes.map((node) => node.x);
    expect(xs[1]).toBeGreaterThan(xs[0] ?? 0);
    expect(xs[2]).toBeGreaterThan(xs[1] ?? 0);
    for (const edge of layout.edges) expect(edge.path.startsWith("M ")).toBe(true);
  });

  it("keeps handoff edges distinct from dependency edges", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a" }),
      dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a"] }),
      dagNode({ taskId: "tsk_c", handoffFromTaskIds: ["tsk_b"] }),
    ]);
    expect(layout.edges).toMatchObject([
      { fromTaskId: "tsk_a", toTaskId: "tsk_b", kind: "dependency" },
      { fromTaskId: "tsk_b", toTaskId: "tsk_c", kind: "handoff" },
    ]);
  });

  it("puts diamond branches on one layer with distinct rows", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a" }),
      dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a"] }),
      dagNode({ taskId: "tsk_c", dependsOnTaskIds: ["tsk_a"] }),
      dagNode({ taskId: "tsk_d", dependsOnTaskIds: ["tsk_b", "tsk_c"] }),
    ]);
    const byId = new Map(layout.nodes.map((node) => [node.taskId, node]));
    expect(byId.get("tsk_d")?.layer).toBe(2);
    expect(byId.get("tsk_b")?.layer).toBe(1);
    expect(byId.get("tsk_c")?.layer).toBe(1);
    expect(byId.get("tsk_b")?.y).not.toBe(byId.get("tsk_c")?.y);
    expect(layout.height).toBeGreaterThan(0);
  });

  it("computes geometry from custom node sizes", () => {
    const layout = computeDagLayout(
      [dagNode({ taskId: "tsk_a" }), dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a"] })],
      { nodeWidth: 100, nodeHeight: 40, colGap: 20, rowGap: 10 },
    );
    expect(layout.width).toBe(220);
    expect(layout.height).toBe(40);
    expect(layout.nodes[1]).toMatchObject({ x: 120, y: 0, width: 100, height: 40 });
    expect(layout.edges[0]).toMatchObject({ x1: 100, x2: 120 });
  });
});

describe("dag: missing parents and cycle safety", () => {
  it("reports missing/pruned prerequisites without crashing or inventing nodes", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a" }),
      dagNode({
        taskId: "tsk_b",
        dependsOnTaskIds: ["tsk_gone"],
        handoffFromTaskIds: ["tsk_pruned"],
      }),
    ]);
    expect(layout.nodes.map((node) => node.taskId)).toEqual(["tsk_a", "tsk_b"]);
    expect(layout.edgeCount).toBe(0);
    expect(layout.missingTaskIds).toEqual(["tsk_gone", "tsk_pruned"]);
    expect(layout.missingReferences).toMatchObject([
      { missingTaskId: "tsk_gone", referencedByTaskId: "tsk_b", kind: "dependency" },
      { missingTaskId: "tsk_pruned", referencedByTaskId: "tsk_b", kind: "handoff" },
    ]);
    const child = layout.nodes[1];
    expect(child?.missingDependencies).toEqual(["tsk_gone"]);
    expect(child?.missingHandoffs).toEqual(["tsk_pruned"]);
  });

  it("terminates on a malformed cycle and flags hasCycle", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a", dependsOnTaskIds: ["tsk_c"] }),
      dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a"] }),
      dagNode({ taskId: "tsk_c", dependsOnTaskIds: ["tsk_b"] }),
    ]);
    expect(layout.hasCycle).toBe(true);
    expect(layout.nodes).toHaveLength(3);
    expect(layout.edgeCount).toBe(3);
    const slots = new Set(layout.nodes.map((node) => `${node.layer}:${node.row}`));
    expect(slots.size).toBe(3);
    for (const node of layout.nodes) {
      expect(Number.isFinite(node.x)).toBe(true);
      expect(Number.isFinite(node.y)).toBe(true);
    }
  });

  it("flags a self-loop as a cycle without drawing it, and dedupes repeat refs", () => {
    const layout = computeDagLayout([
      dagNode({ taskId: "tsk_a", dependsOnTaskIds: ["tsk_a", "tsk_a"] }),
    ]);
    expect(layout.hasCycle).toBe(true);
    expect(layout.edgeCount).toBe(0);

    const deduped = computeDagLayout([
      dagNode({ taskId: "tsk_a" }),
      dagNode({ taskId: "tsk_b", dependsOnTaskIds: ["tsk_a", "tsk_a"] }),
    ]);
    expect(deduped.edgeCount).toBe(1);
    expect(deduped.hasCycle).toBe(false);
  });

  it("handles zero nodes cleanly", () => {
    expect(computeDagLayout([])).toEqual({
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
      hasCycle: false,
      edgeCount: 0,
      missingReferences: [],
      missingTaskIds: [],
    });
  });
});
