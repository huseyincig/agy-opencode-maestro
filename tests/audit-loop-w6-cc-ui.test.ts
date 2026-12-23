import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { applySnapshotDelta, createControlCenterStore, controlCenterStore } from "../src/control-center/ui/store.js";
import { buildOverviewViewModel } from "../src/control-center/ui/viewmodel/overview.js";
import { buildPerformanceViewModel } from "../src/control-center/ui/viewmodel/performance.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { mergeManifestDagNodes } from "../src/control-center/ui/viewmodel/batches.js";
import { navigate, subscribeToRoute } from "../src/control-center/ui/router.js";
import { connectEventStream } from "../src/control-center/ui/api.js";
import { formatDateTimeSeconds } from "../src/control-center/ui/format.js";
import type {
  ControlCenterSnapshot,
  SnapshotDelta,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";

const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };
const load = async (p: string): Promise<any> => import(spec(p));
const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const NOW = 1_700_000_000_000;
const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
const srcMaybe = (rel: string): string => {
  const url = new URL(`../src/${rel}`, import.meta.url);
  return existsSync(url) ? readFileSync(url, "utf8") : "";
};

let Shell: any, States: any, GanttView: any, DagView: any, CollaborationDrawer: any, CollaborationGroupView: any;
let LogsPanel: any, NativePanel: any, WorktreePanel: any;
let LOG_TYPE_OPTIONS: any, buildLogsQuery: any, formatLogEntry: any;
let PerformanceScreen: any, PerformanceReportView: any, firstFailedTask: any;
let RecoveryScreen: any, RecoveryContent: any, leasesFromPayload: any, applyLeasesFallback: any, recoveryCopyKey: any;
let ControlCenterApp: any;

beforeAll(async () => {
  Shell = (await load("../src/control-center/ui/components/Shell.js")).Shell;
  States = await load("../src/control-center/ui/components/States.js");
  GanttView = (await load("../src/control-center/ui/components/GanttView.js")).GanttView;
  DagView = (await load("../src/control-center/ui/components/DagView.js")).DagView;
  const drawers = await load("../src/control-center/ui/components/Drawers.js");
  CollaborationDrawer = drawers.CollaborationDrawer;
  CollaborationGroupView = drawers.CollaborationGroupView;
  const tabs = await load("../src/control-center/ui/screens/TaskDetailTabs.js");
  LogsPanel = tabs.LogsPanel; NativePanel = tabs.NativePanel; WorktreePanel = tabs.WorktreePanel;
  LOG_TYPE_OPTIONS = tabs.LOG_TYPE_OPTIONS; buildLogsQuery = tabs.buildLogsQuery; formatLogEntry = tabs.formatLogEntry;
  const perf = await load("../src/control-center/ui/screens/Performance.js");
  PerformanceScreen = perf.PerformanceScreen;
  PerformanceReportView = perf.PerformanceReportView;
  firstFailedTask = perf.firstFailedTask;
  const recovery = await load("../src/control-center/ui/screens/Recovery.js");
  RecoveryScreen = recovery.RecoveryScreen;
  RecoveryContent = recovery.RecoveryContent;
  leasesFromPayload = recovery.leasesFromPayload;
  applyLeasesFallback = recovery.applyLeasesFallback;
  recoveryCopyKey = recovery.recoveryCopyKey;
  ControlCenterApp = (await load("../src/control-center/ui/index.js")).ControlCenterApp;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as any).window;
  delete (globalThis as any).EventSource;
});

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: null,
    acceptance: "unobservable", filesChangedCount: 0, source: "persisted", ...overrides,
  };
}

