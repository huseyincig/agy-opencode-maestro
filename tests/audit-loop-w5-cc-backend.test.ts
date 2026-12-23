import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ControlCenterAuth } from "../src/control-center/auth.js";
import { createControlCenterServer } from "../src/control-center/server.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { computeSnapshotDelta } from "../src/control-center/snapshot/diff.js";
import { createRouterContext } from "../src/control-center/router-helpers.js";
import { applyExportScopeFilter } from "../src/control-center/export/json.js";
import { readActiveLeases, clearLeaseCache } from "../src/control-center/readers/locks.js";
import { readLiveSnapshots, clearLiveCache } from "../src/control-center/readers/live-files.js";
import { createCollabReader } from "../src/control-center/readers/collab.js";
import { readTaskLogPage } from "../src/control-center/readers/logs.js";
import { createIndexReader } from "../src/control-center/readers/index-file.js";
import { fetchServiceJson, readVerifiedServiceRegistration, type ServiceFetch } from "../src/control-center/native/service.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { startControlCenter } from "../src/control-center/main.js";
import { buildWorkspaceId } from "../src/control-center/security/project.js";
import type { ControlCenterSnapshot } from "../src/control-center/snapshot/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "aom-w5-cc-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  clearLeaseCache();
  clearLiveCache();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const BAD_CODE = "AAAAAAAAAAAAAAAAAAAAAAAAAA";

class FakeRes extends EventEmitter {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  chunks: string[] = [];
  headers: Record<string, string> = {};
  setHeader(k: string, v: string): this { this.headers[k.toLowerCase()] = v; return this; }
  write(t: string): boolean { this.chunks.push(String(t)); this.headersSent = true; return true; }
  end(t?: string): this {
    if (t !== undefined) this.chunks.push(String(t));
    this.headersSent = true; this.writableEnded = true; return this;
  }
  text(): string { return this.chunks.join(""); }
  destroy(): this { this.writableEnded = true; return this; }
}

function rawRequest(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function snapshotWith(overrides: Partial<ControlCenterSnapshot> = {}): ControlCenterSnapshot {
  return {
    seq: 1, asOf: 100_000, workspaces: [], instances: [], tasks: [], taskSummaries: [],
    batches: [], liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: 0, coldCount: 0, totalRetained: 0, indexBytes: 0 },
    counts: { totalTasks: 0, liveTasks: 0, instances: 0, leases: 0, workspaces: 0, attention: 0, hotCount: 0, coldCount: 0 },
    sources: { indexAsOf: 100_000, liveAsOf: null, leasesAsOf: 100_000 },
    ...overrides,
  };
}

describe("W5 E5-01 bootstrap cooldown", () => {
  it("uses timed escalating cooldown, resets on expiry and success, clears on explicit reset", () => {
    let now = 1_000_000;
    const auth = new ControlCenterAuth({ now: () => now });
    for (let i = 0; i < 5; i++) expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    expect(auth.isLockedOut()).toBe(true);
    expect(auth.failedAttemptCount()).toBe(5);
    now += 29_999;
    expect(auth.isLockedOut()).toBe(true);
    expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    now += 1;
    expect(auth.isLockedOut()).toBe(false);
    expect(auth.failedAttemptCount()).toBe(0);
    for (let i = 0; i < 5; i++) expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    expect(auth.isLockedOut()).toBe(true);
    now += 59_999;
    expect(auth.isLockedOut()).toBe(true);
    now += 1;
    expect(auth.isLockedOut()).toBe(false);
    for (let i = 0; i < 3; i++) expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    expect(() => auth.exchangeBootstrapCode(auth.issueBootstrapCode())).not.toThrow();
    expect(auth.failedAttemptCount()).toBe(0);
    for (let i = 0; i < 5; i++) expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    expect(auth.isLockedOut()).toBe(true);
    auth.clearLockout();
    expect(auth.isLockedOut()).toBe(false);
    expect(auth.failedAttemptCount()).toBe(0);
  });

  it("secret-authenticated reissue endpoint clears bootstrap lockout", async () => {
    const secret = crypto.randomBytes(32);
    const auth = new ControlCenterAuth({ reissueSecret: secret });
    for (let i = 0; i < 5; i++) expect(() => auth.exchangeBootstrapCode(BAD_CODE)).toThrow();
    expect(auth.isLockedOut()).toBe(true);
    const handle = createControlCenterServer({ auth, assets: {}, handleApi: async () => true });
    const { port } = await handle.listen();
    if (!port) throw new Error("no port");
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = crypto.randomBytes(8).toString("hex");
      const hmac = crypto.createHmac("sha256", secret).update(`${ts}.${nonce}`).digest("hex");
      const res = await rawRequest(port, {
        method: "POST", path: "/api/auth/reissue",
        headers: { Host: "localhost:9999", "X-Maestro-Reissue-Ts": ts, "X-Maestro-Reissue-Nonce": nonce, "X-Maestro-Reissue-Hmac": hmac },
      });
      expect(res.status).toBe(200);
      expect(auth.isLockedOut()).toBe(false);
      expect(auth.failedAttemptCount()).toBe(0);
    } finally { await handle.close(); }
  });
});

