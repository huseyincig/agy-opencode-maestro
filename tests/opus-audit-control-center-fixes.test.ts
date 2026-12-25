import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { computeSnapshotDelta } from "../src/control-center/snapshot/diff.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";
import { applyExportScopeFilter, buildJsonExport } from "../src/control-center/export/json.js";
import { computePerformanceReport } from "../src/control-center/metrics/aggregate.js";
import { WorkspaceAuthorizer, buildWorkspaceId } from "../src/control-center/security/project.js";
import { resolveCanonicalPath } from "../src/security.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { createControlCenterServer } from "../src/control-center/server.js";
import * as launcher from "../src/control-center-launcher.js";
import * as ccMain from "../src/control-center/main.js";

const tmpDirs: string[] = [];
const childPids: number[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (childPids.length > 0) {
    try { process.kill(childPids.pop()!, "SIGKILL"); } catch { /* gone */ }
  }
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: "tsk_base", role: "coder", baseRole: "coder", cwd: "/ws", lockRoot: "/ws",
    modelUsed: "mock/m1", status: "completed", startedAt: 1000, updatedAt: 2000, finishedAt: 2000,
    durationMs: 1000, toolCount: 1,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 50, cacheWrite: 0, total: 160 },
    costUsd: 0, costProvenance: "measured", filesChanged: [], summaryExcerpt: "done",
    logPath: "runs/tsk_base.jsonl",
    ...overrides,
  };
}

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

interface MockRes {
  statusCode: number; headers: Record<string, string>; body: string;
  headersSent: boolean; writableEnded: boolean;
  setHeader(k: string, v: string): void;
  end(data?: string | Buffer): void;
}
function mockRes(): MockRes {
  return {
    statusCode: 0, headers: {}, body: "", headersSent: false, writableEnded: false,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = String(v); },
    end(data?: string | Buffer) {
      if (data !== undefined) this.body += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      this.headersSent = true; this.writableEnded = true;
    },
  };
}
async function getSnapshotApi(handler: any): Promise<any> {
  const res = mockRes();
  await handler({ method: "GET", url: "/api/snapshot" }, res);
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body) as any;
}

describe("1. symlinked aom-control-center bin identity", () => {
  it("treats a symlinked entry path as main with try/catch path.resolve fallback", () => {
    const dir = makeTmp("cc-bin-");
    const target = path.join(dir, "control-center.mjs");
    fs.writeFileSync(target, "// target\n");
    const link = path.join(dir, "aom-control-center");
    fs.symlinkSync(target, link);
    const fn = (ccMain as any).isMainEntry as ((entry: string | undefined, modulePath: string) => boolean) | undefined;
    expect(typeof fn).toBe("function");
    expect(fn!(link, target)).toBe(true);
    expect(fn!(path.join(dir, "other.mjs"), target)).toBe(false);
    expect(fn!(undefined, target)).toBe(false);
    expect(fn!(path.join(dir, "missing"), path.join(dir, "missing"))).toBe(true);
  });

  it("recognizes real aom-control-center and control-center.mjs script executions in both modules", () => {
    if (process.platform === "win32") return;
    const dir = makeTmp("cc-real-bin-");
    for (const name of ["aom-control-center", "control-center.mjs"]) {
      const script = path.join(dir, name);
      fs.writeFileSync(script, "setInterval(()=>{},1000);\n");
      const child = spawn(process.execPath, [script], { stdio: "ignore" });
      if (!child.pid) throw new Error("spawn failed");
      childPids.push(child.pid);
      expect(launcher.checkControlCenterCmdline(child.pid)).toBe("confirmed");
      expect(launcher.cmdlineConfirmsControlCenter(child.pid)).toBe(true);
      expect(ccMain.checkControlCenterCmdline(child.pid)).toBe("confirmed");
      expect(ccMain.cmdlineConfirmsControlCenter(child.pid)).toBe(true);
    }
    const script = path.join(dir, "control-center.mjs");
    const withValFlag = spawn(process.execPath, ["--title", "aom-cc", script], { stdio: "ignore" });
    if (!withValFlag.pid) throw new Error("spawn failed");
    childPids.push(withValFlag.pid);
    expect(launcher.checkControlCenterCmdline(withValFlag.pid)).toBe("confirmed");
    expect(ccMain.checkControlCenterCmdline(withValFlag.pid)).toBe("confirmed");
    const withInspect = spawn(process.execPath, ["--inspect=0", script], { stdio: "ignore" });
    if (!withInspect.pid) throw new Error("spawn failed");
    childPids.push(withInspect.pid);
    expect(launcher.checkControlCenterCmdline(withInspect.pid)).toBe("confirmed");
    expect(ccMain.checkControlCenterCmdline(withInspect.pid)).toBe("confirmed");
  });

  it("rejects unrelated node -e processes that merely mention control center names", () => {
    if (process.platform === "win32") return;
    const cases = [
      ["-e", "/* aom-control-center */ setInterval(()=>{},1000)"],
      ["-e", "setInterval(()=>{},1000)", "aom-control-center"],
      ["-esetInterval(()=>{},1000)", "aom-control-center"],
    ];
    for (const args of cases) {
      const child = spawn(process.execPath, args, { stdio: "ignore" });
      if (!child.pid) throw new Error("spawn failed");
      childPids.push(child.pid);
      expect(launcher.checkControlCenterCmdline(child.pid)).toBe("different_process");
      expect(launcher.cmdlineConfirmsControlCenter(child.pid)).toBe(false);
      expect(ccMain.checkControlCenterCmdline(child.pid)).toBe("different_process");
      expect(ccMain.cmdlineConfirmsControlCenter(child.pid)).toBe(false);
    }
  });
});

