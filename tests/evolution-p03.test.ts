import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { buildHandoffContext, type HandoffSource } from "../src/runner/handoff.js";
import { captureEvidenceSnapshot, classifyEvidenceFreshness } from "../src/runner/handoff-freshness.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-p03-"));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P03 F-05: revision and file-fingerprint evidence freshness", () => {
  it("classifies valid, stale (uncommitted edit), missing, isolated, and unverified states accurately", () => {
    const repo = makeTmpDir();
    const head = initGitRepo(repo);
    const snap = captureEvidenceSnapshot(repo, ["a.ts", "b.ts"]);
    expect(snap.revision).toBe(head);
    expect(snap.fileFingerprints?.["a.ts"]).toMatch(/^[a-f0-9]{16}$/);

    // 1. Valid (unchanged file)
    expect(
      classifyEvidenceFreshness({
        filePath: "a.ts",
        artifactScope: "shared-workspace",
        consumerCwd: repo,
        recordedFingerprint: snap.fileFingerprints?.["a.ts"],
        recordedRevision: head,
        currentRevision: head,
      }),
    ).toBe("valid");

    // 2. Stale on uncommitted working-tree edit (even though HEAD did NOT move!)
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 999;\n");
    expect(
      classifyEvidenceFreshness({
        filePath: "a.ts",
        artifactScope: "shared-workspace",
        consumerCwd: repo,
        recordedFingerprint: snap.fileFingerprints?.["a.ts"],
        recordedRevision: head,
        currentRevision: head,
      }),
    ).toBe("stale");

    // 3. Missing when deleted
    fs.unlinkSync(path.join(repo, "b.ts"));
    expect(
      classifyEvidenceFreshness({
        filePath: "b.ts",
        artifactScope: "shared-workspace",
        consumerCwd: repo,
        recordedFingerprint: snap.fileFingerprints?.["b.ts"],
        recordedRevision: head,
        currentRevision: head,
      }),
    ).toBe("missing");

    // 4. Isolated when artifactScope is isolated-worktree
    expect(
      classifyEvidenceFreshness({
        filePath: "a.ts",
        artifactScope: "isolated-worktree",
        consumerCwd: repo,
        recordedFingerprint: snap.fileFingerprints?.["a.ts"],
      }),
    ).toBe("isolated");

    // 5. Unverified when no fingerprint exists and HEAD didn't move (or ambiguous workspace)
    expect(
      classifyEvidenceFreshness({
        filePath: "a.ts",
        artifactScope: "shared-workspace",
        consumerCwd: repo,
        recordedRevision: head,
        currentRevision: head,
      }),
    ).toBe("unverified");
  });

  it("annotates handoff output with freshness tags when rendering upstream sources", () => {
    const repo = makeTmpDir();
    const head = initGitRepo(repo);
    const snap = captureEvidenceSnapshot(repo, ["a.ts", "b.ts"]);
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 42;\n"); // becomes stale
    // b.ts remains valid

    const upstream: HandoffSource = {
      taskId: "tsk_upstream_1",
      role: "explorer",
      status: "completed",
      sourceWorkspace: repo,
      sourceRevision: snap.revision,
      fileFingerprints: snap.fileFingerprints,
      artifactScope: "shared-workspace",
      summary: "Found issue in a.ts and checked b.ts",
      truncated: false,
      findings: [{ severity: "important", file: "a.ts", line: 1, message: "Check constant a" }],
      filesChanged: ["b.ts"],
      warnings: [],
      references: [
        { path: "a.ts", line: 1, revision: head, artifactScope: "shared-workspace" },
        { path: "b.ts", revision: head, artifactScope: "shared-workspace" },
      ],
    };

    const fenced = buildHandoffContext(
      { tasks: new Map(), runLogs: { getTaskRecord: () => undefined } } as never,
      undefined,
      [],
      { cwd: repo, workspaceRoots: [repo] },
      [upstream],
    );

    expect(fenced).toBeDefined();
    expect(fenced).toContain(`revision: ${head}`);
    expect(fenced).toMatch(/a\.ts:1.*\[stale/);
    expect(fenced).toMatch(/b\.ts.*\[valid\]/);
  });
});