function snapshot(overrides: Partial<ControlCenterSnapshot> = {}): ControlCenterSnapshot {
  const tasks = overrides.tasks ?? [];
  return {
    seq: 1, asOf: NOW,
    workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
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

function batch(batchId: string): any {
  return { version: 1, batchId, workspaceId: "ws-a", instanceId: "inst-a", createdAt: NOW, updatedAt: NOW, finishedAt: NOW, status: "completed", plannedWaves: [], items: [] };
}

describe("E6-05/E6-06 store delta batches/degraded/sources + monotonic snapshot", () => {
  it("applies upsertedBatches/removedBatchIds, degraded and sources from SnapshotDelta", () => {
    const base = snapshot({ batches: [batch("bat_a")], degraded: false });
    const next = applySnapshotDelta(base, delta({
      upsertedBatches: [batch("bat_b")], removedBatchIds: ["bat_a"], degraded: true,
      sources: { indexAsOf: NOW + 5, liveAsOf: NOW + 6, leasesAsOf: NOW + 7 },
    }));
    expect(next.batches?.map((b) => b.batchId)).toEqual(["bat_b"]);
    expect(next.degraded).toBe(true);
    expect(next.sources).toEqual({ indexAsOf: NOW + 5, liveAsOf: NOW + 6, leasesAsOf: NOW + 7 });
  });
  it("ignores stale lower-seq snapshots but accepts explicit resync and null reset", () => {
    const store = createControlCenterStore();
    store.setSnapshot(snapshot({ seq: 5, tasks: [task({ taskId: "tsk_new" })] }));
    store.setSnapshot(snapshot({ seq: 4, tasks: [task({ taskId: "tsk_old" })] }));
    expect(store.getState().snapshot?.seq).toBe(5);
    expect(store.getState().snapshot?.tasks[0]?.taskId).toBe("tsk_new");
    store.setSnapshot({ ...snapshot({ seq: 2, tasks: [task({ taskId: "tsk_reset" })] }), resync: true });
    expect(store.getState().snapshot?.seq).toBe(2);
    store.setSnapshot(null);
    expect(store.getState().snapshot).toBeNull();
  });
});

describe("E6-06/E6-09/E6-20 live refresh helpers", () => {
  it("coalesces concurrent in-flight calls and resets after settlement", async () => {
    const { createInFlightCoalescer } = await load("../src/control-center/ui/live-refresh.js");
    let calls = 0;
    let release: (v: string) => void = () => undefined;
    const coalesce = createInFlightCoalescer(() => {
      calls++;
      return new Promise<string>((resolve) => { release = resolve; });
    });
    const p1 = coalesce();
    const p2 = coalesce();
    expect(p1).toBe(p2);
    expect(calls).toBe(1);
    release("first");
    await expect(p1).resolves.toBe("first");
    const p3 = coalesce();
    expect(calls).toBe(2);
    release("second");
    await expect(p3).resolves.toBe("second");
  });
  it("throttles and coalesces refreshes into a single trailing run", async () => {
    const { createThrottledRefresh } = await load("../src/control-center/ui/live-refresh.js");
    vi.useFakeTimers();
    let runs = 0;
    const sched = createThrottledRefresh({ minIntervalMs: 5000, run: () => { runs++; } });
    sched.trigger();
    await Promise.resolve();
    expect(runs).toBe(1);
    sched.trigger();
    sched.trigger();
    await Promise.resolve();
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(2);
    sched.trigger();
    await Promise.resolve();
    expect(runs).toBe(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(3);
    sched.dispose();
  });
  it("Performance uses the 5s throttled coalescer and does not abort on every snapshotSeq change", () => {
    const perf = src("control-center/ui/screens/Performance.tsx");
    expect(perf).toContain("createThrottledRefresh");
    expect(perf).toContain("5000");
    expect(perf).toMatch(/\[snapshotSeq\]/);
    expect(src("control-center/ui/index.tsx")).toContain("createInFlightCoalescer");
  });
});

describe("E6-03 SSE session expiry + boot retry + lockout copy", () => {
  it("does not report live before onopen and probes /api/capabilities on error (401 expires)", async () => {
    const states: string[] = [];
    const expired = vi.fn();
    class FakeES {
      static last: FakeES | null = null;
      onopen: ((e: any) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      listeners = new Map<string, (e: any) => void>();
      constructor(public url: string) { FakeES.last = this; }
      addEventListener(t: string, fn: (e: any) => void): void { this.listeners.set(t, fn); }
      close(): void { /* closed */ }
    }
    (globalThis as any).EventSource = FakeES;
    const fetchMock = vi.fn(async (_url: string) => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: "expired" } }) }));
    vi.stubGlobal("fetch", fetchMock);
    const handle = connectEventStream("/api/events", {
      onDelta: noop, onResync: noop, onStateChange: (s: string) => states.push(s), onAuthExpired: expired,
    } as any);
    expect(states).not.toContain("live");
    FakeES.last!.onopen?.({});
    expect(states[states.length - 1]).toBe("live");
    FakeES.last!.onerror?.({});
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/capabilities");
    expect(expired).toHaveBeenCalledTimes(1);
    handle.disconnect();
  });
  it("surfaces transient boot errors with a Retry action instead of an infinite skeleton", () => {
    controlCenterStore.setAuthState("checking");
    controlCenterStore.setError("Control Center is unreachable");
    try {
      const html = render(h(ControlCenterApp, {}));
      expect(html).toContain("Control Center is unreachable");
      expect(html).toContain("Retry");
      expect(html).not.toContain("Checking session");
    } finally {
      controlCenterStore.setError(null);
    }
  });
  it("wires SSE expiry, waits for onopen for live, and updates lockout copy to cooldown/reissue", () => {
    const index = src("control-center/ui/index.tsx");
    expect(index).toContain("onAuthExpired");
    expect(index).toContain("clearCsrfToken");
    expect(index).not.toContain('setConnectionState("live")');
    expect(index).not.toContain("Restart the Control Center process to issue a fresh code");
    expect(index.toLowerCase()).toContain("cooldown");
    expect(index.toLowerCase()).toContain("reissue");
  });
});

