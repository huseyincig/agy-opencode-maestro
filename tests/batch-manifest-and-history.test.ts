import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeBatch } from "../src/batch.js";
import { buildWorkspaceId } from "../src/control-center/security/project.js";
import { readBatchManifests } from "../src/control-center/readers/batches.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";
import type { PersistedTaskRecord } from "../src/run-log-lock.js";
import type { TaskRunner } from "../src/runner.js";
import { BATCH_MANIFEST_MAX_BYTES, pruneBatchManifests, writeBatchManifest } from "../src/runner/batch-manifest.js";
import {
  buildBatchHistoryCards,
  manifestItemNodeId,
  mergeManifestDagNodes,
} from "../src/control-center/ui/viewmodel/batches.js";
import type { SnapshotBatchManifest } from "../src/control-center/snapshot/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

function taskResult(
  taskId: string,
  status: "completed" | "failed" | "cancelled" | "timed_out",
  extra: Record<string, unknown> = {},
): any {
  return {
    taskId, role: "explorer", status, modelUsed: "mock/m1", fallbackUsed: false,
    durationMs: 12, skillsInjected: [], summary: "SECRET SUMMARY TEXT", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...extra,
  };
}

function persistedRecord(taskId: string, cwd: string, overrides: Partial<PersistedTaskRecord> = {}): PersistedTaskRecord {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd, modelUsed: "mock/m1",
    status: "completed", startedAt: 1000, durationMs: 12, toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], summaryExcerpt: "ok", logPath: `runs/${taskId}.jsonl`, ...overrides,
  };
}

function manifestFixture(batchId: string, workspaceId: string | null, updatedAt: number, status: string): any {
  return {
    version: 1, batchId, workspaceId, instanceId: "inst_test", createdAt: updatedAt, updatedAt,
    finishedAt: status === "running" ? null : updatedAt, status,
    plannedWaves: [["a"]],
    items: [{
      itemId: "a", role: "explorer", dependsOn: [], wave: 1, taskId: null, status: "planned",
    }],
  };
}

