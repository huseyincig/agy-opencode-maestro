import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hydratePersistedTasks, persistTask } from "../src/runner/recovery.js";
import { cleanupWorktree, createCoderWorktree, listWorktrees } from "../src/runner/worktree.js";
import type { RunnerState } from "../src/runner/types.js";
import { RunLogStore, type PersistedTaskRecord } from "../src/run-log.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initGitRepo(dir: string, files: Record<string, string> = { "README.md": "# demo\n" }): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, ["add", "-A", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

const emptyTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function makeRecord(overrides: Partial<PersistedTaskRecord> & { taskId: string; logPath: string }): PersistedTaskRecord {
  const base: PersistedTaskRecord = {
    taskId: overrides.taskId,
    logPath: overrides.logPath,
    role: "coder",
    baseRole: "coder",
    cwd: tmpDirs[0] ?? process.cwd(),
    modelUsed: "mock/m",
    status: "completed",
    startedAt: 1_000,
    updatedAt: 1_000,
    durationMs: 10,
    toolCount: 0,
    tokens: { ...emptyTokens },
    costUsd: 0,
    filesChanged: [],
    summaryExcerpt: "ok",
  };
  return Object.assign(base, overrides);
}

function makeHydrateState(runLogs: RunLogStore, instanceId: string): RunnerState {
  return {
    instanceId,
    dataDir: path.dirname(path.dirname(runLogs.getIndexPath())),
    runLogs,
    tasks: new Map(),
    hydratedInFlightSessions: [],
    resumingTasks: new Set(),
  } as unknown as RunnerState;
}

function makeCleanupState(runLogs: RunLogStore, dataDir: string, instanceId = "this-instance"): RunnerState {
  return {
    instanceId,
    dataDir,
    runLogs,
    tasks: new Map(),
    hydratedInFlightSessions: [],
    resumingTasks: new Set(),
    fileLocks: { resolveLockRoot: (dir: string) => dir },
  } as unknown as RunnerState;
}