describe("E6-04/E6-11/E6-12/E6-14/E6-16 Shell, router, drawers", () => {
  it("skip link prevents hash navigation and focuses #main; range defaults to all", () => {
    const shell = src("control-center/ui/components/Shell.tsx");
    expect(shell).toContain("preventDefault()");
    expect(shell).toContain('getElementById("main")');
    expect(shell).toContain('route.scope.range ?? "all"');
    expect(Shell).toBeTruthy();
    expect(render(h(Shell, {
      route: { section: "tasks", scope: {} }, connection: "live", lastSyncAtMs: null, workspaces: [], instances: [],
      ranges: ["all", "1h"], search: "", attentionCount: 0, statusNote: "ok",
      onScopeChange: noop, onSearch: noop, onNavigate: noop,
    }))).toContain("Skip to content");
  });
  it("search keeps local draft with debounce, uses replaceState, and Back prefers in-app history.back()", () => {
    const shell = src("control-center/ui/components/Shell.tsx");
    const index = src("control-center/ui/index.tsx");
    const router = src("control-center/ui/router.ts");
    expect(shell).toContain("useState");
    expect(shell).toContain("setTimeout");
    expect(shell).not.toContain("onInput={(e) => props.onSearch");
    expect(router).toContain("replaceState");
    expect(index).toMatch(/replace:\s*true/);
    expect(index).toContain("window.history.back()");
  });
  it("navigate with replace uses history.replaceState, notifies subscribers, leaves location.hash intact", () => {
    const replaceState = vi.fn();
    const listeners: Array<(e: any) => void> = [];
    (globalThis as any).window = {
      location: { hash: "#/overview", pathname: "/", search: "" },
      history: { replaceState, back: vi.fn() },
      addEventListener: (_t: string, fn: (e: any) => void) => listeners.push(fn),
      removeEventListener: vi.fn(),
    };
    const seen: any[] = [];
    const unsub = subscribeToRoute((r) => seen.push(r));
    navigate({ section: "tasks", scope: { q: "two words" } }, { replace: true });
    expect(replaceState).toHaveBeenCalled();
    expect(String(replaceState.mock.calls[0]?.[2])).toContain("#/tasks?q=two+words");
    expect(seen.some((r) => r.section === "tasks" && r.scope.q === "two words")).toBe(true);
    expect((globalThis as any).window.location.hash).toBe("#/overview");
    unsub();
  });
  it("DrawerShell focuses Close on mount only, traps Tab, restores previous focus", () => {
    const drawers = src("control-center/ui/components/Drawers.tsx");
    expect(drawers).toContain("onCloseRef");
    expect(drawers).not.toContain("}, [props]);");
    expect(drawers).toContain("previousFocus");
    expect(drawers).toMatch(/e\.key === "Tab"/);
    expect(CollaborationDrawer).toBeTruthy();
  });
});