describe("P1 persisted batch manifest writer", () => {
  it("persists completed, failed, dependency-skipped and pre-launch-failed items without prompts or secrets", async () => {
    const root = makeTmp("aom-p1-batch-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const launchedPrompts: string[] = [];
    const observedInitial: { manifest?: any } = {};
    const failError =
      `secret Authorization: Bearer abcdefgh12345678 sk-live-abcdefghijklmnop password=hunter2 ` +
      "x".repeat(400);
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_p1" },
      runSync: async (input: { batchId?: string; prompt: string }) => {
        launchedPrompts.push(input.prompt);
        if (!observedInitial.manifest && input.batchId) {
          const file = path.join(dataDir, "runs", "batches", `${input.batchId}.json`);
          observedInitial.manifest = JSON.parse(fs.readFileSync(file, "utf8"));
        }
        if (input.prompt.startsWith("COMPLETE_ME")) return taskResult("tsk_done", "completed");
        if (input.prompt === "FAIL_ME") {
          return taskResult("tsk_failed", "failed", { error: failError, errorCategory: "provider_error" });
        }
        if (input.prompt === "THROW_ME") throw new Error("prelaunch failed Authorization: Bearer abcdefgh12345678");
        return taskResult("tsk_unexpected", "completed");
      },
    } as unknown as TaskRunner;

    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "a", role: "explorer", prompt: "COMPLETE_ME TOP_SECRET_PROMPT_MARKER", cwd: workDir },
        { id: "b", role: "explorer", prompt: "FAIL_ME", cwd: workDir },
        { id: "c", role: "writer", prompt: "SHOULD_NOT_RUN", cwd: workDir, dependsOn: ["b"] },
        { id: "d", role: "explorer", prompt: "THROW_ME", cwd: workDir },
      ],
      failFast: false,
    });

    expect(batch.status).toBe("partial");
    expect(launchedPrompts).not.toContain("SHOULD_NOT_RUN");
    const canonicalWork = fs.realpathSync(workDir);
    const initial = observedInitial.manifest;
    expect(initial).toBeTruthy();
    expect(initial.version).toBe(1);
    expect(initial.status).toBe("running");
    expect(initial.workspaceId).toBe(canonicalWork);
    expect(initial.instanceId).toBe("inst_p1");
    expect(initial.plannedWaves).toEqual([["a", "b", "d"], ["c"]]);
    expect(initial.items).toHaveLength(4);
    expect(initial.items.every((i: any) => i.status === "planned")).toBe(true);
    expect(initial.items.find((i: any) => i.itemId === "c").dependsOn).toEqual(["b"]);

    const manifestPath = path.join(dataDir, "runs", "batches", `${batch.batchId}.json`);
    const rawText = fs.readFileSync(manifestPath, "utf8");
    expect(Buffer.byteLength(rawText, "utf8")).toBeLessThanOrEqual(BATCH_MANIFEST_MAX_BYTES);
    const manifest = JSON.parse(rawText);
    expect(manifest.version).toBe(1);
    expect(manifest.batchId).toBe(batch.batchId);
    expect(manifest.workspaceId).toBe(canonicalWork);
    expect(manifest.status).toBe("partial_failure");
    expect(typeof manifest.finishedAt).toBe("number");
    expect(manifest.plannedWaves).toEqual([["a", "b", "d"], ["c"]]);

    const byId = new Map<string, any>(manifest.items.map((i: any) => [i.itemId, i]));
    expect(byId.get("a")).toMatchObject({ status: "completed", taskId: "tsk_done", dependsOn: [], wave: 1 });
    expect(byId.get("b")).toMatchObject({ status: "failed", taskId: "tsk_failed", dependsOn: [], wave: 1 });
    expect(byId.get("c")).toMatchObject({ status: "skipped", taskId: null, dependsOn: ["b"], wave: 2 });
    expect(byId.get("d")).toMatchObject({ status: "failed", taskId: null, dependsOn: [], wave: 1 });
    expect(byId.get("b").errorExcerpt).toContain("[REDACTED]");
    expect(byId.get("b").errorExcerpt.length).toBeLessThanOrEqual(240);
    expect(rawText).not.toContain("TOP_SECRET_PROMPT_MARKER");
    expect(rawText).not.toContain("SECRET SUMMARY TEXT");
    expect(rawText).not.toContain("abcdefgh12345678");
    expect(rawText).not.toContain("sk-live-abcdefghijklmnop");
    expect(rawText).not.toContain("hunter2");
    for (const item of manifest.items) {
      expect(item).not.toHaveProperty("prompt");
      expect(item).not.toHaveProperty("summary");
    }
  });

  it("keeps persisted history after restart and index pruning with truthful taskAvailable flags", async () => {
    const root = makeTmp("aom-p1-restart-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_restart" },
      runSync: async (input: { prompt: string }) => {
        if (input.prompt === "KEEP") return taskResult("tsk_keep", "completed");
        if (input.prompt === "PRUNE") return taskResult("tsk_pruned", "failed", { error: "boom" });
        return taskResult("tsk_skip", "completed");
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "a", role: "explorer", prompt: "KEEP", cwd: workDir },
        { id: "b", role: "explorer", prompt: "PRUNE", cwd: workDir },
        { id: "c", role: "writer", prompt: "NEVER", cwd: workDir, dependsOn: ["b"] },
      ],
      failFast: false,
    });

    const runsDir = path.join(dataDir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    // Simulated restart with pruning: only tsk_keep remains in runs/index.json.
    fs.writeFileSync(
      path.join(runsDir, "index.json"),
      JSON.stringify([persistedRecord("tsk_keep", workDir)], null, 2),
    );

    const snap = buildSnapshot({ dataDir, nowMs: 10_000, seq: 3 });
    expect(snap.batches).toHaveLength(1);
    const manifest = snap.batches![0]!;
    expect(manifest.batchId).toBe(batch.batchId);
    expect(manifest.workspaceId).not.toContain(workDir);
    expect(JSON.stringify(snap)).not.toContain(workDir);
    const items = new Map(manifest.items.map((i) => [i.itemId, i]));
    expect(items.get("a")).toMatchObject({ taskId: "tsk_keep", taskAvailable: true, status: "completed" });
    expect(items.get("b")).toMatchObject({ taskId: "tsk_pruned", taskAvailable: false, status: "failed" });
    expect(items.get("c")).toMatchObject({ taskId: null, taskAvailable: false, status: "skipped" });
  });

  it("bounds retention to newest non-running manifests while keeping running ones", () => {
    const dataDir = makeTmp("aom-p1-retention-");
    const running = manifestFixture("bat_running", "/tmp/ws", 1, "running");
    expect(() => writeBatchManifest(dataDir, running, { maxRetainedRuns: 200 })).not.toThrow();
    for (let i = 1; i <= 6; i++) {
      writeBatchManifest(dataDir, manifestFixture(`bat_ret_${i}`, "/tmp/ws", 100 * i, "completed"), { maxRetainedRuns: 200 });
    }
    pruneBatchManifests(dataDir, 3);
    const dir = path.join(dataDir, "runs", "batches");
    let files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual(["bat_ret_4.json", "bat_ret_5.json", "bat_ret_6.json", "bat_running.json"]);

    writeBatchManifest(dataDir, manifestFixture("bat_ret_7", "/tmp/ws", 700, "completed"), { maxRetainedRuns: 2 });
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    expect(files).toEqual(["bat_ret_6.json", "bat_ret_7.json", "bat_running.json"]);

    expect(() => writeBatchManifest(dataDir, manifestFixture("../escape", "/tmp/ws", 800, "completed"))).toThrow(/batchId/i);
    expect(() => writeBatchManifest(dataDir, manifestFixture("bat_bad/slash", "/tmp/ws", 800, "completed"))).toThrow(/batchId/i);
  });
});

