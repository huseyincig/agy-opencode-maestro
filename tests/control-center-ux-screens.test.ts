import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { computePerformanceReport } from "../src/control-center/metrics/aggregate.js";
import { buildOverviewViewModel } from "../src/control-center/ui/viewmodel/overview.js";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { buildSystemViewModel } from "../src/control-center/ui/viewmodel/system.js";
import { formatDateTime, formatDateTimeSeconds, formatShortDate } from "../src/control-center/ui/format.js";
import type { ControlCenterSnapshot, SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";

const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };
const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const NOW = 1_700_000_000_000;

let OverviewScreen: any, TasksScreen: any, TaskDetailScreen: any, SummaryPanel: any, TimelinePanel: any;
let PerformanceReportView: any, RecoveryContent: any, SystemSummaryGrid: any;
let TaskDetailTabs: any, TaskDetailLiveTabs: any, TasksScreenModule: any, TaskDetailModule: any;

beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  OverviewScreen = (await load("../src/control-center/ui/screens/Overview.js")).OverviewScreen;
  TasksScreenModule = await load("../src/control-center/ui/screens/Tasks.js");
  TasksScreen = TasksScreenModule.TasksScreen;
  TaskDetailModule = await load("../src/control-center/ui/screens/TaskDetail.js");
  TaskDetailScreen = TaskDetailModule.TaskDetailScreen;
  TaskDetailTabs = await load("../src/control-center/ui/screens/TaskDetailTabs.js");
  SummaryPanel = TaskDetailTabs.SummaryPanel;
  TimelinePanel = TaskDetailTabs.TimelinePanel;
  TaskDetailLiveTabs = await load("../src/control-center/ui/screens/TaskDetailLiveTabs.js");
  PerformanceReportView = (await load("../src/control-center/ui/screens/Performance.js")).PerformanceReportView;
  RecoveryContent = (await load("../src/control-center/ui/screens/Recovery.js")).RecoveryContent;
  SystemSummaryGrid = (await load("../src/control-center/ui/screens/System.js")).SystemSummaryGrid;
});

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
    seq: 1, asOf: NOW, workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1234 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW }, ...overrides,
  };
}

const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

describe("Overview UX polish", () => {
  it("collapses long workspace strips to top 5 by task count with a +N more toggle", () => {
    const workspaces = Array.from({ length: 11 }, (_, i) => ({
      workspaceId: `ws-${i}`, label: `Space-${i}`, taskCount: i === 10 ? 50 : i + 1, liveTaskCount: 0, instanceIds: [],
    }));
    const html = render(h(OverviewScreen, { snapshot: snapshot({ workspaces, tasks: [task()] }), scope: {}, onSelectTask: noop }));
    expect(html).toContain("Space-10 · 50");
    expect(html).toContain("+6 more");
    expect(html).not.toContain("Space-0 · 1");
  });

  it("shows relative attention timestamps with local datetime titles and a calm recovery link when only historical failures exist", () => {
    const at = NOW - 51 * 60_000;
    const withAttention = snapshot({
      tasks: [task({ taskId: "tsk_attn", status: "failed", error: "boom", finishedAt: at })],
      attention: [{ taskId: "tsk_attn", kind: "failed", label: "Failed", priority: 1, rank: 1, workspaceId: "ws-a", instanceId: "inst-a", status: "failed", at }],
    });
    const html = render(h(OverviewScreen, { snapshot: withAttention, scope: {}, onSelectTask: noop }));
    expect(html).toContain("51m ago");
    expect(html).toContain(formatDateTime(at));

    const historical = snapshot({
      tasks: [task({ taskId: "tsk_old", status: "failed", finishedAt: NOW - 6 * 86_400_000 })],
      attention: [],
    });
    const calm = render(h(OverviewScreen, { snapshot: historical, scope: {}, onSelectTask: noop }));
    expect(calm).toContain('href="#/recovery"');
    expect(calm).toContain("Open Recovery");
  });

  it("moves subscription note out of the Recent Completions header, nowraps roles, omits unknown read-only integration and renders one acceptance note", () => {
    const snap = snapshot({
      tasks: [task({
        taskId: "tsk_ro", role: "architect", baseRole: "architect", integrationState: null,
        costUsd: null, costProvenance: "unknown", verification: null,
      })],
    });
    const html = render(h(OverviewScreen, { snapshot: snap, scope: {}, onSelectTask: noop }));
    const header = html.slice(html.indexOf("Recent Completions"), html.indexOf("<table"));
    expect(header).not.toContain("Subscription / unbilled usage");
    expect(html).toContain("Subscription / unbilled usage");
    expect(html).toContain("cc-role");
    expect(html).not.toContain("Integration: unknown");
    expect(html).toContain("Acceptance is unobservable by automation — human verification required");
    expect(html).not.toContain("cc-ms-accept");
  });
});

