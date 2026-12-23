import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import {
  buildTerminalFailureResult, computePermissionHash, createExecutionDeadline, emptyTokens,
} from "../src/runner/helpers.js";
import { buildPersistedRecord, buildReconstructedResult } from "../src/runner/persisted-record.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import { steerTask } from "../src/runner/session-control.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { ModelInfo, TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeBus(): {
  emit: (ev: OpenCodeEvent) => void;
  subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => () => void;
} {
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  return {
    emit: (ev) => { for (const fn of listeners) fn(ev); },
    subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

function makeManaged(taskId: string, cwd: string, overrides: Partial<ManagedTask> = {}): ManagedTask {
  return {
    taskId, role: "coder", baseRole: "coder", cwd, writeScope: ["src/a.ts"], writeScopeRecorded: true,
    sessionId: "ses_turn_w3", modelUsed: "mock/m1", stallThresholdMs: 60_000, status: "running",
    phase: "running", turnGeneration: 1, activeTurnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
    startedAt: Date.now(), execStartedAt: Date.now(), lastEventAt: Date.now(), lastProgressAt: Date.now(),
    toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve({} as never),
    ...overrides,
  };
}

function makeState(
  dataDir: string, client: OpenCodeClient, managed: ManagedTask, overrides: Partial<RunnerState> = {},
): RunnerState {
  const cooldowns = new ProviderCooldownTracker();
  return {
    instanceId: "inst-w3", dataDir, getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns }), cooldowns,
    goQuotaRotator: new OpenCodeGoQuotaRotator(), runLogs: new RunLogStore(dataDir),
    liveStatus: { sync: () => undefined, clear: () => undefined } as unknown as RunnerState["liveStatus"],
    semaphore: new AsyncSemaphore(4), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set(),
    tasks: new Map([[managed.taskId, managed]]), hydratedInFlightSessions: [], reconcilePromise: null,
    maxRetainedTasks: 50, ...overrides,
  };
}

describe("audit loop W3 runner execution, sessions, events, resume and recovery", () => {
  it("E3-01 refreshes retry baseline, pauses stall between attempts, and keeps overall hard cap", () => {
    vi.useFakeTimers();
    const t0 = Date.now();
    const m1 = {
      phase: "running", stallThresholdMs: 100, activeToolCalls: 0, activeBackgroundJobs: 0,
      lastProgressAt: t0, outputChars: 0, abortController: new AbortController(),
    } as unknown as ManagedTask;
    const d1 = createExecutionDeadline({ managed: m1, baseTimeoutMs: 1000, explicitTimeout: false, hardCapMs: 1000 });
    d1.startExecution(t0);
    vi.advanceTimersByTime(80);
    expect(typeof (d1 as unknown as { pauseStall?: () => void }).pauseStall).toBe("function");
    (d1 as unknown as { pauseStall?: () => void }).pauseStall?.();
    vi.advanceTimersByTime(500);
    expect(m1.abortController.signal.aborted).toBe(false);
    d1.startExecution(t0 + 580);
    expect(m1.lastProgressAt).toBe(t0 + 580);
    vi.advanceTimersByTime(70);
    expect(m1.abortController.signal.aborted).toBe(false);
    vi.advanceTimersByTime(60);
    expect(m1.abortController.signal.aborted).toBe(true);
    expect(m1.abortController.signal.reason).toBe("timeout");
    d1.clear();

    const t1 = Date.now();
    const m2 = {
      phase: "streaming_output", stallThresholdMs: 100, activeToolCalls: 0, activeBackgroundJobs: 0,
      lastProgressAt: t1, outputChars: 0, abortController: new AbortController(),
    } as unknown as ManagedTask;
    const d2 = createExecutionDeadline({ managed: m2, baseTimeoutMs: 100, explicitTimeout: true, hardCapMs: 100 });
    d2.startExecution(t1);
    vi.advanceTimersByTime(60);
    d2.startExecution(t1 + 60);
    vi.advanceTimersByTime(30);
    expect(m2.abortController.signal.aborted).toBe(false);
    vi.advanceTimersByTime(15);
    expect(m2.abortController.signal.aborted).toBe(true);
    d2.clear();
  });

  it("E3-02 degrades post-completion context/diff failures to SSE evidence without failing a succeeded turn", async () => {
    const dataDir = makeTmp("aom-w3-e302-data-");
    const workDir = makeTmp("aom-w3-e302-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_e302", workDir);
    const client = {
      subscribeEvents: bus.subscribeEvents,
      waitEventStreamReady: async () => true,
      promptSession: async () => {
        setTimeout(() => {
          bus.emit({ type: "session.skill.activated", sessionID: managed.sessionId, data: { name: "sse-skill" } });
          bus.emit({ type: "session.tool.called", sessionID: managed.sessionId, data: { id: "c_w", tool: "edit", input: { filePath: "src/a.ts" } } });
          bus.emit({ type: "session.tool.completed", sessionID: managed.sessionId, data: { id: "c_w", tool: "edit", status: "completed", input: { filePath: "src/a.ts" } } });
          bus.emit({ type: "session.tool.called", sessionID: managed.sessionId, data: { id: "c_sh", tool: "shell", input: { command: "npm test" } } });
          bus.emit({ type: "session.tool.completed", sessionID: managed.sessionId, data: { id: "c_sh", tool: "shell", status: "completed", metadata: { exitCode: 0 } } });
          bus.emit({ type: "session.execution.succeeded", sessionID: managed.sessionId });
        }, 5);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => { throw new Error("post-completion context timeout"); },
      getSessionDiff: async () => { throw new Error("post-completion diff timeout"); },
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;
    const state = makeState(dataDir, client, managed);
    const result = await runSessionTurn(state, {
      client, managed, sessionId: managed.sessionId!, execDir: workDir, promptText: "work",
      sendPrompt: true, resolvedRole: "coder", baseRole: "coder", modelStr: "mock/m1",
      fallbackUsed: false, skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: ["**/*"],
      writeScope: ["src/a.ts"], maxOutputChars: 2000, logPath: state.runLogs.getLogPath(managed.taskId),
      warnings: [], queueMs: 0, execStartMs: Date.now(),
    });
    expect(result.status).not.toBe("failed");
    expect(result.status).toBe("completed");
    expect(result.filesChanged).toContain("src/a.ts");
    expect(result.skillsUsed).toContain("sse-skill");
    expect(result.structured?.verification?.verifiedCommands?.some((c) => c.command === "npm test")).toBe(true);
  });

  it("E3-03 gives SSE a bounded macrotask grace before latching waitSession success", async () => {
    const dataDir = makeTmp("aom-w3-e303-data-");
    const workDir = makeTmp("aom-w3-e303-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_e303", workDir);
    const client = {
      subscribeEvents: bus.subscribeEvents,
      waitEventStreamReady: async () => true,
      promptSession: async () => {
        setTimeout(() => {
          bus.emit({ type: "session.execution.failed", sessionID: managed.sessionId, data: { error: "upstream boom" } });
        }, 10);
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "should not mask failure" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;
    const state = makeState(dataDir, client, managed);
    await expect(runSessionTurn(state, {
      client, managed, sessionId: managed.sessionId!, execDir: workDir, promptText: "work",
      sendPrompt: true, resolvedRole: "coder", baseRole: "coder", modelStr: "mock/m1",
      fallbackUsed: false, skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: ["**/*"],
      writeScope: ["src/a.ts"], maxOutputChars: 1000, logPath: state.runLogs.getLogPath(managed.taskId),
      warnings: [], queueMs: 0, execStartMs: Date.now(),
    })).rejects.toThrow(/upstream boom/);
  });

  it("E3-04 preserves prior evidence through resume commit/pre-dispatch failure and crash fallback", async () => {
    const dataDir = makeTmp("aom-w3-e304-data-");
    const workDir = makeTmp("aom-w3-e304-work-");
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
    const config = loadEffectiveConfig({ dataDir, cwd: workDir, strictUserPolicy: true });
    const roleCfg = getEffectiveRoleConfig(config, "coder");
    const permissions = compileRolePermissions(roleCfg.baseRole, {
      allowedWriteGlobs: roleCfg.allowedWriteGlobs, allowedShellPatterns: roleCfg.allowedShellPatterns,
      extraMcpAllows: roleCfg.extraMcpAllows, writeScope: ["src/a.ts"],
    });
    const permissionHash = computePermissionHash(
      permissions, config.strictModelPolicy, [roleCfg.model, ...roleCfg.fallbacks],
      { allowAdHocModelOverride: config.allowAdHocModelOverride, agent: roleCfg.agent ?? null },
    );
    const runLogs = new RunLogStore(dataDir);
    const oldTokens = { input: 11, output: 7, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 18 };
    const oldResult: TaskResult = {
      taskId: "tsk_e304", sessionId: "ses_old", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: roleCfg.model, fallbackUsed: false, durationMs: 1234, skillsInjected: [], summary: "PRIOR SUMMARY",
      truncated: false, logPath: runLogs.getLogPath("tsk_e304"), toolCount: 2, tokens: oldTokens, costUsd: 0.02,
      filesChanged: ["src/prior.ts"], warnings: [],
    };
    const task: ManagedTask = {
      taskId: "tsk_e304", role: "coder", baseRole: "coder", cwd: workDir, writeScopeRecorded: true,
      writeScope: ["src/a.ts"], modelUsed: roleCfg.model, permissionHash, stallThresholdMs: 60_000,
      status: "completed", phase: "completed", turnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
      startedAt: Date.now() - 5000, finishedAt: Date.now() - 4000, lastEventAt: Date.now() - 4000,
      lastProgressAt: Date.now() - 4000, toolCount: 2, recentBreadcrumbs: [], abortController: new AbortController(),
      promise: Promise.resolve(oldResult), result: oldResult, sessionId: "ses_old",
      sourceRevision: "rev_prior", fileFingerprints: { "src/prior.ts": "fp_prior" },
      attempts: [{ seq: 0, model: roleCfg.model, status: "completed", durationMs: 1234 }],
    };
    let promptCalls = 0;
    const client = {
      updateSession: async () => undefined,
      createSession: async () => ({ id: "ses_rotated_e304" }),
      putSessionInstruction: async () => undefined,
      listSkills: async () => [],
      listActiveSessions: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      subscribeEvents: () => () => undefined,
      waitEventStreamReady: async () => true,
      promptSession: async () => { promptCalls++; return {}; },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;
    const state = makeState(dataDir, client, task, {
      runLogs,
      models: {
        listModels: async (): Promise<ModelInfo[]> => [],
        resolveModelChain: async () => ({
          selected: { providerID: "mock", modelID: "m1" }, candidates: [{ providerID: "mock", modelID: "m1" }], warnings: [],
        }),
        invalidate: () => undefined,
      } as unknown as RunnerState["models"],
    });
    state.fileLocks.quarantine(workDir, [workDir]);
    await steerTask(state, task.taskId, "Continue", "steer");
    const result = await task.promise;
    expect(promptCalls).toBe(0);
    expect(result.status).toBe("failed");
    expect(result.filesChanged).toEqual(["src/prior.ts"]);
    expect(result.tokens.total).toBe(18);
    expect(result.summary).toContain("PRIOR SUMMARY");
    expect(task.sourceRevision).toBe("rev_prior");
    expect(task.fileFingerprints).toEqual({ "src/prior.ts": "fp_prior" });
  });

  it("E3-05 restores persisted boundaryViolation, fallbackReason, and errorCategory", () => {
    const workDir = makeTmp("aom-w3-e305-work-");
    const state = { instanceId: "inst-e305", dataDir: workDir, runLogs: { getLogPath: () => "/tmp/t.jsonl" } } as unknown as RunnerState;
    const managed = makeManaged("tsk_e305", workDir, { status: "failed", phase: "failed" });
    const result: TaskResult = {
      taskId: "tsk_e305", role: "coder", baseRole: "coder", status: "failed", modelUsed: "mock/m1",
      fallbackUsed: true, fallbackReason: "Primary returned 429", durationMs: 10, skillsInjected: [],
      summary: "x", truncated: false, logPath: "/tmp/t.jsonl", toolCount: 0, tokens: emptyTokens(),
      costUsd: 0, filesChanged: [], warnings: [], error: "raw error", errorCategory: "rate_limit",
      boundaryViolation: true,
    };
    const rec = buildPersistedRecord(state, managed, result, workDir);
    const rebuilt = buildReconstructedResult(rec, "coder", "failed", "raw error");
    expect(rebuilt.fallbackReason).toBe("Primary returned 429");
    expect(rebuilt.boundaryViolation).toBe(true);
    expect(rebuilt.errorCategory).toBe("rate_limit");
    const { errorCategory: _omit, ...recNoCat } = rec;
    const rebuiltFallback = buildReconstructedResult(recNoCat, "coder", "failed", "HTTP 429 rate limit");
    expect(rebuiltFallback.errorCategory).toBe("rate_limit");
  });

  it("E3-06 tracks ID-less tool active counts with ID'd tools and filters empty/terminal job events", () => {
    const dataDir = makeTmp("aom-w3-e306-data-");
    const workDir = makeTmp("aom-w3-e306-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_e306", workDir);
    const client = { subscribeEvents: bus.subscribeEvents } as unknown as OpenCodeClient;
    const state = makeState(dataDir, client, managed);
    const tracker = subscribeTurnEvents(state, {
      client, managed, sessionId: managed.sessionId!, baseRole: "coder", execDir: workDir,
      waitAbort: new AbortController(), warnings: [],
    });
    // ID + ID-less active tool accounting
    bus.emit({ type: "session.tool.started", sessionID: managed.sessionId, data: { id: "c1", tool: "read" } });
    bus.emit({ type: "session.tool.started", sessionID: managed.sessionId, data: { tool: "read" } });
    expect(managed.activeToolCalls).toBe(2);
    bus.emit({ type: "session.tool.completed", sessionID: managed.sessionId, data: { tool: "read", status: "completed" } });
    expect(managed.activeToolCalls).toBe(1);
    bus.emit({ type: "session.tool.completed", sessionID: managed.sessionId, data: { id: "c1", tool: "read", status: "completed" } });
    expect(managed.activeToolCalls).toBe(0);

    // Terminal job statuses include success/succeeded/done/timed_out
    for (const terminal of ["success", "succeeded", "done", "timed_out"]) {
      const jobId = `job_${terminal}`;
      bus.emit({ type: "experimental.job.updated", sessionID: managed.sessionId, data: { jobID: jobId, status: "running" } });
      expect(managed.activeBackgroundJobs).toBe(1);
      bus.emit({ type: "experimental.job.updated", sessionID: managed.sessionId, data: { jobID: jobId, status: terminal } });
      expect(managed.activeBackgroundJobs).toBe(0);
    }
    managed.lastProgressAt = 12345;
    bus.emit({ type: "experimental.job.updated", sessionID: managed.sessionId, data: { jobID: "j_missing_status", status: "" } });
    bus.emit({ type: "experimental.job.updated", sessionID: managed.sessionId, data: { status: "running" } });
    expect(managed.lastProgressAt).toBe(12345);
    expect(managed.activeBackgroundJobs).toBe(0);
    tracker.cleanup();
  });

  it("E3-08 clones attempts array and records in terminal failure results", () => {
    const attempts: Array<{ seq: number; model: string; status: string; durationMs: number }> = [
      { seq: 0, model: "mock/m1", status: "failed", durationMs: 5 },
    ];
    const { result } = buildTerminalFailureResult({
      taskId: "tsk_e308", sessionId: "ses_e308", role: "coder", baseRole: "coder", modelUsed: "mock/m1",
      fallbackUsed: false, startedAt: Date.now(), timeoutMs: 1000, signal: new AbortController().signal,
      err: new Error("boom"), logPath: "/tmp/x.jsonl", toolCount: 0, tokens: emptyTokens(), costUsd: 0,
      filesChanged: [], warnings: [], attempts: attempts as never,
    });
    const withAttempts = result as TaskResult & { attempts?: Array<{ status: string }> };
    expect(withAttempts.attempts).toEqual(attempts);
    expect(withAttempts.attempts).not.toBe(attempts);
    expect(withAttempts.attempts?.[0]).not.toBe(attempts[0]);
    attempts.push({ seq: 1, model: "mock/m2", status: "failed", durationMs: 1 });
    attempts[0].status = "completed";
    expect(withAttempts.attempts).toHaveLength(1);
    expect(withAttempts.attempts?.[0]?.status).toBe("failed");
  });
});
