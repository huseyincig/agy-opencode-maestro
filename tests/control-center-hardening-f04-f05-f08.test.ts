import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { computePerformanceReport } from "../src/control-center/metrics/aggregate.js";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import { scopeCutoffMs, taskMatchesScope } from "../src/control-center/ui/viewmodel/overview.js";
import { buildTasksViewModel } from "../src/control-center/ui/viewmodel/tasks.js";
import { applyExportScopeFilter } from "../src/control-center/export/json.js";
import { buildHash, parseHash } from "../src/control-center/ui/router.js";
import type { ControlCenterSnapshot, SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";

// .tsx screens load through non-literal specifiers (same pattern as
// control-center-ui-render.test.ts) so the server tsconfig never pulls JSX
// in, while Vitest still executes the real component code.
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };
let selectedTaskSignature: any, TaskDetailScreen: any, PerformanceScreen: any, TasksScreen: any;
let nativeContextUsageDisplay: any, NativeUsageSummary: any, NativePanel: any, TasksLink: any;
beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  const detail = await load("../src/control-center/ui/screens/TaskDetail.js");
  selectedTaskSignature = detail.selectedTaskSignature;
  TaskDetailScreen = detail.TaskDetailScreen;
  const tabs = await load("../src/control-center/ui/screens/TaskDetailTabs.js");
  nativeContextUsageDisplay = tabs.nativeContextUsageDisplay;
  NativeUsageSummary = tabs.NativeUsageSummary;
  NativePanel = tabs.NativePanel;
  TasksLink = (await load("../src/control-center/ui/components/Links.js")).TasksLink;
  PerformanceScreen = (await load("../src/control-center/ui/screens/Performance.js")).PerformanceScreen;
  TasksScreen = (await load("../src/control-center/ui/screens/Tasks.js")).TasksScreen;
});
const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const NOW = 1_700_000_000_000;
const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "running", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: null, durationMs: null, queueMs: 1_000, executionMs: null,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: null, costProvenance: "unknown", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: null,
    integrationState: "unintegrated", acceptance: "unobservable", filesChangedCount: 1, source: "persisted",
    attempts: [{ seq: 0, model: "mock/m1", status: "running", durationMs: null }],
    sessionId: "ses_1", livePhase: "running",
    ...overrides,
  };
}
function snapshot(tasks: SnapshotTaskSummary[], liveTasks: ControlCenterSnapshot["liveTasks"] = []): ControlCenterSnapshot {
  return {
    seq: 1, asOf: NOW, workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: liveTasks.length, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks, leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1234 },
    counts: { totalTasks: tasks.length, liveTasks: liveTasks.length, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW },
  };
}
const liveFor = (t: SnapshotTaskSummary): ControlCenterSnapshot["liveTasks"][number] => ({
  taskId: t.taskId, instanceId: "inst-a", workspaceId: "ws-a", role: "coder", baseRole: "coder",
  modelUsed: t.modelUsed, status: t.status, phase: t.livePhase ?? t.status, startedAt: t.startedAt,
  lastEventAt: t.updatedAt ?? NOW, toolCount: t.toolCount, reasoningChars: null, outputChars: null,
  pendingQuestion: t.pendingQuestion ?? null, stale: false, liveness: "alive",
});

