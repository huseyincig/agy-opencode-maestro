import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ensureUserConfigFile } from "../src/config.js";
import { planStartTaskDag } from "../src/mcp/start-task-dag.js";
import { handleStartTask, registerTaskTools } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { getOutputContractPreset } from "../src/output-contract-presets.js";
import { evaluateOutputContract } from "../src/output-contract.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createAsyncBatchLauncher } from "../src/runner/async-batch-manifest.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

function createRealHarness(dataDir: string) {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = 5;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = [];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string; sent: string }> = [];
  const session = (sid: string) => sessions.find((s) => s.sid === sid)!;
  const byKey = (key: string) => sessions.find((s) => s.key === key);
  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_dag_${sessions.length + 1}`;
      sessions.push({ sid, key: /TASK_[A-Z]+/.exec(String(o.title ?? ""))?.[0] ?? "", sent: "" });
      return { id: sid };
    },
    putSessionInstruction: async (...args: unknown[]) => { session(args[0] as string).sent += JSON.stringify(args); },
    promptSession: async (...args: unknown[]) => { session(args[0] as string).sent += JSON.stringify(args); },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async (sid: string) => [
      { info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: `RESULT_OF_${session(sid).key}` }] },
    ],
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    replyPermission: async () => undefined,
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: async () => client, cooldowns }),
    cooldowns,
    runLogs: new RunLogStore(dataDir),
  });
  return {
    runner,
    byKey,
    prompted: (key: string) => Boolean(byKey(key)?.sent.includes(key)),
    release: async (key: string) => {
      await waitFor(() => Boolean(byKey(key)?.sent));
      await sleep(10);
      for (const l of listeners) l({ type: "session.execution.succeeded", data: { sessionID: byKey(key)!.sid } } as OpenCodeEvent);
    },
  };
}

function createFakeRunner(dataDir: string, cwdOf: (t: any) => string, opts: { failAt?: number } = {}) {
  const startedInputs: any[] = [];
  const cancelled: string[] = [];
  const groups: string[] = [];
  let seq = 0;
  const runner = {
    state: { dataDir, instanceId: "inst_dag" },
    validateStartTask: (t: any) => ({ cwd: cwdOf(t) }),
    validateCollaborationGroupCreation: () => undefined,
    createCollaborationGroup: () => { groups.push("grp_dag"); return { groupId: "grp_dag" }; },
    startAsync: async (t: any) => {
      const call = ++seq;
      if (opts.failAt === call) throw new Error("simulated launch failure");
      startedInputs.push(t);
      return { taskId: `tsk_dag_${call}`, role: t.role, baseRole: t.role, model: "mock/m1", status: "queued" };
    },
    onTaskSettled: () => () => undefined,
    cancelTask: async (taskId: string) => { cancelled.push(taskId); return { taskId }; },
  };
  return { runner, startedInputs, cancelled, groups };
}

function makeCtx(runner: unknown, dataDir: string, workDir: string) {
  return {
    runner, runLogs: new RunLogStore(dataDir),
    getMcpRoots: () => [workDir],
    resolveToolCwd: (explicit?: string) => explicit ?? workDir,
  };
}

const parseBody = (res: { content: Array<{ text?: string }> }): any => JSON.parse(res.content[0]?.text ?? "{}");
const readManifest = (dataDir: string, batchId: string): any =>
  JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "batches", `${batchId}.json`), "utf8"));
const item = (prompt: string, extra: Record<string, unknown> = {}) => ({ role: "explorer", prompt, ...extra });

describe("planStartTaskDag", () => {
  it("orders wave by wave, keeping caller order within a wave", () => {
    const plan = planStartTaskDag([
      item("d", { id: "d", dependsOn: ["b", "c"] }),
      item("x", { id: "x", dependsOn: ["a"] }),
      item("free"),
      item("b", { id: " b ", dependsOn: ["a", " a "] }),
      item("c", { id: "c", dependsOn: ["a"] }),
      item("a", { id: "a" }),
    ]);
    expect(plan.launchOrder).toEqual([2, 5, 1, 3, 4, 0]);
    expect(plan.localDepIndices).toEqual([[3, 4], [5], [], [5], [5], []]);
    expect(plan.itemIds).toEqual(["d", "x", "task_3", "b", "c", "a"]);
  });

  it.each<[string, any[], RegExp]>([
    ["blank id", [item("a", { id: "  " })], /non-empty/],
    ["oversized id", [item("a", { id: "x".repeat(65) })], /64/],
    ["duplicate id", [item("a", { id: "a" }), item("b", { id: " a " })], /Duplicate.*"a"/],
    ["unknown dependsOn", [item("a", { id: "a", dependsOn: ["zz"] })], /unknown.*"zz"/],
    ["fallback id is not declared", [item("a"), item("b", { dependsOn: ["task_1"] })], /unknown.*"task_1"/],
    ["blank dependsOn", [item("a", { id: "a", dependsOn: [" "] })], /non-empty/],
    ["self dependency", [item("a", { id: "a", dependsOn: ["a"] })], /depends on itself/],
    ["cycle", [
      item("a", { id: "a", dependsOn: ["c"] }), item("b", { id: "b", dependsOn: ["a"] }),
      item("c", { id: "c", dependsOn: ["b"] }), item("d", { id: "d", dependsOn: ["a"] }),
    ], /Cycle detected[^:]*: a -> c -> b -> a$/],
    ["more than 10 combined dependencies", [
      item("a", { id: "a" }),
      item("b", { dependsOn: ["a"], dependsOnTaskIds: Array.from({ length: 10 }, (_, i) => `tsk_${i}`) }),
    ], /11.*maximum is 10/],
  ])("rejects %s before anything launches", async (_name, tasks, message) => {
    expect(() => planStartTaskDag(tasks)).toThrow(message);
    const dataDir = makeTmp("aom-dag-rej-data-");
    const workDir = makeTmp("aom-dag-rej-work-");
    const fake = createFakeRunner(dataDir, () => workDir);
    await expect(handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
      createCollaborationGroup: true, tasks,
    })).rejects.toThrow(message);
    expect(fake.startedInputs).toEqual([]);
    expect(fake.groups).toEqual([]);
  });
});

describe("aom_start_task local dependsOn DAG", () => {
  it("rejects a local edge across unrelated workspaces before anything launches", async () => {
    const dataDir = makeTmp("aom-dag-ws-data-");
    const workDir = makeTmp("aom-dag-ws-a-");
    const otherDir = makeTmp("aom-dag-ws-b-");
    const fake = createFakeRunner(dataDir, (t) => t.cwd ?? workDir);
    await expect(handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
      createCollaborationGroup: true,
      tasks: [item("a", { id: "up", cwd: otherDir }), item("b", { id: "down", dependsOn: ["up"] })],
    })).rejects.toThrow(/"down".*"up".*workspace/);
    expect(fake.startedInputs).toEqual([]);
    expect(fake.groups).toEqual([]);
  });

  it("merges sibling taskIds with external ids and returns caller order with ids", async () => {
    const dataDir = makeTmp("aom-dag-merge-data-");
    const workDir = makeTmp("aom-dag-merge-work-");
    const fake = createFakeRunner(dataDir, () => workDir);
    const body = parseBody(await handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, {
      tasks: [
        item("review", { id: "review", dependsOn: ["impl"], dependsOnTaskIds: ["tsk_ext", "tsk_dag_1"] }),
        item("impl", { id: "impl" }),
      ],
    }));
    expect(fake.startedInputs.map((t) => t.prompt)).toEqual(["impl", "review"]);
    expect(fake.startedInputs[1].dependsOnTaskIds).toEqual(["tsk_ext", "tsk_dag_1"]);
    expect(fake.startedInputs[1].dependsOn).toBeUndefined();
    expect(body.tasks.map((t: any) => [t.id, t.taskId])).toEqual([["review", "tsk_dag_2"], ["impl", "tsk_dag_1"]]);
    const manifest = readManifest(dataDir, body.batchId);
    expect(manifest.plannedWaves).toEqual([["impl"], ["review"]]);
    expect(manifest.items.map((i: any) => [i.itemId, i.dependsOn, i.wave, i.taskId])).toEqual([
      ["review", ["impl"], 2, "tsk_dag_2"],
      ["impl", [], 1, "tsk_dag_1"],
    ]);
  });

  it("cancels started tasks and closes the new group when a later wave fails to launch", async () => {
    const dataDir = makeTmp("aom-dag-roll-data-");
    const workDir = makeTmp("aom-dag-roll-work-");
    const fake = createFakeRunner(dataDir, () => workDir, { failAt: 3 });
    const closed: string[] = [];
    const runner = { ...fake.runner, closeTeamGroup: (id: string) => { closed.push(id); } };
    await expect(handleStartTask(makeCtx(runner, dataDir, workDir) as never, {
      createCollaborationGroup: true,
      tasks: [
        item("c", { id: "c", dependsOn: ["b"] }),
        item("b", { id: "b", dependsOn: ["a"] }),
        item("a", { id: "a" }),
      ],
    })).rejects.toThrow(/simulated launch failure.*tsk_dag_2, tsk_dag_1.*closed/);
    expect(fake.cancelled).toEqual(["tsk_dag_2", "tsk_dag_1"]);
    expect(closed).toEqual(["grp_dag"]);
    expect(fs.existsSync(path.join(dataDir, "runs", "batches"))).toBe(false);
  });

  it("holds a coder -> architect review until the coder finishes and hands its result over", async () => {
    const dataDir = makeTmp("aom-dag-real-data-");
    const workDir = makeTmp("aom-dag-real-work-");
    const h = createRealHarness(dataDir);
    try {
      const body = parseBody(await handleStartTask(makeCtx(h.runner, dataDir, workDir) as never, {
        tasks: [
          { id: "review", role: "architect", prompt: "TASK_REVIEW", cwd: workDir, dependsOn: ["impl"] },
          { id: "impl", role: "coder", prompt: "TASK_IMPL", cwd: workDir },
        ],
      }));
      const [review, impl] = body.tasks;
      expect(review.waitingForTaskIds).toEqual([impl.taskId]);
      await waitFor(() => h.prompted("TASK_IMPL"));
      await sleep(50);
      expect(h.byKey("TASK_REVIEW")).toBeUndefined();
      expect(readManifest(dataDir, body.batchId).plannedWaves).toEqual([["impl"], ["review"]]);

      await h.release("TASK_IMPL");
      await waitFor(() => h.prompted("TASK_REVIEW"));
      expect(h.byKey("TASK_REVIEW")!.sent).toContain("RESULT_OF_TASK_IMPL");
      await h.release("TASK_REVIEW");
      await waitFor(() => readManifest(dataDir, body.batchId).status === "completed");
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("runs a diamond DAG with an extra external dependency", async () => {
    const dataDir = makeTmp("aom-dag-diamond-data-");
    const workDir = makeTmp("aom-dag-diamond-work-");
    const h = createRealHarness(dataDir);
    const ctx = makeCtx(h.runner, dataDir, workDir) as never;
    try {
      const external = parseBody(await handleStartTask(ctx, { role: "explorer", prompt: "TASK_EXT", cwd: workDir }));
      const body = parseBody(await handleStartTask(ctx, {
        tasks: [
          item("TASK_D", { id: "d", cwd: workDir, dependsOn: ["b", "c"] }),
          item("TASK_B", { id: "b", cwd: workDir, dependsOn: ["a"] }),
          item("TASK_C", { id: "c", cwd: workDir, dependsOn: ["a"], dependsOnTaskIds: [external.taskId] }),
          item("TASK_A", { id: "a", cwd: workDir }),
        ],
      }));
      const [d, b, c, a] = body.tasks.map((t: any) => t.taskId);
      expect(body.tasks[0].waitingForTaskIds).toEqual([b, c]);
      expect(body.tasks[2].waitingForTaskIds).toEqual([external.taskId, a]);
      expect(readManifest(dataDir, body.batchId).plannedWaves).toEqual([["a"], ["b", "c"], ["d"]]);

      await h.release("TASK_A");
      await h.release("TASK_B");
      await sleep(50);
      expect(h.byKey("TASK_C")).toBeUndefined();
      expect(h.byKey("TASK_D")).toBeUndefined();
      await h.release("TASK_EXT");
      await h.release("TASK_C");
      await h.release("TASK_D");
      await waitFor(() => readManifest(dataDir, body.batchId).status === "completed");
      expect(h.byKey("TASK_D")!.sent).toContain("RESULT_OF_TASK_B");
      expect(h.byKey("TASK_D")!.sent).toContain("RESULT_OF_TASK_C");
      expect((h.runner.getStatus(d) as { status: string }).status).toBe("completed");
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("does not charge a short execution timeout for waiting on a slower upstream", async () => {
    const dataDir = makeTmp("aom-dag-budget-data-");
    const workDir = makeTmp("aom-dag-budget-work-");
    const h = createRealHarness(dataDir);
    try {
      const body = parseBody(await handleStartTask(makeCtx(h.runner, dataDir, workDir) as never, {
        tasks: [
          item("TASK_SLOW", { id: "slow", cwd: workDir }),
          item("TASK_DONE", { id: "done", cwd: workDir, dependsOn: ["slow"], timeoutMs: 400 }),
          item("TASK_HUNG", { id: "hung", cwd: workDir, dependsOn: ["slow"], timeoutMs: 400 }),
        ],
      }));
      const [, done, hung] = body.tasks.map((t: any) => t.taskId);
      const status = (id: string) => (h.runner.getStatus(id) as { status: string }).status;
      await sleep(550);
      await h.release("TASK_SLOW");
      await h.release("TASK_DONE");
      await waitFor(() => status(done) === "completed");
      // The unreleased sibling still expires on its own timeoutMs, not on the leftover wait budget.
      await waitFor(() => status(hung) === "timed_out", 3000);
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("scales the dependency wait budget along the critical path", async () => {
    const dataDir = makeTmp("aom-dag-path-data-");
    const workDir = makeTmp("aom-dag-path-work-");
    const budgets = async (tasks: any[]) => {
      const fake = createFakeRunner(dataDir, () => workDir);
      await handleStartTask(makeCtx(fake.runner, dataDir, workDir) as never, { tasks });
      return Object.fromEntries(fake.startedInputs.map((t) => [t.prompt, t.dependencyWaitTimeoutMs]));
    };

    expect(await budgets([
      item("c", { id: "c", dependsOn: ["b"] }), item("b", { id: "b", dependsOn: ["a"] }), item("a", { id: "a" }),
    ])).toEqual({ a: undefined, b: 1_800_000, c: 3_600_000 });

    expect(await budgets([
      item("a", { id: "a", timeoutMs: 1_500_000 }),
      item("b", { id: "b", dependsOn: ["a"], timeoutMs: 1_000_000 }),
      item("s", { id: "s", timeoutMs: 100 }),
      item("c", { id: "c", dependsOn: ["s", "b"], timeoutMs: 200 }),
    ])).toEqual({ a: undefined, s: undefined, b: 1_800_000, c: 2_500_000 });

    const chain = Array.from({ length: 8 }, (_, i) =>
      item(`n${i}`, { id: `n${i}`, ...(i ? { dependsOn: [`n${i - 1}`] } : {}) }));
    expect((await budgets(chain)).n7).toBe(10_800_000);

    // external -> A -> B: without its own timeoutMs, A may spend a full default on the external wait first.
    const behindExternal = (extra: Record<string, unknown>) => budgets([
      item("a", { id: "a", dependsOnTaskIds: ["tsk_ext"], ...extra }), item("b", { id: "b", dependsOn: ["a"] }),
    ]);
    expect((await behindExternal({})).b).toBe(3_600_000);
    // An explicit timeoutMs already covers A's external wait as well as its execution.
    expect((await behindExternal({ timeoutMs: 2_000_000 })).b).toBe(2_000_000);
  });

  it("advertises and preserves id/dependsOn in the registered tool schema", () => {
    const tools = new Map<string, { description: string; shape: z.ZodRawShape }>();
    const server = { tool: (name: string, description: string, shape: z.ZodRawShape) => tools.set(name, { description, shape }) };
    registerTaskTools({ server } as never);
    const tool = tools.get("aom_start_task")!;
    const parsed = z.object(tool.shape).parse({ tasks: [{ id: "r", dependsOn: ["i"], prompt: "p" }] }) as any;
    expect(parsed.tasks[0]).toMatchObject({ id: "r", dependsOn: ["i"] });
    expect(tool.description).toMatch(/dependsOn/);
  });
});

describe("async batch item ids", () => {
  it("uses declared ids and deduplicates collisions with fallbacks safely", () => {
    const launcher = createAsyncBatchLauncher({} as never, [
      { prompt: "a", id: " task_2 " }, { prompt: "b" }, { prompt: "c", id: "x\u0007y" }, { prompt: "d", id: "xy" },
    ]);
    expect([0, 1, 2, 3].map((i) => launcher.metaAt(i).batchItemId)).toEqual(["task_2", "task_2_2", "xy", "xy_2"]);
  });
});

describe("investigation_report answer ceiling", () => {
  const evaluate = (length: number) => evaluateOutputContract(
    `\`\`\`json\n${JSON.stringify({ answer: "a".repeat(length), confidence: "high", evidence: [] })}\n\`\`\``,
    getOutputContractPreset("investigation_report"),
  );

  it("accepts a 12,000 char answer and rejects 16,001", () => {
    expect(evaluate(12_000).ok).toBe(true);
    expect(evaluate(16_001).ok).toBe(false);
  });
});
