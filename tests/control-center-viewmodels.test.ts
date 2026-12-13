import { describe, expect, it } from "vitest";
import { applySnapshotDelta, createControlCenterStore } from "../src/control-center/ui/store.js";
import { buildOverviewViewModel } from "../src/control-center/ui/viewmodel/overview.js";
import { buildReadOnlyCommandHints, buildTasksViewModel } from "../src/control-center/ui/viewmodel/tasks.js";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { buildSystemViewModel } from "../src/control-center/ui/viewmodel/system.js";
import type {
  ControlCenterSnapshot,
  ModelPerformanceRow,
  PerformanceReport,
  SnapshotDelta,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";

const NOW = 1_700_000_000_000;
function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: { ok: true, verifiedByToolEvents: true, commands: ["npm test"] },
    integrationState: "unintegrated", acceptance: "unobservable", filesChangedCount: 1, source: "persisted",
    ...overrides,
  };
}
function snapshot(overrides: Partial<ControlCenterSnapshot> = {}): ControlCenterSnapshot {
  const tasks = overrides.tasks ?? [];
  return {
    seq: 1, asOf: NOW, workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.filter((t) => t.storageTier === "hot").length, coldCount: tasks.filter((t) => t.storageTier === "cold").length, totalRetained: tasks.length, indexBytes: 1234 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: 0, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW }, ...overrides,
  };
}
function delta(overrides: Partial<SnapshotDelta> = {}): SnapshotDelta {
  return {
    seq: 2, prevSeq: 1, asOf: NOW + 1, taskUpserts: [], tasksUpserted: [], upsertedTasks: [], taskRemovals: [],
    tasksRemoved: [], removedTaskIds: [], liveTaskUpserts: [], liveTasksUpserted: [], liveTaskRemovals: [],
    liveTasksRemoved: [], instanceUpserts: [], instancesUpserted: [], instanceRemovals: [], instancesRemoved: [],
    leaseUpserts: [], leasesUpserted: [], leaseRemovals: [], leasesRemoved: [], workspaceUpserts: [], workspacesUpserted: [],
    workspaceRemovals: [], attention: [], retentionStats: { hotCount: 0, coldCount: 0, totalRetained: 0, indexBytes: 0 },
    counts: { totalTasks: 0, liveTasks: 0, instances: 0, leases: 0, workspaces: 0, attention: 0, hotCount: 0, coldCount: 0 },
    changedTaskIds: [], changedInstanceIds: [], meta: { changedTasks: 0, changedLiveTasks: 0, changedInstances: 0, changedLeases: 0 },
    ...overrides,
  };
}
const noScore = (vm: unknown) => expect(JSON.stringify(vm)).not.toMatch(/"[^"]*score[^"]*":/i);

describe("store + applySnapshotDelta", () => {
  it("purely upserts/removes by id without mutating the input snapshot", () => {
    const base = snapshot({ tasks: [task({ taskId: "tsk_keep" }), task({ taskId: "tsk_drop" })] });
    const next = applySnapshotDelta(base, delta({
      seq: 2, taskUpserts: [task({ taskId: "tsk_keep", status: "running" }), task({ taskId: "tsk_new" })],
      tasksUpserted: [task({ taskId: "tsk_new" })], taskRemovals: ["tsk_drop"],
    }));
    expect(next.seq).toBe(2);
    expect(next.asOf).toBe(NOW + 1);
    expect(next.tasks.map((t) => t.taskId).sort()).toEqual(["tsk_keep", "tsk_new"]);
    expect(next.tasks.find((t) => t.taskId === "tsk_keep")?.status).toBe("running");
    expect(base.tasks.map((t) => t.taskId)).toEqual(["tsk_keep", "tsk_drop"]); // untouched
    expect(next.taskSummaries).toEqual(next.tasks);
  });
  it("holds reactive state and notifies subscribers on actions", () => {
    const store = createControlCenterStore();
    const seen: string[] = [];
    const unsub = store.subscribe((s) => seen.push(s.connectionState));
    expect(store.getState()).toMatchObject({ snapshot: null, connectionState: "offline", authState: "checking", theme: "auto" });
    store.setSnapshot(snapshot());
    store.setConnectionState("live");
    store.setAuthState("authenticated");
    store.setTheme("dark");
    store.setCapabilities({ readOnly: true, resolvedTier: 2 });
    expect(store.getState().theme).toBe("dark");
    expect(store.getState().capabilities?.resolvedTier).toBe(2);
    expect(seen).toContain("live");
    unsub();
    store.setConnectionState("stale");
    expect(seen.filter((s) => s === "stale")).toHaveLength(0);
  });
  it("applies in-sequence deltas and flags sequence gaps instead of corrupting state", () => {
    const store = createControlCenterStore();
    store.setSnapshot(snapshot({ tasks: [task({ taskId: "tsk_1" })] }));
    store.applyDelta(delta({ seq: 2, prevSeq: 1, taskUpserts: [task({ taskId: "tsk_2" })] }));
    expect(store.getState().snapshot?.tasks).toHaveLength(2);
    store.applyDelta(delta({ seq: 9, prevSeq: 5, taskUpserts: [task({ taskId: "tsk_3" })] }));
    expect(store.getState().snapshot?.tasks).toHaveLength(2);
    expect(store.getState().error).toMatch(/sequence gap/i);
  });
});

