import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchPromptWithNativeAttachments,
  filterModelsForAttachments,
  validateTaskAttachments,
} from "../src/attachments.js";
import { executeBatch } from "../src/batch.js";
import { withLiveProgress } from "../src/mcp/task-tools.js";
import {
  acquireCrossProcessWriteLease,
  acquireSharedWriteOwnership,
  clearReconciledSessionLeases,
  readActiveWriteLeases,
} from "../src/lock-leases.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient } from "../src/opencode/client.js";
import { verifyAndActivateGoCredential } from "../src/opencode/go-quota-helpers.js";
import { OpenCodeGoQuotaRotator, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { acquireIndexLock, releaseIndexLock } from "../src/run-log-lock.js";
import { TaskRunner } from "../src/runner.js";
import { captureEvidenceSnapshot } from "../src/runner/handoff-freshness.js";
import { createCoderWorktree, removeGitWorktree } from "../src/runner/worktree.js";
import { describeWorktreeStatus, hasUnintegratedWorktreeCommits } from "../src/runner/worktree-status.js";
import type { ModelInfo, ModelRef } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-r31-"));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const BASE_MODELS: ModelInfo[] = [
  { id: "opencode-go/beam-contributor", providerID: "opencode-go", modelID: "beam-contributor", name: "Beam", isFree: false, contextLimit: 100_000, supportsTools: true, variants: ["high", "xhigh", "max"] },
  { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "DeepSeek", isFree: false, contextLimit: 100_000, supportsTools: true, variants: ["low", "high", "max"] },
];

function makeMockClient(overrides: Record<string, unknown> = {}): OpenCodeClient {
  let seq = 0;
  return {
    listModels: vi.fn(async () => BASE_MODELS),
    getDefaultModel: vi.fn(async () => null),
    listAgents: vi.fn(async () => []),
    listSkills: vi.fn(async () => []),
    createSession: vi.fn(async (input: { id?: string }) => ({ id: input.id ?? `ses_${++seq}` })),
    putSessionInstruction: vi.fn(async () => undefined),
    promptSession: vi.fn(async () => undefined),
    waitSession: vi.fn(async () => undefined),
    listActiveSessions: vi.fn(async () => []),
    getSessionContext: vi.fn(async () => [{ role: "assistant", id: `msg_${++seq}`, content: [{ type: "text", text: "OK" }] }]),
    getSessionDiff: vi.fn(async () => []),
    updateSession: vi.fn(async () => undefined),
    interruptSession: vi.fn(async () => ({ interrupted: true })),
    subscribeEvents: vi.fn(() => () => undefined),
    waitEventStreamReady: vi.fn(async () => true),
    close: vi.fn(),
    ...overrides,
  } as unknown as OpenCodeClient;
}

