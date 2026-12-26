import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { buildRoleInstructions } from "../src/roles/instructions.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { createAsyncBatchLauncher, reconcileBatchManifestTask } from "../src/runner/async-batch-manifest.js";
import { createBatchManifestTracker, getBatchManifestPath, writeBatchManifest, type BatchManifest, type BatchManifestItem } from "../src/runner/batch-manifest.js";
import { hydratePersistedTasks, persistTask } from "../src/runner/recovery.js";
import { cancelTask, steerTask } from "../src/runner/session-control.js";
import type { TaskRunner } from "../src/runner/index.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import type { RoleName, TaskResult, TaskStatus } from "../src/types.js";

const BATCH_ID = "bat_v058_test";
const tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function makeDirs(): { dataDir: string; workDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aom-v058-"));
  tmpDirs.push(root);
  const dataDir = path.join(root, "data"), workDir = path.join(root, "work");
  fs.mkdirSync(dataDir); fs.mkdirSync(workDir);
  return { dataDir, workDir };
}

function item(n: number, status: BatchManifestItem["status"], extra: Partial<BatchManifestItem> = {}): BatchManifestItem {
  return { itemId: `task_${n}`, role: "explorer", dependsOn: [], wave: 1, taskId: `tsk_${n}`, status, ...extra };
}

function writeManifest(dataDir: string, items: BatchManifestItem[], status: BatchManifest["status"] = "partial_failure"): void {
  writeBatchManifest(dataDir, {
    version: 1, batchId: BATCH_ID, workspaceId: null, instanceId: "inst_old", createdAt: 1, updatedAt: 1,
    finishedAt: status === "running" ? null : 2, status, plannedWaves: [items.map((i) => i.itemId)], items,
  });
}

function readManifest(dataDir: string): BatchManifest {
  return JSON.parse(fs.readFileSync(getBatchManifestPath(dataDir, BATCH_ID), "utf8")) as BatchManifest;
}

const failedItem = (n: number) => item(n, "failed", {
  errorCategory: "verification_failed", errorExcerpt: "tests failed", startedAt: 1, finishedAt: 2,
});

function result(taskId: string, status: TaskStatus, extra: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId, sessionId: "ses_old", role: "explorer", baseRole: "explorer", status, modelUsed: "mock/primary#high",
    fallbackUsed: false, durationMs: 42, skillsInjected: [], summary: "output", truncated: false,
    logPath: `runs/${taskId}.jsonl`, toolCount: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 }, costUsd: 0,
    filesChanged: [], warnings: [], ...extra,
  };
}

describe("reconcileBatchManifestTask", () => {
  it("reopens the batch when an item starts running again", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [item(1, "completed"), failedItem(2)]);
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_2", { status: "running" });
    const manifest = readManifest(dataDir);
    expect(manifest.status).toBe("running");
    expect(manifest.finishedAt).toBeNull();
    expect(manifest.updatedAt).toBeGreaterThan(2);
    expect(manifest.items[1]).toMatchObject({ status: "running", startedAt: 1, finishedAt: null, errorCategory: null, errorExcerpt: null });
  });

  it("sets startedAt when the resumed item never had one", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [item(1, "needs_input")], "running");
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { status: "running" });
    expect(readManifest(dataDir).items[0].startedAt).toEqual(expect.any(Number));
  });

  it("completes the batch once every item is terminal and keeps sibling updates", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [failedItem(1), failedItem(2)], "failed");
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", "completed") });
    expect(readManifest(dataDir).status).toBe("partial_failure");
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_2", { result: result("tsk_2", "completed") });
    const manifest = readManifest(dataDir);
    expect(manifest.status).toBe("completed");
    expect(manifest.finishedAt).toEqual(expect.any(Number));
    expect(manifest.items.map((i) => i.status)).toEqual(["completed", "completed"]);
    expect(manifest.items[0]).toMatchObject({ durationMs: 42, modelUsed: "mock/primary#high", errorCategory: null, errorExcerpt: null });
  });

  it("stays running while another item is not terminal", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [failedItem(1), item(2, "needs_input")], "running");
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", "completed") });
    expect(readManifest(dataDir)).toMatchObject({ status: "running", finishedAt: null });
  });

  it("records a completed result that fails verification as failed", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [item(1, "running")], "running");
    const bad = result("tsk_1", "completed", { structured: { verification: { ok: false } } as TaskResult["structured"] });
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: bad });
    expect(readManifest(dataDir).items[0]).toMatchObject({ status: "failed", errorCategory: "verification_failed" });
    expect(readManifest(dataDir).status).toBe("failed");
  });

  it("is a no-op for an invalid batchId, missing manifest or unknown task", () => {
    const { dataDir } = makeDirs();
    const update = { status: "running" } as const;
    expect(() => reconcileBatchManifestTask(dataDir, "../escape", "tsk_1", update)).not.toThrow();
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", update);
    expect(fs.existsSync(path.join(dataDir, "runs", "batches"))).toBe(false);
    writeManifest(dataDir, [failedItem(1)]);
    const before = fs.readFileSync(getBatchManifestPath(dataDir, BATCH_ID), "utf8");
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_unknown", update);
    expect(fs.readFileSync(getBatchManifestPath(dataDir, BATCH_ID), "utf8")).toBe(before);
  });
});