describe("W5 E5-02/E5-03/E5-04 watcher + delta contract", () => {
  it("idle sweeps ignore volatile source timestamps; degraded and batch changes emit deltas", async () => {
    const dataDir = makeTmp();
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let now = 1000;
    let degraded = false;
    const batches: any[] = [];
    let seq = 0;
    const watcher = createSnapshotWatcher({
      dataDir, maxClients: 4,
      buildFn: () => {
        now += 2000;
        const built = buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [], leases: [], nowMs: now, seq: ++seq });
        return { ...built, degraded, batches: batches.map((b) => ({ ...b })) };
      },
    });
    const deltas: any[] = [];
    watcher.subscribe((e) => deltas.push(e.delta));
    try {
      await watcher.refresh();
      const initialSeq = watcher.getSnapshot()!.seq;
      await watcher.refresh();
      await watcher.refresh();
      expect(watcher.getSnapshot()!.seq).toBe(initialSeq);
      expect(deltas).toHaveLength(0);
      degraded = true;
      await watcher.refresh();
      expect(deltas.at(-1)?.degraded).toBe(true);
      const batch = {
        version: 1 as const, batchId: "bat_wave", workspaceId: null, instanceId: "inst-a",
        createdAt: 1000, updatedAt: 2000, finishedAt: 3000, status: "completed" as const,
        plannedWaves: [], items: [],
      };
      batches.push(batch);
      await watcher.refresh();
      expect(deltas.at(-1)?.upsertedBatches?.map((b: any) => b.batchId)).toEqual(["bat_wave"]);
      batches.splice(0, 1);
      await watcher.refresh();
      expect(deltas.at(-1)?.removedBatchIds).toContain("bat_wave");
    } finally { await watcher.close(); }
  });

  it("null initial snapshot returns retryable 503 instead of crashing", async () => {
    const dataDir = makeTmp();
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let fail = true;
    const snapshot = buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [], leases: [], nowMs: 5000, seq: 1 });
    const watcher = createSnapshotWatcher({
      dataDir, maxClients: 2,
      buildFn: () => { if (fail) throw new Error("initial build failed"); return snapshot; },
    });
    try {
      const res = new FakeRes();
      expect(await watcher.handleConnection(res as never)).toBe(true);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.text()).error).toMatchObject({ code: "source_unavailable", retryable: true });
      expect(watcher.clientCount()).toBe(0);
      fail = false;
      await watcher.refresh();
      expect(watcher.getSnapshot()?.seq).toBe(1);
    } finally { await watcher.close(); }
  });

  it("computeSnapshotDelta carries batches, degraded and sources", () => {
    const batch = {
      version: 1 as const, batchId: "bat_delta", workspaceId: "ws-a", instanceId: "inst-a",
      createdAt: 1, updatedAt: 2, finishedAt: null, status: "running" as const,
      plannedWaves: [["i1"]], items: [{ itemId: "i1", role: "coder", dependsOn: [], wave: 1, taskId: null, status: "planned" as const }],
    };
    const prev = snapshotWith({ degraded: false, batches: [] });
    const next = snapshotWith({ seq: 2, degraded: true, batches: [batch], sources: { indexAsOf: 200, liveAsOf: 300, leasesAsOf: 400 } });
    const delta = computeSnapshotDelta(prev, next);
    expect(delta.degraded).toBe(true);
    expect(delta.sources).toEqual(next.sources);
    expect(delta.upsertedBatches?.map((b) => b.batchId)).toEqual(["bat_delta"]);
    expect(delta.removedBatchIds).toEqual([]);
    const removed = computeSnapshotDelta(next, snapshotWith({ seq: 3, batches: [] }));
    expect(removed.removedBatchIds).toEqual(["bat_delta"]);
  });
});

