import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { buildTasksViewModel } from "../src/control-center/ui/viewmodel/tasks.js";
import { formatDuration } from "../src/control-center/ui/format.js";
import type {
  ControlCenterSnapshot,
  SnapshotTaskSummary,
} from "../src/control-center/snapshot/types.js";

// .tsx screens load through non-literal specifiers (same pattern as
// control-center-ui-render.test.ts) so the server tsconfig never pulls JSX in.
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

let TasksScreen: any;
let TaskDetailScreen: any;
let selectedTaskSignature: any;
let verificationMilestoneLabel: any;
let SummaryPanel: any;
let TimelinePanel: any;
let tabLabel: any;
let tabIsEmpty: any;

beforeAll(async () => {
  const load = async (p: string): Promise<any> => import(spec(p));
  TasksScreen = (await load("../src/control-center/ui/screens/Tasks.js")).TasksScreen;
  const tabs = await load("../src/control-center/ui/screens/TaskDetailTabs.js");
  SummaryPanel = tabs.SummaryPanel;
  TimelinePanel = tabs.TimelinePanel;
  const detail = await load("../src/control-center/ui/screens/TaskDetail.js");
  TaskDetailScreen = detail.TaskDetailScreen;
  selectedTaskSignature = detail.selectedTaskSignature;
  verificationMilestoneLabel = detail.verificationMilestoneLabel;
  tabLabel = detail.tabLabel;
  tabIsEmpty = detail.tabIsEmpty;
});

const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;
const NOW = 1_700_000_000_000;
const XSS = "<script>alert(1)</script>";

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_a", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: null,
    integrationState: "unintegrated", acceptance: "unobservable", filesChangedCount: 1, source: "persisted",
    ...overrides,
  };
}

