import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { computePermissionHash } from "../src/runner/helpers.js";
import { cancelTask, steerTask } from "../src/runner/session-control.js";
import { resumeTask } from "../src/runner/session-resume.js";
import { getStatus, waitTasks } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState, TaskSnapshot } from "../src/runner/types.js";
import type { RunLogStore } from "../src/run-log.js";
import { RunLogStore as RealRunLogStore } from "../src/run-log.js";
import type { TaskResult } from "../src/types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface ClientControls {
  archived: string[];
  created: string[];
  instructions: Array<{ sessionId: string; key: string; content: string }>;
  contextText: string;
  waitError?: Error;
  interruptConfirmed: boolean;
  activeSessions: string[];
}

function makeClient(controls: ClientControls): OpenCodeClient {
  let counter = 0;
  const promptedSessions = new Set<string>();
  return {
    updateSession: async (id: string, patch?: { archived?: boolean }) => {
      if (patch?.archived) controls.archived.push(id);
      return {};
    },
    createSession: async () => {
      const id = `ses_new_${++counter}`;
      controls.created.push(id);
      return { id };
    },
    putSessionInstruction: async (sessionId: string, key: string, content: string) => {
      controls.instructions.push({ sessionId, key, content });
    },
    listSkills: async () => [],
    listActiveSessions: async () => controls.activeSessions,
    interruptSession: async () => ({ interrupted: controls.interruptConfirmed }),
    subscribeEvents: () => () => undefined,
    waitEventStreamReady: async () => true,
    promptSession: async (sid: string) => {
      promptedSessions.add(sid);
      return {};
    },
    waitSession: async () => {
      if (controls.waitError) throw controls.waitError;
      return {};
    },
    getSessionContext: async (sid: string) =>
      promptedSessions.has(sid)
        ? [{ role: "assistant", text: controls.contextText, tokens: { input: 5, output: 5 } }]
        : [],
    getSessionDiff: async () => [],
    replyPermission: async () => undefined,
  } as unknown as OpenCodeClient;
}

function makeControls(overrides: Partial<ClientControls> = {}): ClientControls {
  return {
    archived: [], created: [], instructions: [], contextText: "Resumed output",
    interruptConfirmed: true, activeSessions: [], ...overrides,
  };
}

function buildTask(opts: {
  taskId: string;
  workDir: string;
  dataDir: string;
  permissionHash?: string;
  overrides?: Partial<ManagedTask>;
}): ManagedTask {
  const config = loadEffectiveConfig({ dataDir: opts.dataDir, cwd: opts.workDir, strictUserPolicy: true });
  const roleCfg = getEffectiveRoleConfig(config, "explorer");
  const permissions = compileRolePermissions(roleCfg.baseRole, {
    allowedWriteGlobs: roleCfg.allowedWriteGlobs,
    allowedShellPatterns: roleCfg.allowedShellPatterns,
    extraMcpAllows: roleCfg.extraMcpAllows,
  });
  const permissionHash =
    "permissionHash" in opts
      ? opts.permissionHash
      : computePermissionHash(
          permissions,
          config.strictModelPolicy,
          [roleCfg.model, ...roleCfg.fallbacks],
          { allowAdHocModelOverride: config.allowAdHocModelOverride, agent: roleCfg.agent ?? null },
        );
  const oldResult: TaskResult = {
    taskId: opts.taskId, sessionId: "ses_old", role: "explorer", baseRole: "explorer", status: "completed",
    modelUsed: roleCfg.model, fallbackUsed: false, durationMs: 1_000, skillsInjected: [], summary: "OLD RESULT",
    truncated: false, logPath: path.join(opts.dataDir, "runs", `${opts.taskId}.jsonl`), toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [],
  };
  const task: ManagedTask = {
    taskId: opts.taskId, role: "explorer", baseRole: "explorer", cwd: opts.workDir,
    writeScopeRecorded: true, modelUsed: roleCfg.model, permissionHash, stallThresholdMs: config.stallThresholdMs,
    status: "completed", phase: "completed", turnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
    startedAt: Date.now() - 600_000, finishedAt: Date.now() - 599_000, lastEventAt: Date.now() - 599_000,
    toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(oldResult), result: oldResult, sessionId: "ses_old",
  };
  return Object.assign(task, opts.overrides ?? {});
}

