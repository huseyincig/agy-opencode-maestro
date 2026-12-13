import { dayKey } from "../src/control-center/ui/format.js";
import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import type {
  ControlCenterSnapshot,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";

// Server-rendering tests for the real Preact screens/components. The .tsx
// UI is typechecked by tsconfig.ui.json (jsx + DOM); this Node-side suite
// (tsconfig.json: no jsx/DOM) loads the modules through non-literal dynamic
// specifiers so tsc does not pull them into the server program, while
// Vitest still executes the real component code. Vitest/esbuild applies the
// classic JSX transform (no jsxImportSource in the root tsconfig; the
// production bundle uses the preact automatic runtime), so aliasing
// React.createElement/Fragment to preact's h/Fragment makes SSR run the
// same component paths. Effects (fetch/SSE) do not run under
// renderToString, so fetch-driven screens assert their initial laid-out
// state (skeletons / snapshot-derived content) exactly as first painted.
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let Shell: any, States: any, OverviewScreen: any, TasksScreen: any, TaskDetailScreen: any;
let PerformanceScreen: any, RecoveryScreen: any, SystemScreen: any, GanttView: any, DagView: any;
let ExportDrawer: any, CollaborationDrawer: any, FeedbackDraftDrawer: any;
let SummaryPanel: any, TimelinePanel: any, LogsPanel: any, NativePanel: any, WorktreePanel: any, CollabPanel: any;
let ControlCenterApp: any;

beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  Shell = (await load("../src/control-center/ui/components/Shell.js")).Shell;
  States = await load("../src/control-center/ui/components/States.js");
  OverviewScreen = (await load("../src/control-center/ui/screens/Overview.js")).OverviewScreen;
  TasksScreen = (await load("../src/control-center/ui/screens/Tasks.js")).TasksScreen;
  TaskDetailScreen = (await load("../src/control-center/ui/screens/TaskDetail.js")).TaskDetailScreen;
  PerformanceScreen = (await load("../src/control-center/ui/screens/Performance.js")).PerformanceScreen;
  RecoveryScreen = (await load("../src/control-center/ui/screens/Recovery.js")).RecoveryScreen;
  SystemScreen = (await load("../src/control-center/ui/screens/System.js")).SystemScreen;
  GanttView = (await load("../src/control-center/ui/components/GanttView.js")).GanttView;
  DagView = (await load("../src/control-center/ui/components/DagView.js")).DagView;
  const drawers = await load("../src/control-center/ui/components/Drawers.js");
  ExportDrawer = drawers.ExportDrawer; CollaborationDrawer = drawers.CollaborationDrawer; FeedbackDraftDrawer = drawers.FeedbackDraftDrawer;
  const tabs = await load("../src/control-center/ui/screens/TaskDetailTabs.js");
  SummaryPanel = tabs.SummaryPanel; TimelinePanel = tabs.TimelinePanel; LogsPanel = tabs.LogsPanel;
  NativePanel = tabs.NativePanel; WorktreePanel = tabs.WorktreePanel; CollabPanel = tabs.CollabPanel;
  ControlCenterApp = (await load("../src/control-center/ui/index.js")).ControlCenterApp;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const now = 1_700_000_000_000;

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: now - 10_000, executionStartedAt: now - 9_000,
    updatedAt: now - 5_000, finishedAt: now - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: { ok: true, verifiedByToolEvents: true, commands: ["npm test"] },
    integrationState: "unintegrated", acceptance: "unobservable", filesChangedCount: 1, source: "persisted",
    ...overrides,
  };
}
const XSS = `<script>alert(1)</script>`;

