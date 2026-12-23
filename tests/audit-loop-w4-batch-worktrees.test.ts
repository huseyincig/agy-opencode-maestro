import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch, validateBatchDag } from "../src/batch.js";
import { renderStructuredHandoff, type HandoffSource } from "../src/runner/handoff.js";
import {
  createBatchManifestTracker, pruneBatchManifests, writeBatchManifest,
} from "../src/runner/batch-manifest.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { cleanupWorktree, createCoderWorktree } from "../src/runner/worktree.js";
import { describeWorktreeStatus } from "../src/runner/worktree-status.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import { CollaborationStore, MAX_COLLAB_MEMBERS } from "../src/runner/collaboration.js";
import type { RunnerState } from "../src/runner/types.js";
import { RunLogStore } from "../src/run-log.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function initGitRepo(dir: string, files: Record<string, string> = { "README.md": "# base\n" }): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

function taskResult(taskId: string, status: TaskResult["status"], extra: Record<string, unknown> = {}): TaskResult {
  return {
    taskId, role: "explorer", baseRole: "explorer", status, modelUsed: "mock/m",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "ok", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...extra,
  } as TaskResult;
}

function deadPid(): number {
  const out = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(out);
}

describe("Wave W4 batch scheduler and manifest hardening", () => {
  it("E4-B2: a pre-dispatch helper throw settles the item and unblocks dependents instead of deadlocking", async () => {
    const dataDir = makeTmp("aom-w4-b2-data-");
    const workDir = makeTmp("aom-w4-b2-work-");
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_b2" },
      getTaskEvidence: () => { throw new Error("evidence lookup exploded"); },
      runSync: async (input: { prompt: string }) => taskResult(`tsk_${input.prompt}`, "completed"),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("executeBatch deadlocked")), 500);
    });
    try {
      const batch = await Promise.race([
        executeBatch(fakeRunner as never, {
          tasks: [
            { id: "p", role: "explorer", prompt: "P", cwd: workDir },
            { id: "d", role: "writer", prompt: "D", cwd: workDir, dependsOn: ["p"] },
            { id: "e", role: "writer", prompt: "E", cwd: workDir, dependsOn: ["d"] },
          ],
          timeoutMs: 60_000,
          failFast: false,
        }),
        timeout,
      ]);
      const byId = new Map(batch.results.map((r) => [r.batchItemId, r]));
      expect(byId.get("p")?.status).toBe("completed");
      expect(byId.get("d")?.status).toBe("failed");
      expect(byId.get("d")?.error).toMatch(/evidence lookup exploded/);
      expect(byId.get("e")?.status).toBe("failed");
      expect(batch.status).toBe("partial");
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dataDir, "runs", "batches", `${batch.batchId}.json`), "utf8"),
      );
      expect(manifest.items.every((i: { status: string }) => !["planned", "running"].includes(i.status))).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  it("E4-B1: a hung task ignoring abort settles at the deadline, finishes the manifest and releases the group hold", async () => {
    const dataDir = makeTmp("aom-w4-b1-data-");
    const workDir = makeTmp("aom-w4-b1-work-");
    let holdReleased = false;
    const hung = new Promise<TaskResult>(() => undefined);
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_b1" },
      createCollaborationGroup: () => ({ groupId: "grp_w4_deadline", workspaceRoot: workDir, status: "active", kind: "batch" }),
      acquireCollaborationGroupHold: () => () => { holdReleased = true; },
      runSync: async (input: { prompt: string }) => input.prompt === "HANG" ? hung : taskResult("tsk_after", "completed"),
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("executeBatch hung past deadline")), 1200);
    });
    try {
      const batch = await Promise.race([
        executeBatch(fakeRunner as never, {
          tasks: [
            { id: "hang", role: "explorer", prompt: "HANG", cwd: workDir },
            { id: "dep", role: "writer", prompt: "AFTER", cwd: workDir, dependsOn: ["hang"] },
          ],
          timeoutMs: 80,
          failFast: false,
          enableCollaborationGroup: true,
        }),
        timeout,
      ]);
      expect(holdReleased).toBe(true);
      const byId = new Map(batch.results.map((r) => [r.batchItemId, r]));
      expect(byId.get("hang")?.status).toBe("timed_out");
      expect(byId.get("dep")?.status).toBe("failed");
      expect(byId.get("dep")?.error).toMatch(/upstream dependency/i);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(dataDir, "runs", "batches", `${batch.batchId}.json`), "utf8"),
      );
      expect(manifest.finishedAt).toEqual(expect.any(Number));
      expect(manifest.items.every((i: { status: string }) => !["planned", "running"].includes(i.status))).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  it("E4-B3 + E4-H1: trims and validates batch identities/dependencies and redacts/caps handoff header fields", () => {
    const { idMap } = validateBatchDag([
      { id: " a ", role: "explorer", prompt: "A" },
      { id: "b", role: "explorer", prompt: "B", dependsOn: [" a "] },
    ]);
    expect([...idMap.keys()]).toEqual(["a", "b"]);
    expect(idMap.get("b")?.dependsOn).toEqual(["a"]);
    expect(() => validateBatchDag([
      { id: "a", role: "explorer", prompt: "A", dependsOn: ["  "] },
    ])).toThrow(/empty dependsOn/i);
    expect(() => validateBatchDag([
      { id: "bad\nid", role: "explorer", prompt: "A" },
    ])).toThrow(/invalid batch task id/i);
    expect(() => validateBatchDag([
      { id: "x".repeat(65), role: "explorer", prompt: "A" },
    ])).toThrow(/invalid batch task id/i);

    const secret = `sk-live-${"A".repeat(24)}`;
    const source: HandoffSource = {
      taskId: secret, batchItemId: `batch-${secret}-${"b".repeat(300)}`,
      role: "coder", status: "completed", sourceRevision: `rev-${secret}-${"r".repeat(300)}`,
      summary: "ok", truncated: false, findings: [], filesChanged: [], warnings: [], references: [],
    };
    const rendered = renderStructuredHandoff([source]).fenced ?? "";
    expect(rendered).not.toContain(secret);
    expect(rendered).toContain("[REDACTED]");
    for (const line of rendered.split("\n")) expect(line.length).toBeLessThan(300);
  });

  it("E4-M1: persists started/skipped state, evicts stale/dead-owner running manifests and clears phantom planned items", async () => {
    const dataDir = makeTmp("aom-w4-m1-data-");
    const workDir = makeTmp("aom-w4-m1-work-");
    const now = Date.now();
    const manifest = (batchId: string, status: string, updatedAt: number, extra: Record<string, unknown> = {}) => ({
      version: 1, batchId, workspaceId: workDir, instanceId: "inst_m1",
      createdAt: updatedAt, updatedAt, finishedAt: status === "running" ? null : updatedAt, status,
      plannedWaves: [["a"]],
      items: [{ itemId: "a", role: "explorer", dependsOn: [], wave: 1, taskId: null, status: status === "running" ? "running" : "completed" }],
      ...extra,
    });
    writeBatchManifest(dataDir, manifest("bat_stale_run", "running", now - 25 * 60 * 60 * 1000), { prune: false });
    writeBatchManifest(dataDir, manifest("bat_dead_owner", "running", now, { ownerPid: deadPid(), ownerPidStartTime: "dead" }), { prune: false });
    writeBatchManifest(dataDir, manifest("bat_fresh_ok", "completed", now), { prune: false });
    const removed = pruneBatchManifests(dataDir, 200);
    expect(removed).toContain("bat_stale_run.json");
    expect(removed).toContain("bat_dead_owner.json");
    expect(removed).not.toContain("bat_fresh_ok.json");

    const dataDir2 = makeTmp("aom-w4-m1-track-");
    const tracker = createBatchManifestTracker({
      runner: { state: { dataDir: dataDir2, instanceId: "inst_m1" } },
      batchId: "bat_tracker_w4",
      workspaceRoot: workDir,
      waves: [[{ batchItemId: "a", role: "explorer" }, { batchItemId: "b", role: "explorer" }]],
      startedAt: now,
    });
    expect(tracker).not.toBeNull();
    const manifestPath = path.join(dataDir2, "runs", "batches", "bat_tracker_w4.json");
    tracker!.markStarted("a");
    await Promise.resolve();
    let persisted = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(persisted.items.find((i: { itemId: string }) => i.itemId === "a").status).toBe("running");
    tracker!.markSkipped("b", "skipped for test");
    await Promise.resolve();
    persisted = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(persisted.items.find((i: { itemId: string }) => i.itemId === "b").status).toBe("skipped");
    tracker!.finish({
      status: "partial",
      results: [{ batchItemId: "a", taskId: "tsk_a", status: "completed" }],
    });
    persisted = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(persisted.status).toBe("partial_failure");
    expect(persisted.items.every((i: { status: string }) => !["planned", "running"].includes(i.status))).toBe(true);
  });

  it("E4-D1: whole-tree reviewer diff beyond maxBuffer degrades to a truncated diff preserving stat/header and content", () => {
    const repo = makeTmp("aom-w4-d1-repo-");
    const base: Record<string, string> = {};
    for (let i = 0; i < 6; i++) base[`a_big_${i}.ts`] = "export const old = 0;\n";
    initGitRepo(repo, base);
    for (let i = 0; i < 6; i++) {
      const lines = [`export const BIG_MARKER_${i} = "start";`];
      for (let j = 0; j < 7000; j++) lines.push(`export const pad_${j} = "${"x".repeat(72)}";`);
      fs.writeFileSync(path.join(repo, `a_big_${i}.ts`), `${lines.join("\n")}\n`);
    }
    const res = captureReviewerGitDiff(repo, { mode: "working-tree" });
    expect(res.fenced).toContain("### Diff Summary (--stat)");
    expect(res.fenced).not.toContain("failed to capture git diff");
    expect(res.fenced).toContain("BIG_MARKER_0");
    expect(res.warning).toMatch(/truncated/i);
  });
});

