import { beforeAll, describe, expect, it } from "vitest";
import { Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import type { ControlCenterSnapshot, SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";
import {
  buildMilestones,
  buildOverviewViewModel,
} from "../src/control-center/ui/viewmodel/overview.js";
import { buildRecoveryViewModel } from "../src/control-center/ui/viewmodel/recovery.js";
import { normalizeTaskDetail } from "../src/control-center/ui/detail.js";

// .tsx UI modules load through non-literal specifiers so root tsconfig does not pull JSX in.
const spec = (p: string): string => p;
(globalThis as any).React = { createElement: h, Fragment };

const NOW = 1_700_000_000_000;
const render = (node: any): string => renderToString(node);
const noop = (): void => undefined;

let States: any;
let OverviewScreen: any;
let TaskDetailModule: any;

beforeAll(async () => {
  States = await import(spec("../src/control-center/ui/components/States.js"));
  OverviewScreen = (await import(spec("../src/control-center/ui/screens/Overview.js"))).OverviewScreen;
  TaskDetailModule = await import(spec("../src/control-center/ui/screens/TaskDetail.js"));
});

async function milestonesModule(): Promise<any> {
  return import(spec("../src/control-center/ui/viewmodel/milestones.js"));
}

function task(overrides: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_1", workspaceId: "ws-a", instanceId: "inst-a", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "mock/m1", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000,
    updatedAt: NOW - 5_000, finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000,
    dependencyWaitMs: 0, toolCount: 3,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 300, cacheWrite: 0, total: 410 },
    costUsd: 0, costProvenance: "measured", error: null, errorCategory: null,
    turnGenerationLegacy: false, storageTier: "hot", verification: null,
    integrationState: null, acceptance: "unobservable", filesChangedCount: 0, source: "persisted",
    ...overrides,
  };
}

function snapshot(
  tasks: SnapshotTaskSummary[],
  overrides: Partial<ControlCenterSnapshot> = {},
): ControlCenterSnapshot {
  return {
    seq: 1, asOf: NOW,
    workspaces: [{ workspaceId: "ws-a", label: "Alpha", taskCount: tasks.length, liveTaskCount: 0, instanceIds: ["inst-a"] }],
    instances: [], tasks, taskSummaries: tasks, liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: tasks.length, coldCount: 0, totalRetained: tasks.length, indexBytes: 1 },
    counts: { totalTasks: tasks.length, liveTasks: 0, instances: 0, leases: 0, workspaces: 1, attention: 0, hotCount: tasks.length, coldCount: 0 },
    sources: { indexAsOf: NOW, liveAsOf: NOW, leasesAsOf: NOW }, ...overrides,
  };
}