describe("F2 persisted manifest contract/verification failure alignment", () => {
  it("records contract and verification failures as failed items and always finishes the manifest", async () => {
    const root = makeTmp("aom-f2-contract-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true });
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_f2" },
      runSync: async (input: { prompt: string }) => {
        if (input.prompt === "CONTRACT_FAIL") {
          return taskResult("tsk_contract", "completed", { structured: { contract: { ok: false, errors: [{ path: "$.answer", message: "must be string" }] } } });
        }
        if (input.prompt === "VERIFY_FAIL") {
          return taskResult("tsk_verify", "completed", { structured: { verification: { ok: false, failingTests: ["suite > broken check"] } } });
        }
        return taskResult("tsk_ok", "completed");
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "contract", role: "coder", prompt: "CONTRACT_FAIL", cwd: workDir },
        { id: "verify", role: "coder", prompt: "VERIFY_FAIL", cwd: workDir },
        { id: "downstream", role: "writer", prompt: "NEVER", cwd: workDir, dependsOn: ["contract"] },
      ],
      failFast: false,
    });
    expect(batch.results.find((r) => r.batchItemId === "downstream")?.status).toBe("failed");
    const manifest = JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "batches", `${batch.batchId}.json`), "utf8"));
    expect(manifest.status).toBe("failed");
    const byId = new Map<string, any>(manifest.items.map((i: any) => [i.itemId, i]));
    expect(byId.get("contract")).toMatchObject({ status: "failed", errorCategory: "contract_failed", taskId: "tsk_contract" });
    expect(byId.get("contract").errorExcerpt).toContain("$.answer");
    expect(byId.get("verify")).toMatchObject({ status: "failed", errorCategory: "verification_failed", taskId: "tsk_verify" });
    expect(byId.get("verify").errorExcerpt).toContain("broken check");
    expect(byId.get("downstream")).toMatchObject({ status: "skipped", taskId: null });
  });

  it("marks the manifest failed when batch execution throws unexpectedly", async () => {
    const root = makeTmp("aom-f2-throw-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true });
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_throw" },
      runSync: async () => taskResult("tsk_ok", "completed"),
    } as unknown as TaskRunner;
    let idReads = 0;
    const flakyTask = {
      role: "explorer", prompt: "OK", cwd: workDir,
      get id() {
        idReads++;
        if (idReads >= 3) throw new Error("unexpected post-execution failure");
        return "a";
      },
    };
    await expect(executeBatch(fakeRunner, { tasks: [flakyTask as any] })).rejects.toThrow("unexpected post-execution failure");
    const dir = path.join(dataDir, "runs", "batches");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, files[0]!), "utf8"));
    expect(manifest.status).toBe("failed");
    expect(manifest.items[0]?.status).toBe("completed");
  });
});

