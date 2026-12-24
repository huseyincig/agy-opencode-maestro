import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch, getEffectiveRoleConfig, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { computePermissionHash } from "../src/runner/helpers.js";
import { buildManagedTask, buildReconstructedResult } from "../src/runner/persisted-record.js";
import { hydratePersistedTasks, persistTask } from "../src/runner/recovery.js";
import { steerTask } from "../src/runner/session-control.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { TaskRunner } from "../src/runner.js";
import { RunLogStore, type PersistedTaskRecord } from "../src/run-log.js";
import { isPersistedTaskRecord } from "../src/run-log-lock.js";
import type { EffortLevel, ModelInfo, RoleName, TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(dir); return dir; }
function makeDirs(prefix: string): { dataDir: string; workDir: string } {
  const root = makeTmp(prefix), dataDir = path.join(root, "data"), workDir = path.join(root, "work");
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true });
  return { dataDir, workDir };
}
function initGitRepo(dir: string): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test User");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# readme\n");
  git("add", "."); git("commit", "-q", "-m", "initial");
}
function configureRole(opts: {
  dataDir: string; workDir: string; role: RoleName; model?: string; variant?: string; fallbacks?: string[]; agent?: string; variantsByEffort?: Record<EffortLevel, string | null>;
}): void {
  applyRoleConfigPatch({
    dataDir: opts.dataDir, scope: "user", role: opts.role, mode: "replace",
    patch: {
      model: opts.model ?? "mock/primary", variant: opts.variant ?? "high",
      variantsByEffort: opts.variantsByEffort ?? { fast: "low", balanced: "high", deep: "max" },
      fallbacks: opts.fallbacks ?? [], defaultSkills: [], ...(opts.agent ? { agent: opts.agent } : {}),
      allowedExternalRoots: [opts.workDir],
    },
  });
}
function permissionHashFor(
  dataDir: string, workDir: string, agent: string | null,
  overrides: { allowedWriteGlobs?: string[]; writeScope?: string[]; role?: RoleName } = {},
): string {
  const config = loadEffectiveConfig({ dataDir, cwd: workDir, strictUserPolicy: true });
  const roleCfg = getEffectiveRoleConfig(config, overrides.role ?? "coder");
  const permissions = compileRolePermissions(roleCfg.baseRole, {
    allowedWriteGlobs: overrides.allowedWriteGlobs ?? roleCfg.allowedWriteGlobs,
    allowedShellPatterns: roleCfg.allowedShellPatterns, extraMcpAllows: roleCfg.extraMcpAllows,
    ...(overrides.writeScope ? { writeScope: overrides.writeScope } : {}),
  });
  return computePermissionHash(permissions, config.strictModelPolicy, [roleCfg.model, ...roleCfg.fallbacks], {
    allowAdHocModelOverride: config.allowAdHocModelOverride, agent, variantsByEffort: roleCfg.variantsByEffort,
  });
}
function modelInfo(providerID: string, modelID: string, variants: string[]): ModelInfo {
  return { id: `${providerID}/${modelID}`, providerID, modelID, name: modelID, isFree: true, supportsTools: true, variants, contextLimit: 100_000 };
}
interface FakeClientOptions {
  models?: ModelInfo[]; agents?: Array<{ id: string; name?: string; mode?: string }>;
  listAgents?: () => Promise<Array<{ id: string; name?: string; mode?: string }>>;
}
function makeFakeClient(opts: FakeClientOptions = {}) {
  const created: Array<Record<string, any>> = [], messages = new Map<string, unknown[]>();
  const models = opts.models ?? [modelInfo("mock", "primary", ["low", "high", "max"])];
  const agents = opts.agents ?? [{ id: "build", name: "build", mode: "primary" }];
  let seq = 0;
  const client = {
    listAgents: opts.listAgents ?? (async () => agents), listModels: async () => models, getDefaultModel: async () => null,
    listSkills: async () => [], listActiveSessions: async () => [],
    createSession: async (input: Record<string, any>) => {
      const id = `ses_${++seq}`; created.push({ ...input, id }); messages.set(id, []); return { id };
    },
    putSessionInstruction: async () => undefined, waitSession: async () => undefined,
    getSessionDiff: async () => [], updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }), replyPermission: async () => undefined,
    subscribeEvents: () => () => undefined, waitEventStreamReady: async () => true,
    promptSession: async (sessionId: string) => {
      const list = messages.get(sessionId) ?? [];
      list.push({ role: "assistant", text: `Turn ${list.length + 1} complete.`, tokens: { input: 5, output: 5 } });
      messages.set(sessionId, list);
    },
    getSessionContext: async (sessionId: string) => messages.get(sessionId) ?? [],
  } as unknown as OpenCodeClient;
  return { client, created, messages };
}
function makeRunner(dataDir: string, fake: ReturnType<typeof makeFakeClient>) {
  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client: fake.client, cooldowns, coldRetryDelayMs: 0 });
  const runLogs = new RunLogStore(dataDir);
  return { runner: new TaskRunner({ dataDir, getClient: async () => fake.client, models, cooldowns, runLogs }), runLogs };
}
function makeResumeState(opts: { dataDir: string; fake: ReturnType<typeof makeFakeClient>; tasks?: ManagedTask[]; hydrate?: boolean }): RunnerState {
  const cooldowns = new ProviderCooldownTracker();
  const state = {
    instanceId: "inst_test", dataDir: opts.dataDir, pluginRoot: undefined, getClient: async () => opts.fake.client,
    models: new ModelCatalogService({ client: opts.fake.client, cooldowns, coldRetryDelayMs: 0 }), cooldowns,
    goQuotaRotator: { getActiveCredentialLabel: () => undefined } as unknown as OpenCodeGoQuotaRotator,
    runLogs: new RunLogStore(opts.dataDir), liveStatus: { sync: () => undefined, clear: () => undefined },
    semaphore: new AsyncSemaphore(5), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set<string>(),
    tasks: new Map<string, ManagedTask>((opts.tasks ?? []).map((t) => [t.taskId, t])),
    hydratedInFlightSessions: [], reconcilePromise: null, maxRetainedTasks: 100,
  } as unknown as RunnerState;
  if (opts.hydrate) hydratePersistedTasks(state);
  return state;
}
function makePersistState(dataDir: string): RunnerState {
  return {
    instanceId: "inst_writer", dataDir, runLogs: new RunLogStore(dataDir),
    liveStatus: { sync: () => undefined }, fileLocks: { resolveLockRoot: (dir: string) => dir }, tasks: new Map(),
  } as unknown as RunnerState;
}
function makeResult(opts: { taskId: string; role: string; baseRole: RoleName; modelUsed: string; sessionId?: string }): TaskResult {
  return {
    taskId: opts.taskId, sessionId: opts.sessionId, role: opts.role, baseRole: opts.baseRole, status: "completed",
    modelUsed: opts.modelUsed, fallbackUsed: false, durationMs: 100, skillsInjected: [], summary: "prior turn output",
    truncated: false, logPath: `runs/${opts.taskId}.jsonl`, toolCount: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 }, costUsd: 0, filesChanged: [], warnings: [],
  };
}
function makeManagedTask(opts: {
  taskId: string; workDir: string; role?: string; baseRole?: RoleName; sessionId?: string;
  modelUsed?: string; agent?: string; requestedSkills?: string[]; permissionHash?: string;
  resolvedEffort?: EffortLevel; writeScope?: string[];
}): ManagedTask {
  const role = opts.role ?? "explorer", baseRole = opts.baseRole ?? "explorer";
  const sessionId = opts.sessionId ?? "ses_old", modelUsed = opts.modelUsed ?? "mock/primary#high";
  const result = makeResult({ taskId: opts.taskId, role, baseRole, modelUsed, sessionId });
  return {
    taskId: opts.taskId, role, baseRole, cwd: opts.workDir, writeScopeRecorded: true,
    ...(opts.writeScope ? { writeScope: opts.writeScope } : {}), ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.requestedSkills !== undefined ? { requestedSkills: opts.requestedSkills } : {}),
    ...(opts.resolvedEffort ? { resolvedEffort: opts.resolvedEffort } : {}), sessionId, modelUsed,
    ...(opts.permissionHash !== undefined ? { permissionHash: opts.permissionHash } : {}),
    stallThresholdMs: 60_000, status: "completed", phase: "completed", turnGeneration: 1, confirmedTouchedPaths: new Set(),
    startedAt: Date.now() - 1_000, finishedAt: Date.now() - 500, lastEventAt: Date.now() - 500, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve(result), result,
  };
}
function minimalRecord(o: Partial<PersistedTaskRecord> & { taskId: string; cwd: string; logPath: string }): PersistedTaskRecord {
  return {
    role: "explorer", baseRole: "explorer", modelUsed: "mock/primary#high", status: "completed",
    startedAt: Date.now() - 1_000, updatedAt: Date.now() - 900, finishedAt: Date.now() - 900, durationMs: 100, toolCount: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 }, costUsd: 0, filesChanged: [],
    summaryExcerpt: "legacy output", ...o,
  };
}
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

