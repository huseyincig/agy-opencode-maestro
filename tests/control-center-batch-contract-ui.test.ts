import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import {
  buildBatchHistoryCards,
  filterBatchManifests,
  manifestItemNodeId,
  mergeManifestDagNodes,
  resolveManifestDagSelection,
} from "../src/control-center/ui/viewmodel/batches.js";
import { buildTasksViewModel } from "../src/control-center/ui/viewmodel/tasks.js";
import { normalizeTaskDetail } from "../src/control-center/ui/detail.js";
import type {
  ControlCenterSnapshot,
  SnapshotBatchManifest,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";

const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let TasksScreen: any;
let DagView: any;
let SummaryPanel: any;
let ContractSummary: any;

beforeAll(async () => {
  TasksScreen = (await import(spec("../src/control-center/ui/screens/Tasks.js"))).TasksScreen;
  DagView = (await import(spec("../src/control-center/ui/components/DagView.js"))).DagView;
  SummaryPanel = (await import(spec("../src/control-center/ui/screens/TaskDetailTabs.js"))).SummaryPanel;
  ContractSummary = (await import(spec("../src/control-center/ui/components/ContractSummary.js"))).ContractSummary;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const NOW = 1_700_000_000_000;
const XSS = "<script>alert(1)</script>";

function manifest(overrides: Partial<SnapshotBatchManifest> = {}): SnapshotBatchManifest {
  return {
    version: 1,
    batchId: "bat_wave2",
    workspaceId: "ws-a",
    instanceId: "inst-a",
    createdAt: NOW - 30_000,
    updatedAt: NOW - 5_000,
    finishedAt: NOW - 5_000,
    status: "partial_failure",
    plannedWaves: [["a"], ["b", "c"]],
    items: [
      {
        itemId: "a", role: "explorer", dependsOn: [], wave: 1,
        taskId: "tsk_done", status: "completed", modelUsed: "mock/m1",
        durationMs: 4_000, taskAvailable: true,
      },
      {
        itemId: "b", role: "coder", dependsOn: ["a"], wave: 2,
        taskId: "tsk_pruned", status: "failed", modelUsed: "mock/m2",
        durationMs: 2_500, errorCategory: "provider_error",
        errorExcerpt: `boom ${XSS}`, taskAvailable: false,
      },
      {
        itemId: "c", role: "writer", dependsOn: ["b"], wave: 2,
        taskId: null, status: "skipped", modelUsed: null,
        durationMs: null, errorExcerpt: "prerequisite b failed", taskAvailable: false,
      },
    ],
    ...overrides,
  };
}

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_done", workspaceId: "ws-a", instanceId: "inst-a", role: "explorer", baseRole: "explorer",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 4_000, queueMs: 500, executionMs: 3_500,
    dependencyWaitMs: 0, toolCount: 2,
    tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 15 },
    costUsd: null, costProvenance: "unknown", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: null,
    acceptance: "unobservable", filesChangedCount: 0, source: "persisted",
    batchId: "bat_wave2", batchWave: 1,
    ...overrides,
  };
}

function snapshot(tasks: SnapshotTaskSummary[], batches: SnapshotBatchManifest[]): ControlCenterSnapshot {
  return {
    seq: 1, asOf: NOW,
    workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, batches, liveTasks: [], leases: [],
    attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1 },
    counts: {
      totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1,
      attention: 0, hotCount: tasks.length, coldCount: 0,
    },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW },
  };
}

