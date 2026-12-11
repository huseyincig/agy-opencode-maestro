import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileOwnershipLockManager } from "../src/locks.js";
import { LiveStatusWriter } from "../src/live-status.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { TaskRunner } from "../src/runner/index.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { appendTurnTelemetryWarnings, isSuspectedIncompleteNarration } from "../src/runner/turn-helpers.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.3.4 field telemetry and incomplete-output warning regressions", () => {
  it("preserves skillsInjected across non-rotated aom_steer_task session reuse without re-injecting instructions", async () => {
    const dataDir = makeTmp("aom-v034-skills-data-");
    const cwd = makeTmp("aom-v034-skills-cwd-");
    const skillDir = path.join(cwd, ".agents", "skills", "custom-check");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: custom-check\ndescription: Custom verification guidance\n---\n\n# Custom Check\nFollow steps.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        roles: { explorer: { model: "mock/m1", fallbacks: [] } },
        routing: { autoSelectSkills: false },
        security: { allowExternalCwd: true },
      }),
      "utf8",
    );

    const putInstructionKeys: string[] = [];
    let seq = 0;
    const client = {
      listModels: async () => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: false, contextLimit: 200_000, supportsTools: true, variants: ["high"] },
      ],
      getDefaultModel: async () => null,
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      subscribeEvents: () => () => undefined,
      waitEventStreamReady: async () => true,
      createSession: async (req: { id?: string; directory: string }) => ({ id: req.id ?? "ses_reuse_1", directory: req.directory }),
      putSessionInstruction: async (_sid: string, key: string) => { putInstructionKeys.push(key); },
      updateSession: async () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async () => [
        { info: { role: "assistant", id: `asst_${++seq}` }, parts: [{ type: "text", text: "Complete analysis." }] },
      ],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      close: () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const initial = await runner.runSync(
      { role: "explorer", prompt: "Inspect code", cwd, skills: ["custom-check"] },
      { mcpRoots: [cwd] },
    );
    expect(initial.status).toBe("completed");
    expect(initial.skillsInjected).toContain("custom-check");
    const instructionsAfterTurn1 = putInstructionKeys.length;

    const steered = await runner.steerTask(initial.taskId, "Finish the rest of the report", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(true);
    const waited = await runner.waitTasks([initial.taskId]);
    const resumed = waited.completed[0];
    expect(resumed.status).toBe("completed");
    expect(resumed.skillsInjected).toContain("custom-check");
    // Must not re-inject instructions into an already-warm reused session
    expect(putInstructionKeys.length).toBe(instructionsAfterTurn1);
  });

  it("logs failed and permission-denied tool completions to JSONL without bloating successful read logs", () => {
    const dataDir = makeTmp("aom-v034-toolerr-data-");
    const cwd = makeTmp("aom-v034-toolerr-cwd-");
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => { for (const fn of listeners) fn(ev); };

    const client = {
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const runLogs = new RunLogStore(dataDir);
    const cooldowns = new ProviderCooldownTracker();
    const managed: ManagedTask = {
      taskId: "tsk_tool_err_log",
      role: "explorer",
      baseRole: "explorer",
      cwd,
      writeScopeRecorded: true,
      sessionId: "ses_err_1",
      modelUsed: "mock/m1",
      stallThresholdMs: 60_000,
      status: "running",
      phase: "running",
      turnGeneration: 1,
      confirmedTouchedPaths: new Set(),
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      toolCount: 0,
      recentBreadcrumbs: [],
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
    };
    const state: RunnerState = {
      instanceId: "inst-toolerr",
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns }),
      cooldowns,
      goQuotaRotator: new OpenCodeGoQuotaRotator(),
      runLogs,
      liveStatus: new LiveStatusWriter(dataDir, "inst-toolerr"),
      semaphore: new AsyncSemaphore(4),
      workspaceSemaphores: new Map(),
      modelSemaphores: new Map(),
      fileLocks: new FileOwnershipLockManager(),
      inflightInterrupts: new Map(),
      resumingTasks: new Set(),
      tasks: new Map([[managed.taskId, managed]]),
      hydratedInFlightSessions: [],
      reconcilePromise: null,
      maxRetainedTasks: 50,
    };

    const tracker = subscribeTurnEvents(state, {
      client,
      managed,
      sessionId: "ses_err_1",
      baseRole: "explorer",
      execDir: cwd,
      waitAbort: new AbortController(),
      warnings: [],
    });

    // 1. Successful read — should NOT emit tool_error
    emit({ type: "session.tool.started", properties: { sessionID: "ses_err_1", id: "c1", tool: "read", input: { filePath: "a.ts" } } });
    emit({ type: "session.tool.completed", properties: { sessionID: "ses_err_1", id: "c1", tool: "read", status: "completed" } });

    // 2. Denied bash call — MUST emit tool_error with status=denied
    emit({ type: "session.tool.started", properties: { sessionID: "ses_err_1", id: "c2", tool: "bash", input: { command: "rm -rf /" } } });
    emit({ type: "session.tool.failed", properties: { sessionID: "ses_err_1", id: "c2", tool: "bash", status: "denied", reason: "permission denied" } });

    // 3. Failing shell command — MUST emit tool_error with exitCode
    emit({ type: "session.tool.started", properties: { sessionID: "ses_err_1", id: "c3", tool: "shell", input: { command: "npm test" } } });
    emit({ type: "session.tool.failed", properties: { sessionID: "ses_err_1", id: "c3", tool: "shell", status: "error", metadata: { exitCode: 2 }, error: "Tests failed" } });

    tracker.cleanup();

    const { entries } = runLogs.readLogs(managed.taskId, { limit: 50 });
    const toolErrors = entries.filter((e) => e.type === "tool_error");
    expect(toolErrors).toHaveLength(2);
    expect(toolErrors[0].summary).toContain("[bash] denied");
    expect((toolErrors[0].data as Record<string, unknown>)?.status).toBe("denied");
    expect(toolErrors[1].summary).toContain("[shell] error (exit 2)");
    expect((toolErrors[1].data as Record<string, unknown>)?.exitCode).toBe(2);
  });

  it("warns on suspected mid-thought narration completions without false positives on real answers", () => {
    expect(isSuspectedIncompleteNarration("Let me read report-style.ts line 11... Let me use grep.")).toBe(true);
    expect(isSuspectedIncompleteNarration("Need read session-events/output/turn-helpers/task-store.")).toBe(true);
    expect(isSuspectedIncompleteNarration("Done.")).toBe(false);
    expect(isSuspectedIncompleteNarration("No issues found in src/api.ts.")).toBe(false);
    expect(isSuspectedIncompleteNarration("## Summary\nLet me read notes: all checks passed.")).toBe(false);

    const warned: string[] = [];
    appendTurnTelemetryWarnings(warned, {
      reasoningTokens: 0,
      finalStatus: "completed",
      text: "Let me read report-style.ts line 11... Let me use grep.",
      toolCalls: 12,
      currentTurnFileCount: 0,
    });
    expect(warned.some((w) => /Suspected incomplete output/i.test(w))).toBe(true);

    const clean: string[] = [];
    appendTurnTelemetryWarnings(clean, {
      reasoningTokens: 0,
      finalStatus: "completed",
      text: "Let me check — updated src/a.ts cleanly.",
      toolCalls: 12,
      currentTurnFileCount: 1, // write turn changed files -> no warning
    });
    expect(clean).toEqual([]);
  });
});