describe("session resume reuse, variant retention and skill tracking", () => {
  it.each(["coder", "designer", "writer"] as const)(
    "%s default build-agent resume reuses its OpenCode session without policy_or_model_drift",
    async (role) => {
      const { dataDir, workDir } = makeDirs(`aom-resume-${role}-`);
      initGitRepo(workDir);
      configureRole({ dataDir, workDir, role });
      const fake = makeFakeClient();
      const { runner, runLogs } = makeRunner(dataDir, fake);
      const first = await runner.runSync({
        role, cwd: workDir, writeScope: role === "writer" ? ["README.md"] : ["src/a.ts"], prompt: `Update the ${role} target.`,
      });
      expect(first.status).toBe("completed");
      expect(first.sessionId).toBeTruthy();
      expect(fake.created).toHaveLength(1);
      const resumed = await runner.steerTask(first.taskId, "Continue please");
      expect(resumed.sessionReused).toBe(true);
      expect(resumed.rotatedSession).toBeUndefined();
      expect(resumed.rotationReason).toBeUndefined();
      expect(fake.created).toHaveLength(1);
      const waited = await runner.waitTasks([first.taskId], { timeoutMs: 5_000 });
      expect(waited.completed).toHaveLength(1);
      expect(waited.completed[0].status).toBe("completed");
      expect(waited.completed[0].sessionId).toBe(first.sessionId);
      expect(waited.completed[0].warnings.some((w) =>
        w.includes("started a fresh OpenCode session with updated rules"))).toBe(false);
      expect(runLogs.getTaskRecord(first.taskId)?.sessionReused).toBe(true);
    },
  );

  it("still rotates cleanly on real agent or permission drift", async () => {
    {
      const { dataDir, workDir } = makeDirs("aom-resume-agent-drift-");
      initGitRepo(workDir);
      configureRole({ dataDir, workDir, role: "coder", agent: "review" });
      const task = makeManagedTask({
        taskId: "tsk_agent_drift", workDir, role: "coder", baseRole: "coder",
        modelUsed: "mock/primary#high", agent: "build", requestedSkills: [],
        permissionHash: permissionHashFor(dataDir, workDir, "build"),
      });
      const fake = makeFakeClient();
      const state = makeResumeState({ dataDir, fake, tasks: [task] });
      const launched = await steerTask(state, task.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      expect(launched.rotationReason).toBe("policy_or_model_drift");
      const result = await task.promise;
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0].agent).toBe("review");
      expect(result.sessionId).toBe(fake.created[0].id);
      expect(result.status).toBe("completed");
    }
    {
      const { dataDir, workDir } = makeDirs("aom-resume-perm-drift-");
      initGitRepo(workDir);
      configureRole({ dataDir, workDir, role: "coder" });
      const task = makeManagedTask({
        taskId: "tsk_perm_drift", workDir, role: "coder", baseRole: "coder",
        modelUsed: "mock/primary#high", agent: "build", requestedSkills: [],
        permissionHash: permissionHashFor(dataDir, workDir, "build", { allowedWriteGlobs: ["src/**"] }),
      });
      const fake = makeFakeClient();
      const state = makeResumeState({ dataDir, fake, tasks: [task] });
      const launched = await steerTask(state, task.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      expect(launched.rotationReason).toBe("policy_or_model_drift");
      const result = await task.promise;
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0].agent).toBe("build");
      expect(result.sessionId).toBe(fake.created[0].id);
      expect(result.status).toBe("completed");
    }
  });

  it("rotation preserves #max from deep effort in memory and after disk hydration", async () => {
    const catalog = [modelInfo("mock", "primary", ["low", "high", "max"])];
    {
      const { dataDir, workDir } = makeDirs("aom-resume-max-mem-");
      configureRole({ dataDir, workDir, role: "explorer" });
      const fake = makeFakeClient({ models: catalog });
      const task = makeManagedTask({
        taskId: "tsk_max_mem", workDir, modelUsed: "mock/primary#max",
        resolvedEffort: "deep", permissionHash: "stale", requestedSkills: [],
      });
      const state = makeResumeState({ dataDir, fake, tasks: [task] });
      const launched = await steerTask(state, task.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      const result = await task.promise;
      expect(fake.created).toHaveLength(1);
      expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "primary", variant: "max" });
      expect(result.modelUsed).toBe("mock/primary#max");
      expect(result.status).toBe("completed");
    }
    {
      const { dataDir, workDir } = makeDirs("aom-resume-max-hydrated-");
      configureRole({ dataDir, workDir, role: "explorer" });
      const persisted = makeManagedTask({
        taskId: "tsk_max_hydrated", workDir, modelUsed: "mock/primary#max",
        resolvedEffort: "deep", permissionHash: "stale", requestedSkills: [],
      });
      persistTask(makePersistState(dataDir), persisted, persisted.result);
      const fake = makeFakeClient({ models: catalog });
      const state = makeResumeState({ dataDir, fake, hydrate: true });
      const hydrated = state.tasks.get(persisted.taskId)!;
      expect(hydrated.modelUsed).toBe("mock/primary#max");
      expect(hydrated.resolvedEffort).toBe("deep");
      expect(hydrated.requestedSkills).toEqual([]);
      const launched = await steerTask(state, hydrated.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      const result = await hydrated.promise;
      expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "primary", variant: "max" });
      expect(result.modelUsed).toBe("mock/primary#max");
    }
    {
      const { dataDir, workDir } = makeDirs("aom-resume-effort-hydrated-");
      configureRole({ dataDir, workDir, role: "explorer" });
      const persisted = makeManagedTask({
        taskId: "tsk_effort_hydrated", workDir, modelUsed: "mock/primary",
        resolvedEffort: "deep", permissionHash: "stale", requestedSkills: [],
      });
      persistTask(makePersistState(dataDir), persisted, persisted.result);
      const fake = makeFakeClient({ models: catalog });
      const state = makeResumeState({ dataDir, fake, hydrate: true });
      const hydrated = state.tasks.get(persisted.taskId)!;
      expect(hydrated.resolvedEffort).toBe("deep");
      await steerTask(state, hydrated.taskId, "Continue");
      const result = await hydrated.promise;
      expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "primary", variant: "max" });
      expect(result.modelUsed).toBe("mock/primary#max");
    }
  });

  it("rotation falls back safely when the fallback model lacks #max", async () => {
    const { dataDir, workDir } = makeDirs("aom-resume-max-fallback-");
    configureRole({ dataDir, workDir, role: "explorer", fallbacks: ["mock/fallback"] });
    const fake = makeFakeClient({ models: [modelInfo("mock", "fallback", ["high"])] });
    const task = makeManagedTask({
      taskId: "tsk_max_fallback", workDir, modelUsed: "mock/primary#max",
      resolvedEffort: "deep", permissionHash: "stale", requestedSkills: [],
    });
    const state = makeResumeState({ dataDir, fake, tasks: [task] });
    const launched = await steerTask(state, task.taskId, "Continue");
    expect(launched.rotatedSession).toBe(true);
    const result = await task.promise;
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "fallback" });
    expect(result.modelUsed).toBe("mock/fallback");
    expect(result.status).toBe("completed");
    expect(result.warnings.some((w) =>
      /Preferred variant "max".*not supported.*mock\/fallback/.test(w))).toBe(true);
  });

  it("variant config drift rotates to the current variant instead of retaining stale previous", async () => {
    {
      const { dataDir, workDir } = makeDirs("aom-resume-variant-cfg-");
      configureRole({ dataDir, workDir, role: "explorer", variant: "high" });
      const oldHash = permissionHashFor(dataDir, workDir, null, { role: "explorer" });
      const task = makeManagedTask({
        taskId: "tsk_variant_cfg", workDir, modelUsed: "mock/primary#high",
        permissionHash: oldHash, requestedSkills: [],
      });
      configureRole({ dataDir, workDir, role: "explorer", variant: "low" });
      const fake = makeFakeClient();
      const state = makeResumeState({ dataDir, fake, tasks: [task] });
      const launched = await steerTask(state, task.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      expect(launched.rotationReason).toBe("policy_or_model_drift");
      const result = await task.promise;
      expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "primary", variant: "low" });
      expect(result.modelUsed).toBe("mock/primary#low");
      expect(task.permissionHash).toBe(permissionHashFor(dataDir, workDir, null, { role: "explorer" }));
    }
    {
      const { dataDir, workDir } = makeDirs("aom-resume-variant-effort-");
      configureRole({ dataDir, workDir, role: "explorer" });
      const oldHash = permissionHashFor(dataDir, workDir, null, { role: "explorer" });
      const task = makeManagedTask({
        taskId: "tsk_variant_effort", workDir, modelUsed: "mock/primary#max",
        resolvedEffort: "deep", permissionHash: oldHash, requestedSkills: [],
      });
      configureRole({ dataDir, workDir, role: "explorer", variantsByEffort: { fast: "low", balanced: "high", deep: "low" } });
      const fake = makeFakeClient();
      const state = makeResumeState({ dataDir, fake, tasks: [task] });
      const launched = await steerTask(state, task.taskId, "Continue");
      expect(launched.rotatedSession).toBe(true);
      expect(launched.rotationReason).toBe("policy_or_model_drift");
      const result = await task.promise;
      expect(fake.created[0].model).toEqual({ providerID: "mock", modelID: "primary", variant: "low" });
      expect(result.modelUsed).toBe("mock/primary#low");
      expect(task.permissionHash).toBe(permissionHashFor(dataDir, workDir, null, { role: "explorer" }));
    }
  });

  it("transient listAgents failure preserves t.agent and reuses; missing build agent rotates", async () => {
    const { dataDir, workDir } = makeDirs("aom-resume-listagents-");
    initGitRepo(workDir);
    configureRole({ dataDir, workDir, role: "coder" });
    const launchFake = makeFakeClient();
    const { runner } = makeRunner(dataDir, launchFake);
    const first = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "Update src/a.ts." });
    expect(first.status).toBe("completed");
    expect(launchFake.created).toHaveLength(1);
    const rejectingFake = makeFakeClient({ listAgents: async () => { throw new Error("agents endpoint timeout"); } });
    const state = makeResumeState({ dataDir, fake: rejectingFake, hydrate: true });
    const hydrated = state.tasks.get(first.taskId)!;
    expect(hydrated.agent).toBe("build");
    const launched = await steerTask(state, hydrated.taskId, "Continue");
    expect(launched.sessionReused).toBe(true);
    expect(launched.rotatedSession).toBeUndefined();
    const result = await hydrated.promise;
    expect(result.status).toBe("completed");
    expect(hydrated.agent).toBe("build");
    expect(rejectingFake.created).toHaveLength(0);
    const emptyFake = makeFakeClient({ listAgents: async () => [] });
    const state2 = makeResumeState({ dataDir, fake: emptyFake, hydrate: true });
    const task2 = state2.tasks.get(first.taskId)!;
    const rotated = await steerTask(state2, task2.taskId, "Continue after agent removal");
    expect(rotated.rotatedSession).toBe(true);
    expect(rotated.rotationReason).toBe("policy_or_model_drift");
    await task2.promise;
    expect(emptyFake.created).toHaveLength(1);
    expect(emptyFake.created[0].agent).toBeUndefined();
    expect(task2.agent).toBeUndefined();
  });

  it("modern no-skill task persists/hydrates requestedSkills [] and rotates without legacy warning", async () => {
    const { dataDir, workDir } = makeDirs("aom-resume-modern-skills-");
    initGitRepo(workDir);
    configureRole({ dataDir, workDir, role: "explorer" });
    const fake = makeFakeClient({
      models: [modelInfo("mock", "primary", ["high"]), modelInfo("mock", "alternate", ["high"])],
    });
    const { runner, runLogs } = makeRunner(dataDir, fake);
    const first = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "Inspect repository layout." });
    expect(first.status).toBe("completed");
    expect(runLogs.getTaskRecord(first.taskId)?.requestedSkills).toEqual([]);
    configureRole({ dataDir, workDir, role: "explorer", model: "mock/alternate" });
    const state = makeResumeState({ dataDir, fake, hydrate: true });
    const hydrated = state.tasks.get(first.taskId)!;
    expect(hydrated.hydratedFromDisk).toBe(true);
    expect(hydrated.requestedSkills).toEqual([]);
    const launched = await steerTask(state, hydrated.taskId, "Continue");
    expect(launched.rotatedSession).toBe(true);
    expect(launched.rotationReason).toBe("policy_or_model_drift");
    const result = await hydrated.promise;
    expect(result.status).toBe("completed");
    expect(result.warnings.some((w) => w.includes("predates task-specific skill tracking"))).toBe(false);
  });

  it("genuine legacy persisted record missing requestedSkills still emits the legacy warning", async () => {
    const { dataDir, workDir } = makeDirs("aom-resume-legacy-skills-");
    initGitRepo(workDir);
    configureRole({ dataDir, workDir, role: "explorer" });
    const runLogs = new RunLogStore(dataDir);
    const record = minimalRecord({
      taskId: "tsk_legacy_skills", sessionId: "ses_legacy", cwd: workDir, logPath: runLogs.getLogPath("tsk_legacy_skills"),
    });
    runLogs.saveTaskRecord(record);
    const fake = makeFakeClient({ models: [modelInfo("mock", "primary", ["high"])] });
    const state = makeResumeState({ dataDir, fake, hydrate: true });
    const hydrated = state.tasks.get(record.taskId)!;
    expect(hydrated.requestedSkills).toBeUndefined();
    const launched = await steerTask(state, hydrated.taskId, "Continue");
    expect(launched.rotatedSession).toBe(true);
    const result = await hydrated.promise;
    expect(result.warnings.some((w) => w.includes("predates task-specific skill tracking"))).toBe(true);
  });

  it("legacy skills stay untracked across hydration, first commit, and cloned second rotation", async () => {
    const { dataDir, workDir } = makeDirs("aom-resume-legacy-clone-");
    initGitRepo(workDir);
    configureRole({ dataDir, workDir, role: "explorer" });
    const record = minimalRecord({
      taskId: "tsk_legacy_clone", sessionId: "ses_legacy_clone", cwd: workDir, logPath: new RunLogStore(dataDir).getLogPath("tsk_legacy_clone"),
    });
    new RunLogStore(dataDir).saveTaskRecord(record);
    const fake = makeFakeClient({ models: [modelInfo("mock", "primary", ["high"])] });
    const state = makeResumeState({ dataDir, fake, hydrate: true });
    const hydrated = state.tasks.get(record.taskId)!;
    expect(hydrated.requestedSkills).toBeUndefined();
    expect(hydrated.legacySkillsUntracked).toBe(true);
    const first = await steerTask(state, hydrated.taskId, "Continue");
    expect(first.rotatedSession).toBe(true);
    const firstResult = await hydrated.promise;
    expect(firstResult.warnings.some((w) => w.includes("predates task-specific skill tracking"))).toBe(true);
    expect(new RunLogStore(dataDir).getTaskRecord(record.taskId)?.requestedSkills).toBeUndefined();
    expect(hydrated.hydratedFromDisk).toBe(false);
    const clone = {
      ...hydrated, hydratedFromDisk: true, permissionHash: "stale", confirmedTouchedPaths: new Set<string>(),
      abortController: new AbortController(), promise: Promise.resolve(hydrated.result!),
    } as ManagedTask;
    clone.hydratedFromDisk = false;
    const state2 = makeResumeState({ dataDir, fake, tasks: [clone] });
    const second = await steerTask(state2, clone.taskId, "Continue again");
    expect(second.rotatedSession).toBe(true);
    const secondResult = await clone.promise;
    expect(secondResult.warnings.some((w) => w.includes("predates task-specific skill tracking"))).toBe(true);
    expect(clone.requestedSkills).toBeUndefined();
    expect(new RunLogStore(dataDir).getTaskRecord(record.taskId)?.requestedSkills).toBeUndefined();
  });

  it("rejects corrupt persisted resolvedEffort and hydrates routing fallback safely", () => {
    const base = minimalRecord({
      taskId: "tsk_effort_validation", cwd: "/ws", logPath: "runs/tsk_effort_validation.jsonl", modelUsed: "mock/primary#max",
    });
    const routing = {
      requestedRole: "auto" as const, resolvedRole: "explorer", baseRole: "explorer" as const,
      requestedEffort: "auto" as const, resolvedEffort: "deep" as const, autoSelectedSkills: [], reason: "",
    };
    const baseWithCorrupt = { ...base, routing };
    const corrupt = { ...base, resolvedEffort: "bogus", routing } as unknown as PersistedTaskRecord;
    expect(isPersistedTaskRecord(base)).toBe(true);
    expect(isPersistedTaskRecord({ ...base, resolvedEffort: "deep" })).toBe(true);
    expect(isPersistedTaskRecord(corrupt)).toBe(false);
    expect(isPersistedTaskRecord({ ...base, routing: { ...routing, resolvedEffort: "bogus" } })).toBe(false);
    expect(isPersistedTaskRecord({ ...base, routing: { ...routing, preferredVariant: 7 } })).toBe(false);
    expect(isPersistedTaskRecord({ ...base, routing: { ...routing, preferredVariant: null } })).toBe(true);
    const reconstructed = buildReconstructedResult(corrupt, "explorer", "completed", undefined);
    expect(reconstructed.routing?.resolvedEffort).toBe("deep");
    const managed = buildManagedTask(corrupt, "explorer", "completed", undefined, false, reconstructed);
    expect(managed.resolvedEffort).toBe("deep");
    const mixedRecord = { ...baseWithCorrupt, resolvedEffort: "balanced", routing: { ...routing, resolvedEffort: "bogus" } } as unknown as PersistedTaskRecord;
    const normalized = buildReconstructedResult(mixedRecord, "explorer", "completed", undefined);
    expect(normalized.routing?.resolvedEffort).toBe("balanced");
  });
});
