import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { createIndexReader } from "../src/control-center/readers/index-file.js";
import { readLiveSnapshots } from "../src/control-center/readers/live-files.js";
import { createConfigAndDoctorReader } from "../src/control-center/readers/config.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { computeSnapshotDelta, DeltaRingBuffer } from "../src/control-center/snapshot/diff.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";
import { computePerformanceReport } from "../src/control-center/metrics/aggregate.js";
import { buildWorkspaceId } from "../src/control-center/security/project.js";
import { resolveCanonicalPath } from "../src/control-center/../security.js";
import { readProcessStartTime, type PersistedTaskRecord } from "../src/control-center/../run-log-lock.js";
import { ControlCenterAuth } from "../src/control-center/auth.js";
import type { SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

function tokens(overrides: Partial<PersistedTaskRecord["tokens"]> = {}) {
  return { input: 100, output: 10, reasoning: 0, cacheRead: 100, cacheWrite: 0, total: 210, ...overrides };
}
function record(overrides: Partial<PersistedTaskRecord> = {}): PersistedTaskRecord {
  return {
    taskId: "tsk_one", role: "explorer", baseRole: "explorer", cwd: "/ws", lockRoot: "/ws",
    modelUsed: "mock/m1", status: "completed", startedAt: 1000, durationMs: 50, toolCount: 1,
    tokens: tokens(), costUsd: 0, costProvenance: "measured", filesChanged: [], summaryExcerpt: "done",
    logPath: "runs/tsk_one.jsonl", ...overrides,
  };
}

describe("lock-free index reader", () => {
  it("derives storage tier + legacy flag and falls back to last-good on corrupt reads", () => {
    const dataDir = makeTmp("cc-index-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    const idx = path.join(dataDir, "runs", "index.json");
    fs.writeFileSync(idx, JSON.stringify([
      record({ taskId: "tsk_hot", startedAt: 3000, turnGeneration: 1001 }),
      record({ taskId: "tsk_cold", startedAt: 2000 }),
    ]));
    fs.writeFileSync(path.join(dataDir, "runs", "tsk_hot.jsonl"), "{}\n");
    const reader = createIndexReader(dataDir);
    const first = reader.read();
    expect(first.degraded).toBe(false);
    expect(first.records.find((r) => r.taskId === "tsk_hot")?.storageTier).toBe("hot");
    expect(first.records.find((r) => r.taskId === "tsk_hot")?.turnGenerationLegacy).toBe(true);
    expect(first.records.find((r) => r.taskId === "tsk_cold")?.turnGenerationLegacy).toBe(false);
    expect(reader.getIndexBytes()).toBeGreaterThan(0);
    fs.writeFileSync(idx, "{not json");
    const second = reader.read();
    expect(second.degraded).toBe(true);
    expect(second.records.map((r) => r.taskId).sort()).toEqual(["tsk_cold", "tsk_hot"]);
  });
});

describe("lock-free live reader", () => {
  it("classifies fresh alive vs dead owners and projects runtime + pidStartTime", () => {
    const dataDir = makeTmp("cc-live-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, "runs", "live-inst-a.json"), JSON.stringify({
      instanceId: "inst-a", pid: process.pid, pidStartTime: readProcessStartTime(process.pid) ?? "unknown-start", updatedAt: now,
      runtime: { globalSlots: { active: 2, limit: 4, waiting: 1 }, activeCooldowns: [{ scope: "model", key: "mock/m1", untilMs: now + 1000 }] },
      tasks: [{ taskId: "tsk_live", role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running", phase: "running", startedAt: now - 1000, lastEventAt: now, toolCount: 3, cwd: "/ws" }],
    }));
    fs.writeFileSync(path.join(dataDir, "runs", "live-inst-b.json"), JSON.stringify({
      instanceId: "inst-b", pid: 99999999, updatedAt: now - 60_000, tasks: [],
    }));
    const snaps = readLiveSnapshots(dataDir, { nowMs: now });
    const a = snaps.find((s) => s.instanceId === "inst-a");
    const b = snaps.find((s) => s.instanceId === "inst-b");
    expect(a?.stale).toBe(false);
    expect(a?.pidStartTime).toBe(readProcessStartTime(process.pid) ?? "unknown-start");
    expect(a?.runtime?.globalSlots).toEqual({ active: 2, limit: 4, waiting: 1 });
    expect(a?.tasks[0]?.cwd).toBe("/ws");
    expect(b?.liveness).toBe("dead");
    expect(b?.stale).toBe(true);
  });
});

describe("buildSnapshot + diff + ring", () => {
  it("joins, dedupes attention (cap 4), hides raw cwd, and computes deltas", () => {
    const dataDir = makeTmp("cc-build-");
    const wsRoot = makeTmp("cc-ws-");
    const wsId = buildWorkspaceId(resolveCanonicalPath(wsRoot));
    const authorizer = {
      workspaceIdForPath: (c: string) => (c === wsRoot ? wsId : null),
      workspaceIds: () => [wsId],
      rootForWorkspaceId: (id: string) => (id === wsId ? wsRoot : null),
    };
    const records = [
      record({ taskId: "tsk_input", cwd: wsRoot, status: "needs_input", startedAt: 4000, pendingQuestion: "which?" }),
      record({ taskId: "tsk_failed", cwd: wsRoot, status: "failed", startedAt: 3000, errorCategory: "provider_error", error: "boom" }),
      record({ taskId: "tsk_both", cwd: wsRoot, status: "failed", startedAt: 2000, boundaryViolation: true, errorCategory: "boundary_violation" }),
      record({ taskId: "tsk_done", cwd: wsRoot, status: "completed", startedAt: 1000 }),
    ];
    const snap = buildSnapshot({ dataDir, authorizer, indexReader: records, liveSnapshots: [], leases: [], nowMs: 10_000, seq: 1 });
    expect(snap.tasks).toHaveLength(4);
    expect(snap.attention.map((a) => a.taskId)).toEqual(["tsk_input", "tsk_both", "tsk_failed"]);
    expect(snap.attention[0]?.kind).toBe("needs_input");
    expect(JSON.stringify(snap)).not.toContain(wsRoot);
    expect(snap.workspaces).toHaveLength(1);
    expect(snap.retentionStats.totalRetained).toBe(4);
    expect(snap.tasks.every((t) => t.workspaceId === snap.workspaces[0]?.workspaceId)).toBe(true);

    const next = buildSnapshot({
      dataDir, authorizer, indexReader: [record({ taskId: "tsk_input", cwd: wsRoot, status: "needs_input", startedAt: 4000, pendingQuestion: "changed?" })],
      liveSnapshots: [], leases: [], nowMs: 11_000, seq: 2,
    });
    const delta = computeSnapshotDelta(snap, next);
    expect(delta.seq).toBe(2);
    expect(delta.taskRemovals).toContain("tsk_failed");
    expect(delta.taskUpserts.map((t) => t.taskId)).toContain("tsk_input");

    const ring = new DeltaRingBuffer(2, 1024 * 1024);
    ring.push(delta);
    expect(ring.replay(1)).toEqual({ resyncRequired: false, deltas: [delta] });
    expect(ring.replay(99).resyncRequired).toBe(true);
  });
});

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  statusCode = 0;
  ended = false;
  blocked = false;
  setHeader(): this { return this; }
  write(text: string): boolean { this.chunks.push(String(text)); return !this.blocked; }
  end(): this { this.ended = true; return this; }
  destroy(): this { this.ended = true; return this; }
  text(): string { return this.chunks.join(""); }
}

describe("SSE watcher", () => {
  it("sends snapshot, enforces client cap, emits delta on refresh, shuts down cleanly", async () => {
    const dataDir = makeTmp("cc-watch-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let phase = 0;
    const buildFn = () => {
      const base = buildSnapshot({ dataDir, indexReader: [record({ status: phase === 0 ? "running" : "completed" })], liveSnapshots: [], leases: [], nowMs: 5000 });
      return { ...base, seq: 0 };
    };
    const watcher = createSnapshotWatcher({ dataDir, buildFn, maxClients: 1 });
    const res = new FakeRes();
    expect(await watcher.handleConnection(res as never)).toBe(true);
    expect(res.text()).toContain("event: snapshot");
    const res2 = new FakeRes();
    expect(await watcher.handleConnection(res2 as never)).toBe(false);
    phase = 1;
    await watcher.refresh();
    expect(res.text()).toContain("event: delta");
    const deltaMatch = res.text().match(/event: delta\nid: \d+\ndata: ([^\n]+)/);
    expect(deltaMatch).toBeTruthy();
    const parsedDelta = JSON.parse(deltaMatch![1]);
    expect(parsedDelta.taskUpserts.some((t: { taskId: string; status: string }) => t.taskId === "tsk_one" && t.status === "completed")).toBe(true);
    await watcher.close();
    expect(res.text()).toContain("event: shutdown");
    expect(watcher.clientCount()).toBe(0);
  });
});

describe("SSE watcher F03 backpressure + F11 session lifecycle", () => {
  function phaseWatcher(extra: { maxQueuedEvents?: number; maxQueuedBytes?: number } = {}) {
    const dataDir = makeTmp("cc-watch-f03-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let phase = 0;
    const buildFn = () => {
      const statuses = ["running", "completed", "failed", "needs_input", "running"] as const;
      const base = buildSnapshot({ dataDir, indexReader: [record({ status: statuses[Math.min(phase, statuses.length - 1)] as never })], liveSnapshots: [], leases: [], nowMs: 5000 + phase });
      return { ...base, seq: 0 };
    };
    const watcher = createSnapshotWatcher({ dataDir, buildFn, maxClients: 8,
      ...(extra.maxQueuedEvents !== undefined ? { maxQueuedEvents: extra.maxQueuedEvents } : {}),
      ...(extra.maxQueuedBytes !== undefined ? { maxQueuedBytes: extra.maxQueuedBytes } : {}) });
    return { watcher, nextPhase: async () => { phase++; await watcher.refresh(); } };
  }

  it("F03 slow client queues while blocked, drain flushes, then direct writes resume", async () => {
    const { watcher, nextPhase } = phaseWatcher();
    const slow = new FakeRes();
    slow.blocked = true;
    expect(await watcher.handleConnection(slow as never)).toBe(true);
    expect(slow.text()).toContain("retry:");
    expect(slow.text()).not.toContain("event: snapshot"); // snapshot queued, not yet written
    await nextPhase();
    expect(slow.text()).not.toContain("event: delta");
    expect(watcher.clientCount()).toBe(1);
    slow.blocked = false;
    slow.emit("drain");
    expect(slow.text()).toContain("event: snapshot");
    expect(slow.text()).toContain("event: delta");
    await nextPhase();
    expect(slow.text().match(/event: delta/g)).toHaveLength(2);
    expect(slow.ended).toBe(false);
    await watcher.close();
  });

  it("F03 event-count bound disconnects only the slow client; healthy client unaffected", async () => {
    const { watcher, nextPhase } = phaseWatcher({ maxQueuedEvents: 2 });
    const slow = new FakeRes(); slow.blocked = true;
    const healthy = new FakeRes();
    expect(await watcher.handleConnection(slow as never)).toBe(true);
    expect(await watcher.handleConnection(healthy as never)).toBe(true);
    expect(watcher.clientCount()).toBe(2);
    await nextPhase(); // slow queue: snapshot + delta (2)
    expect(watcher.clientCount()).toBe(2);
    await nextPhase(); // slow queue would exceed 2 -> disconnect only slow
    expect(watcher.clientCount()).toBe(1);
    expect(slow.ended).toBe(true);
    expect(healthy.ended).toBe(false);
    const healthyDeltas = (healthy.text().match(/event: delta/g) ?? []).length;
    await nextPhase();
    expect((healthy.text().match(/event: delta/g) ?? []).length).toBeGreaterThan(healthyDeltas);
    await watcher.close();
  });

  it("F03 byte bound disconnects only the slow client before queueing oversized frames", async () => {
    const { watcher, nextPhase } = phaseWatcher({ maxQueuedBytes: 32 });
    const slow = new FakeRes(); slow.blocked = true;
    const healthy = new FakeRes();
    expect(await watcher.handleConnection(healthy as never)).toBe(true);
    expect(await watcher.handleConnection(slow as never)).toBe(true);
    // snapshot frame far exceeds 32 queued bytes -> slow disconnected, healthy stays
    expect(slow.ended).toBe(true);
    expect(watcher.clientCount()).toBe(1);
    await nextPhase();
    expect(healthy.text()).toContain("event: delta");
    expect(healthy.ended).toBe(false);
    await watcher.close();
  });

  it("F11 revoking session A closes only A's stream; B keeps streaming", async () => {
    const auth = new ControlCenterAuth();
    const sessA = auth.exchangeBootstrapCode(auth.issueBootstrapCode());
    const sessB = auth.exchangeBootstrapCode(auth.issueBootstrapCode());
    expect(sessA.sessionId).toBeTruthy(); expect(sessA.sessionId).not.toBe(sessB.sessionId);
    const { watcher, nextPhase } = phaseWatcher();
    const resA = new FakeRes(); const resB = new FakeRes();
    expect(await watcher.handleConnection(resA as never, { sessionId: sessA.sessionId, auth })).toBe(true);
    expect(await watcher.handleConnection(resB as never, { sessionId: sessB.sessionId, auth })).toBe(true);
    expect(watcher.clientCount()).toBe(2);
    expect(auth.revokeByToken(sessA.token)).toBe(true);
    expect(resA.ended).toBe(true);
    expect(resB.ended).toBe(false);
    expect(watcher.clientCount()).toBe(1);
    expect(auth.isSessionActive(sessA.sessionId)).toBe(false);
    expect(auth.isSessionActive(sessB.sessionId)).toBe(true);
    const aTextLen = resA.text().length;
    await nextPhase();
    expect(resB.text()).toContain("event: delta");
    expect(resA.text().length).toBe(aTextLen);
    await watcher.close();
  });

  it("F11 expired session is disconnected on next write; passive checks never extend idle TTL", async () => {
    let nowMs = 1_000_000;
    const auth = new ControlCenterAuth({ now: () => nowMs, sessionIdleTtlMs: 5000, bootstrapTtlMs: 60_000 });
    const sessB = auth.exchangeBootstrapCode(auth.issueBootstrapCode());
    nowMs += 4000;
    expect(auth.isSessionActive(sessB.sessionId)).toBe(true); // touch:false by default
    const { watcher, nextPhase } = phaseWatcher();
    const resB = new FakeRes();
    expect(await watcher.handleConnection(resB as never, { sessionId: sessB.sessionId, auth })).toBe(true);
    nowMs += 2000; // 6000ms since last touch despite the passive check at 4000ms
    await nextPhase(); // broadcast write checks isSessionActive -> expired
    expect(resB.ended).toBe(true);
    expect(watcher.clientCount()).toBe(0);
    expect(auth.isSessionActive(sessB.sessionId)).toBe(false);
    await watcher.close();
  });
});

describe("G08 performance aggregate", () => {
  function task(overrides: Record<string, unknown>): SnapshotTaskSummary {
    return {
      taskId: "t1", workspaceId: "ws_1", instanceId: "inst-1", role: "coder", baseRole: "coder",
      status: "completed", modelUsed: "mock/m1", startedAt: 1000, executionStartedAt: 1100,
      updatedAt: 1200, finishedAt: 2000, durationMs: 900, queueMs: 100, executionMs: 800, dependencyWaitMs: null,
      toolCount: 2, tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 100, cacheWrite: 0, total: 210 },
      costUsd: 0, costProvenance: "measured", turnGenerationLegacy: false, storageTier: "hot",
      verification: { ok: true, verifiedByToolEvents: true }, acceptance: "unobservable",
      filesChangedCount: 0, source: "persisted", ...overrides,
    } as SnapshotTaskSummary;
  }
  it("honours missing!=0, measured zero, reasoning caveat, strict cache, K/N, no score", () => {
    const missing = task({ taskId: "t-missing", queueMs: undefined, executionMs: undefined, tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null }, tokenPresence: { reported: [], omitted: ["input", "output", "reasoning", "cacheRead", "cacheWrite"] }, costUsd: 0, costProvenance: "unknown", turnGeneration: 5, sessionReused: true } as Record<string, unknown>);
    const measured = task({ taskId: "t-measured", requestedSkills: ["skill-a"], skillsInjected: ["skill-a"], skillsRecommended: ["skill-a"], skillsUsed: ["skill-a"] });
    const report = computePerformanceReport([missing, measured] as SnapshotTaskSummary[], { nowMs: 10_000 });
    expect(report.totalTasks).toBe(2);
    expect(report.timing.queueMs.sampleDenominator).toBe("1/2");
    expect(report.timing.queueMs.p50).toBe(100);
    expect(report.tokens.cost.measuredZeroCount).toBe(1);
    expect(report.tokens.cost.unknownCount).toBe(1);
    expect(report.tokens.cost.measuredTotalUsd).toBe(0);
    expect(report.tokens.reasoningZeroLabel).toContain("provider accounting unknown");
    expect(report.tokens.cacheHitRatePercent).toBe(50);
    expect(report.tokens.cacheEligibleCount).toBe(1);
    expect(report.tokens.cacheSampleDenominator).toBe("1/2");
    expect(report.skills.stages.requested.sampleDenominator).toBe("1/2");
    expect(report.skills.rows.find((r) => r.skill === "skill-a")?.usedCount).toBe(1);
    expect(report.errorSummary.sampleDenominator).toBe("0/2");
    const serialized = JSON.stringify(report);
    expect(serialized.toLowerCase()).not.toContain("score");
    expect(report.acceptance).toBe("unobservable");
    expect(report.models[0]?.acceptance).toBe("unobservable");
  });
});

describe("R03 explicit workspace authorization fails closed", () => {
  function r03World() {
    const dataDir = makeTmp("cc-r03-data-");
    const wsA = makeTmp("cc-r03-wsa-"); const wsB = makeTmp("cc-r03-wsb-");
    const wsAId = buildWorkspaceId(resolveCanonicalPath(wsA));
    const wsBId = buildWorkspaceId(resolveCanonicalPath(wsB));
    const records = [
      record({ taskId: "tsk_r03_a", cwd: wsA, lockRoot: wsA, status: "completed", startedAt: 4000 }),
      record({ taskId: "tsk_r03_b", cwd: wsB, lockRoot: wsB, status: "failed", startedAt: 3000, error: "boom-b" }),
    ];
    const liveTask = (taskId: string, cwd: string) => ({ taskId, role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running", phase: "running", startedAt: 4000, execStartedAt: 4000, lastEventAt: 5000, toolCount: 1, cwd, stale: false });
    const liveSnapshots = [
      { instanceId: "inst-a", pid: 1, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive", stale: false, updatedAt: 5000, ageMs: 0, runtime: null, tasks: [liveTask("tsk_r03_a", wsA)] },
      { instanceId: "inst-b", pid: 2, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive", stale: false, updatedAt: 5000, ageMs: 0, runtime: null, tasks: [liveTask("tsk_r03_b", wsB)] },
    ] as never;
    const leases = [
      { taskId: "tsk_r03_a", lockRoot: wsA, ownerPid: 1, ownerInstanceId: "inst-a", acquiredAt: 4500, reconciling: false, stale: false, writeScope: ["src/**"] },
      { taskId: "tsk_r03_b", lockRoot: wsB, ownerPid: 2, ownerInstanceId: "inst-b", acquiredAt: 4500, reconciling: false, stale: false, writeScope: ["src/**"] },
    ] as never;
    const baseAuth = {
      workspaceIdForPath: (c: string) => (c === wsA ? wsAId : c === wsB ? wsBId : null),
      workspaceIdForCwd: (c: string) => (c === wsA ? wsAId : c === wsB ? wsBId : null),
      rootForWorkspaceId: (id: string) => (id === wsAId ? wsA : id === wsBId ? wsB : null),
    };
    const build = (authorizer: any, explicitWorkspace = true): any => buildSnapshot({
      dataDir, authorizer, indexReader: records, liveSnapshots, leases, nowMs: 10_000, seq: 1, explicitWorkspace,
    }) as unknown as any;
    const expectEmpty = (snap: any): void => {
      expect(snap.tasks).toEqual([]); expect(snap.taskSummaries).toEqual([]); expect(snap.liveTasks).toEqual([]);
      expect(snap.leases).toEqual([]); expect(snap.attention).toEqual([]); expect(snap.attentionItems).toEqual([]);
      expect(snap.workspaces).toEqual([]);
      expect(snap.instances.flatMap((i: any) => i.tasks)).toEqual([]);
      expect(snap.instances.every((i: any) => i.taskCount === 0)).toBe(true);
      expect(snap.counts.totalTasks).toBe(0); expect(snap.counts.liveTasks).toBe(0); expect(snap.counts.leases).toBe(0);
      expect(snap.counts.workspaces).toBe(0); expect(snap.counts.attention).toBe(0);
      expect(JSON.stringify(snap)).not.toContain("tsk_r03_a"); expect(JSON.stringify(snap)).not.toContain("tsk_r03_b");
    };
    return { dataDir, wsA, wsB, wsAId, wsBId, records, liveSnapshots, leases, baseAuth, build, expectEmpty };
  }

  it("R03 empty enumeration fails closed in buildSnapshot (no workspace rows leak)", () => {
    const w = r03World();
    w.expectEmpty(w.build({ ...w.baseAuth, workspaceIds: () => [], listWorkspaces: () => [] }));
  });

  it("R03 throwing/malformed enumeration fails closed in buildSnapshot", () => {
    const w = r03World();
    w.expectEmpty(w.build({ ...w.baseAuth, workspaceIds: () => { throw new Error("boom"); } }));
    w.expectEmpty(w.build({ ...w.baseAuth, workspaceIds: () => "ws_nope" as never }));
    w.expectEmpty(w.build({ ...w.baseAuth, workspaceIds: undefined, listWorkspaces: () => { throw new Error("boom"); } }));
    w.expectEmpty(w.build({ ...w.baseAuth, workspaceIds: undefined, listWorkspaces: () => ({ nope: true }) as never }));
  });

  it("R03 A-only enumeration admits A and excludes B everywhere in buildSnapshot", () => {
    const w = r03World();
    const snap = w.build({ ...w.baseAuth, workspaceIds: () => [w.wsAId] });
    expect(snap.tasks.map((t: any) => t.taskId)).toEqual(["tsk_r03_a"]);
    expect(snap.taskSummaries.map((t: any) => t.taskId)).toEqual(["tsk_r03_a"]);
    expect(snap.liveTasks.map((t: any) => t.taskId)).toEqual(["tsk_r03_a"]);
    expect(snap.leases.map((l: any) => l.taskId)).toEqual(["tsk_r03_a"]);
    expect(snap.workspaces.map((x: any) => x.workspaceId)).toEqual([w.wsAId]);
    expect(snap.instances.find((i: any) => i.instanceId === "inst-b")?.tasks).toEqual([]);
    expect(snap.instances.find((i: any) => i.instanceId === "inst-b")?.taskCount).toBe(0);
    expect(snap.counts).toMatchObject({ totalTasks: 1, liveTasks: 1, leases: 1, workspaces: 1, attention: 0 });
    expect(JSON.stringify(snap)).not.toContain("tsk_r03_b");
  });

  it("R03 non-enumerable authorizer uses rootForWorkspaceId per-workspace (fails closed without it or without auth)", () => {
    const w = r03World();
    const rootSnap = w.build({ ...w.baseAuth, rootForWorkspaceId: (id: string) => (id === w.wsAId ? w.wsA : null) });
    expect(rootSnap.tasks.map((t: any) => t.taskId)).toEqual(["tsk_r03_a"]);
    w.expectEmpty(w.build({ workspaceIdForPath: w.baseAuth.workspaceIdForPath }));
    w.expectEmpty(w.build(null));
  });

  it("R03 unrestricted mode still aggregates A and B in buildSnapshot", () => {
    const w = r03World();
    const snap = w.build({ ...w.baseAuth, workspaceIds: () => [w.wsAId] }, false);
    expect(snap.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_r03_a", "tsk_r03_b"]);
    expect(snap.workspaces).toHaveLength(2); expect(snap.leases).toHaveLength(2); expect(snap.liveTasks).toHaveLength(2);
    const noAuth = buildSnapshot({ dataDir: w.dataDir, indexReader: w.records, liveSnapshots: w.liveSnapshots, leases: w.leases, nowMs: 10_000 }) as unknown as any;
    expect(noAuth.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_r03_a", "tsk_r03_b"]);
  });

  it("R03 SSE watcher projection fails closed on throwing enumeration (initial snapshot and refresh)", async () => {
    const w = r03World();
    const throwing = { ...w.baseAuth, workspaceIds: () => { throw new Error("boom"); } };
    const watcher = createSnapshotWatcher({ dataDir: w.dataDir, maxClients: 2, buildFn: () => w.build(throwing) });
    const res = new FakeRes();
    expect(await watcher.handleConnection(res as never)).toBe(true);
    expect(res.text()).toContain("event: snapshot");
    expect(res.text()).not.toContain("tsk_r03_a"); expect(res.text()).not.toContain("tsk_r03_b");
    await watcher.refresh();
    expect(res.text()).not.toContain("tsk_r03");
    await watcher.close();
  });
});

describe("config + doctor reader", () => {
  it("omits raw instructions, strips credential secrets, preserves last-good catalog", async () => {
    const dataDir = makeTmp("cc-config-");
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({
      roles: { explorer: { instructions: "RAW-INSTRUCTIONS-MARKER", model: "mock/m1" } },
    }));
    let now = 1_000_000;
    let modelCalls = 0;
    const secretKey = "sk-live-" + "x".repeat(20);
    const resolver = {
      listModels: async () => { modelCalls++; return modelCalls === 1 ? [{ id: "mock/m1", providerID: "mock", modelID: "m1", supportsTools: true }] : []; },
      getAccountsSummary: async () => [{ id: "cred_1", label: "main", active: true, integrationID: "opencode", value: { key: secretKey, apiKey: secretKey } }],
    };
    const reader = createConfigAndDoctorReader({ dataDir, resolver: resolver as never, now: () => now });
    const cfg = reader.getSafeConfigSnapshot();
    const role = cfg.roles.find((r) => r.role === "explorer");
    expect(role?.hasInstructions).toBe(true);
    expect(role?.instructionsChars).toBeGreaterThan(0);
    expect(JSON.stringify(cfg)).not.toContain("RAW-INSTRUCTIONS-MARKER");
    expect(JSON.stringify(cfg)).not.toContain("sk-live-");

    const doc1 = await reader.getDoctorSnapshot();
    expect(doc1.modelCount).toBe(1);
    expect(JSON.stringify(doc1)).not.toContain(secretKey);
    expect(doc1.opencodeGoAccounts[0]?.label).toBe("main");
    const docRefresh = await reader.getDoctorSnapshot({ refresh: true });
    expect(docRefresh.fetchedAt).toBe(doc1.fetchedAt); // >=2s rate limit
    now += 31_000;
    const doc2 = await reader.getDoctorSnapshot({ refresh: true });
    expect(modelCalls).toBe(2);
    expect(doc2.modelCount).toBe(1); // last-good preserved
    expect(doc2.modelCatalogStale).toBe(true);
  });
});
