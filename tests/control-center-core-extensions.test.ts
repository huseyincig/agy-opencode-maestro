import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch } from "../src/batch.js";
import { toSafeRoleSummary } from "../src/config/display.js";
import { LiveStatusWriter, sanitizeLiveRuntimeSnapshot } from "../src/live-status.js";
import { ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator, toSafeCredentialSummary, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import { compactLedgerRecord, enforceIndexByteBudget, MAX_INDEX_BYTES } from "../src/run-log-compact.js";
import { parseIndexRecords, type PersistedTaskRecord } from "../src/run-log-lock.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { appendPreviousSession, captureLineage, generateBatchId } from "../src/runner/lineage.js";
import { TaskRunner } from "../src/runner/index.js";
import { accumulateMessageTokens, buildTokenPresence, createTokenPresenceTracker } from "../src/runner/turn-helpers.js";
import type { TaskInput } from "../src/runner/types.js";
import type { SessionRotationReason } from "../src/run-log-lock.js";
import type { EffectiveRoleConfig } from "../src/config/schema.js";
import type { TaskResult } from "../src/types.js";
import { ModelCatalogService } from "../src/models.js";
import { beginAttempt, capAttempts, compactAttemptRecord, finishAttempt, MAX_PERSISTED_ATTEMPTS, recordSkippedAttempt } from "../src/runner/attempt-ledger.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

function tokens() { return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }; }

function makeRecord(overrides: Partial<PersistedTaskRecord> = {}): PersistedTaskRecord {
  return {
    taskId: "tsk_fixture_1", role: "explorer", baseRole: "explorer", cwd: "/tmp/work", lockRoot: "/tmp/work",
    modelUsed: "mock/m1", status: "completed", startedAt: 1000, durationMs: 50, toolCount: 1,
    tokens: tokens(), costUsd: 0, filesChanged: [], summaryExcerpt: "done", logPath: "/tmp/work/tsk_fixture_1.jsonl",
    ...overrides,
  };
}

interface HarnessOpts {
  model?: string;
  fallbacks?: string[];
  models?: Array<Record<string, unknown>>;
  assistantTokens?: Record<string, unknown>;
  updateSessionThrows?: boolean;
  goRotator?: OpenCodeGoQuotaRotator;
  credentials?: OpenCodeCredentialEntry[];
}

function makeHarness(opts: HarnessOpts = {}) {
  const dataDir = makeTmp("aom-p05-data-");
  const cwd = makeTmp("aom-p05-work-");
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({
    roles: { explorer: { model: opts.model ?? "mock/m1", fallbacks: opts.fallbacks ?? [] } },
    routing: { autoSelectSkills: false },
    security: { allowExternalCwd: true },
  }));
  let seq = 0;
  let sessionCounter = 0;
  const createdModels: string[] = [];
  const client = {
    listModels: async () => opts.models ?? [
      { id: "m1", providerID: "mock", modelID: "m1", name: "M1", isFree: false, contextLimit: 200_000, supportsTools: true, variants: [] },
      { id: "m2", providerID: "mock", modelID: "m2", name: "M2", isFree: false, contextLimit: 200_000, supportsTools: true, variants: [] },
      { id: "gom1", providerID: "opencode-go", modelID: "gom1", name: "Go M1", isFree: false, contextLimit: 200_000, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listCredentials: async () => opts.credentials ?? [],
    subscribeEvents: () => () => undefined,
    waitEventStreamReady: async () => true,
    createSession: async (req: { directory: string; model?: { providerID: string; modelID: string; variant?: string } }) => {
      createdModels.push(req.model ? `${req.model.providerID}/${req.model.modelID}` : "");
      return { id: `ses_${++sessionCounter}`, directory: req.directory };
    },
    putSessionInstruction: async () => undefined,
    updateSession: async () => { if (opts.updateSessionThrows) throw new Error("unarchive failed"); },
    promptSession: async () => undefined,
    waitSession: async () => undefined,
    getSessionContext: async () => [{
      info: {
        role: "assistant", id: `asst_${++seq}`, modelID: "m1",
        tokens: opts.assistantTokens ?? { input: 10, output: 5, reasoning: 0, cache: { read: 2 } },
      },
      parts: [{ type: "text", text: "Done." }],
    }],
    getSessionDiff: async () => [],
    interruptSession: async () => ({ interrupted: true }),
    close: () => undefined,
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const runLogs = new RunLogStore(dataDir);
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns }),
    cooldowns,
    goQuotaRotator: opts.goRotator,
    runLogs,
  });
  return { dataDir, cwd, client, cooldowns, runLogs, runner, createdModels };
}

