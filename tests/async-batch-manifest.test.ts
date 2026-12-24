import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { readBatchManifests } from "../src/control-center/readers/batches.js";
import { buildWorkspaceId } from "../src/control-center/security/project.js";
import { ensureUserConfigFile } from "../src/config.js";
import { handleStartTask } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { BATCH_ID_RE, writeBatchManifest } from "../src/runner/batch-manifest.js";
import { createAsyncBatchId } from "../src/runner/async-batch-manifest.js";
import type { ModelInfo, TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

function setupConfig(dataDir: string): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = 3;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

function createRealHarness(dataDir: string, manualKeys: string[] = []) {
  setupConfig(dataDir);
  const manual = new Set(manualKeys);
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string }> = [];
  let seq = 0;
  const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
  const keyFor = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;
  const latestSid = (key: string) => sessions.filter((s) => s.key === key).at(-1)?.sid;
  const release = (key: string) => {
    const sid = latestSid(key);
    if (!sid) throw new Error(`No session for ${key}`);
    emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
  };
  const fail = (key: string, error = "session failed") => {
    const sid = latestSid(key);
    if (!sid) throw new Error(`No session for ${key}`);
    emit({ type: "session.execution.failed", data: { sessionID: sid, error } });
  };
  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_abm_${++seq}`;
      sessions.push({ sid, key: keyFor(String(o.title ?? "")) });
      return { id: sid };
    },
    putSessionInstruction: async () => undefined,
    promptSession: async (sid: string) => {
      const s = sessions.find((entry) => entry.sid === sid);
      if (!s || manual.has(s.key)) return;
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
  const runLogs = new RunLogStore(dataDir);
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: async () => client, cooldowns }),
    cooldowns,
    runLogs,
  });
  return { runner, runLogs, release, fail };
}

function makeResult(taskId: string, status: TaskResult["status"], extra: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId, role: "explorer", baseRole: "explorer", status, modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 12, skillsInjected: [], summary: "ok", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...extra,
  };
}

function readManifest(dataDir: string, batchId: string): any {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "batches", `${batchId}.json`), "utf8"));
}

function createFakeRunner(dataDir: string, workDir: string, opts: { failAt?: number } = {}) {
  const settlement = new Map<string, Set<(result: TaskResult) => void>>();
  const startedInputs: any[] = [];
  const cancelled: string[] = [];
  const filesSeenDuringLaunch: string[][] = [];
  let seq = 0;
  const batchesDir = path.join(dataDir, "runs", "batches");
  const runner = {
    state: { dataDir, instanceId: "inst_async_batch" },
    validateStartTask: () => ({ cwd: workDir }),
    validateCollaborationGroupCreation: () => undefined,
    createCollaborationGroup: () => ({ groupId: "grp_fake", workspaceRoot: workDir, status: "active", kind: "explicit" }),
    startAsync: async (t: any) => {
      const call = ++seq;
      const files = fs.existsSync(batchesDir) ? fs.readdirSync(batchesDir).filter((f) => f.endsWith(".json")) : [];
      filesSeenDuringLaunch.push(files);
      if (opts.failAt === call) throw new Error("simulated launch failure");
      startedInputs.push(t);
      return {
        taskId: `tsk_fake_${call}`,
        role: t.role ?? "explorer",
        baseRole: "explorer",
        model: "mock/m1",
        status: "running",
      };
    },
    onTaskSettled: (taskId: string, fn: (result: TaskResult) => void) => {
      let set = settlement.get(taskId);
      if (!set) { set = new Set(); settlement.set(taskId, set); }
      set.add(fn);
      return () => { set!.delete(fn); if (set!.size === 0) settlement.delete(taskId); };
    },
    cancelTask: async (taskId: string) => {
      cancelled.push(taskId);
      return { taskId, cancelled: true, status: "cancelled" };
    },
  };
  return {
    runner,
    startedInputs,
    cancelled,
    filesSeenDuringLaunch,
    activeListenerCount: () => Array.from(settlement.values()).reduce((n, s) => n + s.size, 0),
    settle: (taskId: string, result: TaskResult) => {
      for (const fn of Array.from(settlement.get(taskId) ?? [])) fn(result);
    },
  };
}

function makeCtx(runner: unknown, dataDir: string, workDir: string) {
  return {
    runner, runLogs: new RunLogStore(dataDir),
    getMcpRoots: () => [workDir],
    resolveToolCwd: (explicit?: string) => explicit ?? workDir,
  };
}

function parseBody(res: { content: Array<{ text?: string }> }): any {
  return JSON.parse(res.content[0]?.text ?? "{}");
}

describe("async batch manifest for aom_start_task tasks[] waves", () => {
  it("createAsyncBatchId returns a canonical bat_ id", () => {
    const id = createAsyncBatchId();
    expect(id).toMatch(BATCH_ID_RE);
  });

  it("persists, stamps, and finalizes a multi-task aom_start_task wave and surfaces it in Control Center", async () => {
    const dataDir = makeTmp("aom-abm-data-");
    const workDir = makeTmp("aom-abm-work-");
    const h = createRealHarness(dataDir, ["TASK_A", "TASK_B"]);
    try {
      const res = await handleStartTask(makeCtx(h.runner, dataDir, workDir) as never, {
        tasks: [
          { role: "explorer", prompt: "TASK_A", cwd: workDir },
          { role: "explorer", prompt: "TASK_B", cwd: workDir },
        ],
      });
      const body = parseBody(res);
      expect(body.batchId).toMatch(BATCH_ID_RE);
      expect(body.tasks).toHaveLength(2);
      const taskIds = body.tasks.map((t: any) => t.taskId);
      expect(new Set(taskIds).size).toBe(2);

      const initial = readManifest(dataDir, body.batchId);
      expect(initial).toMatchObject({
        version: 1, batchId: body.batchId, status: "running", finishedAt: null,
        plannedWaves: [["task_1", "task_2"]],
      });
      expect(initial.items).toHaveLength(2);
      expect(initial.items.map((i: any) => i.itemId)).toEqual(["task_1", "task_2"]);
      expect(initial.items[0]).toMatchObject({ taskId: taskIds[0], status: "running", wave: 1 });
      expect(initial.items[1]).toMatchObject({ taskId: taskIds[1], status: "running", wave: 1 });

      const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "index.json"), "utf8"));
      const recA = persisted.find((r: any) => r.taskId === taskIds[0]);
      const recB = persisted.find((r: any) => r.taskId === taskIds[1]);
      expect(recA).toMatchObject({ batchId: body.batchId, batchItemId: "task_1", batchWave: 1 });
      expect(recB).toMatchObject({ batchId: body.batchId, batchItemId: "task_2", batchWave: 1 });

      expect(readBatchManifests(dataDir).map((m) => m.batchId)).toEqual([body.batchId]);
      const snap = buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [], leases: [] });
      const snapBatch = snap.batches?.find((b) => b.batchId === body.batchId);
      expect(snapBatch).toBeTruthy();
      expect(snapBatch?.items.map((i) => i.taskId).sort()).toEqual([...taskIds].sort());

      h.release("TASK_A");
      h.release("TASK_B");
      await waitFor(() => {
        const m = readManifest(dataDir, body.batchId);
        return m.status === "completed" && typeof m.finishedAt === "number";
      });
      const final = readManifest(dataDir, body.batchId);
      expect(final.status).toBe("completed");
      expect(final.items.every((i: any) => i.status === "completed")).toBe(true);
      expect(final.items.every((i: any) => typeof i.finishedAt === "number")).toBe(true);
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("rolls back on mid-launch failure and leaves no orphaned running manifest", async () => {
    const dataDir = makeTmp("aom-abm-fail-data-");
    const workDir = makeTmp("aom-abm-fail-work-");
    const fake = createFakeRunner(dataDir, workDir, { failAt: 2 });
    let thrown: unknown;
    try {
      await handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
        tasks: [
          { role: "explorer", prompt: "A", cwd: workDir },
          { role: "explorer", prompt: "B", cwd: workDir },
        ],
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/simulated launch failure/);
    expect(fake.cancelled).toEqual(["tsk_fake_1"]);
    expect(fake.filesSeenDuringLaunch.every((files) => files.length === 0)).toBe(true);
    const batchesDir = path.join(dataDir, "runs", "batches");
    const files = fs.existsSync(batchesDir) ? fs.readdirSync(batchesDir).filter((f) => f.endsWith(".json")) : [];
    expect(files).toEqual([]);
  });

  it("does not create a batch manifest for single-task aom_start_task launches", async () => {
    const dataDir = makeTmp("aom-abm-single-data-");
    const workDir = makeTmp("aom-abm-single-work-");
    const fake = createFakeRunner(dataDir, workDir);
    const ctx = makeCtx(fake.runner, dataDir, workDir);
    try {
      const single = parseBody(await handleStartTask(ctx as never, {
        role: "explorer", prompt: "SOLO", cwd: workDir,
      }));
      expect(single.batchId).toBeUndefined();
      const oneItem = parseBody(await handleStartTask(ctx as never, {
        tasks: [{ role: "explorer", prompt: "ONE", cwd: workDir }],
      }));
      expect(oneItem.batchId).toBeUndefined();
      expect(fake.startedInputs.every((t) => t.batchId === undefined)).toBe(true);
      const batchesDir = path.join(dataDir, "runs", "batches");
      const files = fs.existsSync(batchesDir) ? fs.readdirSync(batchesDir).filter((f) => f.endsWith(".json")) : [];
      expect(files).toEqual([]);
    } finally {
      await fake.runner.cancelTask("tsk_fake_1").catch(() => undefined);
    }
  });

  it("keeps the batch running on needs_input and finalizes after later resume/cancel settlement", async () => {
    const dataDir = makeTmp("aom-abm-needs-data-");
    const workDir = makeTmp("aom-abm-needs-work-");
    const fake = createFakeRunner(dataDir, workDir);
    const res = await handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
      tasks: [
        { role: "explorer", prompt: "A", cwd: workDir },
        { role: "explorer", prompt: "B", cwd: workDir },
      ],
    });
    const body = parseBody(res);
    expect(body.batchId).toMatch(BATCH_ID_RE);
    const [firstId, secondId] = body.tasks.map((t: any) => t.taskId);

    fake.settle(firstId, makeResult(firstId, "needs_input", { pendingQuestion: "Need approval?" }));
    fake.settle(secondId, makeResult(secondId, "completed"));
    const waiting = readManifest(dataDir, body.batchId);
    expect(waiting.status).toBe("running");
    expect(waiting.finishedAt).toBeNull();
    expect(waiting.items.find((i: any) => i.itemId === "task_1").status).toBe("needs_input");
    expect(waiting.items.find((i: any) => i.itemId === "task_2").status).toBe("completed");
    expect(fake.activeListenerCount()).toBeGreaterThan(0);

    // Later resume settles the needs_input item: the batch must now finalize.
    fake.settle(firstId, makeResult(firstId, "completed"));
    const done = readManifest(dataDir, body.batchId);
    expect(done.status).toBe("completed");
    expect(done.items.every((i: any) => i.status === "completed")).toBe(true);
    expect(typeof done.finishedAt).toBe("number");
    expect(fake.activeListenerCount()).toBe(0);
  });

  it("finalizes partial_failure when some items succeed and some fail or cancel", async () => {
    const dataDir = makeTmp("aom-abm-partial-data-");
    const workDir = makeTmp("aom-abm-partial-work-");
    const fake = createFakeRunner(dataDir, workDir);
    const res = await handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
      tasks: [
        { role: "explorer", prompt: "OK", cwd: workDir },
        { role: "explorer", prompt: "BAD", cwd: workDir },
      ],
    });
    const body = parseBody(res);
    const [firstId, secondId] = body.tasks.map((t: any) => t.taskId);
    fake.settle(firstId, makeResult(firstId, "completed"));
    fake.settle(secondId, makeResult(secondId, "failed", { error: "provider exploded" }));
    const manifest = readManifest(dataDir, body.batchId);
    expect(manifest.status).toBe("partial_failure");
    expect(manifest.finishedAt).not.toBeNull();
    expect(manifest.items.find((i: any) => i.itemId === "task_2").status).toBe("failed");
    expect(manifest.items.find((i: any) => i.itemId === "task_2").errorExcerpt).toContain("provider exploded");
  });

  it("notifies settlement before pruning evicts a settled item so the batch still finalizes", async () => {
    const dataDir = makeTmp("aom-abm-prune-data-");
    const workDir = makeTmp("aom-abm-prune-work-");
    const h = createRealHarness(dataDir, ["TASK_A", "TASK_B"]);
    try {
      const body = parseBody(await handleStartTask(makeCtx(h.runner, dataDir, workDir) as never, {
        tasks: [
          { role: "explorer", prompt: "TASK_A", cwd: workDir },
          { role: "explorer", prompt: "TASK_B", cwd: workDir },
        ],
      }));
      const [aId, bId] = body.tasks.map((t: any) => t.taskId);
      const state = (h.runner as unknown as { state: { tasks: Map<string, unknown>; maxRetainedTasks: number } }).state;
      const future = Date.now() + 60_000;
      for (let i = 0; i < 100; i++) {
        const taskId = `tsk_seed_${i}`;
        state.tasks.set(taskId, {
          taskId, role: "explorer", baseRole: "explorer", cwd: workDir, modelUsed: "mock/m1",
          status: "completed", phase: "completed", startedAt: future + i, lastEventAt: future, toolCount: 0,
          recentBreadcrumbs: [], confirmedTouchedPaths: new Set<string>(), abortController: new AbortController(),
          promise: Promise.resolve(makeResult(taskId, "completed")), result: makeResult(taskId, "completed"),
        });
      }
      expect(state.tasks.size).toBeGreaterThan(state.maxRetainedTasks);
      h.release("TASK_A");
      await waitFor(() => !state.tasks.has(aId));
      expect(readManifest(dataDir, body.batchId).items.find((i: any) => i.itemId === "task_1").status).toBe("completed");
      h.release("TASK_B");
      await waitFor(() => readManifest(dataDir, body.batchId).status === "completed");
      expect(state.tasks.has(bId)).toBe(true);
      const final = readManifest(dataDir, body.batchId);
      expect(final.items.map((i: any) => i.status)).toEqual(["completed", "completed"]);
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("keeps an open batch running across a steered item's resumed turn and records its resumed outcome", async () => {
    const dataDir = makeTmp("aom-abm-steer-data-");
    const workDir = makeTmp("aom-abm-steer-work-");
    const h = createRealHarness(dataDir, ["TASK_A", "TASK_B"]);
    try {
      const body = parseBody(await handleStartTask(makeCtx(h.runner, dataDir, workDir) as never, {
        tasks: [
          { role: "explorer", prompt: "TASK_A", cwd: workDir },
          { role: "explorer", prompt: "TASK_B", cwd: workDir },
        ],
      }));
      const [aId, bId] = body.tasks.map((t: any) => t.taskId);
      h.release("TASK_A");
      await waitFor(() => readManifest(dataDir, body.batchId).items.find((i: any) => i.itemId === "task_1")?.status === "completed");
      await h.runner.steerTask(aId, "TASK_A continue", "steer", 5000, [workDir]);
      await waitFor(() => readManifest(dataDir, body.batchId).items.find((i: any) => i.itemId === "task_1")?.status === "running");
      h.release("TASK_B");
      await waitFor(() => readManifest(dataDir, body.batchId).items.find((i: any) => i.itemId === "task_2")?.status === "completed");
      const mid = readManifest(dataDir, body.batchId);
      expect(mid.status).toBe("running");
      expect(mid.finishedAt).toBeNull();
      expect(mid.items.find((i: any) => i.itemId === "task_1").status).toBe("running");
      await waitFor(() => (h.runner.getStatus(aId) as { status: string }).status === "running");
      await sleep(20);
      h.fail("TASK_A", "resumed boom");
      await waitFor(() => readManifest(dataDir, body.batchId).status === "partial_failure");
      const final = readManifest(dataDir, body.batchId);
      expect(final.items.find((i: any) => i.itemId === "task_1").status).toBe("failed");
      expect(final.items.find((i: any) => i.itemId === "task_1").errorExcerpt).toContain("resumed boom");
      expect(final.items.find((i: any) => i.itemId === "task_2").status).toBe("completed");
      expect(typeof final.finishedAt).toBe("number");
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("does not relabel an unauthorized mixed-workspace item as the manifest workspace under a non-enumerable authorizer", () => {
    const dataDir = makeTmp("aom-abm-mixed-data-");
    const canonA = fs.realpathSync(makeTmp("aom-abm-mixed-a-"));
    const canonB = fs.realpathSync(makeTmp("aom-abm-mixed-b-"));
    writeBatchManifest(dataDir, {
      version: 1, batchId: "bat_mixed_workspace", workspaceId: canonA, instanceId: "inst_mix",
      createdAt: 1000, updatedAt: 1000, finishedAt: null, status: "running",
      plannedWaves: [["task_1", "task_2"]],
      items: [
        { itemId: "task_1", role: "explorer", dependsOn: [], wave: 1, taskId: "tsk_mix_a", status: "completed", workspaceId: canonA },
        { itemId: "task_2", role: "explorer", dependsOn: [], wave: 1, taskId: "tsk_mix_b", status: "completed", workspaceId: canonB },
      ],
    });
    const wsAId = buildWorkspaceId(canonA);
    const auth = {
      workspaceIdForPath: (c: string) => (c === canonA ? wsAId : null),
      rootForWorkspaceId: (id: string) => (id === wsAId ? canonA : null),
    };
    const snap = buildSnapshot({
      dataDir, authorizer: auth, indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true,
    });
    const batch = snap.batches?.find((b) => b.batchId === "bat_mixed_workspace");
    expect(batch?.workspaceId).toBe(wsAId);
    expect(batch?.items.map((i) => i.itemId)).toEqual(["task_1"]);
    expect(batch?.items[0]?.workspaceId).toBe(wsAId);
    expect(JSON.stringify(snap)).not.toContain("tsk_mix_b");
    expect(JSON.stringify(snap)).not.toContain(canonB);
  });
});