function richSnapshot(): ControlCenterSnapshot {
  const tasks = [
    task({ taskId: "tsk_run", status: "running", finishedAt: null, updatedAt: now }),
    task({ taskId: "tsk_done", sessionId: "ses_done1", batchId: "bat_1", batchWave: 0, collaborationGroupId: "grp_1" }),
    task({ taskId: "tsk_b2", status: "running", finishedAt: null, batchId: "bat_1", batchWave: 1, dependsOnTaskIds: ["tsk_done"], handoffFromTaskIds: ["tsk_done"] }),
    task({ taskId: "tsk_unknown", costUsd: null, costProvenance: "unknown", storageTier: "cold", startedAt: now - 90_000, finishedAt: now - 80_000 }),
    task({ taskId: "tsk_fail", status: "failed", errorCategory: "provider_error", error: "boom" }),
    task({ taskId: "tsk_fail2", status: "timed_out", errorCategory: "provider_error", boundaryViolation: true }),
    task({ taskId: "tsk_input", status: "needs_input", pendingQuestion: XSS }),
    task({ taskId: "tsk_legacy", executionStartedAt: null, queueMs: null, durationMs: null, turnGeneration: 1001, turnGenerationLegacy: true, tokens: { input: null, output: null, reasoning: 0, cacheRead: null, cacheWrite: null, total: null }, tokenPresence: { reported: [], omitted: ["reasoning"] }, costUsd: null, costProvenance: undefined }),
  ];
  return {
    seq: 3, asOf: now,
    workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: 1, instanceIds: ["inst-a"] }],
    instances: [{ instanceId: "inst-a", pid: 4242, pidStartTime: "start", pidReuse: "verified", alive: true, liveness: "alive", stale: false, updatedAt: now, ageMs: 500, tasks: [], taskCount: 2, runtime: { globalSlots: { active: 1, limit: 4, waiting: 0 }, activeCooldowns: [{ scope: "model", key: "mock/m1", untilMs: now + 60_000 }] } }],
    tasks, taskSummaries: tasks,
    liveTasks: [{ taskId: "tsk_run", instanceId: "inst-a", workspaceId: "ws-a", role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running", phase: "running", startedAt: now - 10_000, lastEventAt: now, toolCount: null, reasoningChars: 1500, outputChars: null, stale: false, liveness: "alive" }],
    leases: [
      { taskId: "tsk_fail", workspaceId: "ws-a", ownerPid: 123, ownerInstanceId: "inst-a", acquiredAt: now - 1000, reconciling: false, stale: false, writeScope: ["src/**"] },
      { taskId: "tsk_rec", workspaceId: "ws-a", ownerPid: null, ownerInstanceId: "inst-a", acquiredAt: now - 2000, reconciling: true, stale: false, writeScope: [] },
      { taskId: "tsk_old", workspaceId: "ws-a", ownerPid: 999, ownerInstanceId: "inst-a", acquiredAt: now - 3000, reconciling: false, stale: true, writeScope: [] },
    ],
    attention: [
      { taskId: "tsk_input", kind: "needs_input", label: "Needs input", priority: 0, rank: 1, workspaceId: "ws-a", instanceId: "inst-a", status: "needs_input", at: now, message: XSS },
      { taskId: "tsk_fail", kind: "failed", label: "Failed", priority: 3, rank: 2, workspaceId: "ws-a", instanceId: "inst-a", status: "failed", at: now, message: "boom" },
    ],
    attentionItems: [],
    retentionStats: { hotCount: 7, coldCount: 1, totalRetained: 8, indexBytes: 999 },
    counts: { totalTasks: 8, liveTasks: 1, instances: 1, leases: 3, workspaces: 1, attention: 2, hotCount: 7, coldCount: 1 },
    sources: { indexAsOf: now, liveAsOf: now, leasesAsOf: now },
  };
}
function emptySnapshot(): ControlCenterSnapshot {
  const s = richSnapshot();
  return { ...s, tasks: [], taskSummaries: [], liveTasks: [], attention: [], leases: [], counts: { ...s.counts, totalTasks: 0 } };
}

