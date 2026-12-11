import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireCrossProcessWriteLease,
  clearReconciledSessionLeases,
  readActiveWriteLeases,
  writeLeaseRecordForTest,
} from "../src/lock-leases.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { buildHandoffContext } from "../src/runner/handoff.js";
import { TaskRunner } from "../src/runner/index.js";
import type { RunnerState } from "../src/runner/types.js";
import type { TaskSnapshot } from "../src/runner/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function initGitRepo(cwd: string, files: Record<string, string> = { "README.md": "init\n" }): void {
  execFileSync("git", ["init"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
}

function writeTestConfig(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      roles: {
        explorer: { model: "mock/m1", fallbacks: [] },
        architect: { model: "mock/m1", fallbacks: [] },
        coder: { model: "mock/m1", fallbacks: [] },
      },
      routing: { autoSelectSkills: false },
      security: { allowExternalCwd: true },
    }),
    "utf8",
  );
}

function makeMockClient(overrides: Partial<OpenCodeClient> = {}): {
  client: OpenCodeClient;
  createdSessionIds: string[];
  promptIds: string[];
} {
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const createdSessionIds: string[] = [];
  const promptIds: string[] = [];
  let seq = 0;
  const models = [
    { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: false, contextLimit: 200_000, supportsTools: true, variants: ["low", "high", "xhigh", "max"] },
  ];
  const base: Record<string, unknown> = {
    listModels: async () => models,
    getDefaultModel: async () => null,
    listAgents: async () => [{ id: "build", name: "Build", mode: "primary" }],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    waitEventStreamReady: async () => true,
    createSession: async (req: { id?: string; directory: string; title?: string }) => {
      const id = req.id ?? `ses_${++seq}`;
      createdSessionIds.push(id);
      return { id, directory: req.directory, title: req.title ?? "" };
    },
    putSessionInstruction: async () => undefined,
    updateSession: async () => undefined,
    promptSession: async (_sid: string, req: { id?: string }) => {
      if (req.id) promptIds.push(req.id);
    },
    waitSession: async () => undefined,
    getSessionContext: async () => [
      { info: { role: "assistant", id: `asst_${++seq}` }, parts: [{ type: "text", text: "Done." }] },
    ],
    getSessionDiff: async () => [],
    interruptSession: async () => ({ interrupted: true }),
    close: () => undefined,
  };
  return {
    client: { ...base, ...overrides } as unknown as OpenCodeClient,
    createdSessionIds,
    promptIds,
  };
}

function makeRunner(dataDir: string, client: OpenCodeClient): TaskRunner {
  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
  const runLogs = new RunLogStore(dataDir);
  return new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs });
}

