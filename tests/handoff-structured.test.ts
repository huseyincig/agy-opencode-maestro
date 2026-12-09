import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeBatch } from "../src/batch.js";
import { RunLogStore, type PersistedTaskRecord } from "../src/run-log.js";
import {
  buildHandoffContext,
  projectTaskResultToHandoffSource,
  renderStructuredHandoff,
  type HandoffSource,
} from "../src/runner/handoff.js";
import type { TaskInput, TaskRunner } from "../src/runner.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "t1", role: "coder", baseRole: "coder", status: "completed", modelUsed: "mock/m",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...overrides,
  };
}

function makeManaged(
  taskId: string,
  result: TaskResult,
  cwd: string,
  opts: { workspaceRoots?: string[]; worktreePath?: string; pendingQuestion?: string } = {},
): ManagedTask {
  return {
    taskId, role: result.role, baseRole: result.baseRole ?? result.role, cwd,
    ...(opts.workspaceRoots ? { workspaceRoots: opts.workspaceRoots } : {}),
    ...(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}),
    ...(opts.pendingQuestion ? { pendingQuestion: opts.pendingQuestion } : {}),
    writeScopeRecorded: true, modelUsed: result.modelUsed, stallThresholdMs: 60_000,
    status: result.status, phase: result.status, turnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
    startedAt: 1, lastEventAt: 1, toolCount: 0, recentBreadcrumbs: [],
    abortController: new AbortController(), promise: Promise.resolve(result), result,
  } as unknown as ManagedTask;
}

function makeState(store: RunLogStore, tasks: ManagedTask[] = []): RunnerState {
  return { tasks: new Map(tasks.map((task) => [task.taskId, task])), runLogs: store } as unknown as RunnerState;
}

function makeRecord(taskId: string, cwd: string, overrides: Partial<PersistedTaskRecord> = {}): PersistedTaskRecord {
  return {
    taskId, role: "coder", baseRole: "coder", cwd, modelUsed: "mock/m", status: "completed",
    startedAt: 1, durationMs: 1, toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], summaryExcerpt: "", logPath: `/tmp/${taskId}.jsonl`, ...overrides,
  };
}

function fenceContent(fenced: string): string {
  return fenced.split("\n").slice(1, -1).join("\n");
}