function buildState(opts: {
  dataDir: string;
  client: OpenCodeClient;
  runLogs: RunLogStore;
  tasks: ManagedTask[];
  getClient?: () => Promise<OpenCodeClient>;
}): RunnerState {
  return {
    instanceId: "test_instance", dataDir: opts.dataDir, pluginRoot: undefined,
    getClient: opts.getClient ?? (async () => opts.client),
    models: {
      resolveModelChain: async () => ({
        selected: { providerID: "opencode-go", modelID: "hy4-flash" },
        candidates: [{ providerID: "opencode-go", modelID: "hy4-flash" }], warnings: [],
      }),
      invalidate: () => undefined,
    } as unknown as ModelCatalogService,
    cooldowns: new ProviderCooldownTracker(),
    goQuotaRotator: { handleRateLimitError: async () => ({ action: "model_fallback" }) } as unknown as OpenCodeGoQuotaRotator,
    runLogs: opts.runLogs,
    liveStatus: { sync: () => undefined, clear: () => undefined } as unknown as RunnerState["liveStatus"],
    semaphore: new AsyncSemaphore(5),
    workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(),
    resumingTasks: new Set<string>(), tasks: new Map(opts.tasks.map((t) => [t.taskId, t])),
    hydratedInFlightSessions: [], reconcilePromise: null, maxRetainedTasks: 100,
  } as unknown as RunnerState;
}

