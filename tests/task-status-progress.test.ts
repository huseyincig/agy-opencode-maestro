import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { registerTaskTools, withLiveProgress } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import type { TaskRunner } from "../src/runner.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { formatActiveCrumb, getStatus, toSnapshot, type TaskStatusFilter } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState, TaskSnapshot } from "../src/runner/types.js";
import type { TaskResult, TaskStatus } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";

function makeResult(
  taskId: string,
  summary: string,
  filesChanged: string[] = [],
  status: TaskStatus = "completed",
): TaskResult {
  return {
    taskId,
    sessionId: `ses_${taskId}`,
    role: "explorer",
    baseRole: "explorer",
    status,
    modelUsed: "mock/m1",
    fallbackUsed: false,
    durationMs: 1,
    skillsInjected: [],
    summary,
    truncated: false,
    logPath: "",
    toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0,
    filesChanged,
    warnings: [],
  };
}

function makeTask(
  taskId: string,
  opts: {
    startedAt?: number;
    lastEventAt?: number;
    status?: TaskStatus;
    result?: TaskResult;
    lastTool?: string;
    touched?: string[];
    toolCounts?: { read: number; write: number; shell: number; other: number };
    toolCount?: number;
    recentBreadcrumbs?: string[];
    phase?: ManagedTask["phase"];
  } = {},
): ManagedTask {
  const startedAt = opts.startedAt ?? 1000;
  return {
    taskId,
    role: "explorer",
    baseRole: "explorer",
    cwd: `/tmp/${taskId}`,
    writeScopeRecorded: true,
    sessionId: `ses_${taskId}`,
    modelUsed: "mock/m1",
    stallThresholdMs: 60_000,
    status: opts.status ?? "running",
    phase: opts.phase ?? opts.status ?? "running",
    turnGeneration: 1,
    confirmedTouchedPaths: new Set(opts.touched ?? []),
    startedAt,
    finishedAt: opts.result ? startedAt + 1 : undefined,
    lastEventAt: opts.lastEventAt ?? startedAt,
    toolCount: opts.toolCount ?? 0,
    lastTool: opts.lastTool,
    toolCounts: opts.toolCounts,
    recentBreadcrumbs: opts.recentBreadcrumbs ?? [],
    abortController: new AbortController(),
    promise: Promise.resolve(opts.result ?? ({} as TaskResult)),
    result: opts.result,
  } as ManagedTask;
}

function makeState(dataDir: string, tasks: ManagedTask[]): RunnerState {
  const noopClient = {} as OpenCodeClient;
  return {
    instanceId: "test_instance",
    dataDir,
    getClient: async () => noopClient,
    models: {} as ModelCatalogService,
    cooldowns: new ProviderCooldownTracker(),
    goQuotaRotator: {} as never,
    runLogs: new RunLogStore(dataDir),
    liveStatus: { sync: () => undefined, clear: () => undefined } as never,
    semaphore: new AsyncSemaphore(5),
    workspaceSemaphores: new Map(),
    modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(),
    inflightInterrupts: new Map(),
    resumingTasks: new Set<string>(),
    tasks: new Map(tasks.map((t) => [t.taskId, t])),
    hydratedInFlightSessions: [],
    reconcilePromise: null,
    maxRetainedTasks: 100,
  } as unknown as RunnerState;
}