describe("F04 selectedTaskSignature", () => {
  it("changes on running -> completed, added attempt, and session rotation", () => {
    const running = task();
    const completed = task({
      status: "completed", finishedAt: NOW - 1_000, updatedAt: NOW - 1_000, costUsd: 0, costProvenance: "measured",
      verification: { ok: true, commands: ["npm test"] }, integrationState: "integrated",
    });
    expect(selectedTaskSignature(snapshot([running]), "tsk_1")).not.toBe(selectedTaskSignature(snapshot([completed]), "tsk_1"));
    const withAttempt = task({ attempts: [...(running.attempts ?? []), { seq: 1, model: "mock/m1", status: "completed", durationMs: 5 }] });
    expect(selectedTaskSignature(snapshot([withAttempt]), "tsk_1")).not.toBe(selectedTaskSignature(snapshot([running]), "tsk_1"));
    expect(selectedTaskSignature(snapshot([task({ sessionId: "ses_2" })]), "tsk_1"))
      .not.toBe(selectedTaskSignature(snapshot([running]), "tsk_1"));
  });
  it("changes on live-only fields (phase, toolCount, pending question) and error/cost", () => {
    const base = selectedTaskSignature(snapshot([task()], [liveFor(task())]), "tsk_1");
    const phase = task({ livePhase: "streaming_output" });
    expect(selectedTaskSignature(snapshot([phase], [liveFor(phase)]), "tsk_1")).not.toBe(base);
    const tools = task({ toolCount: 9 });
    expect(selectedTaskSignature(snapshot([tools], [liveFor(tools)]), "tsk_1")).not.toBe(base);
    expect(selectedTaskSignature(snapshot([task({ pendingQuestion: "which file?" })]), "tsk_1")).not.toBe(base);
    expect(selectedTaskSignature(snapshot([task({ error: "boom" })]), "tsk_1")).not.toBe(base);
    expect(selectedTaskSignature(snapshot([task({ costUsd: 1.5, costProvenance: "measured" })]), "tsk_1")).not.toBe(base);
  });
  it("is invariant when only unrelated tasks, seq, or asOf change", () => {
    const mine = task();
    const otherV1 = task({ taskId: "tsk_other", status: "running", toolCount: 1 });
    const otherV2 = task({ taskId: "tsk_other", status: "failed", toolCount: 42, error: "x", updatedAt: NOW });
    const s1 = snapshot([mine, otherV1], [liveFor(otherV1)]);
    expect(selectedTaskSignature(s1, "tsk_1")).toBe(selectedTaskSignature(snapshot([mine, otherV2], [liveFor(otherV2)]), "tsk_1"));
    expect(selectedTaskSignature({ ...s1, seq: 99, asOf: NOW + 60_000 }, "tsk_1")).toBe(selectedTaskSignature(s1, "tsk_1"));
    expect(selectedTaskSignature(snapshot([mine]), "tsk_1")).toBe(selectedTaskSignature(s1, "tsk_1"));
  });
  it("returns null for a missing task or null snapshot, and a string for a live-only task", () => {
    expect(selectedTaskSignature(null, "tsk_1")).toBeNull();
    expect(selectedTaskSignature(snapshot([task()]), "tsk_absent")).toBeNull();
    const liveOnly = liveFor(task({ taskId: "tsk_live" }));
    expect(typeof selectedTaskSignature(snapshot([], [liveOnly]), "tsk_live")).toBe("string");
  });
  it("TaskDetailScreen paints the loading skeleton initially and uses abort+seq signature refresh", () => {
    const html = render(h(TaskDetailScreen, {
      taskId: "tsk_1", tab: undefined, snapshot: snapshot([task()]), scope: {},
      onChangeTab: noop, onSelectTask: noop, onBack: noop, onOpenCollab: noop,
    }));
    expect(html).toContain("tsk_1");
    expect(html).toContain("Loading task detail");
    const source = src("control-center/ui/screens/TaskDetail.tsx");
    expect(source).toContain("export function selectedTaskSignature");
    expect(source).toContain("new AbortController()");
    expect(source).toContain("signal: controller.signal");
    expect(source).toContain("requestSeq");
    expect(source).toContain("props.taskId, signature");
    // Background refresh must not blank the page: clearing/loading happen once (task-change branch only).
    expect(source.match(/setDetail\(null\)/g)).toHaveLength(1);
    expect(source.match(/setLoading\(true\)/g)).toHaveLength(1);
  });
});