describe("milestones helper module", () => {
  it("defines shell-capable and write role sets truthfully", async () => {
    const m = await milestonesModule();
    expect([...m.SHELL_CAPABLE_ROLES].sort()).toEqual(["coder", "designer"]);
    expect([...m.WRITE_ROLES].sort()).toEqual(["coder", "designer", "writer"]);
  });

  it("is re-exported from overview so existing imports keep working", async () => {
    const m = await milestonesModule();
    const overview = await import(spec("../src/control-center/ui/viewmodel/overview.js"));
    expect(overview.buildMilestones).toBe(m.buildMilestones);
  });

  it("builds truthful verification milestones by evidence and role capability", async () => {
    const m = await milestonesModule();
    const verified = m.buildVerificationMilestone({ ok: true, commands: ["npm test"] }, "coder");
    expect(verified).toMatchObject({
      key: "verification", state: "verified", label: "Verification: verified", observed: true,
    });
    expect(verified.detail).toContain("1 cmd");
    const failed = m.buildVerificationMilestone({ ok: false }, "coder");
    expect(failed).toMatchObject({
      key: "verification", state: "failed", label: "Verification: failed", observed: true,
    });
    for (const role of ["explorer", "architect", "sentinel", "writer", "vision"]) {
      expect(m.buildVerificationMilestone(null, role)).toMatchObject({
        state: "not_applicable", label: "Verification: N/A (no shell)",
        detail: "Not applicable — no shell tools", observed: false,
      });
    }
    for (const role of ["coder", "designer"]) {
      expect(m.buildVerificationMilestone({ ok: null }, role)).toMatchObject({
        state: "not_run", label: "Verification: Not run",
        detail: "No verification checks run", observed: false,
      });
    }
    const notRecorded = m.buildVerificationMilestone(null);
    expect(notRecorded).toMatchObject({ label: "Verification: Not recorded", observed: false });
  });

  it("reports incomplete verification when shell commands were recorded without exit status", async () => {
    const m = await milestonesModule();
    const incomplete = m.buildVerificationMilestone({ ok: null, commands: ["npm test"] }, "coder");
    expect(incomplete).toMatchObject({
      key: "verification", state: "incomplete", label: "Verification: Incomplete",
      detail: "Commands recorded without exit status",
    });
    const taskIncomplete = buildMilestones(task({ baseRole: "coder", verification: { ok: null, commands: ["npm test"] } }));
    expect(taskIncomplete[1]).toMatchObject({
      state: "incomplete", label: "Verification: Incomplete", detail: "Commands recorded without exit status",
    });
  });

  it("builds truthful integration milestones for evidence, worktree ambiguity, direct edits and read-only", async () => {
    const m = await milestonesModule();
    const real = m.buildIntegrationMilestone({
      integrationState: "isolated_changes_pending", hasWorktree: true, baseRole: "coder", filesChangedCount: 2,
    });
    expect(real).toMatchObject({
      state: "isolated_changes_pending", label: "Integration: isolated_changes_pending", observed: true,
    });
    const unknownWt = m.buildIntegrationMilestone({
      integrationState: null, hasWorktree: true, baseRole: "coder", filesChangedCount: 0,
    });
    expect(unknownWt).toMatchObject({
      state: "unknown", label: "Integration: unknown",
      detail: "Worktree integration state unknown", observed: false,
    });
    const explicitUnknown = m.buildIntegrationMilestone({
      integrationState: "unknown", hasWorktree: true, baseRole: "coder", filesChangedCount: 1,
    });
    expect(explicitUnknown).toMatchObject({ state: "unknown", label: "Integration: unknown", observed: false });
    const direct = m.buildIntegrationMilestone({
      integrationState: null, hasWorktree: false, baseRole: "writer", filesChangedCount: 2,
    });
    expect(direct).toMatchObject({
      state: "direct", label: "Integration: Direct (working tree)",
      detail: "Direct working-tree edits (no worktree)", observed: true,
    });
    const readOnly = m.buildIntegrationMilestone({
      integrationState: null, hasWorktree: false, baseRole: "explorer", filesChangedCount: 3,
    });
    expect(readOnly).toMatchObject({
      state: "not_applicable", label: "Integration: N/A (read-only)",
      detail: "Not applicable — no worktree or file edits", observed: false,
    });
    const noEdits = m.buildIntegrationMilestone({
      integrationState: null, hasWorktree: false, baseRole: "coder", filesChangedCount: 0,
    });
    expect(noEdits).toMatchObject({ state: "not_applicable", label: "Integration: N/A (read-only)", observed: false });
  });
});

