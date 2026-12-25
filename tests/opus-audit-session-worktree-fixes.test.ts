import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import type { ExecCtx } from "../src/runner/execution-helpers.js";
import { finalizeAttemptSuccess } from "../src/runner/execution-finalize.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { createCoderWorktree } from "../src/runner/worktree.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const dir = makeTmp("aom-core-fixes-repo-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const app = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const jsonBlock = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function assistantMessage(id: string, parts: unknown[], extraInfo: Record<string, unknown> = {}) {
  return {
    info: {
      id, role: "assistant", cost: 0.01,
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      ...extraInfo,
    },
    parts,
  };
}

function makeOutcome(worktreePath: string, overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "tsk_wt", sessionId: "ses_wt", role: "coder", baseRole: "coder", status: "completed",
    modelUsed: "mock/m1", fallbackUsed: false, durationMs: 0, queueMs: 0, executionMs: 0,
    skillsInjected: [], summary: "done", truncated: false, logPath: "/tmp/test-log.jsonl",
    toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], worktreePath,
    ...overrides,
  } as TaskResult;
}

describe("worktree finalize preserves working-tree worktrees on boundary/audit failures", () => {
  function setupWorkingTreeCase(taskId: string) {
    const dataDir = makeTmp("aom-wt-data-");
    const repo = initGitRepo();
    const wt = createCoderWorktree(repo, dataDir, taskId, { base: "working-tree" });
    const managed = {
      taskId, worktreePath: wt.worktreePath, worktreeExecDir: wt.worktreeExecDir,
      worktreeBase: "working-tree", worktreeBaseRevision: wt.baseRevision,
      needsReconciliation: false,
    } as unknown as ManagedTask;
    const ctx = {
      managed, worktreeRepoRoot: wt.repoRoot, input: { worktreeBase: "working-tree" },
    } as unknown as ExecCtx;
    return { ctx, managed, wt };
  }

  it("still removes a clean working-tree worktree without audit issues", () => {
    const { ctx, managed, wt } = setupWorkingTreeCase("tsk_wt_clean");
    const outcome = makeOutcome(wt.worktreePath);
    finalizeAttemptSuccess(ctx, outcome);
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(managed.worktreePath).toBeUndefined();
    expect(outcome.worktreePath).toBeUndefined();
    expect(outcome.worktreeStatus).toBeUndefined();
  });

  it("keeps the worktree on boundaryViolation or audit failure warnings and attaches status", () => {
    const cases: Array<{ taskId: string; overrides: Partial<TaskResult> }> = [
      { taskId: "tsk_wt_boundary", overrides: { boundaryViolation: true, warnings: ["BOUNDARY VIOLATION: coder modified disallowed path"] } },
      { taskId: "tsk_wt_audit_error", overrides: { warnings: ["BOUNDARY AUDIT ERROR: failed to fetch coder session diff (timeout)"] } },
      { taskId: "tsk_wt_audit_timeout", overrides: { warnings: ["Post-completion file audit timed out; preserving available SSE/partial file evidence without failing the succeeded turn."] } },
      { taskId: "tsk_wt_audit_failed", overrides: { warnings: ["Post-completion file audit failed (boom); preserving available SSE/partial file evidence."] } },
    ];
    for (const testCase of cases) {
      const { ctx, managed, wt } = setupWorkingTreeCase(testCase.taskId);
      const outcome = makeOutcome(wt.worktreePath, testCase.overrides);
      finalizeAttemptSuccess(ctx, outcome);
      expect(fs.existsSync(wt.worktreePath), testCase.taskId).toBe(true);
      expect(managed.worktreePath, testCase.taskId).toBe(wt.worktreePath);
      expect(outcome.worktreePath, testCase.taskId).toBe(wt.worktreePath);
      expect(outcome.worktreeStatus, testCase.taskId).toBeDefined();
    }
  });
});

interface DirectTurnOptions {
  messages: unknown[];
  diff?: string[];
  diffError?: string;
  outputContract?: Record<string, unknown>;
  writeScope?: string[];
  allowedWriteGlobs?: string[];
  baseRole?: "coder" | "writer";
  promptText?: string;
}