describe("F05 NativePanel context usage (ContextUsageProjection)", () => {
  const valid = { sessionId: "ses_x", source: "service", tier: 1, windowUsed: 40762, windowLimit: 200000, usageRatio: 0.2038, tokens: { input: 40762, output: null, cacheRead: null, cacheWrite: null } };
  it("renders real windowUsed/windowLimit and percentage from usageRatio", () => {
    const d = nativeContextUsageDisplay(valid);
    expect(d).toMatchObject({ windowUsed: 40762, windowLimit: 200000, usageRatio: 0.2038, percentLabel: "20.4%", degraded: false });
    expect(d.windowLabel).toContain("40762 / 200000");
    expect(d.windowLabel).toContain("20.4%");
    const html = render(h(NativeUsageSummary, { usage: valid }));
    expect(html).toContain("40762"); expect(html).toContain("200000"); expect(html).toContain("20.4%");
    expect(html).not.toContain("NaN");
  });
  it("renders Limit unknown / Not reported (never NaN) when windowLimit is 0 and ratio is null", () => {
    const d = nativeContextUsageDisplay({ windowUsed: 40762, windowLimit: 0, usageRatio: null });
    expect(d.windowLimit).toBe(0);
    expect(d.usageRatio).toBeNull();
    expect(d.percentLabel).toBe("Not reported");
    expect(d.limitLabel).toBe("Limit unknown");
    expect(d.windowLabel).toContain("40762 / Limit unknown");
    const html = render(h(NativeUsageSummary, { usage: { windowUsed: 40762, windowLimit: 0, usageRatio: null } }));
    expect(html).toContain("Limit unknown"); expect(html).toContain("Not reported"); expect(html).not.toContain("NaN");
  });
  it("renders an honest degraded/unavailable state with reason", () => {
    const usage = { degraded: true, reason: "native_unavailable", windowLimit: null, windowUsed: null, usageRatio: null };
    const d = nativeContextUsageDisplay(usage);
    expect(d).toMatchObject({ degraded: true, reason: "native_unavailable", windowLimit: null, windowUsed: null, usageRatio: null, percentLabel: "Not reported" });
    expect(d.windowLabel).toBe("Not reported / Limit unknown");
    const html = render(h(NativeUsageSummary, { usage }));
    expect(html).toContain("unavailable/degraded");
    expect(html).toContain("native_unavailable");
    expect(html).toContain("Not reported"); expect(html).toContain("Limit unknown"); expect(html).not.toContain("NaN");
  });
  it("tolerates nested window fallback and empty/garbage payloads without NaN", () => {
    const nested = nativeContextUsageDisplay({ window: { limit: 1000, used: 250 } });
    expect(nested.windowLimit).toBe(1000); expect(nested.windowUsed).toBe(250);
    for (const raw of [null, undefined, {}, { windowLimit: "x", usageRatio: Number.NaN }]) {
      const d = nativeContextUsageDisplay(raw);
      expect(d.windowLabel).toBe("Not reported / Limit unknown");
      expect(d.percentLabel).toBe("Not reported");
      expect(JSON.stringify(d)).not.toContain("NaN");
    }
    expect(render(h(NativePanel, { taskId: "tsk_1", sessionId: null }))).toContain("No native session");
  });
});

describe("F08 attempt-level model metrics", () => {
  const fallbackTask = task({
    taskId: "tsk_fallback", status: "completed", finishedAt: NOW - 1_000, modelUsed: "mock/a", actualModelUsed: "mock/b",
    costUsd: 1.23, costProvenance: "measured", durationMs: 400,
    tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: null, total: 1100 },
    attempts: [
      { seq: 0, model: "mock/a", status: "failed", durationMs: 100, errorCategory: "provider_error" },
      { seq: 1, model: "mock/b", status: "completed", durationMs: 300, retryOfSeq: 0 },
    ],
  });
  it("attributes attempts per exact model without double-counting final-model task totals", () => {
    const report = computePerformanceReport([fallbackTask], { nowMs: NOW });
    expect(report.models).toHaveLength(1);
    expect(report.models[0]).toMatchObject({ model: "mock/b", taskCount: 1, completedCount: 1, multiModelTaskCount: 1 });
    expect(report.tokens.fields.input.total).toBe(1000); // counted once, under the final model only
    const a = report.attemptModels?.find((r) => r.model === "mock/a");
    const b = report.attemptModels?.find((r) => r.model === "mock/b");
    expect(a).toMatchObject({ attemptCount: 1, taskCount: 1, failedCount: 1, completedCount: 0, timedOutCount: 0, skippedCount: 0, durationMsTotal: 100, durationP50Ms: 100, sampleDenominator: "1/2" });
    expect(b).toMatchObject({ attemptCount: 1, taskCount: 1, completedCount: 1, failedCount: 0, durationMsTotal: 300, durationP50Ms: 300, sampleDenominator: "1/2" });
    expect(a && "tokens" in a).toBe(false); expect(a && "cost" in a).toBe(false); // no invented splits
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.models[0]?.multiModelTaskCount).toBe(1);
    expect(vm.models[0]?.multiModelCaveatLabel).toContain("includes cumulative usage from prior fallback attempts on 1 task(s)");
    expect(vm.attemptModels.find((r) => r.model === "mock/a")).toMatchObject({ attemptCount: 1, failedCount: 1, durationMsTotalLabel: "100 ms" });
  });
  it("keeps same-model credential retries single-model (multiModelTaskCount 0)", () => {
    const retryTask = task({
      taskId: "tsk_retry", status: "completed", modelUsed: "go/m", actualModelUsed: "go/m",
      attempts: [
        { seq: 0, model: "go/m", credentialLabel: "cred-a", status: "failed", durationMs: 100 },
        { seq: 1, model: "go/m", credentialLabel: "cred-b", status: "skipped", durationMs: null, retryOfSeq: 0 },
        { seq: 2, model: "go/m", credentialLabel: "cred-b", status: "completed", durationMs: 300, retryOfSeq: 1 },
      ],
    });
    const report = computePerformanceReport([retryTask], { nowMs: NOW });
    expect(report.models[0]).toMatchObject({ model: "go/m", taskCount: 1, multiModelTaskCount: 0 });
    expect(report.attemptModels).toHaveLength(1);
    expect(report.attemptModels?.[0]).toMatchObject({
      model: "go/m", attemptCount: 3, taskCount: 1, completedCount: 1, failedCount: 1, skippedCount: 1,
      durationMsTotal: 400, durationP50Ms: 200, sampleDenominator: "3/3",
    });
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.models[0]?.multiModelCaveatLabel).toBeNull();
  });
});