describe("buildMilestones truthful task projections", () => {
  it("reports shell/read-only verification and direct/read-only integration honestly", () => {
    const explorer = buildMilestones(task({ baseRole: "explorer", role: "explorer", filesChangedCount: 0 }));
    expect(explorer.map((m) => m.key)).toEqual(["execution", "verification", "integration", "acceptance"]);
    expect(explorer[1]).toMatchObject({ state: "not_applicable", label: "Verification: N/A (no shell)", observed: false });
    expect(explorer[2]).toMatchObject({ state: "not_applicable", label: "Integration: N/A (read-only)", observed: false });

    const writer = buildMilestones(task({ baseRole: "writer", role: "writer", filesChangedCount: 2 }));
    expect(writer[1]).toMatchObject({ state: "not_applicable", label: "Verification: N/A (no shell)", observed: false });
    expect(writer[2]).toMatchObject({ state: "direct", label: "Integration: Direct (working tree)", observed: true });

    const coderNotRun = buildMilestones(task({ baseRole: "coder", filesChangedCount: 3, verification: null }));
    expect(coderNotRun[1]).toMatchObject({ state: "not_run", label: "Verification: Not run", observed: false });
    expect(coderNotRun[2]).toMatchObject({ state: "direct", label: "Integration: Direct (working tree)", observed: true });

    const coderVerified = buildMilestones(task({
      baseRole: "coder", filesChangedCount: 3, verification: { ok: true, commands: ["npm test"] },
    }));
    expect(coderVerified[1]).toMatchObject({ state: "verified", label: "Verification: verified", observed: true });
    expect(coderVerified[2]).toMatchObject({ state: "direct", label: "Integration: Direct (working tree)" });

    const failed = buildMilestones(task({ baseRole: "coder", filesChangedCount: 1, verification: { ok: false } }));
    expect(failed[1]).toMatchObject({ state: "failed", label: "Verification: failed", observed: true });
  });

  it("preserves genuine worktree ambiguity and observed worktree states", () => {
    const wtUnknown = buildMilestones(task({
      baseRole: "coder", hasWorktree: true, integrationState: null, filesChangedCount: 3,
    }));
    expect(wtUnknown[2]).toMatchObject({
      state: "unknown", label: "Integration: unknown",
      detail: "Worktree integration state unknown", observed: false,
    });
    const wtPending = buildMilestones(task({
      baseRole: "coder", hasWorktree: true, integrationState: "isolated_changes_pending", filesChangedCount: 3,
    }));
    expect(wtPending[2]).toMatchObject({
      state: "isolated_changes_pending", label: "Integration: isolated_changes_pending", observed: true,
    });
    // Legacy projection carrying only worktreeStatus.integrationState still reads as a worktree task.
    const legacyWt = buildMilestones(task({
      worktreeStatus: { integrationState: "unintegrated" }, hasWorktree: undefined, filesChangedCount: 1,
    }));
    expect(legacyWt[2]).toMatchObject({ state: "unintegrated", label: "Integration: unintegrated", observed: true });
  });
});

describe("overview view-model truthful milestones and attention tone", () => {
  it("maps verification_failed attention to the failed tone", () => {
    const snap = snapshot([task({ taskId: "tsk_vf" })], {
      attention: [{
        taskId: "tsk_vf", kind: "verification_failed", label: "Verification failed", priority: 3, rank: 2,
        workspaceId: "ws-a", instanceId: "inst-a", status: "completed", at: NOW,
      }],
    });
    const vm = buildOverviewViewModel(snap, {});
    expect(vm.attentionStack[0]).toMatchObject({
      taskId: "tsk_vf", kind: "verification_failed", label: "Verification failed", tone: "failed",
    });
  });

  it("computes worktreeTracked from hasWorktree/integrationState, not worktreeStatus presence", () => {
    const snap = snapshot([
      task({ taskId: "tsk_direct", baseRole: "coder", filesChangedCount: 2, integrationState: null, worktreeStatus: null }),
      task({ taskId: "tsk_wt_state", baseRole: "coder", integrationState: "unintegrated", worktreeStatus: undefined, filesChangedCount: 1 }),
      task({ taskId: "tsk_wt_flag", baseRole: "coder", hasWorktree: true, integrationState: null, filesChangedCount: 1 }),
      task({ taskId: "tsk_ro", baseRole: "explorer", role: "explorer", integrationState: null, filesChangedCount: 0 }),
    ]);
    const vm = buildOverviewViewModel(snap, {});
    const byId = new Map(vm.recentCompletions.map((c) => [c.taskId, c]));
    expect(byId.get("tsk_direct")?.worktreeTracked).toBe(false);
    expect(byId.get("tsk_direct")?.integrationMilestone).toMatchObject({
      state: "direct", label: "Integration: Direct (working tree)",
    });
    expect(byId.get("tsk_wt_state")?.worktreeTracked).toBe(true);
    expect(byId.get("tsk_wt_state")?.integrationMilestone).toMatchObject({ state: "unintegrated" });
    expect(byId.get("tsk_wt_flag")?.worktreeTracked).toBe(true);
    expect(byId.get("tsk_wt_flag")?.integrationMilestone).toMatchObject({
      state: "unknown", label: "Integration: unknown", observed: false,
    });
    expect(byId.get("tsk_ro")?.worktreeTracked).toBe(false);
    expect(byId.get("tsk_ro")?.integrationMilestone).toMatchObject({
      state: "not_applicable", label: "Integration: N/A (read-only)",
    });
  });
});