describe("unified structured handoff (P01)", () => {
  it("renders the same structured evidence through batch dependsOn and explicit handoffFromTaskIds", async () => {
    const workDir = makeTmp("aom-p01-parity-");
    const producer = makeResult({
      taskId: "t_prod", role: "sentinel", baseRole: "sentinel", status: "completed",
      summary: "producer summary", filesChanged: ["src/auth.ts", "src/extra file.ts"],
      warnings: ["material warning"], error: "not fatal for read-only producer",
      structured: {
        findings: [{ severity: "critical", file: "src/auth.ts", line: 42, message: "Missing authorization check" }],
        verification: {
          ok: true, passed: 4, failingTests: [], verifiedByToolEvents: true,
          verifiedCommands: [{ command: "npm test", exitCode: 0 }],
        },
      },
    });
    let captured: HandoffSource[] | undefined;
    const runner = {
      runSync: async (input: TaskInput) => {
        if (input.prompt === "producer") return producer;
        captured = input.upstreamSources;
        return makeResult({ taskId: "t_consumer", role: "writer", baseRole: "writer" });
      },
    } as unknown as TaskRunner;
    await executeBatch(runner, {
      tasks: [
        { id: "p", role: "sentinel", prompt: "producer", cwd: workDir },
        { id: "c", role: "writer", prompt: "consumer", cwd: workDir, dependsOn: ["p"] },
      ],
    });
    expect(captured).toHaveLength(1);
    const batchFenced = renderStructuredHandoff(captured!).fenced ?? "";
    const state = makeState(new RunLogStore(path.join(workDir, "data")), [
      makeManaged("t_prod", producer, workDir, { workspaceRoots: [workDir] }),
    ]);
    const explicitFenced = buildHandoffContext(state, ["t_prod"], [], {
      cwd: workDir, workspaceRoots: [workDir],
    }) ?? "";
    for (const rendered of [batchFenced, explicitFenced]) {
      expect(rendered).toContain("Source task: t_prod");
      expect(rendered).toContain("status: completed");
      expect(rendered).toContain("Missing authorization check @ src/auth.ts:42");
      expect(rendered).toContain("Verification (tool-observed): ok=true");
      expect(rendered).toContain("npm test -> exit 0");
      expect(rendered).toContain("src/extra file.ts");
      expect(rendered).toContain("material warning");
    }
  });

  it("deduplicates a producer referenced by both dependsOn and handoffFromTaskIds, preserving the batch alias", () => {
    const workDir = makeTmp("aom-p01-dedupe-");
    const result = makeResult({ taskId: "t_dup", status: "completed", summary: "dup summary" });
    const state = makeState(new RunLogStore(path.join(workDir, "data")), [
      makeManaged("t_dup", result, workDir, { workspaceRoots: [workDir] }),
    ]);
    const upstream = projectTaskResultToHandoffSource(result, { sourceWorkspace: workDir, batchItemId: "batch-a" });
    const fenced = buildHandoffContext(state, ["t_dup"], [], { cwd: workDir, workspaceRoots: [workDir] }, [upstream]) ?? "";
    expect(fenced.split("Source task: t_dup").length - 1).toBe(1);
    expect(fenced).toContain("batchItem: batch-a");
  });

  it("keeps failed verification, warnings, findings and changed files under long-prose budget pressure", () => {
    const workDir = makeTmp("aom-p01-budget-");
    const result = makeResult({
      taskId: "t_big", status: "failed", summary: "Long prose. ".repeat(4_000),
      filesChanged: ["src/big.ts"], warnings: ["material warning: verify migration"],
      structured: {
        findings: [{ severity: "critical", file: "src/big.ts", line: 7, message: "critical finding survives" }],
        verification: {
          ok: false, failingTests: ["tests/critical.test.ts"], verifiedByToolEvents: true,
          verifiedCommands: [{ command: "npm test", exitCode: 1 }],
        },
      },
    });
    const rendered = renderStructuredHandoff([
      projectTaskResultToHandoffSource(result, { sourceWorkspace: workDir }),
    ]);
    const fenced = rendered.fenced ?? "";
    expect(rendered.sourceTaskIds).toEqual(["t_big"]);
    expect(rendered.renderedChars).toBeLessThanOrEqual(16_000);
    expect(rendered.omittedCount).toBeGreaterThan(0);
    expect(fenced).toContain("Source task: t_big");
    expect(fenced).toContain("Verification (tool-observed): ok=false");
    expect(fenced).toContain("tests/critical.test.ts");
    expect(fenced).toContain("material warning");
    expect(fenced).toContain("critical finding survives");
    expect(fenced).toContain("src/big.ts");
    expect(fenced).toMatch(/omitted|truncated/i);
  });

  it("redacts before truncation and wraps output in a random nonce fence", () => {
    const workDir = makeTmp("aom-p01-redact-");
    const secret = `sk-${"A".repeat(40)}`;
    const base = projectTaskResultToHandoffSource(makeResult({ taskId: "t_secret" }), { sourceWorkspace: workDir });
    const opts = { maxTotalChars: 1_600, maxPerSourceChars: 700 };
    const skeleton = fenceContent(renderStructuredHandoff([{ ...base, summary: "" }], opts).fenced ?? "");
    const room = opts.maxPerSourceChars - skeleton.length;
    const markerLength = "\n...[handoff summary for task t_secret truncated: omitted 0000 chars]".length;
    expect(room).toBeGreaterThan(markerLength + 20);
    const prefix = ".".repeat(room - markerLength - 4);
    const summary = `${prefix}${secret}${"y".repeat(600)}`;
    const fenced = renderStructuredHandoff([{ ...base, summary }], opts).fenced ?? "";
    expect(fenced).not.toContain(secret);
    expect(fenced).not.toMatch(/sk-[A-Za-z0-9_-]{4,}/);
    expect(fenced).toMatch(/<<<AOM_UNTRUSTED_HANDOFF_[0-9a-f]{24}>>>/);
    expect(fenced).toMatch(/<<<END_AOM_UNTRUSTED_HANDOFF_[0-9a-f]{24}>>>/);
  });

  it("handoffs a historical persisted task without in-memory state but rejects missing or foreign workspaces", () => {
    const root = makeTmp("aom-p01-history-");
    const workDir = path.join(root, "work");
    const foreignDir = path.join(root, "foreign");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    const store = new RunLogStore(path.join(root, "data"));
    store.saveTaskRecord(makeRecord("tsk_hist", workDir, {
      summaryExcerpt: "historical summary", filesChanged: ["src/hist.ts"], warnings: ["hist warning"],
      structured: {
        findings: [{ severity: "important", file: "src/hist.ts", line: 3, message: "historical finding" }],
        verification: { ok: false, failingTests: ["tests/hist.test.ts"], verifiedByToolEvents: true },
      },
      verification: { ok: false, failedTests: ["tests/hist.test.ts"], verifiedByToolEvents: true, commands: ["npm test"] },
    }));
    store.saveTaskRecord(makeRecord("tsk_missing_ws", "", { summaryExcerpt: "SHOULD_NOT_LEAK" }));
    store.saveTaskRecord(makeRecord("tsk_foreign", foreignDir, {
      workspaceRoots: [foreignDir], summaryExcerpt: "FOREIGN_SECRET_SHOULD_NOT_LEAK",
    }));
    const state = makeState(store);
    const warnings: string[] = [];
    const fenced = buildHandoffContext(state, ["tsk_hist"], warnings, { cwd: workDir, workspaceRoots: [workDir] });
    expect(warnings).toEqual([]);
    expect(fenced).toContain("historical summary");
    expect(fenced).toContain("historical finding @ src/hist.ts:3");
    expect(fenced).toContain("Verification (tool-observed): ok=false");
    expect(fenced).toContain("tests/hist.test.ts");
    expect(fenced).toContain("src/hist.ts");
    expect(fenced).toContain("hist warning");
    const missingWarnings: string[] = [];
    expect(buildHandoffContext(state, ["tsk_missing_ws"], missingWarnings, {
      cwd: workDir, workspaceRoots: [workDir],
    })).toBeUndefined();
    expect(missingWarnings.join(" ")).toMatch(/workspace/i);
    const foreignWarnings: string[] = [];
    expect(buildHandoffContext(state, ["tsk_foreign"], foreignWarnings, {
      cwd: workDir, workspaceRoots: [workDir],
    })).toBeUndefined();
    expect(foreignWarnings.join(" ")).toMatch(/outside|boundary/i);
    expect(foreignWarnings.join(" ")).not.toContain("FOREIGN_SECRET_SHOULD_NOT_LEAK");
  });

  it("labels isolated worktree artifacts and preserves exact whitespace-bearing filenames", () => {
    const workDir = makeTmp("aom-p01-worktree-");
    const result = makeResult({
      taskId: "t_wt", filesChanged: ["src/with  double spaces.ts", "src/normal.ts"], summary: "worktree work",
    });
    const fenced = renderStructuredHandoff([
      projectTaskResultToHandoffSource(result, { sourceWorkspace: workDir, isolatedWorktree: true }),
    ]).fenced ?? "";
    expect(fenced).toContain("artifactScope: isolated-worktree");
    expect(fenced).toMatch(/not automatically merged/i);
    expect(fenced).toContain("src/with  double spaces.ts");
    expect(fenced).toContain("src/normal.ts");
  });

  it("lets explicit handoff inspect a failed producer without making a failed DAG dependency ready and keeps the fast path empty", async () => {
    const workDir = makeTmp("aom-p01-failed-");
    const prompts: string[] = [];
    const failedProducer = makeResult({
      taskId: "t_fail", role: "explorer", baseRole: "explorer", status: "failed", error: "boom",
      summary: "partial producer output", warnings: ["failed warning"],
      structured: {
        findings: [{ severity: "important", file: "src/fail.ts", line: 9, message: "failed finding" }],
        verification: { ok: false, failingTests: ["tests/fail.test.ts"], verifiedByToolEvents: true },
      },
    });
    const runner = {
      runSync: async (input: TaskInput) => {
        prompts.push(input.prompt);
        return input.prompt === "fail" ? failedProducer : makeResult({ taskId: "t_dep", status: "completed" });
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(runner, {
      tasks: [
        { id: "a", role: "explorer", prompt: "fail", cwd: workDir },
        { id: "b", role: "explorer", prompt: "dependent", cwd: workDir, dependsOn: ["a"] },
      ],
    });
    expect(batch.results[0].status).toBe("failed");
    expect(batch.results[1].status).toBe("failed");
    expect(prompts).not.toContain("dependent");

    const state = makeState(new RunLogStore(path.join(workDir, "data")), [
      makeManaged("t_fail", failedProducer, workDir, { workspaceRoots: [workDir] }),
    ]);
    const fenced = buildHandoffContext(state, ["t_fail"], [], { cwd: workDir, workspaceRoots: [workDir] }) ?? "";
    expect(fenced).toContain("status: failed");
    expect(fenced).toContain("Error: boom");
    expect(fenced).toContain("Verification (tool-observed): ok=false");
    expect(fenced).toContain("tests/fail.test.ts");
    expect(fenced).toContain("failed finding @ src/fail.ts:9");
    expect(fenced).toContain("failed warning");

    expect(buildHandoffContext(state, undefined, [], { cwd: workDir, workspaceRoots: [workDir] })).toBeUndefined();
    expect(renderStructuredHandoff([])).toEqual({ sourceTaskIds: [], renderedChars: 0, omittedCount: 0 });
    let fastPathSources: HandoffSource[] | undefined | null = null;
    const fastRunner = {
      runSync: async (input: TaskInput) => {
        fastPathSources = input.upstreamSources;
        return makeResult({ taskId: "t_fast", status: "completed" });
      },
    } as unknown as TaskRunner;
    await executeBatch(fastRunner, { tasks: [{ id: "solo", role: "explorer", prompt: "solo", cwd: workDir }] });
    expect(fastPathSources).toBeUndefined();
  });
});