function snapshot(tasks: SnapshotTaskSummary[]): ControlCenterSnapshot {
  return {
    seq: 1, asOf: NOW,
    workspaces: [{ workspaceId: "ws-a", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW },
  };
}

describe("tasks view-model D2 additive fields", () => {
  it("derives tokensTotal, cacheHitPct, filesChangedCount, errorExcerpt and hasMeasuredCost honestly", () => {
    const vm = buildTasksViewModel(snapshot([
      task({
        taskId: "tsk_m",
        tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
        costUsd: 0, costProvenance: "measured", filesChangedCount: 3, error: `${XSS}\nsecond line`,
      }),
      task({
        taskId: "tsk_u",
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
        sessionReused: true, costUsd: null, costProvenance: "unknown", filesChangedCount: 0, error: null,
      }),
    ]), {});

    expect(vm.hasMeasuredCost).toBe(true);
    const m = vm.rows.find((r) => r.taskId === "tsk_m");
    expect(m).toMatchObject({ tokensTotal: 410, cacheHitPct: 75, filesChangedCount: 3, hasMeasuredCost: true });
    expect(m?.errorExcerpt).toContain("<script>alert(1)</script>");
    expect(m?.errorExcerpt).not.toContain("second line");

    const u = vm.rows.find((r) => r.taskId === "tsk_u");
    expect(u).toMatchObject({ tokensTotal: null, cacheHitPct: null, filesChangedCount: 0, errorExcerpt: null, hasMeasuredCost: false });
    // Session reuse is continuity only — never proof or source of a cache hit.
    expect(u?.sessionReused).toBe(true);
    expect(u?.cacheHitPct).toBeNull();
  });

  it("hasMeasuredCost is false for a 100% subscription/unknown scope and for a null snapshot", () => {
    const vm = buildTasksViewModel(snapshot([
      task({ taskId: "tsk_1", costUsd: null, costProvenance: "unknown" }),
      task({ taskId: "tsk_2", costUsd: null, costProvenance: undefined }),
    ]), {});
    expect(vm.hasMeasuredCost).toBe(false);
    expect(vm.rows.every((r) => r.hasMeasuredCost === false)).toBe(true);
    expect(buildTasksViewModel(null, {}).hasMeasuredCost).toBe(false);
  });

  it("requires a finite non-negative costUsd even when provenance is measured", () => {
    const vm = buildTasksViewModel(snapshot([
      task({ taskId: "tsk_null", costProvenance: "measured", costUsd: null }),
      task({ taskId: "tsk_neg", costProvenance: "measured", costUsd: -1 }),
      task({ taskId: "tsk_nan", costProvenance: "measured", costUsd: Number.NaN }),
    ]), {});
    expect(vm.hasMeasuredCost).toBe(false);
    expect(vm.rows.every((r) => r.hasMeasuredCost === false)).toBe(true);
  });
});

describe("TasksScreen D2 modernization", () => {
  it("renders the summary first as primary text, taskId as secondary mono badge, and drops the idle footer", () => {
    const html = render(h(TasksScreen, {
      snapshot: snapshot([
        task({ taskId: "tsk_s", summaryExcerpt: "## Outcome\n\nShipped the new tasks list." }),
        task({
          taskId: "tsk_nosum", summaryExcerpt: undefined, storageTier: "cold",
          tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 42500 },
          costUsd: null, costProvenance: "unknown", filesChangedCount: 3,
        }),
      ]),
      scope: {},
      onSelectTask: noop,
    }));
    expect(html).toContain("Shipped the new tasks list.");
    expect(html.indexOf("Shipped the new tasks list.")).toBeLessThan(html.indexOf("tsk_s"));
    expect(html).toContain("tsk_nosum");
    expect(html).toContain("Cold — ledger only");
    expect(html).not.toContain("Idle — no active workers");
  });

  it("keeps the Cost column with CostBadge when measured cost exists", () => {
    const html = render(h(TasksScreen, {
      snapshot: snapshot([task({ taskId: "tsk_measured", costUsd: 0, costProvenance: "measured" })]),
      scope: {},
      onSelectTask: noop,
    }));
    expect(html).toContain("Measured $0.00");
    expect(html).toContain(">Cost<");
    expect(html).not.toContain("Tokens / Cache");
    expect(html).not.toContain("Subscription / unbilled usage");
  });

  it("swaps Cost for Tokens / Cache with a single subscription note when no task has measured cost", () => {
    const html = render(h(TasksScreen, {
      snapshot: snapshot([
        task({
          taskId: "tsk_sub",
          costUsd: null, costProvenance: "unknown",
          tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
          filesChangedCount: 3,
        }),
      ]),
      scope: {},
      onSelectTask: noop,
    }));
    expect(html).toContain("Tokens / Cache");
    expect(html).toContain("Subscription / unbilled usage");
    expect(html).toContain("410");
    expect(html).toContain("75% cache");
    expect(html).toContain("3 files");
    expect(html).not.toContain(">Cost<");
    expect(html).not.toContain("Subscription / Unknown");
  });
});