describe("W5 E5-05/E5-11 batch filtering and opaque workspace ids", () => {
  const idA = `ws_${"a".repeat(24)}`;
  const idB = `ws_${"b".repeat(24)}`;
  it("filterSnapshot filters batch manifests/items and trims dependsOn/plannedWaves", () => {
    const ctx = createRouterContext({
      authorizer: {
        workspaceIds: () => [idA], listWorkspaces: () => [{ workspaceId: idA }],
        workspaceIdForPath: (c: string) => (c === idA ? idA : null),
        workspaceIdForCwd: (c: string) => (c === idA ? idA : null),
        rootForWorkspaceId: (id: string) => (id === idA ? "/ws/a" : null),
      },
    });
    const out = ctx.filterSnapshot({
      ...snapshotWith(), counts: { totalTasks: 0 },
      batches: [
        {
          batchId: "bat_a", workspaceId: idA, instanceId: "inst-a",
          items: [
            { itemId: "i1", workspaceId: idA, dependsOn: ["i1", "i3"] },
            { itemId: "i2", workspaceId: idA, dependsOn: [] },
            { itemId: "i3", workspaceId: idB, dependsOn: [] },
          ],
          plannedWaves: [["i1", "i2"], ["i3"]],
        },
        { batchId: "bat_b", workspaceId: idB, instanceId: "inst-a", items: [{ itemId: "x", workspaceId: idB, dependsOn: [] }], plannedWaves: [["x"]] },
      ],
    }) as any;
    expect(out.batches).toHaveLength(1);
    expect(out.batches[0].workspaceId).toBe(idA);
    expect(out.batches[0].items.map((i: any) => i.itemId)).toEqual(["i1", "i2"]);
    expect(out.batches[0].items[0].dependsOn).toEqual(["i1"]);
    expect(out.batches[0].plannedWaves).toEqual([["i1", "i2"]]);
  });

  it("applyExportScopeFilter filters batches by scope and drops empty manifests", () => {
    const snap = snapshotWith({
      asOf: 100_000,
      batches: [
        {
          version: 1, batchId: "bat_one", workspaceId: "ws-a", instanceId: "inst-a",
          createdAt: 95_000, updatedAt: 96_000, finishedAt: 97_000, status: "completed",
          plannedWaves: [["i1", "i2"]],
          items: [
            { itemId: "i1", role: "coder", dependsOn: [], wave: 1, taskId: null, status: "completed", workspaceId: "ws-a", modelUsed: "m1" },
            { itemId: "i2", role: "reviewer", dependsOn: [], wave: 1, taskId: null, status: "failed", workspaceId: "ws-a", modelUsed: "m2" },
          ],
        },
        {
          version: 1, batchId: "bat_two", workspaceId: "ws-b", instanceId: "inst-b",
          createdAt: 95_000, updatedAt: 96_000, finishedAt: 97_000, status: "completed",
          plannedWaves: [["x1"]],
          items: [{ itemId: "x1", role: "coder", dependsOn: [], wave: 1, taskId: null, status: "completed", workspaceId: "ws-b", modelUsed: "m1" }],
        },
      ],
    });
    const out = applyExportScopeFilter(snap, { ws: "ws-a", role: "coder" }) as any;
    expect(out.batches).toHaveLength(1);
    expect(out.batches[0].items.map((i: any) => i.itemId)).toEqual(["i1"]);
    expect(out.batches[0].plannedWaves).toEqual([["i1"]]);
    const empty = applyExportScopeFilter(snap, { ws: "ws-a", role: "designer" }) as any;
    expect(empty.batches).toEqual([]);
  });

  it("buildSnapshot passes through opaque ws_ ids for authorization", () => {
    const dataDir = makeTmp();
    const batchesDir = path.join(dataDir, "runs", "batches");
    fs.mkdirSync(batchesDir, { recursive: true });
    fs.writeFileSync(path.join(batchesDir, "bat_opaque.json"), JSON.stringify({
      version: 1, batchId: "bat_opaque", workspaceId: idA, instanceId: "inst-a",
      createdAt: 1000, updatedAt: 2000, finishedAt: 2000, status: "completed",
      plannedWaves: [["i1"]],
      items: [{ itemId: "i1", role: "coder", dependsOn: [], wave: 1, taskId: null, status: "completed", workspaceId: idA }],
    }));
    const snap = buildSnapshot({
      dataDir, indexReader: [], liveSnapshots: [], leases: [], explicitWorkspace: true,
      authorizer: {
        workspaceIdForPath: () => null, workspaceIdForCwd: () => null,
        workspaceIds: () => [idA], rootForWorkspaceId: () => "/ws/a",
      },
    });
    expect(snap.batches?.map((b) => b.batchId)).toEqual(["bat_opaque"]);
    expect(snap.batches?.[0]?.workspaceId).toBe(idA);
  });
});