describe("G02 lineage helpers", () => {
  it("generates bat_<ts36>_<6hex> ids and bounds lineage fields", () => {
    expect(generateBatchId(1730000000000)).toMatch(/^bat_[a-z0-9]+_[0-9a-f]{6}$/);
    const target: Record<string, unknown> = {};
    captureLineage(target as never, {
      batchId: "bat_x_123abc", batchItemId: "item_a", batchWave: 2,
      dependsOnTaskIds: Array.from({ length: 25 }, (_, i) => `tsk_${i}`),
      handoffFromTaskIds: ["tsk_a", "tsk_a", "tsk_b"],
    });
    expect(target.batchId).toBe("bat_x_123abc");
    expect((target.dependsOnTaskIds as string[]).length).toBe(20);
    expect(target.handoffFromTaskIds).toEqual(["tsk_a", "tsk_b"]);
  });

  it("appendPreviousSession deduplicates, preserves rotation order, caps at 10, and stamps the reason", () => {
    const task: { previousSessionIds?: string[]; rotationReason?: SessionRotationReason } = {};
    appendPreviousSession(task, "ses_1", "context_saturated");
    appendPreviousSession(task, "ses_2");
    appendPreviousSession(task, "ses_1", "session_unavailable");
    expect(task.previousSessionIds).toEqual(["ses_1", "ses_2"]);
    expect(task.rotationReason).toBe("session_unavailable");
    for (let i = 3; i <= 12; i++) appendPreviousSession(task, `ses_${i}`);
    expect(task.previousSessionIds!.length).toBe(10);
    expect(task.previousSessionIds).toContain("ses_12");
  });
});

describe("G02 batch lineage through executeBatch", () => {
  it("exposes batchId on BatchResult and stamps batchId/batchItemId/batchWave on dispatched inputs", async () => {
    const captured: TaskInput[] = [];
    const fakeRunner = {
      runSync: async (input: TaskInput) => {
        captured.push(input);
        return {
          taskId: `tsk_${input.batchItemId}`, role: input.role ?? "explorer", status: "completed",
          modelUsed: "mock/m1", fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "ok",
          truncated: false, logPath: "", toolCount: 0, tokens: tokens(), costUsd: 0, filesChanged: [], warnings: [],
          structured: { verification: { ok: true, failingTests: [] } },
        } satisfies TaskResult;
      },
    } as unknown as TaskRunner;
    const result = await executeBatch(fakeRunner, {
      tasks: [
        { id: "A", role: "explorer", prompt: "a", cwd: "/tmp/work" },
        { id: "B", role: "explorer", prompt: "b", cwd: "/tmp/work", dependsOn: ["A"] },
      ],
    });
    expect(result.batchId).toMatch(/^bat_[a-z0-9]+_[0-9a-f]{6}$/);
    expect(result.status).toBe("completed");
    expect(captured).toHaveLength(2);
    for (const input of captured) expect(input.batchId).toBe(result.batchId);
    expect(captured.map((i) => i.batchItemId)).toEqual(["A", "B"]);
    expect(captured.map((i) => i.batchWave)).toEqual([1, 2]);
  });
});

describe("G03 attempt ledger helpers", () => {
  it("caps at 10 keeping earliest and latest, finishes, skips, and compacts", () => {
    const attempts: ReturnType<typeof beginAttempt>[] = [];
    for (let i = 0; i < 13; i++) {
      const rec = beginAttempt(attempts, { model: `mock/m${i}`, startedAt: 1000 + i });
      finishAttempt(attempts, rec.seq, { status: "completed", durationMs: 10 * i, endedAt: 2000 + i, sessionId: `ses_${i}` });
    }
    expect(attempts.length).toBe(MAX_PERSISTED_ATTEMPTS);
    expect(attempts[0].seq).toBe(0);
    expect(attempts.at(-1)!.seq).toBe(12);
    const compacted = compactAttemptRecord(attempts[0]);
    expect(compacted).toEqual({ seq: 0, model: "mock/m0", status: "completed", durationMs: 0 });
    const skipped = recordSkippedAttempt(attempts, { model: "mock/m1", errorCategory: "rate_limit" });
    expect(skipped.status).toBe("skipped");
    expect(skipped.seq).toBe(13);
    expect(capAttempts(attempts).length).toBeLessThanOrEqual(MAX_PERSISTED_ATTEMPTS);
  });
});

