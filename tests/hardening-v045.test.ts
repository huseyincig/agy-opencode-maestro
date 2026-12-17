import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { registerTaskTools } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import type { TaskRunner } from "../src/runner.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { cancelTask, steerTask } from "../src/runner/session-control.js";
import { getStatus } from "../src/runner/task-store.js";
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

function makeResult(taskId: string, summary: string, status: TaskStatus = "completed"): TaskResult {
  return {
    taskId, sessionId: `ses_${taskId}`, role: "explorer", baseRole: "explorer", status,
    modelUsed: "mock/m1", fallbackUsed: false, durationMs: 1, skillsInjected: [], summary,
    truncated: false, logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [],
  };
}

function makeTask(
  taskId: string,
  opts: { startedAt: number; status: TaskStatus; sessionId?: string; result?: TaskResult },
): ManagedTask {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd: `/tmp/${taskId}`, writeScopeRecorded: true,
    sessionId: opts.sessionId, modelUsed: "mock/m1", stallThresholdMs: 60_000,
    status: opts.status, phase: opts.status, turnGeneration: 1, confirmedTouchedPaths: new Set<string>(),
    startedAt: opts.startedAt, finishedAt: opts.result ? opts.startedAt + 1 : undefined,
    lastEventAt: opts.startedAt, toolCount: 0, recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(opts.result ?? ({} as TaskResult)), result: opts.result,
  } as ManagedTask;
}

function makeState(
  dataDir: string,
  client: OpenCodeClient,
  tasks: ManagedTask[],
  runLogs: RunLogStore = new RunLogStore(dataDir),
): RunnerState {
  return {
    instanceId: "test_instance", dataDir, getClient: async () => client,
    models: {} as ModelCatalogService, cooldowns: new ProviderCooldownTracker(),
    goQuotaRotator: {} as never, runLogs,
    liveStatus: { sync: () => undefined, clear: () => undefined } as never,
    semaphore: new AsyncSemaphore(5), workspaceSemaphores: new Map(), modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(), inflightInterrupts: new Map(),
    resumingTasks: new Set<string>(), tasks: new Map(tasks.map((t) => [t.taskId, t])),
    hydratedInFlightSessions: [], reconcilePromise: null, maxRetainedTasks: 100,
  } as unknown as RunnerState;
}

const noopClient = {
  listActiveSessions: async () => [],
  interruptSession: async () => ({ interrupted: true }),
  updateSession: async () => undefined,
} as unknown as OpenCodeClient;

async function openStatusClient(state: RunnerState, workDir: string) {
  const server = new McpServer({ name: "m1-status-test", version: "1.0.0" });
  const runner = {
    getStatus: (taskId?: string, filter?: { activeOnly?: boolean; taskIds?: string[]; limit?: number }) =>
      getStatus(state, taskId, filter),
  } as unknown as TaskRunner;
  registerTaskTools({
    server, runner, runLogs: state.runLogs, awaitRootsReady: async () => undefined,
    getMcpRoots: () => [workDir], resolveToolCwd: (cwd?: string) => cwd ?? workDir,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "m1-status-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const rawCall = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "aom_task_status", arguments: args });
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
    return { isError: res.isError === true, text };
  };
  const call = async (args: Record<string, unknown>) => {
    const raw = await rawCall(args);
    return { isError: raw.isError, data: JSON.parse(raw.text) as Record<string, unknown> | TaskSnapshot[] };
  };
  return { client, call, rawCall, close: async () => { await client.close(); await server.close(); } };
}

function buildValidatorFixture(root: string, mcpConfigText: string): string {
  const write = (rel: string, content: string) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), "scripts", "validate-plugin.mjs"), path.join(root, "scripts", "validate-plugin.mjs"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  write("plugin.json", JSON.stringify({
    name: "agy-opencode-maestro", displayName: "Maestro", description: "d", version: "1.0.0",
    logo: "logo.txt", suggestedPrompts: ["a", "b", "c"],
  }));
  write("logo.txt", "x");
  write("mcp_config.json", mcpConfigText);
  write("dist/server.mjs", 'if (process.argv.includes("--help")) { console.log("v1.0.0"); process.exit(0); }\n');
  write("rules/AGENTS.md", "# rules\n");
  write("rules/GEMINI.md", "# rules\n");
  write("skills/agy-opencode-maestro/SKILL.md", "---\nname: agy-opencode-maestro\ndescription: x\n---\n");
  for (const ws of [
    "codebase-investigation", "architecture-review", "security-assessment",
    "implementation-verification", "interface-design", "technical-writing", "interface-inspection",
  ]) {
    write(`worker-skills/${ws}/SKILL.md`, `---\nname: ${ws}\ndescription: x\n---\n`);
  }
  return path.join(root, "scripts", "validate-plugin.mjs");
}