describe("F08 #variant drill-down links", () => {
  const highDone = task({
    taskId: "tsk_high_done", status: "completed", modelUsed: "mock/m#high", actualModelUsed: "mock/m#high", finishedAt: NOW - 1_000,
    attempts: [{ seq: 0, model: "mock/m#high", status: "completed", durationMs: 10 }],
  });
  const highFailed = task({
    taskId: "tsk_high_failed", status: "failed", modelUsed: "mock/m#high", actualModelUsed: "mock/m#high", finishedAt: NOW - 1_000,
    attempts: [{ seq: 0, model: "mock/m#high", status: "failed", durationMs: 10 }],
  });
  const maxDone = task({
    taskId: "tsk_max_done", status: "completed", modelUsed: "mock/m#max", actualModelUsed: "mock/m#max", finishedAt: NOW - 1_000,
    attempts: [{ seq: 0, model: "mock/m#max", status: "completed", durationMs: 20 }],
  });
  const all = [highDone, highFailed, maxDone];
  const hrefOf = (html: string): string => (html.match(/href="([^"]+)"/)?.[1] ?? "").replaceAll("&amp;", "&");
  const scope = { ws: "ws-a", instance: "inst-a", range: "1h" };

  it("keeps #high and #max separate in performance rows and attempt rows", () => {
    const report = computePerformanceReport(all, { nowMs: NOW });
    expect(report.models.map((r) => r.model)).toEqual(["mock/m#high", "mock/m#max"]);
    expect(report.models.find((r) => r.model === "mock/m#high")).toMatchObject({ taskCount: 2, completedCount: 1, failedCount: 1 });
    expect(report.models.find((r) => r.model === "mock/m#max")).toMatchObject({ taskCount: 1, completedCount: 1 });
    expect(report.attemptModels?.map((r) => r.model)).toEqual(["mock/m#high", "mock/m#max"]);
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.models.map((r) => r.model)).toEqual(["mock/m#high", "mock/m#max"]);
    expect(vm.attemptModels.map((r) => r.model)).toEqual(["mock/m#high", "mock/m#max"]);
  });
  it("preserves the exact #variant (and ws/instance/range) in Done/Failed drill-down hrefs matching exactly", () => {
    const report = computePerformanceReport(all, { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, null);
    const snap = snapshot(all);
    for (const [model, status, expected] of [
      ["mock/m#high", "completed", ["tsk_high_done"]],
      ["mock/m#high", "failed", ["tsk_high_failed"]],
      ["mock/m#max", "completed", ["tsk_max_done"]],
    ] as const) {
      const row = vm.models.find((r) => r.model === model);
      expect(row?.model).toBe(model);
      const html = render(h(TasksLink, { scope, patch: { model: row!.model, status } }, "open"));
      const href = hrefOf(html);
      expect(href).toContain(`model=${encodeURIComponent(model).replace("%23", "%23")}`);
      expect(href).toContain(`status=${status}`);
      expect(href).toContain("ws=ws-a"); expect(href).toContain("instance=inst-a"); expect(href).toContain("range=1h");
      const parsed = parseHash(href);
      expect(parsed.scope.model).toBe(model);
      expect(parsed.scope.status).toBe(status);
      const cutoff = scopeCutoffMs(snap, parsed.scope);
      expect(all.filter((t) => taskMatchesScope(t, parsed.scope, cutoff)).map((t) => t.taskId)).toEqual(expected);
    }
  });
  it("Performance screen wiring keeps exact model, both labelled tables, and no variant stripping", () => {
    const source = src("control-center/ui/screens/Performance.tsx");
    expect(source).not.toContain('.split("#")');
    expect(source).toContain("Models (by final task model)");
    expect(source).toContain("Model attempts (recorded attempt ledger)");
    expect(source).toContain("patch={{ model: row.model, status: \"completed\" }}");
    expect(source).toContain("patch={{ model: row.model, status: \"failed\" }}");
    expect(source).toContain("includes cumulative usage from prior fallback attempts on");
    expect(source).toContain("vm.attemptModels.length > 0");
    expect(render(h(PerformanceScreen, { snapshot: snapshot(all), scope: {}, onSelectTask: noop }))).toContain("Loading performance report");
  });
});

