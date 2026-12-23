import { beforeAll, describe, expect, it } from "vitest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import type {
  ControlCenterSnapshot,
  SnapshotLiveTask,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";
import { buildOverviewViewModel, taskMatchesScope } from "../src/control-center/ui/viewmodel/overview.js";
import { formatShortDate, formatTokens } from "../src/control-center/ui/format.js";

const spec = (p: string): string => p;
const load = async (p: string): Promise<any> => import(spec(p));
(globalThis as any).React = { createElement: h, Fragment: (p: any) => p?.children ?? null };

let QuotaStrip: any;
let parseGoQuotaSummary: any;
let OverviewScreen: any;

beforeAll(async () => {
  const quota = await load("../src/control-center/ui/components/QuotaStrip.js");
  QuotaStrip = quota.QuotaStrip;
  parseGoQuotaSummary = quota.parseGoQuotaSummary;
  OverviewScreen = (await load("../src/control-center/ui/screens/Overview.js")).OverviewScreen;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const XSS = `<script>alert(1)</script>`;
const NOW = 1_700_000_000_000;

function quotaWindow(percent: number, status = "ok", resetsAt: string | null = null) {
  return { status, percent, resetsAt };
}

describe("QuotaStrip (adaptive OpenCode Go quota)", () => {
  const resets = "2026-01-08T10:30:00Z";
  const fullDoctor = {
    opencodeGoAccounts: [
      {
        id: "cred_active", label: "Work", active: true, healthy: true, bottleneckPercent: 80,
        rolling: quotaWindow(42, "ok", resets),
        weekly: quotaWindow(80, "ok", resets),
        monthly: quotaWindow(100, "rate-limited", resets),
      },
      { id: "cred_b1", label: "Backup One", active: false, healthy: true, bottleneckPercent: 10 },
      { id: "cred_b2", label: "Backup Two", active: false, healthy: false, bottleneckPercent: 100 },
      { id: "cred_b3", label: "Backup Three", active: false, healthy: false, bottleneckPercent: 100 },
    ],
  };

  it("hides completely for non-Go users (missing or empty accounts) and malformed payloads", () => {
    expect(parseGoQuotaSummary(null).available).toBe(false);
    expect(parseGoQuotaSummary({}).available).toBe(false);
    expect(parseGoQuotaSummary({ opencodeGoAccounts: [] }).available).toBe(false);
    expect(parseGoQuotaSummary("garbage").available).toBe(false);
    expect(render(h(QuotaStrip, { doctor: null }))).toBe("");
    expect(render(h(QuotaStrip, { doctor: {} }))).toBe("");
    expect(render(h(QuotaStrip, { doctor: { opencodeGoAccounts: [] } }))).toBe("");
    expect(render(h(QuotaStrip, { doctor: { opencodeGoAccounts: [] } }))).not.toContain("cc-quota-card");
  });

  it("renders active account, Healthy badge, rolling/weekly/monthly bars, local reset dates and backup summary", () => {
    const parsed = parseGoQuotaSummary(fullDoctor);
    expect(parsed.available).toBe(true);
    expect(parsed.active).toMatchObject({ id: "cred_active", label: "Work", healthy: true });
    expect(parsed.active.windows.map((w: any) => w.key)).toEqual(["rolling", "weekly", "monthly"]);
    expect(parsed.backups).toHaveLength(3);
    expect(parsed.backupSummary).toBe("1 healthy backup · 2 limited");

    const html = render(h(QuotaStrip, { doctor: fullDoctor }));
    expect(html).toContain("cc-card cc-quota-card");
    expect(html).toContain("cc-quota-windows");
    expect(html).toContain("Work");
    expect(html).toContain("Healthy");
    expect(html).not.toContain("Rate-limited");
    for (const label of ["Rolling", "Weekly", "Monthly"]) expect(html).toContain(label);
    expect(html).toContain("42%");
    expect(html).toContain("80%");
    expect(html).toContain("100%");
    expect(html).toContain(formatShortDate(resets));
    expect(html).toContain("cc-quota-fill-ok");
    expect(html).toContain("cc-quota-fill-warn");
    expect(html).toContain("cc-quota-fill-danger");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("1 healthy backup · 2 limited");
  });

  it("renders a clean single-line source-unavailable status for restricted/model-only keys", () => {
    const restricted = {
      opencodeGoAccounts: [
        { id: "cred_restricted", label: "Key-Only", active: true, healthy: false, bottleneckPercent: null, percent: 0 },
      ],
    };
    const parsed = parseGoQuotaSummary(restricted);
    expect(parsed.active.detailUnavailable).toBe(true);
    expect(parsed.active.windows).toEqual([]);
    const html = render(h(QuotaStrip, { doctor: restricted }));
    expect(html).toContain("cc-quota-card");
    expect(html).toContain("Key-Only");
    expect(html).toContain("Quota details unavailable for this API key scope");
    expect(html).not.toContain("cc-quota-bar");
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain("Rate-limited");
    expect(html).not.toContain("0%");
  });

  it("escapes untrusted labels and never leaks credential material", () => {
    const xssDoctor = {
      opencodeGoAccounts: [
        {
          id: "cred_x", label: XSS, value: "SECRET-VALUE", apiKey: "SECRET-KEY", active: true, healthy: false,
          bottleneckPercent: 100,
          rolling: quotaWindow(100, "rate-limited", resets),
          weekly: quotaWindow(10, "ok", resets),
          monthly: quotaWindow(20, "ok", resets),
        },
      ],
    };
    const html = render(h(QuotaStrip, { doctor: xssDoctor }));
    expect(html).toContain("Rate-limited");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("SECRET-VALUE");
    expect(html).not.toContain("SECRET-KEY");
  });

  it("separates healthy, limited and quota-unavailable backups and keeps the summary for restricted active keys", () => {
    const doctor = {
      opencodeGoAccounts: [
        { id: "cred_active_r", label: "Restricted Active", active: true, healthy: false, bottleneckPercent: null, percent: 0 },
        { id: "cred_b_ok", label: "Healthy Backup", active: false, healthy: true, bottleneckPercent: 10 },
        { id: "cred_b_lim", label: "Limited Backup", active: false, healthy: false, bottleneckPercent: 90 },
        { id: "cred_b_unk", label: "Unknown Backup", active: false, healthy: false, bottleneckPercent: null },
      ],
    };
    const parsed = parseGoQuotaSummary(doctor);
    expect(parsed.active).toMatchObject({ id: "cred_active_r", usageAvailable: false, detailUnavailable: true });
    expect(parsed.backupSummary).toBe("1 healthy backup · 1 limited · 1 quota unavailable");
    const html = render(h(QuotaStrip, { doctor }));
    expect(html).toContain("Quota details unavailable for this API key scope");
    expect(html).toContain("1 healthy backup · 1 limited · 1 quota unavailable");
    expect(html).not.toContain("0%");
  });

  it("picks the first non-empty account array, ignores ambiguous percent fallback, and caps labels at 64 chars", () => {
    const fallback = parseGoQuotaSummary({
      opencodeGoAccounts: [],
      accounts: [{ id: "cred_acct", label: "Accounts Fallback", active: true, healthy: true, bottleneckPercent: 25 }],
    });
    expect(fallback.active).toMatchObject({ id: "cred_acct", label: "Accounts Fallback", bottleneckPercent: 25 });
    const pctOnly = parseGoQuotaSummary({
      opencodeGoAccounts: [{ id: "cred_pct", label: "Percent Only", active: true, healthy: true, percent: 55 }],
    });
    expect(pctOnly.active).toMatchObject({ bottleneckPercent: null, detailUnavailable: true, windows: [] });
    expect(render(h(QuotaStrip, { doctor: {
      opencodeGoAccounts: [{ id: "cred_pct", label: "Percent Only", active: true, healthy: true, percent: 55 }],
    } }))).not.toContain("55%");
    const longId = "i".repeat(120);
    const longLabel = "L".repeat(120);
    const capped = parseGoQuotaSummary({
      opencodeGoAccounts: [{ id: longId, label: longLabel, active: true, healthy: true, bottleneckPercent: 10 }],
    });
    expect(capped.active?.id).toHaveLength(64);
    expect(capped.active?.label).toHaveLength(64);
    const cappedHtml = render(h(QuotaStrip, { doctor: {
      opencodeGoAccounts: [{ id: longId, label: longLabel, active: true, healthy: true, bottleneckPercent: 10 }],
    } }));
    expect(cappedHtml).not.toContain("i".repeat(65));
    expect(cappedHtml).not.toContain("L".repeat(65));
  });
});

function mkTask(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: { ok: true, verifiedByToolEvents: true, commands: ["npm test", "npm run lint"] },
    integrationState: "unintegrated", acceptance: "unobservable", filesChangedCount: 2, source: "persisted",
    ...overrides,
  };
}

function mkLive(overrides: Partial<SnapshotLiveTask> = {}): SnapshotLiveTask {
  return {
    taskId: "tsk_live", instanceId: "inst-a", workspaceId: "ws-a", role: "coder", baseRole: "coder",
    modelUsed: "mock/m1", status: "running", phase: "running", startedAt: NOW - 10_000, lastEventAt: NOW,
    toolCount: 15, toolCounts: { read: 12, write: 2, shell: 1, other: 0 }, touchedCount: 2,
    touchedFiles: ["src/a.ts", "src/b.ts"], lastTool: "edit", lastBreadcrumb: "edit src/app.ts",
    reasoningChars: 1200, outputChars: null, stale: false, liveness: "alive", ...overrides,
  };
}

function mkSnapshot(overrides: Partial<ControlCenterSnapshot> = {}): ControlCenterSnapshot {
  const tasks = overrides.tasks ?? [];
  return {
    seq: 2, asOf: NOW,
    workspaces: [
      { workspaceId: "ws-a", label: "Alpha", taskCount: 3, liveTaskCount: 1, instanceIds: ["inst-a"] },
      { workspaceId: "ws-b", label: "Beta", taskCount: 2, liveTaskCount: 0, instanceIds: [] },
    ],
    instances: [{
      instanceId: "inst-a", pid: 4242, pidStartTime: "start", pidReuse: "verified", alive: true,
      liveness: "alive", stale: false, updatedAt: NOW, ageMs: 500, tasks: [], taskCount: 1,
      runtime: { globalSlots: { active: 1, limit: 4, waiting: 1 }, activeCooldowns: [{ scope: "model", key: "mock/m1", untilMs: NOW + 60_000 }] },
    }],
    tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: 4, coldCount: 1, totalRetained: 5, indexBytes: 999 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 1, leases: 0, workspaces: 2, attention: 0, hotCount: 4, coldCount: 1 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW }, ...overrides,
  };
}