describe("Shell chrome", () => {
  const shellProps = (connection: string, section: string = "tasks"): any => ({
    route: { section, scope: { ws: "ws-a", instance: "inst-a", range: "1h", q: "mock" } },
    connection, lastSyncAtMs: null, workspaces: ["ws-a", "ws-b"], instances: ["inst-a"],
    ranges: ["all", "1h", "24h"], search: "mock", attentionCount: 2, statusNote: "Instances 1",
    onScopeChange: noop, onSearch: noop, onNavigate: noop,
  });
  it("renders brand, read-only badge, preserved-scope nav hrefs, active section and children", () => {
    const html = render(h(Shell, shellProps("live"), h("div", null, "child-marker")));
    expect(html).toContain("Maestro Control Center");
    expect(html).toContain("Read-Only");
    expect(html).toContain("child-marker");
    for (const label of ["Overview", "Tasks", "Performance", "Recovery", "System"]) expect(html).toContain(label);
    expect(html).toContain('href="#/performance?');
    expect(html).toContain("ws=ws-a");
    expect(html).toContain("cc-is-active");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Attention: 2");
    expect(html).toContain("Sync time unknown");
    expect(html).not.toContain('href="http');
  });
  it("connection badge text follows the connection state", () => {
    expect(render(h(Shell, shellProps("live")))).toContain("LIVE");
    expect(render(h(Shell, shellProps("offline")))).toContain("OFFLINE");
    expect(render(h(Shell, shellProps("stale")))).toContain("STALE");
    expect(render(h(Shell, shellProps("reconnecting")))).toContain("RECONNECTING — showing last snapshot");
  });
});

describe("shared States components", () => {
  it("skeleton, empty state, banners, error/tombstone and panels render their roles and text", () => {
    const sk = render(h(States.SkeletonRows, { rows: 3, label: "Loading things" }));
    expect(sk).toContain('aria-label="Loading things"'); expect(sk).toContain('aria-busy="true"');
    expect((sk.match(/cc-skeleton/g) ?? []).length).toBe(3);
    const empty = render(h(States.EmptyState, { title: "Nothing here", body: "No runs yet", href: "#/system", linkLabel: "Open System" }));
    expect(empty).toContain("Nothing here"); expect(empty).toContain('href="#/system"'); expect(empty).toContain("Open System");
    const err = render(h(States.Banner, { tone: "error" }, "broken"));
    expect(err).toContain('role="alert"'); expect(err).toContain("broken");
    const warn = render(h(States.Banner, { tone: "warn" }, "careful"));
    expect(warn).toContain('role="status"'); expect(warn).toContain("cc-banner-warn");
    expect(render(h(States.ErrorBox, { title: "Boom", detail: "detail text" }))).toContain("detail text");
    expect(render(h(States.Tombstone, { title: "Gone", cause: "pruned" }))).toContain("pruned");
    expect(render(h(States.UnavailablePanel, { title: "Native unavailable", detail: "no source" }))).toContain("Retry");
    expect(render(h(States.LogCapped, { note: "Full log pruned" }))).toContain("Full log pruned");
    expect(render(h(States.Notice, null, "heads up"))).toContain("heads up");
    expect(render(h(States.NoResults, { filters: ["status=failed"], onClear: noop }))).toContain("Clear all filters");
  });
  it("G08 truthful values: measured $0.00 vs Subscription / Unknown, freshness, milestones, attention idle", () => {
    expect(render(h(States.CostBadge, { costUsd: 0, provenance: "measured" }))).toContain("Measured $0.00");
    expect(render(h(States.CostBadge, { costUsd: 0, provenance: "unknown" }))).toContain("Subscription / Unknown");
    expect(render(h(States.CostBadge, { costUsd: null, provenance: "measured" }))).toContain("Subscription / Unknown");
    expect(render(h(States.Freshness, { atMs: null, stale: false }))).toContain("Freshness unknown");
    expect(render(h(States.Freshness, { atMs: now, stale: true }))).toContain("Stale — as of");
    expect(render(h(States.ValueMissing, { label: "Not reported" }))).toContain("Not reported");
    expect(render(h(States.ZeroValue, { value: 0 }))).toContain(">0<");
    const miles = render(h(States.MilestoneBadges, { execLabel: "Execution: completed", verifyLabel: "Verification: Verified", integrateLabel: "Integration: unintegrated" }));
    expect(miles).toContain("Acceptance: Unobservable — human only");
    expect(render(h(States.AttentionList, { items: [], tone: "failed" }))).toContain("Idle — no active workers");
    const attn = render(h(States.AttentionList, { items: [{ id: "a1", title: "Needs input", detail: XSS }], tone: "needs-input" }));
    expect(attn).toContain("&lt;script>alert(1)&lt;/script>"); expect(attn).not.toContain("<script>alert");
  });
});

