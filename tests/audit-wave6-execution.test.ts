import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { acquireExecutionSlots, AsyncSemaphore } from "../src/runner/admission.js";
import { decideAttemptRecovery, isRateLimitOrQuotaError, parseExitCodeFromUnknown } from "../src/runner/helpers.js";
import type { RunnerState } from "../src/runner/types.js";
import type { ModelInfo, RoleId } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

function prepareConfig(dataDir: string, workDir: string): void {
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    JSON.stringify({ global: { allowedExternalRoots: [workDir] } }),
  );
}

function configureRole(dataDir: string, role: RoleId, model: string, fallbacks: string[]): void {
  applyRoleConfigPatch({ dataDir, scope: "user", role, mode: "replace", patch: { model, fallbacks } });
}

function modelInfo(id: string): ModelInfo {
  const [providerID, modelID] = id.split("/");
  return { id, providerID, modelID, name: id, isFree: true, supportsTools: true, variants: [] };
}

function makeEventBus(): {
  emit: (ev: OpenCodeEvent) => void;
  subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => () => void;
} {
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  return {
    emit: (ev) => {
      for (const l of listeners) l(ev);
    },
    subscribeEvents: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("wave6 execution lifecycle audit regressions", () => {
  it("F27 never raises an existing global or model admission limit from a stale config capture", async () => {
    const makeState = () => ({
      semaphore: new AsyncSemaphore(5),
      workspaceSemaphores: new Map(),
      modelSemaphores: new Map(),
      fileLocks: { resolveLockRoot: () => "/ws" } as never,
    }) as unknown as RunnerState;
    const signal = new AbortController().signal;

    const state = makeState();
    const hold = await acquireExecutionSlots(state, {
      needsWriteLock: false, lockDir: "/ws", writeScope: [], globalLimit: 1, configCapturedAtMs: 2000, signal,
    });
    let staleAcquired = false;
    const stale = acquireExecutionSlots(state, {
      needsWriteLock: false, lockDir: "/ws", writeScope: [], globalLimit: 5, configCapturedAtMs: 1000, signal,
    }).then((release) => {
      staleAcquired = true;
      return release;
    });
    await delay(25);
    expect(staleAcquired).toBe(false);
    hold();
    const staleRelease = await stale;
    expect(staleAcquired).toBe(true);
    staleRelease();

    const state2 = makeState();
    const modelKey = "mock/m1";
    const holdModel = await acquireExecutionSlots(state2, {
      needsWriteLock: false, lockDir: "/ws", writeScope: [], modelBaseKey: modelKey, modelCap: 1,
      configCapturedAtMs: 5000, signal,
    });
    let staleModelAcquired = false;
    const staleModel = acquireExecutionSlots(state2, {
      needsWriteLock: false, lockDir: "/ws", writeScope: [], modelBaseKey: modelKey, modelCap: 3,
      configCapturedAtMs: 4000, signal,
    }).then((release) => {
      staleModelAcquired = true;
      return release;
    });
    await delay(25);
    expect(staleModelAcquired).toBe(false);
    holdModel();
    const staleModelRelease = await staleModel;
    expect(staleModelAcquired).toBe(true);
    staleModelRelease();
  });

  it("F07 unverified Go candidates only warn and apply a model-scoped cooldown", async () => {
    const chosen = { providerID: "opencode-go", modelID: "m1" };
    const reason = "Active account depleted but 1 other account could not be verified; not claiming all accounts are exhausted.";
    const rotator = {
      handleRateLimitError: async () => ({
        action: "model_fallback", rotated: false, unverifiedCandidates: true, reason,
      }),
    } as unknown as OpenCodeGoQuotaRotator;
    const cooldowns = new ProviderCooldownTracker();
    const warnings: string[] = [];

    const res = await decideAttemptRecovery({
      err: new OpenCodeHttpError(429, "rate limit"),
      client: {} as OpenCodeClient,
      cooldowns,
      goQuotaRotator: rotator,
      chosenModel: chosen,
      attempt: 0,
      attemptCandidates: [chosen, { providerID: "mock", modelID: "m2" }],
      goAccountRotations: 0,
      signal: new AbortController().signal,
      warnings,
    });

    expect(res.nextAttempt).toBe(1);
    expect(warnings).toContain(reason);
    expect(cooldowns.isCoolingDown("opencode-go")).toBe(false);
    expect(cooldowns.isModelCoolingDown("opencode-go", "m1")).toBe(true);
    expect(warnings.join(" ")).not.toMatch(/all \d+ opencode go accounts are quota-exhausted/i);
  });

  it("F57 Go account rotation clears only the provider-wide cooldown", async () => {
    const chosen = { providerID: "opencode-go", modelID: "m1" };
    const rotator = {
      handleRateLimitError: async () => ({
        action: "retry_same_model", rotated: true, reason: "Rotated account a -> b.",
      }),
    } as unknown as OpenCodeGoQuotaRotator;
    const cooldowns = new ProviderCooldownTracker();
    cooldowns.markCooldown("opencode-go", 60_000);
    cooldowns.markModelCooldown("opencode-go", "unrelated", 60_000);

    const res = await decideAttemptRecovery({
      err: new OpenCodeHttpError(429, "rate limit"),
      client: {} as OpenCodeClient,
      cooldowns,
      goQuotaRotator: rotator,
      chosenModel: chosen,
      attempt: 0,
      attemptCandidates: [chosen],
      goAccountRotations: 0,
      signal: new AbortController().signal,
      warnings: [],
    });

    expect(res.nextAttempt).toBe(0);
    expect(cooldowns.isCoolingDown("opencode-go")).toBe(false);
    expect(cooldowns.isModelCoolingDown("opencode-go", "unrelated")).toBe(true);
  });

  it("F59 does not classify local disk quota errors as provider rate limits", () => {
    expect(isRateLimitOrQuotaError(Object.assign(new Error("write failed"), { code: "EDQUOT" }))).toBe(false);
    expect(isRateLimitOrQuotaError(Object.assign(new Error("write failed"), { code: "ENOSPC" }))).toBe(false);
    expect(isRateLimitOrQuotaError(new Error("EDQUOT: disk quota exceeded"))).toBe(false);
    expect(isRateLimitOrQuotaError(new Error("ENOSPC: no space left on device"))).toBe(false);
    expect(isRateLimitOrQuotaError({ cause: { code: "EDQUOT" }, message: "fs error" })).toBe(false);
    expect(isRateLimitOrQuotaError(new OpenCodeHttpError(429, "rate limit"))).toBe(true);
    expect(isRateLimitOrQuotaError(new Error("usage limit reached"))).toBe(true);
  });

  it("F60 accepts only finite integer exit codes", () => {
    expect(parseExitCodeFromUnknown(0)).toBe(0);
    expect(parseExitCodeFromUnknown(-2)).toBe(-2);
    expect(parseExitCodeFromUnknown("1")).toBe(1);
    expect(parseExitCodeFromUnknown(0.5)).toBeUndefined();
    expect(parseExitCodeFromUnknown(1.5)).toBeUndefined();
    expect(parseExitCodeFromUnknown("1.5")).toBeUndefined();
    expect(parseExitCodeFromUnknown(Number.NaN)).toBeUndefined();
    expect(parseExitCodeFromUnknown(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("F01 hands off partial writes on same-model attempt-0 recovery and reports same-model retry", async () => {
    const dataDir = makeTmp("aom-w6-f01-data-");
    const workDir = makeTmp("aom-w6-f01-work-");
    initGitRepo(workDir);
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "coder", "opencode-go/m1", ["mock/m2"]);
    const bus = makeEventBus();
    const instructions = new Map<string, string>();
    let sessionSeq = 0;

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("opencode-go/m1"), modelInfo("mock/m2")],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_f01_${++sessionSeq}` }),
      putSessionInstruction: async (sid: string, key: string, value: string) => {
        if (key === "agy-role") instructions.set(sid, value);
      },
      promptSession: async (sid: string) => {
        if (sid === "ses_f01_1") throw new OpenCodeHttpError(429, "rate limit");
        setTimeout(() => bus.emit({ type: "session.idle", sessionID: sid }), 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
      getSessionDiff: async () => [{ path: "src/app.ts" }],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: bus.subscribeEvents,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const rotator = {
      handleRateLimitError: async () => ({
        action: "retry_same_model", rotated: true, reason: "Rotated OpenCode Go account a -> b.",
      }),
    } as unknown as OpenCodeGoQuotaRotator;
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, goQuotaRotator: rotator, runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "update app" });
    expect(res.status).toBe("completed");
    expect(sessionSeq).toBe(2);
    expect(instructions.get("ses_f01_2")).toContain("Prior Attempt Handoff (Partial Workspace Changes)");
    expect(instructions.get("ses_f01_2")).toContain("src/app.ts");
    expect(res.warnings.some((w) => /retrying the same model with preserved partial state/i.test(w))).toBe(true);
    expect(res.warnings.some((w) => /handing off partial state to fallback/i.test(w))).toBe(false);
  });

  it("F05 a detected partial boundary violation never dispatches another retry session", async () => {
    const dataDir = makeTmp("aom-w6-f05-data-");
    const workDir = makeTmp("aom-w6-f05-work-");
    initGitRepo(workDir);
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "coder", "mock/m1", ["mock/m2"]);
    let sessionSeq = 0;

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("mock/m1"), modelInfo("mock/m2")],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_f05_${++sessionSeq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        throw new OpenCodeHttpError(429, "rate limit");
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [{ path: "src/other.ts" }],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit" });
    expect(sessionSeq).toBe(1);
    expect(res.status).toBe("failed");
    expect(res.boundaryViolation).toBe(true);
    expect(res.errorCategory).toBe("boundary_violation");
  });

  it("F06 preserves prior-attempt skills and verified commands on a later successful attempt", async () => {
    const dataDir = makeTmp("aom-w6-f06-data-");
    const workDir = makeTmp("aom-w6-f06-work-");
    initGitRepo(workDir);
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "coder", "mock/m1", ["mock/m2"]);
    const bus = makeEventBus();
    let sessionSeq = 0;

    const partialMessages = [
      {
        info: { role: "assistant", tokens: { input: 10, output: 5 }, cost: 0.001 },
        parts: [
          { type: "tool", tool: "skill", input: { name: "skill-a" }, state: { status: "completed" } },
          {
            type: "tool", tool: "bash", input: { command: "npm test" },
            state: { status: "completed", metadata: { exit: 0 }, output: "ok" },
          },
        ],
      },
    ];

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("mock/m1"), modelInfo("mock/m2")],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_f06_${++sessionSeq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (sid === "ses_f06_1") throw new OpenCodeHttpError(429, "rate limit");
        setTimeout(() => bus.emit({ type: "session.idle", sessionID: sid }), 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) =>
        sid === "ses_f06_1"
          ? partialMessages
          : [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: bus.subscribeEvents,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit" });
    expect(res.status).toBe("completed");
    expect(res.skillsUsed).toContain("skill-a");
    expect(res.structured?.verification?.verifiedCommands?.some((c) => c.command === "npm test")).toBe(true);
  });

  it("F38 a local run-log write failure never strands a task or loses the terminal result", async () => {
    const dataDir = makeTmp("aom-w6-f38-data-");
    const workDir = makeTmp("aom-w6-f38-work-");
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "explorer", "mock/m1", ["mock/m2"]);
    const bus = makeEventBus();

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("mock/m1"), modelInfo("mock/m2")],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_f38_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        setTimeout(() => bus.emit({ type: "session.idle", sessionID: sid }), 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: bus.subscribeEvents,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runLogs = new RunLogStore(dataDir);
    const originalAppend = runLogs.append.bind(runLogs);
    (runLogs as unknown as { append: (taskId: string, entry: { type: string }) => string }).append = (taskId, entry) => {
      // F38 targets startup/finalization diagnostics, not per-turn progress/result entries.
      if (entry.type === "start" || ["completed", "failed", "cancelled", "timed_out", "empty"].includes(entry.type)) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return originalAppend(taskId, entry as never);
    };
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs,
    });

    const res = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "scan" });
    expect(res.status).toBe("completed");
    expect(res.warnings.some((w) => /Run log write failed/i.test(w))).toBe(true);
    expect(runner.getStatus(res.taskId)).toMatchObject({ status: "completed" });
  });

  it("F03 never archives an unconfirmed session during execution finalization", async () => {
    const dataDir = makeTmp("aom-w6-f03-data-");
    const workDir = makeTmp("aom-w6-f03-work-");
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "explorer", "mock/m1", ["mock/m2"]);
    const bus = makeEventBus();
    const archived: string[] = [];
    const interrupted: string[] = [];
    let sessionId: string | undefined;
    let activeSession: string | undefined;

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => (activeSession ? [activeSession] : []),
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("mock/m1"), modelInfo("mock/m2")],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_f03_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        sessionId = sid;
        activeSession = sid;
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async (sid: string) => {
        interrupted.push(sid);
        return { interrupted: true };
      },
      updateSession: async (sid: string, patch: { archived?: boolean }) => {
        if (patch.archived) archived.push(sid);
      },
      replyPermission: async () => undefined,
      subscribeEvents: bus.subscribeEvents,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir),
    });

    const started = await runner.startAsync({ role: "explorer", cwd: workDir, prompt: "watch" });
    await delay(40);
    await runner.cancelTask(started.taskId);
    await runner.waitTasks([started.taskId], { timeoutMs: 5000 });

    expect(sessionId).toBe("ses_f03_1");
    expect(interrupted).toContain("ses_f03_1");
    expect(archived).not.toContain("ses_f03_1");
  });

  it("F02/F66 preserves a worktree for resumable needs_input instead of cleaning it up", async () => {
    const dataDir = makeTmp("aom-w6-f02-data-");
    const workDir = makeTmp("aom-w6-f02-work-");
    initGitRepo(workDir);
    prepareConfig(dataDir, workDir);
    configureRole(dataDir, "coder", "mock/m1", []);
    const bus = makeEventBus();

    const client = {
      listAgents: async () => [], listSkills: async () => [], listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [modelInfo("mock/m1")],
      getDefaultModel: async () => null, createSession: async () => ({ id: "ses_f02_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        setTimeout(() => bus.emit({ type: "form.asked", sessionID: sid, data: { title: "Pick environment" } }), 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [], getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }), updateSession: async () => undefined,
      replyPermission: async () => undefined, subscribeEvents: bus.subscribeEvents,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({
      role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "ask", useWorktree: true,
    });
    expect(res.status).toBe("needs_input");
    expect(res.worktreePath).toBeTruthy();
    expect(fs.existsSync(res.worktreePath!)).toBe(true);
    expect(runner.listWorktrees().some((w) => w.taskId === res.taskId)).toBe(true);
  });
});