function makeState(dataDir: string, client: OpenCodeClient, tasks: ManagedTask[] = []): RunnerState {
  const cooldowns = new ProviderCooldownTracker();
  return {
    instanceId: "inst_test", dataDir, getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns, coldRetryDelayMs: 0 }), cooldowns,
    goQuotaRotator: { getActiveCredentialLabel: () => undefined } as unknown as OpenCodeGoQuotaRotator,
    runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined, clear: () => undefined },
    semaphore: new AsyncSemaphore(5), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set<string>(),
    tasks: new Map(tasks.map((t) => [t.taskId, t])), hydratedInFlightSessions: [], reconcilePromise: null,
    maxRetainedTasks: 100,
  } as unknown as RunnerState;
}

function makeClient(onPrompt: () => void = () => undefined): OpenCodeClient {
  const messages = new Map<string, unknown[]>();
  let seq = 0;
  return {
    listAgents: async () => [{ id: "build", name: "build", mode: "primary" }],
    listModels: async () => [{
      id: "mock/primary", providerID: "mock", modelID: "primary", name: "primary", isFree: true,
      supportsTools: true, variants: ["low", "high", "max"], contextLimit: 100_000,
    }],
    getDefaultModel: async () => null, listSkills: async () => [], listActiveSessions: async () => [],
    createSession: async () => ({ id: `ses_new_${++seq}` }),
    putSessionInstruction: async () => undefined, waitSession: async () => undefined,
    getSessionDiff: async () => [], updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }), replyPermission: async () => undefined,
    subscribeEvents: () => () => undefined, waitEventStreamReady: async () => true,
    promptSession: async (sid: string) => {
      onPrompt();
      messages.set(sid, [{ role: "assistant", text: "Fixed.", tokens: { input: 5, output: 5 } }]);
    },
    getSessionContext: async (sid: string) => messages.get(sid) ?? [],
  } as unknown as OpenCodeClient;
}

function makeTask(workDir: string, status: TaskStatus): ManagedTask {
  const prior = result("tsk_1", status, status === "needs_input" ? { pendingQuestion: "which?" } : {});
  return {
    taskId: "tsk_1", role: "explorer", baseRole: "explorer" as RoleName, cwd: workDir, writeScopeRecorded: true,
    batchId: BATCH_ID, batchItemId: "task_1", sessionId: "ses_old", modelUsed: "mock/primary#high",
    stallThresholdMs: 60_000, status, phase: status, turnGeneration: 1, confirmedTouchedPaths: new Set(),
    startedAt: Date.now() - 1_000, finishedAt: Date.now() - 500, lastEventAt: Date.now() - 500, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve(prior), result: prior,
  };
}

describe("batch manifest reconciliation on resume and cancel", () => {
  it("marks a restart-hydrated task running, then completes the batch when the resume settles", async () => {
    const { dataDir, workDir } = makeDirs();
    applyRoleConfigPatch({
      dataDir, scope: "user", role: "explorer", mode: "replace",
      patch: { model: "mock/primary", variant: "high", fallbacks: [], defaultSkills: [], allowedExternalRoots: [workDir] },
    });
    persistTask(makeState(dataDir, makeClient()), makeTask(workDir, "failed"), result("tsk_1", "failed"));
    writeManifest(dataDir, [failedItem(1)], "failed");
    let during: BatchManifest | undefined;
    const state = makeState(dataDir, makeClient(() => { during = readManifest(dataDir); }));
    hydratePersistedTasks(state);
    await steerTask(state, "tsk_1", "try again");
    await state.tasks.get("tsk_1")!.promise;
    expect(state.tasks.get("tsk_1")!.status).toBe("completed");
    expect(during).toMatchObject({ status: "running", finishedAt: null, items: [{ status: "running" }] });
    expect(readManifest(dataDir)).toMatchObject({ status: "completed", items: [{ status: "completed", errorCategory: null }] });
  });

  it("reconciles a cancelled needs_input task", async () => {
    const { dataDir, workDir } = makeDirs();
    writeManifest(dataDir, [item(1, "needs_input"), item(2, "completed")], "running");
    const state = makeState(dataDir, makeClient(), [makeTask(workDir, "needs_input")]);
    await cancelTask(state, "tsk_1");
    const manifest = readManifest(dataDir);
    expect(manifest.items[0]).toMatchObject({ status: "cancelled", errorCategory: "cancelled" });
    expect(manifest.status).toBe("partial_failure");
    expect(manifest.finishedAt).toEqual(expect.any(Number));
  });
});

