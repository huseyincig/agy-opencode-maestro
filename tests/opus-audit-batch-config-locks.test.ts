import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeBatch } from "../src/batch.js";
import {
  isBlanketDiffExcludePattern,
  resolveEffectiveConfigFromFiles,
  type ConfigFile,
} from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { registerTaskTools } from "../src/mcp/task-tools.js";
import { compileRolePermissions, SHELL_SAFETY_DENY_PATTERNS } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { acquireIndexLock, reclaimIfStale, releaseIndexLock } from "../src/run-log-lock.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import { createExecContext } from "../src/runner/exec-context.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { cancelTask } from "../src/runner/session-control.js";
import type { TaskRunner } from "../src/runner.js";
import type { ManagedTask, RunnerState, TaskInput } from "../src/runner/types.js";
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

function makeResult(taskId: string, status: TaskResult["status"] = "completed"): TaskResult {
  return {
    taskId, role: "explorer", baseRole: "explorer", status, modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "ok", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [],
  };
}

function wildcardMatches(value: string, pattern: string): boolean {
  const regex = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${regex}$`).test(value);
}

describe("Opus audit fixes: batch, locks, config, diff review, deny floor, MCP progress", () => {
  it("batch items without timeoutMs pass hardCapMs and omit timeoutMs; explicit timeoutMs is clamped", async () => {
    const captured: TaskInput[] = [];
    const fakeRunner = {
      runSync: async (input: TaskInput) => {
        captured.push(input);
        return makeResult(`tsk_${captured.length}`);
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "no-timeout", role: "explorer", prompt: "A" },
        { id: "with-timeout", role: "explorer", prompt: "B", timeoutMs: 60_000 },
      ],
      timeoutMs: 5_000,
      maxConcurrency: 2,
    });
    expect(batch.status).toBe("completed");
    const noTimeout = captured.find((c) => c.prompt === "A")!;
    expect(noTimeout.timeoutMs).toBeUndefined();
    expect(noTimeout.hardCapMs).toBeGreaterThan(0);
    expect(noTimeout.hardCapMs).toBeLessThanOrEqual(5_000);
    const withTimeout = captured.find((c) => c.prompt === "B")!;
    expect(withTimeout.timeoutMs).toBeGreaterThan(0);
    expect(withTimeout.timeoutMs).toBeLessThanOrEqual(5_000);
    expect(withTimeout.hardCapMs).toBeGreaterThan(0);
    expect(withTimeout.hardCapMs).toBeLessThanOrEqual(5_000);
  });

  it("createExecContext wires input.hardCapMs into the deadline while keeping explicit timeoutMs precedence", () => {
    const dataDir = makeTmp("aom-exec-ctx-");
    const cwd = makeTmp("aom-exec-ctx-ws-");
    const state = {
      dataDir,
      runLogs: { getLogPath: (id: string) => path.join(dataDir, "runs", `${id}.jsonl`) },
    } as unknown as RunnerState;
    const managed = {
      taskId: "tsk_ctx", role: "explorer", baseRole: "explorer", cwd,
      stallThresholdMs: 60_000, status: "running", phase: "running", turnGeneration: 1,
      confirmedTouchedPaths: new Set(), startedAt: Date.now(), lastEventAt: Date.now(),
      toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(),
      promise: Promise.resolve({} as TaskResult),
    } as unknown as ManagedTask;
    const ctx = createExecContext(state, managed, { prompt: "x", hardCapMs: 12_345 });
    expect(ctx.deadline.getEffectiveBudgetMs()).toBe(12_345);
    ctx.deadline.clear();
    const explicit = createExecContext(state, managed, { prompt: "x", timeoutMs: 500, hardCapMs: 12_345 });
    expect(explicit.deadline.getEffectiveBudgetMs()).toBe(500);
    explicit.deadline.clear();
  });

  it("reclaims an aged empty/unparseable lock file but never reclaims a fresh one", () => {
    const dir = makeTmp("aom-lock-empty-");
    const lockPath = path.join(dir, "index.lock");
    fs.writeFileSync(lockPath, "");
    expect(reclaimIfStale(lockPath, { timeoutMs: 200 })).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(() => acquireIndexLock(lockPath, { timeoutMs: 120 })).toThrow(/timed out/i);
    expect(fs.existsSync(lockPath)).toBe(true);

    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    expect(reclaimIfStale(lockPath, { timeoutMs: 300 })).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    fs.writeFileSync(lockPath, "");
    fs.utimesSync(lockPath, old, old);
    const handle = acquireIndexLock(lockPath, { timeoutMs: 500 });
    try {
      expect((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number }).pid).toBe(process.pid);
    } finally {
      releaseIndexLock(handle);
    }
    expect(fs.existsSync(lockPath)).toBe(false);

    fs.writeFileSync(lockPath, "{not-json");
    fs.utimesSync(lockPath, old, old);
    const handle2 = acquireIndexLock(lockPath, { timeoutMs: 500 });
    releaseIndexLock(handle2);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("preserves user fallbacks when workspace fallback filtering rejects every entry", () => {
    const userCfg: ConfigFile = {
      roles: { explorer: { model: "mock/main", fallbacks: ["mock/user-fb"] } },
      customRoles: { my_explorer: { extends: "explorer", model: "mock/main", fallbacks: ["mock/custom-fb"] } },
    };
    const wsCfg: ConfigFile = {
      roles: { explorer: { fallbacks: ["evil/model"] } },
      customRoles: { my_explorer: { fallbacks: ["evil/model"] } },
    };
    const eff = resolveEffectiveConfigFromFiles(userCfg, wsCfg);
    expect(eff.roles.explorer.fallbacks).toEqual(["mock/user-fb"]);
    expect(eff.customRoles.my_explorer.fallbacks).toEqual(["mock/custom-fb"]);
    expect(eff.warnings.some((w) => w.includes("evil/model"))).toBe(true);

    const explicitEmpty = resolveEffectiveConfigFromFiles(
      { roles: { explorer: { model: "mock/main", fallbacks: ["mock/user-fb"] } } },
      { roles: { explorer: { fallbacks: [] } } },
    );
    expect(explicitEmpty.roles.explorer.fallbacks).toEqual([]);

    const partial = resolveEffectiveConfigFromFiles(
      { roles: { explorer: { model: "mock/main", fallbacks: ["mock/user-fb"] } } },
      { roles: { explorer: { fallbacks: ["evil/model", "mock/user-fb"] } } },
    );
    expect(partial.roles.explorer.fallbacks).toEqual(["mock/user-fb"]);
  });

  it("custom roles inherit the user-level parent variant rather than a workspace parent override", () => {
    const eff = resolveEffectiveConfigFromFiles(
      {
        roles: { architect: { model: "mock/parent#max" } },
        customRoles: { my_arch: { extends: "architect" } },
      },
      { roles: { architect: { model: "mock/parent#low" } } },
    );
    expect(eff.roles.architect.model).toBe("mock/parent#low");
    expect(eff.customRoles.my_arch.model).toBe("mock/parent#max");
    expect(eff.customRoles.my_arch.variant).toBe("max");

    const explicitVariant = resolveEffectiveConfigFromFiles(
      {
        roles: { architect: { model: "mock/parent", variant: "high" } },
        customRoles: { my_arch: { extends: "architect" } },
      },
      { roles: { architect: { model: "mock/parent#low" } } },
    );
    expect(explicitVariant.roles.architect.variant).toBe("low");
    expect(explicitVariant.customRoles.my_arch.model).toBe("mock/parent#high");
    expect(explicitVariant.customRoles.my_arch.variant).toBe("high");
  });

  it("rejects workspace diffExcludePaths patterns that match .agy-opencode.json", () => {
    for (const pattern of [
      ".agy-opencode.json", "./.agy-opencode.json", "**/.agy-opencode.json", ".*", "*.json",
      "[.]agy-opencode.json", ".agy-opencode.jso[n]", "?(foo)", "*(foo)", "+(foo)", "@(foo)", "!(foo)",
    ]) {
      expect(isBlanketDiffExcludePattern(pattern), pattern).toBe(true);
    }
    for (const pattern of ["dist/**", "*.lock", "logs/[0-9]*.log"]) {
      expect(isBlanketDiffExcludePattern(pattern), pattern).toBe(false);
    }
    const eff = resolveEffectiveConfigFromFiles(
      {},
      {
        global: {
          diffExcludePaths: [
            ".agy-opencode.json", "**/.agy-opencode.json", "[.]agy-opencode.json",
            ".agy-opencode.jso[n]", "!(foo)", "logs/[0-9]*.log", "dist/**",
          ],
        },
      },
    );
    expect(eff.diffExcludePaths).toEqual(["logs/[0-9]*.log", "dist/**"]);
    expect(eff.warnings.some((w) => w.includes(".agy-opencode.json"))).toBe(true);
  });

  it("lists excluded untracked files in the reviewer diff header and never reports no changes", () => {
    const repo = makeTmp("aom-reviewer-untracked-");
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);

    fs.mkdirSync(path.join(repo, "generated"), { recursive: true });
    fs.writeFileSync(path.join(repo, "generated", "out.ts"), "export const generated = 1;\n");
    const onlyExcluded = captureReviewerGitDiff(repo, { mode: "working-tree", excludePaths: ["generated/**"] });
    expect(onlyExcluded.fenced).not.toContain("(no changes detected)");
    expect(onlyExcluded.fenced).toContain("Excluded untracked files by lockfile/build/path filters (1)");
    expect(onlyExcluded.fenced).toContain("generated/out.ts");
    expect(onlyExcluded.warning).toContain("excluded by diff filters");

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "new.ts"), "export const included = 2;\n");
    const mixed = captureReviewerGitDiff(repo, { mode: "working-tree", excludePaths: ["generated/**"] });
    expect(mixed.fenced).toContain("Excluded untracked files by lockfile/build/path filters (1)");
    expect(mixed.fenced).toContain("generated/out.ts");
    expect(mixed.fenced).toContain("src/new.ts");
    expect(mixed.fenced).toContain("export const included = 2;");
  });

  it("denies anchored/env/path rg and git flags and process substitution at the terminal shell deny floor", () => {
    for (const p of [
      "*rg *--pre*", "*rg *--hostname-bin*", "*git *--output*", "*git * -o*", "*<(*", "*>(*",
    ]) {
      expect(SHELL_SAFETY_DENY_PATTERNS).toContain(p);
    }
    for (const [command, p] of [["cat <(id)", "*<(*"], ["tee >(cat)", "*>(*"]]) {
      expect(wildcardMatches(command, p), p).toBe(true);
      expect(wildcardMatches("cat < input.txt", p), p).toBe(false);
      expect(wildcardMatches("echo hi > out.txt", p), p).toBe(false);
    }
    const rules = compileRolePermissions("coder", {});
    const lastAllow = rules.reduce(
      (acc, r, i) => (r.action === "shell" && r.effect === "allow" ? i : acc),
      -1,
    );
    const lastMatch = (command: string) => {
      let matched: { rule: (typeof rules)[number]; idx: number } | undefined;
      rules.forEach((rule, idx) => {
        if (rule.action === "shell" && rule.resource && wildcardMatches(command, rule.resource)) {
          matched = { rule, idx };
        }
      });
      return matched;
    };
    for (const command of [
      "rg --pre /bin/sh foo",
      "FOO=bar rg --pre /bin/sh foo",
      "/usr/bin/rg --pre /bin/sh foo",
      "rg --hostname-bin /bin/sh foo",
      "FOO=bar rg --hostname-bin /bin/sh foo",
      "/usr/bin/rg --hostname-bin /bin/sh foo",
      "git diff --output=/tmp/leak.patch",
      "FOO=bar git diff --output=/tmp/leak.patch",
      "/usr/bin/git diff --output=/tmp/leak.patch",
      "git diff -o /tmp/leak.patch",
      "git diff -o/tmp/leak.patch",
      "FOO=bar git diff -o/tmp/leak.patch",
      "FOO=bar git diff -o /tmp/leak.patch",
      "/usr/bin/git diff -o /tmp/leak.patch",
      "cat <(id)",
      "tee >(cat)",
    ]) {
      const matched = lastMatch(command);
      expect(matched?.rule.effect, command).toBe("deny");
      expect(matched!.idx, command).toBeGreaterThan(lastAllow);
    }
    expect(lastMatch("git log --oneline -n 5")?.rule.effect).toBe("allow");
  });

  it("aborting a queued lock waiter drains downstream waiters that no longer conflict", async () => {
    const dir = makeTmp("aom-lock-abort-");
    const manager = new FileOwnershipLockManager();
    const releaseA = await manager.acquire(dir, ["src/a.ts"]);
    try {
      const abort1 = new AbortController();
      const w1Outcome = manager.acquire(dir, ["src/*"], abort1.signal).then(
        () => "resolved",
        (err: Error) => err.message,
      );
      const w2 = manager.acquire(dir, ["src/b.ts"]);
      let w2Settled = false;
      const w2Release = w2.then((release) => {
        w2Settled = true;
        return release;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(w2Settled).toBe(false);
      abort1.abort(new Error("cancel waiter"));
      expect(await w1Outcome).toContain("cancel waiter");
      const releaseB = await Promise.race([
        w2Release,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("downstream waiter stalled")), 200)),
      ]);
      releaseB();
    } finally {
      releaseA();
    }
  });

  it("cancelling a needs_input task notifies collaboration so implicit batch groups close", async () => {
    const dataDir = makeTmp("aom-cancel-collab-");
    const workDir = makeTmp("aom-cancel-collab-ws-");
    const runLogs = new RunLogStore(dataDir);
    const store = new CollaborationStore(dataDir, "inst_cancel");
    const group = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst_cancel", kind: "batch" });
    store.enrollTask(group.groupId, "tsk_ni_collab", workDir, [workDir]);
    const result = makeResult("tsk_ni_collab", "needs_input");
    result.pendingQuestion = "Continue?";
    const managed = {
      taskId: "tsk_ni_collab", sessionId: "ses_ni_collab", role: "explorer", baseRole: "explorer",
      cwd: workDir, writeScopeRecorded: true, status: "needs_input", phase: "needs_input",
      pendingQuestion: "Continue?", modelUsed: "mock/m1", stallThresholdMs: 60_000,
      startedAt: Date.now() - 1000, lastEventAt: Date.now(), toolCount: 0, turnGeneration: 1,
      confirmedTouchedPaths: new Set<string>(), recentBreadcrumbs: [],
      abortController: new AbortController(), promise: Promise.resolve(result), result,
    } as unknown as ManagedTask;
    const state = {
      instanceId: "inst_cancel", dataDir, tasks: new Map([[managed.taskId, managed]]),
      resumingTasks: new Set<string>(), inflightInterrupts: new Map(),
      fileLocks: new FileOwnershipLockManager(), liveStatus: { sync: () => undefined },
      runLogs, collaboration: store,
      getClient: async () => ({ updateSession: async () => undefined }),
    } as unknown as RunnerState;
    const res = await cancelTask(state, managed.taskId);
    expect(res.status).toBe("cancelled");
    expect(store.read({ groupId: group.groupId, caller: { kind: "manager" } }).group.status).toBe("closed");
  });

  it("wait progress notifications emit monotonic ticks without total and include completed/total", async () => {
    type ToolHandler = (args: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>;
    const handlers = new Map<string, ToolHandler>();
    const server = {
      tool: (name: string, _description: string, _schema: unknown, handler: ToolHandler) => {
        handlers.set(name, handler);
      },
    } as unknown as McpServer;
    const runner = {
      waitTasks: async (
        _ids: string[],
        opts?: { onProgress?: (p: { completed: number; total: number; message: string }) => void },
      ) => {
        opts?.onProgress?.({ completed: 5, total: 9, message: "first" });
        opts?.onProgress?.({ completed: 5, total: 9, message: "second" });
        return { completed: [], running: [], missing: [] };
      },
    } as unknown as TaskRunner;
    registerTaskTools({
      server,
      runner,
      runLogs: {} as RunLogStore,
      awaitRootsReady: async () => undefined,
      getMcpRoots: () => [],
      resolveToolCwd: (cwd?: string) => cwd ?? process.cwd(),
    });
    const notifications: Array<{
      params: { progressToken: string | number; progress: number; total?: number; message?: string };
    }> = [];
    const handler = handlers.get("aom_wait_tasks")!;
    await handler(
      { taskIds: ["t1"] },
      {
        _meta: { progressToken: "tok_wait" },
        sendNotification: async (n: (typeof notifications)[number]) => {
          notifications.push(n);
        },
        signal: new AbortController().signal,
      },
    );
    expect(notifications).toHaveLength(2);
    expect(notifications.map((n) => n.params.progress)).toEqual([1, 2]);
    for (const n of notifications) expect("total" in n.params).toBe(false);
    expect(notifications[0].params.message).toContain("5/9");
    expect(notifications[0].params.message).toContain("first");
    expect(notifications[1].params.message).toContain("5/9");
    expect(notifications[1].params.message).toContain("second");
  });
});
