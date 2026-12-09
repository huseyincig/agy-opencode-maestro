import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeBatch } from "../src/batch.js";
import { ensureUserConfigFile } from "../src/config.js";
import { registerCollabTools } from "../src/mcp/collab-tools.js";
import { registerTaskTools } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner, type TaskSnapshot } from "../src/runner.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import { closeTeamGroup, getTeamGroupStatus, listTeamGroups } from "../src/runner/team.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { ModelInfo, TaskResult, TaskStatus } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setupConfig(dataDir: string, maxConcurrency = 2): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = maxConcurrency;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "t1", role: "explorer", baseRole: "explorer", status: "completed", modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "", truncated: false, logPath: "",
    toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...overrides,
  };
}

function makeManaged(taskId: string, status: TaskStatus, cwd: string, extra: Partial<ManagedTask> = {}): ManagedTask {
  return {
    taskId, role: "explorer", baseRole: "explorer", cwd, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 1000, status, phase: status, turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), startedAt: 100, lastEventAt: 100, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve(makeResult({ taskId, status })),
    result: status === "completed" || status === "failed" ? makeResult({ taskId, status }) : undefined,
    ...extra,
  } as ManagedTask;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (check()) return; await sleep(10); }
  throw new Error("Timed out waiting for condition");
}

function createHarness(dataDir: string, opts: { maxConcurrency?: number; manualKeys?: string[] } = {}) {
  setupConfig(dataDir, opts.maxConcurrency ?? 2);
  const manual = new Set(opts.manualKeys ?? []);
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string }> = [];
  const promptsBySid = new Map<string, number>();
  const instructionsBySid = new Map<string, string[]>();
  const promptedKeys: string[] = [];
  let seq = 0;
  const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
  const keyFor = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;
  const latestSid = (key: string) => sessions.filter((s) => s.key === key).at(-1)?.sid;
  const release = (key: string, kind: "ok" | "fail" | "question" = "ok") => {
    const sid = latestSid(key);
    if (!sid) throw new Error(`No session for ${key}`);
    if (kind === "fail") emit({ type: "session.execution.failed", data: { sessionID: sid, error: "boom" } });
    else if (kind === "question") {
      emit({ type: "form.asked", data: { sessionID: sid, question: "Need answer?" } });
    } else emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
  };

  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_tm_${++seq}`;
      sessions.push({ sid, key: keyFor(String(o.title ?? "")) });
      return { id: sid };
    },
    putSessionInstruction: async (sid: string, _k: string, content: string) => {
      const list = instructionsBySid.get(sid) ?? [];
      list.push(content);
      instructionsBySid.set(sid, list);
    },
    promptSession: async (sid: string) => {
      const s = sessions.find((e) => e.sid === sid);
      if (!s) return;
      const count = (promptsBySid.get(sid) ?? 0) + 1;
      promptsBySid.set(sid, count);
      if (count === 1) promptedKeys.push(s.key);
      if (count === 1 && manual.has(s.key)) return;
      setTimeout(() => emit({ type: "session.execution.succeeded", data: { sessionID: sid } }), 5);
    },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async (sid: string) => {
      const count = promptsBySid.get(sid) ?? 1;
      return Array.from({ length: count }, (_, idx) => ({
        info: { id: `msg_${sid}_${idx + 1}`, role: "assistant" },
        parts: [{ type: "text", text: `Done ${sid}#${idx + 1}` }],
      }));
    },
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    replyPermission: async () => undefined,
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  } as unknown as OpenCodeClient;

  const runLogs = new RunLogStore(dataDir);
  const cooldowns = new ProviderCooldownTracker();
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns }),
    cooldowns,
    runLogs,
  });
  return {
    runner, runLogs, promptedKeys, release,
    instructionsFor: (key: string) =>
      sessions.filter((s) => s.key === key).flatMap((s) => instructionsBySid.get(s.sid) ?? []),
  };
}