async function audit(workDir: string, count: number, extra: string[] = []) {
  const warnings: string[] = [];
  const client = {
    getSessionDiff: async () => [...Array.from({ length: count }, (_, i) => `dist/out${i}.js`), ...extra].map((p) => ({ path: p })),
  } as unknown as OpenCodeClient;
  const managed = { taskId: "tsk_w", cwd: workDir, confirmedTouchedPaths: new Set() } as unknown as ManagedTask;
  const state = { tasks: new Map([["tsk_w", managed]]), fileLocks: new FileOwnershipLockManager() };
  const res = await auditSessionFiles(state as unknown as RunnerState, {
    client, managed, sessionId: "ses_w", baseRole: "coder", execDir: workDir,
    allowedWriteGlobs: [], writeScope: ["src/**"], warnings,
  });
  return { res, violations: warnings.filter((w) => w.startsWith("BOUNDARY VIOLATION")) };
}

describe("BOUNDARY VIOLATION warning cap", () => {
  it("keeps 10 detailed lines plus one summary and the full filesChanged list", async () => {
    const { workDir } = makeDirs();
    const { res, violations } = await audit(workDir, 125);
    expect(violations).toHaveLength(11);
    expect(violations[10]).toBe("BOUNDARY VIOLATION: ... and 115 additional disallowed path(s) (see filesChanged for full list).");
    expect(res.boundaryViolation).toBe(true);
    expect(res.filesChanged).toHaveLength(125);
  });

  it("adds no summary line at exactly 10 violations", async () => {
    const { workDir } = makeDirs();
    const { violations } = await audit(workDir, 10);
    expect(violations).toHaveLength(10);
    expect(violations.some((w) => w.includes("additional"))).toBe(false);
  });
});

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

function writeOwned(dataDir: string, ownerPid: number, items: BatchManifestItem[]): void {
  writeManifest(dataDir, items, "failed");
  fs.writeFileSync(getBatchManifestPath(dataDir, BATCH_ID), JSON.stringify({ ...readManifest(dataDir), ownerPid }));
}

describe("reopened batch ownership", () => {
  it("takes over from a dead owner so pruning keeps the batch until it settles", () => {
    const { dataDir } = makeDirs();
    writeOwned(dataDir, deadPid(), [failedItem(1)]);
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { status: "running" }, "inst_new");
    expect(readManifest(dataDir)).toMatchObject({ status: "running", ownerPid: process.pid, instanceId: "inst_new" });
    writeBatchManifest(dataDir, { ...readManifest(dataDir), batchId: "bat_v058_other" });
    expect(fs.existsSync(getBatchManifestPath(dataDir, BATCH_ID))).toBe(true);
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", "completed") });
    expect(readManifest(dataDir).status).toBe("completed");
  });

  it("never takes ownership from a live owner", () => {
    const { dataDir } = makeDirs();
    writeOwned(dataDir, process.ppid, [failedItem(1)]);
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { status: "running" }, "inst_new");
    expect(readManifest(dataDir)).toMatchObject({ status: "running", ownerPid: process.ppid, instanceId: "inst_old" });
  });
});

describe("reconciled fields are sanitized", () => {
  it("redacts and clips mutated error fields", () => {
    const { dataDir } = makeDirs();
    writeManifest(dataDir, [item(1, "running")], "running");
    const error = `password=hunter2 ${"x".repeat(1000)}`;
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", "failed", { error }) });
    const excerpt = readManifest(dataDir).items[0].errorExcerpt!;
    expect(excerpt).not.toContain("hunter2");
    expect(excerpt.length).toBeLessThanOrEqual(240);
  });
});