describe("batch manifest view-model and filtering", () => {
  it("filters manifests by ws, instance, batch and range, and projects honest counts/items", () => {
    const m = manifest();
    const other = manifest({ batchId: "bat_other", workspaceId: "ws-b", instanceId: "inst-b" });
    const snap = snapshot([], [m, other]);
    expect(filterBatchManifests(snap.batches, snap, {}).map((x) => x.batchId)).toEqual(["bat_wave2", "bat_other"]);
    expect(filterBatchManifests(snap.batches, snap, { ws: "ws-a" }).map((x) => x.batchId)).toEqual(["bat_wave2"]);
    expect(filterBatchManifests(snap.batches, snap, { instance: "inst-b" }).map((x) => x.batchId)).toEqual(["bat_other"]);
    expect(filterBatchManifests(snap.batches, snap, { batch: "bat_wave2" }).map((x) => x.batchId)).toEqual(["bat_wave2"]);
    expect(filterBatchManifests(snap.batches, snap, { range: "1h" })).toHaveLength(2);
    const old = manifest({ batchId: "bat_old", createdAt: NOW - 90_000_000, updatedAt: NOW - 90_000_000, finishedAt: NOW - 90_000_000 });
    expect(filterBatchManifests([old], snap, { range: "1h" })).toEqual([]);

    const cards = buildBatchHistoryCards(snap.batches, snap, { batch: "bat_wave2" });
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.batchId).toBe("bat_wave2");
    expect(card.status).toBe("partial_failure");
    expect(card.createdAt).toBe(m.createdAt);
    expect(card.finishedAt).toBe(m.finishedAt);
    expect(card.plannedWaves).toEqual([["a"], ["b", "c"]]);
    expect(card.counts).toEqual({ completed: 1, failed: 1, skipped: 1, running: 0, planned: 0 });
    expect(card.items[1]).toMatchObject({
      itemId: "b", role: "coder", dependsOn: ["a"], wave: 2, taskId: "tsk_pruned",
      taskAvailable: false, status: "failed", modelUsed: "mock/m2", durationMs: 2_500,
      errorCategory: "provider_error",
    });
    expect(card.items[1]?.errorExcerpt).toContain(XSS);
    expect(buildTasksViewModel(snap, { batch: "bat_wave2" }).batchManifests).toHaveLength(1);
  });
});

describe("TasksScreen persisted batch manifest history", () => {
  it("renders all planned items, including skipped and pruned children, even when tasks[] is empty", () => {
    const snap = snapshot([], [manifest()]);
    const html = render(h(TasksScreen, { snapshot: snap, scope: { batch: "bat_wave2" }, onSelectTask: noop }));
    expect(html).toContain("Batch Manifest");
    expect(html).toContain("bat_wave2");
    expect(html).toContain("partial_failure");
    expect(html).toContain("1 completed · 1 failed · 1 skipped");
    expect(html).toContain("tsk_done");
    expect(html).toContain(">tsk_done</button>");
    expect(html).toContain("tsk_pruned");
    expect(html).toContain("Pruned");
    expect(html).not.toMatch(/<button[^>]*>tsk_pruned<\/button>/);
    expect(html).toContain("Not launched");
    expect(html).toContain("prerequisite b failed");
    expect(html).toContain("provider_error");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toContain(XSS);
    expect(html).not.toContain("No tasks yet");
    expect(html).not.toContain("No tasks match this filter combination");
  });

  it("shows batch history when all task records are pruned and scope.batch is set", () => {
    const snap = snapshot([], [manifest()]);
    const html = render(h(TasksScreen, { snapshot: snap, scope: { batch: "bat_wave2" }, onSelectTask: noop }));
    expect(html).toContain("Batch Manifest");
    expect(html).toContain("2 waves");
    expect(html).not.toContain("No tasks yet");
  });
});

