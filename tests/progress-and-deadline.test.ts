import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch, ensureUserConfigFile } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { SseEventHub } from "../src/opencode/events.js";
import { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { autoSelectRelevantSkills } from "../src/router.js";
import { RunLogStore, truncateSummary } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createExecutionDeadline } from "../src/runner/helpers.js";
import { computeStallState } from "../src/runner/task-store.js";
import type { ManagedTask } from "../src/runner/types.js";
import type { SkillRecord } from "../src/skills.js";
import { parseVerifierSummary } from "../src/structured.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function setupModelsConfig(dataDir: string, maxConcurrency = 5): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = maxConcurrency;
  for (const role of ["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("live progress observability, queue/execution deadline separation & partial preservation", () => {
  it("tracks OpenCode v2.4 streaming phases (reasoning, text, compaction, background jobs) and distinguishes active work from silence", async () => {
    const dataDir = makeTmp("aom-prog-data-");
    const workDir = makeTmp("aom-prog-work-");
    setupModelsConfig(dataDir);

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let activeSid = "";
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => {
        activeSid = "ses_prog_1";
        return { id: activeSid };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [
        {
          info: { id: "msg_a1", role: "assistant", cost: 0.01, tokens: { input: 50, output: 30, reasoning: 20 } },
          parts: [{ type: "text", text: "Final verified answer." }],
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

    const started = await runner.startAsync(
      { role: "sentinel", prompt: "audit streaming", cwd: workDir },
      { mcpRoots: [workDir] },
    );
    await new Promise((r) => setTimeout(r, 30));

    // 1. Reasoning delta -> receiving_reasoning + reasoningChars
    emit({
      type: "session.reasoning.delta",
      data: { sessionID: activeSid, assistantMessageID: "msg_a1", delta: "a".repeat(2500) },
    });
    let snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.phase).toBe("receiving_reasoning");
    expect(snap.reasoningChars).toBe(2500);

    // 2. Compaction started -> compacting
    emit({ type: "session.compaction.started", data: { sessionID: activeSid } });
    snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.phase).toBe("compacting");
    emit({ type: "session.compaction.ended", data: { sessionID: activeSid } });

    // 3. Background job started & finished
    emit({ type: "experimental.job.updated", data: { sessionID: activeSid, jobID: "job_1", status: "running" } });
    snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.activeBackgroundJobs).toBe(1);
    emit({ type: "experimental.job.updated", data: { sessionID: activeSid, jobID: "job_1", status: "completed" } });
    snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.activeBackgroundJobs).toBeUndefined();

    // 4. Text output delta -> streaming_output + outputChars
    emit({
      type: "session.text.delta",
      data: { sessionID: activeSid, assistantMessageID: "msg_a1", delta: "Final verified answer." },
    });
    snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.phase).toBe("streaming_output");
    expect(snap.outputChars).toBe("Final verified answer.".length);

    emit({ type: "session.execution.succeeded", data: { sessionID: activeSid } });
    const waited = await runner.waitTasks([started.taskId], { timeoutMs: 2000 });
    expect(waited.completed[0]?.status).toBe("completed");

    // Active background jobs get wider tolerance in computeStallState than unexplained silence
    const now = Date.now();
    const baseManaged = {
      taskId: "tsk_s",
      role: "coder",
      status: "running",
      phase: "running",
      stallThresholdMs: 1000,
      lastEventAt: now - 1500,
    } as ManagedTask;
    expect(computeStallState({ ...baseManaged, activeBackgroundJobs: 1 }, now).stale).toBe(false);
    expect(computeStallState({ ...baseManaged, activeBackgroundJobs: 0 }, now).stale).toBe(true);
  });

  it("separates queue waiting from execution budget and preserves partial progress, summary, skills & commands on timeout", async () => {
    const dataDir = makeTmp("aom-qsep-data-");
    const workDir = makeTmp("aom-qsep-work-");
    setupModelsConfig(dataDir, 1);

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let seq = 0;
    const sids: string[] = [];
    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => {
        const id = `ses_q_${++seq}`;
        sids.push(id);
        return { id };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (sid === "ses_q_1") {
          setTimeout(() => emit({ type: "session.execution.succeeded", data: { sessionID: sid } }), 160);
        } else if (sid === "ses_q_2") {
          // Task 2 finishes 120ms AFTER starting execution (total wall time ~280ms > timeoutMs 220ms,
          // so it ONLY succeeds because queueMs (~160ms) does not eat into its 220ms execution budget!)
          setTimeout(() => emit({ type: "session.execution.succeeded", data: { sessionID: sid } }), 120);
        } else if (sid === "ses_q_3") {
          // Task 3 emits real progress + partial output + verified command, then times out
          setTimeout(() => {
            emit({
              type: "session.reasoning.delta",
              data: { sessionID: sid, delta: "analyzing module..." },
            });
            emit({
              type: "session.tool.completed",
              data: {
                sessionID: sid,
                tool: "bash",
                status: "completed",
                input: { command: "npm run typecheck" },
                metadata: { exitCode: 0 },
              },
            });
            emit({
              type: "session.text.delta",
              data: { sessionID: sid, delta: "Partial report drafted before timeout." },
            });
          }, 15);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => [
        {
          info: { id: `msg_${sid}`, role: "assistant", cost: 0.02, tokens: { input: 30, output: 15 } },
          parts: [
            {
              type: "text",
              text: sid === "ses_q_3" ? "Partial report drafted before timeout." : `Done ${sid}`,
            },
          ],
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

    const t1 = runner.runSync({ role: "explorer", prompt: "first", cwd: workDir, timeoutMs: 500 }, { mcpRoots: [workDir] });
    await new Promise((r) => setTimeout(r, 20));
    const t2 = runner.runSync({ role: "explorer", prompt: "queued second", cwd: workDir, timeoutMs: 220 }, { mcpRoots: [workDir] });

    const [r1, r2] = await Promise.all([t1, t2]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(r2.queueMs).toBeGreaterThanOrEqual(100);
    expect(r2.executionMs).toBeLessThan(220);

    // Task 3: times out on primary model WITHOUT switching to fallback, preserving partial evidence & progress
    const r3 = await runner.runSync({ role: "coder", prompt: "long fix", cwd: workDir, timeoutMs: 90 }, { mcpRoots: [workDir] });
    expect(r3.status).toBe("timed_out");
    expect(r3.modelUsed).toBe("mock/m1");
    expect(r3.fallbackUsed).toBe(false);
    expect(r3.summary).toContain("Partial report drafted before timeout.");
    expect(r3.skillsInjected).toContain("implementation-verification");
    expect(r3.structured?.verification?.verifiedCommands?.map((c) => c.command)).toEqual(["npm run typecheck"]);
    expect(r3.progress?.phase).toBe("streaming_output");
    expect(r3.progress?.reasoningChars).toBeGreaterThan(0);
    expect(r3.progress?.outputChars).toBeGreaterThan(0);
    expect(r3.queueMs).toBeDefined();
    expect(r3.executionMs).toBeDefined();
  });

  it("extends default deadline while active progress continues, stops when unresponsive, and strictly enforces explicit timeouts", async () => {
    // 1. Default timeout extends while active streaming continues, then stops at hardCap
    const mActive = {
      phase: "streaming_output",
      stallThresholdMs: 1000,
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      abortController: new AbortController(),
    } as ManagedTask;
    let extensions = 0;
    const d1 = createExecutionDeadline({
      managed: mActive,
      baseTimeoutMs: 60,
      explicitTimeout: false,
      hardCapMs: 120,
      extensionStepMs: 60,
      onExtend: () => {
        extensions++;
      },
    });
    d1.startExecution(Date.now());
    const ticker = setInterval(() => {
      mActive.lastProgressAt = Date.now();
    }, 20);
    await new Promise((r) => setTimeout(r, 85));
    expect(mActive.abortController.signal.aborted).toBe(false);
    expect(extensions).toBe(1);
    expect(d1.getEffectiveBudgetMs()).toBe(120);
    await new Promise((r) => setTimeout(r, 60));
    clearInterval(ticker);
    d1.clear();
    expect(mActive.abortController.signal.aborted).toBe(true);

    // 2. Explicit timeout is NEVER extended even if actively progressing
    const mExplicit = {
      phase: "streaming_output",
      stallThresholdMs: 1000,
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      abortController: new AbortController(),
    } as ManagedTask;
    const d2 = createExecutionDeadline({
      managed: mExplicit,
      baseTimeoutMs: 60,
      explicitTimeout: true,
      hardCapMs: 300,
      extensionStepMs: 60,
    });
    d2.startExecution(Date.now());
    mExplicit.lastProgressAt = Date.now() + 10;
    await new Promise((r) => setTimeout(r, 90));
    d2.clear();
    expect(mExplicit.abortController.signal.aborted).toBe(true);
    expect(d2.getEffectiveBudgetMs()).toBe(60);

    // 3. Negative "Not for ..." clauses do not trigger false skill auto-selection
    const skills: SkillRecord[] = [
      {
        name: "ae-runtime-profiling",
        description: "CPU flamegraphs and heap profiling. Not for SQLite migrations or WAL durability.",
        source: "global",
        path: "/tmp/p/SKILL.md",
        excerpt: "SQLite migrations WAL durability profiling",
      },
      {
        name: "ae-sqlite-durability",
        description: "SQLite WAL checkpoints, FTS5 indexes and database migrations. Not for CPU flamegraphs.",
        source: "global",
        path: "/tmp/s/SKILL.md",
        excerpt: "SQLite WAL checkpoints",
      },
    ];
    const picked = autoSelectRelevantSkills("Fix SQLite WAL checkpoints and database migrations", skills);
    expect(picked).toEqual(["ae-sqlite-durability"]);
    // Filename stems like src/runner/index.ts must NOT trigger ae-sqlite-durability
    expect(
      autoSelectRelevantSkills("Audit locking and snapshot calculation in src/runner/index.ts", skills),
    ).toEqual([]);
  });

  it("handles native OpenCode v2.4.6 tool/form/job/skill SSE schemas, log tail/truncation, Jest suites, waitReady close, and Go quota activation errors", async () => {
    // 1. RunLogStore tail > limit returns newest entries & truncateSummary strictly respects maxChars
    const logDir = makeTmp("aom-log-reg-");
    const store = new RunLogStore(logDir);
    for (let i = 0; i < 10; i++) {
      store.append("tsk_tail", { ts: new Date().toISOString(), type: "tool", summary: `line-${i}` });
    }
    const tailRes = store.readLogs("tsk_tail", { tail: 10, limit: 3 });
    expect(tailRes.entries.map((e) => e.summary)).toEqual(["line-7", "line-8", "line-9"]);

    const longLogPath = `/very/long/${"nested/".repeat(60)}tsk_x.jsonl`;
    const trunc = truncateSummary("x".repeat(800), 250, longLogPath);
    expect(trunc.truncated).toBe(true);
    expect(trunc.summary.length).toBeLessThanOrEqual(250);

    // 2. Jest Test Suites: header is skipped in favor of Tests:
    const parsedJest = parseVerifierSummary("Test Suites: 1 failed, 1 total\nTests: 2 failed, 3 passed, 5 total\n");
    expect(parsedJest?.failed).toBe(2);
    expect(parsedJest?.passed).toBe(3);

    // 3. SseEventHub.close() resolves pending waitReady() to false (never true)
    const hangServer = http.createServer(() => undefined);
    await new Promise<void>((r) => hangServer.listen(0, "127.0.0.1", r));
    const hangPort = (hangServer.address() as { port: number }).port;
    const hub = new SseEventHub({ getUrl: () => `http://127.0.0.1:${hangPort}/event`, getHeaders: () => ({}) });
    const unsub = hub.subscribe(() => undefined);
    const readyPromise = hub.waitReady(5000);
    hub.close();
    unsub();
    expect(await readyPromise).toBe(false);
    hangServer.close();
    hangServer.closeAllConnections?.();

    // 4. Go quota: forceRefresh bypasses 30s probe cooldown, and activateCredential error degrades to model_fallback
    let fetchCount = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => 1_700_000_000_000,
      probeCooldownMs: 30_000,
      fetchUsage: async (key) => {
        fetchCount++;
        const exhausted = key === "k1" && fetchCount >= 2;
        return {
          rolling: { status: exhausted ? "rate-limited" : "ok", percent: exhausted ? 100 : 10, resetsAt: new Date(1_700_000_600_000).toISOString() },
          weekly: { status: "ok", percent: 20, resetsAt: null },
          monthly: { status: "ok", percent: 20, resetsAt: null },
        };
      },
    });
    const fakeCredClient = {
      listCredentials: async () => [
        { id: "c1", integrationID: "opencode", label: "Go 1", active: true, value: { apiKey: "k1" } },
        { id: "c2", integrationID: "opencode", label: "Go 2", active: false, value: { apiKey: "k2" } },
      ],
      activateCredential: async () => {
        throw new Error("HTTP 500 activation error");
      },
    };
    await rotator.getAccountsSummary(fakeCredClient);
    const rot = await rotator.handleRateLimitError(fakeCredClient, new Error("provider.go-limit: 429"));
    expect(fetchCount).toBeGreaterThanOrEqual(3); // forceRefresh re-probed k1 instead of returning stale 10% cache
    expect(rot.action).toBe("model_fallback");
    expect(rot.reason).toContain("Failed to activate");

    // 5. mode:"init" with cwd returns workspace-aware effective config
    const cfgData = makeTmp("aom-init-data-");
    const cfgWs = makeTmp("aom-init-ws-");
    ensureUserConfigFile(cfgData);
    fs.writeFileSync(path.join(cfgWs, ".agy-opencode.json"), JSON.stringify({ global: { maxOutputChars: 15_000 } }));
    const initRes = applyRoleConfigPatch({ dataDir: cfgData, cwd: cfgWs, scope: "user", mode: "init", patch: {} });
    expect(fs.existsSync(initRes.configPath)).toBe(true);
    expect(initRes.effective.maxOutputChars).toBe(15_000);

    // 6. Native v2.4.6 events: session.tool.success/failed, nested experimental.job.updated, form.created, session.skill.activated
    const dataDir = makeTmp("aom-v246-data-");
    const workDir = makeTmp("aom-v246-work-");
    setupModelsConfig(dataDir);
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let sid = "";
    const mockClient = {
      listAgents: async () => [], listSkills: async () => [], listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => { sid = `ses_v246_${Math.random().toString(36).slice(2, 6)}`; return { id: sid }; },
      putSessionInstruction: async () => undefined, promptSession: async () => undefined,
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [
        { info: { id: "m1", role: "assistant", cost: 0.01, tokens: { input: 20, output: 10 } }, parts: [{ type: "text", text: "ok" }] },
      ],
      getSessionDiff: async () => [], interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined, replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models: new ModelCatalogService({ client: mockClient, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const started = await runner.startAsync({ role: "coder", prompt: "verify v246 events", cwd: workDir }, { mcpRoots: [workDir] });
    expect(started.model).toBe("mock/m1");
    await new Promise((r) => setTimeout(r, 30));

    emit({ type: "session.tool.input.started", data: { sessionID: sid, id: "call_1", name: "shell" } });
    emit({ type: "session.tool.called", data: { sessionID: sid, id: "call_1", input: { command: "npm test" }, executed: false } });
    let snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.activeTools).toBe(1);

    emit({ type: "session.tool.success", data: { sessionID: sid, id: "call_1", content: [{ type: "text", text: "All passed" }], metadata: { exit: 0 }, executed: true } });
    emit({ type: "session.skill.activated", data: { sessionID: sid, id: "sk_1", name: "implementation-verification", text: "" } });
    emit({ type: "experimental.job.updated", data: { info: { id: "job_99", sessionID: sid, kind: "shell", status: "running" } } });
    snap = runner.getStatus(started.taskId) as Exclude<ReturnType<TaskRunner["getStatus"]>, unknown[]>;
    expect(snap.activeTools).toBeUndefined();
    expect(snap.activeBackgroundJobs).toBe(1);

    emit({ type: "experimental.job.updated", data: { info: { id: "job_99", sessionID: sid, kind: "shell", status: "completed" } } });
    emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
    const done = await runner.waitTasks([started.taskId], { timeoutMs: 2000 });
    expect(done.completed[0]?.status).toBe("completed");
    expect(done.completed[0]?.skillsUsed).toContain("implementation-verification");
    expect(done.completed[0]?.structured?.verification?.verifiedCommands?.map((c) => c.command)).toEqual(["npm test"]);

    // Verify nested form.created detection
    const sForm = await runner.startAsync({ role: "explorer", prompt: "form check", cwd: workDir }, { mcpRoots: [workDir] });
    await new Promise((r) => setTimeout(r, 30));
    emit({ type: "form.created", data: { form: { id: "frm_1", sessionID: sid, title: "Select deployment target", fields: [] } } });
    const formDone = await runner.waitTasks([sForm.taskId], { timeoutMs: 2000 });
    expect(formDone.completed[0]?.status).toBe("needs_input");
    expect(formDone.completed[0]?.pendingQuestion).toContain("Select deployment target");
  });
});
