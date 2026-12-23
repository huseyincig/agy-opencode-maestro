import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { computePerformanceReport } from "../src/control-center/metrics/aggregate.js";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { buildSystemViewModel } from "../src/control-center/ui/viewmodel/system.js";
import { formatShortDate } from "../src/control-center/ui/format.js";
import type { ControlCenterSnapshot, SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";

const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let PerformanceReportView: any;
let firstFailedTask: any;
let RecoveryContent: any;
let SystemSummaryGrid: any;

beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  const performance = await load("../src/control-center/ui/screens/Performance.js");
  PerformanceReportView = performance.PerformanceReportView;
  firstFailedTask = performance.firstFailedTask;
  RecoveryContent = (await load("../src/control-center/ui/screens/Recovery.js")).RecoveryContent;
  SystemSummaryGrid = (await load("../src/control-center/ui/screens/System.js")).SystemSummaryGrid;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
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
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1234 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW },
    ...overrides,
  };
}

describe("Wave 2 D3 performance modernization", () => {
  it("formats p50 and metric durations humanly while preserving G08 missing != 0", () => {
    const report = computePerformanceReport(
      [
        task({ taskId: "tsk_long", durationMs: 142_380, queueMs: 850, finishedAt: NOW - 1_000 }),
        task({ taskId: "tsk_missing", durationMs: null, queueMs: null, finishedAt: NOW - 2_000 }),
      ],
      { nowMs: NOW },
    );
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.models[0]?.duration.p50Label).toBe("2m 22s");
    expect(vm.models[0]?.queue.p50Label).toBe("850 ms");
    const noReport = buildPerformanceViewModel(null, null);
    expect(noReport.models).toEqual([]);
  });

  it("formats missing and small durations explicitly for metric rows", () => {
    const report = computePerformanceReport(
      [task({ taskId: "tsk_only", durationMs: 142_380, queueMs: 850, executionMs: null, finishedAt: NOW - 1_000 })],
      { nowMs: NOW },
    );
    const vm = buildPerformanceViewModel(report, null);
    const row = vm.models[0]!;
    expect(row.duration.p50Label).toBe("2m 22s");
    expect(row.queue.p50Label).toBe("850 ms");
    expect(row.execution.p95Label).toBe("Not reported");
  });

  it("hides the Cost column when no task has measured cost and shows it when measured cost exists", () => {
    const unknownReport = computePerformanceReport(
      [task({ taskId: "tsk_unknown", costUsd: null, costProvenance: "unknown" })],
      { nowMs: NOW },
    );
    const unknownVm = buildPerformanceViewModel(unknownReport, null);
    expect(unknownVm.costMeasuredCount).toBe(0);
    const unknownHtml = render(
      h(PerformanceReportView, { vm: unknownVm, snapshot: snapshot({ tasks: [task({ taskId: "tsk_unknown", costUsd: null, costProvenance: "unknown" })] }), scope: {}, onSelectTask: noop }),
    );
    expect(unknownHtml).not.toContain("<th>Cost</th>");
    expect(unknownHtml).not.toContain('data-label="Cost"');
    expect(unknownHtml).toContain("Subscription / unbilled usage");

    const measuredReport = computePerformanceReport(
      [task({ taskId: "tsk_measured", costUsd: 1.25, costProvenance: "measured" })],
      { nowMs: NOW },
    );
    const measuredVm = buildPerformanceViewModel(measuredReport, null);
    expect(measuredVm.costMeasuredCount).toBe(1);
    const measuredHtml = render(
      h(PerformanceReportView, { vm: measuredVm, snapshot: snapshot({ tasks: [task({ taskId: "tsk_measured", costUsd: 1.25, costProvenance: "measured" })] }), scope: {}, onSelectTask: noop }),
    );
    expect(measuredHtml).toContain("<th>Cost</th>");
    expect(measuredHtml).toContain('data-label="Cost"');
    expect(measuredHtml).toContain("Measured $1.25");
  });

  it("renders Median (p50), Fallback %, Verified, top summary strip, and collapsible attempt ledger", () => {
    const fallbackTask = task({
      taskId: "tsk_fb", modelUsed: "mock/a", actualModelUsed: "mock/b", durationMs: 142_380, fallbackUsed: true,
      verification: { ok: true, verifiedByToolEvents: true, commands: ["npm test"] },
      attempts: [
        { seq: 0, model: "mock/a", status: "failed", durationMs: 100 },
        { seq: 1, model: "mock/b", status: "completed", durationMs: 142_380 },
      ],
      tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 400, cacheWrite: 0, total: 1500 },
      costUsd: 0, costProvenance: "measured",
    });
    const report = computePerformanceReport([fallbackTask], { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, null);
    const html = render(
      h(PerformanceReportView, { vm, snapshot: snapshot({ tasks: [fallbackTask] }), scope: {}, onSelectTask: noop }),
    );
    expect(html).toContain("Median (p50)");
    expect(html).toContain("Fallback %");
    expect(html).toContain("Verified");
    expect(html).toContain("2m 22s");
    expect(html).toContain("1/1");
    expect(html).toContain("Tasks");
    expect(html).toContain("Total tokens");
    expect(html).toContain("1.5k");
    expect(html).toContain("Prompt-cache hit");
    expect(html).toContain("28.6%");
    expect(html).toMatch(/<details[^>]*class="cc-details"[^>]*open/);
    expect(html).toContain("<summary");
    expect(html).toContain("Model attempts (recorded attempt ledger · 2 rows)");
    expect(html).toContain("attemptModel=");

    const single = task({
      taskId: "tsk_single", modelUsed: "mock/b", actualModelUsed: "mock/b", durationMs: 500,
      attempts: [{ seq: 0, model: "mock/b", status: "completed", durationMs: 500 }],
    });
    const singleReport = computePerformanceReport([single], { nowMs: NOW });
    const singleVm = buildPerformanceViewModel(singleReport, null);
    const singleHtml = render(
      h(PerformanceReportView, { vm: singleVm, snapshot: snapshot({ tasks: [single] }), scope: {}, onSelectTask: noop }),
    );
    const detailsTag = singleHtml.match(/<details[^>]*class="cc-details"[^>]*>/)?.[0] ?? "";
    expect(detailsTag).not.toContain("open");
    expect(singleHtml).toContain("Model attempts (recorded attempt ledger · 1 rows)");
  });

  it("projects Go accounts with rolling/weekly/monthly windows, resets, and restricted-key privacy", () => {
    const rollingReset = "2026-12-23T18:00:00.000Z";
    const weeklyReset = "2026-12-28T00:00:00.000Z";
    const monthlyReset = "2027-01-01T00:00:00.000Z";
    const doctor = {
      opencodeGoAccounts: [
        {
          id: "cred_full", label: "Work", active: true, healthy: true, bottleneckPercent: 100,
          rolling: { status: "ok", percent: 18, resetsAt: rollingReset },
          weekly: { status: "ok", percent: 40, resetsAt: weeklyReset },
          monthly: { status: "rate-limited", percent: 100, resetsAt: monthlyReset },
          value: "SECRET-VALUE",
        },
        {
          id: "cred_restricted", label: "Model key", active: false, healthy: false, bottleneckPercent: null,
          apiKey: "SECRET-KEY",
        },
      ],
    };
    const report = computePerformanceReport([task()], { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, doctor);
    expect(vm.accountsAvailable).toBe(true);
    expect(vm.goAccounts).toHaveLength(2);
    expect(vm.goAccounts[0]).toMatchObject({
      id: "cred_full",
      usageAvailable: true,
      rolling: { status: "ok", percent: 18, resetsAt: rollingReset, resetLabel: formatShortDate(rollingReset) },
      weekly: { status: "ok", percent: 40, resetsAt: weeklyReset, resetLabel: formatShortDate(weeklyReset) },
      monthly: { status: "rate-limited", percent: 100, resetsAt: monthlyReset, resetLabel: formatShortDate(monthlyReset) },
    });
    expect(vm.goAccounts[1]).toMatchObject({ id: "cred_restricted", usageAvailable: false, rolling: null, weekly: null, monthly: null });
    const serialized = JSON.stringify(vm);
    expect(serialized).not.toContain("SECRET-VALUE");
    expect(serialized).not.toContain("SECRET-KEY");

    const html = render(
      h(PerformanceReportView, { vm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(html).toContain("Rolling");
    expect(html).toContain("Weekly");
    expect(html).toContain("Monthly");
    expect(html).toContain("18%");
    expect(html).toContain("40%");
    expect(html).toContain("100%");
    expect(html).toContain(formatShortDate(rollingReset));
    expect(html).toContain("Quota details unavailable for this API key scope");
    expect(html).not.toContain('aria-label="Model key 0%');
  });

  it("renders a compact muted note when accounts are unavailable or empty", () => {
    const report = computePerformanceReport([task()], { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.accountsAvailable).toBe(false);
    const html = render(
      h(PerformanceReportView, { vm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(html).toContain("OpenCode Go accounts");
    expect(html).toContain("unavailable");
    expect(html).not.toContain("Go accounts unavailable");
  });

  it("labels restricted keys Quota unavailable (never Degraded) and keeps Healthy/Degraded for usage-capable keys", () => {
    const report = computePerformanceReport([task()], { nowMs: NOW });
    const restrictedVm = buildPerformanceViewModel(report, {
      opencodeGoAccounts: [{ id: "cred_r", label: "Restricted", active: true, healthy: false }],
    });
    const restrictedHtml = render(
      h(PerformanceReportView, { vm: restrictedVm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(restrictedHtml).toContain("cc-badge cc-badge-neutral\">Quota unavailable");
    expect(restrictedHtml).not.toContain("Degraded");
    expect(restrictedHtml).not.toContain("Rate-limited");

    const windows = () => ({
      rolling: { status: "ok", percent: 10, resetsAt: null },
      weekly: { status: "ok", percent: 20, resetsAt: null },
      monthly: { status: "ok", percent: 30, resetsAt: null },
    });
    const mixedVm = buildPerformanceViewModel(report, {
      opencodeGoAccounts: [
        { id: "cred_ok", label: "Ok", active: true, healthy: true, ...windows() },
        { id: "cred_bad", label: "Bad", active: false, healthy: false, ...windows() },
      ],
    });
    const mixedHtml = render(
      h(PerformanceReportView, { vm: mixedVm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(mixedHtml).toContain("Healthy");
    expect(mixedHtml).toContain("Degraded");
  });

  it("clamps displayed Go window percentages to 0..100", () => {
    const report = computePerformanceReport([task()], { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, {
      opencodeGoAccounts: [{
        id: "cred_clamp", label: "Clamp", active: true, healthy: true,
        rolling: { status: "rate-limited", percent: 150, resetsAt: null },
        weekly: { status: "ok", percent: -20, resetsAt: null },
        monthly: { status: "ok", percent: 50, resetsAt: null },
      }],
    });
    const html = render(
      h(PerformanceReportView, { vm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(html).not.toContain("150%");
    expect(html).not.toContain("-20%");
    expect(html).toContain("Rolling 100%");
    expect(html).toContain("Weekly 0%");
  });

  it("renders the zero-reasoning provider caveat exactly once", () => {
    const report = computePerformanceReport([
      task({ tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 110 } }),
    ], { nowMs: NOW });
    const vm = buildPerformanceViewModel(report, null);
    expect(vm.reasoningKind).toBe("reported_zero");
    const html = render(
      h(PerformanceReportView, { vm, snapshot: snapshot({ tasks: [task()] }), scope: {}, onSelectTask: noop }),
    );
    expect(html.split("provider accounting unknown").length - 1).toBe(1);
  });

  it("scopes the Failed task drill-down to the active scope", () => {
    const failedB = task({
      taskId: "tsk_fail_b", workspaceId: "ws-b", status: "failed", modelUsed: "mock/m1", actualModelUsed: "mock/m1",
    });
    const failedA = task({
      taskId: "tsk_fail_a", workspaceId: "ws-a", status: "failed", modelUsed: "mock/m1", actualModelUsed: "mock/m1",
    });
    const snap = snapshot({
      tasks: [failedB, failedA],
      workspaces: [
        { workspaceId: "ws-a", taskCount: 1, liveTaskCount: 0, instanceIds: ["inst-a"] },
        { workspaceId: "ws-b", taskCount: 1, liveTaskCount: 0, instanceIds: ["inst-a"] },
      ],
    });
    expect(firstFailedTask(snap, "mock/m1", { ws: "ws-a" })).toBe("tsk_fail_a");
    expect(firstFailedTask(snap, "mock/m1", { ws: "ws-b" })).toBe("tsk_fail_b");
    expect(firstFailedTask(snap, "mock/m1", { ws: "ws-c" })).toBeNull();
  });
});

describe("Wave 2 D3 recovery modernization", () => {
  it("enriches failed task rows with role, model, timestamps, and clipped 1-line error excerpt", () => {
    const longError = `<img src=x onerror=alert(1)>\nsecond line ${"z".repeat(260)}`;
    const failed = task({
      taskId: "tsk_fail", status: "failed", role: "sentinel", baseRole: "sentinel",
      modelUsed: "mock/m-fail", errorCategory: "provider_error", error: longError,
      startedAt: NOW - 600_000, finishedAt: NOW - 300_000,
    });
    const snap = snapshot({ tasks: [failed] });
    const vm = buildRecoveryViewModel(snap, {});
    const entry = vm.failureClusters[0]?.tasks[0];
    expect(entry).toMatchObject({
      taskId: "tsk_fail", role: "sentinel", modelUsed: "mock/m-fail",
      startedAt: NOW - 600_000, finishedAt: NOW - 300_000,
    });
    expect(typeof entry?.errorExcerpt).toBe("string");
    expect(entry?.errorExcerpt).not.toContain("\n");
    expect(entry?.errorExcerpt?.length).toBeLessThanOrEqual(141);

    const html = render(
      h(RecoveryContent, {
        vm, snapshot: snap, leasesLoading: false, leasesError: null, leasesPayload: null,
        copied: null, onSelectTask: noop, onCopyHint: noop,
      }),
    );
    expect(html).toContain("Failure triage by error category");
    expect(html).toContain("provider_error");
    expect(html).toContain("tsk_fail");
    expect(html).toContain("sentinel");
    expect(html).toContain("mock/m-fail");
    expect(html).toContain("5m ago");
    expect(html).toContain("&lt;img src=x onerror=alert(1)>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
  });

  it("renders compact empty lease and worktree sections instead of large empty boxes", () => {
    const failed = task({
      taskId: "tsk_fail", status: "failed", errorCategory: "provider_error", error: "boom",
      integrationState: undefined,
    });
    const snap = snapshot({ tasks: [failed], leases: [] });
    const vm = buildRecoveryViewModel(snap, {});
    expect(vm.leases).toEqual([]);
    expect(vm.worktreeAudit).toEqual([]);
    const html = render(
      h(RecoveryContent, {
        vm, snapshot: snap, leasesLoading: false, leasesError: null, leasesPayload: null,
        copied: null, onSelectTask: noop, onCopyHint: noop,
      }),
    );
    expect(html).toContain("No active, reconciling, or stale write leases.");
    expect(html).toContain("Worktree integration audit");
    expect(html).toContain("No tasks with worktree state in this scope.");
    expect(html).not.toContain("No leases");
    expect(html).not.toContain("Nothing to audit");
  });
});

describe("Wave 2 D3 system runtime policy", () => {
  const config = {
    globalSettings: {
      maxConcurrency: 3, stallThresholdMs: 30_000, batchDefaultTimeoutMs: 45_000,
      diffMaxChars: 8_000, maxRetainedRuns: 42,
    },
    roles: [],
  };

  it("extracts safe runtime policy thresholds from /api/config", () => {
    const vm = buildSystemViewModel(snapshot(), null, config, null);
    expect(vm.runtimePolicy).toMatchObject({
      available: true,
      maxConcurrency: 3,
      stallThresholdMs: 30_000,
      batchDefaultTimeoutMs: 45_000,
      diffMaxChars: 8_000,
      maxRetainedRuns: 42,
    });
    expect(vm.runtimePolicy.batchDefaultTimeoutLabel).toBe("45s");
    expect(vm.runtimePolicy.diffMaxCharsLabel).toContain("8k");
    expect(vm.runtimePolicy.stallThresholdLabel).toBe("30s");
    expect(vm.runtimePolicy.maxConcurrencyLabel).toBe("3");
    expect(vm.runtimePolicy.maxRetainedRunsLabel).toBe("42");

    const globalShape = buildSystemViewModel(snapshot(), null, { global: config.globalSettings, roles: [] }, null);
    expect(globalShape.runtimePolicy.batchDefaultTimeoutMs).toBe(45_000);
    expect(globalShape.runtimePolicy.diffMaxChars).toBe(8_000);

    const missing = buildSystemViewModel(snapshot(), null, null, null);
    expect(missing.runtimePolicy.available).toBe(false);
    expect(missing.runtimePolicy.batchDefaultTimeoutLabel).toBe("Not reported");
    expect(missing.runtimePolicy.diffMaxCharsLabel).toBe("Not reported");
  });

  it("renders the Runtime Policy card alongside Doctor health, Native tier, and Retention", () => {
    const vm = buildSystemViewModel(snapshot(), { ok: true, serviceHealthy: true, rolesReady: true, modelCount: 2 }, config, { readOnly: true, resolvedTier: 2 });
    const html = render(h(SystemSummaryGrid, { vm }));
    expect(html).toContain("Doctor health");
    expect(html).toContain("Native tier");
    expect(html).toContain("Retention");
    expect(html).toContain("Runtime Policy");
    expect(html).toContain("Batch default timeout");
    expect(html).toContain("45s");
    expect(html).toContain("Diff max chars");
    expect(html).toContain("8k");
    expect(html).toContain("Max concurrency");
    expect(html).toContain("3");
    expect(html).toContain("Max retained runs");
    expect(html).toContain("42");
  });

  it("keeps missing retention stats Not reported instead of 0 or dangling bytes", () => {
    const noRetention: ControlCenterSnapshot = { ...snapshot(), retentionStats: undefined as any };
    const vm = buildSystemViewModel(noRetention, null, null, null);
    expect(vm.retention.totalRetained).toBeNull();
    expect(vm.retention.totalRetainedLabel).toBe("Not reported");
    expect(vm.retention.indexSizeLabel).toBe("Not reported");
    const html = render(h(SystemSummaryGrid, { vm }));
    expect(html).not.toContain("retained 0 tasks");
    expect(html).not.toContain("Not reported bytes");
    expect(html).toContain("Index: Not reported");
    const withStats = buildSystemViewModel(snapshot({ tasks: [task()] }), null, null, null);
    expect(withStats.retention.totalRetainedLabel).toBe("1");
    expect(withStats.retention.indexSizeLabel).toBe("1234 bytes");
  });

  it("deduplicates custom roles against roles by role name after JSON serialization", () => {
    const config = JSON.parse(JSON.stringify({
      roles: [{ role: "coder", baseRole: "coder", isCustom: false, model: "mock/m1" }],
      customRoles: [
        { role: "coder", baseRole: "coder", isCustom: true, model: "mock/m1" },
        { role: "reviewer", baseRole: "reviewer", isCustom: true, model: "mock/m2" },
      ],
    }));
    const vm = buildSystemViewModel(snapshot(), null, config, null);
    expect(vm.roles.map((r) => r.role)).toEqual(["coder", "reviewer"]);
    expect(vm.roles[0]?.isCustom).toBe(false);
    expect(vm.roles[1]?.isCustom).toBe(true);
  });
});

describe("Wave 2 D3 source invariants", () => {
  it("keeps all touched files within the 500-line ceiling and free of unsafe sinks", () => {
    for (const rel of [
      "control-center/ui/viewmodel/performance.ts", "control-center/ui/screens/Performance.tsx",
      "control-center/ui/viewmodel/recovery.ts", "control-center/ui/screens/Recovery.tsx",
      "control-center/ui/viewmodel/system.ts", "control-center/ui/screens/System.tsx",
    ]) {
      const text = readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
      expect(text, rel).not.toContain("console.log");
      expect(text, rel).not.toContain("dangerouslySetInnerHTML");
      expect(text, rel).not.toContain(".innerHTML");
      expect(text.split("\n").length, rel).toBeLessThanOrEqual(500);
    }
  });
});
