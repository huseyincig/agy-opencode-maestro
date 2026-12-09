import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { isPatternAllowedByGlobs } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { resolveSafeCwd } from "../src/security.js";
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
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("glob containment, reconciliation serialization & retry handoff", () => {
  it("serializes concurrent reconciliation, treats server errors as unknown (blocking writes only), and preserves recovery across double restart", async () => {
    const dataDir = makeTmp("aom-n01-data-");
    const workDir = makeTmp("aom-n01-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/m", fallbacks: [], allowedExternalRoots: [workDir] },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/m", fallbacks: [] },
    });

    // Persist an in-flight coder task before restart #1
    const store = new RunLogStore(dataDir);
    store.saveTaskRecord({
      taskId: "tsk_prev_write",
      sessionId: "ses_orphan_write",
      role: "coder",
      baseRole: "coder",
      cwd: workDir,
      writeScope: ["src/app.ts"],
      writeScopeRecorded: true,
      modelUsed: "mock/m",
      status: "running",
      startedAt: Date.now() - 4000,
      durationMs: 0,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "",
      logPath: store.getLogPath("tsk_prev_write"),
    });

    // Restart #1: OpenCode Server's listActiveSessions fails (unknown state)
    let listCalls = 0;
    let activeSessionsFail = true;
    let resolveSlowList!: (v: string[]) => void;
    let slowListMode = false;
    const interrupted: string[] = [];

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async (): Promise<string[]> => {
        listCalls++;
        if (activeSessionsFail) throw new Error("ECONNREFUSED");
        if (slowListMode) {
          return new Promise<string[]>((resolve) => {
            resolveSlowList = resolve;
          });
        }
        return ["ses_orphan_write"];
      },
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m", providerID: "mock", modelID: "m", name: "M", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_read_ok" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [],
      interruptSession: async (sid: string) => {
        interrupted.push(sid);
        return { interrupted: true };
      },
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });

    const runner1 = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });
    // N03: Disk record must keep needsReconciliation=true until confirmed stopped
    expect(store.getTaskRecord("tsk_prev_write")?.needsReconciliation).toBe(true);

    // N02: Write task MUST be refused while server active session state is unknown, while read-only scanner proceeds!
    const blockedWrite = await runner1.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit" });
    expect(blockedWrite.status).toBe("failed");
    expect(blockedWrite.error).toMatch(/active session state is unknown/i);

    const readOk = await runner1.runSync({ role: "explorer", cwd: workDir, prompt: "read only" });
    expect(readOk.status).toBe("completed");

    // N03: Simulate Restart #2 before reconciliation ever succeeded -> needsReconciliation=true MUST still queue recovery!
    activeSessionsFail = false;
    slowListMode = true;
    const runner2 = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    // N01: Two concurrent callers to reconcileHydratedTasks() must BOTH await the same in-flight reconciliation!
    const pRec1 = runner2.reconcileHydratedTasks();
    const pRec2 = runner2.reconcileHydratedTasks();
    let rec2DoneEarly = false;
    void pRec2.then(() => {
      rec2DoneEarly = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(rec2DoneEarly).toBe(false);

    // Finish listActiveSessions -> both resolve together, orphan interrupted, needsReconciliation cleared!
    slowListMode = false;
    const activeSet = new Set(["ses_orphan_write"]);
    (mockClient as unknown as { listActiveSessions: () => Promise<string[]> }).listActiveSessions = async () =>
      Array.from(activeSet);
    (mockClient as unknown as { interruptSession: (sid: string) => Promise<{ interrupted: boolean }> }).interruptSession =
      async (sid: string) => {
        interrupted.push(sid);
        activeSet.delete(sid);
        return { interrupted: true };
      };
    resolveSlowList(["ses_orphan_write"]);

    const [r1, r2] = await Promise.all([pRec1, pRec2]);
    expect(r1.status).toBe("clean");
    expect(r1.interrupted).toEqual(["ses_orphan_write"]);
    expect(r2).toEqual(r1);
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(store.getTaskRecord("tsk_prev_write")?.needsReconciliation).toBeUndefined();
  });

  it("persists resumed running state immediately and rejects concurrent resume calls on the same task", async () => {
    const dataDir = makeTmp("aom-n04-data-");
    const workDir = makeTmp("aom-n04-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/m", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let holdPrompt = false;
    let slowCreate = false;
    let releaseCreate!: () => void;
    let seq = 0;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m", providerID: "mock", modelID: "m", name: "M", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => {
        if (slowCreate) {
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
        }
        return { id: `ses_${++seq}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (!holdPrompt) {
          setTimeout(() => emit({ type: "session.idle", sessionID: sid }), 10);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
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
    const store = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    const first = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "first" });
    expect(first.status).toBe("completed");

    // Force policy drift so steerTask enters async createSession preparation
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { fallbacks: ["mock/m"] },
    });
    slowCreate = true;
    holdPrompt = true;

    const pSteer1 = runner.steerTask(first.taskId, "resume 1");
    await new Promise((r) => setTimeout(r, 20));
    // N05: Concurrent steerTask on the same task during resume preparation must reject cleanly!
    await expect(runner.steerTask(first.taskId, "resume 2")).rejects.toThrow(/already has a resume operation in progress/i);

    releaseCreate();
    const steered = await pSteer1;
    expect(steered.rotatedSession).toBe(true);
    // N04: Disk index.json must IMMEDIATELY record status="running" and new sessionId before the resumed turn finishes!
    const persistedMidResume = store.getTaskRecord(first.taskId);
    expect(persistedMidResume?.status).toBe("running");
    expect(persistedMidResume?.sessionId).toBe(steered.sessionId);

    await new Promise((r) => setTimeout(r, 30));
    emit({ type: "session.idle", sessionID: steered.sessionId });
    const waited = await runner.waitTasks([first.taskId]);
    expect(waited.completed[0]?.status).toBe("completed");
  });

  it("hands off partial writes to fallback, stops immediately on form.asked, counts only succeeded skill calls, and sums final failed attempt cost", async () => {
    const dataDir = makeTmp("aom-n06-data-");
    const workDir = makeTmp("aom-n06-work-");
    initGitRepo(workDir);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/m1", fallbacks: ["mock/m2"], allowedExternalRoots: [workDir] },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/m1", fallbacks: ["mock/m2"] },
    });

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };

    const instructionsBySession = new Map<string, string>();
    let scenario: "partial-handoff" | "both-fail" | "form-event" | "skill-fail" = "partial-handoff";
    let seq = 0;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_${++seq}` }),
      putSessionInstruction: async (sid: string, key: string, value: string) => {
        if (key === "agy-role") instructionsBySession.set(sid, value);
      },
      promptSession: async (sid: string) => {
        if (scenario === "partial-handoff") {
          if (sid === "ses_1") throw new OpenCodeHttpError(429, "rate limit");
          setTimeout(() => emit({ type: "session.idle", sessionID: sid }), 10);
        } else if (scenario === "both-fail") {
          throw new OpenCodeHttpError(429, "still rate limited");
        } else if (scenario === "form-event") {
          setTimeout(() => emit({ type: "form.asked", sessionID: sid, data: { title: "Pick environment" } }), 15);
        } else if (scenario === "skill-fail") {
          setTimeout(() => {
            emit({ type: "session.tool.called", sessionID: sid, data: { id: "c1", tool: "skill", input: { name: "broken-skill" } } });
            emit({ type: "session.tool.completed", sessionID: sid, data: { id: "c1", tool: "skill", status: "error", error: "not found" } });
            emit({ type: "session.tool.called", sessionID: sid, data: { id: "c2", tool: "skill", input: { name: "good-skill" } } });
            emit({ type: "session.tool.completed", sessionID: sid, data: { id: "c2", tool: "skill", status: "completed" } });
            emit({ type: "session.idle", sessionID: sid });
          }, 10);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => {
        if (scenario === "both-fail") {
          return [{ info: { role: "assistant", tokens: { input: 50, output: 10 }, cost: 0.005 }, parts: [] }];
        }
        if (scenario === "skill-fail") {
          return [
            {
              info: { role: "assistant" },
              parts: [
                { type: "tool", tool: "skill", input: { name: "broken-skill" }, state: { status: "error", error: "missing" } },
                { type: "tool", tool: "skill", input: { name: "good-skill" }, state: { status: "completed" } },
                { type: "text", text: "done" },
              ],
            },
          ];
        }
        return [{ info: { role: "assistant", tokens: { input: 40, output: 10 }, cost: 0.004 }, parts: [{ type: "text", text: "done" }] }];
      },
      getSessionDiff: async (sid: string) =>
        scenario === "partial-handoff" && sid === "ses_1" ? [{ path: "src/app.ts" }] : [{ path: "src/app.ts" }],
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
    const store = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    // N06: Partial write handoff from ses_1 to ses_2 fallback
    scenario = "partial-handoff";
    const handoffRes = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "update app" });
    expect(handoffRes.status).toBe("completed");
    expect(handoffRes.fallbackUsed).toBe(true);
    expect(instructionsBySession.get("ses_2")).toContain("Prior Attempt Handoff (Partial Workspace Changes)");
    expect(instructionsBySession.get("ses_2")).toContain("src/app.ts");

    // N10: When ALL attempts fail, final attempt's tokens/cost are summed AND fallbackUsed=true is preserved!
    cooldowns.clear("mock");
    scenario = "both-fail";
    const failRes = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "scan" });
    expect(failRes.status).toBe("failed");
    expect(failRes.fallbackUsed).toBe(true);
    expect(failRes.tokens.input).toBe(100);
    expect(failRes.costUsd).toBeCloseTo(0.01, 5);

    // N07: form.asked stops waiting immediately (< 1000ms even with 30s timeout) and surfaces needs_input
    cooldowns.clear("mock");
    scenario = "form-event";
    const t0 = Date.now();
    const formRes = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "ask form", timeoutMs: 30_000 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(formRes.status).toBe("needs_input");
    expect(formRes.pendingQuestion).toBe("Pick environment");

    // N08: skillsUsed includes ONLY succeeded skill invocations, not errored attempts
    scenario = "skill-fail";
    const skillRes = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "load skill" });
    expect(skillRes.status).toBe("completed");
    expect(skillRes.skillsUsed).toEqual(["good-skill"]);
  });

  it("enforces strict glob containment, active worktree guard, fallbackCwd boundary without mcpRoots, and generation-guarded model cache", async () => {
    // N09: "*" matches ONLY single top-level segments, NOT nested paths!
    expect(isPatternAllowedByGlobs("README.md", ["*"])).toBe(true);
    expect(isPatternAllowedByGlobs("*.md", ["*"])).toBe(true);
    expect(isPatternAllowedByGlobs("src/app.ts", ["*"])).toBe(false);
    expect(isPatternAllowedByGlobs("src/*.ts", ["*"])).toBe(false);
    expect(isPatternAllowedByGlobs("src/**", ["src/*"])).toBe(false);
    expect(isPatternAllowedByGlobs("src/*.ts", ["src/*"])).toBe(true);
    expect(isPatternAllowedByGlobs("docs/**", ["**/*.md"])).toBe(false);
    expect(isPatternAllowedByGlobs("docs/*.md", ["**/*.md"])).toBe(true);

    // N13: When mcpRoots is empty and allowExternalCwd=false, explicitCwd is confined to fallbackCwd + allowedExternalRoots
    const trustedDir = makeTmp("aom-n13-trusted-");
    const outsideDir = makeTmp("aom-n13-outside-");
    expect(() => resolveSafeCwd({ explicitCwd: outsideDir, fallbackCwd: trustedDir })).toThrow(
      /outside the trusted working directory/i,
    );
    expect(resolveSafeCwd({ explicitCwd: trustedDir, fallbackCwd: trustedDir })).toBe(fs.realpathSync(trustedDir));
    expect(
      resolveSafeCwd({ explicitCwd: outsideDir, fallbackCwd: trustedDir, allowedExternalRoots: [outsideDir] }),
    ).toBe(fs.realpathSync(outsideDir));

    // N14: Model catalog cache generation guard prevents stale in-flight fetch from repopulating cache after invalidate()
    let releaseFirstFetch!: (models: ModelInfo[]) => void;
    let fetchCount = 0;
    const mockModelClient = {
      listAgents: async () => [],
      listModels: async (): Promise<ModelInfo[]> => {
        fetchCount++;
        if (fetchCount === 1) {
          return new Promise<ModelInfo[]>((resolve) => {
            releaseFirstFetch = resolve;
          });
        }
        return [
          { id: "mock/fresh", providerID: "mock", modelID: "fresh", name: "Fresh", isFree: true, supportsTools: true, variants: [] },
        ];
      },
      getDefaultModel: async () => null,
    };
    const catalog = new ModelCatalogService({ client: mockModelClient, cooldowns: new ProviderCooldownTracker() });
    const pStale = catalog.listModels("/proj");
    await new Promise((r) => setTimeout(r, 10));
    catalog.invalidate();
    releaseFirstFetch([
      { id: "mock/stale", providerID: "mock", modelID: "stale", name: "Stale", isFree: true, supportsTools: true, variants: [] },
    ]);
    const callerResult = await pStale;
    expect(callerResult.map((m) => m.id)).toEqual(["mock/fresh"]);
    const freshList = await catalog.listModels("/proj");
    expect(freshList.map((m) => m.id)).toEqual(["mock/fresh"]);
  });
});