describe("F2 per-item workspace ownership and authorization", () => {
  it("filters multi-workspace manifest items, waves and dependsOn per authorized workspace", () => {
    const root = makeTmp("aom-f2-multiws-");
    const dataDir = path.join(root, "data");
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const canonA = fs.realpathSync(wsA);
    const canonB = fs.realpathSync(wsB);
    const idA = buildWorkspaceId(canonA);
    const idB = buildWorkspaceId(canonB);
    const manifest = {
      version: 1, batchId: "bat_multi", workspaceId: canonA, instanceId: "inst_multi",
      createdAt: 100, updatedAt: 200, finishedAt: 200, status: "partial_failure",
      plannedWaves: [["item_a"], ["item_b"], ["item_a2"]],
      items: [
        { itemId: "item_a", role: "explorer", dependsOn: [], wave: 1, taskId: "tsk_a", status: "completed", workspaceId: canonA },
        {
          itemId: "item_b", role: "writer_b", dependsOn: ["item_a"], wave: 2, taskId: "tsk_b",
          status: "failed", workspaceId: canonB, errorCategory: "provider_error",
          errorExcerpt: "WS_B_PRIVATE_ERROR",
        },
        { itemId: "item_a2", role: "sentinel", dependsOn: ["item_b"], wave: 3, taskId: null, status: "skipped", workspaceId: canonA },
      ],
    };
    writeBatchManifest(dataDir, manifest);

    const forA = readBatchManifests(dataDir, { allowedWorkspaces: [canonA] });
    expect(forA).toHaveLength(1);
    const manifestA = forA[0]!;
    expect(manifestA.items.map((i) => i.itemId)).toEqual(["item_a", "item_a2"]);
    expect(manifestA.items.find((i) => i.itemId === "item_a2")?.dependsOn).toEqual([]);
    expect(manifestA.plannedWaves).toEqual([["item_a"], ["item_a2"]]);
    expect(JSON.stringify(manifestA)).not.toContain("item_b");
    expect(JSON.stringify(manifestA)).not.toContain("WS_B_PRIVATE_ERROR");
    expect(JSON.stringify(manifestA)).not.toContain("writer_b");

    const forB = readBatchManifests(dataDir, { allowedWorkspaces: [canonB] });
    expect(forB).toHaveLength(1);
    const manifestB = forB[0]!;
    expect(manifestB.items.map((i) => i.itemId)).toEqual(["item_b"]);
    expect(manifestB.items[0]?.dependsOn).toEqual([]);
    expect(manifestB.plannedWaves).toEqual([["item_b"]]);
    expect(JSON.stringify(manifestB)).not.toContain("item_a");
    expect(JSON.stringify(manifestB)).not.toContain("item_a2");
    expect(JSON.stringify(manifestB)).not.toContain(canonA);

    const makeAuth = (allowed: string) => ({
      workspaceIdForPath: (c: string) => (c === canonA ? idA : c === canonB ? idB : null),
      workspaceIdForCwd: (c: string) => (c === canonA ? idA : c === canonB ? idB : null),
      workspaceIds: () => [allowed],
      listWorkspaces: () => [{ workspaceId: allowed }],
      rootForWorkspaceId: (id: string) => (id === idA ? canonA : id === idB ? canonB : null),
    });
    const snapA = buildSnapshot({
      dataDir, authorizer: makeAuth(idA), indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true,
    });
    expect(snapA.batches?.map((b) => b.batchId)).toEqual(["bat_multi"]);
    expect(snapA.batches?.[0]?.workspaceId).toBe(idA);
    expect(snapA.batches?.[0]?.items.map((i) => i.itemId)).toEqual(["item_a", "item_a2"]);
    expect(snapA.batches?.[0]?.plannedWaves).toEqual([["item_a"], ["item_a2"]]);
    const jsonA = JSON.stringify(snapA);
    expect(jsonA).not.toContain("item_b");
    expect(jsonA).not.toContain("WS_B_PRIVATE_ERROR");
    expect(jsonA).not.toContain("writer_b");
    expect(jsonA).not.toContain(canonA);
    expect(jsonA).not.toContain(canonB);

    const snapB = buildSnapshot({
      dataDir, authorizer: makeAuth(idB), indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true,
    });
    expect(snapB.batches?.map((b) => b.batchId)).toEqual(["bat_multi"]);
    expect(snapB.batches?.[0]?.workspaceId).toBe(idB);
    expect(snapB.batches?.[0]?.items.map((i) => i.itemId)).toEqual(["item_b"]);
    expect(snapB.batches?.[0]?.items[0]?.dependsOn).toEqual([]);
    expect(snapB.batches?.[0]?.plannedWaves).toEqual([["item_b"]]);
    const jsonB = JSON.stringify(snapB);
    expect(jsonB).not.toContain("item_a");
    expect(jsonB).not.toContain("item_a2");
    expect(jsonB).not.toContain(canonA);
    expect(jsonB).not.toContain(canonB);
  });
});

