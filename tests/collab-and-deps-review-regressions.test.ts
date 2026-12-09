import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch } from "../src/batch.js";
import { ensureUserConfigFile } from "../src/config.js";
import { handleStartTask } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner, type TaskInput, type TaskSnapshot } from "../src/runner.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import {
  awaitDependencies, buildDependencyFailureResult, validateAsyncDependencies,
} from "../src/runner/dependencies.js";
import {
  allocateSummaryBudgets, buildHandoffContext, fenceRawUpstreamContext,
  normalizeWorkspaceRoot, renderStructuredHandoff, type HandoffSource,
} from "../src/runner/handoff.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { ModelInfo, TaskResult, TaskStatus } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setupModelsConfig(dataDir: string, maxConcurrency = 3): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = maxConcurrency;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "t1", role: "explorer", baseRole: "explorer", status: "completed", modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "", truncated: false, logPath: "",
    toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...overrides,
  };
}

function makeManaged(taskId: string, status: TaskStatus, cwd: string, result?: TaskResult): ManagedTask {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 1000, status, phase: status, turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), startedAt: 1, lastEventAt: 1, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(result ?? makeResult({ taskId, status })), ...(result ? { result } : {}),
  } as ManagedTask;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (check()) return; await sleep(10); }
  throw new Error("Timed out waiting for condition");
}