describe("2. volatile instance ageMs does not emit SSE deltas", () => {
  it("computeSnapshotDelta ignores ageMs-only instance changes", () => {
    const dataDir = makeTmp("cc-age-diff-");
    const instance = (ageMs: number) => ({
      instanceId: "inst-a", pid: 1, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive",
      stale: false, updatedAt: 5000, ageMs, runtime: null, tasks: [], taskCount: 0,
    });
    const snap = (seq: number, ageMs: number) => ({
      ...buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [instance(ageMs)] as never, leases: [], nowMs: 5000, seq }),
    });
    const delta = computeSnapshotDelta(snap(1, 1000) as never, snap(2, 2000) as never);
    expect(delta.instanceUpserts).toEqual([]);
    expect(delta.instanceRemovals).toEqual([]);
    expect(delta.meta.changedInstances).toBe(0);
  });

  it("idle watcher sweeps with changing ageMs emit zero deltas", async () => {
    const dataDir = makeTmp("cc-age-watch-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let ageMs = 1000;
    const buildFn = () => {
      ageMs += 2000;
      const instance = {
        instanceId: "inst-a", pid: 1, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive",
        stale: false, updatedAt: 5000, ageMs, runtime: null, tasks: [],
      };
      return buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [instance] as never, leases: [], nowMs: 5000 });
    };
    const watcher = createSnapshotWatcher({ dataDir, buildFn, debounceMs: 10 });
    const deltas: unknown[] = [];
    try {
      await watcher.refresh();
      watcher.subscribe((e) => deltas.push(e.delta));
      await watcher.refresh();
      await watcher.refresh();
      expect(deltas).toEqual([]);
      expect(watcher.getSnapshot()?.seq).toBe(1);
    } finally {
      await watcher.close();
    }
  });
});