describe("audit wave 6 resume lifecycle, control and queue metrics", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-wave6-resume-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { allowedExternalRoots: [workDir] } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("F64+F04: legacy record without permissionHash rotates and reinjects recorded skills", async () => {
    fs.mkdirSync(path.join(workDir, ".agents", "skills", "MySkill"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".agents", "skills", "MySkill", "SKILL.md"),
      "---\nname: MySkill\ndescription: Resume skill\n---\nRe-check the change.",
    );
    const controls = makeControls();
    const task = buildTask({
      taskId: "tsk_legacy", workDir, dataDir, permissionHash: undefined,
      overrides: { requestedSkills: ["MySkill"] },
    });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({ dataDir, client: makeClient(controls), runLogs, tasks: [task] });

    const launched = await steerTask(state, task.taskId, "Continue");
    expect(launched.rotatedSession).toBe(true);
    expect(controls.created).toHaveLength(1);
    const result = await task.promise;
    expect(result.sessionId).toBe(controls.created[0]);
    expect(result.skillsInjected).toContain("MySkill");
    expect(controls.instructions.some((i) => i.sessionId === controls.created[0] && i.key === "agy-skill.myskill")).toBe(true);
    expect(controls.instructions.some((i) => i.sessionId === controls.created[0] && i.key === "agy-role")).toBe(true);
  });

  it("F02-resume: needs_input keeps the worktree; a missing worktree fails clearly", async () => {
    const controls = makeControls({ contextText: "[NEEDS_INPUT]: approve the patch?" });
    const wt = path.join(workDir, "wt");
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, "marker.txt"), "keep me");
    const task = buildTask({ taskId: "tsk_wt", workDir, dataDir, overrides: { worktreePath: wt } });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({ dataDir, client: makeClient(controls), runLogs, tasks: [task] });

    await steerTask(state, task.taskId, "Continue in worktree");
    const result = await task.promise;
    expect(result.status).toBe("needs_input");
    expect(fs.existsSync(path.join(wt, "marker.txt"))).toBe(true);

    const missing = buildTask({
      taskId: "tsk_missing_wt", workDir, dataDir,
      overrides: { worktreePath: path.join(workDir, "gone") },
    });
    const state2 = buildState({ dataDir, client: makeClient(makeControls()), runLogs, tasks: [missing] });
    await expect(steerTask(state2, missing.taskId, "Continue")).rejects.toThrow(/worktree.*no longer exists/i);
  });

  it("F03-resume: an unconfirmed session terminal state is never archived", async () => {
    const controls = makeControls({
      waitError: new Error("connection dropped"), interruptConfirmed: false, activeSessions: ["ses_old"],
    });
    const task = buildTask({ taskId: "tsk_unconfirmed", workDir, dataDir });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({ dataDir, client: makeClient(controls), runLogs, tasks: [task] });

    await steerTask(state, task.taskId, "Continue");
    const result = await task.promise;
    expect(task.needsReconciliation).toBe(true);
    expect(result.status).toBe("failed");
    expect(controls.archived).not.toContain("ses_old");
  });

  it("F13: resumed turn queue/execution metrics are relative to the current turn", async () => {
    const controls = makeControls();
    const task = buildTask({ taskId: "tsk_timing", workDir, dataDir });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({ dataDir, client: makeClient(controls), runLogs, tasks: [task] });

    const before = Date.now();
    await steerTask(state, task.taskId, "Continue");
    expect(task.turnStartedAt).toBeGreaterThanOrEqual(before);
    const snapshot = getStatus(state, task.taskId) as TaskSnapshot;
    expect(snapshot.queueMs ?? 0).toBeLessThan(5_000);
    await task.promise;
  });

  it("F30: overlapping cancel and resume on needs_input serialize instead of contradicting state", async () => {
    const controls = makeControls();
    const client = makeClient(controls);
    let releaseClient!: () => void;
    const clientGate = new Promise<void>((resolve) => { releaseClient = resolve; });
    const task = buildTask({
      taskId: "tsk_race", workDir, dataDir,
      overrides: { status: "needs_input", phase: "needs_input", needsReconciliation: true, pendingQuestion: "Approve?" },
    });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({
      dataDir, client, runLogs, tasks: [task], getClient: async () => { await clientGate; return client; },
    });

    const steerOutcome = steerTask(state, task.taskId, "Continue").catch((err) => err);
    for (let i = 0; i < 50 && !state.resumingTasks.has(task.taskId); i++) await sleep(2);
    expect(state.resumingTasks.has(task.taskId)).toBe(true);
    const cancelPromise = cancelTask(state, task.taskId);
    await sleep(20);
    expect(task.status).toBe("needs_input"); // cancel is serialized behind the in-flight resume
    releaseClient();
    const [, cancelled] = await Promise.all([steerOutcome, cancelPromise]);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.status).toBe("cancelled");
    expect(task.status).toBe("cancelled");
    expect(controls.archived).toContain("ses_old");
  });

  it("F38-resume: EACCES on the post-commit steer log append still launches a live execution promise", async () => {
    const controls = makeControls();
    const task = buildTask({ taskId: "tsk_eacces", workDir, dataDir });
    const runLogs = new RealRunLogStore(dataDir);
    const originalAppend = runLogs.append.bind(runLogs);
    let injected = false;
    runLogs.append = (taskId, entry) => {
      if (!injected && entry.type === "steer") {
        injected = true;
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return originalAppend(taskId, entry);
    };
    const oldPromise = task.promise;
    const state = buildState({ dataDir, client: makeClient(controls), runLogs, tasks: [task] });

    const launched = await steerTask(state, task.taskId, "Continue");
    expect(launched.status).toBe("queued");
    expect(task.promise).not.toBe(oldPromise);
    const result = await task.promise;
    expect(result.status).toBe("completed");
    expect(result.warnings.some((w) => /Failed to append diagnostic "steer"/.test(w))).toBe(true);
  });

  it("F55: a delayed getClient cannot exceed the resume preparation deadline", async () => {
    const task = buildTask({ taskId: "tsk_deadline", workDir, dataDir });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({
      dataDir, client: makeClient(makeControls()), runLogs, tasks: [task],
      getClient: () => new Promise<OpenCodeClient>(() => undefined),
    });
    state.resumingTasks.add(task.taskId);
    const started = Date.now();
    await expect(resumeTask(state, task, task.taskId, "Continue", "steer", 50)).rejects.toThrow(/timed out/i);
    expect(Date.now() - started).toBeLessThan(500);
    expect(task.promise).not.toBe(undefined);
  });

  it("F63: waiting during resume prep never returns the previous terminal result", async () => {
    const task = buildTask({ taskId: "tsk_wait_resume", workDir, dataDir });
    const runLogs = new RealRunLogStore(dataDir);
    const state = buildState({ dataDir, client: makeClient(makeControls()), runLogs, tasks: [task] });
    let finishPrep!: () => void;
    state.resumingTasks.add(task.taskId);
    task.resumePrepPromise = new Promise<void>((resolve) => { finishPrep = resolve; });

    const waiting = waitTasks(state, [task.taskId], { timeoutMs: 2_000 });
    let settled = false;
    void waiting.then(() => { settled = true; });
    await sleep(40);
    expect(settled).toBe(false);
    const resumingSnapshot = getStatus(state, task.taskId) as TaskSnapshot;
    expect(resumingSnapshot.status).toBe("queued");
    expect(resumingSnapshot.result).toBeUndefined();

    const newResult: TaskResult = {
      ...(task.result as TaskResult), summary: "NEW RESULT", durationMs: 5,
    };
    state.resumingTasks.delete(task.taskId);
    task.result = newResult;
    task.promise = Promise.resolve(newResult);
    task.finishedAt = Date.now();
    task.resumePrepPromise = undefined;
    finishPrep();

    const outcome = await waiting;
    expect(outcome.completed).toHaveLength(1);
    expect(outcome.completed[0].summary).toBe("NEW RESULT");
  });
});
