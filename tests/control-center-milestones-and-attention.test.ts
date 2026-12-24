import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { buildTaskDetailPayload } from "../src/control-center/router-helpers.js";

const NOW = 1_700_000_100_000;
const HOUR = 60 * 60 * 1000;
const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: "tsk_base", role: "coder", baseRole: "coder", cwd: "/ws", lockRoot: "/ws",
    modelUsed: "mock/m1", status: "completed", startedAt: NOW - 10_000, updatedAt: NOW - 5_000,
    finishedAt: NOW - 5_000, durationMs: 5_000, toolCount: 1,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 50, cacheWrite: 0, total: 160 },
    costUsd: 0, costProvenance: "measured", filesChanged: [], summaryExcerpt: "done",
    logPath: "runs/tsk_base.jsonl",
    ...overrides,
  };
}

function snapshotFor(records: Record<string, unknown>[]) {
  const dataDir = makeTmp("cc-milestones-");
  return buildSnapshot({ dataDir, indexReader: records, liveSnapshots: [], leases: [], nowMs: NOW, seq: 1 });
}

function detailFor(rec: Record<string, unknown>, summary: Record<string, unknown> | null = null) {
  return buildTaskDetailPayload({ workspaceIdForRecord: () => "ws_a" } as any, String(rec.taskId ?? "tsk_detail"), {
    record: rec, summary: summary as any, live: null, workspaceId: "ws_a",
  });
}

describe("snapshot worktree projection", () => {
  it("marks non-worktree persisted tasks false with null worktreeStatus and no raw path", () => {
    const snap = snapshotFor([record({ taskId: "tsk_plain" })]);
    const task = snap.tasks.find((t) => t.taskId === "tsk_plain")!;
    expect(task.hasWorktree).toBe(false);
    expect(task.worktreeStatus).toBeNull();
    expect(task.integrationState).toBeNull();
    expect(JSON.stringify(snap)).not.toContain("worktreePath");
  });

  it("marks worktree persisted tasks true and projects integration state without leaking worktreePath", () => {
    const rawPath = "/private/ws/.worktrees/tsk_wt";
    const snap = snapshotFor([
      record({
        taskId: "tsk_wt", worktreePath: rawPath,
        worktreeStatus: { dirty: true, integrationState: "isolated_changes_pending" },
      }),
    ]);
    const task = snap.tasks.find((t) => t.taskId === "tsk_wt")!;
    expect(task.hasWorktree).toBe(true);
    expect(task.worktreeStatus).toEqual({ integrationState: "isolated_changes_pending" });
    expect(task.integrationState).toBe("isolated_changes_pending");
    expect(JSON.stringify(snap)).not.toContain(rawPath);
    expect(JSON.stringify(snap)).not.toContain("worktreePath");
  });

  it("projects hasWorktree in persisted and merged task detail without leaking worktreePath", () => {
    const rawPath = "/private/ws/.worktrees/tsk_wt_detail";
    const rec = record({
      taskId: "tsk_wt_detail", worktreePath: rawPath,
      worktreeStatus: { dirty: true, integrationState: "unintegrated_commits" },
    });
    const snap = snapshotFor([rec]);
    const summary = snap.tasks.find((t) => t.taskId === "tsk_wt_detail")!;

    const merged = detailFor(rec, summary as unknown as Record<string, unknown>);
    expect(merged.task.hasWorktree).toBe(true);
    expect(merged.summary.hasWorktree).toBe(true);
    expect(merged.persisted.hasWorktree).toBe(true);
    expect(JSON.stringify(merged)).not.toContain(rawPath);
    expect(JSON.stringify(merged)).not.toContain("worktreePath");

    const persisted = detailFor(rec, null);
    expect(persisted.task.hasWorktree).toBe(true);
    expect(JSON.stringify(persisted)).not.toContain(rawPath);
    expect(JSON.stringify(persisted)).not.toContain("worktreePath");

    const plain = record({ taskId: "tsk_plain_detail" });
    const plainSnap = snapshotFor([plain]);
    const plainSummary = plainSnap.tasks.find((t) => t.taskId === "tsk_plain_detail")!;
    const plainMerged = detailFor(plain, plainSummary as unknown as Record<string, unknown>);
    expect(plainMerged.task.hasWorktree).toBe(false);
    expect(detailFor(plain, null).task.hasWorktree).toBe(false);
  });
});

