import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireCrossProcessWriteLease,
  readActiveWriteLeases,
  writeLeaseRecordForTest,
} from "../src/lock-leases.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { describeWorktreeStatus } from "../src/runner/worktree-status.js";
import { createCoderWorktree, removeGitWorktree } from "../src/runner/worktree.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-p04-"));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 2;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("P04 F-04: cross-process write-scope leases & dead-PID session reconciliation", () => {
  it("serializes overlapping write scopes across two OS processes while allowing disjoint scopes immediately", async () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    initGitRepo(repo);
    const locks = new FileOwnershipLockManager();
    const lockRoot = locks.resolveLockRoot(repo, [repo]);

    // Bundle real src/lock-leases.ts into a temp ESM module so the child OS process executes
    // the actual acquireCrossProcessWriteLease / bindSession / release implementation!
    const workerLib = path.join(dataDir, "lock-leases.mjs");
    buildSync({
      entryPoints: [path.resolve("src/lock-leases.ts")],
      outfile: workerLib,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
    });
    const workerEntry = path.join(dataDir, "holder.mjs");
    fs.writeFileSync(
      workerEntry,
      `
import path from "node:path";
import { acquireCrossProcessWriteLease } from "./lock-leases.mjs";
const [lockRoot, dataDir] = process.argv.slice(2);
const handle = await acquireCrossProcessWriteLease({
  dataDir,
  instanceId: "inst_child",
  taskId: "tsk_child",
  lockRoot,
  canonicalDir: lockRoot,
  canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
  verifyDeadOwnerSession: async () => ({ canEvict: true }),
});
handle.bindSession("ses_child_real");
process.stdout.write("HELD\\n");
process.stdin.once("data", () => {
  handle.release();
  process.stdout.write("RELEASED\\n");
  process.exit(0);
});
`,
      "utf8",
    );
    const child = spawn(process.execPath, [workerEntry, lockRoot, dataDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const childDone = new Promise<void>((resolve) => child.once("close", () => resolve()));

    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("HELD")) resolve();
      });
      child.on("error", reject);
    });

    // Disjoint scope (src/b.ts) must acquire immediately even while child holds src/a.ts indefinitely!
    const disjointLease = await acquireCrossProcessWriteLease({
      dataDir,
      instanceId: "inst_parent",
      taskId: "tsk_disjoint",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src", "b.ts")],
      verifyDeadOwnerSession: async () => ({ canEvict: true }),
    });
    disjointLease.release();

    // Overlapping scope (src/a.ts) must stay blocked until child releases!
    let overlapAcquired = false;
    const overlapPromise = acquireCrossProcessWriteLease({
      dataDir,
      instanceId: "inst_parent",
      taskId: "tsk_overlap",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
      pollMs: 30,
      verifyDeadOwnerSession: async () => ({ canEvict: true }),
    }).then((lease) => {
      overlapAcquired = true;
      return lease;
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(overlapAcquired).toBe(false);

    // Signal child to release; parent must then acquire cleanly.
    child.stdin.write("RELEASE\n");
    const overlapLease = await overlapPromise;
    expect(overlapAcquired).toBe(true);
    overlapLease.release();
    expect(readActiveWriteLeases(dataDir, lockRoot)).toHaveLength(0);

    await childDone;
  });

  it("verifies dead-PID OpenCode session before reclaiming lease and fails closed if session cannot be stopped", async () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    initGitRepo(repo);
    const locks = new FileOwnershipLockManager();
    const lockRoot = locks.resolveLockRoot(repo, [repo]);

    // Seed a lease from a dead PID with an active OpenCode sessionId.
    writeLeaseRecordForTest(dataDir, lockRoot, {
      leaseId: "dead_lease_1",
      pid: 999_999,
      instanceId: "inst_dead",
      taskId: "tsk_dead",
      sessionId: "ses_orphan_running",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
      startedAt: Date.now() - 5_000,
    });

    // Case 1: OpenCode session could NOT be confirmed stopped -> MUST reject and preserve lease!
    const failVerifier = vi.fn(async () => ({
      canEvict: false,
      reason: "Session ses_orphan_running is still active and could not be interrupted.",
    }));
    await expect(
      acquireCrossProcessWriteLease({
        dataDir,
        instanceId: "inst_new",
        taskId: "tsk_new_1",
        lockRoot,
        canonicalDir: lockRoot,
        canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
        verifyDeadOwnerSession: failVerifier,
      }),
    ).rejects.toThrow(/ses_orphan_running|interrupt|active/i);
    expect(failVerifier).toHaveBeenCalledTimes(1);
    expect(readActiveWriteLeases(dataDir, lockRoot)).toHaveLength(1);

    // Case 2: OpenCode session confirmed stopped -> reclaims lease and succeeds!
    const okVerifier = vi.fn(async () => ({ canEvict: true }));
    const acquired = await acquireCrossProcessWriteLease({
      dataDir,
      instanceId: "inst_new",
      taskId: "tsk_new_2",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
      verifyDeadOwnerSession: okVerifier,
    });
    expect(okVerifier).toHaveBeenCalledTimes(1);
    acquired.bindSession("ses_new_2");
    const active = readActiveWriteLeases(dataDir, lockRoot);
    expect(active).toHaveLength(1);
    expect(active[0].sessionId).toBe("ses_new_2");
    acquired.release();
    expect(readActiveWriteLeases(dataDir, lockRoot)).toHaveLength(0);
  });
});

