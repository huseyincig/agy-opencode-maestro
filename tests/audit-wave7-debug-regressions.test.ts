import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureUserConfigFile } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { OpenCodeGoQuotaRotator, type GoAccountUsage } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import { awaitDependencies } from "../src/runner/dependencies.js";
import { collectResumeFileAudit } from "../src/runner/resume-helpers.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { closeTeamGroup, getTeamGroupStatus, listTeamGroups } from "../src/runner/team.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { createMaestroServer } from "../src/server.js";
import type { ModelInfo, TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setupModels(dataDir: string): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

function makeManaged(taskId: string, cwd: string, extra: Partial<ManagedTask> = {}): ManagedTask {
  return {
    taskId, role: "coder", baseRole: "coder", cwd, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 1000, status: "running", phase: "running", turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), startedAt: 100, lastEventAt: 100, toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(),
    promise: Promise.resolve({} as TaskResult), ...extra,
  } as ManagedTask;
}

describe("audit wave 7: full scan & debug regressions", () => {
  it("fails closed across delegate, batch, start and steer when a roots-capable MCP host returns empty/failed roots", async () => {
    const dataDir = makeTmp("aom-w7-roots-data-");
    setupModels(dataDir);
    let failRoots = false;
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_never" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      updateSession: async () => undefined,
      interruptSession: async () => ({ interrupted: true }),
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const { server, shutdown } = createMaestroServer({ dataDir, client: mockClient });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "roots-host", version: "1.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      if (failRoots) throw new Error("roots unavailable");
      return { roots: [] };
    });
    await Promise.all([server.connect(st), client.connect(ct)]);

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      return {
        isError: res.isError === true,
        text: ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "",
      };
    };

    try {
      // Empty roots from a roots-capable host must fail closed on delegate, batch, and start.
      const d1 = await call("aom_delegate_task", { role: "explorer", prompt: "hi" });
      expect(d1.isError).toBe(true);
      expect(d1.text).toMatch(/authorized|root|boundary/i);

      const b1 = await call("aom_delegate_batch", { tasks: [{ role: "explorer", prompt: "hi" }] });
      expect(b1.isError).toBe(true);
      expect(b1.text).toMatch(/authorized|root|boundary/i);

      const s1 = await call("aom_start_task", { role: "explorer", prompt: "hi" });
      expect(s1.isError).toBe(true);
      expect(s1.text).toMatch(/authorized|root|boundary/i);

      failRoots = true;
      await client.sendRootsListChanged();
      const d2 = await call("aom_delegate_task", { role: "explorer", prompt: "hi" });
      expect(d2.isError).toBe(true);
    } finally {
      await client.close();
      await shutdown();
    }
  });

  it("blocks team historical fallback from exposing denied live groups under narrower workspace roots", () => {
    const dataDir = makeTmp("aom-w7-team-data-");
    const workRoot = makeTmp("aom-w7-team-work-");
    const subDir = path.join(workRoot, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const store = new CollaborationStore(dataDir, "inst-live");
    const runLogs = new RunLogStore(dataDir);
    const groupId = store.createGroup({ workspaceRoot: workRoot, ownerInstanceId: "inst-live" }).groupId;
    store.enrollTask(groupId, "tsk_sub", subDir, [workRoot]);
    runLogs.saveTaskRecord({
      taskId: "tsk_sub", role: "explorer", baseRole: "explorer", cwd: subDir,
      collaborationGroupId: groupId, modelUsed: "mock/m1", status: "completed",
      startedAt: 10, finishedAt: 20, durationMs: 10, toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0, filesChanged: [], summaryExcerpt: "done", logPath: "",
    });
    const state = {
      instanceId: "inst-live", tasks: new Map(), resumingTasks: new Set(),
      collaboration: store, runLogs,
    } as unknown as RunnerState;

    // Manager scoped only to /work/sub must NOT see /work live group via historical fallback.
    expect(listTeamGroups(state, { workspaceRoots: [subDir], includeClosed: true }).groups).toEqual([]);
    expect(() => getTeamGroupStatus(state, groupId, { workspaceRoots: [subDir] })).toThrow(/not found or is not authorized/);
    expect(() => closeTeamGroup(state, groupId, { workspaceRoots: [subDir] })).toThrow(/not found or is not authorized/);
  });

  it("detects replayId conflicts on changed references/caller and uses canonical-index read cursors", () => {
    const dataDir = makeTmp("aom-w7-collab-data-");
    const workDir = makeTmp("aom-w7-collab-work-");
    const store = new CollaborationStore(dataDir, "inst-c");
    const groupId = store.createGroup({ workspaceRoot: workDir, ownerInstanceId: "inst-c" }).groupId;
    store.enrollTask(groupId, "tsk_a", workDir, [workDir]);

    store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "finding",
      references: [{ path: "src/a.ts", line: 1 }], replayId: "rep-1",
    });
    expect(() => store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "finding",
      references: [{ path: "src/b.ts", line: 2 }], replayId: "rep-1",
    })).toThrow(/different payload/);
    expect(() => store.publish({
      groupId, caller: { kind: "worker", taskId: "tsk_a", role: "coder" }, kind: "evidence", text: "finding",
      references: [{ path: "src/a.ts", line: 1 }], replayId: "rep-1",
    })).toThrow(/different payload/);

    // Unknown entryId cursor returns empty (does not silently restart at index 0), and interleaved filter pagination works.
    const e1 = store.publish({ groupId, caller: { kind: "manager" }, kind: "inform", text: "a1", topic: "auth" }).entry;
    store.publish({ groupId, caller: { kind: "manager" }, kind: "inform", text: "b1", topic: "billing" });
    const e3 = store.publish({ groupId, caller: { kind: "manager" }, kind: "inform", text: "a2", topic: "auth" }).entry;
    const page1 = store.read({ groupId, caller: { kind: "manager" }, topic: "auth", limit: 1 });
    expect(page1.entries.map((e) => e.id)).toEqual([e1.id]);
    expect(page1.hasMore).toBe(true);
    const page2 = store.read({ groupId, caller: { kind: "manager" }, topic: "auth", afterCursor: page1.nextCursor!, limit: 1 });
    expect(page2.entries.map((e) => e.id)).toEqual([e3.id]);
    expect(page2.hasMore).toBe(false);
    expect(store.read({ groupId, caller: { kind: "manager" }, afterCursor: "ent_unknown" }).entries).toEqual([]);
  });

  it("ignores late form events after outcome latch, surfaces pre-accept reused failure, orders resume archive before terminal publish & keeps collaborationGroupId", async () => {
    const dataDir = makeTmp("aom-w7-sess-data-");
    const workDir = makeTmp("aom-w7-sess-work-");
    setupModels(dataDir);

    // 1) Late form event after session.idle must NOT mutate pendingQuestion or phase.
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
    const managed = makeManaged("tsk_form", workDir);
    const warnings: string[] = [];
    const tracker = subscribeTurnEvents(
      {
        models: { invalidate: () => undefined },
        liveStatus: { sync: () => undefined },
        runLogs: { append: () => "" },
        tasks: new Map([[managed.taskId, managed]]),
      } as unknown as RunnerState,
      {
        client: { subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => { listeners.add(cb); return () => listeners.delete(cb); } } as unknown as OpenCodeClient,
        managed, sessionId: "ses_f", baseRole: "explorer", execDir: workDir,
        waitAbort: new AbortController(), warnings,
      },
    );
    emit({ type: "session.idle", data: { sessionID: "ses_f" } });
    emit({ type: "form.asked", data: { sessionID: "ses_f", question: "LATE_SHOULD_NOT_STICK" } });
    expect(tracker.getOutcome()).toBe("succeeded");
    expect(managed.pendingQuestion).toBeUndefined();
    expect(managed.phase).not.toBe("needs_input");
    expect(warnings).toHaveLength(0);
    tracker.cleanup();

    // 2) Resume: pre-accept failure on empty turn surfaces failure; archive finishes before terminal status; collaborationGroupId preserved.
    let turnNum = 0;
    let releaseArchive!: () => void;
    let statusDuringArchive: string | undefined;
    const runnerListeners = new Set<(ev: OpenCodeEvent) => void>();
    const emitRunner = (ev: OpenCodeEvent) => { for (const l of runnerListeners) l(ev); };
    let runnerRef!: TaskRunner;
    let trackedTaskId = "";
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_res_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        turnNum++;
        if (turnNum === 1) {
          setTimeout(() => emitRunner({ type: "session.execution.succeeded", data: { sessionID: sid } }), 5);
        } else if (turnNum === 2) {
          // Turn 2: fast failure arrives BEFORE promptSession resolves, and turn produces no new assistant message.
          emitRunner({ type: "session.execution.failed", data: { sessionID: sid, error: "fast provider failure" } });
          await new Promise((r) => setTimeout(r, 10));
          setTimeout(() => emitRunner({ type: "session.idle", data: { sessionID: sid } }), 5);
        } else {
          setTimeout(() => emitRunner({ type: "session.execution.succeeded", data: { sessionID: sid } }), 5);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => {
        if (turnNum === 1 || turnNum === 2) {
          return [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "turn1" }] }];
        }
        return [
          { info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "turn1" }] },
          { info: { id: "msg_3", role: "assistant" }, parts: [{ type: "text", text: "turn3" }] },
        ];
      },
      getSessionDiff: async () => [],
      updateSession: async (_sid: string, patch: { archived?: boolean }) => {
        if (turnNum === 3 && patch.archived === true) {
          statusDuringArchive = (runnerRef.getStatus(trackedTaskId) as { status: string }).status;
          await new Promise<void>((r) => { releaseArchive = r; });
        }
      },
      interruptSession: async () => ({ interrupted: true }),
      replyPermission: async () => undefined,
      subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
        runnerListeners.add(cb);
        return () => runnerListeners.delete(cb);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    runnerRef = new TaskRunner({
      dataDir, getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }), cooldowns, runLogs: new RunLogStore(dataDir),
    });
    const groupId = runnerRef.createCollaborationGroup({ workspaceRoot: workDir }).groupId;
    const r1 = await runnerRef.runSync(
      { role: "explorer", prompt: "turn1", cwd: workDir, collaborationGroupId: groupId },
      { mcpRoots: [workDir] },
    );
    trackedTaskId = r1.taskId;
    expect(r1.status).toBe("completed");
    expect(r1.collaborationGroupId).toBe(groupId);

    // Turn 2: deferred pre-accept failure surfaces as failed (not empty/completed) and preserves collaborationGroupId.
    await runnerRef.steerTask(r1.taskId, "turn2", "steer", 3000, [workDir]);
    const w2 = await runnerRef.waitTasks([r1.taskId], { timeoutMs: 3000 });
    expect(w2.completed[0]?.status).toBe("failed");
    expect(w2.completed[0]?.error).toMatch(/fast provider failure/);
    expect(w2.completed[0]?.collaborationGroupId).toBe(groupId);

    // Turn 3: while archive is pending, status is still non-terminal ("running"); once archive finishes, status completes with groupId.
    await runnerRef.steerTask(r1.taskId, "turn3", "steer", 3000, [workDir]);
    const waitP = runnerRef.waitTasks([r1.taskId], { timeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(statusDuringArchive).toBe("running");
    releaseArchive();
    const w3 = await waitP;
    expect(w3.completed[0]?.status).toBe("completed");
    expect(w3.completed[0]?.collaborationGroupId).toBe(groupId);
  });

  it("enforces turnStartedAtMs in resume write audit, cancels dependency poll on timeout, honors Go forceRefresh & detects recycled daemon owner PID", async () => {
    const workDir = makeTmp("aom-w7-misc-work-");
    const dataDir = makeTmp("aom-w7-misc-data-");

    // 1) Resume write audit with turnStartedAtMs rejects prior-turn sibling write as excuse.
    const priorEnd = Date.now() - 10_000;
    const turnStart = Date.now();
    const sibling = makeManaged("tsk_sib", workDir, {
      status: "completed", phase: "completed", finishedAt: priorEnd,
      confirmedTouchedPaths: new Set(["out.ts"]),
      confirmedTouchedPathsAt: new Map([["out.ts", priorEnd]]),
    });
    const current = makeManaged("tsk_cur", workDir, { writeScope: ["allowed.ts"] });
    const audit = await collectResumeFileAudit({
      state: {
        tasks: new Map([[sibling.taskId, sibling], [current.taskId, current]]),
        fileLocks: { resolveLockRoot: () => workDir },
      } as unknown as RunnerState,
      managed: current,
      client: { getSessionDiff: async () => [{ path: "out.ts" }], getSessionContext: async () => [] } as unknown as OpenCodeClient,
      sessionId: "ses_cur", baseRole: "coder", execDir: workDir,
      allowedWriteGlobs: ["**/*"], writeScope: ["allowed.ts"],
      turnStartedAtMs: turnStart, warnings: [],
    });
    expect(audit.boundaryViolation).toBe(true);

    // 2) Dependency poll exits cleanly when budget expires while producer stays in resumingTasks.
    const dep = makeManaged("tsk_stuck_res", workDir, { status: "completed" });
    const next = makeManaged("tsk_waiter", workDir, { status: "queued" });
    const depState = {
      instanceId: "i", tasks: new Map([[dep.taskId, dep], [next.taskId, next]]),
      resumingTasks: new Set([dep.taskId]), liveStatus: { sync: () => undefined },
      runLogs: new RunLogStore(dataDir),
    } as unknown as RunnerState;
    const depOutcome = await awaitDependencies(depState, next, [dep.taskId], {
      budgetMs: 40, signal: new AbortController().signal,
    });
    expect(depOutcome.ok).toBe(false);
    if (!depOutcome.ok) expect(depOutcome.status).toBe("timed_out");

    // 3) Go quota: forceRefresh probes even while locked, and explicit quota error does not settle on generic model_fallback.
    let probes = 0;
    const healthyUsage: GoAccountUsage = {
      rolling: { status: "ok", percent: 10, resetsAt: null },
      weekly: { status: "ok", percent: 10, resetsAt: null },
      monthly: { status: "ok", percent: 10, resetsAt: null },
    };
    const depletedUsage: GoAccountUsage = {
      rolling: { status: "ok", percent: 0, resetsAt: null },
      weekly: { status: "ok", percent: 0, resetsAt: null },
      monthly: { status: "rate-limited", percent: 100, resetsAt: new Date(Date.now() + 60_000).toISOString() },
    };
    const rotator = new OpenCodeGoQuotaRotator({
      fetchUsage: async (key) => {
        probes++;
        if (key === "k1") return probes === 1 ? depletedUsage : healthyUsage;
        return healthyUsage;
      },
    });
    const creds = [
      { id: "c1", integrationID: "opencode", label: "Go 1", active: true, value: { key: "k1" } },
      { id: "c2", integrationID: "opencode", label: "Go 2", active: false, value: { key: "k2" } },
    ];
    let activeId = "c1";
    const quotaClient = {
      listCredentials: async () => creds.map((c) => ({ ...c, active: c.id === activeId })),
      activateCredential: async (id: string) => { activeId = id; },
    };
    // First call locks c1 as depleted and rotates to c2.
    const rRotate = await rotator.handleRateLimitError(quotaClient, new Error("provider.go-limit exceeded"));
    expect(rRotate.rotated).toBe(true);
    // Simulate manual external reactivation of c1 while lock is still live; forceRefresh must re-probe fresh usage!
    activeId = "c1";
    const probesBefore = probes;
    await rotator.handleRateLimitError(quotaClient, new Error("HTTP 429 rate limit"));
    expect(probes).toBeGreaterThan(probesBefore);

    // 4) Daemon ownerStartId mismatch detects recycled owner PID (proceeds past owner-alive check to daemon verification).
    const daemonData = makeTmp("aom-w7-daemon-");
    fs.writeFileSync(
      path.join(daemonData, "daemon.json"),
      JSON.stringify({ pid: process.ppid, ownerPid: process.ppid, ownerStartId: "stale-owner-start-id", startId: "stale-daemon-start-id" }),
    );
    const mgr = new OpenCodeDaemonManager({ dataDir: daemonData });
    await (mgr as unknown as { reapOrphanDaemon: () => Promise<void> }).reapOrphanDaemon();
    expect(mgr.orphanWarnings.join(" ")).toMatch(/Skipped terminating stale daemon PID/);
  });
});