describe("3. fresh API snapshot and retried watches", () => {
  it("API snapshot caches idle reads within sweep and refreshes after TTL expiry", async () => {
    const dataDir = makeTmp("cc-stale-api-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let now = 10_000;
    let completed = false;
    let builds = 0;
    const buildFn = () => {
      builds++;
      return buildSnapshot({
        dataDir, indexReader: [record({ status: completed ? "completed" : "running" })],
        liveSnapshots: [], leases: [], nowMs: now,
      });
    };
    const watcher = createSnapshotWatcher({ dataDir, buildFn, now: () => now, sweepMs: 2000 });
    try {
      const handler = createControlCenterRouter({ dataDir, watcher } as never);
      expect((await getSnapshotApi(handler)).tasks[0].status).toBe("running");
      const initialBuilds = builds;
      expect((await getSnapshotApi(handler)).tasks[0].status).toBe("running");
      expect(builds).toBe(initialBuilds);
      completed = true;
      now += 2000;
      expect((await getSnapshotApi(handler)).tasks[0].status).toBe("completed");
      expect(builds).toBe(initialBuilds + 1);
    } finally {
      await watcher.close();
    }
  });

  it("getFreshSnapshot caches idle reads and refreshes on dirty fs events or TTL expiry", async () => {
    const dataDir = makeTmp("cc-fresh-cache-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let now = 100_000;
    let builds = 0;
    let marker = "a";
    const watcher = createSnapshotWatcher({
      dataDir, now: () => now, sweepMs: 2000, debounceMs: 10_000,
      buildFn: () => {
        builds++;
        const base = buildSnapshot({ dataDir, indexReader: [], liveSnapshots: [], leases: [], nowMs: 5000 });
        return { ...base, marker } as never;
      },
    });
    try {
      await watcher.refresh();
      const initialBuilds = builds;
      await watcher.getFreshSnapshot();
      await watcher.getFreshSnapshot();
      expect(builds).toBe(initialBuilds);
      now += 2000;
      await watcher.getFreshSnapshot();
      expect(builds).toBe(initialBuilds + 1);
      await watcher.getFreshSnapshot();
      expect(builds).toBe(initialBuilds + 1);
      marker = "b";
      fs.writeFileSync(path.join(dataDir, "runs", "marker.json"), "{}");
      await new Promise((r) => setTimeout(r, 100));
      const beforeDirty = builds;
      const snapshot = await watcher.getFreshSnapshot();
      expect(builds).toBe(beforeDirty + 1);
      expect((snapshot as any)?.marker).toBe("b");
    } finally {
      await watcher.close();
    }
  });

  it("getFreshSnapshot refreshes cached asOf older than sweep interval even with a client", async () => {
    const dataDir = makeTmp("cc-stale-asof-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    let now = 10_000;
    let status = "running";
    const watcher = createSnapshotWatcher({
      dataDir, now: () => now, sweepMs: 60_000,
      buildFn: () => {
        const base = buildSnapshot({
          dataDir, indexReader: [record({ status })], liveSnapshots: [], leases: [], nowMs: now,
        });
        return { ...base, asOf: now };
      },
    });
    try {
      expect(await watcher.handleConnection(new FakeRes() as never)).toBe(true);
      const fresh = (watcher as any).getFreshSnapshot as (() => Promise<any>) | undefined;
      expect(typeof fresh).toBe("function");
      expect((await fresh!())?.tasks[0]?.status).toBe("running");
      status = "completed";
      now += 1000;
      expect((await fresh!())?.tasks[0]?.status).toBe("running");
      const cached = watcher.getSnapshot();
      now = (cached?.asOf ?? now) + 60_000;
      expect((await fresh!())?.tasks[0]?.status).toBe("completed");
    } finally {
      await watcher.close();
    }
  });

  it("retries missing runs/locks watches on refresh so later fs writes emit deltas", async () => {
    const dataDir = makeTmp("cc-watch-retry-");
    let degraded = false;
    const buildFn = () => buildSnapshot({
      dataDir, indexReader: [], liveSnapshots: [], leases: [], nowMs: 5000,
    });
    const watcher = createSnapshotWatcher({
      dataDir, debounceMs: 20,
      buildFn: () => ({ ...buildFn(), degraded }),
    });
    try {
      await watcher.refresh();
      fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
      fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
      await watcher.refresh();
      const changed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no fs watch refresh after dirs appeared")), 1500);
        const unsubscribe = watcher.subscribe(() => { clearTimeout(timer); unsubscribe(); resolve(); });
      });
      degraded = true;
      fs.writeFileSync(path.join(dataDir, "runs", "index.json"), "[]\n");
      await changed;
    } finally {
      await watcher.close();
    }
  });
});

describe("4. attention ranked before workspace/export scoping", () => {
  it("does not truncate attention to 4 items before workspace selection", () => {
    const dataDir = makeTmp("cc-att-data-");
    const wsA = makeTmp("cc-att-a-");
    const wsB = makeTmp("cc-att-b-");
    const authorizer = new WorkspaceAuthorizer([wsA, wsB]);
    const records = [
      ...Array.from({ length: 5 }, (_, i) => record({
        taskId: `tsk_a_${i}`, cwd: wsA, lockRoot: wsA, status: "needs_input",
        startedAt: 1000 + i, updatedAt: 1000 + i, finishedAt: null, pendingQuestion: "q",
      })),
      ...Array.from({ length: 2 }, (_, i) => record({
        taskId: `tsk_b_${i}`, cwd: wsB, lockRoot: wsB, status: "failed",
        startedAt: 2000 + i, updatedAt: 2000 + i, finishedAt: 2000 + i, error: "boom",
      })),
    ];
    const snap = buildSnapshot({
      dataDir, authorizer, indexReader: records, liveSnapshots: [], leases: [],
      nowMs: 10_000, seq: 1, explicitWorkspace: true,
    });
    expect(snap.attention).toHaveLength(7);
    expect(snap.attention.filter((a) => a.taskId.startsWith("tsk_b_"))).toHaveLength(2);
    expect(snap.counts.attention).toBe(7);
  });
});

describe("5. longest matching root for overlapping workspace roots", () => {
  it("WorkspaceAuthorizer picks nested root regardless of constructor order", () => {
    const root = makeTmp("cc-overlap-root-");
    const nested = path.join(root, "pkg");
    fs.mkdirSync(nested, { recursive: true });
    const rootId = buildWorkspaceId(resolveCanonicalPath(root));
    const nestedId = buildWorkspaceId(resolveCanonicalPath(nested));
    for (const roots of [[root, nested], [nested, root]]) {
      const auth = new WorkspaceAuthorizer(roots);
      expect(auth.workspaceIdForPath(path.join(nested, "src", "a.ts"))).toBe(nestedId);
      expect(auth.workspaceIdForPath(path.join(root, "other.ts"))).toBe(rootId);
    }
  });

  it("createDerivedAuthorizer picks nested root regardless of record order", () => {
    const root = makeTmp("cc-overlap-derived-");
    const nested = path.join(root, "pkg");
    fs.mkdirSync(nested, { recursive: true });
    const rootId = buildWorkspaceId(resolveCanonicalPath(root));
    const nestedId = buildWorkspaceId(resolveCanonicalPath(nested));
    const factory = (ccMain as any).createDerivedAuthorizer as ((getRecords: () => any[]) => any) | undefined;
    expect(typeof factory).toBe("function");
    for (const cwds of [[root, nested], [nested, root]]) {
      const auth = factory!(() => cwds.map((cwd) => ({ cwd })));
      expect(auth.workspaceIdForPath(path.join(nested, "src", "x.ts"))).toBe(nestedId);
      expect(auth.workspaceIdForPath(path.join(root, "top.ts"))).toBe(rootId);
    }
  });
});

describe("6. JSON export redaction and batch scope fixes", () => {
  it("preserves numeric/null tokens.output while stripping T3 output elsewhere", () => {
    const src = {
      tasks: [{ taskId: "t1", tokens: { input: 5, output: 42, total: 47 }, output: "RAW-T3-OUTPUT" }],
      other: { tokens: { output: null }, output: "RAW-T3-OTHER" },
      list: [{ tokens: { output: 7 } }],
    };
    const body = buildJsonExport(src).body;
    const parsed = JSON.parse(body) as any;
    expect(parsed.tasks[0].tokens.output).toBe(42);
    expect(parsed.tasks[0].output).toBeUndefined();
    expect(parsed.other.tokens.output).toBeNull();
    expect(parsed.other.output).toBeUndefined();
    expect(parsed.list[0].tokens.output).toBe(7);
    expect(body).not.toContain("RAW-T3");
  });

  it("strips relative touchedFiles from default export and only keeps them with includeT2", () => {
    const src = { liveTasks: [{ taskId: "t1", touchedFiles: ["src/secret-relative-path.ts"], touchedCount: 1 }] };
    const defaultBody = buildJsonExport(src).body;
    expect(defaultBody).not.toContain("secret-relative-path");
    expect((JSON.parse(defaultBody) as any).liveTasks[0].touchedFiles).toBeUndefined();
    const t2Body = buildJsonExport(src, { includeT2: true }).body;
    expect((JSON.parse(t2Body) as any).liveTasks[0].touchedFiles).toHaveLength(1);
  });

  it("batch-scoped export excludes manifests and items from other batches", () => {
    const manifest = (batchId: string, itemId: string) => ({
      version: 1 as const, batchId, workspaceId: null, instanceId: "inst-1", createdAt: 1, updatedAt: 2,
      finishedAt: null, status: "running" as const, plannedWaves: [[itemId]],
      items: [{ itemId, role: "coder", dependsOn: [], wave: 1, taskId: null, status: "planned" as const }],
    });
    const snap = {
      asOf: 1000, tasks: [], taskSummaries: [], liveTasks: [], leases: [], instances: [], workspaces: [],
      batches: [manifest("bat_1", "item_1"), manifest("bat_2", "item_2")],
      counts: { totalTasks: 0, liveTasks: 0, instances: 0, leases: 0, workspaces: 0, attention: 0 },
    };
    const filtered = applyExportScopeFilter(snap, { batch: "bat_1" }) as any;
    expect(filtered.batches.map((b: any) => b.batchId)).toEqual(["bat_1"]);
    expect(filtered.batches[0].items.map((i: any) => i.itemId)).toEqual(["item_1"]);
  });
});

describe("7. performance time-range uses finishedAt/updatedAt/startedAt", () => {
  function task(overrides: Record<string, unknown>): any {
    return {
      taskId: "t", workspaceId: "ws_1", instanceId: "i1", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/a", startedAt: 0, executionStartedAt: null, updatedAt: null, finishedAt: null,
      durationMs: null, queueMs: null, executionMs: null, dependencyWaitMs: null, toolCount: null,
      tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
      costUsd: null, costProvenance: "unknown", turnGenerationLegacy: false, storageTier: "hot",
      verification: null, filesChangedCount: 0, acceptance: "unobservable", source: "persisted",
      ...overrides,
    };
  }
  it("includes tasks finished in-range even when started earlier, excludes old finishes", () => {
    const tasks = [
      task({ taskId: "a", modelUsed: "mock/recent-finish", startedAt: 1000, updatedAt: 1000, finishedAt: 9500 }),
      task({ taskId: "b", modelUsed: "mock/old-finish", startedAt: 9500, updatedAt: 5000, finishedAt: 5000 }),
      task({ taskId: "c", modelUsed: "mock/recent-update", startedAt: 1000, updatedAt: 9500, finishedAt: null }),
      task({ taskId: "d", modelUsed: "mock/recent-start", startedAt: 9500, updatedAt: null, finishedAt: null }),
    ];
    const report = computePerformanceReport(tasks, { nowMs: 10_000, rangeMs: 2000 });
    expect(report.totalTasks).toBe(3);
    expect(report.models.map((m) => m.model).sort()).toEqual([
      "mock/recent-finish", "mock/recent-start", "mock/recent-update",
    ]);
  });
});

describe("8. empty --workspace fails closed and IPv6 URL brackets", () => {
  it("parseControlCenterArgs rejects empty/whitespace --workspace values", () => {
    expect(() => ccMain.parseControlCenterArgs(["--workspace", ""])).toThrow();
    expect(() => ccMain.parseControlCenterArgs(["--workspace", "   "])).toThrow();
    expect(() => ccMain.parseControlCenterArgs(["--workspace="])).toThrow();
    expect(ccMain.parseControlCenterArgs(["--workspace", "/tmp/ws"]).workspaces).toEqual(["/tmp/ws"]);
  });

  it("wraps IPv6 bind hosts in brackets when building listen URLs", async () => {
    const handle = createControlCenterServer({ host: "::1", port: 0, issueBootstrapOnCreate: false });
    const server = handle.server;
    (server as any).listen = (...args: any[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === "function") cb();
      return server;
    };
    (server as any).address = () => ({ port: 43210, family: "IPv6", address: "::1" });
    const listened = await handle.listen();
    expect(listened.url).toBe("http://[::1]:43210/");
    await handle.close();
  });
});