describe("OverviewScreen milestone noise filtering", () => {
  it("hides N/A verification and integration noise while showing direct and observed worktree labels", () => {
    const snap = snapshot([
      task({ taskId: "tsk_ro", role: "architect", baseRole: "architect", verification: null, filesChangedCount: 0 }),
      task({ taskId: "tsk_writer", role: "writer", baseRole: "writer", verification: null, filesChangedCount: 2 }),
      task({ taskId: "tsk_coder", role: "coder", baseRole: "coder", verification: null, filesChangedCount: 3 }),
      task({ taskId: "tsk_wt_pending", role: "coder", baseRole: "coder", hasWorktree: true, integrationState: "isolated_changes_pending", filesChangedCount: 1 }),
      task({ taskId: "tsk_wt_unknown", role: "coder", baseRole: "coder", hasWorktree: true, integrationState: null, filesChangedCount: 1 }),
    ]);
    const html = render(h(OverviewScreen, { snapshot: snap, scope: {}, onSelectTask: noop }));
    const recent = html.slice(html.indexOf("Recent Completions"));
    expect(recent).not.toContain("Verification: N/A (no shell)");
    expect(recent).not.toContain("Integration: N/A (read-only)");
    expect(recent).toContain("Verification: Not run");
    expect(recent).toContain("Integration: Direct (working tree)");
    expect(recent).toContain("Integration: isolated_changes_pending");
    // Exactly one genuine ambiguity remains: the worktree task with no state.
    expect((recent.match(/Integration: unknown/g) ?? []).length).toBe(1);
  });

  it("never renders Integration: unknown for non-worktree tasks", () => {
    const snap = snapshot([
      task({ taskId: "tsk_direct", role: "coder", baseRole: "coder", verification: null, filesChangedCount: 2 }),
      task({ taskId: "tsk_idle", role: "coder", baseRole: "coder", verification: null, filesChangedCount: 0 }),
      task({ taskId: "tsk_ro", role: "explorer", baseRole: "explorer", verification: null, filesChangedCount: 0 }),
    ]);
    const html = render(h(OverviewScreen, { snapshot: snap, scope: {}, onSelectTask: noop }));
    expect(html).not.toContain("Integration: unknown");
    expect(html).toContain("Integration: Direct (working tree)");
  });
});

describe("detail.hasWorktree normalization", () => {
  it("preserves hasWorktree from nested task and top-level payloads", () => {
    const base = {
      taskId: "tsk_wt", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW, integrationState: null,
    };
    expect(normalizeTaskDetail({ task: { ...base, hasWorktree: true } }).hasWorktree).toBe(true);
    expect(normalizeTaskDetail({ ...base, hasWorktree: true }).hasWorktree).toBe(true);
    expect(normalizeTaskDetail({ task: base, hasWorktree: true }).hasWorktree).toBe(true);
    expect(normalizeTaskDetail({ task: { ...base, hasWorktree: true }, hasWorktree: false }).hasWorktree).toBe(false);
  });
});