/** Spawn a short-lived child and return its (now dead) PID. */
function getDeadPid(): number {
  const out = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(out);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("wave6 worktree safety & restart recovery", () => {
  it("F15-recovery: restores persisted evidence fields and applies safe defaults for legacy records", () => {
    const dataDir = makeTmp("aom-f15rec-data-");
    const runLogs = new RunLogStore(dataDir);
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f15rec",
        logPath: runLogs.getLogPath("tsk_f15rec"),
        status: "completed",
        fallbackUsed: true,
        truncated: true,
        skillsInjected: ["sqlite-durability"],
        skillsRecommended: ["security-assessment"],
        skillsUsed: ["sqlite-durability"],
        warnings: ["degraded mode"],
        structured: { findings: [{ severity: "minor", message: "review finding" }] },
        verification: {
          ok: false,
          commands: ["npm test"],
          failedTests: ["auth.test.ts"],
          verifiedByToolEvents: false,
        },
      }),
    );
    runLogs.saveTaskRecord(
      makeRecord({ taskId: "tsk_f15legacy", logPath: runLogs.getLogPath("tsk_f15legacy"), status: "completed" }),
    );

    const state = makeHydrateState(runLogs, "this-instance");
    hydratePersistedTasks(state);

    const restored = state.tasks.get("tsk_f15rec")?.result;
    expect(restored).toBeDefined();
    expect(restored!.fallbackUsed).toBe(true);
    expect(restored!.truncated).toBe(true);
    expect(restored!.skillsInjected).toEqual(["sqlite-durability"]);
    expect(restored!.skillsRecommended).toEqual(["security-assessment"]);
    expect(restored!.skillsUsed).toEqual(["sqlite-durability"]);
    expect(restored!.warnings).toEqual(["degraded mode"]);
    expect(restored!.structured?.findings?.[0]?.message).toBe("review finding");
    expect(restored!.structured?.verification?.ok).toBe(false);
    expect(restored!.structured?.verification?.verifiedByToolEvents).toBe(false);
    expect(restored!.structured?.verification?.failingTests).toEqual(["auth.test.ts"]);
    expect(restored!.structured?.verification?.verifiedCommands).toEqual([{ command: "npm test" }]);

    const legacy = state.tasks.get("tsk_f15legacy")?.result;
    expect(legacy?.fallbackUsed).toBe(false);
    expect(legacy?.truncated).toBe(false);
    expect(legacy?.skillsInjected).toEqual([]);
    expect(legacy?.warnings).toEqual([]);
    expect(legacy?.structured).toBeUndefined();
  });

  it("F18: accepts a valid child directory named '..cache' instead of treating it as traversal", () => {
    const repo = makeTmp("aom-f18-repo-");
    initGitRepo(repo, { "README.md": "# demo\n", "..cache/keep.ts": "export const keep = 1;\n" });
    const dataDir = makeTmp("aom-f18-data-");

    const wt = createCoderWorktree(path.join(repo, "..cache"), dataDir, "tsk_dotcache");
    expect(wt.relSubdir).toBe("..cache");
    expect(wt.worktreeExecDir).toBe(path.join(wt.worktreePath, "..cache"));
    expect(fs.existsSync(path.join(wt.worktreeExecDir, "keep.ts"))).toBe(true);
  });

  it("F41: refuses to dispatch when a HEAD-committed symlink maps the subdir outside the worktree", () => {
    const repo = makeTmp("aom-f41-repo-");
    const outside = makeTmp("aom-f41-out-");
    fs.writeFileSync(path.join(outside, "marker.txt"), "outside\n");
    initGitRepo(repo, { "README.md": "# demo\n" });
    fs.symlinkSync(outside, path.join(repo, "alias"));
    git(repo, ["add", "alias"]);
    git(repo, ["commit", "-q", "-m", "commit escaping symlink"]);
    // Main checkout differs from HEAD: replace the symlink with a real directory so cwd
    // resolves to a repo-relative subdir that is a symlink only inside the worktree HEAD.
    fs.unlinkSync(path.join(repo, "alias"));
    fs.mkdirSync(path.join(repo, "alias"));

    const dataDir = makeTmp("aom-f41-data-");
    expect(() => createCoderWorktree(path.join(repo, "alias"), dataDir, "tsk_f41")).toThrow(
      /resolves outside worktree/i,
    );
    expect(listWorktrees(dataDir)).toEqual([]);
  });

  it("F51: preserves terminal needsReconciliation sessions owned by another live Maestro instance", () => {
    const dataDir = makeTmp("aom-f51-data-");
    const runLogs = new RunLogStore(dataDir);
    const foreignLivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f51_reconcile",
        logPath: runLogs.getLogPath("tsk_f51_reconcile"),
        status: "completed",
        sessionId: "ses_f51_reconcile",
        needsReconciliation: true,
        ownerInstanceId: "other-live-instance",
        ownerPid: foreignLivePid,
      }),
    );
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f51_inflight",
        logPath: runLogs.getLogPath("tsk_f51_inflight"),
        status: "running",
        sessionId: "ses_f51_inflight",
        ownerInstanceId: "other-live-instance",
        ownerPid: foreignLivePid,
      }),
    );

    const state = makeHydrateState(runLogs, "this-instance");
    hydratePersistedTasks(state);

    expect(state.tasks.has("tsk_f51_reconcile")).toBe(false);
    expect(state.tasks.has("tsk_f51_inflight")).toBe(false);
    expect(state.hydratedInFlightSessions).toEqual([]);

    // Control: a same-instance terminal record still hydrates normally.
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f51_local",
        logPath: runLogs.getLogPath("tsk_f51_local"),
        status: "completed",
        ownerInstanceId: "this-instance",
        ownerPid: process.pid,
      }),
    );
    hydratePersistedTasks(state);
    expect(state.tasks.has("tsk_f51_local")).toBe(true);
  });

  it("F54: never removes a worktree owned by a live foreign process, but removes dead-owner orphans", () => {
    const dataDir = makeTmp("aom-f54-data-");
    const runLogs = new RunLogStore(dataDir);
    const foreignWt = path.join(dataDir, "worktrees", "tsk_f54_foreign");
    fs.mkdirSync(foreignWt, { recursive: true });
    fs.writeFileSync(path.join(foreignWt, "work.txt"), "keep\n");
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f54_foreign",
        logPath: runLogs.getLogPath("tsk_f54_foreign"),
        status: "needs_input",
        ownerInstanceId: "other-live-instance",
        ownerPid: process.pid,
      }),
    );

    const state = makeCleanupState(runLogs, dataDir);
    expect(() => cleanupWorktree(state, "tsk_f54_foreign", { force: true })).toThrow(/another live Maestro process/i);
    expect(fs.existsSync(foreignWt)).toBe(true);

    const deadWt = path.join(dataDir, "worktrees", "tsk_f54_dead");
    fs.mkdirSync(deadWt, { recursive: true });
    runLogs.saveTaskRecord(
      makeRecord({
        taskId: "tsk_f54_dead",
        logPath: runLogs.getLogPath("tsk_f54_dead"),
        status: "running",
        ownerInstanceId: "dead-instance",
        ownerPid: getDeadPid(),
      }),
    );
    const removed = cleanupWorktree(state, "tsk_f54_dead", { force: true });
    expect(removed.removed).toBe(true);
    expect(fs.existsSync(deadWt)).toBe(false);
  });

  it("F62: detects untracked files even when status.showUntrackedFiles=no, preserving spaced names", () => {
    const repo = makeTmp("aom-f62-repo-");
    initGitRepo(repo);
    const dataDir = makeTmp("aom-f62-data-");
    const wt = createCoderWorktree(repo, dataDir, "tsk_f62");
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: wt.worktreePath, stdio: "ignore" });
    fs.writeFileSync(path.join(wt.worktreePath, "new file.txt"), "hello\n");

    const infos = listWorktrees(dataDir);
    const info = infos.find((w) => w.taskId === "tsk_f62");
    expect(info?.dirty).toBe(true);
    expect(info?.changedFiles).toContain("new file.txt");

    const runLogs = new RunLogStore(dataDir);
    const state = makeCleanupState(runLogs, dataDir);
    expect(() => cleanupWorktree(state, "tsk_f62")).toThrow(/uncommitted changes/i);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("F66: keeps a clean worktree that holds an unintegrated detached commit unless forced", () => {
    const repo = makeTmp("aom-f66-repo-");
    initGitRepo(repo);
    const dataDir = makeTmp("aom-f66-data-");
    const wt = createCoderWorktree(repo, dataDir, "tsk_f66");
    git(wt.worktreePath, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test User",
      "commit",
      "--allow-empty",
      "-m",
      "unintegrated work",
    ]);
    const statusOut = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: wt.worktreePath,
      encoding: "utf8",
    });
    expect(statusOut).toBe("");

    const runLogs = new RunLogStore(dataDir);
    const state = makeCleanupState(runLogs, dataDir);
    expect(() => cleanupWorktree(state, "tsk_f66")).toThrow(/unintegrated work/i);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);

    expect(cleanupWorktree(state, "tsk_f66", { force: true }).removed).toBe(true);
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
  });

  it("F15+F04 round-trip: persistTask writes bounded evidence and requestedSkills and hydratePersistedTasks restores them", () => {
    const dataDir = makeTmp("aom-f15rt-data-");
    const runLogs = new RunLogStore(dataDir);
    const writerState = {
      ...makeHydrateState(runLogs, "inst-writer"),
      liveStatus: { sync: () => undefined },
    } as never;
    const managed = {
      taskId: "tsk_f15rt", role: "coder", baseRole: "coder", cwd: dataDir, lockRoot: dataDir, writeScopeRecorded: true,
      requestedSkills: ["sqlite-durability"], modelUsed: "mock/m2", stallThresholdMs: 60_000,
      status: "completed", phase: "completed", turnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
      startedAt: 1000, finishedAt: 1500, lastEventAt: 1500, toolCount: 2, recentBreadcrumbs: [],
      abortController: new AbortController(), promise: Promise.resolve({} as never),
    } as never;
    persistTask(writerState, managed, {
      taskId: "tsk_f15rt", sessionId: "ses_rt", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m2", fallbackUsed: true, durationMs: 500, skillsInjected: ["implementation-verification"],
      skillsRecommended: ["security-assessment"], skillsUsed: ["sqlite-durability"], summary: "done",
      truncated: true, logPath: runLogs.getLogPath("tsk_f15rt"), toolCount: 2,
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
      costUsd: 0, filesChanged: [], warnings: ["wrap-up warning"],
      structured: { verification: { ok: false, verifiedByToolEvents: true, failingTests: ["a.test.ts"], verifiedCommands: [{ command: "npm test", exitCode: 1 }] } },
    });

    const readerState = makeHydrateState(new RunLogStore(dataDir), "inst-reader");
    hydratePersistedTasks(readerState);
    const hydrated = readerState.tasks.get("tsk_f15rt");
    expect(hydrated?.hydratedFromDisk).toBe(true);
    expect(hydrated?.requestedSkills).toEqual(["sqlite-durability"]);
    expect(hydrated?.result?.fallbackUsed).toBe(true);
    expect(hydrated?.result?.truncated).toBe(true);
    expect(hydrated?.result?.skillsInjected).toEqual(["implementation-verification"]);
    expect(hydrated?.result?.skillsUsed).toEqual(["sqlite-durability"]);
    expect(hydrated?.result?.warnings).toEqual(["wrap-up warning"]);
    expect(hydrated?.result?.structured?.verification?.ok).toBe(false);
  });
});