describe("SummaryPanel DUV hierarchy and clean vocabulary", () => {
  const files = Array.from({ length: 23 }, (_, i) => `src/file-${i + 1}.ts`);

  it("puts error/warnings first, shows outcome/files/verification, clean headings, human durations and collapsed lineage", () => {
    const detail: any = {
      taskId: "tsk_duv", role: "coder", baseRole: "coder", status: "failed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW - 10_000,
      queueMs: 65_000, executionMs: 296_842,
      errorCategory: "provider_error", error: XSS,
      warnings: ["<img src=x onerror=alert(1)>"],
      filesChanged: files, filesChangedCount: files.length,
      verification: { ok: false, commands: ["npm test", "<script>cmd()</script>"], failedTests: ["<b>suite</b> fails"] },
      tokens: { input: 42_500, output: 1_200, reasoning: 0, cacheRead: 7_500, cacheWrite: 0, total: 51_200 },
      tokenPresence: { reported: ["input", "output", "reasoning", "cacheRead", "total"], omitted: [] },
      costUsd: null, costProvenance: "unknown",
      lastTool: "read_file", toolCounts: { read: 12, write: 2, shell: 1, other: 0 },
      lastBreadcrumb: "<script>crumb()</script>",
      sessionReused: false,
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop }));

    // Clean headings, no internal research jargon.
    expect(html).not.toContain("G02");
    expect(html).not.toContain("G08");
    expect(html).toContain("Tokens &amp; Cost");

    // DUV order: error/warnings first, then outcome/files/verify, metadata, tokens, skills, lineage.
    expect(html).toContain('role="alert"');
    expect(html).toContain("provider_error");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    const idxErr = html.indexOf("provider_error");
    const idxOutcome = html.indexOf("Outcome, Changed Files &amp; Verification");
    const idxMeta = html.indexOf("Metadata &amp; Live Activity");
    const idxTokens = html.indexOf("Tokens &amp; Cost");
    const idxSkills = html.indexOf(">Skills<");
    const idxStandalone = html.indexOf("Standalone run — no batch, dependency, or rotation lineage");
    expect(idxErr).toBeGreaterThanOrEqual(0);
    expect(idxErr).toBeLessThan(idxOutcome);
    expect(idxOutcome).toBeLessThan(idxMeta);
    expect(idxMeta).toBeLessThan(idxTokens);
    expect(idxTokens).toBeLessThan(idxSkills);
    expect(idxSkills).toBeLessThan(idxStandalone);

    // Bounded file list + verification details (escaped).
    expect(html).toContain("src/file-20.ts");
    expect(html).not.toContain("src/file-21.ts");
    expect(html).toContain("+3 more");
    expect(html).toContain("Failed");
    expect(html).toContain("npm test");
    expect(html).toContain("&lt;script>cmd()&lt;/script>");
    expect(html).toContain("&lt;b>suite&lt;/b> fails");

    // Human durations only.
    expect(html).toContain(formatDuration(65_000));
    expect(html).toContain(formatDuration(296_842));
    expect(html).not.toContain("65000 ms");
    expect(html).not.toContain("296842 ms");

    // Metadata & live activity.
    expect(html).toContain("Subscription / Unknown");
    expect(html).toContain("read_file");
    expect(html).toContain("12r · 2w · 1sh");
    expect(html).toContain("&lt;script>crumb()&lt;/script>");

    // Tokens formatted, cache strictly from reported tokens, exact reasoning-0 caveat.
    expect(html).toContain("42.5k");
    expect(html).toContain("1.2k");
    expect(html).toContain("7.5k");
    expect(html).toContain("15% cache");
    expect(html).toContain("0 reported (provider accounting unknown — may be folded into output or omitted)");
    expect(html).toContain("reported [input, output, reasoning, cacheRead, total] · omitted []");

    // All four skill stages empty -> compact muted line, no repetitive "none".
    expect(html).toContain("No skills recorded");
    expect(html).not.toContain(": none");

    // All five lineage fields empty -> single compact standalone line.
    expect(html).toContain("Standalone run — no batch, dependency, or rotation lineage");
    expect(html).not.toContain("Depends on:");
  });

  it("renders full lineage when any lineage field is present, highlights non-empty skills, and Verified badge on ok=true", () => {
    const detail: any = {
      taskId: "tsk_full", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW - 10_000,
      queueMs: 0, executionMs: 1_000,
      batchId: "bat_9", batchWave: 2,
      dependsOnTaskIds: ["tsk_b1"], handoffFromTaskIds: ["tsk_b0"],
      previousSessionIds: ["ses_old"], rotationReason: "context_saturated",
      verification: { ok: true, commands: ["npm test"] },
      tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: null },
      tokenPresence: { reported: ["input"], omitted: ["reasoning"] },
      costUsd: 1.23, costProvenance: "measured",
      requestedSkills: ["tdd"], skillsInjected: ["tdd"], skillsRecommended: [], skillsUsed: ["tdd"],
      pendingQuestion: XSS,
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop }));
    expect(html).toContain("Execution &amp; Lineage");
    expect(html).toContain("bat_9");
    expect(html).toContain("wave 2");
    expect(html).toContain("tsk_b1");
    expect(html).toContain("tsk_b0");
    expect(html).toContain("ses_old");
    expect(html).toContain("context_saturated");
    expect(html).not.toContain("Standalone run — no batch, dependency, or rotation lineage");
    expect(html).toContain("Measured $1.23");
    expect(html).toContain("Verified");
    expect(html).toContain("Used: tdd");
    expect(html).not.toContain("Injected: none");
    expect(html).toContain("&lt;script>alert(1)&lt;/script>");
  });

  it("hides the zero-reasoning caveat when reasoning is omitted", () => {
    const detail: any = {
      taskId: "tsk_omit", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW - 10_000,
      tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
      tokenPresence: { reported: ["input", "output", "cacheRead", "total"], omitted: ["reasoning"] },
    };
    const html = render(h(SummaryPanel, { task: detail, onSelectTask: noop }));
    expect(html).not.toContain("provider accounting unknown");
  });

  it("formats TimelinePanel attempt durations with formatDuration", () => {
    const detail: any = {
      taskId: "tsk_t", attempts: [
        { seq: 0, model: "mock/m1", status: "completed", durationMs: 3_900_000 },
        { seq: 1, model: "mock/m2", status: "failed", errorCategory: "rate_limit", durationMs: 5 },
      ],
    };
    const html = render(h(TimelinePanel, { task: detail }));
    expect(html).toContain("1h 05m");
    expect(html).toContain("5 ms");
    expect(html).not.toContain("3900000 ms");
    expect(html).toContain("rate_limit");
  });
});

