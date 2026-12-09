import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch } from "../src/batch.js";
import { ensureUserConfigFile } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner, type TaskInput, type TaskSnapshot } from "../src/runner.js";
import { awaitDependencies, validateAsyncDependencies } from "../src/runner/dependencies.js";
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

function setupModelsConfig(dataDir: string, maxConcurrency: number): void {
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

function makeManaged(taskId: string, status: TaskStatus, result?: TaskResult): ManagedTask {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd: "/tmp", writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 1000, status, phase: status, turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), startedAt: 1, lastEventAt: 1, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(result ?? makeResult({ taskId, status })), ...(result ? { result } : {}),
  } as ManagedTask;
}

type Outcome = "succeeded" | "failed" | "needs_input" | "verification_failed";

interface HarnessOptions {
  maxConcurrency?: number;
  manualFirstPrompt?: string[];
  textByKey?: Record<string, string>;
}

describe("lightweight async dependencies (P04)", () => {
  function createHarness(dataDir: string, opts: HarnessOptions = {}) {
    setupModelsConfig(dataDir, opts.maxConcurrency ?? 3);
    const manual = new Set(opts.manualFirstPrompt ?? []);
    const textByKey = new Map(Object.entries(opts.textByKey ?? {}));
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
    const sessions: Array<{ sid: string; key: string; title: string }> = [];
    const promptsBySid = new Map<string, number>();
    const instructionsBySid = new Map<string, string[]>();
    const promptedKeys: string[] = [];
    let seq = 0;

    const keyForTitle = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;
    const sessionsForKey = (key: string) => sessions.filter((s) => s.key === key);
    const latestSid = (key: string) => sessionsForKey(key).at(-1)?.sid;
    const release = (key: string, outcome: Outcome = "succeeded") => {
      const sid = latestSid(key);
      if (!sid) throw new Error(`No session created yet for ${key}`);
      if (outcome === "failed") {
        emit({ type: "session.execution.failed", data: { sessionID: sid, error: "dependency worker failed" } });
      } else {
        emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
      }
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
      createSession: async (sessionOpts: { title?: string }) => {
        const title = String(sessionOpts.title ?? "");
        const sid = `ses_dep_${++seq}`;
        sessions.push({ sid, key: keyForTitle(title), title });
        return { id: sid };
      },
      putSessionInstruction: async (sid: string, _key: string, content: string) => {
        const list = instructionsBySid.get(sid) ?? [];
        list.push(content);
        instructionsBySid.set(sid, list);
      },
      promptSession: async (sid: string) => {
        const session = sessions.find((s) => s.sid === sid);
        if (!session) return;
        const count = (promptsBySid.get(sid) ?? 0) + 1;
        promptsBySid.set(sid, count);
        if (count === 1) promptedKeys.push(session.key);
        if (count === 1 && manual.has(session.key)) return;
        setTimeout(() => release(session.key), 5);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => {
        const session = sessions.find((s) => s.sid === sid);
        const count = promptsBySid.get(sid) ?? 0;
        const text = textByKey.get(session?.key ?? "") ?? `Done ${session?.key ?? sid}`;
        return Array.from({ length: count }, (_, idx) => ({
          info: { id: `msg_${sid}_${idx + 1}`, role: "assistant" },
          parts: [{ type: "text", text }],
        }));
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
    return {
      runner, textByKey, promptedKeys, sessionsForKey, release,
      instructionsFor: (key: string) => sessionsForKey(key).flatMap((s) => instructionsBySid.get(s.sid) ?? []),
    };
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function snapshot(runner: TaskRunner, taskId: string): TaskSnapshot {
    return runner.getStatus(taskId) as TaskSnapshot;
  }

  async function start(runner: TaskRunner, input: TaskInput, roots: string[]) {
    return runner.startAsync(input, { mcpRoots: roots });
  }

  it("keeps a successor queued without consuming slots or file locks and launches it with pinned handoff", async () => {
    const dataDir = makeTmp("aom-p04-ok-data-");
    const workDir = makeTmp("aom-p04-ok-work-");
    const h = createHarness(dataDir, {
      maxConcurrency: 2,
      manualFirstPrompt: ["TASK_A"],
      textByKey: { TASK_A: "### Critical\n- `src/a.ts:1` TASK_A_FINDING" },
    });

    const a = await start(h.runner, { role: "architect", prompt: "TASK_A", cwd: workDir }, [workDir]);
    await waitFor(() => h.promptedKeys.includes("TASK_A"));
    const b = await start(h.runner, {
      role: "coder", prompt: "TASK_B", cwd: workDir, writeScope: ["src/shared.ts"], dependsOnTaskIds: [a.taskId],
    }, [workDir]);
    expect(b.status).toBe("queued");
    expect(b.waitingForTaskIds).toEqual([a.taskId]);
    expect(snapshot(h.runner, b.taskId)).toMatchObject({
      status: "queued", waitingForTaskIds: [a.taskId], waitReason: `Waiting for dependencies: ${a.taskId}`,
    });

    // With maxConcurrency=2, A holds one slot. C reuses B's writeScope and must still run immediately:
    // a waiting successor must hold neither an execution slot nor B's file lock.
    const c = await h.runner.runSync(
      { role: "coder", prompt: "TASK_C", cwd: workDir, writeScope: ["src/shared.ts"], timeoutMs: 3000 },
      { mcpRoots: [workDir] },
    );
    expect(c.status).toBe("completed");
    expect(h.promptedKeys).toContain("TASK_C");
    expect(h.sessionsForKey("TASK_B")).toHaveLength(0);
    expect(snapshot(h.runner, a.taskId).result).toBeUndefined();

    h.release("TASK_A");
    const waited = await h.runner.waitTasks([b.taskId], { timeoutMs: 3000 });
    expect(waited.completed[0]?.status).toBe("completed");
    expect(snapshot(h.runner, b.taskId).waitingForTaskIds).toBeUndefined();
    const instructions = h.instructionsFor("TASK_B").join("\n");
    expect(instructions).toContain(`Source task: ${a.taskId}`);
    expect(instructions).toContain("status: completed");
    expect(instructions).toContain("TASK_A_FINDING");
  });

  for (const scenario of ["failed", "cancelled", "timed_out", "needs_input", "verification_failed"] as const) {
    it(`blocks the successor with status=failed when the dependency is ${scenario}`, async () => {
      const dataDir = makeTmp(`aom-p04-${scenario}-data-`);
      const workDir = makeTmp(`aom-p04-${scenario}-work-`);
      const h = createHarness(dataDir, {
        maxConcurrency: 3,
        manualFirstPrompt: ["TASK_A"],
        textByKey:
          scenario === "needs_input"
            ? { TASK_A: "[NEEDS_INPUT]: clarify scope" }
            : scenario === "verification_failed"
              ? { TASK_A: "Test Files 1 failed | 10 passed\nTests 2 failed | 40 passed\nFAIL tests/a.test.ts" }
              : {},
      });
      try {
        const a = await start(h.runner, {
          role: scenario === "verification_failed" ? "coder" : "explorer",
          prompt: "TASK_A", cwd: workDir, ...(scenario === "timed_out" ? { timeoutMs: 80 } : {}),
        }, [workDir]);
        await waitFor(() => h.promptedKeys.includes("TASK_A"));
        const b = await start(h.runner, {
          role: "coder", prompt: "TASK_B", cwd: workDir, writeScope: ["src/b.ts"], dependsOnTaskIds: [a.taskId],
          timeoutMs: 5000,
        }, [workDir]);

        if (scenario === "failed") h.release("TASK_A", "failed");
        else if (scenario === "cancelled") await h.runner.cancelTask(a.taskId);
        else if (scenario === "timed_out") await h.runner.waitTasks([a.taskId], { timeoutMs: 2000 });
        else h.release("TASK_A");

        const waited = await h.runner.waitTasks([b.taskId], { timeoutMs: 3000 });
        const blocked = waited.completed[0];
        expect(blocked?.status).toBe("failed");
        expect(blocked?.error).toContain(a.taskId);
        expect(blocked?.error).toMatch(/did not complete successfully/);
        if (scenario === "needs_input") expect(blocked?.error).toContain("pendingQuestion=true");
        if (scenario === "verification_failed") expect(blocked?.error).toContain("verification.ok=false");
        expect(h.sessionsForKey("TASK_B")).toHaveLength(0);
      } finally {
        await h.runner.cancelAll();
      }
    });
  }

  it("cancels or times out a waiting successor without launching a session or worktree", async () => {
    const dataDir = makeTmp("aom-p04-cancel-data-");
    const workDir = makeTmp("aom-p04-cancel-work-");
    const h = createHarness(dataDir, { maxConcurrency: 3, manualFirstPrompt: ["TASK_A"] });
    try {
      const a = await start(h.runner, { role: "explorer", prompt: "TASK_A", cwd: workDir }, [workDir]);
      await waitFor(() => h.promptedKeys.includes("TASK_A"));

      const b = await start(h.runner, {
        role: "coder", prompt: "TASK_B_CANCEL", cwd: workDir, writeScope: ["src/b.ts"], dependsOnTaskIds: [a.taskId],
      }, [workDir]);
      await waitFor(() => snapshot(h.runner, b.taskId).waitingForTaskIds !== undefined);
      const cancelled = await h.runner.cancelTask(b.taskId);
      expect(cancelled.status).toBe("cancelled");
      const bResult = snapshot(h.runner, b.taskId).result;
      expect(bResult?.status).toBe("cancelled");
      expect(bResult?.error).toContain("cancelled while waiting for dependencies");
      expect(bResult?.worktreePath).toBeUndefined();
      expect(h.sessionsForKey("TASK_B_CANCEL")).toHaveLength(0);

      const t = await start(h.runner, {
        role: "coder", prompt: "TASK_B_TIMEOUT", cwd: workDir, writeScope: ["src/b.ts"],
        dependsOnTaskIds: [a.taskId], timeoutMs: 80,
      }, [workDir]);
      const timed = await h.runner.waitTasks([t.taskId], { timeoutMs: 2000 });
      expect(timed.completed[0]?.status).toBe("timed_out");
      expect(timed.completed[0]?.error).toContain(`while waiting for dependencies [${a.taskId}]`);
      expect(h.sessionsForKey("TASK_B_TIMEOUT")).toHaveLength(0);
      expect(snapshot(h.runner, a.taskId).result).toBeUndefined();
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("pins admitted dependency snapshots so a later producer resume cannot mutate them", async () => {
    const state = {
      tasks: new Map<string, ManagedTask>(),
      liveStatus: { sync: () => undefined },
      runLogs: new RunLogStore(makeTmp("aom-p04-pin-data-")),
    } as unknown as RunnerState;
    const producer = makeManaged("tsk_pin_dep", "completed", makeResult({
      taskId: "tsk_pin_dep", summary: "ORIGINAL_PINNED_SUMMARY",
    }));
    state.tasks.set(producer.taskId, producer);
    const successor = makeManaged("tsk_pin_next", "queued");
    state.tasks.set(successor.taskId, successor);

    const outcome = await awaitDependencies(state, successor, [producer.taskId], {
      budgetMs: 1000, signal: new AbortController().signal,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.sources[0]?.summary).toBe("ORIGINAL_PINNED_SUMMARY");
    producer.result!.summary = "MUTATED_AFTER_ADMISSION";
    expect(outcome.sources[0]?.summary).toBe("ORIGINAL_PINNED_SUMMARY");
    expect(successor.waitingForTaskIds).toBeUndefined();
  });

  it("pins the live handoff text across a producer steer after the successor was admitted", async () => {
    const dataDir = makeTmp("aom-p04-steer-data-");
    const workDir = makeTmp("aom-p04-steer-work-");
    const h = createHarness(dataDir, {
      maxConcurrency: 3,
      manualFirstPrompt: ["TASK_A"],
      textByKey: { TASK_A: "ORIGINAL_A_SUMMARY" },
    });
    const a = await start(h.runner, { role: "explorer", prompt: "TASK_A", cwd: workDir }, [workDir]);
    await waitFor(() => h.promptedKeys.includes("TASK_A"));
    h.release("TASK_A");
    await h.runner.waitTasks([a.taskId], { timeoutMs: 2000 });

    const b = await start(h.runner, {
      role: "writer", prompt: "TASK_B", cwd: workDir, dependsOnTaskIds: [a.taskId],
    }, [workDir]);
    await h.runner.waitTasks([b.taskId], { timeoutMs: 2000 });
    const pinned = h.instructionsFor("TASK_B").join("\n");
    expect(pinned).toContain("ORIGINAL_A_SUMMARY");

    h.textByKey.set("TASK_A", "MUTATED_A_SUMMARY");
    await h.runner.steerTask(a.taskId, "follow up", "steer", 3000);
    await h.runner.waitTasks([a.taskId], { timeoutMs: 3000 });
    expect(snapshot(h.runner, a.taskId).result?.summary).toContain("MUTATED_A_SUMMARY");
    const afterSteer = h.instructionsFor("TASK_B").join("\n");
    expect(afterSteer).toBe(pinned);
    expect(afterSteer).not.toContain("MUTATED_A_SUMMARY");
  });

  it("rejects unknown, self-referential and cross-workspace dependencies before launch and deduplicates ids", async () => {
    const dataDir = makeTmp("aom-p04-reject-data-");
    const workDir = makeTmp("aom-p04-reject-work-");
    const foreignDir = makeTmp("aom-p04-reject-foreign-");
    const h = createHarness(dataDir, { maxConcurrency: 3, manualFirstPrompt: ["TASK_A"] });
    try {
      const unknownBefore = h.sessionsForKey("TASK_UNKNOWN").length;
      await expect(start(h.runner, {
        role: "explorer", prompt: "TASK_UNKNOWN", cwd: workDir, dependsOnTaskIds: ["tsk_missing_dep"],
      }, [workDir])).rejects.toThrow(/Unknown async dependency/);
      expect(h.sessionsForKey("TASK_UNKNOWN")).toHaveLength(unknownBefore);

      const a = await start(h.runner, { role: "explorer", prompt: "TASK_A", cwd: foreignDir }, [foreignDir]);
      await expect(start(h.runner, {
        role: "explorer", prompt: "TASK_FOREIGN", cwd: workDir, dependsOnTaskIds: [a.taskId],
      }, [workDir])).rejects.toThrow(/not accessible|outside|boundary/i);
      expect(h.sessionsForKey("TASK_FOREIGN")).toHaveLength(0);

      const produce = makeManaged("tsk_dup_dep", "completed", makeResult({ taskId: "tsk_dup_dep", summary: "dup" }));
      produce.cwd = workDir;
      const state = {
        tasks: new Map([[produce.taskId, produce]]),
        liveStatus: { sync: () => undefined },
        runLogs: new RunLogStore(makeTmp("aom-p04-dup-data-")),
      } as unknown as RunnerState;
      expect(validateAsyncDependencies(state, ["tsk_dup_dep", "tsk_dup_dep"], {
        taskId: "tsk_dup_next", cwd: workDir,
      })).toEqual(["tsk_dup_dep"]);
      expect(() => validateAsyncDependencies(state, ["tsk_dup_next"], {
        taskId: "tsk_dup_next", cwd: workDir,
      })).toThrow(/itself/);
      expect(() => validateAsyncDependencies(state, ["  "], {
        taskId: "tsk_dup_next", cwd: workDir,
      })).toThrow(/non-empty/);
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("deduplicates a producer listed in both dependsOnTaskIds and handoffFromTaskIds", async () => {
    const dataDir = makeTmp("aom-p04-dedupe-data-");
    const workDir = makeTmp("aom-p04-dedupe-work-");
    const h = createHarness(dataDir, { maxConcurrency: 3, manualFirstPrompt: ["TASK_A"] });
    const a = await start(h.runner, { role: "explorer", prompt: "TASK_A", cwd: workDir }, [workDir]);
    await waitFor(() => h.promptedKeys.includes("TASK_A"));
    h.release("TASK_A");
    await h.runner.waitTasks([a.taskId], { timeoutMs: 2000 });
    const b = await start(h.runner, {
      role: "writer", prompt: "TASK_B", cwd: workDir,
      dependsOnTaskIds: [a.taskId], handoffFromTaskIds: [a.taskId],
    }, [workDir]);
    await h.runner.waitTasks([b.taskId], { timeoutMs: 2000 });
    const rendered = h.instructionsFor("TASK_B").join("\n");
    expect(rendered.split(`Source task: ${a.taskId}`).length - 1).toBe(1);
  });

  it("keeps no-dependency starts and static batches on the zero-overhead fast path", async () => {
    const dataDir = makeTmp("aom-p04-fast-data-");
    const workDir = makeTmp("aom-p04-fast-work-");
    const h = createHarness(dataDir, { maxConcurrency: 3 });
    const solo = await start(h.runner, { role: "explorer", prompt: "TASK_SOLO", cwd: workDir }, [workDir]);
    expect(solo.waitingForTaskIds).toBeUndefined();
    expect((await h.runner.waitTasks([solo.taskId], { timeoutMs: 2000 })).completed[0]?.status).toBe("completed");

    const seen: TaskInput[] = [];
    const fakeRunner = {
      runSync: async (input: TaskInput) => {
        seen.push(input);
        return makeResult({ taskId: `fake_${seen.length}`, summary: input.prompt });
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "one", role: "explorer", prompt: "ONE", cwd: workDir },
        { id: "two", role: "explorer", prompt: "TWO", cwd: workDir },
      ],
    });
    expect(batch.status).toBe("completed");
    expect(seen.every((input) => input.upstreamSources === undefined)).toBe(true);
  });
});