describe("P03 F-08: verified session unarchive, native context saturation, and rotation metadata", () => {
  function setupRunnerForResume(opts: {
    contextLimit?: number;
    sessionTokens?: { input: number; cacheRead?: number; cacheWrite?: number };
    failUnarchive?: boolean;
  }) {
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    let createCount = 0;
    let promptCount = 0;
    const unarchiveCalls: string[] = [];
    const messagesBySession = new Map<string, unknown[]>();

    const modelsList: ModelInfo[] = [
      {
        id: "opencode-go/beam-contributor",
        providerID: "opencode-go",
        modelID: "beam-contributor",
        name: "Beam",
        isFree: false,
        contextLimit: opts.contextLimit ?? 100_000,
        supportsTools: true,
        variants: ["high", "xhigh", "max"],
      },
    ];

    const client = {
      listModels: vi.fn(async () => modelsList),
      getDefaultModel: vi.fn(async () => null),
      listAgents: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      createSession: vi.fn(async () => {
        createCount++;
        const id = `ses_run_${createCount}`;
        messagesBySession.set(id, []);
        return { id };
      }),
      putSessionInstruction: vi.fn(async () => undefined),
      promptSession: vi.fn(async (sid: string) => {
        promptCount++;
        const list = messagesBySession.get(sid) ?? [];
        list.push({
          role: "assistant",
          id: `msg_a_${promptCount}`,
          tokens: {
            input: opts.sessionTokens?.input ?? 1_000,
            output: 200,
            cache: {
              read: opts.sessionTokens?.cacheRead ?? 0,
              write: opts.sessionTokens?.cacheWrite ?? 0,
            },
          },
          content: [{ type: "text", text: `Turn ${promptCount} output` }],
        });
        messagesBySession.set(sid, list);
      }),
      waitSession: vi.fn(async () => undefined),
      listActiveSessions: vi.fn(async () => []),
      getSessionContext: vi.fn(async (sid: string) => [...(messagesBySession.get(sid) ?? [])]),
      getSessionDiff: vi.fn(async () => []),
      updateSession: vi.fn(async (sid: string, patch: { archived?: boolean }) => {
        if (patch.archived === false) {
          unarchiveCalls.push(sid);
          if (opts.failUnarchive) {
            throw new OpenCodeHttpError(404, "Session not found", "not found");
          }
        }
      }),
      interruptSession: vi.fn(async () => ({ interrupted: true })),
      subscribeEvents: vi.fn(() => () => undefined),
      waitEventStreamReady: vi.fn(async () => true),
      close: vi.fn(),
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: () => Promise.resolve(client),
      models,
      cooldowns,
      runLogs,
    });
    return { runner, cwd, unarchiveCalls };
  }

  it("reuses compatible healthy session and reports sessionReused=true", async () => {
    const { runner, cwd, unarchiveCalls } = setupRunnerForResume({
      contextLimit: 100_000,
      sessionTokens: { input: 5_000, cacheRead: 10_000 },
    });
    const first = await runner.runSync({ role: "explorer", prompt: "First look", cwd }, { mcpRoots: [cwd] });
    expect(first.status).toBe("completed");

    const steered = await runner.steerTask(first.taskId, "Follow-up check", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(true);
    expect(steered.rotatedSession).toBeUndefined();
    expect(steered.sessionId).toBe(first.sessionId);
    expect(unarchiveCalls).toContain(first.sessionId);
    const done = await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    expect(done.completed[0]?.status).toBe("completed");
  });

  it("rotates cleanly with rotationReason=session_unarchive_failed when archived session returns 404", async () => {
    const { runner, cwd } = setupRunnerForResume({
      contextLimit: 100_000,
      sessionTokens: { input: 2_000 },
      failUnarchive: true,
    });
    const first = await runner.runSync({ role: "explorer", prompt: "First look", cwd }, { mcpRoots: [cwd] });
    const steered = await runner.steerTask(first.taskId, "Continue", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(false);
    expect(steered.rotatedSession).toBe(true);
    expect(steered.rotationReason).toBe("session_unarchive_failed");
    expect(steered.sessionId).not.toBe(first.sessionId);
    const done = await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    expect(done.completed[0]?.status).toBe("completed");
  });

  it("rotates cleanly with rotationReason=context_saturated when native session token usage >= 80% of contextLimit", async () => {
    const { runner, cwd } = setupRunnerForResume({
      contextLimit: 100_000,
      sessionTokens: { input: 15_000, cacheRead: 70_000 }, // 85,000 / 100,000 = 85%
    });
    const first = await runner.runSync({ role: "explorer", prompt: "Large analysis", cwd }, { mcpRoots: [cwd] });
    const steered = await runner.steerTask(first.taskId, "Next step", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(false);
    expect(steered.rotatedSession).toBe(true);
    expect(steered.rotationReason).toBe("context_saturated");
    expect(steered.sessionId).not.toBe(first.sessionId);
    const done = await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    expect(done.completed[0]?.status).toBe("completed");
  });
});