describe("TaskDetail milestone labels", () => {
  it("keeps verificationMilestoneLabel backward-compatible and role-aware", () => {
    const label = TaskDetailModule.verificationMilestoneLabel;
    expect(label(null)).toBe("Verification: Not recorded");
    expect(label({ ok: null, commands: [] })).toBe("Verification: Not recorded");
    expect(label(null, "explorer")).toBe("Verification: N/A (no shell)");
    expect(label(null, "writer")).toBe("Verification: N/A (no shell)");
    expect(label(null, "coder")).toBe("Verification: Not run");
    expect(label({ ok: false, commands: ["npm test"] }, "coder")).toBe("Verification: failed");
    expect(label({ ok: true, commands: ["npm test"] }, "coder")).toBe("Verification: Verified: 1 cmds exit 0");
  });

  it("builds truthful detail labels for read-only, shared-tree and worktree tasks", () => {
    const buildLabels = TaskDetailModule.buildDetailMilestoneLabels;
    expect(typeof buildLabels).toBe("function");
    const base = {
      taskId: "tsk_d", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", workspaceId: "ws-a", startedAt: NOW,
    };
    const readOnly = buildLabels({
      ...base, role: "explorer", baseRole: "explorer", verification: null, filesChangedCount: 0,
    });
    expect(readOnly.verifyLabel).toBe("Verification: N/A (no shell)");
    expect(readOnly.integrateLabel).toBe("Integration: N/A (read-only)");

    const writer = buildLabels({
      ...base, role: "writer", baseRole: "writer", verification: null, filesChangedCount: 2,
    });
    expect(writer.verifyLabel).toBe("Verification: N/A (no shell)");
    expect(writer.integrateLabel).toBe("Integration: Direct (working tree)");

    const coder = buildLabels({ ...base, verification: null, filesChangedCount: 3 });
    expect(coder.verifyLabel).toBe("Verification: Not run");
    expect(coder.integrateLabel).toBe("Integration: Direct (working tree)");

    const verified = buildLabels({
      ...base, verification: { ok: true, commands: ["npm test"] }, filesChangedCount: 3,
    });
    expect(verified.verifyLabel).toBe("Verification: Verified: 1 cmds exit 0");
    expect(verified.integrateLabel).toBe("Integration: Direct (working tree)");

    const wtPending = buildLabels({
      ...base, hasWorktree: true, integrationState: "isolated_changes_pending",
    });
    expect(wtPending.integrateLabel).toBe("Integration: isolated_changes_pending");

    const wtUnknown = buildLabels({ ...base, hasWorktree: true, integrationState: null });
    expect(wtUnknown.integrateLabel).toBe("Integration: unknown");
  });
});

describe("MilestoneBadges verifyLabel omission and calm integration tones", () => {
  it("omits verifyLabel when null and renders direct/N-A muted while integrated stays ok", () => {
    const direct = render(h(States.MilestoneBadges, {
      execLabel: "Execution: completed",
      verifyLabel: null,
      integrateLabel: "Integration: Direct (working tree)",
      showAcceptance: false,
    }));
    expect(direct).not.toContain("Verification:");
    expect(direct).toContain('class="cc-milestone cc-ms-muted">Integration: Direct (working tree)<');
    expect(direct).not.toContain("Acceptance:");

    const na = render(h(States.MilestoneBadges, {
      execLabel: "Execution: completed",
      verifyLabel: "Verification: N/A (no shell)",
      integrateLabel: "Integration: N/A (read-only)",
      showAcceptance: false,
    }));
    expect(na).toContain('class="cc-milestone cc-ms-muted">Verification: N/A (no shell)<');
    expect(na).toContain('class="cc-milestone cc-ms-muted">Integration: N/A (read-only)<');

    const integrated = render(h(States.MilestoneBadges, {
      execLabel: "Execution: completed",
      verifyLabel: "Verification: Not run",
      integrateLabel: "Integration: integrated",
      showAcceptance: false,
    }));
    expect(integrated).toContain('class="cc-milestone cc-ms-ok">Integration: integrated<');
    expect(integrated).toContain('class="cc-milestone cc-ms-muted">Verification: Not run<');
  });
});

describe("Recovery worktree audit truthful details", () => {
  it("reflects role-aware verification and integration milestone details", () => {
    const snap = snapshot([task({
      taskId: "tsk_rec_wt", baseRole: "coder", hasWorktree: true,
      integrationState: "unintegrated", verification: null,
    })]);
    const vm = buildRecoveryViewModel(snap, {});
    expect(vm.worktreeAudit[0]?.verificationMilestone.detail).toBe("No verification checks run");
    expect(vm.worktreeAudit[0]?.integrationMilestone.detail).toBe("unintegrated");
  });
});