async function createMcpPair(runner: TaskRunner, runLogs: RunLogStore, roots: () => string[], defaultCwd: string) {
  const server = new McpServer({ name: "team-test", version: "1.0.0" });
  registerTaskTools({
    server, runner, runLogs, awaitRootsReady: async () => undefined,
    getMcpRoots: roots, resolveToolCwd: (cwd?: string) => cwd ?? defaultCwd,
  });
  registerCollabTools({ server, runner, awaitRootsReady: async () => undefined, getMcpRoots: roots });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "team-client", version: "1.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return {
      isError: res.isError === true,
      body: JSON.parse(((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "{}") as Record<string, unknown>,
    };
  };
  return { client, server, call };
}

describe("aom_team collaboration group management addendum", () => {
  it("lists and distinguishes two explicit groups via MCP, validates action inputs & paginates compact summaries", async () => {
    const dataDir = makeTmp("aom-tm-c1-data-");
    const workDir = makeTmp("aom-tm-c1-work-");
    const h = createHarness(dataDir);
    const mcp = await createMcpPair(h.runner, h.runLogs, () => [workDir], workDir);
    try {
      const s1 = await mcp.call("aom_start_task", {
        role: "explorer", prompt: "TASK_G1", cwd: workDir, createCollaborationGroup: true,
      });
      const s2 = await mcp.call("aom_start_task", {
        role: "explorer", prompt: "TASK_G2", cwd: workDir, createCollaborationGroup: true,
      });
      const g1 = s1.body.collaborationGroupId as string;
      const g2 = s2.body.collaborationGroupId as string;
      expect(g1).not.toBe(g2);
      await h.runner.waitTasks([s1.body.taskId as string, s2.body.taskId as string], { timeoutMs: 2500 });

      await mcp.call("aom_collab_publish", {
        groupId: g1, kind: "question", text: "SECRET_BODY_DO_NOT_INLINE_IN_TEAM_STATUS", topic: "api",
      });

      const page1 = await mcp.call("aom_team", { action: "list", limit: 1 });
      expect(page1.isError).toBe(false);
      expect((page1.body.groups as unknown[]).length).toBe(1);
      expect(page1.body.total).toBe(2);
      expect(page1.body.hasMore).toBe(true);
      expect(page1.body.nextCursor).toBe(1);

      const page2 = await mcp.call("aom_team", { action: "list", cursor: 1, limit: 1 });
      expect((page2.body.groups as unknown[]).length).toBe(1);
      expect(page2.body.hasMore).toBe(false);
      expect(page2.body.nextCursor).toBeNull();

      const status = await mcp.call("aom_team", { action: "status", groupId: g1 });
      expect(status.isError).toBe(false);
      expect(status.body).toMatchObject({
        groupId: g1, state: "open", activity: "idle", kind: "explicit",
        liveMembership: true, directWorkerCommunication: "unsupported", openQuestions: 1, reportedBlockers: 0,
      });
      expect(JSON.stringify(status.body)).not.toContain("SECRET_BODY_DO_NOT_INLINE_IN_TEAM_STATUS");

      // Action-specific input validation
      expect((await mcp.call("aom_team", { action: "status" })).isError).toBe(true);
      expect((await mcp.call("aom_team", { action: "close" })).isError).toBe(true);
      expect((await mcp.call("aom_team", { action: "list", groupId: g1 })).isError).toBe(true);
    } finally {
      await h.runner.cancelAll();
      await mcp.client.close();
      await mcp.server.close();
    }
  });

  it("keeps explicit group open-idle after members finish with zero held slots and lets manager add follow-up work", async () => {
    const dataDir = makeTmp("aom-tm-c2-data-");
    const workDir = makeTmp("aom-tm-c2-work-");
    const h = createHarness(dataDir, { maxConcurrency: 1 });
    const mcp = await createMcpPair(h.runner, h.runLogs, () => [workDir], workDir);
    try {
      const first = await mcp.call("aom_start_task", {
        role: "explorer", prompt: "TASK_WAVE1", cwd: workDir, createCollaborationGroup: true,
      });
      const groupId = first.body.collaborationGroupId as string;
      await h.runner.waitTasks([first.body.taskId as string], { timeoutMs: 2500 });

      // Explicit group stays open & idle; an unrelated task still runs with maxConcurrency=1 (no held slot!).
      const idleStatus = await mcp.call("aom_team", { action: "status", groupId });
      expect(idleStatus.body).toMatchObject({ state: "open", activity: "idle", kind: "explicit" });
      const unrelated = await h.runner.runSync({ role: "explorer", prompt: "TASK_OTHER", cwd: workDir }, { mcpRoots: [workDir] });
      expect(unrelated.status).toBe("completed");

      await mcp.call("aom_collab_publish", { groupId, kind: "evidence", text: "WAVE1_VERIFIED_CONTRACT" });
      const second = await mcp.call("aom_start_task", {
        role: "explorer", prompt: "TASK_WAVE2", cwd: workDir, collaborationGroupId: groupId,
      });
      await h.runner.waitTasks([second.body.taskId as string], { timeoutMs: 2500 });
      expect(h.instructionsFor("TASK_WAVE2").join("\n")).toContain("WAVE1_VERIFIED_CONTRACT");

      const closed = await mcp.call("aom_team", { action: "close", groupId });
      expect(closed.body).toMatchObject({ state: "closed", activity: "closed", liveMembership: false, alreadyClosed: false });
      expect((closed.body.counts as { total: number; completed: number })).toMatchObject({ total: 2, completed: 2 });
    } finally {
      await h.runner.cancelAll();
      await mcp.client.close();
      await mcp.server.close();
    }
  });

  it("auto-closes implicit static-batch groups on completion/failure while preserving explicit groups used in a batch", async () => {
    const dataDir = makeTmp("aom-tm-c3-data-");
    const workDir = makeTmp("aom-tm-c3-work-");
    const h = createHarness(dataDir, { manualKeys: ["TASK_FAIL"] });
    try {
      const failBatchPromise = executeBatch(h.runner, {
        tasks: [
          { id: "a", role: "explorer", prompt: "TASK_FAIL", cwd: workDir },
          { id: "b", role: "explorer", prompt: "TASK_SKIP", cwd: workDir, dependsOn: ["a"] },
        ],
        enableCollaborationGroup: true,
        mcpRoots: [workDir],
      });
      await waitFor(() => h.promptedKeys.includes("TASK_FAIL"));
      h.release("TASK_FAIL", "fail");
      const failedBatch = await failBatchPromise;
      expect(failedBatch.status).toBe("failed");
      const batchStatus = h.runner.getTeamGroupStatus(failedBatch.collaborationGroupId!, { workspaceRoots: [workDir] });
      expect(batchStatus).toMatchObject({ state: "closed", activity: "closed", kind: "batch", liveMembership: false });

      // Explicit group passed into a batch stays open-idle after batch completes.
      const explicitId = h.runner.createCollaborationGroup({ workspaceRoot: workDir }).groupId;
      const okBatch = await executeBatch(h.runner, {
        tasks: [{ id: "x", role: "explorer", prompt: "TASK_BATCH_OK", cwd: workDir }],
        collaborationGroupId: explicitId,
        mcpRoots: [workDir],
      });
      expect(okBatch.status).toBe("completed");
      expect(h.runner.getTeamGroupStatus(explicitId, { workspaceRoots: [workDir] })).toMatchObject({
        state: "open", activity: "idle", kind: "explicit",
      });
    } finally {
      await h.runner.cancelAll();
    }
  });

  it("rejects close on unsettled members (running/queued/resuming/transitioning/needs_input/reconcile), closes idempotently & does not reopen on member resume", async () => {
    const dataDir = makeTmp("aom-tm-c4-data-");
    const workDir = makeTmp("aom-tm-c4-work-");
    const h = createHarness(dataDir, { maxConcurrency: 3, manualKeys: ["TASK_RUN"] });
    try {
      const groupId = h.runner.createCollaborationGroup({ workspaceRoot: workDir }).groupId;
      const tRun = await h.runner.startAsync(
        { role: "explorer", prompt: "TASK_RUN", cwd: workDir, collaborationGroupId: groupId },
        { mcpRoots: [workDir] },
      );
      await waitFor(() => h.promptedKeys.includes("TASK_RUN"));
      const tDep = await h.runner.startAsync(
        { role: "explorer", prompt: "TASK_DEP", cwd: workDir, collaborationGroupId: groupId, dependsOnTaskIds: [tRun.taskId] },
        { mcpRoots: [workDir] },
      );
      await waitFor(() => (h.runner.getStatus(tDep.taskId) as TaskSnapshot).waitingForTaskIds !== undefined);

      // Status reports dependency wait and running activity; close rejects without cancelling work!
      const liveStatus = h.runner.getTeamGroupStatus(groupId, { workspaceRoots: [workDir] });
      expect(liveStatus).toMatchObject({ state: "open", activity: "active" });
      expect(liveStatus.counts).toMatchObject({ running: 1, queued: 1, dependencyBlocked: 1 });
      expect(liveStatus.members.find((m) => m.taskId === tDep.taskId)?.waitingForTaskIds).toEqual([tRun.taskId]);
      expect(() => h.runner.closeTeamGroup(groupId, { workspaceRoots: [workDir] }))
        .toThrow(new RegExp(`${tRun.taskId}.*${tDep.taskId}|${tDep.taskId}.*${tRun.taskId}`));
      expect((h.runner.getStatus(tRun.taskId) as TaskSnapshot).status).toBe("running");

      // Publish unresolved question & claimed blocker; once settled, close succeeds and reports them without blocking!
      h.runner.publishCollaborationEntry({ groupId, kind: "question", text: "Open peer question?", workspaceRoots: [workDir] });
      h.runner.publishCollaborationEntry({ groupId, kind: "blocker", text: "Claimed blocker", workspaceRoots: [workDir] });
      h.release("TASK_RUN", "ok");
      await h.runner.waitTasks([tRun.taskId, tDep.taskId], { timeoutMs: 2500 });

      const closed = h.runner.closeTeamGroup(groupId, { workspaceRoots: [workDir] });
      expect(closed).toMatchObject({
        state: "closed", activity: "closed", alreadyClosed: false, openQuestions: 1, reportedBlockers: 1,
      });
      expect(closed.note).toMatch(/question.*blocker|blocker.*question/i);

      // Repeat close is idempotent; resuming a member of the closed group succeeds without reopening membership.
      expect(h.runner.closeTeamGroup(groupId, { workspaceRoots: [workDir] })).toMatchObject({
        state: "closed", alreadyClosed: true,
      });
      await h.runner.steerTask(tRun.taskId, "follow up", "steer", 2500, [workDir]);
      await h.runner.waitTasks([tRun.taskId], { timeoutMs: 2500 });
      expect(h.runner.getTeamGroupStatus(groupId, { workspaceRoots: [workDir] })).toMatchObject({
        state: "closed", liveMembership: false,
      });
    } finally {
      await h.runner.cancelAll();
    }

    // Synthetic state checks for resuming, transitioning, needs_input, and needsReconciliation guards
    const store = new CollaborationStore(makeTmp("aom-tm-c4s-"), "inst-s");
    const runLogs = new RunLogStore(makeTmp("aom-tm-c4l-"));
    for (const [label, task] of [
      ["needs_input", makeManaged("t_ni", "needs_input", workDir)],
      ["resuming", makeManaged("t_res", "completed", workDir, { resumePrepPromise: new Promise(() => undefined) })],
      ["transitioning", makeManaged("t_tr", "completed", workDir, { activeTurnGeneration: 2, finishedAt: undefined })],
      ["needs_reconciliation", makeManaged("t_rec", "failed", workDir, { needsReconciliation: true })],
    ] as Array<[string, ManagedTask]>) {
      const g = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-s" }).groupId;
      store.enrollTask(g, task.taskId, workDir, [workDir]);
      const state = {
        instanceId: "inst-s", tasks: new Map([[task.taskId, task]]), resumingTasks: new Set<string>(),
        collaboration: store, runLogs,
      } as unknown as RunnerState;
      expect(() => closeTeamGroup(state, g, { workspaceRoots: [workDir] }), label).toThrow(/unsettled/);
    }
  });

  it("enforces close vs enroll/publish boundaries, non-leaking auth, open-group cap, restart history & no-group fast path", () => {
    const dataDir = makeTmp("aom-tm-c5-data-");
    const workDir = makeTmp("aom-tm-c5-work-");
    const foreignDir = makeTmp("aom-tm-c5-foreign-");
    const store = new CollaborationStore(dataDir, "inst-live", 2, 2);
    const runLogs = new RunLogStore(dataDir);
    const state = {
      instanceId: "inst-live", tasks: new Map<string, ManagedTask>(), resumingTasks: new Set<string>(),
      collaboration: store, runLogs,
    } as unknown as RunnerState;

    // Open-group capacity bound rejects new groups clearly rather than silently closing existing open groups.
    const g1 = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-live" }).groupId;
    const g2 = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-live" }).groupId;
    expect(() => store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-live" }))
      .toThrow(/Open collaboration group limit reached \(2\/2\)/);
    expect(listTeamGroups(state, { workspaceRoots: [workDir] }).total).toBe(2);

    // Close wins vs late enroll/publish (including obsolete generation).
    store.enrollTask(g1, "t_old", workDir, [workDir]);
    state.tasks.set("t_old", makeManaged("t_old", "completed", workDir));
    closeTeamGroup(state, g1, { workspaceRoots: [workDir] });
    expect(() => store.enrollTask(g1, "t_late", workDir, [workDir])).toThrow(/closed/);
    expect(() => store.publish({
      groupId: g1, caller: { kind: "worker", taskId: "t_old", role: "coder", turn: 1 },
      kind: "inform", text: "obsolete turn", workspaceRoots: [workDir],
    })).toThrow(/closed/);
    // Closing g1 freed one open slot!
    expect(() => store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-live" })).not.toThrow();

    // Unauthorized workspace roots, empty roots, and unknown groupId do not expose data and throw identical error.
    expect(listTeamGroups(state, { workspaceRoots: [foreignDir], includeClosed: true }).groups).toEqual([]);
    expect(listTeamGroups(state, { workspaceRoots: [], includeClosed: true }).groups).toEqual([]);
    let foreignErr = "";
    let unknownErr = "";
    try { getTeamGroupStatus(state, g2, { workspaceRoots: [foreignDir] }); } catch (e) { foreignErr = (e as Error).message; }
    try { getTeamGroupStatus(state, "grp_missing_999", { workspaceRoots: [foreignDir] }); } catch (e) { unknownErr = (e as Error).message; }
    expect(foreignErr.replace(g2, "ID")).toBe(unknownErr.replace("grp_missing_999", "ID"));

    // Pre-restart persisted collaboration record reports interrupted/historical without live membership or reopening.
    runLogs.saveTaskRecord({
      taskId: "tsk_pre_restart", role: "architect", baseRole: "architect", cwd: workDir,
      collaborationGroupId: "grp_pre_restart_abc", modelUsed: "mock/m1", status: "cancelled",
      startedAt: 10, finishedAt: 20, durationMs: 10, toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0, filesChanged: [], summaryExcerpt: "interrupted", logPath: "",
    });
    expect(listTeamGroups(state, { workspaceRoots: [workDir], includeClosed: false }).groups
      .some((g) => g.groupId === "grp_pre_restart_abc")).toBe(false);
    const withHist = listTeamGroups(state, { workspaceRoots: [workDir], includeClosed: true });
    expect(withHist.groups.find((g) => g.groupId === "grp_pre_restart_abc")).toMatchObject({
      state: "interrupted", activity: "historical", kind: "historical", liveMembership: false,
    });
    expect(closeTeamGroup(state, "grp_pre_restart_abc", { workspaceRoots: [workDir] })).toMatchObject({
      state: "interrupted", liveMembership: false, alreadyClosed: true,
    });
  });
});