describe("TaskDetail tab badges and empty tabs", () => {
  it("keeps all six tab labels with summary selected under SSR", () => {
    const html = render(h(TaskDetailScreen, {
      taskId: "tsk_a", tab: undefined, snapshot: snapshot([task()]), scope: {},
      onChangeTab: noop, onSelectTask: noop, onBack: noop, onOpenCollab: noop,
    }));
    for (const tab of ["summary", "timeline", "logs", "native", "worktree", "collab"]) expect(html).toContain(tab);
    expect(html).toContain('aria-selected="true"');
  });

  it("adds timeline attempt counts and marks empty worktree/collab tabs", () => {
    expect(tabLabel("timeline", { attempts: [{ seq: 0 }, { seq: 1 }] })).toBe("timeline (2)");
    expect(tabLabel("timeline", { attempts: [] })).toBe("timeline");
    expect(tabLabel("summary", { attempts: [{ seq: 0 }] })).toBe("summary");
    expect(tabIsEmpty("worktree", { integrationState: null })).toBe(true);
    expect(tabIsEmpty("worktree", { integrationState: "unintegrated" })).toBe(false);
    expect(tabIsEmpty("collab", { collaborationGroupId: null })).toBe(true);
    expect(tabIsEmpty("collab", { collaborationGroupId: "grp_1" })).toBe(false);
    expect(tabIsEmpty("summary", { integrationState: null, collaborationGroupId: null })).toBe(false);
  });

  it("keeps null verification distinct from failed and from verified", () => {
    expect(verificationMilestoneLabel(null)).toBe("Verification: Not recorded");
    expect(verificationMilestoneLabel({ ok: null, commands: [] })).toBe("Verification: Not recorded");
    expect(verificationMilestoneLabel({ ok: false, commands: ["npm test"] })).toBe("Verification: failed");
    expect(verificationMilestoneLabel({ ok: true, commands: ["npm test"] })).toBe("Verification: Verified: 1 cmds exit 0");
    expect(verificationMilestoneLabel({ ok: true, commands: [] })).toBe("Verification: Verified");
  });

  it("includes live lastTool, touchedCount and lastBreadcrumb in selectedTaskSignature", () => {
    const base: any = {
      ...snapshot([task({ taskId: "tsk_d" })]),
      liveTasks: [{
        taskId: "tsk_d", status: "running", phase: "running", lastEventAt: NOW, toolCount: 1,
        lastTool: "edit", touchedCount: 1, lastBreadcrumb: "edit src/a.ts",
      }],
    };
    const sig = selectedTaskSignature(base, "tsk_d");
    expect(sig).toBeTruthy();
    for (const patch of [{ lastTool: "read" }, { touchedCount: 2 }, { lastBreadcrumb: "read src/b.ts" }]) {
      const next = { ...base, liveTasks: [{ ...base.liveTasks[0], ...patch }] };
      expect(selectedTaskSignature(next, "tsk_d")).not.toBe(sig);
    }
  });
});