function createRunnerHarness(dataDir: string, manualKeys: string[] = []) {
  setupModelsConfig(dataDir, 3);
  const manual = new Set(manualKeys);
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string }> = [];
  const promptedKeys: string[] = [];
  let seq = 0;
  const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
  const keyFor = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;

  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_rev_${++seq}`;
      sessions.push({ sid, key: keyFor(String(o.title ?? "")) });
      return { id: sid };
    },
    putSessionInstruction: async () => undefined,
    promptSession: async (sid: string) => {
      const s = sessions.find((entry) => entry.sid === sid);
      if (!s) return;
      promptedKeys.push(s.key);
      if (manual.has(s.key)) return;
      setTimeout(() => emit({ type: "session.execution.succeeded", data: { sessionID: sid } }), 5);
    },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async () => [{
      info: { id: "msg_1", role: "assistant" },
      parts: [{ type: "text", text: "done" }],
    }],
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    replyPermission: async () => undefined,
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  } as unknown as OpenCodeClient;

  const cooldowns = new ProviderCooldownTracker();
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: async () => client, cooldowns }),
    cooldowns,
    runLogs: new RunLogStore(dataDir),
  });
  return {
    runner,
    promptedKeys,
    sessionsForKey: (key: string) => sessions.filter((s) => s.key === key),
  };
}

describe("review regressions: collaboration, handoff, batch & async dependencies", () => {
  it("keeps batch collaboration group active across multi-wave DAG and preserves per-item group overrides", async () => {
    const dataDir = makeTmp("aom-rev-wave-data-");
    const workDir = makeTmp("aom-rev-wave-work-");
    const store = new CollaborationStore(dataDir, "inst-wave");
    const active = new Set<string>();
    const overrideGroup = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-wave" }).groupId;
    const seenGroups = new Map<string, string | undefined>();
    let seq = 0;
    const fakeRunner = {
      createCollaborationGroup: (o: { workspaceRoot: string; kind?: "explicit" | "batch" }) =>
        store.createGroup({ ...o, ownerInstanceId: "inst-wave" }),
      acquireCollaborationGroupHold: (id: string) => store.acquireGroupHold(id),
      async runSync(input: TaskInput) {
        const taskId = `tsk_w_${++seq}`;
        seenGroups.set(input.prompt, input.collaborationGroupId);
        if (input.collaborationGroupId) {
          store.enrollTask(input.collaborationGroupId, taskId, workDir, [workDir]);
        }
        active.add(taskId);
        await sleep(10);
        active.delete(taskId);
        store.onTaskTerminal(taskId, (id) => active.has(id));
        return makeResult({ taskId, summary: input.prompt, collaborationGroupId: input.collaborationGroupId });
      },
    } as unknown as TaskRunner;

    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "wave1", role: "explorer", prompt: "W1", cwd: workDir },
        { id: "wave2", role: "explorer", prompt: "W2", cwd: workDir, dependsOn: ["wave1"] },
        { id: "custom", role: "explorer", prompt: "CUSTOM", cwd: workDir, collaborationGroupId: overrideGroup },
      ],
      enableCollaborationGroup: true,
      mcpRoots: [pathToFileURL(workDir).href],
    });
    expect(batch.status).toBe("completed");
    expect(batch.collaborationGroupId).toMatch(/^grp_/);
    expect(seenGroups.get("W1")).toBe(batch.collaborationGroupId);
    expect(seenGroups.get("W2")).toBe(batch.collaborationGroupId);
    expect(seenGroups.get("CUSTOM")).toBe(overrideGroup);
    // Group closes once the batch finishes and releases its hold.
    const summary = store.read({ groupId: batch.collaborationGroupId!, caller: { kind: "manager" } }).group;
    expect(summary.status).toBe("closed");
    expect(summary.memberTaskIds).toHaveLength(2);
  });

  it("normalizes file:// URIs and blocks cross-root handoff/collaboration even when both roots are authorized", () => {
    const dataDir = makeTmp("aom-rev-roots-data-");
    const repoA = makeTmp("aom-rev-repoA-");
    const repoB = makeTmp("aom-rev-repoB-");
    const repoASub = path.join(repoA, "pkg");
    fs.mkdirSync(repoASub, { recursive: true });
    const fileUriA = pathToFileURL(repoA).href;
    const fileUriB = pathToFileURL(repoB).href;

    expect(normalizeWorkspaceRoot(fileUriA)).toBe(fs.realpathSync(repoA));

    // Handoff: repoA -> repoB must be REJECTED even when consumer.workspaceRoots includes BOTH [fileUriA, fileUriB].
    const producer = makeManaged("tsk_a", "completed", repoA, makeResult({ taskId: "tsk_a", summary: "SECRET_A" }));
    const state = {
      tasks: new Map([[producer.taskId, producer]]),
      runLogs: new RunLogStore(dataDir),
    } as unknown as RunnerState;
    const rejectedWarnings: string[] = [];
    const crossRoot = buildHandoffContext(
      state, ["tsk_a"], rejectedWarnings, { cwd: repoB, workspaceRoots: [fileUriA, fileUriB] },
    );
    expect(crossRoot).toBeUndefined();
    expect(rejectedWarnings.join(" ")).toMatch(/outside the consumer's authorized workspace boundary/);

    // Same-root subdirectory (repoA -> repoA/pkg) with file:// URI succeeds.
    const allowedWarnings: string[] = [];
    const sameRoot = buildHandoffContext(
      state, ["tsk_a"], allowedWarnings, { cwd: repoASub, workspaceRoots: [fileUriA, fileUriB] },
    );
    expect(sameRoot).toContain("SECRET_A");
    expect(allowedWarnings).toHaveLength(0);

    // Collaboration: repoB cannot enroll in repoA's group even when both roots are passed; empty roots fails closed.
    const store = new CollaborationStore(dataDir, "inst-roots");
    const groupId = store.createGroup({ workspaceRoot: fileUriA, ownerInstanceId: "inst-roots" }).groupId;
    expect(() => store.enrollTask(groupId, "tsk_b", repoB, [fileUriA, fileUriB])).toThrow(/outside the group workspace/);
    expect(() => store.read({ groupId, caller: { kind: "manager" }, workspaceRoots: [] })).toThrow(/empty/);
    expect(() => store.publish({
      groupId, caller: { kind: "manager" }, kind: "inform", text: "ok", workspaceRoots: [fileUriA],
    })).not.toThrow();
  });

  it("redacts sensitive tokens in filesChanged/findings, fences raw upstream context, fixes budget math & cleans evicted logs", () => {
    const secret = "ghp_1234567890abcdefghijklmnop1234567890";
    const src: HandoffSource = {
      taskId: "tsk_sec", role: "coder", status: "completed", summary: "ok", truncated: false,
      findings: [{ severity: "important", message: "leak", file: `src/${secret}.ts`, line: 10 }],
      filesChanged: [`config/${secret}.env`], warnings: [], references: [],
    };
    const rendered = renderStructuredHandoff([src]);
    expect(rendered.fenced).toBeDefined();
    expect(rendered.fenced).not.toContain(secret);

    const fencedRaw = fenceRawUpstreamContext(`token=${secret}`);
    expect(fencedRaw).toMatch(/^<<<AOM_UNTRUSTED_HANDOFF_[0-9a-f]{24}>>>/);
    expect(fencedRaw).not.toContain(secret);

    // Budget allocator must distribute full total without double-subtracting remaining.
    expect(allocateSummaryBudgets([100, 500], 300)).toEqual([100, 200]);

    // Evicting closed groups deletes runs/collab-<id>.jsonl.
    const dataDir = makeTmp("aom-rev-evict-");
    const workDir = makeTmp("aom-rev-evict-work-");
    const store = new CollaborationStore(dataDir, "inst-evict", 1);
    const g1 = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-evict" }).groupId;
    store.publish({ groupId: g1, caller: { kind: "manager" }, kind: "inform", text: "first" });
    const g1Log = path.join(dataDir, "runs", `collab-${g1}.jsonl`);
    expect(fs.existsSync(g1Log)).toBe(true);
    store.closeGroup(g1);
    const g2 = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-evict" }).groupId;
    store.closeGroup(g2);
    expect(fs.existsSync(g1Log)).toBe(false);
  });

  it("rejects aom_start_task tasks[] atomically when a later item has an invalid dependency", async () => {
    const dataDir = makeTmp("aom-rev-atomic-data-");
    const workDir = makeTmp("aom-rev-atomic-work-");
    const h = createRunnerHarness(dataDir);
    let groupsCreated = 0;
    const originalCreate = h.runner.createCollaborationGroup.bind(h.runner);
    h.runner.createCollaborationGroup = (opts) => { groupsCreated++; return originalCreate(opts); };
    const ctx = {
      runner: h.runner, runLogs: new RunLogStore(dataDir),
      getMcpRoots: () => [workDir], resolveToolCwd: () => workDir,
    };
    try {
      await expect(handleStartTask(ctx as never, {
        tasks: [
          { role: "explorer", prompt: "TASK_OK", cwd: workDir },
          { role: "coder", prompt: "TASK_BAD", cwd: workDir, dependsOnTaskIds: ["tsk_missing_dep"] },
        ],
        createCollaborationGroup: true,
      })).rejects.toThrow(/Unknown async dependency/);
      expect(groupsCreated).toBe(0);
      expect(h.sessionsForKey("TASK_OK")).toHaveLength(0);
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("waits for a producer mid-resume instead of reading its stale pre-resume result", async () => {
    const workDir = makeTmp("aom-rev-resume-work-");
    const state = {
      instanceId: "test_instance", tasks: new Map<string, ManagedTask>(), resumingTasks: new Set<string>(),
      liveStatus: { sync: () => undefined }, runLogs: new RunLogStore(makeTmp("aom-rev-resume-data-")),
    } as unknown as RunnerState;
    const producer = makeManaged("tsk_resume_dep", "completed", workDir, makeResult({
      taskId: "tsk_resume_dep", summary: "STALE_PRE_RESUME",
    }));
    state.tasks.set(producer.taskId, producer);
    const successor = makeManaged("tsk_resume_next", "queued", workDir);
    state.tasks.set(successor.taskId, successor);

    state.resumingTasks.add(producer.taskId);
    let finishPrep!: () => void;
    producer.resumePrepPromise = new Promise<void>((resolve) => { finishPrep = resolve; });

    let settled = false;
    const waiting = awaitDependencies(state, successor, [producer.taskId], {
      budgetMs: 2000, signal: new AbortController().signal,
    }).then((outcome) => { settled = true; return outcome; });
    await sleep(40);
    expect(settled).toBe(false);

    const resumed = makeResult({ taskId: "tsk_resume_dep", summary: "RESUMED_TURN" });
    state.resumingTasks.delete(producer.taskId);
    producer.result = resumed;
    producer.promise = Promise.resolve(resumed);
    producer.resumePrepPromise = undefined;
    finishPrep();

    const outcome = await waiting;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.sources[0]?.summary).toBe("RESUMED_TURN");
  });

  it("rejects live cross-process dependencies, preserves timeout abort status & reports dependency wait on steer", async () => {
    const dataDir = makeTmp("aom-rev-dep-data-");
    const workDir = makeTmp("aom-rev-dep-work-");
    const runLogs = new RunLogStore(dataDir);
    runLogs.saveTaskRecord({
      taskId: "tsk_foreign_live", role: "explorer", baseRole: "explorer", cwd: workDir,
      workspaceRoots: [workDir], modelUsed: "mock/m1", status: "running", startedAt: Date.now(),
      durationMs: 0, toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0, filesChanged: [], summaryExcerpt: "", logPath: "",
      ownerInstanceId: "foreign_instance", ownerPid: process.pid,
    });
    const state = {
      instanceId: "test_instance", tasks: new Map<string, ManagedTask>(), resumingTasks: new Set<string>(),
      liveStatus: { sync: () => undefined }, runLogs,
    } as unknown as RunnerState;
    expect(() => validateAsyncDependencies(state, ["tsk_foreign_live"], { taskId: "tsk_next", cwd: workDir }))
      .toThrow(/cross-process live async dependencies are not supported/);

    // Timeout abort reason maps to timed_out + errorCategory="timeout".
    const dep = makeManaged("tsk_abort_dep", "running", workDir);
    dep.promise = new Promise<TaskResult>(() => undefined);
    state.tasks.set(dep.taskId, dep);
    const next = makeManaged("tsk_abort_next", "queued", workDir);
    state.tasks.set(next.taskId, next);
    const ac = new AbortController();
    const waitP = awaitDependencies(state, next, [dep.taskId], { budgetMs: 60_000, signal: ac.signal });
    ac.abort("timeout");
    const outcome = await waitP;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe("timed_out");
      expect(buildDependencyFailureResult(state, next, outcome).errorCategory).toBe("timeout");
    }

    // Steering a dependency-waiting queued task names waitingForTaskIds.
    const h = createRunnerHarness(makeTmp("aom-rev-steer-data-"), ["TASK_A"]);
    try {
      const a = await h.runner.startAsync({ role: "explorer", prompt: "TASK_A", cwd: workDir }, { mcpRoots: [workDir] });
      await waitFor(() => h.promptedKeys.includes("TASK_A"));
      const b = await h.runner.startAsync(
        { role: "coder", prompt: "TASK_B", cwd: workDir, writeScope: ["src/b.ts"], dependsOnTaskIds: [a.taskId] },
        { mcpRoots: [workDir] },
      );
      await waitFor(() => (h.runner.getStatus(b.taskId) as TaskSnapshot).waitingForTaskIds !== undefined);
      await expect(h.runner.steerTask(b.taskId, "hello")).rejects.toThrow(
        new RegExp(`waiting for dependencies \\[${a.taskId}\\]`),
      );
    } finally {
      await h.runner.cancelAll();
    }
  });
});