describe("Overview viewmodel aggregate telemetry (G08 honest)", () => {
  const tasks = [
    mkTask({ taskId: "tsk_a", summaryExcerpt: "Implemented cockpit", verification: { ok: true, commands: ["npm test", "npm run lint"] }, filesChangedCount: 2 }),
    mkTask({
      taskId: "tsk_b", summaryExcerpt: "Unverified subscription task", costUsd: null, costProvenance: "unknown",
      tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
      verification: null, filesChangedCount: 0,
    }),
    mkTask({
      taskId: "tsk_c", costUsd: 1.25, costProvenance: "measured", filesChangedCount: 3,
      tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 100, cacheWrite: 0, total: 250 },
      verification: { ok: false, commands: ["npm test"] },
    }),
    mkTask({
      taskId: "tsk_live", status: "running", finishedAt: null, costUsd: null, costProvenance: "unknown",
      tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null }, verification: null,
    }),
  ];
  const snap = mkSnapshot({
    tasks,
    liveTasks: [mkLive({ lastTool: "edit", lastBreadcrumb: "edit src/app.ts", toolCounts: { read: 12, write: 2, shell: 1, other: 0 }, touchedCount: 2 })],
  });

  it("aggregates token totals, cache hit rate from reported fields, and measured cost totals", () => {
    const vm = buildOverviewViewModel(snap, {});
    expect(vm.tokenSummary).toEqual({
      totalTokens: 660,
      cacheHitRate: 66.7,
      cacheHitLabel: "66.7%",
      hasMeasuredCost: true,
      measuredCostUsd: 1.25,
      knownTokenTasks: 2,
      totalTasks: 4,
    });
    expect(vm.workspaces).toEqual([
      { workspaceId: "ws-a", label: "Alpha", taskCount: 3, liveTaskCount: 1 },
      { workspaceId: "ws-b", label: "Beta", taskCount: 2, liveTaskCount: 0 },
    ]);
  });

  it("enriches active workers with live breadcrumb, tool counts, touched count and last tool", () => {
    const vm = buildOverviewViewModel(snap, {});
    const worker = vm.activeWorkers.find((w) => w.taskId === "tsk_live");
    expect(worker).toMatchObject({
      lastTool: "edit",
      toolCounts: { read: 12, write: 2, shell: 1, other: 0 },
      touchedCount: 2,
      lastBreadcrumb: "edit src/app.ts",
    });
  });

  it("enriches recent completions with token/cache, files and verification fields", () => {
    const vm = buildOverviewViewModel(snap, {});
    expect(vm.recentCompletions.find((c) => c.taskId === "tsk_a")).toMatchObject({
      tokensTotal: 410, cacheHitPct: 75, filesChangedCount: 2, verifiedOk: true, verifiedCommandsCount: 2,
    });
    expect(vm.recentCompletions.find((c) => c.taskId === "tsk_b")).toMatchObject({
      tokensTotal: null, cacheHitPct: null, filesChangedCount: 0, verifiedOk: null, verifiedCommandsCount: 0,
    });
    expect(vm.recentCompletions.find((c) => c.taskId === "tsk_c")).toMatchObject({
      tokensTotal: 250, cacheHitPct: 50, filesChangedCount: 3, verifiedOk: false, verifiedCommandsCount: 1,
    });
  });

  it("keeps missing tokens and cost honest (null, never fabricated zeros)", () => {
    const missing = mkSnapshot({
      workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: 1, liveTaskCount: 0, instanceIds: [] }],
      tasks: [mkTask({
        taskId: "tsk_missing", costUsd: null, costProvenance: "unknown", verification: null,
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
      })],
    });
    const vm = buildOverviewViewModel(missing, {});
    expect(vm.tokenSummary).toMatchObject({
      totalTokens: null, cacheHitRate: null, cacheHitLabel: "Not reported",
      hasMeasuredCost: false, measuredCostUsd: null, knownTokenTasks: 0, totalTasks: 1,
    });
    const nullVm = buildOverviewViewModel(null, {});
    expect(nullVm.tokenSummary.totalTokens).toBeNull();
    expect(nullVm.workspaces).toEqual([]);
  });

  it("drills down skillsRecommended and legacy timeout attempt status", () => {
    const recommended = mkTask({
      taskId: "tsk_rec", requestedSkills: [], skillsInjected: [], skillsUsed: [], skillsRecommended: ["tdd"],
    });
    expect(taskMatchesScope(recommended, { skill: "tdd" }, null)).toBe(true);
    expect(taskMatchesScope(recommended, { skill: "other" }, null)).toBe(false);
    const legacyTimeout = mkTask({
      taskId: "tsk_to", attempts: [{ seq: 0, model: "mock/m1", status: "timeout" } as any],
    });
    expect(taskMatchesScope(legacyTimeout, { attemptStatus: "timed_out" }, null)).toBe(true);
    expect(taskMatchesScope(legacyTimeout, { attemptStatus: "timed_out", attemptModel: "mock/m1" }, null)).toBe(true);
    expect(taskMatchesScope(legacyTimeout, { attemptStatus: "failed" }, null)).toBe(false);
  });
});

