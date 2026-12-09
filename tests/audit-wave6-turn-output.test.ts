import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileOwnershipLockManager } from "../src/locks.js";
import { LiveStatusWriter } from "../src/live-status.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import {
  buildPartialSummaryEvidence,
  isSilentTurn,
  mergeVerifiedCommands,
  resolveTurnEvidence,
} from "../src/runner/turn-helpers.js";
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

function makeBus() {
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  return {
    emit(ev: OpenCodeEvent) {
      for (const fn of listeners) fn(ev);
    },
    subscribeEvents(fn: (ev: OpenCodeEvent) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

function makeManaged(taskId: string, cwd: string): ManagedTask {
  return {
    taskId, role: "coder", baseRole: "coder", cwd, writeScope: ["src/a.ts"], writeScopeRecorded: true,
    sessionId: "ses_turn_1", modelUsed: "mock/m1", stallThresholdMs: 60_000, status: "running", phase: "running",
    turnGeneration: 1, activeTurnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
    startedAt: Date.now(), execStartedAt: Date.now(), lastEventAt: Date.now(), lastProgressAt: Date.now(),
    toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve({} as never),
  };
}

function makeState(dataDir: string, client: OpenCodeClient, managed: ManagedTask): RunnerState {
  const cooldowns = new ProviderCooldownTracker();
  const runLogs = new RunLogStore(dataDir);
  return {
    instanceId: "inst-turn-test", dataDir, getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns }), cooldowns,
    goQuotaRotator: new OpenCodeGoQuotaRotator(), runLogs,
    liveStatus: new LiveStatusWriter(dataDir, "inst-turn-test"),
    semaphore: new AsyncSemaphore(4), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(), resumingTasks: new Set(),
    tasks: new Map([[managed.taskId, managed]]), hydratedInFlightSessions: [], reconcilePromise: null,
    maxRetainedTasks: 50,
  };
}

describe("wave6 turn evidence, SSE idempotency, verification & redaction regressions", () => {
  it("F25 + F06-turn: merges REST & SSE verified commands by identity and avoids crediting stale pre-edit checks", () => {
    const merged = mergeVerifiedCommands(
      [{ command: "npm run lint", exitCode: 0, callID: "call_lint" } as never],
      [
        { command: "npm test", exitCode: 1, callID: "call_test" } as never,
        { command: "npm run lint", exitCode: 0, callID: "call_lint" } as never,
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged.some((c) => c.command === "npm test" && c.exitCode === 1)).toBe(true);
    expect(merged.some((c) => c.command === "npm run lint" && c.exitCode === 0)).toBe(true);

    const warningsWithEdits: string[] = [];
    const withEdits = resolveTurnEvidence({
      extractedSkills: ["new-skill"],
      sseSkills: ["sse-skill"],
      priorSkills: new Set(["prior-skill"]),
      extractedVerified: [],
      sseVerified: [],
      priorVerified: [{ command: "npm test", exitCode: 0 }],
      currentTurnFileCount: 1,
      warnings: warningsWithEdits,
    });
    expect(withEdits.skillsUsed).toEqual(expect.arrayContaining(["prior-skill", "new-skill", "sse-skill"]));
    expect(withEdits.verifiedCommands).toEqual([]);
    expect(warningsWithEdits.some((w) => /not credited/i.test(w))).toBe(true);

    const warningsNoEdits: string[] = [];
    const noEdits = resolveTurnEvidence({
      extractedSkills: [], sseSkills: [], priorSkills: ["prior-skill"],
      extractedVerified: [], sseVerified: [],
      priorVerified: [{ command: "npm test", exitCode: 0 }],
      currentTurnFileCount: 0, warnings: warningsNoEdits,
    });
    expect(noEdits.verifiedCommands).toEqual([{ command: "npm test", exitCode: 0 }]);
    expect(warningsNoEdits).toEqual([]);
  });

  it("F46: excludes pending, running, rejected, and denied shell calls from verified commands", () => {
    const extracted = extractAssistantOutput([
      {
        info: { role: "assistant" },
        parts: [
          { type: "tool", tool: "shell", state: { status: "pending", input: { command: "npm test" }, metadata: { exitCode: 0 } } },
          { type: "tool", tool: "shell", state: { status: "rejected", input: { command: "npm run lint" }, metadata: { exitCode: 0 } } },
          { type: "tool", tool: "shell", state: { status: "denied", input: { command: "npm run build" }, metadata: { exitCode: 0 } } },
          { type: "tool", tool: "shell", state: { status: "completed", input: { command: "npx vitest" }, metadata: { exitCode: 0 } } },
        ],
      },
    ]);
    expect(extracted.verifiedCommands).toHaveLength(1);
    expect(extracted.verifiedCommands[0].command).toBe("npx vitest");
    expect(extracted.verifiedCommands[0].exitCode).toBe(0);
  });

  it("F43 + F47: ignores pending/denied writes and prevents late pending SSE events from resurrecting completed tools", () => {
    const dataDir = makeTmp("aom-w6-sse-data-");
    const workDir = makeTmp("aom-w6-sse-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_f43_f47", workDir);
    const client = { subscribeEvents: bus.subscribeEvents } as unknown as OpenCodeClient;
    const state = makeState(dataDir, client, managed);
    const waitAbort = new AbortController();

    const tracker = subscribeTurnEvents(state, {
      client, managed, sessionId: "ses_turn_1", baseRole: "coder", execDir: workDir,
      waitAbort, warnings: [],
    });

    // F43: pending & denied writes must NOT confirm touched paths.
    bus.emit({ type: "session.tool.started", sessionID: "ses_turn_1", data: { id: "c_w1", tool: "write", status: "pending", input: { filePath: "src/denied.ts" } } });
    expect(managed.confirmedTouchedPaths.has("src/denied.ts")).toBe(false);
    bus.emit({ type: "session.tool.completed", sessionID: "ses_turn_1", data: { id: "c_w1", tool: "write", status: "denied", input: { filePath: "src/denied.ts" } } });
    expect(managed.confirmedTouchedPaths.has("src/denied.ts")).toBe(false);

    // Completed write confirms touched path + timestamp.
    bus.emit({ type: "session.tool.started", sessionID: "ses_turn_1", data: { id: "c_w2", tool: "edit", input: { filePath: "src/a.ts" } } });
    bus.emit({ type: "session.tool.completed", sessionID: "ses_turn_1", data: { id: "c_w2", tool: "edit", status: "completed", input: { filePath: "src/a.ts" } } });
    expect(managed.confirmedTouchedPaths.has("src/a.ts")).toBe(true);
    expect(managed.confirmedTouchedPathsAt?.get("src/a.ts")).toBeTypeOf("number");

    // F47: completed shell call cannot be resurrected or duplicated by late pending/completed events.
    bus.emit({ type: "session.tool.started", sessionID: "ses_turn_1", data: { id: "c_sh1", tool: "shell", input: { command: "npm test" } } });
    bus.emit({ type: "session.tool.completed", sessionID: "ses_turn_1", data: { id: "c_sh1", tool: "shell", status: "completed", metadata: { exitCode: 1 } } });
    bus.emit({ type: "session.tool.started", sessionID: "ses_turn_1", data: { id: "c_sh1", tool: "shell", status: "pending", input: { command: "npm test" } } });
    bus.emit({ type: "session.tool.completed", sessionID: "ses_turn_1", data: { id: "c_sh1", tool: "shell", status: "completed", metadata: { exitCode: 1 } } });

    expect(managed.activeToolCalls ?? 0).toBe(0);
    expect(tracker.sseVerifiedCommands).toHaveLength(1);
    expect(tracker.sseVerifiedCommands[0].exitCode).toBe(1);
    tracker.cleanup();
  });

  it("F36-turn + F68-turn: preserves redacted partial summary, skills, and verified commands on interrupt/form and redacts before truncation", async () => {
    const secret = "sk-proj-1234567890abcdefghijklmnop";
    const padded = `${"A".repeat(45)}Authorization: Bearer ${secret} tail`;
    const partial = buildPartialSummaryEvidence({
      baseRole: "coder",
      partialExt: { text: padded, skillsUsed: ["s1"], verifiedCommands: [{ command: "npm test", exitCode: 1 }] },
      sseSkills: ["s2"], sseVerified: [], maxOutputChars: 65, logPath: "/tmp/t.jsonl",
    });
    expect(partial.summary).not.toContain("sk-proj-");
    expect(partial.summary).not.toContain("1234567890");
    expect(partial.skillsUsed).toEqual(["s1", "s2"]);
    expect(partial.structured?.verification?.ok).toBe(false);

    const dataDir = makeTmp("aom-w6-f36-data-");
    const workDir = makeTmp("aom-w6-f36-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_f36", workDir);
    const client = {
      subscribeEvents: bus.subscribeEvents,
      promptSession: async () => {
        setTimeout(() => bus.emit({ type: "session.execution.interrupted", sessionID: "ses_turn_1" }), 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [
        {
          info: { role: "assistant" },
          parts: [
            { type: "tool", tool: "skill", state: { status: "completed", input: { name: "sqlite-durability" } } },
            { type: "tool", tool: "shell", state: { status: "completed", input: { command: "npm test" }, metadata: { exitCode: 0 } } },
            { type: "text", text: "Partial work before native interrupt." },
          ],
        },
      ],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      listActiveSessions: async () => [],
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;

    const state = makeState(dataDir, client, managed);
    const res = await runSessionTurn(state, {
      client, managed, sessionId: "ses_turn_1", execDir: workDir, promptText: "work",
      sendPrompt: true, resolvedRole: "coder", baseRole: "coder", modelStr: "mock/m1",
      fallbackUsed: false, skillsInjected: [], skillsRecommended: [],
      allowedWriteGlobs: ["**/*"], writeScope: ["src/a.ts"], maxOutputChars: 1000,
      logPath: state.runLogs.getLogPath(managed.taskId), warnings: [], queueMs: 0, execStartMs: Date.now(),
    });
    expect(res.status).toBe("cancelled");
    expect(res.summary).toContain("Partial work before native interrupt.");
    expect(res.skillsUsed).toContain("sqlite-durability");
    expect(res.structured?.verification?.ok).toBe(true);
  });

  it("F67 + silent fallback turn: prior-attempt files and denied-tool-only no-op classify as empty", async () => {
    expect(isSilentTurn({ text: "", executedToolCalls: 0, currentTurnFileCount: 0, pendingQuestion: undefined })).toBe(true);

    const dataDir = makeTmp("aom-w6-f67-data-");
    const workDir = makeTmp("aom-w6-f67-work-");
    const bus = makeBus();
    const managed = makeManaged("tsk_f67", workDir);
    const client = {
      subscribeEvents: bus.subscribeEvents,
      promptSession: async () => {
        setTimeout(() => {
          bus.emit({ type: "session.tool.started", sessionID: "ses_turn_1", data: { id: "c_den", tool: "shell", input: { command: "rm -rf /" } } });
          bus.emit({ type: "session.tool.completed", sessionID: "ses_turn_1", data: { id: "c_den", tool: "shell", status: "denied" } });
          bus.emit({ type: "session.idle", sessionID: "ses_turn_1" });
        }, 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [
        {
          info: { role: "assistant" },
          parts: [{ type: "tool", tool: "shell", state: { status: "denied", input: { command: "rm -rf /" } } }],
        },
      ],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      listActiveSessions: async () => [],
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
    } as unknown as OpenCodeClient;

    const state = makeState(dataDir, client, managed);
    const res = await runSessionTurn(state, {
      client, managed, sessionId: "ses_turn_1", execDir: workDir, promptText: "fallback",
      sendPrompt: true, resolvedRole: "coder", baseRole: "coder", modelStr: "mock/m2",
      fallbackUsed: true, skillsInjected: [], skillsRecommended: [],
      allowedWriteGlobs: ["**/*"], writeScope: ["src/a.ts"], maxOutputChars: 1000,
      logPath: state.runLogs.getLogPath(managed.taskId), warnings: [], queueMs: 0, execStartMs: Date.now(),
      priorModifiedFiles: new Set(["src/a.ts"]),
    });
    expect(res.status).toBe("empty");
    expect(res.filesChanged).toContain("src/a.ts");
  });
});