describe("F2 batch manifest DAG merge and item counts", () => {
  const multiManifest = (): SnapshotBatchManifest => ({
    version: 1, batchId: "bat_merge", workspaceId: "ws-a", instanceId: "inst-a",
    createdAt: 100, updatedAt: 200, finishedAt: 200, status: "partial_failure",
    plannedWaves: [["a"], ["b"], ["c"]],
    items: [
      { itemId: "a", role: "explorer", dependsOn: [], wave: 1, taskId: "tsk_done", status: "completed", taskAvailable: true },
      { itemId: "b", role: "coder", dependsOn: ["a"], wave: 2, taskId: "tsk_pruned", status: "failed", taskAvailable: false },
      { itemId: "c", role: "writer", dependsOn: ["b"], wave: 3, taskId: null, status: "skipped", taskAvailable: false },
    ],
  });

  it("never resurrects filtered available tasks while keeping skipped/pruned items visible", () => {
    const m = multiManifest();
    const nodes = mergeManifestDagNodes([], [m]);
    const ids = nodes.map((n) => n.taskId);
    expect(ids).not.toContain("tsk_done");
    expect(ids).not.toContain("tsk_pruned");
    expect(ids).toContain(manifestItemNodeId("bat_merge", "b"));
    expect(ids).toContain(manifestItemNodeId("bat_merge", "c"));
    const byId = new Map(nodes.map((n) => [n.taskId, n]));
    expect(byId.get(manifestItemNodeId("bat_merge", "b"))?.status).toBe("pruned");
    expect(byId.get(manifestItemNodeId("bat_merge", "c"))?.status).toBe("skipped");

    const roleFiltered = mergeManifestDagNodes([], [m], { role: "writer" }).map((n) => n.taskId);
    expect(roleFiltered).toContain(manifestItemNodeId("bat_merge", "c"));
    expect(roleFiltered).not.toContain(manifestItemNodeId("bat_merge", "b"));

    const statusFiltered = mergeManifestDagNodes([], [m], { status: "failed" }).map((n) => n.taskId);
    expect(statusFiltered).toContain(manifestItemNodeId("bat_merge", "b"));
    expect(statusFiltered).not.toContain(manifestItemNodeId("bat_merge", "c"));
  });

  it("counts cancelled and needs_input items so batches never report no recorded items", () => {
    const cancelledManifest: SnapshotBatchManifest = {
      ...multiManifest(), status: "cancelled",
      items: [
        { itemId: "a", role: "explorer", dependsOn: [], wave: 1, taskId: null, status: "cancelled", taskAvailable: false },
        { itemId: "b", role: "writer", dependsOn: [], wave: 1, taskId: null, status: "needs_input", taskAvailable: false },
      ],
    };
    const card = buildBatchHistoryCards([cancelledManifest], null, {})[0]!;
    expect(card.counts.cancelled).toBe(1);
    expect(card.counts.needs_input).toBe(1);
    expect(card.counts.completed).toBe(0); expect(card.counts.failed).toBe(0);
  });
});

