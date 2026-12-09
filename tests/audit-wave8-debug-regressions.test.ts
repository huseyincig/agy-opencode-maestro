import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRoleConfigPatch, ensureUserConfigFile } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator, type GoAccountUsage, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import { extractApiKey, isExplicitGoQuotaError } from "../src/opencode/go-quota-helpers.js";
import { parseIndexRecords } from "../src/run-log-lock.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import { cancelAll } from "../src/runner/session-control.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import { toSnapshot } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { extractNeedsInputQuestion, parseVerifierSummary } from "../src/structured.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "aom-w8-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const healthyUsage = (): GoAccountUsage => ({
  rolling: { status: "ok", percent: 15, resetsAt: "2026-12-09T18:00:00Z" },
  weekly: { status: "ok", percent: 10, resetsAt: "2026-12-14T00:00:00Z" },
  monthly: { status: "ok", percent: 20, resetsAt: "2027-01-01T00:00:00Z" },
});

describe("wave 8 live debug scan regressions", () => {
  it("1. generic HTTP 429 JSON error with code+retryAfterMs does not rotate a healthy Go account", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "rate_limit_exceeded", retryAfterMs: 1000, message: "upstream busy" } },
          { status: 429 },
        ),
      ),
    );
    const httpClient = new OpenCodeClient({ baseUrl: "http://fixture.invalid" });
    let err: unknown;
    try {
      await httpClient.info();
    } catch (caught) {
      err = caught;
    } finally {
      httpClient.close();
    }
    const creds: OpenCodeCredentialEntry[] = [
      { id: "a", active: true, integrationID: "opencode", label: "A", value: { key: "k-a" } },
      { id: "b", active: false, integrationID: "opencode", label: "B", value: { key: "k-b" } },
    ];
    const activated: string[] = [];
    const rotator = new OpenCodeGoQuotaRotator({ fetchUsage: async () => healthyUsage() });
    const dec = await rotator.handleRateLimitError(
      {
        listCredentials: async () => creds.map((c) => ({ ...c })),
        activateCredential: async (id) => {
          activated.push(id);
        },
      },
      err,
    );
    expect(dec.action).toBe("model_fallback");
    expect(dec.rotated).toBe(false);
    expect(activated).toEqual([]);
  });

  it("2. preserves earlier retry attempt nonzero verified command when a later attempt fails", async () => {
    const dataDir = makeTmp("aom-w8-retry-");
    const workDir = makeTmp("aom-w8-retry-ws-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.roles.coder.model = "p1/m1";
    raw.roles.coder.fallbacks = ["p2/m2"];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    let attempt = 0;
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "p1/m1", providerID: "p1", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "p2/m2", providerID: "p2", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => [],
      createSession: async () => ({ id: `ses_retry_${++attempt}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        const cur = attempt;
        setTimeout(() => {
          for (const fn of listeners) {
            fn({
              type: "session.tool.completed",
              sessionID: sid,
              data: { id: `call_${cur}`, tool: "shell", input: { command: "npm test" }, metadata: { exit: cur === 1 ? 1 : 0 } },
            });
            fn({ type: "session.idle", sessionID: sid });
          }
        }, 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => {
        if (sid === "ses_retry_1") {
          return [{ info: { role: "assistant", error: "HTTP 429 rate limit exceeded" }, parts: [] }];
        }
        return [{ info: { role: "assistant", error: "fatal non-retryable boom" }, parts: [] }];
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
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });
    const res = await runner.runSync({ role: "coder", prompt: "fix", cwd: workDir }, { mcpRoots: [workDir] });
    expect(res.status).toBe("failed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(res.structured?.verification?.verifiedCommands?.some((c) => c.exitCode === 1)).toBe(true);
  });

  it("3. releaseGroupHold keeps batch group open while an extra enrolled member is still active", () => {
    const dataDir = makeTmp("aom-w8-grp-");
    const ws = makeTmp("aom-w8-grp-ws-");
    const store = new CollaborationStore(dataDir, "inst-1");
    const active = new Set<string>(["tsk_batch", "tsk_extra"]);
    const isTaskActive = (id: string) => active.has(id);
    const created = store.createGroup({ workspaceRoot: ws, ownerInstanceId: "inst-1", kind: "batch" });
    const releaseHold = store.acquireGroupHold(created.groupId, isTaskActive);
    store.enrollTask(created.groupId, "tsk_batch", ws, [ws]);
    store.enrollTask(created.groupId, "tsk_extra", ws, [ws]);

    active.delete("tsk_batch");
    store.onTaskTerminal("tsk_batch", isTaskActive);
    releaseHold();
    expect(
      store.listAuthorizedGroups({ ownerInstanceId: "inst-1", workspaceRoots: [ws], includeClosed: true })[0]?.status,
    ).toBe("active");

    active.delete("tsk_extra");
    store.onTaskTerminal("tsk_extra", isTaskActive);
    expect(
      store.listAuthorizedGroups({ ownerInstanceId: "inst-1", workspaceRoots: [ws], includeClosed: true })[0]?.status,
    ).toBe("closed");
  });

  it("4. rejects malformed optional string fields in strict index decode and never breaks non-strict saves", () => {
    const dataDir = makeTmp("aom-w8-log-");
    const bad = {
      taskId: "tsk_badq",
      role: "explorer",
      baseRole: "explorer",
      cwd: dataDir,
      modelUsed: "mock/m1",
      status: "needs_input",
      startedAt: 1,
      durationMs: 1,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "ok",
      logPath: path.join(dataDir, "tsk_badq.jsonl"),
      pendingQuestion: { text: "not a string" },
    };
    expect(() => parseIndexRecords(JSON.stringify([bad]), true, path.join(dataDir, "index.json"))).toThrow(/malformed/i);

    const store = new RunLogStore(dataDir);
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "runs", "index.json"), JSON.stringify([bad]), "utf8");
    // Non-strict load drops malformed record cleanly instead of passing a non-string pendingQuestion into redactText.
    expect(store.loadIndex()).toEqual([]);
    // Clean index accepts valid records normally and sanitizeRecord guards non-string pendingQuestion/error defensively.
    fs.writeFileSync(path.join(dataDir, "runs", "index.json"), "[]", "utf8");
    store.saveTaskRecord({
      taskId: "tsk_good",
      role: "explorer",
      baseRole: "explorer",
      cwd: dataDir,
      modelUsed: "mock/m1",
      status: "completed",
      startedAt: 2,
      durationMs: 1,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "saved",
      logPath: path.join(dataDir, "tsk_good.jsonl"),
      pendingQuestion: { bad: true } as unknown as string,
    });
    expect(store.loadIndex().some((r) => r.taskId === "tsk_good")).toBe(true);
  });

  it("5. resumed turn triggers task-map pruning and collaboration terminal bookkeeping", async () => {
    const dataDir = makeTmp("aom-w8-resume-");
    const workDir = makeTmp("aom-w8-resume-ws-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.roles.explorer.model = "mock/m1";
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => [],
      createSession: async () => ({ id: "ses_res_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        setTimeout(() => {
          for (const fn of listeners) fn({ type: "session.idle", sessionID: sid });
        }, 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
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
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });
    const grp = runner.createCollaborationGroup({ workspaceRoot: workDir, kind: "batch" });
    const hold = runner.acquireCollaborationGroupHold(grp.groupId);
    const launched = await runner.startAsync(
      { role: "explorer", prompt: "first", cwd: workDir, collaborationGroupId: grp.groupId },
      { mcpRoots: [workDir] },
    );
    await runner.waitTasks([launched.taskId], { timeoutMs: 3000 });
    await runner.steerTask(launched.taskId, "follow-up", "steer", 3000, [workDir]);
    hold();
    await runner.waitTasks([launched.taskId], { timeoutMs: 3000 });
    const status = runner.getTeamGroupStatus(grp.groupId, { workspaceRoots: [workDir] });
    expect(status.state).toBe("closed");
  });

  it("6. mode=init rejects pre-existing malformed variant before writing config", () => {
    const dataDir = makeTmp("aom-w8-init-");
    const file = path.join(dataDir, "config.json");
    const initial = JSON.stringify({ roles: { explorer: { model: "mock/m1", variant: "bad variant" } } });
    fs.writeFileSync(file, initial, "utf8");
    expect(() =>
      applyRoleConfigPatch({ dataDir, scope: "user", mode: "init", patch: {}, caller: "mcp" }),
    ).toThrow(/invalid model variant/i);
    expect(fs.readFileSync(file, "utf8")).toBe(initial);
  });

  it("7. initial turn live snapshot preserves real queueMs from startedAt", async () => {
    const dataDir = makeTmp("aom-w8-qms-");
    const cwd = makeTmp("aom-w8-qms-ws-");
    const startedAt = Date.now() - 2500;
    const execStartMs = Date.now();
    const client = {
      subscribeEvents: () => () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      listActiveSessions: async () => [],
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;
    const t: ManagedTask = {
      taskId: "tsk_qms", role: "explorer", baseRole: "explorer", cwd, writeScopeRecorded: true,
      sessionId: "ses_qms", modelUsed: "mock/m1", stallThresholdMs: 60_000, status: "running", phase: "running",
      turnGeneration: 1, confirmedTouchedPaths: new Set(), startedAt, lastEventAt: execStartMs, toolCount: 0,
      recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve({} as TaskResult),
    };
    const cooldowns = new ProviderCooldownTracker();
    const state = {
      instanceId: "w8", dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined },
      semaphore: new AsyncSemaphore(2), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
      fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set(),
      tasks: new Map([[t.taskId, t]]), hydratedInFlightSessions: [], reconcilePromise: null, maxRetainedTasks: 50,
    } as unknown as RunnerState;
    await runSessionTurn(state, {
      client, managed: t, sessionId: "ses_qms", execDir: cwd, promptText: "work", sendPrompt: true,
      resolvedRole: "explorer", baseRole: "explorer", modelStr: "mock/m1", fallbackUsed: false,
      skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: [], maxOutputChars: 1000,
      logPath: "", warnings: [], queueMs: 2500, execStartMs,
    });
    expect(toSnapshot(t).queueMs).toBeGreaterThanOrEqual(2450);
  });

  it("8. ignores trivial placeholder [NEEDS_INPUT]: None. while keeping real questions", () => {
    expect(extractNeedsInputQuestion("Report complete.\n\n[NEEDS_INPUT]: None.")).toBeUndefined();
    expect(extractNeedsInputQuestion("Report complete.\n[NEEDS_INPUT]: N/A")).toBeUndefined();
    expect(extractNeedsInputQuestion("Report complete.\n[NEEDS_INPUT]: Pick option A or B?")).toBe(
      "Pick option A or B?",
    );
  });

  it("9. parseVerifierSummary flags Test Suites/Test Files failures even when Tests line passes", () => {
    const v = parseVerifierSummary("Test Suites: 1 failed, 1 total\nTests: 5 passed, 5 total\n");
    expect(v?.ok).toBe(false);
    expect(v?.passed).toBe(5);
  });

  it("10. cancelAll cancels and archives tasks waiting in needs_input state", async () => {
    const dataDir = makeTmp("aom-w8-cancelall-");
    const cwd = makeTmp("aom-w8-cancelall-ws-");
    const archived: string[] = [];
    const client = {
      updateSession: async (id: string, body: { archived?: boolean }) => {
        if (body.archived) archived.push(id);
      },
      interruptSession: async () => ({ interrupted: true }),
      listActiveSessions: async () => [],
    } as unknown as OpenCodeClient;
    const t: ManagedTask = {
      taskId: "tsk_ni", role: "explorer", baseRole: "explorer", cwd, writeScopeRecorded: true,
      sessionId: "ses_ni", modelUsed: "mock/m1", stallThresholdMs: 60_000, status: "needs_input",
      phase: "needs_input", pendingQuestion: "Need answer?", confirmedSessionTerminal: true,
      turnGeneration: 1, confirmedTouchedPaths: new Set(), startedAt: Date.now(), lastEventAt: Date.now(),
      toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(),
      promise: Promise.resolve({} as TaskResult),
    };
    const cooldowns = new ProviderCooldownTracker();
    const state = {
      instanceId: "w8", dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined },
      semaphore: new AsyncSemaphore(2), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
      fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set(),
      tasks: new Map([[t.taskId, t]]), hydratedInFlightSessions: [], reconcilePromise: null, maxRetainedTasks: 50,
    } as unknown as RunnerState;
    await cancelAll(state);
    expect(t.status).toBe("cancelled");
    expect(archived).toEqual(["ses_ni"]);
  });

  it("11. descriptive quotaMeta.message mentioning model preserves explicit detection and extractApiKey falls back past empty key", () => {
    expect(
      isExplicitGoQuotaError(
        Object.assign(new Error("429"), { quotaMeta: { message: "Go account model quota exhausted", retryAfterMs: 60_000 } }),
      ),
    ).toEqual({ explicit: true, retryAfterMs: 60_000 });
    expect(
      extractApiKey({ id: "c1", integrationID: "opencode", label: "Go", active: true, value: { key: "", apiKey: "oc_real" } }),
    ).toBe("oc_real");
  });
});
