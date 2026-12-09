import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyRoleConfigPatch } from "../src/config/update.js";
import { isBlanketDiffExcludePattern } from "../src/config/resolve.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { jsonResult } from "../src/mcp/schemas.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { createExecutionDeadline } from "../src/runner/helpers.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { interruptAndGuard, cancelTask } from "../src/runner/session-control.js";
import { loadSkillsForInjection } from "../src/skills.js";
import { RunLogStore } from "../src/run-log.js";
import { computeStallState } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { cleanupEmptyWorktree } from "../src/runner/worktree.js";
import { redactText, redactValue } from "../src/security.js";

describe("audit wave 2 regressions", () => {
it("extractAssistantOutput excludes pending, running, and unexecuted failed shell parts from verifiedCommands", () => {
  const extracted = extractAssistantOutput([
    {
      role: "assistant",
      parts: [
        { type: "tool", tool: "bash", state: { status: "pending", input: { command: "npm test -- pending" } } },
        { type: "tool", tool: "bash", state: { status: "running", input: { command: "npm test -- running" } } },
        { type: "tool", tool: "bash", state: { status: "rejected", input: { command: "rm -rf /" } } },
        { type: "tool", tool: "bash", state: { status: "error", input: { command: "npm test -- no-exit" } } },
        {
          type: "tool",
          tool: "bash",
          state: { status: "error", input: { command: "npm test -- failed-with-code" }, metadata: { exitCode: 1 }, output: "1 failing" },
        },
        {
          type: "tool",
          tool: "bash",
          state: { status: "completed", input: { command: "npm run typecheck" }, metadata: { exitCode: 0 }, output: "ok" },
        },
        { type: "text", text: "Done." },
      ],
    },
  ]);

  expect(extracted.verifiedCommands.map((c) => [c.command, c.exitCode])).toEqual([
    ["npm test -- failed-with-code", 1],
    ["npm run typecheck", 0],
  ]);
});

it("interruptAndGuard only archives sessions when termination is confirmed", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-interrupt-archive-"));
  const archivedIds: string[] = [];
  const makeState = (): RunnerState =>
    ({
      instanceId: "test_inst",
      dataDir,
      tasks: new Map(),
      resumingTasks: new Set(),
      inflightInterrupts: new Map(),
      fileLocks: new FileOwnershipLockManager(),
      semaphore: new AsyncSemaphore(2),
      workspaceSemaphores: new Map(),
      modelSemaphores: new Map(),
      hydratedInFlightSessions: [],
      reconcilePromise: null,
      maxRetainedTasks: 100,
    }) as unknown as RunnerState;

  try {
    const unconfirmedClient = {
      interruptSession: async () => ({ interrupted: false }),
      listActiveSessions: async () => ["ses_unconfirmed"],
      updateSession: async (id: string, patch: { archived?: boolean }) => {
        if (patch.archived) archivedIds.push(id);
        return {};
      },
    } as unknown as OpenCodeClient;

    const ok1 = await interruptAndGuard(makeState(), unconfirmedClient, "ses_unconfirmed", "coder", dataDir);
    expect(ok1).toBe(false);
    expect(archivedIds).toEqual([]);

    const confirmedClient = {
      interruptSession: async () => ({ interrupted: true }),
      listActiveSessions: async () => [],
      updateSession: async (id: string, patch: { archived?: boolean }) => {
        if (patch.archived) archivedIds.push(id);
        return {};
      },
    } as unknown as OpenCodeClient;

    const ok2 = await interruptAndGuard(makeState(), confirmedClient, "ses_confirmed", "coder", dataDir);
    expect(ok2).toBe(true);
    expect(archivedIds).toEqual(["ses_confirmed"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("AsyncSemaphore release closure is idempotent and never over-releases permits", async () => {
  const sem = new AsyncSemaphore(1);
  const release1 = await sem.acquire();
  let acquired2 = false;
  let acquired3 = false;

  const p2 = sem.acquire().then((rel) => {
    acquired2 = true;
    return rel;
  });
  const p3 = sem.acquire().then((rel) => {
    acquired3 = true;
    return rel;
  });

  // Double-releasing the first permit must only wake p2, never p3.
  release1();
  release1();
  const release2 = await p2;
  await new Promise((r) => setTimeout(r, 10));
  expect(acquired2).toBe(true);
  expect(acquired3).toBe(false);

  release2();
  const release3 = await p3;
  expect(acquired3).toBe(true);
  release3();
});

it("computeStallState applies 3x tolerance during streaming_output phase", () => {
  const now = 1_000_000;
  const task = {
    taskId: "tsk_stream",
    role: "architect",
    baseRole: "architect",
    status: "running",
    phase: "streaming_output",
    lastEventAt: now - 120_000,
    stallThresholdMs: 60_000,
    activeToolCalls: 0,
    activeBackgroundJobs: 0,
    outputChars: 420,
  } as unknown as ManagedTask;

  expect(computeStallState(task, now).stale).toBe(false);
  expect(computeStallState(task, now + 70_000).stale).toBe(true);
});

it("buildReviewerDiffContext scopes stat and excludedFiles to subdirectory cwd", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aom-subdir-diff-"));
  try {
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "pkg-a"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg-b"), { recursive: true });
    fs.writeFileSync(path.join(repo, "pkg-a", "a.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "pkg-b", "b.ts"), "export const b = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    fs.writeFileSync(path.join(repo, "pkg-a", "a.ts"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "pkg-b", "b.ts"), "export const b = 2;\n", "utf8");

    const diff = captureReviewerGitDiff(path.join(repo, "pkg-a"), { mode: "working-tree" });
    expect(diff.fenced).toMatch(/pkg-a\/a\.ts/);
    expect(diff.fenced).not.toMatch(/pkg-b\/b\.ts/);
    expect(diff.fenced).not.toMatch(/Excluded from patch body/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

it("cleanupEmptyWorktree parses spaced and renamed paths cleanly via porcelain -z", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aom-wt-porcelain-"));
  try {
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "old name.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    execFileSync("git", ["mv", "old name.txt", "new name.txt"], { cwd: repo, stdio: "ignore" });
    const res = cleanupEmptyWorktree(repo, repo);
    expect(res.kept).toBe(true);
    expect(res.changedPaths).toEqual(["new name.txt"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

it("redactValue and redactText cover secret key variants and OAuth query params without false positives", () => {
  const redacted = redactValue({
    SECRET_KEY: "top-secret-1",
    secretKey: "top-secret-2",
    AWS_SECRET_ACCESS_KEY: "top-secret-3",
    SECRET_VALUE: "top-secret-4",
    primaryKey: "id-123",
    modelKey: "opencode/big-pickle",
  });
  expect(redacted.SECRET_KEY).toBe("[REDACTED]");
  expect(redacted.secretKey).toBe("[REDACTED]");
  expect(redacted.AWS_SECRET_ACCESS_KEY).toBe("[REDACTED]");
  expect(redacted.SECRET_VALUE).toBe("[REDACTED]");
  expect(redacted.primaryKey).toBe("id-123");
  expect(redacted.modelKey).toBe("opencode/big-pickle");

  const qs = redactText("https://example.test/cb?access_token=tok123&client_secret=sec456&ok=1");
  expect(qs).toBe("https://example.test/cb?access_token=[REDACTED]&client_secret=[REDACTED]&ok=1");

  const shared = ["low", "high", "max"];
  const cyclic: Record<string, unknown> = { a: shared, b: shared };
  cyclic.self = cyclic;
  const redactedGraph = redactValue(cyclic);
  expect(redactedGraph.a).toEqual(["low", "high", "max"]);
  expect(redactedGraph.b).toEqual(["low", "high", "max"]);
  expect(redactedGraph.self).toBe("[Circular]");
});

it("MCP user config patch rejects blanket diffExcludePaths while allowing specific patterns", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-policy-diff-"));
  try {
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        mode: "add",
        caller: "mcp",
        patch: { diffExcludePaths: ["**"] },
      }),
    ).toThrow(/diffExcludePaths/i);

    const ok = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "add",
      caller: "mcp",
      patch: { diffExcludePaths: ["dist/**"] },
    });
    expect(ok.effective.diffExcludePaths).toContain("dist/**");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("compileRolePermissions applies extraMcpAllows to all roles while blocking reserved non-MCP actions", () => {
  const architectRules = compileRolePermissions("architect", {
    extraMcpAllows: ["*", "write", "edit", "shell", "subagent", "custom_mcp_*"],
  });
  const allowedActions = architectRules.filter((r) => r.effect === "allow").map((r) => r.action);
  expect(allowedActions).toContain("custom_mcp_*");
  expect(allowedActions).not.toContain("*");
  expect(allowedActions).not.toContain("write");
  expect(allowedActions).not.toContain("edit");
  expect(allowedActions).not.toContain("shell");
  expect(allowedActions).not.toContain("subagent");

  const visionRules = compileRolePermissions("vision", { extraMcpAllows: [] });
  expect(visionRules.filter((r) => r.effect === "allow").map((r) => r.action)).not.toContain("custom_mcp_*");
});

it("createExecutionDeadline extends during post-tool running gap when progress is recent", async () => {
  const now = Date.now();
  const managed = {
    phase: "running",
    stallThresholdMs: 5000,
    activeToolCalls: 0,
    activeBackgroundJobs: 0,
    lastProgressAt: now,
    abortController: new AbortController(),
  } as unknown as ManagedTask;

  let extended = 0;
  const deadline = createExecutionDeadline({
    managed,
    baseTimeoutMs: 60,
    explicitTimeout: false,
    hardCapMs: 200,
    extensionStepMs: 60,
    onExtend: () => {
      extended++;
    },
  });
  try {
    deadline.startExecution(now);
    await new Promise((r) => setTimeout(r, 25));
    managed.lastProgressAt = Date.now();
    await new Promise((r) => setTimeout(r, 60));
    expect(extended).toBeGreaterThanOrEqual(1);
    expect(managed.abortController.signal.aborted).toBe(false);
  } finally {
    deadline.clear();
  }
});

it("jsonResult preserves shared non-cyclic references and policy blocks blanket diffExcludePaths & autoRotateGoAccounts", () => {
  const shared = ["low", "high", "max"];
  const cyclic: Record<string, unknown> = { a: shared, b: shared };
  cyclic.self = cyclic;
  const parsed = JSON.parse(jsonResult(cyclic).content[0].text);
  expect(parsed.a).toEqual(["low", "high", "max"]);
  expect(parsed.b).toEqual(["low", "high", "max"]);
  expect(parsed.self).toBe("[Circular]");

  expect(isBlanketDiffExcludePattern("**/**")).toBe(true);
  expect(isBlanketDiffExcludePattern("./**/**")).toBe(true);
  expect(isBlanketDiffExcludePattern("**/*/**")).toBe(true);
  expect(isBlanketDiffExcludePattern("dist/**")).toBe(false);
  expect(isBlanketDiffExcludePattern("*/*")).toBe(false);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-policy-wave3-"));
  try {
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        mode: "add",
        caller: "mcp",
        patch: { diffExcludePaths: ["**/**"] },
      }),
    ).toThrow(/diffExcludePaths/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        mode: "replace",
        caller: "mcp",
        patch: { autoRotateGoAccounts: false },
      }),
    ).toThrow(/autoRotateGoAccounts/i);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("ModelCatalogService retries once on cold directory when first listModels is empty", async () => {
  let calls = 0;
  const catalog = new ModelCatalogService({
    client: {
      listAgents: async () => [],
      getDefaultModel: async () => null,
      listModels: async () => {
        calls++;
        if (calls === 1) return [];
        return [{ id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", name: "HY4", isFree: false, supportsTools: true, variants: ["high"] }];
      },
    },
    cooldowns: new ProviderCooldownTracker(),
    coldRetryDelayMs: 10,
  });

  const models = await catalog.listModels("/tmp/cold-project");
  expect(calls).toBe(2);
  expect(models).toHaveLength(1);
  expect(models[0].id).toBe("opencode-go/hy4-flash");
});

it("cancelTask cleanly cancels a needs_input task and archives its session", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cancel-ni-"));
  const archived: string[] = [];
  try {
    const runLogs = new RunLogStore(dataDir);
    const managed = {
      taskId: "tsk_ni_1",
      sessionId: "ses_ni_1",
      role: "coder",
      baseRole: "coder",
      cwd: dataDir,
      status: "needs_input",
      phase: "needs_input",
      pendingQuestion: "Approve shell?",
      modelUsed: "mock/c",
      startedAt: Date.now() - 1000,
      lastEventAt: Date.now(),
      toolCount: 2,
      turnGeneration: 1,
      confirmedTouchedPaths: new Set<string>(),
      recentBreadcrumbs: [],
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
      result: {
        taskId: "tsk_ni_1",
        sessionId: "ses_ni_1",
        role: "coder",
        status: "needs_input",
        pendingQuestion: "Approve shell?",
        modelUsed: "mock/c",
        fallbackUsed: false,
        durationMs: 1000,
        skillsInjected: [],
        summary: "Blocked",
        truncated: false,
        logPath: runLogs.getLogPath("tsk_ni_1"),
        toolCount: 2,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        costUsd: 0,
        filesChanged: [],
        warnings: [],
      },
    } as unknown as ManagedTask;
    const state = {
      dataDir,
      tasks: new Map([["tsk_ni_1", managed]]),
      resumingTasks: new Set<string>(),
      inflightInterrupts: new Map(),
      fileLocks: new FileOwnershipLockManager(),
      liveStatus: { sync: () => undefined },
      runLogs,
      getClient: async () => ({
        updateSession: async (id: string, patch: { archived?: boolean }) => {
          if (patch.archived) archived.push(id);
        },
      }),
    } as unknown as RunnerState;

    const res = await cancelTask(state, "tsk_ni_1");
    expect(res.cancelled).toBe(true);
    expect(res.status).toBe("cancelled");
    expect(managed.pendingQuestion).toBeUndefined();
    expect(managed.result?.status).toBe("cancelled");
    expect(archived).toEqual(["ses_ni_1"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

it("createExecutionDeadline grants one streaming finish grace at hardCapMs and skills budget fits 4x12KB skills", async () => {
  const now = Date.now();
  const managed = {
    phase: "streaming_output",
    stallThresholdMs: 5000,
    activeToolCalls: 0,
    activeBackgroundJobs: 0,
    lastProgressAt: now,
    abortController: new AbortController(),
  } as unknown as ManagedTask;

  const extensions: number[] = [];
  const deadline = createExecutionDeadline({
    managed,
    baseTimeoutMs: 50,
    explicitTimeout: false,
    hardCapMs: 50,
    extensionStepMs: 50,
    streamingGraceMs: 60,
    onExtend: ({ extendedByMs }) => extensions.push(extendedByMs),
  });
  try {
    deadline.startExecution(now);
    await new Promise((r) => setTimeout(r, 20));
    managed.lastProgressAt = Date.now();
    await new Promise((r) => setTimeout(r, 50));
    expect(extensions).toEqual([60]);
    expect(managed.abortController.signal.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(managed.abortController.signal.aborted).toBe(true);
  } finally {
    deadline.clear();
  }

  const skills = [1, 2, 3, 4].map((n) => ({
    name: `sk-${n}`,
    description: `Skill ${n}`,
    source: "builtin" as const,
    excerpt: "",
    content: "x".repeat(12_000),
  }));
  const loaded = loadSkillsForInjection(skills, ["sk-1", "sk-2", "sk-3", "sk-4"]);
  expect(loaded.injected).toHaveLength(4);
  expect(loaded.injected.every((s) => !s.truncated)).toBe(true);
  expect(loaded.recommended).toHaveLength(0);
});
});