describe("G03/G08/G02 execution integration (TaskRunner)", () => {
  it("records a completed attempt, executionStartedAt, and tokenPresence distinguishing reported 0 from omitted", async () => {
    const h = makeHarness();
    const res = await h.runner.runSync({ role: "explorer", prompt: "inspect", cwd: h.cwd }, { mcpRoots: [h.cwd] });
    expect(res.status).toBe("completed");
    const ext = res as TaskResult & { attempts?: Array<Record<string, unknown>>; tokenPresence?: { reported: string[]; omitted: string[] } };
    expect(ext.attempts?.length).toBeGreaterThanOrEqual(1);
    expect(ext.attempts![0].status).toBe("completed");
    expect(ext.attempts![0].model).toContain("mock/m1");
    expect(ext.tokenPresence?.reported).toContain("reasoning");
    expect(ext.tokenPresence?.reported).toContain("cacheRead");
    expect(ext.tokenPresence?.omitted).toContain("cacheWrite");
    const record = h.runLogs.getTaskRecord(res.taskId)!;
    expect(record.executionStartedAt).toBeTypeOf("number");
    expect(record.executionStartedAt!).toBeGreaterThanOrEqual(record.startedAt);
    expect(record.tokenPresence?.omitted).toContain("cacheWrite");
    expect(record.attempts?.[0].status).toBe("completed");
  });

  it("records a skipped attempt for a cooling-down candidate then completes via fallback", async () => {
    const h = makeHarness({ fallbacks: ["mock/m2"] });
    h.cooldowns.markModelCooldown("mock", "m1", 60_000);
    const res = await h.runner.runSync({ role: "explorer", prompt: "inspect", cwd: h.cwd }, { mcpRoots: [h.cwd] });
    expect(res.status).toBe("completed");
    const record = h.runLogs.getTaskRecord(res.taskId)!;
    expect(record.attempts?.[0].status).toBe("skipped");
    expect(record.attempts?.[0].model).toBe("mock/m1");
    expect(record.attempts?.at(-1)?.status).toBe("completed");
    expect(record.attempts?.at(-1)?.model).toContain("mock/m2");
  });

  it("persists batch/handoff lineage and appends continuing attempt seqs on resumed turns", async () => {
    const h = makeHarness();
    const first = await h.runner.runSync(
      { role: "explorer", prompt: "first", cwd: h.cwd, batchId: "bat_test_123abc", batchItemId: "item_a", batchWave: 1 },
      { mcpRoots: [h.cwd] },
    );
    expect(first.status).toBe("completed");
    const second = await h.runner.runSync(
      { role: "explorer", prompt: "second", cwd: h.cwd, handoffFromTaskIds: [first.taskId], batchId: "bat_test_123abc", batchItemId: "item_b", batchWave: 2 },
      { mcpRoots: [h.cwd] },
    );
    const secondRecord = h.runLogs.getTaskRecord(second.taskId)!;
    expect(secondRecord.batchId).toBe("bat_test_123abc");
    expect(secondRecord.batchItemId).toBe("item_b");
    expect(secondRecord.batchWave).toBe(2);
    expect(secondRecord.handoffFromTaskIds).toEqual([first.taskId]);

    await h.runner.steerTask(second.taskId, "continue", "steer", undefined, [h.cwd]);
    const waited = await h.runner.waitTasks([second.taskId]);
    expect(waited.completed[0]?.status).toBe("completed");
    const resumedRecord = h.runLogs.getTaskRecord(second.taskId)!;
    const seqs = (resumedRecord.attempts ?? []).map((a) => a.seq);
    expect(seqs.length).toBeGreaterThanOrEqual(2);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  });

  it("records previousSessionIds and rotationReason when a resumed session must rotate", async () => {
    const h = makeHarness({ updateSessionThrows: true });
    const first = await h.runner.runSync({ role: "explorer", prompt: "first", cwd: h.cwd }, { mcpRoots: [h.cwd] });
    expect(first.status).toBe("completed");
    await h.runner.steerTask(first.taskId, "continue", "steer", undefined, [h.cwd]);
    const waited = await h.runner.waitTasks([first.taskId]);
    expect(waited.completed[0]?.status).toBe("completed");
    const record = h.runLogs.getTaskRecord(first.taskId)!;
    expect(record.previousSessionIds).toContain(first.sessionId);
    expect(record.rotationReason).toBe("session_unarchive_failed");
  });

  it("attaches the Go credential label only for opencode-go attempts (never the key or cred id)", async () => {
    const credentials: OpenCodeCredentialEntry[] = [
      { id: "cred_secret_id_1", integrationID: "opencode", label: "PRO-ACCOUNT", active: true, value: { type: "api", key: "oc_secret_key_1" } },
    ];
    const rotator = new OpenCodeGoQuotaRotator({
      dataDir: makeTmp("aom-p05-go-"),
      fetchUsage: async () => ({
        rolling: { status: "ok", percent: 1, resetsAt: null },
        weekly: { status: "ok", percent: 2, resetsAt: null },
        monthly: { status: "ok", percent: 3, resetsAt: null },
      }),
    });
    const h = makeHarness({ model: "opencode-go/gom1", credentials, goRotator: rotator });
    await rotator.getAccountsSummary(h.client);
    expect(rotator.getActiveCredentialLabel()).toBe("PRO-ACCOUNT");
    const res = await h.runner.runSync({ role: "explorer", prompt: "inspect", cwd: h.cwd }, { mcpRoots: [h.cwd] });
    expect(res.status).toBe("completed");
    const record = h.runLogs.getTaskRecord(res.taskId)!;
    expect(record.attempts?.[0].credentialLabel).toBe("PRO-ACCOUNT");
    const serialized = JSON.stringify(record.attempts ?? []);
    expect(serialized).not.toContain("oc_secret_key_1");
    expect(serialized).not.toContain("cred_secret_id_1");
  });
});