function runValidator(scriptPath: string) {
  return spawnSync(process.execPath, [scriptPath], { encoding: "utf8", timeout: 8000 });
}

describe("v0.4.5 hardening regressions", () => {
  it("H1: cancelling a completed task during slow resume prep reports not cancelled and preserves result", async () => {
    const dataDir = makeTmp("aom-h1-data-");
    const result = makeResult("tsk_done", "Preserved completed result");
    const task = makeTask("tsk_done", { startedAt: 1000, status: "completed", sessionId: "ses_done", result });
    let prepRejected = false;
    let rejectPrep!: (err: Error) => void;
    const prep = new Promise<never>((_, reject) => { rejectPrep = reject; });
    task.resumePrepPromise = prep;
    task.abortController.signal.addEventListener("abort", () => {
      prepRejected = true;
      rejectPrep(new Error("Resume was cancelled before starting."));
    }, { once: true });
    const state = makeState(dataDir, noopClient, [task]);
    state.resumingTasks.add(task.taskId);

    const outcome = await cancelTask(state, task.taskId);
    expect(prepRejected).toBe(true);
    expect(outcome).toEqual({ taskId: task.taskId, cancelled: false, status: "completed" });
    expect(task.status).toBe("completed");
    expect(task.result).toBe(result);
    expect((task.result as TaskResult).summary).toBe("Preserved completed result");
  });

  it("H1: locked cancel path handles cancelActiveTask leaving needs_input", async () => {
    const dataDir = makeTmp("aom-h1-lock-data-");
    const workDir = makeTmp("aom-h1-lock-work-");
    const task = makeTask("tsk_lock", { startedAt: Date.now() - 1000, status: "needs_input" });
    task.cwd = workDir;
    let releaseGate!: () => void;
    task.lifecycleTransition = new Promise<void>((resolve) => { releaseGate = resolve; });
    const state = makeState(dataDir, noopClient, [task]);

    const pending = cancelTask(state, task.taskId);
    task.status = "running";
    task.phase = "running";
    task.promise = new Promise<TaskResult>((resolve) => {
      task.abortController.signal.addEventListener("abort", () => {
        task.status = "needs_input";
        task.phase = "needs_input";
        const result = makeResult(task.taskId, "Blocked", "needs_input");
        task.result = result;
        resolve(result);
      }, { once: true });
    });
    releaseGate();

    const outcome = await pending;
    expect(outcome).toEqual({ taskId: task.taskId, cancelled: true, status: "cancelled" });
    expect(task.result?.status).toBe("cancelled");
  });

  it("L6: steering a sessionless queued task reports execution-slot queueing before missing session", async () => {
    const dataDir = makeTmp("aom-l6-data-");
    const task = makeTask("tsk_queued", { startedAt: 1000, status: "queued" });
    const state = makeState(dataDir, noopClient, [task]);

    const err = (await steerTask(state, task.taskId, "Continue").catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/queued waiting for execution slots/i);
    expect(err.message).not.toMatch(/not found/i);

    task.waitingForTaskIds = ["tsk_dep"];
    const depErr = (await steerTask(state, task.taskId, "Continue").catch((e) => e)) as Error;
    expect(depErr.message).toMatch(/waiting for dependencies.*tsk_dep/i);
  });

  it("M1: aom_task_status validates input and filters ManagedTasks without changing observable order", async () => {
    const dataDir = makeTmp("aom-m1-data-");
    const workDir = makeTmp("aom-m1-work-");
    const a = makeTask("tsk_a", { startedAt: 100, status: "completed", result: makeResult("tsk_a", "A") });
    const b = makeTask("tsk_b", { startedAt: 200, status: "running" });
    const c = makeTask("tsk_c", { startedAt: 300, status: "needs_input" });
    const d = makeTask("tsk_d", { startedAt: 400, status: "completed", result: makeResult("tsk_d", "D") });
    const e = makeTask("tsk_e", { startedAt: 500, status: "completed", result: makeResult("tsk_e", "E") });
    const state = makeState(dataDir, noopClient, [a, b, c, d, e]);
    state.resumingTasks.add(e.taskId);
    const { call, rawCall, close } = await openStatusClient(state, workDir);
    try {
      for (const args of [{ taskId: "" }, { limit: 0 }, { limit: 201 }, { taskIds: [] }]) {
        const invalid = await rawCall(args);
        expect(invalid.isError, JSON.stringify(args)).toBe(true);
        expect(invalid.text, JSON.stringify(args)).toMatch(/Input validation error|Invalid arguments/i);
      }

      const legacy = await call({});
      expect(legacy.isError).toBe(false);
      expect((legacy.data as TaskSnapshot[]).map((s) => s.taskId)).toEqual(["tsk_e", "tsk_d", "tsk_c", "tsk_b", "tsk_a"]);

      const activeOnlyFalse = await call({ activeOnly: false });
      expect((activeOnlyFalse.data as TaskSnapshot[]).map((s) => [s.taskId, s.status])).toEqual(
        (legacy.data as TaskSnapshot[]).map((s) => [s.taskId, s.status]),
      );

      const active = await call({ activeOnly: true });
      expect((active.data as TaskSnapshot[]).map((s) => [s.taskId, s.status])).toEqual([
        ["tsk_e", "queued"], ["tsk_c", "needs_input"], ["tsk_b", "running"],
      ]);

      const deduped = await call({ taskIds: ["tsk_b", "tsk_b", "tsk_a", "tsk_missing"] });
      expect((deduped.data as TaskSnapshot[]).map((s) => s.taskId)).toEqual(["tsk_b", "tsk_a"]);

      const onlyMissing = await call({ taskIds: ["tsk_missing"] });
      expect(onlyMissing.data).toEqual([]);

      const single = await call({ taskId: "tsk_a", activeOnly: true, limit: 1, taskIds: ["tsk_b"] });
      expect(single.isError).toBe(false);
      expect(Array.isArray(single.data)).toBe(false);
      expect(single.data).toMatchObject({ taskId: "tsk_a", status: "completed" });

      const unknown = await call({ taskId: "tsk_missing" });
      expect(unknown.isError).toBe(true);
      expect(String((unknown.data as { error?: string }).error)).toMatch(/Unknown taskId/i);
    } finally {
      await close();
    }
  });

  it("M4: validate-plugin rejects malformed tools, eager, unknown names/keys, and timeoutSeconds", () => {
    const root = makeTmp("aom-m4-validator-");
    const validTools = {
      aom_delegate_task: { background: "always" },
      aom_delegate_batch: { background: "always" },
      aom_wait_tasks: { background: "always" },
    };
    const srv = (overrides: Record<string, unknown> = {}) => ({
      command: "node",
      args: ["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"],
      timeoutSeconds: 3660,
      tools: validTools,
      ...overrides,
    });
    const configFor = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({ mcpServers: { aom: srv(overrides) } });
    const script = buildValidatorFixture(root, configFor());
    const configPath = path.join(root, "mcp_config.json");
    const writeAndValidate = (overrides: Record<string, unknown>) => {
      fs.writeFileSync(configPath, configFor(overrides));
      return runValidator(script);
    };

    expect(runValidator(script).status).toBe(0);
    const validOptional = writeAndValidate({
      tools: { ...validTools, aom_start_task: { background: "off", eager: false } },
    });
    expect(validOptional.status).toBe(0);

    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["null tools", { tools: null }, /tools/],
      ["missing tools", { tools: undefined }, /tools/],
      ["null tool entry", { tools: { ...validTools, aom_start_task: null } }, /tools\["aom_start_task"\]/],
      ["unknown tool name", { tools: { ...validTools, aom_delegate_taks: { background: "always" } } }, /aom_delegate_taks/],
      ["unknown key", { tools: { ...validTools, aom_start_task: { background: "off", backgroud: "always" } } }, /backgroud/],
      ["tool eager true", { tools: { ...validTools, aom_start_task: { background: "off", eager: true } } }, /eager/],
      ["top-level eager string", { eager: "true" }, /eager/],
      ["missing required tool", { tools: { aom_delegate_task: { background: "always" }, aom_wait_tasks: { background: "always" } } }, /aom_delegate_batch/],
      ["required tool background off", { tools: { ...validTools, aom_delegate_task: { background: "off" } } }, /aom_delegate_task/],
      ["invalid timeoutSeconds", { timeoutSeconds: "3660" }, /timeoutSeconds/],
    ];
    for (const [name, overrides, pattern] of cases) {
      const res = writeAndValidate(overrides);
      expect(res.status, `${name}: ${res.stderr}`).toBe(1);
      expect(res.stderr, name).toMatch(pattern);
    }
  });
});