function makeTestRunner(dataDir: string, client: OpenCodeClient, goQuotaRotator?: OpenCodeGoQuotaRotator): TaskRunner {
  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
  const runLogs = new RunLogStore(dataDir);
  return new TaskRunner({ dataDir, getClient: () => Promise.resolve(client), models, cooldowns, goQuotaRotator, runLogs });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.1 release hardening regressions", () => {
  it("AOM-R01: retains cross-process lease on unconfirmed session and clears it once reconciled", async () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    initGitRepo(repo);
    const locks = new FileOwnershipLockManager();
    const lockRoot = locks.resolveLockRoot(repo, [repo]);

    let unconfirmed = true;
    const owned = await acquireSharedWriteOwnership(
      {
        instanceId: "inst_owner",
        dataDir,
        fileLocks: locks,
        getClient: async () => ({ listActiveSessions: async () => [] }) as unknown as OpenCodeClient,
      } as never,
      {
        taskId: "tsk_unconfirmed",
        dir: repo,
        writeScope: ["src/a.ts"],
        workspaceRoots: [repo],
        isSessionUnconfirmed: () => unconfirmed,
      },
    );
    owned.bindSession("ses_stuck_1");
    owned.release();

    // Lease MUST remain on disk marked needsReconciliation=true so foreign processes verify the session!
    const remaining = readActiveWriteLeases(dataDir, lockRoot);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].sessionId).toBe("ses_stuck_1");
    expect(remaining[0].needsReconciliation).toBe(true);

    // Foreign process must call verifier even though owner PID is alive!
    const verifySpy = vi.fn(async () => ({ canEvict: false, reason: "still active" }));
    await expect(
      acquireCrossProcessWriteLease({
        dataDir,
        instanceId: "inst_foreign",
        taskId: "tsk_foreign",
        lockRoot,
        canonicalDir: lockRoot,
        canonicalScopes: [path.join(lockRoot, "src", "a.ts")],
        verifyDeadOwnerSession: verifySpy,
      }),
    ).rejects.toThrow(/still active/i);
    expect(verifySpy).toHaveBeenCalledTimes(1);

    // Reconciliation clears the lease once session is confirmed stopped.
    clearReconciledSessionLeases(dataDir, "ses_stuck_1");
    expect(readActiveWriteLeases(dataDir, lockRoot)).toHaveLength(0);
    unconfirmed = false;
  });

  it("AOM-R02 + AOM-R03: propagates revision & fingerprints across batch DAG and omits concurrently-modified read-only files", async () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    const head = initGitRepo(repo);

    // AOM-R03 unit check: file modified at or after execStartedAt is omitted from read-only snapshot.
    const futureTime = Date.now() + 5000;
    fs.utimesSync(path.join(repo, "src", "a.ts"), new Date(futureTime), new Date(futureTime));
    const snapConcurrent = captureEvidenceSnapshot(repo, ["src/a.ts"], 20, { maxMtimeMs: Date.now() });
    expect(snapConcurrent.fileFingerprints).toBeUndefined();

    // Reset mtime to past so batch producer captures a valid fingerprint.
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(repo, "src", "a.ts"), past, past);

    const instructionsBySession = new Map<string, string>();
    let seq = 0;
    const client = makeMockClient({
      putSessionInstruction: vi.fn(async (sid: string, key: string, val: string) => {
        if (key === "agy-role") instructionsBySession.set(sid, val);
      }),
      getSessionContext: vi.fn(async () => [
        { role: "assistant", id: `msg_${++seq}`, content: [{ type: "text", text: "- [important] src/a.ts:1: Check constant a" }] },
      ]),
    });
    const runner = makeTestRunner(dataDir, client);

    const batch = await executeBatch(runner, {
      mcpRoots: [repo],
      tasks: [
        { id: "scan", role: "architect", prompt: "Inspect src/a.ts", cwd: repo },
        { id: "review", role: "explorer", dependsOn: ["scan"], prompt: "Follow up on scan", cwd: repo },
      ],
    });
    expect(batch.status).toBe("completed");
    const reviewSession = batch.results.find((r) => r.batchItemId === "review")?.sessionId!;
    const reviewInstructions = instructionsBySession.get(reviewSession) ?? "";
    expect(reviewInstructions).toContain(`revision: ${head}`);
    expect(reviewInstructions).toMatch(/src\/a\.ts:1 \[valid\]/);

    // Also verify in-memory async dependency handoff (dependsOnTaskIds) forwards revision & fingerprints!
    const prod = await runner.startAsync({ role: "architect", prompt: "Scan async", cwd: repo }, { mcpRoots: [repo] });
    const cons = await runner.startAsync(
      { role: "explorer", dependsOnTaskIds: [prod.taskId], prompt: "Consume async", cwd: repo },
      { mcpRoots: [repo] },
    );
    const awaited = await runner.waitTasks([prod.taskId, cons.taskId], { mode: "all", timeoutMs: 10_000 });
    const consSession = awaited.completed.find((r) => r.taskId === cons.taskId)?.sessionId!;
    const consInstructions = instructionsBySession.get(consSession) ?? "";
    expect(consInstructions).toContain(`revision: ${head}`);
    expect(consInstructions).toMatch(/src\/a\.ts:1 \[valid\]/);
  });

  it("AOM-R04: uses distinct session & message IDs on Go account rotation retry and skills[] fallback", async () => {
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    const sessionIds: string[] = [];
    const promptPayloads: Array<Record<string, unknown>> = [];
    let promptAttempt = 0;

    let activeCred = "cred_1";
    const client = makeMockClient({
      listCredentials: vi.fn(async (): Promise<OpenCodeCredentialEntry[]> => [
        { id: "cred_1", integrationID: "opencode", label: "Acct 1", active: activeCred === "cred_1", value: { apiKey: "k1" } },
        { id: "cred_2", integrationID: "opencode", label: "Acct 2", active: activeCred === "cred_2", value: { apiKey: "k2" } },
      ]),
      activateCredential: vi.fn(async (id: string) => { activeCred = id; }),
      createSession: vi.fn(async (input: { id?: string }) => {
        if (input.id) sessionIds.push(input.id);
        return { id: input.id ?? "ses_x" };
      }),
      promptSession: vi.fn(async (_sid: string, input: Record<string, unknown>) => {
        promptPayloads.push(input);
        if (++promptAttempt === 1) throw new OpenCodeHttpError(429, "HTTP 429 provider.go-limit exceeded", "provider.go-limit");
      }),
    });

    const goQuotaRotator = new OpenCodeGoQuotaRotator({
      dataDir,
      fetchUsage: async (key) => ({
        rolling: { status: key === "k1" ? "rate-limited" : "ok", percent: key === "k1" ? 100 : 5, resetsAt: key === "k1" ? new Date(Date.now() + 3600_000).toISOString() : null },
        weekly: { status: "ok", percent: 5, resetsAt: null },
        monthly: { status: "ok", percent: 5, resetsAt: null },
      }),
    });
    const runner = makeTestRunner(dataDir, client, goQuotaRotator);

    const res = await runner.runSync({ role: "explorer", prompt: "Test rotation", cwd }, { mcpRoots: [cwd] });
    expect(res.status).toBe("completed");
    expect(sessionIds).toHaveLength(2);
    expect(sessionIds[0]).not.toBe(sessionIds[1]);
    expect(promptPayloads).toHaveLength(2);
    expect(promptPayloads[0].id).not.toBe(promptPayloads[1].id);

    // Fallback without skills[] must also use a distinct message ID!
    const fallbackCalls: Array<Record<string, unknown>> = [];
    const fallbackClient = {
      promptSession: vi.fn(async (_sid: string, input: Record<string, unknown>) => {
        fallbackCalls.push(input);
        if (input.skills) {
          throw new OpenCodeHttpError(400, "Unrecognized key 'skills'", "skills");
        }
      }),
    } as unknown as OpenCodeClient;
    await dispatchPromptWithNativeAttachments({
      client: fallbackClient,
      sessionId: "ses_fb",
      text: "Hello",
      messageId: "msg_test_1",
      skills: [{ id: "native-sk" }],
      warnings: [],
      signal: new AbortController().signal,
    });
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[0].id).toBe("msg_test_1");
    expect(fallbackCalls[1].id).toBe("msg_test_1_ns");
  });

  it("AOM-R05: measures unintegrated commits against parent repo HEAD even if reachable from another branch", () => {
    const dataDir = makeTmpDir();
    const repo = makeTmpDir();
    initGitRepo(repo);

    const wt = createCoderWorktree(repo, dataDir, "tsk_branch_ref_1");
    try {
      fs.writeFileSync(path.join(wt.worktreePath, "src", "a.ts"), "export const a = 777;\n");
      execFileSync("git", ["add", "src/a.ts"], { cwd: wt.worktreePath });
      execFileSync("git", ["commit", "-q", "-m", "worktree commit"], { cwd: wt.worktreePath });
      // Point a side branch at the worktree commit so it is reachable from refs/heads/*,
      // while parent repo HEAD still does NOT contain it!
      execFileSync("git", ["branch", "side-unmerged-branch", "HEAD"], { cwd: wt.worktreePath });

      const statusBeforeMerge = describeWorktreeStatus({
        taskId: "tsk_branch_ref_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
      });
      expect(statusBeforeMerge.unintegratedCommitCount).toBe(1);
      expect(statusBeforeMerge.integrationState).toBe("unintegrated_commits");
      expect(hasUnintegratedWorktreeCommits(wt.worktreePath)).toBe(true);

      // Once parent repo integrates the commit into its HEAD, count becomes 0 -> clean_empty.
      execFileSync("git", ["merge", "--ff-only", "side-unmerged-branch"], { cwd: repo });
      const statusAfterMerge = describeWorktreeStatus({
        taskId: "tsk_branch_ref_1",
        worktreePath: wt.worktreePath,
        baseRevision: wt.baseRevision,
      });
      expect(statusAfterMerge.unintegratedCommitCount).toBe(0);
      expect(statusAfterMerge.integrationState).toBe("clean_empty");
      expect(hasUnintegratedWorktreeCommits(wt.worktreePath)).toBe(false);
    } finally {
      removeGitWorktree(wt.repoRoot, wt.worktreePath);
    }
  });

  it("AOM-R06: fails closed when Go rotation lock is held or credential re-check throws", async () => {
    const dataDir = makeTmpDir();
    const activateSpy = vi.fn(async () => undefined);

    // 1. Re-check throws -> deferred without calling activateCredential!
    const recheckFail = await verifyAndActivateGoCredential({
      dataDir,
      listGoCredentials: async () => { throw new Error("server unreachable"); },
      activateCredential: activateSpy,
      expectedActiveId: "cred_1",
      bestId: "cred_2",
    });
    expect(recheckFail.status).toBe("deferred");
    expect(activateSpy).not.toHaveBeenCalled();

    // 2. Lock already held by live process -> deferred without calling activateCredential!
    const locksDir = path.join(dataDir, "locks");
    fs.mkdirSync(locksDir, { recursive: true });
    const held = acquireIndexLock(path.join(locksDir, "go-rotation.lock"));
    try {
      const lockBusy = await verifyAndActivateGoCredential({
        dataDir,
        listGoCredentials: async () => [
          { id: "cred_1", integrationID: "opencode", label: "A1", active: true, value: { apiKey: "k1" } },
        ],
        activateCredential: activateSpy,
        expectedActiveId: "cred_1",
        bestId: "cred_2",
      });
      expect(lockBusy.status).toBe("deferred");
      expect(activateSpy).not.toHaveBeenCalled();
    } finally {
      releaseIndexLock(held);
    }
  });

  it("AOM-R07 + AOM-R08: warns on undeclared modality, re-validates attachments at dispatch, and passes skills[] on rotated resume", async () => {
    const root = makeTmpDir();
    const imgPath = path.join(root, "pic.png");
    fs.writeFileSync(imgPath, SAMPLE_PNG);
    const validated = validateTaskAttachments(root, ["pic.png"], [root]);

    const warnings: string[] = [];
    const undeclaredModel: ModelInfo = {
      id: "opencode-go/unknown-caps",
      providerID: "opencode-go",
      modelID: "unknown-caps",
      name: "Unknown Caps",
      isFree: false,
      supportsTools: true,
      variants: [],
    };
    const cand: ModelRef = { providerID: "opencode-go", modelID: "unknown-caps" };
    filterModelsForAttachments([cand], new Map([[undeclaredModel.id, undeclaredModel]]), validated, warnings);
    expect(warnings.some((w) => /did not declare inputModalities/i.test(w))).toBe(true);

    // Delete file before dispatch -> revalidateFiles MUST fail before calling promptSession!
    fs.unlinkSync(imgPath);
    const promptSpy = vi.fn(async () => undefined);
    await expect(
      dispatchPromptWithNativeAttachments({
        client: { promptSession: promptSpy } as unknown as OpenCodeClient,
        sessionId: "ses_1",
        text: "Inspect",
        messageId: "msg_1",
        files: validated.map((v) => v.fileAttachment),
        revalidateFiles: () => validateTaskAttachments(root, ["pic.png"], [root]).map((v) => v.fileAttachment),
        warnings: [],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/does not exist/i);
    expect(promptSpy).not.toHaveBeenCalled();

    // AOM-R08: Rotated session passes OpenCode-only skills[] on promptSession!
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    const promptCalls: Array<Record<string, unknown>> = [];
    let sidSeq = 0;
    const client = makeMockClient({
      listSkills: vi.fn(async () => [{ id: "native-only-r08", description: "Native only" }]),
      createSession: vi.fn(async () => ({ id: `ses_r08_${++sidSeq}` })),
      promptSession: vi.fn(async (_sid: string, input: Record<string, unknown>) => { promptCalls.push(input); }),
      getSessionContext: vi.fn(async () => [
        { role: "assistant", id: `msg_${sidSeq}`, tokens: { input: 85_000, output: 100 }, content: [{ type: "text", text: "Done" }] },
      ]),
    });
    const runner = makeTestRunner(dataDir, client);

    const first = await runner.runSync(
      { role: "explorer", prompt: "Start", cwd, skills: ["native-only-r08"] },
      { mcpRoots: [cwd] },
    );
    const steered = await runner.steerTask(first.taskId, "Continue", "steer", undefined, [cwd]);
    expect(steered.rotatedSession).toBe(true);
    await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[1].skills).toEqual([{ id: "native-only-r08" }]);
  });

  it("AOM-R09: isolates progress notifications strictly between two concurrent invocations with separate tokens", async () => {
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    const listeners = new Set<(ev: { type: string; properties?: Record<string, unknown> }) => void>();
    let releaseWait!: () => void;
    const gate = new Promise<void>((r) => { releaseWait = r; });
    const client = makeMockClient({
      subscribeEvents: vi.fn((fn: (ev: { type: string; properties?: Record<string, unknown> }) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      }),
      promptSession: vi.fn(async (sid: string) => {
        for (const fn of listeners) {
          fn({ type: "message.part.delta", properties: { sessionID: sid, delta: "working" } });
        }
      }),
      waitSession: vi.fn(async () => { await gate; }),
    });
    const runner = makeTestRunner(dataDir, client);

    const msgsA: string[] = [];
    const msgsB: string[] = [];
    const runA = withLiveProgress(
      runner,
      {
        signal: new AbortController().signal,
        _meta: { progressToken: "tokA" },
        sendNotification: async (n) => { msgsA.push(String((n.params as { message?: string }).message ?? "")); },
      },
      (onTaskLaunched) => runner.runSync({ role: "explorer", prompt: "Task A", cwd }, { mcpRoots: [cwd], onTaskLaunched }),
    );
    const runB = withLiveProgress(
      runner,
      {
        signal: new AbortController().signal,
        _meta: { progressToken: "tokB" },
        sendNotification: async (n) => { msgsB.push(String((n.params as { message?: string }).message ?? "")); },
      },
      (onTaskLaunched) => runner.runSync({ role: "architect", prompt: "Task B", cwd }, { mcpRoots: [cwd], onTaskLaunched }),
    );

    await new Promise((r) => setTimeout(r, 80));
    releaseWait();
    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.status).toBe("completed");
    expect(resB.status).toBe("completed");
    expect(msgsA.length).toBeGreaterThan(0);
    expect(msgsB.length).toBeGreaterThan(0);
    // Token A must NEVER receive architect (Task B) progress, and Token B must NEVER receive explorer (Task A)!
    expect(msgsA.every((m) => m.includes("Maestro [1]: explorer(") && !m.includes("architect("))).toBe(true);
    expect(msgsB.every((m) => m.includes("Maestro [1]: architect(") && !m.includes("explorer("))).toBe(true);
  });
});