describe("G08 token presence tracker", () => {
  it("marks fields reported as numbers (including 0) and omits absent fields", () => {
    const tracker = createTokenPresenceTracker();
    const usage = tokens();
    accumulateMessageTokens(usage, { input: 3, output: 0, cache: { read: 0 } }, tracker);
    const presence = buildTokenPresence(tracker);
    expect(presence.reported).toEqual(["input", "output", "cacheRead"]);
    expect(presence.omitted).toEqual(["reasoning", "cacheWrite"]);
    expect(usage.output).toBe(0);
  });
});

describe("G06 live runtime state", () => {
  it("AsyncSemaphore.stats and ProviderCooldownTracker.snapshot report bounded runtime state", () => {
    const sem = new AsyncSemaphore(3);
    expect(sem.stats()).toEqual({ active: 0, limit: 3, waiting: 0 });
    const tracker = new ProviderCooldownTracker();
    tracker.markCooldown("prov", 60_000);
    tracker.markModelCooldown("prov", "m1", 30_000);
    const snap = tracker.snapshot(Date.now());
    expect(snap).toHaveLength(2);
    expect(snap.map((s) => s.scope).sort()).toEqual(["model", "provider"]);
  });

  it("LiveStatusWriter writes pidStartTime and a capped runtime snapshot", () => {
    const dataDir = makeTmp("aom-p05-live-");
    const cooldowns = Array.from({ length: 25 }, (_, i) => ({ scope: "model" as const, key: `prov/m${i}`, untilMs: 9_999_999_999 }));
    const writer = new LiveStatusWriter(dataDir, "inst-p05", () => ({
      globalSlots: { active: 2, limit: 5, waiting: 1 },
      activeCooldowns: cooldowns,
    }));
    const fakeTask = {
      taskId: "tsk_live_1", role: "explorer", baseRole: "explorer", cwd: dataDir, sessionId: "ses_live",
      modelUsed: "mock/m1", status: "running", phase: "running", startedAt: Date.now(),
      execStartedAt: Date.now(), turnStartedAt: Date.now(), lastEventAt: Date.now(),
      toolCount: 0, reasoningChars: 0, outputChars: 0, activeToolCalls: 0, activeBackgroundJobs: 0,
    };
    writer.sync([fakeTask] as never, { immediate: true });
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "live-inst-p05.json"), "utf8")) as Record<string, unknown>;
    const runtime = raw.runtime as { globalSlots: Record<string, number>; activeCooldowns: unknown[] };
    expect(runtime.globalSlots).toEqual({ active: 2, limit: 5, waiting: 1 });
    expect(runtime.activeCooldowns.length).toBe(20);
    if (raw.pidStartTime !== undefined) expect(typeof raw.pidStartTime).toBe("string");
    expect(sanitizeLiveRuntimeSnapshot(runtime as never)?.activeCooldowns.length).toBe(20);
  });
});