describe("verification projection with structured fallback", () => {
  const structuredVerification = {
    ok: false,
    verifiedByToolEvents: true,
    verifiedCommands: [{ command: "npm test" }, { command: "npm run build" }],
    failingTests: ["suite > fails"],
  };
  const expected = {
    ok: false,
    verifiedByToolEvents: true,
    commands: ["npm test", "npm run build"],
    failedTests: ["suite > fails"],
  };

  it("projects structured-only verification into snapshot tasks", () => {
    const snap = snapshotFor([
      record({ taskId: "tsk_structured", structured: { verification: structuredVerification } }),
    ]);
    const task = snap.tasks.find((t) => t.taskId === "tsk_structured")!;
    expect(task.verification).toEqual(expected);
  });

  it("projects structured-only verification into persisted and merged task detail", () => {
    const rec = record({ taskId: "tsk_structured_detail", structured: { verification: structuredVerification } });

    const persisted = detailFor(rec, null);
    expect(persisted.task.verification).toEqual(expected);
    expect(persisted.verification).toEqual(expected);

    const snap = snapshotFor([rec]);
    const summary = { ...snap.tasks.find((t) => t.taskId === "tsk_structured_detail")!, verification: null };
    const merged = detailFor(rec, summary as unknown as Record<string, unknown>);
    expect(merged.task.verification).toEqual(expected);
    expect(merged.verification).toEqual(expected);
  });

  it("persisted-only detail preserves integrationState and bounds top-level verification", () => {
    const rec = record({
      taskId: "tsk_persisted_only", worktreePath: "/private/ws/.worktrees/x",
      worktreeStatus: { dirty: true, integrationState: "isolated_changes_pending" },
      verification: {
        ok: false, verifiedByToolEvents: true, commands: ["npm test", "npm run build"], failedTests: ["suite > fails"],
        verifiedCommands: [{ command: "npm test", exitCode: 1, outputExcerpt: "raw excerpt" }], extraLeak: "nope",
      },
    });
    const detail = detailFor(rec, null);
    expect(detail.task.integrationState).toBe("isolated_changes_pending");
    expect(detail.persisted.integrationState).toBe("isolated_changes_pending");
    expect(detail.verification).toEqual(expected);
    expect(detail.verification).not.toHaveProperty("verifiedCommands");
    expect(detail.verification).not.toHaveProperty("extraLeak");
  });
});

describe("verification_failed attention", () => {
  it("surfaces only recent completed tasks with failed verification", () => {
    const recent = NOW - HOUR;
    const snap = snapshotFor([
      record({
        taskId: "tsk_vf_recent", status: "completed", finishedAt: recent, updatedAt: recent,
        verification: { ok: false, failedTests: ["suite > fails"] },
      }),
      record({
        taskId: "tsk_vf_old", status: "completed", finishedAt: NOW - 25 * HOUR, updatedAt: NOW - 25 * HOUR,
        verification: { ok: false },
      }),
      record({
        taskId: "tsk_vf_ok", status: "completed", finishedAt: recent, updatedAt: recent,
        verification: { ok: true },
      }),
      record({
        taskId: "tsk_vf_null", status: "completed", finishedAt: recent, updatedAt: recent,
        verification: { ok: null },
      }),
      record({ taskId: "tsk_vf_none", status: "completed", finishedAt: recent, updatedAt: recent }),
    ]);

    const failed = snap.attention.filter((a) => a.kind === "verification_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      taskId: "tsk_vf_recent",
      kind: "verification_failed",
      label: "Verification failed",
      priority: 3,
    });
    expect(failed[0]?.message).toContain("suite > fails");
    for (const id of ["tsk_vf_old", "tsk_vf_ok", "tsk_vf_null", "tsk_vf_none"]) {
      expect(snap.attention.some((a) => a.taskId === id)).toBe(false);
    }
  });

  it("keeps needs_input, boundary_violation and needsReconciliation ahead of verification_failed", () => {
    const recent = NOW - 1_000;
    const snap = snapshotFor([
      record({
        taskId: "tsk_hi_input", status: "needs_input", pendingQuestion: "which?", finishedAt: undefined,
        updatedAt: recent, verification: { ok: false },
      }),
      record({
        taskId: "tsk_hi_boundary", status: "completed", boundaryViolation: true, error: "boundary",
        finishedAt: recent, updatedAt: recent, verification: { ok: false },
      }),
      record({
        taskId: "tsk_hi_recon", status: "completed", needsReconciliation: true,
        finishedAt: recent, updatedAt: recent, verification: { ok: false },
      }),
      record({
        taskId: "tsk_hi_verify", status: "completed",
        finishedAt: recent, updatedAt: recent, verification: { ok: false },
      }),
    ]);

    expect(snap.attention.map((a) => a.taskId)).toEqual([
      "tsk_hi_input", "tsk_hi_boundary", "tsk_hi_recon", "tsk_hi_verify",
    ]);
    const byId = new Map(snap.attention.map((a) => [a.taskId, a]));
    expect(byId.get("tsk_hi_input")?.kind).toBe("needs_input");
    expect(byId.get("tsk_hi_boundary")?.kind).toBe("boundary_violation");
    expect(byId.get("tsk_hi_recon")?.kind).toBe("needsReconciliation");
    expect(byId.get("tsk_hi_verify")?.kind).toBe("verification_failed");
  });
});