describe("E6-02/E6-14 CollaborationDrawer canonical payload", () => {
  it("renders entry metadata and unresolved question/blocker objects without [object Object]", () => {
    const question = {
      id: "e1", groupId: "grp_1", from: { taskId: "tsk_a", role: "coder" }, kind: "question", topic: "api",
      text: "Which API?", createdAt: NOW,
    };
    const blocker = {
      id: "e2", groupId: "grp_1", from: { taskId: "tsk_b", role: "writer" }, kind: "blocker",
      text: "Missing spec", createdAt: NOW + 1,
    };
    const html = render(h(CollaborationGroupView, {
      payload: {
        groupId: "grp_1", historical: true, entries: [question, blocker],
        unresolvedQuestions: [question], unresolvedBlockers: [blocker], blockers: [blocker],
      },
    }));
    expect(html).not.toContain("[object Object]");
    expect(html).toContain("Which API?");
    expect(html).toContain("Missing spec");
    expect(html).toContain("coder");
    expect(html).toContain("writer");
    expect(html).toContain("tsk_a");
    expect(html).toContain('href="#/tasks/tsk_a"');
    expect(html).toContain("api");
    expect(html).toContain("question");
    expect(html).toContain(formatDateTimeSeconds(NOW));
  });
});

describe("E6-01/E6-07/E6-08/E6-17 Logs/Native/Worktree tabs", () => {
  it("Logs uses tail=1&limit=200, real run-log types, canonical fields, and disabled Load more", () => {
    expect(buildLogsQuery(null, "all")).toBe("?tail=1&limit=200");
    expect(buildLogsQuery("123", "tool_error")).toBe("?tail=1&limit=200&cursor=123&types=tool_error");
    expect(LOG_TYPE_OPTIONS).toEqual(["all", "start", "progress", "tool", "tool_error", "needs_input", "steer", "result", "cancelled", "permission.rejected"]);
    const line = formatLogEntry({ ts: "2026-01-01T00:00:00Z", type: "start", summary: "Began" });
    expect(line).toContain("2026-01-01T00:00:00Z");
    expect(line).toContain("start");
    expect(line).toContain("Began");
    expect(formatLogEntry({ type: "tool", text: "fallback text" })).toContain("fallback text");
    expect(formatLogEntry({ line: "raw line" })).toContain("raw line");
    const live = srcMaybe("control-center/ui/screens/TaskDetailLiveTabs.tsx");
    const all = src("control-center/ui/screens/TaskDetailTabs.tsx") + "\n" + live;
    expect(all).toContain("disabled={loading}");
    expect(all).toContain("LOG_TYPE_OPTIONS");
    expect(all).not.toContain('value="assistant"');
    expect(all).not.toContain('value="system"');
  });
  it("panels add abort/generation guards, clear stale state, fix worktree cooldown, and wire retry", () => {
    const tabs = src("control-center/ui/screens/TaskDetailTabs.tsx") + "\n" + srcMaybe("control-center/ui/screens/TaskDetailLiveTabs.tsx");
    for (const token of [
      "new AbortController()", "requestSeq", "setEntries([])", "setSession(null)", "setUsage(null)",
      "setStatus(null)", "setPriv(null)", "lastRefreshRef", "setTimeout", "setCooling(false)", "onRetry=",
    ]) expect(tabs, token).toContain(token);
    expect(tabs).not.toContain("}, [props.taskId, lastRefresh]);");
    expect(src("control-center/ui/components/States.tsx")).toContain("onRetry");
    expect(render(h(NativePanel, { taskId: "tsk_1", sessionId: null }))).toContain("No native session");
    expect(render(h(WorktreePanel, { taskId: "tsk_1" }))).toContain("Loading worktree");
  });
});