describe("cold compaction, 8 MiB budget, and legacy compatibility", () => {
  it("compactLedgerRecord preserves lineage/tokenPresence/executionStartedAt and compacts attempts", () => {
    const record = makeRecord({
      batchId: "bat_x_123abc", batchItemId: "i1", batchWave: 3,
      dependsOnTaskIds: Array.from({ length: 15 }, (_, i) => `tsk_dep_${i}`),
      handoffFromTaskIds: ["tsk_h1"], previousSessionIds: ["ses_old"], rotationReason: "context_saturated",
      dependencyWaitMs: 42, executionStartedAt: 900,
      tokenPresence: { reported: ["input", "reasoning"], omitted: ["output", "cacheRead", "cacheWrite"] },
      attempts: [{ seq: 0, model: "mock/m1", credentialLabel: "PRO", status: "failed", errorCategory: "rate_limit", durationMs: 5, queueMs: 3, startedAt: 800, endedAt: 805, sessionId: "ses_x", retryOfSeq: 0 }],
      warnings: ["a", "b", "c", "d", "e", "f", "g"],
      summaryExcerpt: "x".repeat(500),
    });
    const cold = compactLedgerRecord(record);
    expect(cold.batchId).toBe("bat_x_123abc");
    expect(cold.batchWave).toBe(3);
    expect(cold.dependsOnTaskIds!.length).toBe(10);
    expect(cold.previousSessionIds).toEqual(["ses_old"]);
    expect(cold.rotationReason).toBe("context_saturated");
    expect(cold.executionStartedAt).toBe(900);
    expect(cold.tokenPresence?.reported).toEqual(["input", "reasoning"]);
    expect(cold.attempts).toEqual([{ seq: 0, model: "mock/m1", credentialLabel: "PRO", status: "failed", errorCategory: "rate_limit", durationMs: 5, retryOfSeq: 0 }]);
    expect(cold.warnings!.length).toBe(5);
    expect(cold.summaryExcerpt.length).toBe(300);
  });

  it("enforceIndexByteBudget trims/evicts oldest cold records but never protected ones", () => {
    expect(MAX_INDEX_BYTES).toBe(8 * 1024 * 1024);
    const protectedRec = makeRecord({
      taskId: "tsk_protected", status: "needs_input", summaryExcerpt: "keep me",
      attempts: [{ seq: 0, model: "mock/m1", status: "needs_input", durationMs: 1 }],
      fileFingerprints: { "a.ts": "hash" }, warnings: ["w1", "w2", "w3", "w4"],
    });
    const coldRec = (id: string) => makeRecord({
      taskId: id, status: "completed", summaryExcerpt: "y".repeat(200),
      attempts: Array.from({ length: 10 }, (_, i) => ({ seq: i, model: "mock/m1", status: "completed" as const, durationMs: 1 })),
      fileFingerprints: { "a.ts": "hash", "b.ts": "hash" },
      warnings: ["w1", "w2", "w3", "w4", "w5"],
    });
    const records = [protectedRec, coldRec("tsk_cold_1"), coldRec("tsk_cold_2"), coldRec("tsk_cold_3")];
    const trimmed = enforceIndexByteBudget(records, 8 * 1024 * 1024);
    expect(trimmed).toHaveLength(4);
    const enforced = enforceIndexByteBudget(records, 900);
    expect(enforced.some((r) => r.taskId === "tsk_protected")).toBe(true);
    expect(enforced.find((r) => r.taskId === "tsk_protected")!.fileFingerprints).toEqual({ "a.ts": "hash" });
    expect(Buffer.byteLength(`${JSON.stringify(enforced, null, 2)}\n`, "utf8")).toBeLessThanOrEqual(900);
  });

  it("legacy records without G02/G03/G08 fields parse cleanly and new fields parse in strict mode", () => {
    const indexPath = path.join(makeTmp("aom-p05-idx-"), "index.json");
    const legacy = makeRecord({ taskId: "tsk_legacy_1" });
    const modern = makeRecord({
      taskId: "tsk_modern_1", batchId: "bat_x_123abc", executionStartedAt: 900,
      tokenPresence: { reported: ["input"], omitted: ["output", "reasoning", "cacheRead", "cacheWrite"] },
      attempts: [{ seq: 0, model: "mock/m1", credentialLabel: "PRO", status: "completed", durationMs: 3 }],
      previousSessionIds: ["ses_old"], rotationReason: "context_saturated",
    });
    const parsed = parseIndexRecords(JSON.stringify([legacy, modern]), true, indexPath);
    expect(parsed.map((r) => r.taskId)).toEqual(["tsk_legacy_1", "tsk_modern_1"]);
    expect(parsed[1].attempts?.[0].credentialLabel).toBe("PRO");
    expect(parsed[0].attempts).toBeUndefined();
  });

  it("RunLogStore round-trips G02/G03/G08 fields without breaking legacy index records", () => {
    const dataDir = makeTmp("aom-p05-store-");
    const store = new RunLogStore(dataDir);
    store.saveTaskRecord(makeRecord({ taskId: "tsk_store_1" }));
    store.saveTaskRecord(makeRecord({
      taskId: "tsk_store_2", batchId: "bat_x_123abc", executionStartedAt: 900,
      tokenPresence: { reported: ["input"], omitted: ["output"] },
      attempts: [{ seq: 0, model: "mock/m1", status: "completed", durationMs: 3, credentialLabel: "PRO" }],
    }));
    expect(store.getTaskRecord("tsk_store_2")?.batchId).toBe("bat_x_123abc");
    expect(store.getTaskRecord("tsk_store_2")?.attempts?.[0].credentialLabel).toBe("PRO");
    expect(store.getTaskRecord("tsk_store_1")?.batchId).toBeUndefined();
  });
});

