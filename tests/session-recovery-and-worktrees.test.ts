import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { auditSessionFiles, capturePreDirtySnapshot } from "../src/runner/write-audit.js";
import { pruneTaskMap } from "../src/runner/task-store.js";
import { cleanupWorktree } from "../src/runner/worktree.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { ensureUserConfigFile } from "../src/config.js";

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
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

function setupModelsConfig(dataDir: string): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  for (const role of ["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("session recovery, ownership checks, write audits & worktrees", () => {
  it("blocks fallback when prior attempt stop cannot be confirmed (needsReconciliation)", async () => {
    const dataDir = makeTmp("aom-d001-data-");
    const workDir = makeTmp("aom-d001-ws-");
    setupModelsConfig(dataDir);
    const createdSessions: string[] = [];
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => {
        throw new Error("server unreachable during active check");
      },
      createSession: async () => {
        const id = `ses_${createdSessions.length + 1}`;
        createdSessions.push(id);
        return { id };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        throw new Error("HTTP 503 connection dropped after accept");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async () => {
        throw new Error("interrupt failed");
      },
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs });

    const res = await runner.runSync({ role: "explorer", prompt: "test d001", cwd: workDir }, { mcpRoots: [workDir] });
    expect(res.status).toBe("failed");
    // Second model candidate MUST NEVER be started when first session termination is unconfirmed!
    expect(createdSessions).toEqual(["ses_1"]);
    const persisted = runLogs.getTaskRecord(res.taskId);
    expect(persisted?.needsReconciliation).toBe(true);
    expect(persisted?.sessionId).toBe("ses_1");
  });

  it("preserves worktree on unconfirmed form interrupt, rejects missing HEAD subdir, and rejects writer useWorktree", async () => {
    const dataDir = makeTmp("aom-d002-data-");
    const repoDir = makeTmp("aom-d002-repo-");
    initGitRepo(repoDir, { "src/a.ts": "export const a = 1;\n" });
    const untrackedSubdir = path.join(repoDir, "untracked-pkg");
    fs.mkdirSync(untrackedSubdir, { recursive: true });
    setupModelsConfig(dataDir);

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => [{ id: "ses_form_1" }],
      createSession: async () => ({ id: "ses_form_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        setTimeout(() => {
          for (const fn of listeners) {
            fn({ type: "form.asked", sessionID: "ses_form_1", properties: { prompt: "Confirm schema?" } });
          }
        }, 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async () => {
        throw new Error("interrupt unreachable");
      },
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs });

    // D047: non-coder useWorktree must be rejected
    const writerWt = await runner.runSync(
      { role: "writer", prompt: "write", cwd: repoDir, useWorktree: true },
      { mcpRoots: [repoDir] },
    );
    expect(writerWt.status).toBe("failed");
    expect(writerWt.error).toMatch(/only supported for "coder"/i);

    // D013: untracked subdir missing in HEAD must fail instead of falling back to repo root
    const missingSub = await runner.runSync(
      {
        role: "coder",
        prompt: "edit",
        cwd: untrackedSubdir,
        useWorktree: true,
      },
      { mcpRoots: [repoDir] },
    );
    expect(missingSub.status).toBe("failed");
    expect(missingSub.error).toMatch(/does not exist in HEAD/i);

    // D002: form.asked with unconfirmed interrupt MUST keep worktree intact!
    const formRes = await runner.runSync(
      {
        role: "coder",
        prompt: "need confirmation",
        cwd: repoDir,
        useWorktree: true,
        timeoutMs: 10_000,
      },
      { mcpRoots: [repoDir] },
    );
    expect(formRes.status).toBe("needs_input");
    expect(formRes.worktreePath).toBeTruthy();
    expect(fs.existsSync(formRes.worktreePath!)).toBe(true);
    // Clean up worktree manually after assertion
    execFileSync("git", ["worktree", "remove", "--force", formRes.worktreePath!], { cwd: repoDir, stdio: "ignore" });
  });

  it("skips live other-process tasks during reconciliation and fails closed on corrupt index.json", async () => {
    const dataDir = makeTmp("aom-d004-data-");
    const workDir = makeTmp("aom-d004-ws-");
    const runLogs = new RunLogStore(dataDir);

    // Record an active task owned by a DIFFERENT instanceId with our current alive PID
    runLogs.saveTaskRecord({
      taskId: "tsk_live_peer",
      sessionId: "ses_live_peer",
      role: "coder",
      baseRole: "coder",
      cwd: workDir,
      lockRoot: workDir,
      status: "running",
      modelUsed: "mock/m1",
      startedAt: Date.now(),
      updatedAt: Date.now(),
      durationMs: 0,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "",
      logPath: runLogs.getLogPath("tsk_live_peer"),
      ownerInstanceId: "other-live-maestro-instance",
      ownerPid: process.pid,
    });

    const interrupted: string[] = [];
    const client = {
      listActiveSessions: async () => [{ id: "ses_live_peer" }],
      interruptSession: async (sid: string) => {
        interrupted.push(sid);
        return { interrupted: true };
      },
      updateSession: async () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client: client as never, cooldowns }),
      cooldowns,
      runLogs,
    });

    const rec = await runner.reconcileHydratedTasks();
    expect(rec.status).toBe("clean");
    // Must NOT hijack or interrupt a session owned by another live Maestro process!
    expect(interrupted).toEqual([]);
    expect(runLogs.getTaskRecord("tsk_live_peer")?.status).toBe("running");

    // D005: Corrupt index.json must NOT be silently overwritten on write!
    const indexPath = path.join(dataDir, "runs", "index.json");
    const corruptRaw = "{ not valid json !!!";
    fs.writeFileSync(indexPath, corruptRaw, "utf8");
    expect(runLogs.loadIndex()).toEqual([]);
    expect(() => runLogs.loadIndex({ strict: true })).toThrow(/invalid JSON/i);
    expect(() =>
      runLogs.saveTaskRecord({
        taskId: "tsk_new",
        role: "explorer",
        baseRole: "explorer",
        cwd: workDir,
        status: "completed",
        modelUsed: "mock/m1",
        startedAt: Date.now(),
        updatedAt: Date.now(),
        durationMs: 0,
        toolCount: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        costUsd: 0,
        filesChanged: [],
        summaryExcerpt: "",
        logPath: runLogs.getLogPath("tsk_new"),
      }, { strict: true }),
    ).toThrow(/invalid JSON/i);
    expect(fs.readFileSync(indexPath, "utf8")).toBe(corruptRaw);
  });

  it("guards double-resume races, live MCP root revocation, reused context failures & retention protection", async () => {
    const dataDir = makeTmp("aom-d006-data-");
    const workDir = makeTmp("aom-d006-ws-");
    const otherRoot = makeTmp("aom-d006-other-");
    setupModelsConfig(dataDir);

    let holdNextGetClient = false;
    let releaseGetClient!: () => void;
    let promptCalls = 0;
    let failContextOnReuse = false;
    const listeners = new Set<(ev: OpenCodeEvent) => void>();

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => [],
      createSession: async () => ({ id: "ses_r1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        promptCalls++;
        setTimeout(() => {
          for (const fn of listeners) fn({ type: "session.idle", sessionID: "ses_r1" });
        }, 15);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => {
        if (failContextOnReuse) throw new Error("context API 500");
        return Array.from({ length: promptCalls }, (_, i) => ({
          info: { id: `m_${i + 1}`, role: "assistant" },
          parts: [{ type: "text", text: `turn ${i + 1}` }],
        }));
      },
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => {
        if (holdNextGetClient) {
          holdNextGetClient = false;
          await new Promise<void>((resolve) => {
            releaseGetClient = resolve;
          });
        }
        return client;
      },
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs,
    });

    const first = await runner.runSync({ role: "explorer", prompt: "initial", cwd: workDir }, { mcpRoots: [workDir] });
    expect(first.status).toBe("completed");

    // D009: Revoked live MCP roots must reject resume!
    await expect(
      runner.steerTask(first.taskId, "follow up", "steer", 5000, [otherRoot]),
    ).rejects.toThrow(/outside/i);

    // D006/D052: Concurrent pre-await double resume MUST allow only one caller!
    holdNextGetClient = true;
    const p1 = runner.steerTask(first.taskId, "resume 1", "steer", 5000, [workDir]);
    const p2 = runner.steerTask(first.taskId, "resume 2", "steer", 5000, [workDir]);
    await expect(p2).rejects.toThrow(/resume operation in progress/i);
    releaseGetClient();
    const r1 = await p1;
    expect(r1.sessionId).toBe("ses_r1");
    await runner.waitTasks([first.taskId], { timeoutMs: 5000 });
    expect(promptCalls).toBe(2);

    // D008/D050: Failing baseline context read on reused session must fail closed (never silently fall back to 0)!
    failContextOnReuse = true;
    await runner.steerTask(first.taskId, "resume fail ctx", "steer", 5000, [workDir]);
    const waited = await runner.waitTasks([first.taskId], { timeoutMs: 5000 });
    expect(waited.completed[0]?.status).toBe("failed");
    expect(waited.completed[0]?.error).toMatch(/context API 500/i);

    // D019: pruneTaskMap never evicts tasks in resumingTasks
    const dummyTask = (id: string, startedAt: number): ManagedTask =>
      ({
        taskId: id,
        role: "explorer",
        baseRole: "explorer",
        cwd: workDir,
        workspaceRoots: [workDir],
        status: "completed",
        phase: "completed",
        startedAt,
        lastEventAt: startedAt,
        stallThresholdMs: 60_000,
        toolCount: 0,
        recentBreadcrumbs: [],
        confirmedTouchedPaths: new Set(),
        abortController: new AbortController(),
        promise: Promise.resolve({} as never),
        modelUsed: "mock/m1",
        logPath: "",
        writeScopeRecorded: true,
        turnGeneration: 1,
      }) as ManagedTask;
    const fakeState = {
      maxRetainedTasks: 1,
      tasks: new Map([
        ["t_resuming", dummyTask("t_resuming", 1)],
        ["t_other", dummyTask("t_other", 2)],
      ]),
      resumingTasks: new Set(["t_resuming"]),
    } as unknown as RunnerState;
    pruneTaskMap(fakeState);
    expect(fakeState.tasks.has("t_resuming")).toBe(true);
    expect(fakeState.tasks.has("t_other")).toBe(false);
  });

  it("detects equal-mtime/size content changes via sha256 and excludes secrets/symlinks in reviewer diff", async () => {
    const repoDir = makeTmp("aom-d012-repo-");
    const outsideDir = makeTmp("aom-d012-out-");
    initGitRepo(repoDir, { "src/file.ts": "const v = 1111;\n" });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE\n");

    // Make src/file.ts already dirty before snapshot, then mutate with EXACT SAME byte length and mtime!
    const filePath = path.join(repoDir, "src/file.ts");
    fs.writeFileSync(filePath, "const v = 1112;\n");
    const origStat = fs.statSync(filePath);
    const preDirty = capturePreDirtySnapshot(repoDir);

    // Mutate file with EXACT SAME byte length and restore EXACT SAME mtime!
    const fakeClient = { getSessionDiff: async () => [{ path: "src/file.ts" }] } as unknown as OpenCodeClient;
    const fakeState = { tasks: new Map(), fileLocks: new FileOwnershipLockManager() } as unknown as RunnerState;
    const fakeManaged = {
      taskId: "tsk_sha",
      role: "coder",
      baseRole: "coder",
      cwd: repoDir,
      workspaceRoots: [repoDir],
      status: "running",
      phase: "running",
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      stallThresholdMs: 60_000,
      toolCount: 0,
      recentBreadcrumbs: [],
      confirmedTouchedPaths: new Set(),
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
      modelUsed: "mock/m1",
      logPath: "",
      writeScopeRecorded: true,
      turnGeneration: 1,
    } as ManagedTask;
    // Before mutation: unchanged pre-dirty file is excluded
    const auditBefore = await auditSessionFiles(fakeState, {
      client: fakeClient,
      managed: fakeManaged,
      sessionId: "ses_sha",
      baseRole: "coder",
      execDir: repoDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/file.ts"],
      sessionTouchedPaths: [],
      preDirtySnapshot: preDirty,
      warnings: [],
    });
    expect(auditBefore.filesChanged).toEqual([]);

    // After same-size/same-mtime content mutation: sha256 detects the edit!
    fs.writeFileSync(filePath, "const v = 2222;\n");
    fs.utimesSync(filePath, origStat.atime, origStat.mtime);
    const audit = await auditSessionFiles(fakeState, {
      client: fakeClient,
      managed: fakeManaged,
      sessionId: "ses_sha",
      baseRole: "coder",
      execDir: repoDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/file.ts"],
      sessionTouchedPaths: [],
      preDirtySnapshot: preDirty,
      warnings: [],
    });
    expect(audit.filesChanged).toContain("src/file.ts");

    // D014: reviewer diff MUST exclude .env, .git, and symlinked untracked files!
    fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=super_secret_env_value\n");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(repoDir, "link.txt"));
    fs.writeFileSync(path.join(repoDir, "normal.ts"), "export const ok = true;\n");

    const diff = await captureReviewerGitDiff(repoDir, { mode: "working-tree" });
    expect(diff.fenced).toContain("normal.ts");
    expect(diff.fenced).not.toContain("super_secret_env_value");
    expect(diff.fenced).not.toContain("TOP_SECRET_OUTSIDE");
    expect(diff.fenced).toContain("omitted for boundary safety");
    // Reviewer catch: path-traversal taskId in cleanupWorktree must NEVER delete ${dataDir}/runs!
    const wtDataDir = makeTmp("aom-wt-trav-");
    const runsDir = path.join(wtDataDir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    expect(() =>
      cleanupWorktree(
        { dataDir: wtDataDir, tasks: new Map(), resumingTasks: new Set() } as unknown as RunnerState,
        "../runs",
        { force: true },
      ),
    ).toThrow(/Invalid taskId/i);
    expect(fs.existsSync(runsDir)).toBe(true);
  });
});