describe("OverviewScreen", () => {
  it("null snapshot paints the loading skeleton; empty snapshot paints the empty state", () => {
    expect(render(h(OverviewScreen, { snapshot: null, scope: {}, onSelectTask: noop }))).toContain("Loading overview");
    const empty = render(h(OverviewScreen, { snapshot: emptySnapshot(), scope: {}, onSelectTask: noop }));
    expect(empty).toContain("No tasks yet"); expect(empty).toContain('href="#/system"');
  });
  it("rich snapshot: health, escaped attention, active worker with missing tool count, completion costs and milestones", () => {
    const html = render(h(OverviewScreen, { snapshot: richSnapshot(), scope: {}, onSelectTask: noop }));
    expect(html).toContain("Health / Capacity");
    expect(html).toContain("1/4 active, 0 waiting");
    expect(html).toContain("mock/m1");
    expect(html).toContain("tsk_input");
    expect(html).toContain("Open task");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>"); expect(html).not.toContain("<script>alert");
    expect(html).toContain("tsk_run");
    expect(html).toContain("Not reported"); // live toolCount missing != 0
    expect(html).toContain("Measured $0.00");
    expect(html).toContain("Subscription / Unknown");
    expect(html).toContain("Acceptance: Unobservable");
    expect(html).not.toContain("<script");
  });
  it("degraded snapshots surface the degraded banner", () => {
    const html = render(h(OverviewScreen, { snapshot: { ...richSnapshot(), degraded: true }, scope: {}, onSelectTask: noop }));
    expect(html).toContain("Snapshot degraded");
  });
});

describe("TasksScreen", () => {
  it("null/empty snapshots paint loading and empty states", () => {
    expect(render(h(TasksScreen, { snapshot: null, scope: {}, onSelectTask: noop }))).toContain("Loading tasks");
    expect(render(h(TasksScreen, { snapshot: emptySnapshot(), scope: {}, onSelectTask: noop }))).toContain("No tasks yet");
  });
  it("rich snapshot: day groups, local-time columns, cross-links, mode tabs, legacy banner, cold tier and missing durations", () => {
    const html = render(h(TasksScreen, { snapshot: richSnapshot(), scope: {}, onSelectTask: noop }));
    expect(html).toContain(dayKey(1_699_999_990_000)); // day group heading (viewer-local date)
    expect(html).toContain("Group by Antigravity session");
    expect(html).toContain('href="#/tasks?role=coder"'); // role cross-link
    expect(html).toContain('href="#/tasks?instance=inst-a"'); // session cross-link
    expect(html).toContain("tsk_done"); expect(html).toContain("tsk_legacy");
    for (const label of ["List", "Gantt", "DAG"]) expect(html).toContain(label);
    expect(html).toContain("Legacy rows present");
    expect(html).toContain("Observed wall-clock overlap only — not causal dependency");
    expect(html).toContain("Cold — ledger only");
    expect(html).toContain("Not recorded"); // legacy durationMs missing
    expect(html).toContain("Subscription / Unknown");
    expect(html).not.toContain("<script");
  });
});