describe("Wave W4 worktree, write-audit and collaboration hardening", () => {
  it("E4-W1 + E4-W2: guards needs_input cleanup unless forced and omits fabricated baseRevision/headDrifted", () => {
    const repo = makeTmp("aom-w4-wt-repo-");
    const dataDir = makeTmp("aom-w4-wt-data-");
    initGitRepo(repo);
    const wt = createCoderWorktree(repo, dataDir, "tsk_w4_status");
    const info = describeWorktreeStatus({ taskId: "tsk_w4_status", worktreePath: wt.worktreePath });
    expect(info.baseRevision).toBeUndefined();
    expect(info.headDrifted).toBeUndefined();

    const cleanupDataDir = makeTmp("aom-w4-wt-clean-");
    const worktreePath = path.join(cleanupDataDir, "worktrees", "tsk_w4_needs");
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "dirty.txt"), "keep\n");
    const managed = {
      taskId: "tsk_w4_needs", role: "coder", baseRole: "coder", cwd: repo,
      status: "needs_input", phase: "needs_input", worktreePath, worktreeExecDir: worktreePath,
      startedAt: 1000, lastEventAt: 1000, stallThresholdMs: 60_000, toolCount: 0,
      recentBreadcrumbs: [], confirmedTouchedPaths: new Set(), abortController: new AbortController(),
      promise: Promise.resolve({}), modelUsed: "mock/m", logPath: "", writeScopeRecorded: true, turnGeneration: 1,
    };
    const state = {
      instanceId: "inst_w4", dataDir: cleanupDataDir,
      tasks: new Map([["tsk_w4_needs", managed]]),
      resumingTasks: new Set(), runLogs: new RunLogStore(cleanupDataDir),
      fileLocks: { resolveLockRoot: (dir: string) => dir }, liveStatus: { sync: () => undefined },
    } as unknown as RunnerState;
    expect(() => cleanupWorktree(state, "tsk_w4_needs")).toThrow(/active|resuming|needs_input/i);
    const cleaned = cleanupWorktree(state, "tsk_w4_needs", { force: true });
    expect(cleaned.removed).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it("E4-A1: distinguishes colliding repo-root and subdirectory paths without fs.existsSync guessing", async () => {
    const repo = makeTmp("aom-w4-a1-repo-");
    initGitRepo(repo, { "README.md": "root\n", "packages/sub/README.md": "sub\n" });
    fs.writeFileSync(path.join(repo, "README.md"), "root changed\n");
    fs.writeFileSync(path.join(repo, "packages/sub/README.md"), "sub changed\n");
    const subDir = path.join(repo, "packages", "sub");
    const managed = {
      taskId: "tsk_w4_audit", role: "coder", baseRole: "coder", cwd: subDir,
      status: "running", startedAt: Date.now(), confirmedTouchedPaths: new Set(),
      worktreePath: undefined, allowedWriteGlobs: ["**/*"],
    };
    const state = {
      tasks: new Map([["tsk_w4_audit", managed]]),
      fileLocks: { resolveLockRoot: (dir: string) => dir },
    } as unknown as RunnerState;
    const client = {
      getSessionDiff: async () => [{ path: "README.md" }, { path: "packages/sub/README.md" }],
    } as unknown as OpenCodeClient;
    const audit = await auditSessionFiles(state, {
      client, managed: managed as never, sessionId: "ses_w4", baseRole: "coder",
      execDir: subDir, allowedWriteGlobs: ["**/*"], writeScope: ["README.md"], warnings: [],
    });
    expect(audit.filesChanged).toContain("../../README.md");
    expect(audit.filesChanged).toContain("README.md");
    expect(audit.boundaryViolation).toBe(true);
  });

  it("E4-C1: bounds enrolled members per collaboration group", () => {
    const dataDir = makeTmp("aom-w4-c1-data-");
    const workDir = fs.realpathSync(makeTmp("aom-w4-c1-work-"));
    const store = new CollaborationStore(dataDir, "inst_c1");
    const groupId = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst_c1" }).groupId;
    expect(MAX_COLLAB_MEMBERS).toBe(200);
    for (let i = 0; i < MAX_COLLAB_MEMBERS; i++) {
      store.enrollTask(groupId, `tsk_cap_${i}`, workDir, [workDir]);
    }
    expect(() => store.enrollTask(groupId, "tsk_cap_overflow", workDir, [workDir]))
      .toThrow(/maximum|200/i);
    expect(() => store.enrollTask(groupId, "tsk_cap_0", workDir, [workDir])).not.toThrow();
  });
});