describe("Tasks UX polish", () => {
  it("removes the header subscription note, uses prose task-title links, role nowrap, and paginates at 30 rows", () => {
    const tasks = Array.from({ length: 45 }, (_, i) => task({
      taskId: `tsk_${String(i).padStart(2, "0")}`,
      summaryExcerpt: `Summary ${i}`,
      startedAt: NOW - i * 1000,
      costUsd: null, costProvenance: "unknown",
    }));
    const html = render(h(TasksScreen, { snapshot: snapshot({ tasks }), scope: {}, onSelectTask: noop }));
    const header = html.slice(0, html.indexOf("cc-tabs"));
    expect(header).not.toContain("Subscription / unbilled usage");
    expect(html).toContain("cc-task-title-link");
    expect(html).toContain("cc-role");
    expect(html).toContain("Showing 30 of 45 tasks");
    expect(html).toContain("Show 30 more");
    expect(html).toContain("Show all");
    expect(html).toContain("tsk_00");
    expect(html).not.toContain("tsk_30");
    expect(html).toContain("Subscription / unbilled usage");
  });

  it("keeps Show only this in manifest headers and deduplicates batch groups already rendered as manifests", () => {
    const manifest: any = {
      version: 1, batchId: "bat_9", workspaceId: "ws-a", instanceId: "inst-a", createdAt: NOW, updatedAt: NOW,
      finishedAt: NOW, status: "completed", plannedWaves: [["a"]],
      items: [{ itemId: "a", role: "coder", dependsOn: [], wave: 1, taskId: "tsk_b", status: "completed", taskAvailable: true }],
    };
    const snap = snapshot({ tasks: [task({ taskId: "tsk_b", batchId: "bat_9", batchWave: 1 })], batches: [manifest] });
    const html = render(h(TasksScreen, { snapshot: snap, scope: { batch: "bat_9" }, onSelectTask: noop }));
    expect(html).toContain("Batch Manifest");
    expect(html).toContain("Show only this");

    const groups = [{ key: "bat_9", rows: [] }, { key: "bat_2", rows: [] }];
    const deduped = TasksScreenModule.dedupeManifestGroups(groups, ["bat_9"]);
    expect(deduped.map((g: any) => g.key)).toEqual(["bat_2"]);
  });
});