describe("OverviewScreen cockpit SSR", () => {
  const cockpitSnap = mkSnapshot({
    tasks: [
      mkTask({ taskId: "tsk_run", status: "running", finishedAt: null, workspaceId: "ws-a" }),
      mkTask({ taskId: "tsk_done", summaryExcerpt: "Implemented cockpit", workspaceId: "ws-a", costUsd: 0, costProvenance: "measured", filesChangedCount: 3 }),
      mkTask({
        taskId: "tsk_sub", summaryExcerpt: "Subscription task", workspaceId: "ws-a", costUsd: null, costProvenance: "unknown",
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null }, verification: null, filesChangedCount: 0,
      }),
    ],
    liveTasks: [mkLive({ taskId: "tsk_run", lastTool: "edit", lastBreadcrumb: "edit src/overview.tsx", toolCounts: { read: 12, write: 2, shell: 1, other: 0 }, touchedCount: 2 })],
  });

  it("renders compact operational health KPIs without storage jargon", () => {
    const html = render(h(OverviewScreen, { snapshot: cockpitSnap, scope: { ws: "ws-a" }, onSelectTask: noop }));
    expect(html).toContain("Health / Capacity");
    expect(html).toContain("Active");
    expect(html).toContain("Queued");
    expect(html).toContain("Attention");
    expect(html).toContain("Tasks");
    expect(html).toContain("Tokens / Cache");
    expect(html).toContain("820 · 75% cache");
    expect(html).toContain("Measured cost");
    expect(html).toContain("Measured $0.00");
    expect(html).toContain("1/4 active, 1 waiting");
    expect(html).toContain("Active cooldowns");
    expect(html).not.toContain(">Hot<");
    expect(html).not.toContain(">Cold<");
    expect(html).not.toContain("Sample 1/2 live of retained");
  });

  it("renders workspace quick-filter chips that toggle the ws scope", () => {
    const html = render(h(OverviewScreen, { snapshot: cockpitSnap, scope: { ws: "ws-a" }, onSelectTask: noop }));
    expect(html).toContain("cc-ws-strip");
    expect(html).toContain("cc-ws-chip");
    expect(html).toContain("Alpha · 3");
    expect(html).toContain("Beta · 2");
    expect(html).toContain('href="#/overview"');
    expect(html).toContain('href="#/overview?ws=ws-b"');
    const single = mkSnapshot({ ...cockpitSnap, workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: 3, liveTaskCount: 1, instanceIds: [] }] });
    expect(render(h(OverviewScreen, { snapshot: single, scope: {}, onSelectTask: noop }))).not.toContain("cc-ws-strip");
  });

  it("renders live worker breadcrumbs, tool mix, touched files and missing telemetry fallbacks", () => {
    const html = render(h(OverviewScreen, { snapshot: cockpitSnap, scope: {}, onSelectTask: noop }));
    expect(html).toContain("cc-live-crumb");
    expect(html).toContain("edit src/overview.tsx");
    expect(html).toContain("cc-tool-mix");
    expect(html).toContain("12r · 2w · 1sh");
    expect(html).toContain("2 files");
    const missing = mkSnapshot({
      workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: 1, liveTaskCount: 1, instanceIds: [] }],
      tasks: [mkTask({ taskId: "tsk_run", status: "running", finishedAt: null })],
      liveTasks: [mkLive({ taskId: "tsk_run", toolCount: null, toolCounts: undefined, touchedCount: null, lastBreadcrumb: null, lastTool: null })],
    });
    const mhtml = render(h(OverviewScreen, { snapshot: missing, scope: {}, onSelectTask: noop }));
    expect(mhtml).toContain("Not reported");
    expect(mhtml).not.toContain("cc-live-crumb");
  });

  it("adaptive completions: summary leads, Cost column when measured cost exists, Acceptance stays visible", () => {
    const html = render(h(OverviewScreen, { snapshot: cockpitSnap, scope: {}, onSelectTask: noop }));
    expect(html).toContain("cc-task-primary");
    expect(html).toContain("cc-task-id-sub");
    const summaryIndex = html.indexOf("Implemented cockpit");
    const taskIdIndex = html.indexOf("tsk_done");
    expect(summaryIndex).toBeGreaterThan(-1);
    expect(taskIdIndex).toBeGreaterThan(summaryIndex);
    expect(html).toContain("<th>Cost</th>");
    expect(html).toContain("Measured $0.00");
    expect(html).toContain("Subscription / Unknown");
    expect(html).toContain("Acceptance: Unobservable");
    expect(html).toContain("Verified");
    expect(html).toContain("3 files");
  });

  it("adaptive completions: all-subscription scope swaps Cost for Tokens / Cache and shows one header note", () => {
    const subSnap = mkSnapshot({
      workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: 1, liveTaskCount: 0, instanceIds: [] }],
      tasks: [mkTask({
        taskId: "tsk_sub", summaryExcerpt: "Subscription only work", costUsd: null, costProvenance: "unknown",
        tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 1000 },
      })],
    });
    const html = render(h(OverviewScreen, { snapshot: subSnap, scope: {}, onSelectTask: noop }));
    expect(html).toContain("Subscription / unbilled usage");
    expect(html).toContain("Tokens / Cache");
    expect(html).toContain(formatTokens(1000));
    expect(html).toContain("75% cache");
    expect(html).not.toContain("Subscription / Unknown");
    expect(html).not.toContain("Measured cost");
    expect(html).not.toContain("<th>Cost</th>");
    expect(html).toContain("Acceptance: Unobservable");
  });

  it("renders Not reported for missing scope tokens and escapes all untrusted text", () => {
    const xssSnap = mkSnapshot({
      workspaces: [
        { workspaceId: "ws-a", label: XSS, taskCount: 1, liveTaskCount: 1, instanceIds: [] },
        { workspaceId: "ws-b", label: "Other", taskCount: 1, liveTaskCount: 0, instanceIds: [] },
      ],
      tasks: [mkTask({
        taskId: "tsk_x", status: "running", finishedAt: null, workspaceId: "ws-a", summaryExcerpt: XSS,
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
      })],
      liveTasks: [mkLive({ taskId: "tsk_x", lastBreadcrumb: `<img src=x onerror=alert(1)>` })],
    });
    const html = render(h(OverviewScreen, { snapshot: xssSnap, scope: {}, onSelectTask: noop }));
    expect(html).toContain("Not reported");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
  });
});
