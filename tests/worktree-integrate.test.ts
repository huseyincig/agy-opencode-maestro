import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { registerWorktreeTools } from "../src/mcp/worktree-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { buildManagedTask, buildReconstructedResult } from "../src/runner/persisted-record.js";
import { hydratePersistedTasks, persistTask } from "../src/runner/recovery.js";
import { awaitDependencies } from "../src/runner/dependencies.js";
import { waitTasks } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { integrateTaskWorktree } from "../src/runner/worktree-integrate.js";
import { cleanupWorktree, createCoderWorktree } from "../src/runner/worktree.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const write = (root: string, rel: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const lines = (first: string, last: string) => `${first}\nb\nc\nd\ne\nf\ng\nh\ni\n${last}\n`;

function initRepo(): string {
  const dir = makeTmp("aom-integrate-repo-");
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  write(dir, "src/app.ts", lines("a", "j"));
  write(dir, "src/old.ts", "export const old = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function makeState(dataDir: string): RunnerState {
  return {
    instanceId: "inst_test", dataDir, runLogs: new RunLogStore(dataDir), fileLocks: new FileOwnershipLockManager(),
    tasks: new Map(), resumingTasks: new Set(), hydratedInFlightSessions: [], liveStatus: { sync: () => undefined },
  } as unknown as RunnerState;
}

function setup(base: "head" | "working-tree" = "head", prepare?: (repo: string) => void, checkout?: (repo: string) => string) {
  const taskId = "tsk_int";
  const repo = initRepo();
  prepare?.(repo);
  const cwd = checkout?.(repo) ?? repo;
  const dataDir = makeTmp("aom-integrate-data-");
  const state = makeState(dataDir);
  const wt = createCoderWorktree(cwd, dataDir, taskId, { base });
  const managed = {
    taskId, role: "coder", baseRole: "coder", cwd, status: "completed", phase: "completed",
    worktreePath: wt.worktreePath, worktreeExecDir: wt.worktreeExecDir, worktreeBase: wt.worktreeBase,
    worktreeBaseRevision: wt.baseRevision, worktreeBaselineTree: wt.baselineTree, writeScopeRecorded: false,
    modelUsed: "mock/m1", turnGeneration: 1, startedAt: Date.now(), lastEventAt: Date.now(), toolCount: 0,
    recentBreadcrumbs: [], confirmedTouchedPaths: new Set<string>(),
  } as unknown as ManagedTask;
  state.tasks.set(taskId, managed);
  return { repo, dataDir, state, wt, managed, taskId };
}

const resultWith = (extra: Record<string, unknown>) => extra as unknown as ManagedTask["result"];

describe("createCoderWorktree baseline tree", () => {
  it("captures a tree without commits or real-index changes", () => {
    const { repo, wt } = setup("working-tree", (r) => {
      write(r, "src/app.ts", lines("dirty", "j"));
      write(r, "new.txt", "untracked\n");
    });
    expect(wt.baselineTree).toMatch(/^[0-9a-f]{40,64}$/);
    expect(git(wt.worktreePath, "show", `${wt.baselineTree}:new.txt`)).toBe("untracked\n");
    expect(git(wt.worktreePath, "status", "--porcelain")).toContain("?? new.txt");
    expect(git(wt.worktreePath, "diff", "--cached", "--name-only")).toBe("");
    expect(git(wt.worktreePath, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("is not captured for head worktrees", () => {
    expect(setup("head").wt.baselineTree).toBeUndefined();
  });
});

describe("integrateTaskWorktree", () => {
  it("dry-runs then applies head changes, keeping dirty main edits and the real index", async () => {
    const { repo, state, wt, managed, taskId } = setup("head");
    write(repo, "src/app.ts", lines("main-edit", "j"));
    write(wt.worktreePath, "src/app.ts", lines("a", "worker-edit"));
    write(wt.worktreePath, "src/added.bin", Buffer.from([0, 255, 1, 2]));
    fs.rmSync(path.join(wt.worktreePath, "src/old.ts"));

    const dry = await integrateTaskWorktree(state, taskId, { dryRun: true });
    expect(dry).toMatchObject({ ok: true, integrated: false, dryRun: true, cleanedUp: false });
    expect([...dry.files].sort()).toEqual(["src/added.bin", "src/app.ts", "src/old.ts"]);
    expect(read(repo, "src/app.ts")).toBe(lines("main-edit", "j"));
    expect(fs.existsSync(path.join(repo, "src/added.bin"))).toBe(false);

    const res = await integrateTaskWorktree(state, taskId);
    expect(res).toMatchObject({ ok: true, integrated: true, dryRun: false, cleanedUp: true });
    expect(read(repo, "src/app.ts")).toBe(lines("main-edit", "worker-edit"));
    expect([...fs.readFileSync(path.join(repo, "src/added.bin"))]).toEqual([0, 255, 1, 2]);
    expect(fs.existsSync(path.join(repo, "src/old.ts"))).toBe(false);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(managed.worktreePath).toBeUndefined();
    expect(state.runLogs.getTaskRecord(taskId)?.worktreePath).toBeUndefined();
    expect(state.resumingTasks.size).toBe(0);
  });

  it("applies only the worker delta for working-tree worktrees", async () => {
    const { repo, state, wt, taskId } = setup("working-tree", (r) => {
      write(r, "src/app.ts", lines("pre-dirty", "j"));
      write(r, "notes.txt", "one\n");
    });
    write(wt.worktreePath, "src/app.ts", lines("pre-dirty", "worker-edit"));
    write(wt.worktreePath, "notes.txt", "one\ntwo\n");

    const dry = await integrateTaskWorktree(state, taskId, { dryRun: true });
    expect([...dry.files].sort()).toEqual(["notes.txt", "src/app.ts"]);

    const res = await integrateTaskWorktree(state, taskId, { cleanupWorktree: false });
    expect(res).toMatchObject({ ok: true, integrated: true, cleanedUp: false });
    expect(read(repo, "src/app.ts")).toBe(lines("pre-dirty", "worker-edit"));
    expect(read(repo, "notes.txt")).toBe("one\ntwo\n");
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("includes commits made inside the worktree", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/old.ts", "export const old = 2;\n");
    git(wt.worktreePath, "commit", "-qam", "worker");
    const res = await integrateTaskWorktree(state, taskId);
    expect(res.files).toEqual(["src/old.ts"]);
    expect(read(repo, "src/old.ts")).toBe("export const old = 2;\n");
  });

  it("preserves the main tree and worktree on conflicts", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(repo, "src/app.ts", lines("main-edit", "j"));
    write(wt.worktreePath, "src/app.ts", lines("worker-edit", "j"));
    write(wt.worktreePath, "src/other.ts", "x\n");
    for (const dryRun of [true, false]) {
      const res = await integrateTaskWorktree(state, taskId, { dryRun });
      expect(res).toMatchObject({ ok: false, integrated: false, cleanedUp: false, worktreePath: wt.worktreePath });
      expect(res.conflicts?.join("\n")).toContain("src/app.ts");
    }
    expect(read(repo, "src/app.ts")).toBe(lines("main-edit", "j"));
    expect(fs.existsSync(path.join(repo, "src/other.ts"))).toBe(false);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("does not overwrite a differing untracked main file", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(repo, "src/added.ts", "mine\n");
    write(wt.worktreePath, "src/added.ts", "worker\n");
    expect((await integrateTaskWorktree(state, taskId)).ok).toBe(false);
    expect(read(repo, "src/added.ts")).toBe("mine\n");
  });

  it("removes a worktree with no changes", async () => {
    const { state, wt, managed, taskId } = setup("head");
    const res = await integrateTaskWorktree(state, taskId);
    expect(res).toMatchObject({ ok: true, integrated: false, noChanges: true, cleanedUp: true, files: [] });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(managed.worktreePath).toBeUndefined();
  });

  it.each([
    ["queued", { status: "queued" }, /active/i],
    ["running", { status: "running" }, /active/i],
    ["needs_input", { status: "needs_input" }, /active/i],
    ["reconciliation", { needsReconciliation: true }, /reconcil/i],
    ["boundary violation", { result: resultWith({ boundaryViolation: true }) }, /boundary/i],
    ["failed verification", { result: resultWith({ structured: { verification: { ok: false } } }) }, /verification/i],
    ["legacy baseline", { worktreeBase: "working-tree", worktreeBaselineTree: undefined }, /manual/i],
  ])("rejects %s", async (_name, patch, message) => {
    const { repo, state, wt, managed, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    Object.assign(managed, patch);
    await expect(integrateTaskWorktree(state, taskId, { allowDriftedHead: true })).rejects.toThrow(message);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  });

  it("allows unverified only when requested, never boundary violations", async () => {
    const { state, wt, managed, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    managed.result = resultWith({ structured: { verification: { ok: false } }, boundaryViolation: true, warnings: [] });
    await expect(integrateTaskWorktree(state, taskId, { allowUnverified: true })).rejects.toThrow(/boundary/i);
    delete managed.result!.boundaryViolation;
    expect((await integrateTaskWorktree(state, taskId, { allowUnverified: true })).integrated).toBe(true);
  });

  it("requires allowDriftedHead when main HEAD moved", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    git(repo, "commit", "-q", "--allow-empty", "-m", "drift");
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/allowDriftedHead/);
    expect((await integrateTaskWorktree(state, taskId, { allowDriftedHead: true })).integrated).toBe(true);
    expect(read(repo, "src/new.ts")).toBe("x\n");
  });

  it.each([".env", "config/.env.local", "secrets/token.txt", "certs/a.pem"])("rejects floor path %s", async (rel) => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    write(wt.worktreePath, rel, "SECRET=1\n");
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/protected|floor/i);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it.each([
    ["relative escape", "../../outside"],
    ["absolute", "/etc/hosts"],
    ["floor target", "../.env"],
  ])("rejects symlink: %s", async (_name, target) => {
    const { repo, state, wt, taskId } = setup("head");
    fs.symlinkSync(target, path.join(wt.worktreePath, "src/link"));
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/symlink/i);
    expect(fs.existsSync(path.join(repo, "src/link"))).toBe(false);
  });

  it("rejects writing through a main-tree symlink that escapes the repository", async () => {
    const { repo, state, wt, taskId } = setup("head");
    const outside = makeTmp("aom-outside-");
    fs.symlinkSync(outside, path.join(repo, "linked"));
    write(wt.worktreePath, "linked/file.txt", "x\n");
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/outside/i);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("enforces mcpRoots", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    await expect(integrateTaskWorktree(state, taskId, { mcpRoots: [makeTmp("aom-other-")] })).rejects.toThrow(/authorized/i);
    await expect(integrateTaskWorktree(state, taskId, { mcpRoots: [path.join(repo, "src", "nope")] })).rejects.toThrow(/authorized/i);
    expect((await integrateTaskWorktree(state, taskId, { mcpRoots: [`file://${repo}`] })).integrated).toBe(true);
  });

  it("rejects a worktreePath that is not the task's managed worktree", async () => {
    const { repo, state, managed, taskId } = setup("head");
    managed.worktreePath = repo;
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/managed/i);
    await expect(integrateTaskWorktree(state, "../x")).rejects.toThrow(/Invalid taskId/);
    await expect(integrateTaskWorktree(state, "tsk_missing")).rejects.toThrow(/not found/i);
  });

  it("waits for an active shared-tree writer before applying", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    const release = await state.fileLocks.acquire(repo, ["src/new.ts"]);
    const pending = integrateTaskWorktree(state, taskId);
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
    release();
    expect((await pending).integrated).toBe(true);
  });

  it("integrates after restart from the persisted record", async () => {
    const { repo, dataDir, state, wt, managed, taskId } = setup("working-tree", (r) => write(r, "src/app.ts", lines("pre", "j")));
    write(wt.worktreePath, "src/app.ts", lines("pre", "worker"));
    persistTask(state, managed);
    const persisted = state.runLogs.getTaskRecord(taskId)!;
    expect(persisted.worktreeBaselineTree).toBe(wt.baselineTree);
    expect(buildManagedTask(persisted, "coder", "completed", undefined, false,
      buildReconstructedResult(persisted, "coder", "completed", undefined)).worktreeBaselineTree).toBe(wt.baselineTree);

    const restarted = makeState(dataDir);
    hydratePersistedTasks(restarted);
    expect((await integrateTaskWorktree(restarted, taskId)).integrated).toBe(true);
    expect(read(repo, "src/app.ts")).toBe(lines("pre", "worker"));
    expect(restarted.runLogs.getTaskRecord(taskId)?.worktreeBaselineTree).toBeUndefined();
  });

  it("integrates from a record that is not loaded in memory", async () => {
    const { repo, state, wt, managed, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    persistTask(state, managed);
    state.tasks.clear();
    expect((await integrateTaskWorktree(state, taskId)).integrated).toBe(true);
    expect(read(repo, "src/new.ts")).toBe("x\n");
    expect(state.runLogs.getTaskRecord(taskId)?.worktreePath).toBeUndefined();
  });
});

describe("integrateTaskWorktree hardening", () => {
  const done = { status: "completed", warnings: [], filesChanged: [] };
  const holdLock = async (state: RunnerState, repo: string, wt: { worktreePath: string }) => {
    write(wt.worktreePath, "src/new.ts", "x\n");
    return state.fileLocks.acquire(repo, ["src/new.ts"]);
  };

  it("does not stall waiters or dependents while blocked on the lock, but blocks cleanup", async () => {
    const { repo, state, wt, managed, taskId } = setup();
    managed.result = resultWith(done);
    managed.promise = Promise.resolve(managed.result!);
    const release = await holdLock(state, repo, wt);
    const pending = integrateTaskWorktree(state, taskId);
    expect((await waitTasks(state, [taskId], { timeoutMs: 1000 })).completed).toHaveLength(1);
    const consumer = { taskId: "tsk_dep", cwd: repo, startedAt: Date.now() } as unknown as ManagedTask;
    expect(await awaitDependencies(state, consumer, [taskId], { budgetMs: 1000, signal: new AbortController().signal })).toMatchObject({ ok: true });
    expect(() => cleanupWorktree(state, taskId, { force: true })).toThrow(/integrat/i);
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/integration in progress/i);
    release();
    expect((await pending).integrated).toBe(true);
    expect(state.integratingTasks?.size).toBe(0);
  });

  it.each([
    ["integration", (state: RunnerState, id: string) => integrateTaskWorktree(state, id)],
    ["cleanup", async (state: RunnerState, id: string) => cleanupWorktree(state, id, { force: true })],
    ["record-only cleanup", async (state: RunnerState, id: string) => { state.tasks.clear(); cleanupWorktree(state, id, { force: true }); }],
  ])("rotates the session after %s removes the worktree", async (name, remove) => {
    const { state, managed, taskId } = setup();
    managed.permissionHash = "hash";
    persistTask(state, managed);
    await remove(state, taskId);
    expect(state.runLogs.getTaskRecord(taskId)).not.toHaveProperty("permissionHash");
    expect(state.runLogs.getTaskRecord(taskId)?.worktreePath).toBeUndefined();
    if (name === "record-only cleanup") return;
    expect(managed.permissionHash).toBeUndefined();
    expect(managed.sessionDirectoryChanged).toBe(true);
  });

  it.each(["nested", "external"])("integrates into the %s linked worktree the task ran in", async (kind) => {
    const { repo, state, wt, managed, taskId } = setup("head", undefined, (r) => {
      const linked = kind === "nested" ? path.join(r, ".wt", "feat") : path.join(makeTmp("aom-linked-"), "feat");
      git(r, "worktree", "add", "-q", "-b", "feat", linked);
      git(linked, "commit", "-q", "--allow-empty", "-m", "feat");
      return linked;
    });
    write(wt.worktreePath, "src/new.ts", "x\n");
    expect((await integrateTaskWorktree(state, taskId, { dryRun: true })).ok).toBe(true);
    git(managed.cwd, "commit", "-q", "--allow-empty", "-m", "drift");
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/allowDriftedHead/);
    expect((await integrateTaskWorktree(state, taskId, { allowDriftedHead: true })).integrated).toBe(true);
    expect(read(managed.cwd, "src/new.ts")).toBe("x\n");
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  });

  it.each([
    ["failed", { status: "failed" }], ["timed_out", { status: "timed_out" }], ["cancelled", { status: "cancelled" }],
    ["contract", { result: resultWith({ ...done, structured: { contract: { ok: false } } }) }],
  ])("refuses %s work unless allowPartial, then warns and preserves it", async (name, patch) => {
    const { state, wt, managed, taskId } = setup();
    write(wt.worktreePath, "src/new.ts", "x\n");
    Object.assign(managed, patch);
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/allowPartial/);
    const res = await integrateTaskWorktree(state, taskId, { allowPartial: true });
    expect(res).toMatchObject({ integrated: true, cleanedUp: false, worktreePath: wt.worktreePath });
    expect(res.warnings.join("\n")).toContain(name);
    expect((await integrateTaskWorktree(state, taskId, { allowPartial: true, cleanupWorktree: true })).cleanedUp).toBe(true);
  });

  it("never lets allowPartial override a boundary violation", async () => {
    const { state, managed, taskId } = setup();
    Object.assign(managed, { status: "failed", result: resultWith({ boundaryViolation: true }) });
    await expect(integrateTaskWorktree(state, taskId, { allowPartial: true })).rejects.toThrow(/boundary/i);
  });

  it.each([["noChanges", false], ["changes", true]])("reports gitignored outputs and preserves the worktree (%s)", async (_n, tracked) => {
    const { repo, state, wt, managed, taskId } = setup("head", (r) => {
      write(r, ".gitignore", "out/\n*.log\n");
      git(r, "add", ".gitignore");
      git(r, "commit", "-qm", "ignore");
    });
    write(wt.worktreePath, "out/report.txt", "r\n");
    write(wt.worktreePath, "run.log", "l\n");
    if (tracked) write(wt.worktreePath, "src/new.ts", "x\n");
    fs.symlinkSync(repo, path.join(wt.worktreePath, "node_modules"));
    write(repo, ".git/info/exclude", "node_modules\n");
    managed.result = resultWith({ ...done, filesChanged: ["run.log", "src/app.ts"] });
    for (const dryRun of [true, false]) {
      const res = await integrateTaskWorktree(state, taskId, { dryRun });
      const warnings = res.warnings.join("\n");
      expect(res).toMatchObject({ ok: true, cleanedUp: false });
      expect(warnings).toContain("run.log");
      expect(warnings).toContain("out/");
      expect(warnings).not.toMatch(/node_modules|src\/app\.ts/);
    }
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    expect((await integrateTaskWorktree(state, taskId, { cleanupWorktree: true })).cleanedUp).toBe(true);
  });

  it.each([
    ["writeScope", { writeScope: ["app.ts"] }],
    ["allowedWriteGlobs", { allowedWriteGlobs: ["**/app.ts"] }],
  ])("enforces %s relative to the task cwd", async (_name, scope) => {
    const { repo, state, wt, managed, taskId } = setup("head", undefined, (r) => path.join(r, "src"));
    Object.assign(managed, scope);
    write(wt.worktreePath, "src/app.ts", lines("a", "worker"));
    expect((await integrateTaskWorktree(state, taskId, { dryRun: true })).ok).toBe(true);
    write(wt.worktreePath, "src/old.ts", "changed\n");
    await expect(integrateTaskWorktree(state, taskId)).rejects.toThrow(/boundary.*old\.ts/i);
    expect(read(repo, "src/app.ts")).toBe(lines("a", "j"));
  });

  it("revalidates HEAD drift after waiting for the lock", async () => {
    const { repo, state, wt, taskId } = setup();
    const release = await holdLock(state, repo, wt);
    const pending = integrateTaskWorktree(state, taskId);
    git(repo, "commit", "-q", "--allow-empty", "-m", "drift");
    release();
    await expect(pending).rejects.toThrow(/allowDriftedHead/);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  });
});

describe("explicit empty allowedWriteGlobs and automatic worktree removal", () => {
  it.each(["in memory", "hydrated"])("refuses integration with [] as deny-all (%s)", async (kind) => {
    const { repo, dataDir, state, wt, managed, taskId } = setup();
    write(wt.worktreePath, "src/new.ts", "x\n");
    let target = state;
    if (kind === "in memory") managed.allowedWriteGlobs = [];
    else {
      applyRoleConfigPatch({ dataDir, scope: "user", role: "coder", mode: "replace", patch: { allowedWriteGlobs: [] } });
      persistTask(state, managed);
      hydratePersistedTasks(target = makeState(dataDir));
    }
    await expect(integrateTaskWorktree(target, taskId)).rejects.toThrow(/boundary.*explicitly empty/i);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  });

  function makeRunner(failPrompt = false) {
    const repo = initRepo(), dataDir = makeTmp("aom-integrate-run-"), dirs: string[] = [];
    applyRoleConfigPatch({ dataDir, scope: "user", role: "coder", mode: "replace",
      patch: { model: "mock/m1", fallbacks: [], defaultSkills: [], allowedExternalRoots: [repo] } });
    const client = {
      listAgents: async () => [], getDefaultModel: async () => null, listSkills: async () => [], listActiveSessions: async () => [],
      listModels: async () => [{ id: "mock/m1", providerID: "mock", modelID: "m1", name: "m1", isFree: true, supportsTools: true, variants: [] }],
      createSession: async (o: { directory: string }) => ({ id: `ses_${dirs.push(o.directory)}` }),
      putSessionInstruction: async () => undefined, waitSession: async () => undefined, updateSession: async () => undefined,
      getSessionDiff: async () => [], interruptSession: async () => ({ interrupted: true }), replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined, waitEventStreamReady: async () => true,
      promptSession: async () => { if (failPrompt) throw new Error("dispatch failed"); },
      getSessionContext: async () => [{ role: "assistant", text: "done", tokens: { input: 1, output: 1 } }],
    } as unknown as OpenCodeClient;
    const cooldowns = new ProviderCooldownTracker(), models = new ModelCatalogService({ client, cooldowns, coldRetryDelayMs: 0 });
    const runner = new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs: new RunLogStore(dataDir) });
    const state = (runner as unknown as { state: RunnerState }).state;
    const run = (worktreeBase: "head" | "working-tree" = "head") => runner.runSync(
      { role: "coder", cwd: repo, prompt: "A", useWorktree: true, worktreeBase, writeScope: ["src/**"] });
    return { repo, dirs, runner, state, run };
  }

  it.each(["head", "working-tree"] as const)("rotates into cwd after a no-change %s worktree is removed", async (base) => {
    const h = makeRunner(), first = await h.run(base);
    expect([first.status, first.worktreePath]).toEqual(["completed", undefined]);
    const steered = await h.runner.steerTask(first.taskId, "Make the change");
    await h.state.tasks.get(first.taskId)!.promise;
    expect(steered).toMatchObject({ rotatedSession: true, rotationReason: "worktree_removed" });
    expect(steered.sessionId).not.toBe(first.sessionId);
    expect(h.dirs.at(-1)).toBe(h.repo);
  });

  it("detaches the session when a failed attempt's clean worktree is removed", async () => {
    const h = makeRunner(true), res = await h.run();
    expect(res.status).toBe("failed");
    expect(h.dirs[0]).not.toBe(h.repo);
    const task = h.state.tasks.get(res.taskId)!;
    expect(task).toMatchObject({ worktreePath: undefined, permissionHash: undefined, sessionDirectoryChanged: true });
    expect(h.state.runLogs.getTaskRecord(res.taskId)).not.toHaveProperty("permissionHash");
  });
});

describe("aom_integrate_worktree tool", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const register = (state: RunnerState, roots: string[]): Handler => {
    let handler: Handler | undefined;
    registerWorktreeTools({
      server: { tool: (...args: unknown[]) => { handler = args.at(-1) as Handler; } } as never,
      runner: { state } as never, awaitRootsReady: async () => undefined, getAuthorizedRoots: () => roots,
    });
    return handler!;
  };

  it("fails closed without authorized roots and integrates with them", async () => {
    const { repo, state, wt, taskId } = setup("head");
    write(wt.worktreePath, "src/new.ts", "x\n");
    expect((await register(state, [])({ taskId })).isError).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
    const res = await register(state, [repo])({ taskId });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ ok: true, integrated: true });
  });
});