describe("T4 structural isolation", () => {
  it("toSafeRoleSummary omits raw instructions", () => {
    const role: EffectiveRoleConfig = {
      role: "sql_auditor", baseRole: "coder", isCustom: true, description: "SQL auditor",
      model: "mock/m1", variant: null, variantsByEffort: { fast: null, balanced: null, deep: null },
      fallbacks: [], agent: null, defaultSkills: ["tdd"], instructions: "SECRET-INSTRUCTIONS-XYZ",
      routingKeywords: [], allowedWriteGlobs: [], allowedShellPatterns: [], extraMcpAllows: [], outputFormat: "summary",
    };
    const safe = toSafeRoleSummary(role);
    expect(safe.hasInstructions).toBe(true);
    expect(safe.instructionsChars).toBe("SECRET-INSTRUCTIONS-XYZ".length);
    expect(safe).not.toHaveProperty("instructions");
    expect(JSON.stringify(safe)).not.toContain("SECRET-INSTRUCTIONS-XYZ");
    expect(toSafeRoleSummary({ ...role, instructions: null }).hasInstructions).toBe(false);
  });

  it("toSafeCredentialSummary exposes only display-safe fields", () => {
    const cred: OpenCodeCredentialEntry = {
      id: "cred_1", integrationID: "opencode", label: "PRO-ACCOUNT", active: true,
      value: { type: "api", key: "oc_secret_key", apiKey: "oc_secret_key" },
    };
    const safe = toSafeCredentialSummary(cred, {
      rolling: { status: "ok", percent: 10, resetsAt: null },
      weekly: { status: "ok", percent: 20, resetsAt: null },
      monthly: { status: "ok", percent: 30, resetsAt: null },
    });
    expect(safe.label).toBe("PRO-ACCOUNT");
    expect(safe.healthy).toBe(true);
    expect(safe.bottleneckPercent).toBe(30);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain("oc_secret_key");
    expect(serialized).not.toContain("value");
    expect(Object.keys(safe).sort()).toEqual(["active", "bottleneckPercent", "healthy", "id", "integrationID", "label", "monthly", "rolling", "weekly"]);
  });
});