async function openStatusClient(state: RunnerState, workDir: string) {
  const server = new McpServer({ name: "status-progress-test", version: "1.0.0" });
  const runner = {
    getStatus: (taskId?: string, filter?: TaskStatusFilter) => getStatus(state, taskId, filter),
  } as unknown as TaskRunner;
  registerTaskTools({
    server,
    runner,
    runLogs: state.runLogs,
    awaitRootsReady: async () => undefined,
    getMcpRoots: () => [workDir],
    resolveToolCwd: (cwd?: string) => cwd ?? workDir,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "status-progress-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "aom_task_status", arguments: args });
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
    return { isError: res.isError === true, data: JSON.parse(text) as TaskSnapshot | TaskSnapshot[] };
  };
  return { call, close: async () => { await client.close(); await server.close(); } };
}

describe("Slice S3: compact status, live activity projection, and richer progress", () => {
  it("aom_task_status includeResult:false omits result and returns redacted compact resultSummary", async () => {
    const dataDir = makeTmp("aom-s3-data-");
    const workDir = makeTmp("aom-s3-work-");
    const rawSummary = `Finished  ${SECRET}  work\nline two`;
    const result = makeResult("tsk_done", rawSummary, ["src/a.ts", "src/b.ts"]);
    const done = makeTask("tsk_done", { startedAt: 100, status: "completed", result });
    const secondResult = makeResult("tsk_second", "Second summary", []);
    const second = makeTask("tsk_second", { startedAt: 200, status: "completed", result: secondResult });
    const state = makeState(dataDir, [done, second]);
    const { call, close } = await openStatusClient(state, workDir);
    try {
      const compact = await call({ taskIds: ["tsk_done", "tsk_second"], includeResult: false });
      expect(compact.isError).toBe(false);
      const items = compact.data as TaskSnapshot[];
      expect(items.map((s) => s.taskId)).toEqual(["tsk_second", "tsk_done"]);

      const doneSnap = items.find((s) => s.taskId === "tsk_done")!;
      expect("result" in doneSnap).toBe(false);
      expect(doneSnap.result).toBeUndefined();
      expect(doneSnap.resultSummary).toEqual({
        status: "completed",
        summaryChars: rawSummary.length,
        summaryExcerpt: "Finished [REDACTED] work line two",
        filesChangedCount: 2,
      });
      expect(doneSnap.resultSummary?.summaryExcerpt).not.toContain(SECRET);

      const secondSnap = items.find((s) => s.taskId === "tsk_second")!;
      expect("result" in secondSnap).toBe(false);
      expect(secondSnap.resultSummary).toEqual({
        status: "completed",
        summaryChars: "Second summary".length,
        summaryExcerpt: "Second summary",
      });
      expect(secondSnap.resultSummary?.filesChangedCount).toBeUndefined();

      const legacy = await call({ taskIds: ["tsk_done"] });
      const legacySnap = (legacy.data as TaskSnapshot[])[0]!;
      expect(legacySnap.result).toMatchObject({
        taskId: "tsk_done",
        status: "completed",
        filesChanged: ["src/a.ts", "src/b.ts"],
      });
      expect(legacySnap.result?.summary).toContain("[REDACTED]");
      expect(legacySnap.resultSummary).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("single aom_task_status includeResult:false omits result and returns resultSummary", async () => {
    const dataDir = makeTmp("aom-s3-single-data-");
    const workDir = makeTmp("aom-s3-single-work-");
    const result = makeResult("tsk_single", "Single task summary", ["src/one.ts"]);
    const task = makeTask("tsk_single", { startedAt: 100, status: "completed", result });
    const state = makeState(dataDir, [task]);
    const { call, close } = await openStatusClient(state, workDir);
    try {
      const compact = await call({ taskId: "tsk_single", includeResult: false });
      expect(compact.isError).toBe(false);
      expect(Array.isArray(compact.data)).toBe(false);
      const snap = compact.data as TaskSnapshot;
      expect("result" in snap).toBe(false);
      expect(snap.resultSummary).toMatchObject({
        status: "completed",
        summaryChars: "Single task summary".length,
        summaryExcerpt: "Single task summary",
        filesChangedCount: 1,
      });

      const full = await call({ taskId: "tsk_single" });
      const fullSnap = full.data as TaskSnapshot;
      expect(fullSnap.result).toEqual(result);
    } finally {
      await close();
    }
  });

  it("projects redacted lastTool, bounded safe touchedFiles/touchedCount, and nonzero toolCounts", () => {
    const safePaths = [
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/d.ts",
      "src/e.ts",
      "src/f.ts",
      "src/g.ts",
      `src/${"long-name-".repeat(30)}.ts`,
      "src/long-secret-sk-proj-abcdefghijklmnopqrstuvwxyz123456.ts",
    ];
    const task = makeTask("tsk_live", {
      startedAt: Date.now() - 1000,
      lastTool: `${SECRET} ${"x".repeat(200)}`,
      touched: [
        ...safePaths,
        "",
        "/etc/passwd",
        "C:\\Windows\\win.ini",
        "D:/drive/file.txt",
        "../escape.ts",
        "src/../middle.ts",
        "src\\..\\win.ts",
      ],
      toolCounts: { read: 3, write: 1, shell: 2, other: 0 },
    });

    const snap = toSnapshot(task);
    expect(snap.lastTool).toBeDefined();
    expect(snap.lastTool!.length).toBeLessThanOrEqual(64);
    expect(snap.lastTool).not.toContain(SECRET);
    expect(snap.lastTool).toContain("[REDACTED]");

    expect(snap.touchedCount).toBe(safePaths.length);
    expect(snap.touchedFiles).toHaveLength(8);
    expect(snap.touchedFiles).toEqual(safePaths.slice(0, 8).map((p) => p.slice(0, 120)));
    expect(snap.touchedFiles!.every((p) => p.length <= 120)).toBe(true);
    expect(snap.touchedFiles!.some((p) => /^(?:\/|[A-Za-z]:|[\\])/.test(p) || p.split(/[\\/]/).includes(".."))).toBe(false);

    const redactedFiles = toSnapshot(
      makeTask("tsk_redacted_file", {
        startedAt: Date.now() - 1000,
        touched: [`src/${SECRET}.ts`],
      }),
    );
    expect(redactedFiles.touchedCount).toBe(1);
    expect(redactedFiles.touchedFiles).toEqual(["src/[REDACTED].ts"]);

    expect(snap.toolCounts).toEqual({ read: 3, write: 1, shell: 2, other: 0 });

    const zeroCounts = toSnapshot(
      makeTask("tsk_zero", {
        startedAt: Date.now() - 1000,
        toolCounts: { read: 0, write: 0, shell: 0, other: 0 },
        lastTool: "",
      }),
    );
    expect(zeroCounts.toolCounts).toBeUndefined();
    expect(zeroCounts.lastTool).toBeUndefined();
    expect(zeroCounts.touchedFiles).toBeUndefined();
    expect(zeroCounts.touchedCount).toBeUndefined();
  });

  it("waitTasks/formatActiveCrumb includes Nt only when toolCount > 0", async () => {
    const dataDir = makeTmp("aom-s3-crumb-data-");
    const now = Date.now();
    const withTools = makeTask("tsk_crumb", {
      startedAt: now - 5000,
      lastEventAt: now,
      status: "running",
      phase: "streaming_output",
      toolCount: 3,
      recentBreadcrumbs: ["edit src/a.ts"],
    });
    const noTools = makeTask("tsk_nocount", {
      startedAt: now - 5000,
      lastEventAt: now,
      status: "running",
      toolCount: 0,
    });
    expect(formatActiveCrumb(withTools, now)).toContain("3t");
    expect(formatActiveCrumb(noTools, now)).not.toContain("0t");

    const state = makeState(dataDir, [withTools, noTools]);
    const waitMessages: string[] = [];
    await (await import("../src/runner/task-store.js")).waitTasks(state, ["tsk_crumb", "tsk_nocount"], {
      mode: "any",
      timeoutMs: 50,
      onProgress: (p) => waitMessages.push(p.message),
    });
    expect(waitMessages.some((m) => m.includes("3t"))).toBe(true);
  });

  it("withLiveProgress emits toolCount and the latest clipped breadcrumb", async () => {
    const now = Date.now();
    const task = makeTask("tsk_progress", {
      startedAt: now - 5000,
      lastEventAt: now,
      status: "running",
      phase: "streaming_output",
      toolCount: 5,
      recentBreadcrumbs: ["read package.json", "bash npm test -- --runInBand"],
    });
    const snap = toSnapshot(task);
    let listener: ((taskId: string) => void) | undefined;
    const runner = {
      getStatus: () => [snap],
      subscribeProgress: (fn: (taskId: string) => void) => {
        listener = fn;
        return () => undefined;
      },
    } as unknown as TaskRunner;
    const messages: string[] = [];
    const extra = {
      signal: new AbortController().signal,
      _meta: { progressToken: "tok_s3" },
      sendNotification: async (n: { params?: { message?: string } }) => {
        messages.push(String(n.params?.message ?? ""));
      },
    } as unknown as Parameters<typeof withLiveProgress>[1];

    const result = await withLiveProgress(runner, extra, async (onTaskLaunched) => {
      onTaskLaunched("tsk_progress");
      listener?.("tsk_progress");
      return "done";
    });
    expect(result).toBe("done");
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).toMatch(/explorer\(streaming_output, 5s, 5t bash npm test -- --runInBand\)/);
  });

  it("withLiveProgress omits 0t when toolCount is zero", async () => {
    const now = Date.now();
    const task = makeTask("tsk_zero_progress", {
      startedAt: now - 3000,
      lastEventAt: now,
      status: "running",
      phase: "streaming_output",
      toolCount: 0,
      recentBreadcrumbs: ["read package.json"],
    });
    const snap = toSnapshot(task);
    let listener: ((taskId: string) => void) | undefined;
    const runner = {
      getStatus: () => [snap],
      subscribeProgress: (fn: (taskId: string) => void) => {
        listener = fn;
        return () => undefined;
      },
    } as unknown as TaskRunner;
    const messages: string[] = [];
    const extra = {
      signal: new AbortController().signal,
      _meta: { progressToken: "tok_zero" },
      sendNotification: async (n: { params?: { message?: string } }) => {
        messages.push(String(n.params?.message ?? ""));
      },
    } as unknown as Parameters<typeof withLiveProgress>[1];

    await withLiveProgress(runner, extra, async (onTaskLaunched) => {
      onTaskLaunched("tsk_zero_progress");
      listener?.("tsk_zero_progress");
    });
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0]).not.toContain("0t");
    expect(messages[0]).toContain("explorer(streaming_output, 3s");
  });
});