describe("E6-13/E6-18 Gantt/DAG intrinsic sizing + manifest-only non-interactive", () => {
  const items = [
    { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "running", startedAt: NOW - 10_000, finishedAt: NOW },
    { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", startedAt: NOW - 5_000, finishedAt: NOW },
  ];
  it("renders intrinsic pixel width with maxWidth none inside scroll-x and reserves overlap note padding", () => {
    const html = render(h(GanttView, { items, onSelect: noop }));
    const tag = html.match(/<svg[^>]*class="cc-gantt"[^>]*>/)?.[0] ?? "";
    expect(tag).toMatch(/max-width:\s*none/);
    expect(tag).toMatch(/width:\s*\d+px/);
    const baseHtml = render(h(GanttView, { items: items.map((i) => ({ ...i, batchId: "bat_1" })), onSelect: noop }));
    const h1 = Number((html.match(/viewBox="0 0 \d+ (\d+)"/) ?? [])[1]);
    const h2 = Number((baseHtml.match(/viewBox="0 0 \d+ (\d+)"/) ?? [])[1]);
    expect(h1).toBeGreaterThan(h2);
    const css = src("control-center/ui/styles.css");
    expect(css).toMatch(/\.cc-gantt \{[^}]*max-width:\s*none/);
    expect(css).toMatch(/\.cc-dag \{[^}]*max-width:\s*none/);
  });
  it("DAG renders intrinsic pixel width and manifest-only nodes without button role/tabIndex", () => {
    const nodes = [
      { taskId: "tsk_a", label: "tsk_a", role: "coder", status: "completed" },
      { taskId: "tsk_b", label: "tsk_b", role: "coder", status: "running", dependsOnTaskIds: ["tsk_a"] },
    ];
    const html = render(h(DagView, { nodes, onSelect: noop }));
    const tag = html.match(/<svg[^>]*class="cc-dag"[^>]*>/)?.[0] ?? "";
    expect(tag).toMatch(/max-width:\s*none/);
    expect(tag).toMatch(/width:\s*\d+px/);
    const manifest: any = {
      version: 1, batchId: "bat_w6", workspaceId: "ws-a", instanceId: "inst-a", createdAt: NOW, updatedAt: NOW,
      finishedAt: NOW, status: "failed", plannedWaves: [["a"]],
      items: [{ itemId: "a", role: "coder", dependsOn: [], wave: 1, taskId: "tsk_pruned", status: "failed", taskAvailable: false }],
    };
    const mhtml = render(h(DagView, { nodes: mergeManifestDagNodes([], [manifest]), onSelect: noop }));
    expect(mhtml).not.toContain('role="button"');
    expect(mhtml).not.toMatch(/tabindex="0"/i);
  });
});

describe("E6-15..E6-19 Overview/Performance/Recovery/States", () => {
  it("filters Overview attention by range cutoff and firstFailedTask honors range cutoff", () => {
    const old = NOW - 5 * 3_600_000;
    const snap = snapshot({
      tasks: [
        task({ taskId: "tsk_old", status: "failed", finishedAt: old, updatedAt: old, startedAt: old }),
        task({ taskId: "tsk_recent", status: "failed", finishedAt: NOW - 1000, updatedAt: NOW - 1000 }),
      ],
      attention: [
        { taskId: "tsk_old", kind: "failed", label: "Failed", priority: 1, rank: 1, workspaceId: "ws-a", instanceId: "inst-a", status: "failed", at: old },
        { taskId: "tsk_recent", kind: "failed", label: "Failed", priority: 1, rank: 2, workspaceId: "ws-a", instanceId: "inst-a", status: "failed", at: NOW - 1000 },
      ],
    });
    const vm = buildOverviewViewModel(snap, { range: "1h" });
    expect(vm.attentionStack.map((a) => a.taskId)).toEqual(["tsk_recent"]);
    expect(firstFailedTask(snap, "mock/m1", { range: "1h" })).toBe("tsk_recent");
    expect(firstFailedTask({ ...snap, tasks: snap.tasks.filter((t) => t.taskId === "tsk_old") }, "mock/m1", { range: "1h" })).toBeNull();
  });
  it("shows partial Go quota windows/bottleneck in Performance", () => {
    const doctor = {
      opencodeGoAccounts: [
        { id: "cred_partial", label: "Partial", active: true, healthy: true, rolling: { status: "ok", percent: 30, resetsAt: null } },
        { id: "cred_bn", label: "Bottleneck", active: false, healthy: false, bottleneckPercent: 77 },
      ],
    };
    const vm = buildPerformanceViewModel(null, doctor);
    expect(vm.goAccounts[0]?.usageAvailable).toBe(true);
    expect(vm.goAccounts[1]?.usageAvailable).toBe(true);
    const html = render(h(PerformanceReportView, { vm, snapshot: null, scope: {}, onSelectTask: noop }));
    expect(html).toContain("Rolling");
    expect(html).toContain("30%");
    expect(html).toContain("Quota usage");
    expect(html).toContain("77%");
    expect(html).not.toContain("Quota unavailable");
    expect(render(h(PerformanceScreen, { snapshot: null, scope: {}, onSelectTask: noop }))).toContain("Loading performance report");
  });
  it("Recovery falls back to /api/leases payload and keeps snapshot leases with inline warning", () => {
    const payload = {
      leases: [
        { taskId: "tsk_lease", workspaceId: "ws-a", ownerPid: 12, ownerInstanceId: "inst-a", acquiredAt: NOW, reconciling: false, stale: false, writeScope: ["src/**"] },
      ],
    };
    expect(leasesFromPayload(payload).map((l: any) => l.taskId)).toEqual(["tsk_lease"]);
    const emptySnap = snapshot({ leases: [] });
    expect(applyLeasesFallback(emptySnap, payload)?.leases.map((l: { taskId: string }) => l.taskId)).toEqual(["tsk_lease"]);
    const snapWithLease = snapshot({
      leases: [{ taskId: "tsk_snap", workspaceId: "ws-a", ownerPid: 1, ownerInstanceId: "inst-a", acquiredAt: NOW, reconciling: false, stale: false, writeScope: [] }],
    });
    expect(applyLeasesFallback(snapWithLease, payload)?.leases.map((l: { taskId: string }) => l.taskId)).toEqual(["tsk_snap"]);
    const vm = buildRecoveryViewModel(snapWithLease, {});
    const html = render(h(RecoveryContent, {
      vm, snapshot: snapWithLease, leasesLoading: false, leasesError: "transient timeout", leasesPayload: null,
      copied: null, onSelectTask: noop, onCopyHint: noop,
    }));
    expect(html).toContain("tsk_snap");
    expect(html).not.toContain("cc-error-box");
    expect(html).toContain("cc-banner-warn");
  });
  it("Recovery copied state is keyed per row+hint", () => {
    const snap = snapshot({
      tasks: [
        task({ taskId: "tsk_a", status: "completed", integrationState: "unintegrated" }),
        task({ taskId: "tsk_b", status: "completed", integrationState: "unintegrated" }),
      ],
    });
    const vm = buildRecoveryViewModel(snap, {});
    const hint = "git status --short --branch";
    const html = render(h(RecoveryContent, {
      vm, snapshot: snap, leasesLoading: false, leasesError: null, leasesPayload: null,
      copied: recoveryCopyKey("tsk_a", hint), onSelectTask: noop, onCopyHint: noop,
    }));
    expect(html.split("Copied").length - 1).toBe(1);
  });
  it("UnavailablePanel wires optional Retry handler", () => {
    const states = src("control-center/ui/components/States.tsx");
    expect(states).toContain("onRetry?: () => void");
    expect(states).toMatch(/onClick=\{onRetry\}/);
    expect(render(h(States.UnavailablePanel, { title: "Gone", detail: "none" }))).toContain("Retry");
  });
});

describe("W6 source invariants", () => {
  it("keeps UI files within 500 lines and free of unsafe sinks", () => {
    for (const rel of [
      "control-center/ui/index.tsx", "control-center/ui/api.ts", "control-center/ui/store.ts",
      "control-center/ui/router.ts", "control-center/ui/components/Shell.tsx",
      "control-center/ui/components/Drawers.tsx", "control-center/ui/components/States.tsx",
      "control-center/ui/components/GanttView.tsx", "control-center/ui/components/DagView.tsx",
      "control-center/ui/screens/TaskDetailTabs.tsx", "control-center/ui/screens/TaskDetailLiveTabs.tsx",
      "control-center/ui/screens/Overview.tsx", "control-center/ui/screens/Performance.tsx",
      "control-center/ui/screens/Recovery.tsx", "control-center/ui/viewmodel/overview.ts",
      "control-center/ui/viewmodel/performance.ts", "control-center/ui/styles.css",
    ]) {
      const text = srcMaybe(rel);
      if (text.length === 0) continue;
      expect(text.split("\n").length, rel).toBeLessThanOrEqual(500);
      expect(text, rel).not.toContain("console.log");
      expect(text, rel).not.toContain("dangerouslySetInnerHTML");
      expect(text, rel).not.toContain(".innerHTML");
      expect(text, rel).not.toContain(".outerHTML");
    }
  });
});
