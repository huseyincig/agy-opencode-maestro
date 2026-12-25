import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBatch } from "../src/batch.js";
import {
  DEFAULT_BATCH_TIMEOUT_MS,
  DEFAULT_DIFF_MAX_CHARS,
  loadEffectiveConfig,
  resolveEffectiveConfigFromFiles,
} from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createExecutionDeadline, effectiveStallWindowMs } from "../src/runner/helpers.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { computeStallState } from "../src/runner/task-store.js";
import type { ManagedTask } from "../src/runner/types.js";
import type { ModelInfo, TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("Slice C2 knife-edge limits", () => {
  it("unifies stall window 3x phases and active work across helper, watchdog and stale flag", async () => {
    expect(effectiveStallWindowMs(120_000, "running", 0, 0)).toBe(120_000);
    for (const phase of ["receiving_reasoning", "streaming_output", "compacting"]) {
      expect(effectiveStallWindowMs(120_000, phase, 0, 0)).toBe(360_000);
    }
    expect(effectiveStallWindowMs(120_000, "running", 1, 0)).toBe(360_000);
    expect(effectiveStallWindowMs(120_000, "running", 0, 1)).toBe(360_000);

    const start = Date.now();
    const baseStallMs = 120;
    const quietReasoning = {
      phase: "receiving_reasoning",
      stallThresholdMs: baseStallMs,
      lastEventAt: start,
      lastProgressAt: start,
      abortController: new AbortController(),
    } as unknown as ManagedTask;
    const quietRunning = {
      phase: "running",
      stallThresholdMs: baseStallMs,
      lastEventAt: start,
      lastProgressAt: start,
      abortController: new AbortController(),
    } as unknown as ManagedTask;
    const reasoningDeadline = createExecutionDeadline({
      managed: quietReasoning,
      baseTimeoutMs: 10_000,
      explicitTimeout: false,
      hardCapMs: 10_000,
    });
    const runningDeadline = createExecutionDeadline({
      managed: quietRunning,
      baseTimeoutMs: 10_000,
      explicitTimeout: false,
      hardCapMs: 10_000,
    });
    reasoningDeadline.startExecution(start);
    runningDeadline.startExecution(start);

    await sleep(200); // Between 1x (120ms) and 3x (360ms) stall threshold.
    reasoningDeadline.clear();
    runningDeadline.clear();
    expect(quietReasoning.abortController.signal.aborted).toBe(false);
    expect(quietRunning.abortController.signal.aborted).toBe(true);

    const now = start + 200;
    expect(computeStallState({ ...quietReasoning, status: "running" } as ManagedTask, now).stale).toBe(false);
    expect(computeStallState({ ...quietRunning, status: "running" } as ManagedTask, now).stale).toBe(true);
  });

  it("resolves batchDefaultTimeoutMs and diffMaxChars defaults, overrides, validation and clamping", () => {
    expect(DEFAULT_BATCH_TIMEOUT_MS).toBe(1_800_000);
    expect(DEFAULT_DIFF_MAX_CHARS).toBe(128_000);
    const dataDir = makeTmp("aom-lh-cfg-data-");
    const wsDir = makeTmp("aom-lh-cfg-ws-");
    const fresh = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(fresh.batchDefaultTimeoutMs).toBe(1_800_000);
    expect(fresh.diffMaxChars).toBe(128_000);

    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { batchDefaultTimeoutMs: 300_000, diffMaxChars: 160_000 } }),
    );
    const overridden = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(overridden.batchDefaultTimeoutMs).toBe(300_000);
    expect(overridden.diffMaxChars).toBe(160_000);

    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { batchDefaultTimeoutMs: 5_000, diffMaxChars: 500_000 } }),
    );
    const invalid = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(invalid.batchDefaultTimeoutMs).toBe(1_800_000);
    expect(invalid.diffMaxChars).toBe(128_000);
    expect(invalid.warnings.some((w) => w.includes("Invalid config file"))).toBe(true);

    const clamped = resolveEffectiveConfigFromFiles({
      global: { batchDefaultTimeoutMs: 9_999_999, diffMaxChars: 1 },
    });
    expect(clamped.batchDefaultTimeoutMs).toBe(1_800_000);
    expect(clamped.diffMaxChars).toBe(4_000);
  });

  it("uses batchDefaultTimeoutMs (default 1800s, config-overridable) and honors explicit timeoutMs", async () => {
    const okResult: TaskResult = {
      taskId: "tsk_batch",
      role: "explorer",
      baseRole: "explorer",
      status: "completed",
      modelUsed: "mock/m1",
      fallbackUsed: false,
      durationMs: 1,
      skillsInjected: [],
      summary: "ok",
      truncated: false,
      logPath: "",
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      warnings: [],
    };
    const runWith = async (
      runner: unknown,
      opts: { timeoutMs?: number } = {},
    ): Promise<number | undefined> => {
      let seen: number | undefined;
      const base = runner as { runSync?: unknown };
      const fake = {
        ...(runner as Record<string, unknown>),
        runSync: async (input: { timeoutMs?: number; hardCapMs?: number }) => {
          expect(input.timeoutMs).toBeUndefined();
          seen = input.hardCapMs;
          return { ...okResult };
        },
      };
      void base;
      await executeBatch(fake as never, {
        tasks: [{ id: "a", role: "explorer", prompt: "x" }],
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      return seen;
    };

    const defaultTimeout = await runWith({});
    expect(defaultTimeout).toBeGreaterThan(1_790_000);
    expect(defaultTimeout).toBeLessThanOrEqual(1_800_000);

    const configuredTimeout = await runWith({
      getConfig: () => ({ global: { batchDefaultTimeoutMs: 420_000 } }),
    });
    expect(configuredTimeout).toBeGreaterThan(410_000);
    expect(configuredTimeout).toBeLessThanOrEqual(420_000);

    // Real TaskRunner-like shape without getConfig(): resolve from state.dataDir config file.
    const dataDir = makeTmp("aom-lh-batch-data-");
    const wsDir = makeTmp("aom-lh-batch-ws-");
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { batchDefaultTimeoutMs: 300_000 } }),
    );
    const fileConfigured = await runWith({ state: { dataDir } });
    expect(fileConfigured).toBeGreaterThan(290_000);
    expect(fileConfigured).toBeLessThanOrEqual(300_000);
    void wsDir;

    const explicitTimeout = await runWith(
      { getConfig: () => ({ global: { batchDefaultTimeoutMs: 420_000 } }) },
      { timeoutMs: 5_000 },
    );
    expect(explicitTimeout).toBeGreaterThan(4_900);
    expect(explicitTimeout).toBeLessThanOrEqual(5_000);
  });

  it("defaults reviewer diff cap to 128000 chars while honoring explicit maxChars", () => {
    const repo = makeTmp("aom-lh-diff-");
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "big.ts"), "export const initial = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);
    const lines = Array.from({ length: 800 }, (_, i) =>
      i === 0
        ? `export const DIFF_FIRST_MARKER = "${"a".repeat(60)}";`
        : i === 799
          ? `export const DIFF_LAST_MARKER_799 = "${"z".repeat(60)}";`
          : `export const generated_${i} = "${"x".repeat(60)}";`,
    );
    fs.writeFileSync(path.join(repo, "src", "big.ts"), `${lines.join("\n")}\n`);

    const full = captureReviewerGitDiff(repo, { mode: "working-tree" });
    expect(full.warning).toBeUndefined();
    expect(full.fenced).toContain("DIFF_FIRST_MARKER");
    expect(full.fenced).toContain("DIFF_LAST_MARKER_799");

    const explicit = captureReviewerGitDiff(repo, { mode: "working-tree", maxChars: 20_000 });
    expect(explicit.warning).toContain("truncated at 20000 chars");
    expect(explicit.fenced).not.toContain("DIFF_LAST_MARKER_799");
  });

  it("passes config.diffMaxChars into architect reviewer diffs and honors per-call maxChars override", async () => {
    const dataDir = makeTmp("aom-lh-exec-data-");
    const workDir = makeTmp("aom-lh-exec-work-");
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    git(workDir, ["init", "-q"]);
    git(workDir, ["config", "user.email", "test@example.com"]);
    git(workDir, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(workDir, "src", "feature.ts"), "export const initial = 1;\n");
    git(workDir, ["add", "."]);
    git(workDir, ["commit", "-q", "-m", "init"]);
    const lines = Array.from({ length: 800 }, (_, i) =>
      i === 0
        ? `export const DIFF_FIRST_MARKER = "${"a".repeat(60)}";`
        : i === 799
          ? `export const DIFF_LAST_MARKER_799 = "${"z".repeat(60)}";`
          : `export const generated_${i} = "${"x".repeat(60)}";`,
    );
    fs.writeFileSync(path.join(workDir, "src", "feature.ts"), `${lines.join("\n")}\n`);

    const writeConfig = (globalExtra: Record<string, unknown> = {}): void => {
      fs.writeFileSync(
        path.join(dataDir, "config.json"),
        JSON.stringify({
          global: { allowedExternalRoots: [workDir], ...globalExtra },
          roles: { architect: { model: "mock/m1", fallbacks: ["mock/m1"] } },
        }),
      );
    };
    writeConfig();

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    let capturedInstructions = "";
    let sidSeq = 0;
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_lh_${++sidSeq}` }),
      putSessionInstruction: async (_sid: string, key: string, value: string) => {
        if (key === "agy-role") capturedInstructions = value;
      },
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async (sid: string) => [
        {
          info: { id: `msg_${sid}`, role: "assistant", cost: 0.01, tokens: { input: 20, output: 10 } },
          parts: [{ type: "text", text: "Review complete." }],
        },
      ],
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

    const runReview = async (gitDiffScope: { mode: "working-tree"; maxChars?: number }) => {
      capturedInstructions = "";
      const res = await runner.runSync(
        { role: "architect", prompt: "Review working tree diff", cwd: workDir, gitDiffScope },
        { mcpRoots: [workDir] },
      );
      expect(res.status).toBe("completed");
      return capturedInstructions;
    };

    const defaultInstr = await runReview({ mode: "working-tree" });
    expect(defaultInstr).toContain("DIFF_LAST_MARKER_799");

    writeConfig({ diffMaxChars: 20_000 });
    const configCapped = await runReview({ mode: "working-tree" });
    expect(configCapped).not.toContain("DIFF_LAST_MARKER_799");
    expect(configCapped).toContain("truncated at 20000 chars");

    const explicitOverride = await runReview({ mode: "working-tree", maxChars: 128_000 });
    expect(explicitOverride).toContain("DIFF_LAST_MARKER_799");
  });
});