describe("GanttView and DagView (SVG)", () => {
  it("gantt renders queue segments and legend; empty paints the empty state; legacy rows use the legacy class", () => {
    const items = [
      { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "running", startedAt: now - 10_000, executionStartedAt: now - 6_000, finishedAt: now, dependencyWaitMs: 1000, queueMs: 3000, batchId: "bat_1" },
      { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "completed", startedAt: now - 8_000, finishedAt: now - 1_000, isLegacyPreG02: true },
    ];
    const html = render(h(GanttView, { items, onSelect: noop }));
    expect(html).toContain("cc-gantt");
    expect(html).toContain("queue:");
    expect(html).toContain("dependencyWait:");
    expect(html).toContain("execution:");
    expect(html).toContain("Queue wait");
    expect(html).toContain("Zoom 100%");
    expect(html).toContain("cc-gantt-seg-legacy");
    expect(render(h(GanttView, { items: [] }))).toContain("No timed tasks to chart yet.");
  });
  it("gantt flags observed wall-clock overlap for batch-less overlapping tasks", () => {
    const items = [
      { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "running", startedAt: now - 10_000, finishedAt: now },
      { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", startedAt: now - 5_000, finishedAt: now },
    ];
    expect(render(h(GanttView, { items }))).toContain("Observed wall-clock overlap only — not causal dependency");
  });
  it("dag keeps dependency and handoff edges in distinct classes; empty, cycle and missing-parent states paint banners", () => {
    const nodes = [
      { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "completed" },
      { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", dependsOnTaskIds: ["tsk_a"] },
      { taskId: "tsk_c", label: "tsk_c", role: "coder", status: "running", handoffFromTaskIds: ["tsk_b"] },
    ];
    const html = render(h(DagView, { nodes, onSelect: noop }));
    expect(html).toContain("cc-dag-edge-dep");
    expect(html).toContain("cc-dag-edge-handoff");
    expect(html).toContain("Dependency (prerequisite)");
    expect(html).toContain("Handoff (evidence)");
    expect(render(h(DagView, { nodes: [] }))).toContain("No lineage to graph yet.");
    const cycle = render(h(DagView, { nodes: [{ taskId: "tsk_a", label: "tsk_a", role: "coder", status: "running", dependsOnTaskIds: ["tsk_b"] }, { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", dependsOnTaskIds: ["tsk_a"] }] }));
    expect(cycle).toContain("Dependency cycle detected");
    const missing = render(h(DagView, { nodes: [{ taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", dependsOnTaskIds: ["tsk_gone"] }] }));
    expect(missing).toContain("pruned or unknown tasks");
    expect(missing).toContain("tsk_gone");
    expect(missing).not.toContain("cc-dag-edge-dep");
  });
});

describe("task detail: screen shell and pure panels", () => {
  it("TaskDetailScreen paints heading, all six tabs with summary selected, and the loading skeleton (fetch pending)", () => {
    const html = render(h(TaskDetailScreen, { taskId: "tsk_done", tab: undefined, snapshot: richSnapshot(), scope: {}, onChangeTab: noop, onSelectTask: noop, onBack: noop, onOpenCollab: noop }));
    expect(html).toContain("tsk_done");
    for (const tab of ["summary", "timeline", "logs", "native", "worktree", "collab"]) expect(html).toContain(tab);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("Loading task detail");
  });
  it("SummaryPanel renders lineage, G08 token caveat, unknown cost and escapes warning text", () => {
    const detail: any = {
      taskId: "tsk_legacy", role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m1",
      workspaceId: "ws-a", startedAt: now - 10_000, queueMs: null, executionMs: null,
      tokens: { input: 10, output: 2, reasoning: 0, cacheRead: null, cacheWrite: null },
      tokenPresence: { reported: ["input"], omitted: ["cacheWrite"] },
      costUsd: null, costProvenance: "unknown", sessionId: null, storageTier: "hot",
      batchId: "bat_9", batchWave: 2, dependsOnTaskIds: ["tsk_b1"], handoffFromTaskIds: [],
      previousSessionIds: ["ses_old"], rotationReason: "context_saturated",
      verification: null, integrationState: null,
      warnings: [`<img src=x onerror=alert(1)>`],
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop }));
    expect(html).toContain("bat_9");
    expect(html).toContain("wave 2");
    expect(html).toContain("tsk_b1");
    expect(html).toContain("ses_old");
    expect(html).toContain("0 reported (provider accounting unknown");
    expect(html).toContain("Subscription / Unknown");
    expect(html).toContain("&lt;img src=x onerror=alert(1)>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
  });
  it("TimelinePanel renders the attempt ledger and the legacy turn-counter banner", () => {
    const detail: any = { taskId: "tsk_legacy", turnGenerationLegacy: true, attempts: [{ seq: 0, model: "mock/m1", credentialLabel: "PRO-ACCOUNT", status: "failed", errorCategory: "rate_limit", durationMs: 5, retryOfSeq: undefined }, { seq: 1, model: "mock/m2", status: "completed", errorCategory: undefined, durationMs: 7, retryOfSeq: 0 }] };
    const html = render(h(TimelinePanel, { task: detail }));
    expect(html).toContain("Legacy turn counter");
    expect(html).toContain("PRO-ACCOUNT");
    expect(html).toContain("rate_limit");
    expect(html).toContain("mock/m2");
    const empty = render(h(TimelinePanel, { task: { taskId: "tsk_x", attempts: [] } }));
    expect(empty).toContain("No attempt ledger recorded");
  });
  it("fetch-driven panels paint their initial states; NativePanel/CollabPanel empty states need no fetch", () => {
    expect(render(h(LogsPanel, { taskId: "tsk_done", storageTier: "hot" }))).toContain("Loading logs");
    expect(render(h(WorktreePanel, { taskId: "tsk_done" }))).toContain("Loading worktree");
    expect(render(h(NativePanel, { taskId: "tsk_done", sessionId: null }))).toContain("No native session");
    expect(render(h(NativePanel, { taskId: "tsk_done", sessionId: "ses_x1" }))).toContain("Loading native session");
    expect(render(h(CollabPanel, { groupId: null }))).toContain("No collaboration group");
    const collab = render(h(CollabPanel, { groupId: "grp_1", onOpenCollab: noop }));
    expect(collab).toContain("grp_1");
    expect(collab).toContain("Preview unavailable");
  });
});

describe("fetch-driven screens paint their initial state under SSR", () => {
  it("Performance and System paint loading skeletons with their headings", () => {
    const perf = render(h(PerformanceScreen, { snapshot: richSnapshot(), scope: {}, onSelectTask: noop }));
    expect(perf).toContain("Performance");
    expect(perf).toContain("Loading performance report");
    const sys = render(h(SystemScreen, { snapshot: richSnapshot(), capabilities: { readOnly: true, resolvedTier: 2 }, scope: {}, onOpenFeedback: noop, onOpenExport: noop }));
    expect(sys).toContain("System");
    expect(sys).toContain("Loading system health");
  });
  it("Recovery renders snapshot-derived triage/audit immediately while leases load", () => {
    const html = render(h(RecoveryScreen, { snapshot: richSnapshot(), scope: {}, onSelectTask: noop }));
    expect(html).toContain("Failure triage by error category");
    expect(html).toContain("provider_error");
    expect(html).toContain("2 tasks");
    expect(html).toContain("1 boundary");
    expect(html).toContain("Loading leases");
    expect(html).toContain("Worktree integration audit");
    expect(html).toContain("Acceptance: Unobservable — human only");
    expect(html).toContain("git status --short --branch");
    const noSnap = render(h(RecoveryScreen, { snapshot: null, scope: {}, onSelectTask: noop }));
    expect(noSnap).toContain("Snapshot not loaded");
    expect(noSnap).toContain("No failures");
  });
});

describe("drawers and app shell", () => {
  it("ExportDrawer renders the dialog with tier-scoped download links and no script", () => {
    const html = render(h(ExportDrawer, { onClose: noop }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Export snapshot");
    expect(html).toContain("format=json");
    expect(html).toContain("format=html");
    expect(html).toContain("includeT2=1");
    expect(html).toContain("always excluded");
    expect(html).not.toContain("<script");
  });
  it("Collaboration and Feedback drawers paint their loading skeletons inside the dialog shell", () => {
    const collab = render(h(CollaborationDrawer, { groupId: "grp_9", onClose: noop }));
    expect(collab).toContain("Collaboration grp_9");
    expect(collab).toContain("Loading collaboration group");
    const fb = render(h(FeedbackDraftDrawer, { onClose: noop }));
    expect(fb).toContain("Feedback draft");
    expect(fb).toContain("Loading feedback draft");
  });
  it("ControlCenterApp paints the session-checking skeleton before any auth resolves", () => {
    const html = render(h(ControlCenterApp, {}));
    expect(html).toContain("Checking session");
    expect(html).toContain("cc-skeleton");
  });
});