describe("P1 lock-free read-only batch history reader", () => {
  it("fails closed on malformed, oversized, invalid-name, non-v1 and unauthorized workspace manifests", () => {
    const root = makeTmp("aom-p1-reader-");
    const dataDir = path.join(root, "data");
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const canonA = fs.realpathSync(wsA);
    const canonB = fs.realpathSync(wsB);
    writeBatchManifest(dataDir, manifestFixture("bat_alpha", canonA, 100, "completed"));
    writeBatchManifest(dataDir, manifestFixture("bat_beta", canonB, 200, "completed"));
    const dir = path.join(dataDir, "runs", "batches");
    fs.writeFileSync(path.join(dir, "bad-name.json"), JSON.stringify(manifestFixture("bat_badname", canonA, 300, "completed")));
    fs.writeFileSync(path.join(dir, "bat_x.json"), JSON.stringify(manifestFixture("bat_x", canonA, 300, "completed")));
    fs.writeFileSync(path.join(dir, "bat_corrupt.json"), "{not json");
    fs.writeFileSync(path.join(dir, "bat_v2.json"), JSON.stringify({ ...manifestFixture("bat_v2", canonA, 300, "completed"), version: 2 }));
    fs.writeFileSync(path.join(dir, "bat_mismatch.json"), JSON.stringify(manifestFixture("bat_other", canonA, 300, "completed")));
    const huge = manifestFixture("bat_huge", canonA, 300, "completed");
    huge.items[0].errorExcerpt = "x".repeat(BATCH_MANIFEST_MAX_BYTES + 100);
    fs.writeFileSync(path.join(dir, "bat_huge.json"), JSON.stringify(huge));

    const all = readBatchManifests(dataDir);
    expect(all.map((m) => m.batchId).sort()).toEqual(["bat_alpha", "bat_beta"]);
    const optsA = { allowedWorkspaces: [canonA] };
    expect(readBatchManifests(dataDir, optsA).map((m) => m.batchId)).toEqual(["bat_alpha"]);
    expect(readBatchManifests(dataDir, { allowedWorkspaces: [buildWorkspaceId(canonA)] }).map((m) => m.batchId))
      .toEqual(["bat_alpha"]);
    expect(readBatchManifests(dataDir, { allowedWorkspaces: [] })).toEqual([]);
    expect(readBatchManifests(dataDir, { allowedWorkspaces: ["/not/allowed"] })).toEqual([]);
    expect(readBatchManifests(dataDir, { allowedWorkspaces: "bad" as never })).toEqual([]);
    expect(readBatchManifests(path.join(root, "missing"))).toEqual([]);
  });

  it("filters buildSnapshot batches through workspace authorization fail-closed", () => {
    const root = makeTmp("aom-p1-auth-");
    const dataDir = path.join(root, "data");
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const canonA = fs.realpathSync(wsA);
    const canonB = fs.realpathSync(wsB);
    const idA = buildWorkspaceId(canonA);
    const idB = buildWorkspaceId(canonB);
    writeBatchManifest(dataDir, manifestFixture("bat_alpha", canonA, 100, "completed"));
    writeBatchManifest(dataDir, manifestFixture("bat_beta", canonB, 200, "completed"));
    const auth = {
      workspaceIdForPath: (c: string) => (c === canonA ? idA : c === canonB ? idB : null),
      workspaceIdForCwd: (c: string) => (c === canonA ? idA : c === canonB ? idB : null),
      workspaceIds: () => [idA],
      listWorkspaces: () => [{ workspaceId: idA }],
      rootForWorkspaceId: (id: string) => (id === idA ? canonA : id === idB ? canonB : null),
    };
    const snap = buildSnapshot({ dataDir, authorizer: auth, indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true });
    expect(snap.batches?.map((b) => b.batchId)).toEqual(["bat_alpha"]);
    expect(snap.batches?.[0]?.workspaceId).toBe(idA);
    expect(JSON.stringify(snap)).not.toContain(canonA);
    expect(JSON.stringify(snap)).not.toContain(canonB);
    const empty = buildSnapshot({
      dataDir, authorizer: { ...auth, workspaceIds: () => [], listWorkspaces: () => [] },
      indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true,
    });
    expect(empty.batches).toEqual([]);
  });
});

describe("P1 watcher batch manifest updates", () => {
  it("watches runs/batches and refreshes the snapshot when manifests change", async () => {
    const dataDir = makeTmp("aom-p1-watch-");
    fs.mkdirSync(path.join(dataDir, "runs", "batches"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    const watcher = createSnapshotWatcher({
      dataDir, debounceMs: 20,
      buildFn: () => buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [], leases: [], nowMs: 5000 }),
    });
    try {
      await watcher.refresh();
      expect(watcher.getSnapshot()?.batches).toEqual([]);
      const changed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for watcher refresh")), 2500);
        const unsubscribe = watcher.subscribe(() => {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        });
      });
      writeBatchManifest(dataDir, manifestFixture("bat_watch", "/tmp/ws", 500, "completed"), { maxRetainedRuns: 200 });
      await changed;
      expect(watcher.getSnapshot()?.batches?.map((b) => b.batchId)).toEqual(["bat_watch"]);
    } finally {
      await watcher.close();
    }
  });
});