describe("Task Detail UX polish", () => {
  it("renders Title Case tab labels while keeping lowercase data-tab hooks", () => {
    const html = render(h(TaskDetailScreen, {
      taskId: "tsk_1", tab: undefined, snapshot: snapshot({ tasks: [task()] }), scope: {},
      onChangeTab: noop, onSelectTask: noop, onBack: noop, onOpenCollab: noop,
    }));
    expect(html).toContain(">Summary</button>");
    expect(html).toContain(">Logs</button>");
    expect(html).toContain(">Native</button>");
    expect(html).toContain(">Worktree</button>");
    expect(html).toContain(">Collab</button>");
    expect(html).toContain('data-tab="summary"');
    expect(TaskDetailModule.tabTitle?.("timeline", { attempts: [{ seq: 0 }, { seq: 1 }] })).toBe("Timeline (2)");
    expect(src("control-center/ui/screens/TaskDetail.tsx")).toMatch(/activeTab === "summary"[\s\S]*Completion milestones[\s\S]*Read-only command hints/);
  });

  it("lists commands as distinct chips, resolves workspace labels, simplifies token presence, and gives each skill its own chip", () => {
    const detail: any = {
      taskId: "tsk_x", role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m1",
      workspaceId: "ws-a", workspaceLabel: "Alpha", startedAt: NOW - 10_000, queueMs: 0, executionMs: 1000,
      verification: { ok: true, commands: ["npm test", "npm run lint"] },
      tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: null },
      tokenPresence: { reported: ["input", "output"], omitted: ["reasoning"] },
      costUsd: 0, costProvenance: "measured",
      requestedSkills: ["tdd", "review"], skillsInjected: [], skillsRecommended: [], skillsUsed: ["tdd"],
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop, workspaceLabel: "Alpha" }));
    expect(html).toContain("cc-cmd-list");
    expect((html.match(/cc-cmd-item/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(html).toContain("npm test");
    expect(html).toContain("npm run lint");
    expect(html).toContain("Alpha");
    expect(html).toContain('title="ws-a"');
    expect(html).not.toContain("Presence:");
    expect(html).toContain("Omitted by provider: reasoning");
    expect((html.match(/cc-skill-chip/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("Used: tdd");
  });

  it("renders — for attempts without an error and reads friendly workspace/context labels", () => {
    const timeline = render(h(TimelinePanel, { task: { taskId: "tsk_t", attempts: [{ seq: 0, model: "mock/m1", status: "completed", durationMs: 5 }] } }));
    expect(timeline).toContain("—");
    expect(timeline).not.toContain("Not reported");

    expect(TaskDetailTabs.resolveWorkspaceLabel?.([{ workspaceId: "ws-a", label: "Alpha" }], "ws-a")).toBe("Alpha");
    expect(TaskDetailLiveTabs.formatNativeContextWindow?.({ windowUsed: null, windowLimit: 1_000_000 })).toBe("Not reported / 1M");
    const ts = "2026-01-01T00:00:00Z";
    const stamp = TaskDetailLiveTabs.formatLogTimestamp?.({ ts });
    expect(stamp?.title).toBe(ts);
    expect(stamp?.label).toBe(formatDateTimeSeconds(Date.parse(ts)));
    const live = src("control-center/ui/screens/TaskDetailLiveTabs.tsx");
    expect(live).toContain("Raw session JSON");
    expect(live).toContain("Raw worktree JSON");
    expect(live).toContain("Shared workspace — no isolated worktree used");
    expect(live).toContain("cc-kv-grid");
  });
});

describe("Performance and recovery UX polish", () => {
  it("formats token totals, collapses Skills funnel to 12 rows, adds Tasks inspect links and Rate-limited accounts", () => {
    const tasks = [
      task({
        taskId: "tsk_big", status: "completed", finishedAt: NOW - 1000,
        modelUsed: "mock/m1", actualModelUsed: "mock/m1",
        tokens: { input: 42_189_059, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 42_189_059 },
        requestedSkills: Array.from({ length: 14 }, (_, i) => `skill-${String(i).padStart(2, "0")}`),
        skillsUsed: ["skill-13"],
      }),
      task({
        taskId: "tsk_fail", status: "failed", finishedAt: NOW - 2000,
        modelUsed: "mock/m1", actualModelUsed: "mock/m1",
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
        errorCategory: "provider_error", error: "boom",
      }),
    ];
    const report = computePerformanceReport(tasks, { nowMs: NOW });
    const doctor = {
      opencodeGoAccounts: [{
        id: "cred_lim", label: "Limited", active: true, healthy: false, bottleneckPercent: 100,
        rolling: { status: "rate-limited", percent: 100, resetsAt: null },
        weekly: { status: "rate-limited", percent: 100, resetsAt: null },
        monthly: { status: "ok", percent: 20, resetsAt: null },
      }],
    };
    const vm = buildPerformanceViewModel(report, doctor);
    const html = render(h(PerformanceReportView, { vm, snapshot: snapshot({ tasks }), scope: {}, onSelectTask: noop }));
    expect(html).toContain("42,189,059 (42.2M)");
    expect(html).toContain("Show all 14 skills");
    expect(html).toContain("skill-13");
    expect(html).not.toContain("skill-12");
    expect(html).toContain(">Tasks</a>");
    expect(html).toContain("Rate-limited");
    expect(html).not.toContain("Degraded");
  });

  it("labels boundary violations inline and collapses failure clusters over 5 tasks", () => {
    const boundary = task({
      taskId: "tsk_b", status: "failed", errorCategory: "provider_error",
      error: "fetch failed", boundaryViolation: true, integrationState: null,
    });
    const boundaryVm = buildRecoveryViewModel(snapshot({ tasks: [boundary] }), {});
    const boundaryHtml = render(h(RecoveryContent, {
      vm: boundaryVm, snapshot: snapshot({ tasks: [boundary] }), leasesLoading: false, leasesError: null,
      leasesPayload: null, copied: null, onSelectTask: noop, onCopyHint: noop,
    }));
    expect(boundaryHtml).toContain("Boundary violation");
    expect(boundaryHtml).toContain("fetch failed");

    const many = Array.from({ length: 6 }, (_, i) => task({
      taskId: `tsk_f${i}`, status: "failed", errorCategory: "provider_error",
      error: `err ${i}`, integrationState: null, finishedAt: NOW - i * 1000, startedAt: NOW - i * 1000,
    }));
    const manySnap = snapshot({ tasks: many });
    const manyVm = buildRecoveryViewModel(manySnap, {});
    const manyHtml = render(h(RecoveryContent, {
      vm: manyVm, snapshot: manySnap, leasesLoading: false, leasesError: null,
      leasesPayload: null, copied: null, onSelectTask: noop, onCopyHint: noop,
    }));
    expect(manyHtml).toContain("Show all 6 tasks");
    expect(manyHtml).not.toContain("tsk_f5");
  });
});

describe("System UX polish", () => {
  it("shows Built-in default for instructions, None (—) for explicit null variants, and human-readable index size", () => {
    const config = {
      roles: [
        { role: "coder", baseRole: "coder", model: "mock/m1" },
        { role: "vision", baseRole: "vision", model: "mock/m1", variant: null },
        { role: "writer", baseRole: "writer", model: "mock/m1", hasInstructions: true, instructionsChars: 42 },
      ],
    };
    const snap = snapshot({ retentionStats: { hotCount: 1, coldCount: 0, totalRetained: 1, indexBytes: 1_022_683 } });
    const vm = buildSystemViewModel(snap, null, config, null);
    expect(vm.roles.find((r: any) => r.role === "coder")?.instructionsBadge).toBe("Built-in default");
    expect(vm.roles.find((r: any) => r.role === "vision")?.variantExplicitNull).toBe(true);
    expect(vm.roles.find((r: any) => r.role === "writer")?.instructionsBadge).toBe("Instructions set (42 chars)");
    expect(vm.retention.indexSizeHumanLabel).toBe("998.7 KiB");
    const html = render(h(SystemSummaryGrid, { vm }));
    expect(html).toContain("Index: 998.7 KiB");
    expect(html).not.toContain("1022683 bytes");
    const system = src("control-center/ui/screens/System.tsx");
    expect(system).toContain("None configured");
    expect(system).not.toContain("No instructions");
  });

  it("keeps hand-written Control Center files within 500 lines and free of DOM sinks", () => {
    for (const rel of [
      "control-center/ui/screens/Overview.tsx", "control-center/ui/screens/Tasks.tsx",
      "control-center/ui/screens/TaskDetail.tsx", "control-center/ui/screens/TaskDetailTabs.tsx",
      "control-center/ui/screens/TaskDetailLiveTabs.tsx", "control-center/ui/screens/Performance.tsx",
      "control-center/ui/screens/Recovery.tsx", "control-center/ui/screens/System.tsx",
      "control-center/ui/viewmodel/overview.ts", "control-center/ui/viewmodel/tasks.ts",
      "control-center/ui/viewmodel/recovery.ts", "control-center/ui/viewmodel/system.ts",
    ]) {
      const text = src(rel);
      expect(text.split("\n").length, rel).toBeLessThanOrEqual(500);
      expect(text, rel).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML|\.outerHTML|document\.write/);
    }
  });
});