describe("stale in-memory snapshots", () => {
  it("async launcher keeps a sibling reconciliation across later progress and settle events", () => {
    const { dataDir } = makeDirs();
    const settle = new Map<string, (r: TaskResult) => void>();
    const progress: Array<(id: string) => void> = [];
    const statuses = new Map<string, TaskStatus>();
    const runner = {
      state: { dataDir },
      onTaskSettled: (id: string, cb: (r: TaskResult) => void) => { settle.set(id, cb); return () => settle.delete(id); },
      subscribeProgress: (cb: (id: string) => void) => { progress.push(cb); return () => undefined; },
      getStatus: (id: string) => ({ status: statuses.get(id) ?? "queued" }),
    } as unknown as TaskRunner;
    const launcher = createAsyncBatchLauncher(runner, [{ prompt: "a" }, { prompt: "b" }]);
    launcher.commit([{ taskId: "tsk_1" }, { taskId: "tsk_2" }]);
    const read = () => JSON.parse(fs.readFileSync(getBatchManifestPath(dataDir, launcher.batchId), "utf8")) as BatchManifest;
    settle.get("tsk_1")!(result("tsk_1", "needs_input"));
    reconcileBatchManifestTask(dataDir, launcher.batchId, "tsk_1", { result: result("tsk_1", "cancelled") });
    statuses.set("tsk_2", "running");
    for (const cb of progress) cb("tsk_2");
    expect(read().items.map((i) => i.status)).toEqual(["cancelled", "running"]);
    settle.get("tsk_2")!(result("tsk_2", "completed"));
    expect(read()).toMatchObject({ status: "partial_failure", items: [{ status: "cancelled" }, { status: "completed" }] });
    expect(settle.size).toBe(0);
  });

  async function trackedBatch() {
    const { dataDir } = makeDirs();
    const tracker = createBatchManifestTracker({
      runner: { state: { dataDir } }, batchId: BATCH_ID, startedAt: Date.now(),
      waves: [[{ batchItemId: "task_1" }, { batchItemId: "task_2" }]],
    })!;
    tracker.markStarted("task_1");
    tracker.markLaunched("task_1", "tsk_1");
    await Promise.resolve();
    const finish = () => tracker.finish({
      status: "partial", results: [
        { batchItemId: "task_1", taskId: "tsk_1", status: "needs_input" },
        { batchItemId: "task_2", taskId: "tsk_2", status: "completed" },
      ],
    });
    const sibling = async () => { tracker.markLaunched("task_2", "tsk_2"); await Promise.resolve(); };
    return { dataDir, finish, sibling };
  }

  it.each([
    ["completed", "completed"],
    ["cancelled", "partial_failure"],
  ] as const)("sync tracker keeps an item reconciled to %s before finish", async (status, batchStatus) => {
    const { dataDir, finish, sibling } = await trackedBatch();
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", status) });
    await sibling();
    expect(readManifest(dataDir).items[0].status).toBe(status);
    finish();
    expect(readManifest(dataDir)).toMatchObject({ status: batchStatus, items: [{ status }, { status: "completed" }] });
    expect(readManifest(dataDir).finishedAt).toEqual(expect.any(Number));
  });

  it("sync tracker leaves the batch open while a reconciled item is still running", async () => {
    const { dataDir, finish } = await trackedBatch();
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { status: "running" });
    finish();
    expect(readManifest(dataDir)).toMatchObject({ status: "running", finishedAt: null, items: [{ status: "running" }, { status: "completed" }] });
    reconcileBatchManifestTask(dataDir, BATCH_ID, "tsk_1", { result: result("tsk_1", "completed") });
    expect(readManifest(dataDir).status).toBe("completed");
  });
});

describe("floor violations survive the warning cap", () => {
  it.each([".env", ".git/config", "../outside.txt"])("lists %s first", async (floorPath) => {
    const { workDir } = makeDirs();
    const { violations } = await audit(workDir, 12, [floorPath]);
    expect(violations).toHaveLength(11);
    expect(violations[0]).toContain(`"${floorPath}"`);
  });
});

describe("native edit/write reminder", () => {
  it.each(["coder", "designer"] as const)("is included for %s", (role) => {
    const text = buildRoleInstructions(role, { outputFormat: "structured" });
    expect(text).toContain("native `edit`/`write` tools");
    expect(text).toContain("heredoc");
  });

  it("is omitted for read-only roles", () => {
    expect(buildRoleInstructions("explorer", { outputFormat: "summary" })).not.toContain("heredoc");
  });
});