describe("W5 E5-06/E5-07 readers and snapshot gaps", () => {
  it("locks reader rejects symlinks and recomputes stale/reconciling on cache hits", async () => {
    const dataDir = makeTmp();
    const locksDir = path.join(dataDir, "locks");
    fs.mkdirSync(locksDir, { recursive: true });
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
    try {
      await new Promise<void>((resolve, reject) => { child.once("spawn", () => resolve()); child.once("error", reject); });
      fs.writeFileSync(path.join(locksDir, "lease.json"), JSON.stringify([{
        leaseId: "lease_1", pid: child.pid, taskId: "tsk_1", lockRoot: "/ws", instanceId: "inst-a", startedAt: 100,
        canonicalDir: "/ws", canonicalScopes: ["src/**"],
      }]));
      const outside = path.join(dataDir, "outside-lease.json");
      fs.writeFileSync(outside, JSON.stringify([{
        leaseId: "lease_evil", pid: process.pid, taskId: "tsk_evil", lockRoot: "/evil", instanceId: "x", startedAt: 100,
        canonicalDir: "/evil", canonicalScopes: [],
      }]));
      fs.symlinkSync(outside, path.join(locksDir, "lease-link.json"));
      let leases = readActiveLeases(dataDir);
      expect(leases.map((l) => l.taskId)).toEqual(["tsk_1"]);
      expect(leases[0]?.stale).toBe(false);
      expect(leases[0]?.reconciling).toBe(false);
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
      leases = readActiveLeases(dataDir);
      expect(leases[0]?.stale).toBe(true);
      expect(leases[0]?.reconciling).toBe(true);
    } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
  });

  it("buildSnapshot preserves sessionReused null, pre-slice filesChangedCount and null toolCount", () => {
    const dataDir = makeTmp();
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    const files = Array.from({ length: 130 }, (_, i) => `src/file-${i}.ts`);
    const record = {
      taskId: "tsk_many", role: "coder", baseRole: "coder", cwd: "/ws", lockRoot: "/ws",
      modelUsed: "mock/m1", status: "completed", startedAt: 1000, filesChanged: files,
    };
    const snap = buildSnapshot({
      dataDir, indexReader: [record], leases: [], nowMs: 5000,
      liveSnapshots: [{
        instanceId: "inst-a", pid: null, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive",
        stale: false, updatedAt: 4000, ageMs: 0, runtime: null,
        tasks: [{
          taskId: "tsk_live", role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running",
          phase: "running", startedAt: 4000, lastEventAt: 4000, toolCount: null, cwd: "/ws", stale: false,
        }],
      }] as never,
    });
    const persisted = snap.tasks.find((t) => t.taskId === "tsk_many");
    expect(persisted?.filesChanged).toHaveLength(100);
    expect(persisted?.filesChangedCount).toBe(130);
    const synthesized = snap.tasks.find((t) => t.taskId === "tsk_live");
    expect(synthesized?.sessionReused).toBeNull();
    expect(synthesized?.toolCount).toBeNull();
  });

  it("live reader preserves null startedAt and toolCount for missing values", () => {
    const dataDir = makeTmp();
    const runsDir = path.join(dataDir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(path.join(runsDir, "live-gap.json"), JSON.stringify({
      instanceId: "inst-gap", pid: process.pid, updatedAt: now,
      tasks: [{ taskId: "tsk_gap", role: "coder", baseRole: "coder", modelUsed: "mock/m1", status: "running", cwd: "/ws" }],
    }));
    const task = readLiveSnapshots(dataDir, { nowMs: now })[0]?.tasks[0];
    expect(task?.startedAt).toBeNull();
    expect(task?.toolCount).toBeNull();
  });
});

describe("W5 E5-08/E5-13 safe reads", () => {
  it("service fetch streams with a byte cap before decode and falls back cleanly", async () => {
    let pulls = 0;
    let canceled = false;
    const huge = new Uint8Array(1024 * 1024 + 1);
    const streamingFetch: ServiceFetch = async () => ({
      status: 200,
      text: async () => { throw new Error("text() must not be called"); },
      body: {
        getReader: () => ({
          read: async () => (pulls++ === 0 ? { done: false, value: huge } : { done: true, value: undefined }),
          cancel: async () => { canceled = true; },
          releaseLock: () => undefined,
        }),
      },
    } as any);
    await expect(fetchServiceJson({ url: "http://127.0.0.1:4096" }, "/api/info", { fetchFn: streamingFetch }))
      .rejects.toThrow(/too large/i);
    expect(canceled).toBe(true);
    expect(pulls).toBe(1);
    const smallStream: ServiceFetch = async () => {
      let delivered = false;
      return {
        status: 200,
        text: async () => { throw new Error("text() must not be called"); },
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return { done: true, value: undefined };
              delivered = true;
              return { done: false, value: Buffer.from('{"ok":true}') };
            },
            cancel: async () => undefined, releaseLock: () => undefined,
          }),
        },
      } as any;
    };
    await expect(fetchServiceJson({ url: "http://127.0.0.1:4096" }, "/api/info", { fetchFn: smallStream })).resolves.toEqual({ ok: true });
    await expect(fetchServiceJson({ url: "http://127.0.0.1:4096" }, "/api/info", {
      fetchFn: async () => ({ status: 200, text: async () => '{"ok":true}' }),
    })).resolves.toEqual({ ok: true });
    const home = makeTmp();
    const state = path.join(home, "state");
    const svcDir = path.join(state, "opencode");
    fs.mkdirSync(svcDir, { recursive: true });
    fs.writeFileSync(path.join(svcDir, "service.json"), "x".repeat(64 * 1024 + 10));
    const win = readVerifiedServiceRegistration({ platform: "win32", env: { XDG_STATE_HOME: state, HOME: home } });
    expect(win.status).toBe("unverified");
  });

  it("collab/logs/live/index readers reject symlinked files", () => {
    const dataDir = makeTmp();
    const runsDir = path.join(dataDir, "runs");
    const outside = path.join(dataDir, "outside");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const collabText = `${JSON.stringify({ id: "e1", groupId: "grp_ok", from: { role: "coder" }, kind: "inform", text: "SECRET", createdAt: 1 })}\n`;
    fs.writeFileSync(path.join(outside, "collab.jsonl"), collabText);
    fs.symlinkSync(path.join(outside, "collab.jsonl"), path.join(runsDir, "collab-grp_ok.jsonl"));
    expect(createCollabReader(runsDir).readGroup("grp_ok").entries).toEqual([]);

    fs.writeFileSync(path.join(outside, "log.jsonl"), `${JSON.stringify({ type: "secret", value: "SECRET" })}\n`);
    fs.symlinkSync(path.join(outside, "log.jsonl"), path.join(runsDir, "tsk_log.jsonl"));
    expect(() => readTaskLogPage(runsDir, "tsk_log")).toThrow();

    const now = Date.now();
    fs.writeFileSync(path.join(outside, "live.json"), JSON.stringify({
      instanceId: "evil", pid: process.pid, updatedAt: now,
      tasks: [{ taskId: "tsk_evil", role: "coder", status: "running", cwd: "/ws" }],
    }));
    fs.symlinkSync(path.join(outside, "live.json"), path.join(runsDir, "live-evil.json"));
    expect(readLiveSnapshots(dataDir, { nowMs: now })).toEqual([]);

    fs.writeFileSync(path.join(outside, "index.json"), "[]");
    fs.symlinkSync(path.join(outside, "index.json"), path.join(runsDir, "index.json"));
    const idx = createIndexReader(dataDir).read();
    expect(idx.records).toEqual([]);
    expect(idx.degraded).toBe(true);
  });
});

