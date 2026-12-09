import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "other.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("concurrency limits, cross-cwd file locking & restart reconciliation", () => {
  it("detects file lock collisions across different CWDs inside the same git repository", async () => {
    const repoDir = makeTmp("aom-m01-repo-");
    initGitRepo(repoDir);
    const subDir = path.join(repoDir, "src");
    const locks = new FileOwnershipLockManager();

    const releaseA = await locks.acquire(repoDir, ["src/app.ts"]);
    let bAcquired = false;
    const bPromise = locks.acquire(subDir, ["app.ts"]).then((rel) => {
      bAcquired = true;
      return rel;
    });

    const releaseOther = await locks.acquire(subDir, ["other.ts"]);
    releaseOther();

    await new Promise((r) => setTimeout(r, 40));
    expect(bAcquired).toBe(false);

    releaseA();
    const releaseB = await bPromise;
    expect(bAcquired).toBe(true);
    releaseB();
  });

  it("keeps lock/model-cap waiters out of global slots and enforces modelConcurrency on steerTask", async () => {
    const dataDir = makeTmp("aom-m03-data-");
    const workDir = makeTmp("aom-m03-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: {
        maxConcurrency: 2,
        modelConcurrency: { "mock/fast": 1 },
        allowedExternalRoots: [workDir],
      },
    });
    for (const role of ["coder", "explorer"] as const) {
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role,
        mode: "replace",
        patch: { model: "mock/fast", fallbacks: [] },
      });
    }

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    const promptOrder: string[] = [];
    const activeByPrompt = new Map<string, string>();
    let seq = 0;

    const messagesBySid = new Map<string, unknown[]>();
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/fast", providerID: "mock", modelID: "fast", name: "Fast", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_${++seq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string, body: { text: string }) => {
        promptOrder.push(body.text);
        activeByPrompt.set(body.text, sid);
        const list = messagesBySid.get(sid) ?? [];
        list.push({ info: { id: `msg_${list.length + 1}`, role: "assistant" }, parts: [{ type: "text", text: `done:${body.text}` }] });
        messagesBySid.set(sid, list);
        if (body.text === "scanner-fast") {
          setTimeout(() => emit({ type: "session.idle", sessionID: sid }), 10);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => [...(messagesBySid.get(sid) ?? [])],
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
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/scan", fallbacks: [] },
    });
    (mockClient as unknown as { listModels: () => Promise<ModelInfo[]> }).listModels = async () => [
      { id: "mock/fast", providerID: "mock", modelID: "fast", name: "Fast", isFree: true, supportsTools: true, variants: [] },
      { id: "mock/scan", providerID: "mock", modelID: "scan", name: "Scan", isFree: true, supportsTools: true, variants: [] },
    ];
    models.invalidate();

    const pA = runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "coder-A" });
    await new Promise((r) => setTimeout(r, 30));
    const pB = runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "coder-B" });
    await new Promise((r) => setTimeout(r, 30));

    const resC = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "scanner-fast" });
    expect(resC.status).toBe("completed");
    expect(promptOrder).toContain("scanner-fast");
    expect(promptOrder).not.toContain("coder-B");

    emit({ type: "session.idle", sessionID: activeByPrompt.get("coder-A")! });
    const resA = await pA;
    expect(resA.status).toBe("completed");
    await new Promise((r) => setTimeout(r, 30));
    expect(promptOrder).toContain("coder-B");
    emit({ type: "session.idle", sessionID: activeByPrompt.get("coder-B")! });
    const resB = await pB;
    expect(resB.status).toBe("completed");

    const pHold = runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/other.ts"], prompt: "hold-model" });
    await new Promise((r) => setTimeout(r, 30));
    expect(promptOrder).toContain("hold-model");

    // B06: Resumed task waiting on modelConcurrency slot stays truthfully "queued" until admitted.
    const steered = await runner.steerTask(resA.taskId, "resumed-followup");
    expect(steered.status).toBe("queued");
    await new Promise((r) => setTimeout(r, 40));
    expect(promptOrder).not.toContain("resumed-followup");
    await expect(runner.steerTask(resA.taskId, "premature-steer")).rejects.toThrow(/queued/i);

    emit({ type: "session.idle", sessionID: activeByPrompt.get("hold-model")! });
    await pHold;
    await new Promise((r) => setTimeout(r, 30));
    expect(promptOrder).toContain("resumed-followup");
    emit({ type: "session.idle", sessionID: activeByPrompt.get("resumed-followup")! });
    const waited = await runner.waitTasks([resA.taskId]);
    expect(waited.completed[0]?.status).toBe("completed");
  });

  it("verifies interrupt via listActiveSessions (quarantining if still active) and reconciles pre-restart tasks", async () => {
    const dataDir = makeTmp("aom-m05-data-");
    const workDir = makeTmp("aom-m05-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    const interruptedIds: string[] = [];
    let stillActiveSession: string | null = null;
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => (stillActiveSession ? [stillActiveSession] : []),
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_stuck" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        stillActiveSession = "ses_stuck";
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async (sid: string) => {
        interruptedIds.push(sid);
        return { interrupted: true };
      },
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    const started = await runner.startAsync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit" });
    await new Promise((r) => setTimeout(r, 40));
    await runner.cancelTask(started.taskId);

    const afterCancel = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/other.ts"], prompt: "next" });
    expect(afterCancel.status).toBe("failed");
    expect(afterCancel.error).toMatch(/quarantined/i);

    const dataDir2 = makeTmp("aom-m10-data-");
    const runLogs2 = new RunLogStore(dataDir2);
    runLogs2.saveTaskRecord({
      taskId: "tsk_orphan_1",
      sessionId: "ses_orphan_live",
      role: "coder",
      baseRole: "coder",
      cwd: workDir,
      writeScope: ["src/app.ts"],
      writeScopeRecorded: true,
      modelUsed: "mock/c",
      status: "running",
      startedAt: Date.now() - 5000,
      durationMs: 0,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "",
      logPath: runLogs2.getLogPath("tsk_orphan_1"),
    });

    const reconciledInterrupted: string[] = [];
    const activeSet = new Set(["ses_orphan_live"]);
    const client2 = {
      ...mockClient,
      listActiveSessions: async () => Array.from(activeSet),
      interruptSession: async (sid: string) => {
        reconciledInterrupted.push(sid);
        activeSet.delete(sid);
        return { interrupted: true };
      },
    } as unknown as OpenCodeClient;

    const runner2 = new TaskRunner({
      dataDir: dataDir2,
      getClient: async () => client2,
      models: new ModelCatalogService({ client: client2, cooldowns }),
      cooldowns,
      runLogs: runLogs2,
    });
    const recRes = await runner2.reconcileHydratedTasks();
    expect(recRes.checked).toBe(1);
    expect(recRes.interrupted).toEqual(["ses_orphan_live"]);
    expect(reconciledInterrupted).toEqual(["ses_orphan_live"]);
  });

  it("persists writeScope across restart, guards legacy records, and cleans failed session setup without stranding state", async () => {
    const dataDir = makeTmp("aom-m08-data-");
    const workDir = makeTmp("aom-m08-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    const archived: string[] = [];
    let failInstruction = false;
    let turn = 0;
    const mockClient = {
      listAgents: async () => [{ id: "build", name: "Build" }],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_${++turn}` }),
      putSessionInstruction: async () => {
        if (failInstruction) throw new Error("instruction upload failed");
      },
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async () => [
        {
          info: { role: "assistant" },
          parts: [
            {
              type: "text",
              text: turn === 1 ? "Need confirmation.\n[NEEDS_INPUT]: Keep strict types?" : "Updated src/app.ts.",
            },
          ],
        },
      ],
      getSessionDiff: async () => (turn === 1 ? [] : [{ path: "src/other.ts" }]),
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async (sid: string, patch: { archived?: boolean }) => {
        if (patch.archived) archived.push(sid);
      },
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    failInstruction = true;
    const failedSetup = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "init" });
    expect(failedSetup.status).toBe("failed");
    expect(archived).toContain("ses_1");
    failInstruction = false;

    turn = 0;
    const qRes = await runner.runSync({
      role: "coder",
      cwd: workDir,
      writeScope: ["src/app.ts"],
      agent: "build",
      prompt: "edit app",
    });
    expect(qRes.status).toBe("needs_input");
    expect(qRes.pendingQuestion).toBe("Keep strict types?");
    const persisted = runLogs.getTaskRecord(qRes.taskId);
    expect(persisted?.writeScope).toEqual(["src/app.ts"]);
    expect(persisted?.writeScopeRecorded).toBe(true);
    expect(persisted?.agent).toBe("build");

    const runnerRestarted = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { allowedShellPatterns: ["npm test"] },
    });
    failInstruction = true;
    await expect(runnerRestarted.steerTask(qRes.taskId, "Yes, strict")).rejects.toThrow(/instruction upload failed/);
    const snapAfterFailedPrep = runnerRestarted.getStatus(qRes.taskId);
    expect(Array.isArray(snapAfterFailedPrep) ? "" : snapAfterFailedPrep.status).toBe("needs_input");
    failInstruction = false;

    await runnerRestarted.steerTask(qRes.taskId, "Yes, strict");
    const waited = await runnerRestarted.waitTasks([qRes.taskId]);
    expect(waited.completed[0]?.status).toBe("failed");
    expect(waited.completed[0]?.boundaryViolation).toBe(true);
    expect(waited.completed[0]?.errorCategory).toBe("boundary_violation");
    expect(waited.completed[0]?.filesChanged).toEqual(["src/other.ts"]);

    runLogs.saveTaskRecord({
      taskId: "tsk_legacy_coder",
      sessionId: "ses_legacy",
      role: "coder",
      baseRole: "coder",
      cwd: workDir,
      modelUsed: "mock/c",
      status: "completed",
      startedAt: Date.now() - 1000,
      durationMs: 100,
      toolCount: 1,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "old",
      logPath: runLogs.getLogPath("tsk_legacy_coder"),
    });
    const runnerLegacy = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });
    await expect(runnerLegacy.steerTask("tsk_legacy_coder", "continue")).rejects.toThrow(/predates writeScope/i);
  });
});