describe("overview viewmodel + G08 invariants", () => {
  const tasks = [
    task({ taskId: "tsk_run", status: "running", finishedAt: null, workspaceId: "ws-a" }),
    task({ taskId: "tsk_queue", status: "queued", finishedAt: null }),
    task({ taskId: "tsk_done", status: "completed", costUsd: 0, costProvenance: "measured" }),
    task({ taskId: "tsk_unknown", status: "completed", costUsd: null, costProvenance: "unknown", workspaceId: "ws-b", storageTier: "cold", startedAt: NOW - 90_000, finishedAt: NOW - 80_000 }),
    task({ taskId: "tsk_other", status: "completed", workspaceId: "ws-b", instanceId: "inst-b" }),
  ];
  const snap = snapshot({
    tasks,
    liveTasks: [{ taskId: "tsk_run", instanceId: "inst-a", workspaceId: "ws-a", role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running", phase: "running", startedAt: NOW - 10_000, lastEventAt: NOW, toolCount: null, reasoningChars: 1500, outputChars: null, stale: false, liveness: "alive" }],
    attention: [
      { taskId: "tsk_run", kind: "needs_input", label: "Needs input", priority: 1, rank: 2, workspaceId: "ws-a", instanceId: "inst-a", status: "running", at: NOW },
      { taskId: "tsk_run", kind: "needs_input", label: "dup", priority: 9, rank: 5, workspaceId: "ws-a", instanceId: "inst-a", status: "running", at: NOW },
      { taskId: "tsk_done", kind: "failed", label: "Failed", priority: 5, rank: 1, workspaceId: "ws-a", instanceId: "inst-a", status: "completed", at: NOW },
    ],
    attentionItems: [],
    retentionStats: { hotCount: 4, coldCount: 1, totalRetained: 5, indexBytes: 999 },
  });
  it("builds health strip, deduped attention (<=4) with hrefs, workers, completions with 4 milestones", () => {
    const vm = buildOverviewViewModel(snap, {});
    expect(vm.health).toMatchObject({ active: 2, queued: 1, attention: 2, totalRetained: 5, hot: 4, cold: 1 });
    expect(vm.attentionStack).toHaveLength(2);
    expect(vm.attentionStack[0]?.taskId).toBe("tsk_done");
    expect(vm.attentionStack[0]?.href).toContain("#/tasks/tsk_done");
    expect(vm.activeWorkers.map((w) => w.taskId)).toContain("tsk_run");
    expect(vm.activeWorkers.find((w) => w.taskId === "tsk_run")?.toolCountLabel).toBe("Not reported"); // missing != 0
    const done = vm.recentCompletions.find((c) => c.taskId === "tsk_done");
    expect(done?.costLabel).toBe("Measured $0.00");
    expect(vm.recentCompletions.find((c) => c.taskId === "tsk_unknown")?.costLabel).toBe("Subscription / Unknown");
    expect(done?.milestones.map((m) => m.key)).toEqual(["execution", "verification", "integration", "acceptance"]);
    expect(done?.milestones[3]).toMatchObject({ label: "Acceptance: Unobservable", observed: false });
    expect(done?.milestones[1]?.state).toBe("verified");
    expect(done?.milestones[2]?.state).toBe("unintegrated");
    noScore(vm);
  });
  it("scopes by ws/instance/range/q conjunctively", () => {
    expect(buildOverviewViewModel(snap, { ws: "ws-b" }).health.totalRetained).toBe(2);
    expect(buildOverviewViewModel(snap, { instance: "inst-b" }).recentCompletions.map((c) => c.taskId)).toEqual(["tsk_other"]);
    expect(buildOverviewViewModel(snap, { q: "MOCK" }).health.totalTasks).toBe(5);
    expect(buildOverviewViewModel(snap, { q: "no-such-thing" }).isEmpty).toBe(true);
    expect(buildOverviewViewModel(snap, { range: "1h" }).health.totalTasks).toBe(5);
    expect(buildOverviewViewModel(snap, { range: "1m" }).health.totalTasks).toBe(4); // tsk_unknown started 90s ago excluded via finish time
  });
  it("handles null snapshot as empty, never fabricating zeros as known", () => {
    const vm = buildOverviewViewModel(null, {});
    expect(vm.isEmpty).toBe(true);
    expect(vm.health.totalRetained).toBe(0);
  });
});

describe("tasks viewmodel", () => {
  const snap = snapshot({
    tasks: [
      task({ taskId: "tsk_b1", batchId: "bat_1", batchWave: 0, status: "completed" }),
      task({ taskId: "tsk_b2", batchId: "bat_1", batchWave: 1, dependsOnTaskIds: ["tsk_b1"], handoffFromTaskIds: ["tsk_b1"], status: "running", finishedAt: null }),
      task({ taskId: "tsk_legacy", executionStartedAt: null, queueMs: null, durationMs: null, turnGeneration: 1001, turnGenerationLegacy: true, tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null }, tokenPresence: { reported: [], omitted: ["reasoning"] }, costUsd: null, costProvenance: undefined }),
      task({ taskId: "tsk_zero", durationMs: 0, queueMs: 0, executionMs: 0 }),
    ],
  });
  it("sorts, groups by batchId, marks legacy Gantt rows, and emits DAG nodes", () => {
    const vm = buildTasksViewModel(snap, {});
    expect(vm.total).toBe(4);
    expect(vm.groups.find((g) => g.batchId === "bat_1")?.count).toBe(2);
    expect(vm.groups.find((g) => g.batchId === "bat_1")?.waves).toEqual([0, 1]);
    const legacy = vm.ganttItems.find((g) => g.taskId === "tsk_legacy");
    expect(legacy?.isLegacyPreG02).toBe(true);
    expect(legacy?.executionStartedAt).toBeUndefined();
    expect(vm.ganttItems.find((g) => g.taskId === "tsk_b1")?.isLegacyPreG02).toBe(false);
    expect(vm.hasLegacyPreG02).toBe(true);
    expect(vm.dagNodes.find((n) => n.taskId === "tsk_b2")).toMatchObject({ dependsOnTaskIds: ["tsk_b1"], handoffFromTaskIds: ["tsk_b1"] });
    noScore(vm);
  });
  it("keeps missing distinct from genuine zero and applies reasoning/cost caveats", () => {
    const vm = buildTasksViewModel(snap, {});
    const legacy = vm.rows.find((r) => r.taskId === "tsk_legacy");
    expect(legacy?.durationLabel).toBe("Not reported");
    expect(legacy?.queueMs).toBeNull();
    expect(legacy?.reasoningLabel).toBe("Not reported");
    expect(legacy?.costLabel).toBe("Subscription / Unknown");
    expect(legacy?.turnGenerationLegacy).toBe(true);
    const zero = vm.rows.find((r) => r.taskId === "tsk_zero");
    expect(zero?.durationLabel).toBe("0 ms");
    expect(zero?.queueLabel).toBe("0 ms");
    expect(zero?.reasoningLabel).toContain("provider accounting unknown");
  });
  it("respects scope filters", () => {
    expect(buildTasksViewModel(snap, { q: "tsk_b2" }).tasks.map((t) => t.taskId)).toEqual(["tsk_b2"]);
    expect(buildTasksViewModel(null, {}).isEmpty).toBe(true);
  });
});

describe("read-only command hints", () => {
  const tools = (hints: ReturnType<typeof buildReadOnlyCommandHints>) => hints.map((h) => h.tool);
  it("offers steer/cancel only for active, needs_input, or unintegrated tasks", () => {
    expect(tools(buildReadOnlyCommandHints({ taskId: "tsk_1", status: "running" }))).toContain("aom_steer_task");
    expect(tools(buildReadOnlyCommandHints({ taskId: "tsk_1", status: "needs_input" }))).toContain("aom_steer_task");
    expect(tools(buildReadOnlyCommandHints({ taskId: "tsk_1", status: "completed", integrationState: "unintegrated" }))).toContain("aom_cancel_task");
    const clean = buildReadOnlyCommandHints({ taskId: "tsk_1", status: "completed", integrationState: "integrated" });
    expect(tools(clean)).toEqual(["aom_task_status", "aom_task_logs"]);
    expect(buildReadOnlyCommandHints({ taskId: "tsk_1", status: "failed" }).map((h) => h.tool)).not.toContain("aom_steer_task");
  });
  it("marks every hint read-only/copyable and never executable in the UI; cancel never force-cleans", () => {
    const hints = buildReadOnlyCommandHints({ taskId: "tsk_1", status: "running" });
    for (const hint of hints) {
      expect(hint.readOnly).toBe(true);
      expect(hint.executesInControlCenter).toBe(false);
      expect(hint.command).toContain("tsk_1");
    }
    expect(hints.find((h) => h.tool === "aom_cancel_task")?.command).not.toContain("forceCleanupWorktree");
    expect(hints.find((h) => h.tool === "aom_cancel_task")?.command).not.toContain("cleanupWorktree");
  });
});

function metricStats() { return { known: 3, total: 4, sampleDenominator: "3/4", p50: 100, p95: null, max: 200, mean: 150 }; }
function costAgg(measured: number, zero: number, unknown: number, totalUsd: number | null) {
  return { measuredCount: measured, measuredZeroCount: zero, unknownCount: unknown, totalKnown: measured, total: measured + unknown, sampleDenominator: `${measured}/${measured + unknown}`, measuredTotalUsd: totalUsd };
}
function modelRow(model: string, overrides: Partial<ModelPerformanceRow> = {}): ModelPerformanceRow {
  return {
    model, taskCount: 4, known: 3, total: 4, sampleDenominator: "3/4", statusCounts: { completed: 3, failed: 1 },
    completedCount: 3, failedCount: 1, timedOutCount: 0, cancelledCount: 0, needsInputCount: 0,
    queueMs: metricStats(), executionMs: metricStats(), durationMs: metricStats(), dependencyWaitMs: metricStats(),
    fallbackCount: 1, fallbackKnown: 4, fallbackRatio: 0.25, cost: costAgg(1, 1, 3, 0),
    verification: { okCount: 2, verifiedByToolEventsCount: 1, known: 4, total: 4, sampleDenominator: "4/4" },
    integration: { known: 2, total: 4, sampleDenominator: "2/4", states: { unintegrated: 2 } },
    acceptance: "unobservable", errorCategories: { provider_error: 1 }, ...overrides,
  };
}
function performanceReport(): PerformanceReport {
  const fields = {
    input: { field: "input" as const, knownCount: 4, omittedCount: 0, missingCount: 0, totalCount: 4, sampleDenominator: "4/4", total: 400, reportedZeroCount: 0 },
    output: { field: "output" as const, knownCount: 4, omittedCount: 0, missingCount: 0, totalCount: 4, sampleDenominator: "4/4", total: 40, reportedZeroCount: 0 },
    reasoning: { field: "reasoning" as const, knownCount: 4, omittedCount: 0, missingCount: 0, totalCount: 4, sampleDenominator: "4/4", total: 0, reportedZeroCount: 4 },
    cacheRead: { field: "cacheRead" as const, knownCount: 4, omittedCount: 0, missingCount: 0, totalCount: 4, sampleDenominator: "4/4", total: 1200, reportedZeroCount: 0 },
    cacheWrite: { field: "cacheWrite" as const, knownCount: 0, omittedCount: 4, missingCount: 0, totalCount: 4, sampleDenominator: "0/4", total: null, reportedZeroCount: 0 },
  };
  const tokens = {
    totalTasks: 4,
    fields,
    input: fields.input, output: fields.output, reasoning: fields.reasoning, cacheRead: fields.cacheRead, cacheWrite: fields.cacheWrite,
    reasoningZeroCount: 4, reasoningOmittedCount: 0, reasoningZeroLabel: null, cacheHitRatePercent: 75, cacheHitPercent: 75,
    cacheEligibleCount: 4, cacheSampleDenominator: "4/4", cost: costAgg(2, 2, 2, 0),
  };
  const skills = {
    totalTasks: 4,
    stages: {
      requested: { stage: "requested" as const, knownCount: 4, totalCount: 4, sampleDenominator: "4/4", taskCount: 2, assignmentCount: 3, distinctSkills: 2 },
      injected: { stage: "injected" as const, knownCount: 3, totalCount: 4, sampleDenominator: "3/4", taskCount: 1, assignmentCount: 1, distinctSkills: 1 },
      recommended: { stage: "recommended" as const, knownCount: 4, totalCount: 4, sampleDenominator: "4/4", taskCount: 2, assignmentCount: 2, distinctSkills: 2 },
      used: { stage: "used" as const, knownCount: 0, totalCount: 4, sampleDenominator: "0/4", taskCount: 0, assignmentCount: 0, distinctSkills: 0 },
    },
    funnel: [], rows: [{ skill: "skill-a", requestedCount: 2, injectedCount: 1, recommendedCount: 2, usedCount: 0, injectedFromRequested: 0.5, recommendedFromRequested: null, usedFromRequested: null, usedFromInjected: null }],
    perSkill: [], conversions: { injectedTaskRatio: null, recommendedTaskRatio: null, usedTaskRatio: null, usedFromRequested: null, usedFromInjected: null },
  };
  return {
    asOf: NOW, generatedAt: NOW, rangeMs: null, totalTasks: 4, sampleSize: 4, totalCount: 4,
    models: [modelRow("mock/m1"), modelRow("mock/m2", { cost: costAgg(0, 0, 4, null) })], byModel: [],
    roles: [{ ...modelRow("mock/m1"), role: "coder", baseRole: "coder" }], byRole: [],
    skills: skills as never, skillsFunnel: skills as never, tokens: tokens as never, tokensCache: tokens as never, cache: tokens as never,
    errorCategories: [{ category: "provider_error", count: 1, known: 4, total: 4, sampleDenominator: "4/4", percent: 25, boundaryViolationCount: 0 }], errors: [],
    errorSummary: { totalErrors: 1, boundaryViolationCount: 0, knownCategoryCount: 4, totalCount: 4, sampleDenominator: "4/4" },
    timing: { queueMs: metricStats(), executionMs: metricStats(), durationMs: metricStats(), dependencyWaitMs: metricStats() },
    acceptance: "unobservable",
  };
}

describe("performance viewmodel", () => {
  const doctor = { opencodeGoAccounts: [{ id: "cred_1", label: "Work", active: true, healthy: true, bottleneckPercent: 42, value: "SECRET-VALUE", apiKey: "SECRET-KEY" }] };
  it("transforms models/roles/skills/tokens with G08 denominators and caveats", () => {
    const vm = buildPerformanceViewModel(performanceReport(), doctor);
    expect(vm.available).toBe(true);
    expect(vm.models[0]?.costLabel).toBe("Measured $0.00"); // measured zero != unknown
    expect(vm.models[1]?.costLabel).toBe("Subscription / Unknown");
    expect(vm.models[0]?.queue.p95Label).toBe("Not reported"); // missing != 0
    expect(vm.models[0]?.sampleDenominator).toBe("3/4");
    expect(vm.models[0]?.acceptance).toBe("unobservable");
    expect(vm.roles[0]).toMatchObject({ role: "coder", acceptance: "unobservable" });
    expect(vm.skillStages.map((s) => s.stage)).toEqual(["requested", "injected", "recommended", "used"]);
    expect(vm.skillStages[1]?.sampleDenominator).toBe("3/4");
    expect(vm.skillFunnel[0]?.recommendedFromRequestedLabel).toBe("Not reported");
    expect(vm.tokens.find((t) => t.field === "cacheWrite")?.totalLabel).toBe("Not reported");
    expect(vm.reasoningLabel).toContain("provider accounting unknown"); // reasoning === 0 caveat
    expect(vm.cacheHitRatePercent).toBe(75); // strictly from reported cacheRead/input
    expect(vm.cacheHitLabel).toBe("75%");
    expect(vm.costLabel).toBe("Measured $0.00");
    expect(vm.accounts[0]).toMatchObject({ id: "cred_1", label: "Work", bottleneckLabel: "42%" });
    expect(JSON.stringify(vm)).not.toContain("SECRET-VALUE");
    expect(JSON.stringify(vm)).not.toContain("SECRET-KEY");
    noScore(vm);
  });
  it("renders a null report/doctor as Not reported everywhere, inventing no zeros or scores", () => {
    const vm = buildPerformanceViewModel(null, null);
    expect(vm.available).toBe(false);
    expect(vm.totalTasksLabel).toBe("Not reported");
    expect(vm.models).toEqual([]);
    expect(vm.skillStages.map((s) => s.knownLabel)).toEqual(["Not reported", "Not reported", "Not reported", "Not reported"]);
    expect(vm.cacheHitLabel).toBe("Not reported");
    expect(vm.costLabel).toBe("Subscription / Unknown");
    expect(vm.accounts).toEqual([]);
    noScore(vm);
  });
});

describe("recovery viewmodel", () => {
  const snap = snapshot({
    tasks: [
      task({ taskId: "tsk_f1", status: "failed", errorCategory: "provider_error", error: "boom" }),
      task({ taskId: "tsk_f1", status: "failed", errorCategory: "provider_error", error: "dup entry" }),
      task({ taskId: "tsk_f2", status: "timed_out", errorCategory: "provider_error", boundaryViolation: true }),
      task({ taskId: "tsk_f3", status: "failed", errorCategory: null }),
      task({ taskId: "tsk_ok", status: "completed", verification: null, integrationState: "integrated" }),
      task({ taskId: "tsk_unint", status: "completed", integrationState: "unintegrated" }),
      task({ taskId: "tsk_rec", status: "failed", errorCategory: "interrupted", needsReconciliation: true }),
    ],
    leases: [
      { taskId: "tsk_f1", workspaceId: "ws-a", ownerPid: 123, ownerInstanceId: "inst-a", acquiredAt: NOW - 1000, reconciling: false, stale: false, writeScope: ["src/**"] },
      { taskId: "tsk_rec", workspaceId: "ws-a", ownerPid: null, ownerInstanceId: "inst-a", acquiredAt: NOW - 2000, reconciling: true, stale: false, writeScope: [] },
      { taskId: "tsk_old", workspaceId: "ws-b", ownerPid: 999, ownerInstanceId: "inst-b", acquiredAt: NOW - 3000, reconciling: false, stale: true, writeScope: [] },
    ],
  });
  it("clusters failures by category deduped per taskId", () => {
    const vm = buildRecoveryViewModel(snap, {});
    const cluster = vm.failureClusters.find((c) => c.errorCategory === "provider_error");
    expect(cluster?.count).toBe(2);
    expect(cluster?.taskIds).toEqual(["tsk_f1", "tsk_f2"]);
    expect(cluster?.boundaryViolationCount).toBe(1);
    expect(vm.failureClusters.map((c) => c.errorCategory)).toContain("unknown");
    expect(vm.needsReconciliationCount).toBe(1);
    noScore(vm);
  });
  it("projects leases into active/reconciling/stale and audits worktrees across 4 milestones", () => {
    const vm = buildRecoveryViewModel(snap, {});
    expect(vm.leaseGroups.active.map((l) => l.taskId)).toEqual(["tsk_f1"]);
    expect(vm.leaseGroups.reconciling.map((l) => l.taskId)).toEqual(["tsk_rec"]);
    expect(vm.leaseGroups.stale.map((l) => l.taskId)).toEqual(["tsk_old"]);
    expect(vm.reconcilingLeases[0]?.ownerPidLabel).toBe("Not reported");
    const item = vm.worktreeAudit.find((w) => w.taskId === "tsk_unint");
    expect(item?.milestones.map((m) => m.key)).toEqual(["execution", "verification", "integration", "acceptance"]);
    expect(item?.integrationMilestone.state).toBe("unintegrated");
    expect(item?.acceptanceMilestone.state).toBe("unobservable");
    expect(vm.unintegratedCount).toBeGreaterThanOrEqual(1);
    expect(buildRecoveryViewModel(snap, { instance: "inst-b" }).leaseGroups.stale).toHaveLength(1);
    expect(buildRecoveryViewModel(null, {}).isEmpty).toBe(true);
  });
});

describe("system viewmodel", () => {
  const doctor = {
    ok: true, serviceHealthy: true, rolesReady: false, version: "0.3.5", opencodeVersion: null, v2Compatible: null,
    modelCount: 1, models: [{ id: "mock/m1", providerID: "mock", modelID: "m1", supportsTools: true, apiKey: "SECRET" }],
    modelCatalogStale: true, warmingUp: false, warnings: ["careful"], capabilities: { resolvedTier: 1 },
    opencodeGoAccounts: [{ id: "cred_9", label: "Main", active: true, healthy: false, bottleneckPercent: null, value: "SECRET-VALUE" }],
  };
  const config = {
    roles: [{ role: "coder", baseRole: "coder", isCustom: false, model: "mock/m1", fallbacks: ["mock/fb"], defaultSkills: ["impl"], hasInstructions: true, instructionsChars: 42, instructions: "SECRET-INSTRUCTIONS" }],
    warnings: ["cfg warn"],
  };
  const snap = snapshot({
    instances: [{ instanceId: "inst-a", pid: 4242, pidStartTime: "start", pidReuse: "verified", alive: true, liveness: "alive", stale: false, updatedAt: NOW, ageMs: 500, tasks: [], taskCount: 2, runtime: { globalSlots: { active: 1, limit: 4, waiting: 0 }, activeCooldowns: [] } }],
    retentionStats: { hotCount: 7, coldCount: 3, totalRetained: 10, indexBytes: 2048 },
  });
  it("projects doctor/catalog/accounts/roles/instances/retention/tier safely", () => {
    const vm = buildSystemViewModel(snap, doctor, config, { readOnly: true, resolvedTier: 2 });
    expect(vm.doctor).toMatchObject({ okLabel: "Yes", rolesReadyLabel: "No", opencodeVersionLabel: "Not reported", v2CompatibleLabel: "Not reported", modelCatalogStale: true });
    expect(vm.modelCatalog.readinessState).toBe("stale");
    expect(vm.modelCatalog.models[0]).toMatchObject({ id: "mock/m1", supportsToolsLabel: "Yes" });
    expect(vm.accounts[0]?.bottleneckLabel).toBe("Not reported");
    expect(vm.roles[0]).toMatchObject({ role: "coder", hasInstructions: true, instructionsChars: 42 });
    expect(vm.roles[0]?.instructionsBadge).toBe("Instructions set (42 chars)");
    expect(vm.instances[0]).toMatchObject({ instanceId: "inst-a", pidLabel: "4242", aliveLabel: "Yes", taskCount: 2 });
    expect(vm.retention).toMatchObject({ hot: 7, cold: 3, totalRetained: 10, indexBytes: 2048 });
    expect(vm.nativeTierLabel).toBe("Tier 2 Standalone Durable"); // capabilities win over doctor tier
    expect(vm.warnings).toContain("cfg warn");
    const serialized = JSON.stringify(vm);
    expect(serialized).not.toContain("SECRET-INSTRUCTIONS");
    expect(serialized).not.toContain("SECRET-VALUE");
    expect(serialized).not.toContain('"apiKey"');
    noScore(vm);
  });
  it("maps native tiers 1/3 and unknown, and handles null inputs", () => {
    expect(buildSystemViewModel(null, null, null, { resolvedTier: 1 }).nativeTierLabel).toBe("Tier 1 Verified Service");
    expect(buildSystemViewModel(null, null, null, { resolvedTier: 3 }).nativeTierLabel).toBe("Tier 3 Disk-Only");
    const vm = buildSystemViewModel(null, null, null, null);
    expect(vm.nativeTierLabel).toBe("Not reported");
    expect(vm.doctor.okLabel).toBe("Not reported");
    expect(vm.modelCatalog.readinessState).toBe("unknown");
    expect(vm.retention.indexBytesLabel).toBe("Not reported");
    expect(vm.roles).toEqual([]);
  });
});