describe("mergeManifestDagNodes keeps planned edges for skipped and pruned items", () => {
  it("adds manifest-only nodes with honest statuses and real dependsOn edges", () => {
    const m = manifest({
      items: [
        ...manifest().items,
        {
          itemId: "d", role: "sentinel", dependsOn: ["a"], wave: 2,
          taskId: null, status: "failed", errorCategory: "preflight",
          errorExcerpt: "invalid dependency", taskAvailable: false,
        },
      ],
    });
    const existing = [{
      taskId: "tsk_done", label: "tsk_done", role: "explorer", status: "completed",
      batchId: "bat_wave2", batchWave: 1, dependsOnTaskIds: [] as string[],
    }];
    const nodes = mergeManifestDagNodes(existing, [m]);
    const byId = new Map(nodes.map((n) => [n.taskId, n]));
    expect(byId.has("tsk_done")).toBe(true);
    const prunedId = manifestItemNodeId("bat_wave2", "b");
    const skippedId = manifestItemNodeId("bat_wave2", "c");
    const failedId = manifestItemNodeId("bat_wave2", "d");
    expect(byId.get(prunedId)).toMatchObject({ status: "pruned", batchId: "bat_wave2", batchWave: 2 });
    expect(byId.get(prunedId)?.dependsOnTaskIds).toEqual(["tsk_done"]);
    expect(byId.get(skippedId)).toMatchObject({ status: "skipped" });
    expect(byId.get(skippedId)?.dependsOnTaskIds).toEqual([prunedId]);
    expect(byId.get(failedId)).toMatchObject({ status: "failed" });
    expect(byId.get(failedId)?.dependsOnTaskIds).toEqual(["tsk_done"]);

    expect(resolveManifestDagSelection("tsk_done", [m])).toBe("tsk_done");
    expect(resolveManifestDagSelection(prunedId, [m])).toBeNull();
    expect(resolveManifestDagSelection(skippedId, [m])).toBeNull();
    expect(resolveManifestDagSelection(failedId, [m])).toBeNull();
  });

  it("renders manifest-only nodes and dependency edges through DagView", () => {
    const m = manifest();
    const nodes = mergeManifestDagNodes([], [m]);
    const html = render(h(DagView, { nodes, onSelect: noop }));
    expect(html).toContain("cc-dag-edge-dep");
    expect(html).toContain("Pruned");
    expect(html).toContain("Not launched");
    expect(html).toContain("skipped");
  });
});

describe("Output contract display", () => {
  it("normalizes structured.contract from the task detail payload", () => {
    const ok = normalizeTaskDetail({
      taskId: "tsk_c1", role: "coder", status: "completed",
      structured: { contract: { ok: true, data: { answer: "yes" } }, verification: { ok: true } },
    });
    expect(ok.contract).toEqual({ ok: true, data: { answer: "yes" } });
    const bad = normalizeTaskDetail({
      taskId: "tsk_c2", role: "coder", status: "failed",
      structured: { contract: { ok: false, errors: [{ path: "$.items[0].name", message: "must be string" }] } },
    });
    expect(bad.contract).toEqual({ ok: false, errors: [{ path: "$.items[0].name", message: "must be string" }] });
  });

  it("renders passed contract with escaped pretty JSON in collapsible details", () => {
    const contract = { ok: true, data: { answer: XSS, nested: { count: 2 } } };
    const html = render(h(ContractSummary, { contract }));
    expect(html).toContain("cc-badge-ok");
    expect(html).toContain("Output contract passed");
    expect(html).toContain("<details");
    expect(html).toContain("cc-details");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toContain(XSS);
    expect(html).toContain("&quot;nested&quot;");
    expect(render(h(ContractSummary, { contract: null }))).toBe("");
    expect(render(h(ContractSummary, { contract: undefined }))).toBe("");
  });

  it("renders failed contract with exact path errors and XSS escaping", () => {
    const contract = {
      ok: false,
      errors: [
        { path: "$.items[0].name", message: `must be string ${XSS}` },
        { path: "$", message: "missing required field" },
      ],
    };
    const html = render(h(ContractSummary, { contract }));
    expect(html).toContain("cc-badge-error");
    expect(html).toContain("Output contract failed");
    expect(html).toContain("$.items[0].name");
    expect(html).toContain("$");
    expect(html).toContain("missing required field");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toContain(XSS);
  });

  it("wires ContractSummary into SummaryPanel beside verification", () => {
    const detail: any = {
      taskId: "tsk_c", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW - 1_000,
      verification: { ok: true, commands: ["npm test"] },
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      tokenPresence: { reported: ["input"], omitted: [] },
      costUsd: null, costProvenance: "unknown",
      contract: { ok: false, errors: [{ path: "$.x", message: `bad ${XSS}` }] },
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop }));
    expect(html).toContain("Verified");
    expect(html).toContain("Output contract failed");
    expect(html).toContain("$.x");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toContain(XSS);

    const passed = render(h(SummaryPanel, {
      task: { ...detail, contract: { ok: true, data: { ok: true } } },
      onSelectTask: noop,
    }));
    expect(passed).toContain("Output contract passed");
  });
});