describe("R02 attempt performance drill-down (recorded attempt ledger)", () => {
  const A_HIGH = "mock/a#high";
  const A_MAX = "mock/a#max";
  const B_MED = "mock/b#medium";
  // T1: final model B#medium (completed); attempt 1 A#high failed, attempt 2 B completed.
  const t1 = task({
    taskId: "tsk_r02_t1", status: "completed", finishedAt: NOW - 1_000, updatedAt: NOW - 1_000,
    modelUsed: B_MED, actualModelUsed: B_MED, durationMs: 400, costUsd: 1.23, costProvenance: "measured",
    attempts: [
      { seq: 0, model: A_HIGH, status: "failed", durationMs: 100 },
      { seq: 1, model: B_MED, status: "completed", durationMs: 300 },
    ],
  });
  // T2: final model A#high (failed); attempt 1 A#high completed, attempt 2 A#high failed.
  const t2 = task({
    taskId: "tsk_r02_t2", status: "failed", finishedAt: NOW - 1_000, updatedAt: NOW - 1_000,
    modelUsed: A_HIGH, actualModelUsed: A_HIGH, durationMs: 200,
    attempts: [
      { seq: 0, model: A_HIGH, status: "completed", durationMs: 100 },
      { seq: 1, model: A_HIGH, status: "failed", durationMs: 100 },
    ],
  });
  const tTimeout = task({
    taskId: "tsk_r02_timeout", status: "timed_out", finishedAt: NOW - 1_000, updatedAt: NOW - 1_000,
    modelUsed: A_HIGH, actualModelUsed: A_HIGH,
    attempts: [{ seq: 0, model: A_HIGH, status: "timed_out", durationMs: 100 }],
  });
  const idsFor = (list: SnapshotTaskSummary[], scope: Parameters<typeof taskMatchesScope>[1]): string[] => {
    const snap = snapshot(list);
    const cutoff = scopeCutoffMs(snap, scope);
    return list.filter((t) => taskMatchesScope(t, scope, cutoff)).map((t) => t.taskId);
  };
  const vmIds = (list: SnapshotTaskSummary[], scope: Parameters<typeof buildTasksViewModel>[1]): string[] =>
    buildTasksViewModel(snapshot(list), scope).rows.map((r) => r.taskId);
  const hrefOf = (html: string): string => (html.match(/href="([^"]+)"/)?.[1] ?? "").replaceAll("&amp;", "&");

  it("R02-1: task failing on A and completing on B appears under A's attempt-model drill-down, not A's final-task model group", () => {
    expect(idsFor([t1], { attemptModel: A_HIGH })).toEqual(["tsk_r02_t1"]);
    expect(idsFor([t1], { attemptModel: A_HIGH, attemptStatus: "failed" })).toEqual(["tsk_r02_t1"]);
    expect(idsFor([t1], { model: A_HIGH })).toEqual([]);
    expect(idsFor([t1], { model: B_MED })).toEqual(["tsk_r02_t1"]);
    expect([...vmIds([t1, t2], { attemptModel: A_HIGH })].sort()).toEqual(["tsk_r02_t1", "tsk_r02_t2"]);
    expect(vmIds([t1, t2], { model: A_HIGH })).toEqual(["tsk_r02_t2"]); // final-task group only
    const report = computePerformanceReport([t1], { nowMs: NOW });
    expect(report.models.map((r) => r.model)).toEqual([B_MED]);
    expect(report.attemptModels?.find((r) => r.model === A_HIGH)).toMatchObject({ attemptCount: 1, taskCount: 1, failedCount: 1 });
  });

  it("R02-2: earlier completed A attempt matches attemptModel=A&attemptStatus=completed even when the final task failed or completed on another model", () => {
    expect(idsFor([t2], { attemptModel: A_HIGH, attemptStatus: "completed" })).toEqual(["tsk_r02_t2"]);
    expect(idsFor([t2], { status: "completed" })).toEqual([]); // final-task status would miss T2
    const doneOnOther = task({
      taskId: "tsk_r02_done_other", status: "completed", finishedAt: NOW - 1_000,
      modelUsed: B_MED, actualModelUsed: B_MED,
      attempts: [
        { seq: 0, model: A_HIGH, status: "completed", durationMs: 50 },
        { seq: 1, model: B_MED, status: "completed", durationMs: 50 },
      ],
    });
    expect(idsFor([doneOnOther], { attemptModel: A_HIGH, attemptStatus: "completed" })).toEqual(["tsk_r02_done_other"]);
    expect(idsFor([doneOnOther], { model: A_HIGH })).toEqual([]);
    const vm = buildTasksViewModel(snapshot([t2, doneOnOther]), { attemptModel: A_HIGH, attemptStatus: "completed" });
    expect([...vm.rows.map((r) => r.taskId)].sort()).toEqual(["tsk_r02_done_other", "tsk_r02_t2"]);
    expect(vm.hasAttemptFilter).toBe(true);
    expect(vm.attemptModel).toBe(A_HIGH);
    expect(vm.attemptStatus).toBe("completed");
    expect(vm.attemptFilterLabel).toContain(`attemptModel=${A_HIGH}`);
    expect(vm.attemptFilterLabel).toContain("attemptStatus=completed");
    expect(vm.distinctTaskCount).toBe(2);
  });

  it("R02-3: task with A/failed and B/completed does NOT match attemptModel=A&attemptStatus=completed (same attempt record)", () => {
    expect(idsFor([t1], { attemptModel: A_HIGH, attemptStatus: "completed" })).toEqual([]);
    expect(idsFor([t1], { attemptModel: B_MED, attemptStatus: "failed" })).toEqual([]);
    expect(idsFor([t1], { attemptModel: B_MED, attemptStatus: "completed" })).toEqual(["tsk_r02_t1"]);
    expect(idsFor([t1], { attemptModel: A_HIGH, attemptStatus: "failed" })).toEqual(["tsk_r02_t1"]);
    const vm = buildTasksViewModel(snapshot([t1]), { attemptModel: A_HIGH, attemptStatus: "completed" });
    expect(vm.rows).toEqual([]);
    expect(vm.distinctTaskCount).toBe(0);
    expect(vm.hasAttemptFilter).toBe(true);
  });

  it("R02-4: failed and timed_out remain strictly distinct in attempt drill-down links and filtering", () => {
    const list = [t1, t2, tTimeout];
    expect([...idsFor(list, { attemptModel: A_HIGH, attemptStatus: "failed" })].sort()).toEqual(["tsk_r02_t1", "tsk_r02_t2"]);
    expect(idsFor(list, { attemptModel: A_HIGH, attemptStatus: "timed_out" })).toEqual(["tsk_r02_timeout"]);
    expect(idsFor([tTimeout], { attemptModel: A_HIGH, attemptStatus: "failed" })).toEqual([]);
    expect(idsFor([t2], { attemptModel: A_HIGH, attemptStatus: "timed_out" })).toEqual([]);
    // Contrast: the final-task status=failed aggregation still folds timed_out in.
    expect([...idsFor(list, { status: "failed" })].sort()).toEqual(["tsk_r02_t2", "tsk_r02_timeout"]);
    const report = computePerformanceReport(list, { nowMs: NOW });
    expect(report.attemptModels?.find((r) => r.model === A_HIGH)).toMatchObject({ failedCount: 2, timedOutCount: 1, completedCount: 1 });
    const source = src("control-center/ui/screens/Performance.tsx");
    expect(source).toContain('patch={{ attemptModel: row.model, attemptStatus: "failed", model: undefined, status: undefined }}');
    expect(source).toContain('patch={{ attemptModel: row.model, attemptStatus: "timed_out", model: undefined, status: undefined }}');
    expect(source).toContain('patch={{ attemptModel: row.model, attemptStatus: "completed", model: undefined, status: undefined }}');
    expect(source).toContain('patch={{ attemptModel: row.model, attemptStatus: "skipped", model: undefined, status: undefined }}');
    expect(render(h(PerformanceScreen, { snapshot: snapshot(list), scope: {}, onSelectTask: noop }))).toContain("Loading performance report");
  });

  it("R02-5: #high and #max stay distinct through URL/hash round-trip; multiple matching attempts yield one distinct task (attempt count 2)", () => {
    const multi = task({
      taskId: "tsk_r02_multi", status: "completed", finishedAt: NOW - 1_000, updatedAt: NOW - 1_000,
      modelUsed: A_HIGH, actualModelUsed: A_HIGH,
      attempts: [
        { seq: 0, model: A_HIGH, status: "completed", durationMs: 10 },
        { seq: 1, model: A_HIGH, status: "completed", durationMs: 20 },
      ],
    });
    const maxTask = task({
      taskId: "tsk_r02_max", status: "completed", finishedAt: NOW - 1_000,
      modelUsed: A_MAX, actualModelUsed: A_MAX,
      attempts: [{ seq: 0, model: A_MAX, status: "completed", durationMs: 10 }],
    });
    const vm = buildTasksViewModel(snapshot([multi]), { attemptModel: A_HIGH, attemptStatus: "completed" });
    expect(vm.rows.map((r) => r.taskId)).toEqual(["tsk_r02_multi"]);
    expect(vm.distinctTaskCount).toBe(1);
    expect(vm.total).toBe(1);
    const report = computePerformanceReport([multi], { nowMs: NOW });
    expect(report.attemptModels?.find((r) => r.model === A_HIGH)).toMatchObject({ attemptCount: 2, taskCount: 1, completedCount: 2 });
    expect(idsFor([multi, maxTask], { attemptModel: A_HIGH })).toEqual(["tsk_r02_multi"]);
    expect(idsFor([multi, maxTask], { attemptModel: A_MAX })).toEqual(["tsk_r02_max"]);
    for (const [model, variant] of [[A_HIGH, "%23high"], [A_MAX, "%23max"]] as const) {
      const hash = buildHash({ section: "tasks", scope: { ws: "ws-a", attemptModel: model, attemptStatus: "completed" } });
      expect(hash).toContain(variant);
      const parsed = parseHash(hash);
      expect(parsed.section).toBe("tasks");
      expect(parsed.scope.attemptModel).toBe(model);
      expect(parsed.scope.attemptStatus).toBe("completed");
      expect(parsed.scope.ws).toBe("ws-a");
    }
    expect(parseHash(buildHash({ section: "tasks", scope: { attemptModel: A_HIGH } })).scope.attemptModel).not.toBe(A_MAX);
  });

  it("R02-6: ws/instance/range survive link creation and route round-trip; applyExportScopeFilter applies identical attempt semantics", () => {
    const scope = { ws: "ws-a", instance: "inst-a", range: "1h" };
    const html = render(h(TasksLink, { scope, patch: { attemptModel: A_HIGH, attemptStatus: "completed", model: undefined, status: undefined } }, "open"));
    const href = hrefOf(html);
    const parsed = parseHash(href);
    expect(parsed.scope).toMatchObject({ ws: "ws-a", instance: "inst-a", range: "1h", attemptModel: A_HIGH, attemptStatus: "completed" });
    expect(parsed.scope.model).toBeUndefined();
    expect(parsed.scope.status).toBeUndefined();
    expect(idsFor([t1, t2], parsed.scope)).toEqual(["tsk_r02_t2"]);
    // Export parity for the current view.
    const exported = applyExportScopeFilter(snapshot([t1, t2, tTimeout]) as unknown, { ws: "ws-a", attemptModel: A_HIGH, attemptStatus: "completed" }) as any;
    expect((exported.tasks as any[]).map((t) => t.taskId)).toEqual(["tsk_r02_t2"]);
    expect([...(exported.tasks as any[]).map((t) => t.taskId)].sort()).toEqual(idsFor([t1, t2, tTimeout], { ws: "ws-a", attemptModel: A_HIGH, attemptStatus: "completed" }).sort());
    const exportedFailed = applyExportScopeFilter(snapshot([t1, t2, tTimeout]) as unknown, { attemptModel: A_HIGH, attemptStatus: "failed" }) as any;
    expect([...(exportedFailed.tasks as any[]).map((t) => t.taskId)].sort()).toEqual(["tsk_r02_t1", "tsk_r02_t2"]);
    const exportedTimedOut = applyExportScopeFilter(snapshot([t1, t2, tTimeout]) as unknown, { attemptModel: A_HIGH, attemptStatus: "timed_out" }) as any;
    expect((exportedTimedOut.tasks as any[]).map((t) => t.taskId)).toEqual(["tsk_r02_timeout"]);
    // Tasks screen: distinct attempt-filter pill/banner + clear preserves ws/instance/range.
    const screenHtml = render(h(TasksScreen, { snapshot: snapshot([t1, t2]), scope: { ...scope, attemptModel: A_HIGH, attemptStatus: "completed" }, onSelectTask: noop })).replaceAll("&amp;", "&");
    expect(screenHtml).toContain("attemptModel=");
    expect(screenHtml).toContain("attemptStatus=completed");
    expect(screenHtml).toContain("Clear attempt filter");
    expect(screenHtml).toContain("1 distinct tasks shown");
    expect(screenHtml).toContain("tsk_r02_t2");
    expect(screenHtml).not.toContain("tsk_r02_t1");
    const clearHref = screenHtml.match(/href="([^"]+)"[^>]*>Clear attempt filter/)?.[1] ?? "";
    expect(clearHref).toContain("ws=ws-a");
    expect(clearHref).toContain("instance=inst-a");
    expect(clearHref).toContain("range=1h");
    expect(clearHref).not.toContain("attemptModel");
    expect(clearHref).not.toContain("attemptStatus");
    const drawerSource = src("control-center/ui/components/Drawers.tsx");
    expect(drawerSource).toContain('params.set("attemptModel", props.scope.attemptModel)');
    expect(drawerSource).toContain('params.set("attemptStatus", props.scope.attemptStatus)');
  });

  it("R02-7: legacy tasks without an attempt ledger get no fabricated attempt memberships; final-task links, totals and caveats unchanged", () => {
    const legacyUndefined = task({ taskId: "tsk_r02_legacy", status: "completed", finishedAt: NOW - 1_000, modelUsed: A_HIGH, actualModelUsed: A_HIGH, attempts: undefined });
    const legacyEmpty = task({ taskId: "tsk_r02_legacy_empty", status: "completed", finishedAt: NOW - 1_000, modelUsed: A_HIGH, actualModelUsed: A_HIGH, attempts: [] });
    for (const legacy of [legacyUndefined, legacyEmpty]) {
      expect(idsFor([legacy], { attemptModel: A_HIGH })).toEqual([]);
      expect(idsFor([legacy], { attemptModel: A_HIGH, attemptStatus: "completed" })).toEqual([]);
      expect(idsFor([legacy], { attemptStatus: "completed" })).toEqual([]);
      expect(idsFor([legacy], { model: A_HIGH })).toEqual([legacy.taskId]);
      expect(idsFor([legacy], { status: "completed" })).toEqual([legacy.taskId]);
    }
    expect(vmIds([legacyUndefined, legacyEmpty], { attemptModel: A_HIGH })).toEqual([]);
    const exportedLegacy = applyExportScopeFilter(snapshot([legacyUndefined, legacyEmpty]) as unknown, { attemptModel: A_HIGH }) as any;
    expect(exportedLegacy.tasks).toEqual([]);
    // Final-model totals + cumulative fallback caveat are untouched.
    const report = computePerformanceReport([t1], { nowMs: NOW });
    expect(report.models[0]).toMatchObject({ model: B_MED, taskCount: 1, completedCount: 1, multiModelTaskCount: 1 });
    expect(report.tokens.fields.input.total).toBe(100); // counted once, under the final model only
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.models[0]?.multiModelCaveatLabel).toContain("includes cumulative usage from prior fallback attempts on 1 task(s)");
    const source = src("control-center/ui/screens/Performance.tsx");
    expect(source).toContain("Models (by final task model)");
    expect(source).toContain("Model attempts (recorded attempt ledger)");
    expect(source).toContain("Distinct tasks");
    expect(source).toContain("Attempts counts every recorded attempt");
    expect(source).toContain('patch={{ attemptModel: row.model, attemptStatus: undefined, model: undefined, status: undefined }}');
    expect(source).toContain('patch={{ model: row.model, status: "completed" }}'); // final-task table unchanged
    expect(source).toContain('patch={{ model: row.model, status: "failed" }}');
    expect(source).toContain("includes cumulative usage from prior fallback attempts on");
    expect(source).not.toContain('.split("#")');
  });
});

describe("hardening source invariants", () => {
  it("modified src files stay free of console.log, innerHTML sinks, and variant stripping in Performance", () => {
    for (const rel of [
      "control-center/ui/screens/TaskDetail.tsx", "control-center/ui/screens/TaskDetailTabs.tsx",
      "control-center/metrics/aggregate.ts", "control-center/snapshot/types.ts",
      "control-center/ui/viewmodel/performance.ts", "control-center/ui/screens/Performance.tsx",
    ]) {
      const text = src(rel);
      expect(text, rel).not.toContain("console.log");
      expect(text, rel).not.toContain("dangerouslySetInnerHTML");
      expect(text, rel).not.toContain(".innerHTML");
      expect(text.split("\n").length, rel).toBeLessThanOrEqual(500);
    }
  });
});