async function runDirectTurn(options: DirectTurnOptions) {
  const dataDir = makeTmp("aom-core-turn-data-");
  const workDir = initGitRepo();
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  let promptCount = 0;
  const client = {
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    promptSession: async () => {
      promptCount++;
      queueMicrotask(() => {
        for (const cb of listeners) cb({ type: "session.execution.succeeded", sessionID: "ses_core" } as OpenCodeEvent);
      });
    },
    waitSession: async () => undefined,
    getSessionContext: async () => options.messages,
    getSessionDiff: async () => {
      if (options.diffError) throw new Error(options.diffError);
      return (options.diff ?? []).map((p) => ({ path: p }));
    },
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    waitEventStreamReady: async () => true,
    replyPermission: async () => undefined,
    listActiveSessions: async () => ({}),
  } as unknown as OpenCodeClient;

  const baseRole = options.baseRole ?? "coder";
  const managed = {
    taskId: "tsk_core_turn", role: baseRole, baseRole, cwd: workDir, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 120_000, status: "running", phase: "running", turnGeneration: 0,
    confirmedTouchedPaths: new Set(), startedAt: Date.now(), lastEventAt: Date.now(), toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve({} as never),
  } as unknown as ManagedTask;
  const state = {
    instanceId: "inst_core_turn", runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined },
    fileLocks: { resolveLockRoot: (cwd: string) => cwd }, tasks: new Map(),
  } as unknown as RunnerState;
  const warnings: string[] = [];
  const result = await runSessionTurn(state, {
    client, managed, sessionId: "ses_core", execDir: workDir, promptText: options.promptText ?? "Do work.",
    sendPrompt: true, resolvedRole: baseRole, baseRole, modelStr: "mock/m1", fallbackUsed: false,
    skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: options.allowedWriteGlobs ?? ["**/*"],
    writeScope: options.writeScope ?? ["src/app.ts"],
    maxOutputChars: 24_000, logPath: state.runLogs.getLogPath("tsk_core_turn"), warnings, queueMs: 0,
    execStartMs: Date.now(),
    ...(options.outputContract ? { outputContract: options.outputContract } : {}),
  });
  return { result, warnings, promptCount };
}

describe("session turn preserves confirmed boundary violations during post-completion audit", () => {
  it("does not discard a confirmed boundary violation just because the post signal aborted without a BOUNDARY AUDIT ERROR", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => aborted.signal);
    try {
      const { result, warnings } = await runDirectTurn({
        messages: [assistantMessage("m1", [{ type: "text", text: "Done." }], { finish: "stop" })],
        diff: ["src/evil.ts"],
      });
      expect(result.status).toBe("failed");
      expect(result.boundaryViolation).toBe(true);
      expect(result.errorCategory).toBe("boundary_violation");
      expect(warnings.some((w) => /BOUNDARY VIOLATION/i.test(w))).toBe(true);
      expect(warnings.some((w) => /file audit timed out/i.test(w))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("still tolerates a genuine post-completion audit timeout with BOUNDARY AUDIT ERROR plus abort on clean in-scope turns", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => aborted.signal);
    try {
      const { result, warnings } = await runDirectTurn({
        messages: [assistantMessage("m1", [
          { type: "tool", tool: "write", id: "t1", state: { status: "completed", input: { filePath: "src/app.ts" } } },
          { type: "text", text: "Done." },
        ], { finish: "stop" })],
        diffError: "The operation was aborted due to timeout",
        writeScope: ["src/app.ts"],
      });
      expect(result.status).toBe("completed");
      expect(result.boundaryViolation).toBeUndefined();
      expect(warnings.some((w) => /file audit timed out/i.test(w))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("never clears known out-of-scope or forbidden files during a post-completion audit timeout", async () => {
    const cases = [
      { label: "out-of-scope coder edit", baseRole: "coder" as const, filePath: "src/evil.ts", writeScope: ["src/app.ts"] },
      { label: "forbidden .env edit", baseRole: "coder" as const, filePath: ".env", writeScope: ["**/*"] },
      { label: "writer code floor edit", baseRole: "writer" as const, filePath: "src/app.ts", writeScope: ["**/*"] },
    ];
    for (const testCase of cases) {
      const aborted = new AbortController();
      aborted.abort();
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => aborted.signal);
      try {
        const { result, warnings } = await runDirectTurn({
          messages: [assistantMessage("m1", [
            { type: "tool", tool: "write", id: "t1", state: { status: "completed", input: { filePath: testCase.filePath } } },
            { type: "text", text: "Done." },
          ], { finish: "stop" })],
          diffError: "The operation was aborted due to timeout",
          writeScope: testCase.writeScope,
          baseRole: testCase.baseRole,
        });
        expect(result.status, testCase.label).toBe("failed");
        expect(result.boundaryViolation, testCase.label).toBe(true);
        expect(result.errorCategory, testCase.label).toBe("boundary_violation");
        expect(warnings.some((w) => /BOUNDARY VIOLATION/i.test(w)), testCase.label).toBe(true);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("completes a session turn with valid outputContract despite a trailing Step interrupted artifact", async () => {
    const schema = {
      type: "object",
      properties: { status: { type: "string", enum: ["ok"] } },
      required: ["status"], additionalProperties: false,
    };
    const { result } = await runDirectTurn({
      messages: [
        assistantMessage("m1", [{ type: "text", text: `Full final report\n${jsonBlock({ status: "ok" })}` }], { finish: "stop" }),
        assistantMessage("m2", [], { error: { type: "aborted", message: "Step interrupted" } }),
      ],
      outputContract: schema,
    });
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(result.errorCategory).toBeUndefined();
    expect(result.structured?.contract).toEqual({ ok: true, data: { status: "ok" } });
  });
});