describe("v0.3.2 lifecycle, persistence, lease, and worktree hardening (K01–K04)", () => {
  it("K01: persists turnGeneration across restart, guards legacy records, and avoids rotated session ID reuse on retry", async () => {
    const dataDir = makeTmp("aom-k01-data-");
    const cwd = makeTmp("aom-k01-cwd-");
    writeTestConfig(dataDir);
    const { client, promptIds, createdSessionIds } = makeMockClient();

    const runner1 = makeRunner(dataDir, client);
    const res1 = await runner1.runSync(
      { role: "explorer", prompt: "Inspect repository", cwd },
      { mcpRoots: [cwd] },
    );
    expect(res1.status).toBe("completed");
    expect(promptIds).toHaveLength(1);

    // Resume #1 in same process (turn 2)
    await runner1.steerTask(res1.taskId, "Follow up #1", "steer", undefined, [cwd]);
    await runner1.waitTasks([res1.taskId]);
    expect(promptIds).toHaveLength(2);

    // Verify turnGeneration persisted on disk as 2
    const savedBeforeRestart = new RunLogStore(dataDir).getTaskRecord(res1.taskId);
    expect(savedBeforeRestart?.turnGeneration).toBe(2);

    // Simulate full Maestro restart with a fresh TaskRunner on the same dataDir
    const runner2 = makeRunner(dataDir, client);
    await runner2.steerTask(res1.taskId, "Follow up #2 after restart", "steer", undefined, [cwd]);
    await runner2.waitTasks([res1.taskId]);
    expect(promptIds).toHaveLength(3);
    expect(new Set(promptIds).size).toBe(3);
    expect(promptIds[2]).toMatch(/_t3$/);

    // Legacy record (no turnGeneration persisted) must jump safely past prior turns on restart
    const legacyStore = new RunLogStore(dataDir);
    const existing = legacyStore.getTaskRecord(res1.taskId)!;
    const { turnGeneration: _stripped, ...legacyRec } = existing;
    legacyStore.saveTaskRecord({ ...legacyRec, taskId: "tsk_legacy_01", sessionId: "ses_legacy_01" });

    const runner3 = makeRunner(dataDir, client);
    await runner3.steerTask("tsk_legacy_01", "Legacy post-restart resume", "steer", undefined, [cwd]);
    await runner3.waitTasks(["tsk_legacy_01"]);
    const legacyPromptId = promptIds[promptIds.length - 1];
    expect(legacyPromptId).toMatch(/_t1001$/);

    // Rotated session creation failure must not reuse the archived orphaned session ID on retry
    let failInstructionOnce = true;
    const rotMock = makeMockClient({
      updateSession: async (_sid, patch) => {
        if (patch.archived === false) throw new Error("unarchive rejected");
      },
      putSessionInstruction: async () => {
        if (failInstructionOnce) {
          failInstructionOnce = false;
          throw new Error("transient instruction failure");
        }
      },
    });
    const runner4 = makeRunner(dataDir, rotMock.client);
    await expect(
      runner4.steerTask(res1.taskId, "Rotated retry 1", "steer", undefined, [cwd]),
    ).rejects.toThrow(/transient instruction failure/);
    await runner4.steerTask(res1.taskId, "Rotated retry 2", "steer", undefined, [cwd]);
    await runner4.waitTasks([res1.taskId]);
    expect(rotMock.createdSessionIds).toHaveLength(2);
    expect(rotMock.createdSessionIds[0]).not.toBe(rotMock.createdSessionIds[1]);
    expect(createdSessionIds.length).toBeGreaterThanOrEqual(1);
  });

  it("K02: scoped lease reconciliation preserves newer live leases on reused sessions and fails closed on corrupt lease storage", async () => {
    const dataDir = makeTmp("aom-k02-data-");
    const cwd = makeTmp("aom-k02-cwd-");
    const lockRoot = fs.realpathSync(cwd);
    const deadPid = 999_999;

    // Dead owner X leaves an unreconciled lease on ses_shared
    const t0 = Date.now() - 5_000;
    writeLeaseRecordForTest(dataDir, lockRoot, {
      leaseId: "lease_dead_x",
      pid: deadPid,
      instanceId: "inst-dead-x",
      taskId: "tsk_shared",
      sessionId: "ses_shared",
      needsReconciliation: true,
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src/a.ts")],
      startedAt: t0,
    });

    // Process B later resumes ses_shared with a live healthy lease
    const t1 = Date.now();
    writeLeaseRecordForTest(dataDir, lockRoot, {
      leaseId: "lease_live_b",
      pid: process.pid,
      instanceId: "inst-live-b",
      taskId: "tsk_shared",
      sessionId: "ses_shared",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src/a.ts")],
      startedAt: t1,
    });

    // Delayed reconciliation from Process A targeting the old lease must ONLY remove lease_dead_x
    clearReconciledSessionLeases(dataDir, {
      sessionId: "ses_shared",
      taskId: "tsk_shared",
      leaseId: "lease_dead_x",
      ownerInstanceId: "inst-dead-x",
      ownerPid: deadPid,
      maxStartedAt: t0 + 1000,
    });
    const afterScoped = readActiveWriteLeases(dataDir, lockRoot);
    expect(afterScoped.map((r) => r.leaseId)).toEqual(["lease_live_b"]);

    // Even a bare sessionId call must NEVER evict an active healthy lease owned by a live process
    clearReconciledSessionLeases(dataDir, "ses_shared");
    const afterBare = readActiveWriteLeases(dataDir, lockRoot);
    expect(afterBare.map((r) => r.leaseId)).toEqual(["lease_live_b"]);

    // Corrupt lease storage must fail closed and preserve the corrupt bytes rather than granting admission
    const corruptDataDir = makeTmp("aom-k02-corrupt-");
    const locksDir = path.join(corruptDataDir, "locks");
    fs.mkdirSync(locksDir, { recursive: true });
    const hash = crypto.createHash("sha256").update(lockRoot).digest("hex").slice(0, 24);
    const leaseFile = path.join(locksDir, `${hash}.json`);
    fs.writeFileSync(leaseFile, "{corrupt json", "utf8");

    await expect(
      acquireCrossProcessWriteLease({
        dataDir: corruptDataDir,
        instanceId: "inst-c",
        taskId: "tsk_corrupt",
        lockRoot,
        canonicalDir: lockRoot,
        canonicalScopes: [path.join(lockRoot, "src/a.ts")],
        verifyDeadOwnerSession: async () => ({ canEvict: true }),
      }),
    ).rejects.toThrow(/invalid JSON/i);
    expect(fs.readFileSync(leaseFile, "utf8")).toBe("{corrupt json");
  });

  it("K03: non-finalizing persistTask after restart never recaptures fingerprints of modified files", async () => {
    const dataDir = makeTmp("aom-k03-data-");
    const cwd = makeTmp("aom-k03-cwd-");
    initGitRepo(cwd, { "src/target.ts": "export const v = 1;\n" });
    writeTestConfig(dataDir);

    const { client } = makeMockClient({
      getSessionContext: async () => [
        {
          info: { role: "assistant", id: "asst_review" },
          parts: [
            {
              type: "text",
              text: "Findings:\n- [high] `src/target.ts:1`: Initial v1 review finding.\n\n[NEEDS_INPUT]: Confirm next review step?",
            },
          ],
        },
      ],
    });

    const runner1 = makeRunner(dataDir, client);
    const reviewRes = await runner1.runSync(
      { role: "architect", prompt: "Review src/target.ts", cwd },
      { mcpRoots: [cwd] },
    );
    expect(reviewRes.status).toBe("needs_input");
    const originalFp = runner1.getTaskEvidence(reviewRes.taskId)?.fileFingerprints?.["src/target.ts"];
    expect(originalFp).toBeTruthy();

    // Mutate src/target.ts on disk before restarting
    fs.writeFileSync(path.join(cwd, "src/target.ts"), "export const v = 2;\n", "utf8");

    // Restart and trigger a non-finalizing persistTask via cancelTask on the hydrated needs_input task
    const runner2 = makeRunner(dataDir, client);
    await runner2.cancelTask(reviewRes.taskId);

    const fpAfterCancel = runner2.getTaskEvidence(reviewRes.taskId)?.fileFingerprints?.["src/target.ts"];
    expect(fpAfterCancel).toBe(originalFp);

    // Downstream handoff must still evaluate the old finding as [stale], not falsely [valid]
    const state2 = (runner2 as unknown as { state: RunnerState }).state;
    const warnings: string[] = [];
    const handoff = buildHandoffContext(state2, [reviewRes.taskId], warnings, { cwd, workspaceRoots: [cwd] });
    expect(handoff).toContain("[stale —");
    expect(handoff).not.toContain("[valid]");
  });

  it("K04: reconstructs live worktreeStatus after restart and clears it on cleanup and resumed completion", async () => {
    const dataDir = makeTmp("aom-k04-data-");
    const cwd = makeTmp("aom-k04-cwd-");
    initGitRepo(cwd, { "src/app.ts": "export const x = 1;\n" });
    writeTestConfig(dataDir);

    let wtDir = "";
    let touchFile = true;
    const { client } = makeMockClient({
      createSession: async (req) => {
        wtDir = req.directory;
        return { id: req.id ?? "ses_wt", directory: req.directory, title: req.title ?? "" };
      },
      promptSession: async () => {
        if (touchFile && wtDir) {
          fs.writeFileSync(path.join(wtDir, "src/app.ts"), "export const x = 2;\n", "utf8");
        }
      },
    });

    const runner1 = makeRunner(dataDir, client);
    const wtRes = await runner1.runSync(
      { role: "coder", prompt: "Update app", cwd, writeScope: ["src/app.ts"], useWorktree: true },
      { mcpRoots: [cwd] },
    );
    expect(wtRes.worktreePath).toBeTruthy();
    expect(wtRes.worktreeStatus?.integrationState).toBe("isolated_changes_pending");
    expect(wtRes.worktreeStatus?.dirty).toBe(true);

    // Restart: hydrated result must reconstruct worktreeStatus via describeWorktreeStatus
    const runner2 = makeRunner(dataDir, client);
    const snapAfterRestart = runner2.getStatus(wtRes.taskId) as TaskSnapshot;
    expect(snapAfterRestart.result?.worktreePath).toBe(wtRes.worktreePath);
    expect(snapAfterRestart.result?.worktreeStatus?.integrationState).toBe("isolated_changes_pending");
    expect(snapAfterRestart.result?.worktreeStatus?.dirty).toBe(true);

    // Force cleanup must clear BOTH worktreePath and worktreeStatus in memory and across restart
    const cleaned = runner2.cleanupWorktree(wtRes.taskId, { force: true });
    expect(cleaned.removed).toBe(true);
    const snapAfterClean = runner2.getStatus(wtRes.taskId) as TaskSnapshot;
    expect(snapAfterClean.result?.worktreePath).toBeUndefined();
    expect(snapAfterClean.result?.worktreeStatus).toBeUndefined();

    const runner3 = makeRunner(dataDir, client);
    const snapAfterCleanRestart = runner3.getStatus(wtRes.taskId) as TaskSnapshot;
    expect(snapAfterCleanRestart.result?.worktreePath).toBeUndefined();
    expect(snapAfterCleanRestart.result?.worktreeStatus).toBeUndefined();

    // Bonus: resumed completion that cleans up a now-clean worktree must NOT emit stale worktreePath/worktreeStatus
    let turn = 0;
    const resumeMock = makeMockClient({
      createSession: async (req) => {
        wtDir = req.directory;
        return { id: req.id ?? "ses_wt_res", directory: req.directory, title: req.title ?? "" };
      },
      promptSession: async () => {
        turn++;
        if (turn === 2 && wtDir) {
          // Revert worktree back to clean on resumed turn so cleanupResumeWorktreeIfComplete removes it
          execFileSync("git", ["checkout", "--", "src/app.ts"], { cwd: wtDir, stdio: "ignore" });
        } else if (turn === 1 && wtDir) {
          fs.writeFileSync(path.join(wtDir, "src/app.ts"), "export const x = 3;\n", "utf8");
        }
      },
      getSessionContext: async () => [
        {
          info: { role: "assistant", id: `asst_wt_${turn}` },
          parts: [{ type: "text", text: turn === 1 ? "[NEEDS_INPUT]: Revert change?" : "Reverted cleanly." }],
        },
      ],
    });
    touchFile = false;
    const runner4 = makeRunner(dataDir, resumeMock.client);
    const wtNeedsInput = await runner4.runSync(
      { role: "coder", prompt: "Edit then await", cwd, writeScope: ["src/app.ts"], useWorktree: true },
      { mcpRoots: [cwd] },
    );
    expect(wtNeedsInput.status).toBe("needs_input");
    expect(wtNeedsInput.worktreePath).toBeTruthy();

    await runner4.steerTask(wtNeedsInput.taskId, "Revert and finish", "steer", undefined, [cwd]);
    const waited = await runner4.waitTasks([wtNeedsInput.taskId]);
    const resumedFinal = waited.completed[0];
    expect(resumedFinal.status).toBe("completed");
    expect(resumedFinal.worktreePath).toBeUndefined();
    expect(resumedFinal.worktreeStatus).toBeUndefined();
  });

  it("Pre-release audit: handles PID-reuse dead owners and preserves working-tree worktrees with unintegrated commits", async () => {
    // 1. Container PID-reuse: a foreign instanceId holding our own process.pid is dead, not a live conflict
    const dataDir = makeTmp("aom-pid-reuse-");
    const cwd = makeTmp("aom-pid-cwd-");
    const lockRoot = fs.realpathSync(cwd);
    writeLeaseRecordForTest(dataDir, lockRoot, {
      leaseId: "lease_recycled_pid",
      pid: process.pid,
      pidStartTime: "1",
      instanceId: "inst-previous-container-pid1",
      taskId: "tsk_prev_pid1",
      sessionId: "ses_prev_pid1",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src/a.ts")],
      startedAt: Date.now() - 3_600_000,
    });

    let verifiedDead = false;
    const handle = await acquireCrossProcessWriteLease({
      dataDir,
      instanceId: "inst-new-container-pid1",
      taskId: "tsk_new_pid1",
      lockRoot,
      canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src/a.ts")],
      verifyDeadOwnerSession: async (dead) => {
        verifiedDead = dead.leaseId === "lease_recycled_pid";
        return { canEvict: true };
      },
    });
    expect(verifiedDead).toBe(true);
    handle.release();

    // 2. working-tree base worktree with committed (unintegrated) work and empty filesChanged must be preserved
    const wtData = makeTmp("aom-wtbase-data-");
    const wtCwd = makeTmp("aom-wtbase-cwd-");
    initGitRepo(wtCwd, { "src/app.ts": "export const y = 1;\n" });
    writeTestConfig(wtData);
    let wtDir = "";
    const { client } = makeMockClient({
      createSession: async (req) => {
        wtDir = req.directory;
        return { id: req.id ?? "ses_wtbase", directory: req.directory, title: req.title ?? "" };
      },
      promptSession: async () => {
        fs.writeFileSync(path.join(wtDir, "src/app.ts"), "export const y = 2;\n", "utf8");
        execFileSync("git", ["add", "src/app.ts"], { cwd: wtDir, stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "worker commit"], { cwd: wtDir, stdio: "ignore" });
      },
    });
    const runner = makeRunner(wtData, client);
    const res = await runner.runSync(
      { role: "coder", prompt: "Commit work", cwd: wtCwd, writeScope: ["src/app.ts"], useWorktree: true, worktreeBase: "working-tree" },
      { mcpRoots: [wtCwd] },
    );
    expect(res.worktreePath).toBeTruthy();
    expect(fs.existsSync(res.worktreePath!)).toBe(true);
    expect(res.worktreeStatus?.integrationState).toBe("unintegrated_commits");
    expect(res.worktreeStatus?.unintegratedCommitCount).toBe(1);
  });
});