describe("P04 F-09: worktree integration state visibility", () => {
  it("reports clean_empty, isolated_changes_pending, unintegrated_commits, headDrifted, and unknown states", () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    const baseRev = initGitRepo(repo);

    const wt = createCoderWorktree(repo, dataDir, "tsk_wt_vis_1");
    expect(wt.baseRevision).toBe(baseRev);
    try {
      // 1. Clean empty worktree
      const clean = describeWorktreeStatus({
        taskId: "tsk_wt_vis_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
        worktreeBase: "head",
      });
      expect(clean.integrationState).toBe("clean_empty");
      expect(clean.dirty).toBe(false);
      expect(clean.unintegratedCommitCount).toBe(0);
      expect(clean.headDrifted).toBe(false);

      // 2. Uncommitted edit (zero new commits — typical worker workflow!)
      fs.writeFileSync(path.join(wt.worktreePath, "src", "a.ts"), "export const a = 123;\n");
      const pending = describeWorktreeStatus({
        taskId: "tsk_wt_vis_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
        worktreeBase: "head",
      });
      expect(pending.integrationState).toBe("isolated_changes_pending");
      expect(pending.dirty).toBe(true);
      expect(pending.changedFiles).toContain("src/a.ts");
      expect(pending.unintegratedCommitCount).toBe(0);

      // 3. Detached commit in worktree (clean tree, unintegrated commit!)
      execFileSync("git", ["add", "src/a.ts"], { cwd: wt.worktreePath });
      execFileSync("git", ["commit", "-q", "-m", "detached work"], { cwd: wt.worktreePath });
      const committed = describeWorktreeStatus({
        taskId: "tsk_wt_vis_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
        worktreeBase: "head",
      });
      expect(committed.integrationState).toBe("unintegrated_commits");
      expect(committed.dirty).toBe(false);
      expect(committed.unintegratedCommitCount).toBe(1);

      // 4. Parent repo HEAD advances -> headDrifted = true
      fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 999;\n");
      execFileSync("git", ["add", "src/b.ts"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "main advanced"], { cwd: repo });
      const drifted = describeWorktreeStatus({
        taskId: "tsk_wt_vis_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
        worktreeBase: "head",
      });
      expect(drifted.headDrifted).toBe(true);
      expect(drifted.currentMainHead).not.toBe(baseRev);
    } finally {
      removeGitWorktree(wt.repoRoot, wt.worktreePath);
    }

    // 5. Non-git broken folder -> integrationState = "unknown"
    const brokenDir = path.join(dataDir, "worktrees", "tsk_broken");
    fs.mkdirSync(brokenDir, { recursive: true });
    const unknown = describeWorktreeStatus({
      taskId: "tsk_broken",
      worktreePath: brokenDir,
    });
    expect(unknown.integrationState).toBe("unknown");
  });
});