describe("W5 E5-10/E5-12 router SSE cap and startup cleanup", () => {
  it("router handleEvents respects configured maxSseClients", async () => {
    const req = { method: "GET", url: "/api/events", headers: {} } as any;
    const ctxArg = { url: new URL("http://localhost/api/events"), pathname: "/api/events" };
    let allowed = 0;
    const build = (maxSseClients: number) => createControlCenterRouter({
      maxSseClients,
      watcher: { clientCount: () => 10 },
      handleEvents: () => { allowed++; return true; },
    });
    const res = new FakeRes();
    await build(11)(req, res as never, ctxArg as never);
    expect(allowed).toBe(1);
    const limited = new FakeRes();
    await build(10)(req, limited as never, ctxArg as never);
    expect(limited.statusCode).toBe(429);
    expect(JSON.parse(limited.text()).error.code).toBe("rate_limited");
  });

  it("partial startup construction failure releases lock, reissue key and watcher", async () => {
    const dataDir = makeTmp();
    let watcherClosed = false;
    const opts: any = {
      dataDir, printStartup: false, quiet: true, idleTimeoutSec: 0,
      watcher: { close: async () => { watcherClosed = true; }, clientCount: () => 0 },
    };
    Object.defineProperty(opts, "explode", { enumerable: true, get() { throw new Error("startup boom"); } });
    await expect(startControlCenter(opts)).rejects.toThrow("startup boom");
    expect(watcherClosed).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "control-center.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "control-center.reissue-key"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "control-center.json"))).toBe(false);
  });
});
