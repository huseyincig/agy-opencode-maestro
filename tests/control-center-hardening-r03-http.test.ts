import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ControlCenterAuth } from "../src/control-center/auth.js";
import { createControlCenterServer } from "../src/control-center/server.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { WorkspaceAuthorizer } from "../src/control-center/security/project.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";

const HOST = { Host: "127.0.0.1:7777" };
const ORIGIN = { Origin: "http://127.0.0.1:7777" };
const NOW = 1_750_000_000_000;
const tmpDirs: string[] = [];
const closables: Array<() => Promise<unknown> | void> = [];

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of closables.splice(0).reverse()) { try { await fn(); } catch { /* ignore */ } }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface RawRes { status: number; headers: http.IncomingHttpHeaders; body: string }
function rawRequest(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<RawRes> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
const json = (r: RawRes): any => JSON.parse(r.body) as any;
const errCode = (r: RawRes): string => json(r).error.code as string;

function makeWorld() {
  const dataDir = tmp("cc-r03-data-"); const wsRoot = tmp("cc-r03-ws-"); const outsideRoot = tmp("cc-r03-out-");
  fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true }); fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
  const authz = new WorkspaceAuthorizer([wsRoot]);
  const wsId = authz.workspaceIdForPath(wsRoot) as string;
  const rec = (o: Record<string, unknown>): any => ({
    taskId: "tsk_done", role: "coder", baseRole: "coder", cwd: wsRoot, lockRoot: wsRoot, modelUsed: "mock/m2#max",
    status: "completed", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000, updatedAt: NOW - 5_000,
    finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000, dependencyWaitMs: 0, toolCount: 2,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 50, cacheWrite: 0, total: 160 },
    costUsd: 0, costProvenance: "measured", filesChanged: ["src/a.ts"], summaryExcerpt: "done",
    logPath: "runs/tsk_done.jsonl", sessionId: "ses_ok123", ...o,
  });
  const records: any[] = [
    rec({
      taskId: "tsk_done",
      attempts: [
        { seq: 0, model: "mock/m1#high", status: "failed", durationMs: 1000, errorCategory: "rate_limit" },
        { seq: 1, model: "mock/m2#max", status: "completed", durationMs: 3000 },
      ],
    }),
    rec({
      taskId: "tsk_fail", status: "failed", modelUsed: "mock/m1#high", errorCategory: "provider_error", error: "boom",
      attempts: [
        { seq: 0, model: "mock/m1#high", status: "completed", durationMs: 1000 },
        { seq: 1, model: "mock/m1#high", status: "failed", durationMs: 2000, errorCategory: "provider_error" },
      ],
    }),
    rec({ taskId: "tsk_foreign", cwd: outsideRoot, lockRoot: outsideRoot, sessionId: "ses_foreign1" }),
  ];
  fs.writeFileSync(path.join(dataDir, "runs", "index.json"), JSON.stringify(records));
  const snapshot = buildSnapshot({
    dataDir, authorizer: authz, indexReader: records, nowMs: NOW, seq: 7, explicitWorkspace: true,
    leases: [
      { taskId: "tsk_done", lockRoot: wsRoot, ownerPid: 4242, ownerInstanceId: "inst-a", acquiredAt: NOW - 1_000, reconciling: false, stale: false, writeScope: ["src/**"] },
    ] as never,
  }) as unknown as any;
  const deps: Record<string, unknown> = {
    dataDir, workspaceRoots: [wsRoot], records, version: "9.9.9-router",
    getSnapshot: async () => snapshot,
    configReader: { getSafeConfigSnapshot: (cwd?: string) => ({ roles: [], cwdSeen: cwd ?? null }) },
    collabReader: { readGroup: (groupId: string) => ({ groupId, historical: false, entries: [{ taskId: "tsk_done", author: "coder", text: "hi" }], unresolvedQuestions: [], blockers: [] }) },
    buildFeedbackDraft: () => ({ title: "Draft", labels: ["feedback"], body: "Body" }),
  };
  return { dataDir, wsRoot, outsideRoot, wsId, records, snapshot, deps };
}

async function boot(deps: Record<string, unknown>) {
  const auth = new ControlCenterAuth(); const code = auth.issueBootstrapCode();
  const handle = createControlCenterServer({ auth, instanceId: "r03-http", handleApi: createControlCenterRouter(deps as never) });
  closables.push(() => handle.close());
  const { port } = await handle.listen();
  if (!port) throw new Error("no port");
  const exchanged = await rawRequest(port, {
    method: "POST", path: "/api/auth/session",
    headers: { ...HOST, ...ORIGIN, "X-Maestro-CSRF": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const cookie = String(exchanged.headers["set-cookie"] ?? "").split(";")[0] as string;
  return { port, cookie, get: (p: string) => rawRequest(port, { path: p, headers: { ...HOST, Cookie: cookie } }) };
}

describe("R03 explicit workspace authorization fails closed (HTTP/SSE) & R02 attempt export", () => {
  function brokenDeps(w: ReturnType<typeof makeWorld>, kind: "empty" | "throwing" | "malformed") {
    const real = new WorkspaceAuthorizer([w.wsRoot, w.outsideRoot]);
    const base = {
      workspaceIdForPath: (c: string) => real.workspaceIdForPath(c),
      workspaceIdForCwd: (c: string) => real.workspaceIdForCwd(c),
      rootForWorkspaceId: (id: string) => real.rootForWorkspaceId(id),
      verifyRecordCwd: (r: any) => real.verifyRecordCwd(r),
      isAuthorized: (c: string) => real.isAuthorized(c),
    };
    const authorizer: any = kind === "empty"
      ? { ...base, workspaceIds: () => [], listWorkspaces: () => [] }
      : kind === "throwing"
        ? { ...base, workspaceIds: () => { throw new Error("boom"); } }
        : { ...base, workspaceIds: () => "ws_nope" as never };
    const deps: Record<string, unknown> = { ...w.deps, authorizer };
    delete deps.workspaceRoots;
    return { deps, authorizer };
  }

  function expectEmptySnapshotBody(body: any): void {
    expect(body.tasks).toEqual([]); expect(body.taskSummaries).toEqual([]); expect(body.liveTasks).toEqual([]);
    expect(body.leases).toEqual([]); expect(body.attention).toEqual([]); expect(body.workspaces).toEqual([]);
    expect(body.counts.totalTasks).toBe(0); expect(body.counts.workspaces).toBe(0);
  }

  it("R03 explicit authorizer returns []: snapshot/tasks/export/collab/feedback/config/performance/leases fail closed over HTTP", async () => {
    const w = makeWorld(); const { deps } = brokenDeps(w, "empty");
    const b = await boot(deps);
    const snap = await b.get("/api/snapshot");
    expect(snap.status).toBe(200); expectEmptySnapshotBody(json(snap)); expect(snap.body).not.toContain("tsk_done");
    expect((await b.get("/api/tasks/tsk_done")).status).toBe(403);
    expect((await b.get("/api/tasks/tsk_foreign")).status).toBe(403);
    const expWs = await b.get(`/api/export?format=json&ws=${w.wsId}`);
    expect(expWs.status).toBe(403); expect(errCode(expWs)).toBe("forbidden_workspace");
    const exp = await b.get("/api/export?format=json&scope=all");
    expect(exp.status).toBe(200); expect(json(exp).tasks).toEqual([]); expect(exp.body).not.toContain("tsk_done");
    expect((await b.get("/api/collab/grp_1")).status).toBe(403);
    expect((await b.get("/api/feedback/draft?taskId=tsk_done")).status).toBe(403);
    expect((await b.get(`/api/config?ws=${w.wsId}`)).status).toBe(403);
    expect((await b.get(`/api/performance?ws=${w.wsId}`)).status).toBe(403);
    const leases = json(await b.get("/api/leases"));
    expect(leases.leases).toEqual([]); expect(leases.count).toBe(0);
  });

  it("R03 explicit authorizer throwing/malformed enumeration fails closed over HTTP", async () => {
    for (const kind of ["throwing", "malformed"] as const) {
      const w = makeWorld(); const { deps } = brokenDeps(w, kind);
      const b = await boot(deps);
      const snap = await b.get("/api/snapshot");
      expect(snap.status, kind).toBe(200); expectEmptySnapshotBody(json(snap));
      expect((await b.get("/api/tasks/tsk_done")).status, kind).toBe(403);
      expect((await b.get(`/api/export?format=json&ws=${w.wsId}`)).status, kind).toBe(403);
      expect((await b.get("/api/collab/grp_1")).status, kind).toBe(403);
      expect((await b.get("/api/feedback/draft?taskId=tsk_done")).status, kind).toBe(403);
      expect((await b.get(`/api/config?ws=${w.wsId}`)).status, kind).toBe(403);
      expect((await b.get(`/api/performance?ws=${w.wsId}`)).status, kind).toBe(403);
    }
  });

  it("R03 SSE initial snapshot fails closed on throwing enumeration over real sockets", async () => {
    const w = makeWorld(); const { deps, authorizer } = brokenDeps(w, "throwing");
    const watcher = createSnapshotWatcher({
      dataDir: w.dataDir, maxClients: 1,
      buildFn: () => buildSnapshot({ dataDir: w.dataDir, authorizer, indexReader: w.records, nowMs: NOW, explicitWorkspace: true }),
    });
    closables.push(() => watcher.close());
    const b = await boot({ ...deps, watcher });
    const holder: { req: http.ClientRequest | null } = { req: null };
    try {
      const firstChunk = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for SSE snapshot")), 5_000);
        holder.req = http.request({ host: "127.0.0.1", port: b.port, method: "GET", path: "/api/events", headers: { ...HOST, Cookie: b.cookie } }, (res) => {
          expect(res.statusCode).toBe(200);
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => { text += c; if (text.includes("event: snapshot")) { clearTimeout(timer); resolve(text); } });
        });
        holder.req.on("error", reject);
        holder.req.end();
      });
      expect(firstChunk).toContain("event: snapshot");
      expect(firstChunk).not.toContain("tsk_done"); expect(firstChunk).not.toContain("tsk_foreign");
      const dataLine = firstChunk.split("\n").find((l) => l.startsWith("data:"));
      const payload = JSON.parse(dataLine!.slice("data: ".length));
      expect(payload.tasks).toEqual([]); expect(payload.counts.totalTasks).toBe(0); expect(payload.workspaces).toEqual([]);
    } finally {
      holder.req?.destroy();
      await watcher.close();
    }
  });

  it("R03 explicit A-only over HTTP and unrestricted mode aggregation both behave truthfully", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const snap = json(await b.get("/api/snapshot"));
    expect(snap.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_done", "tsk_fail"]);
    expect((await b.get("/api/tasks/tsk_done")).status).toBe(200);
    expect((await b.get("/api/tasks/tsk_foreign")).status).toBe(403);
    expect((await b.get(`/api/config?ws=${w.wsId}`)).status).toBe(200);
    expect((await b.get("/api/config?ws=ws_bogus")).status).toBe(403);
    expect((await b.get("/api/performance?ws=ws_bogus")).status).toBe(403);
    expect((await b.get("/api/collab/grp_1")).status).toBe(200);

    const w2 = makeWorld();
    const unSnap = buildSnapshot({ dataDir: w2.dataDir, indexReader: w2.records, nowMs: NOW, explicitWorkspace: false }) as unknown as any;
    const foreignId = unSnap.tasks.find((t: any) => t.taskId === "tsk_foreign")?.workspaceId as string;
    const unDeps: Record<string, unknown> = { ...w2.deps, getSnapshot: async () => unSnap };
    delete unDeps.workspaceRoots;
    const b2 = await boot(unDeps);
    expect(json(await b2.get("/api/snapshot")).tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_done", "tsk_fail", "tsk_foreign"]);
    expect((await b2.get(`/api/export?format=json&scope=filtered&ws=${foreignId}`)).body).toContain("tsk_foreign");
  });

  it("R02 HTTP /api/export forwards attemptModel and attemptStatus with same-attempt semantics", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    // Both tsk_done (failed on mock/m1#high, completed on mock/m2#max) and tsk_fail (completed + failed on mock/m1#high) have mock/m1#high attempts
    const allM1 = json(await b.get("/api/export?format=json&scope=filtered&attemptModel=mock%2Fm1%23high"));
    expect(allM1.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_done", "tsk_fail"]);
    // Only tsk_fail has a COMPLETED attempt on mock/m1#high (tsk_done's mock/m1#high attempt failed!)
    const doneM1 = json(await b.get("/api/export?format=json&scope=filtered&attemptModel=mock%2Fm1%23high&attemptStatus=completed"));
    expect(doneM1.tasks.map((t: any) => t.taskId)).toEqual(["tsk_fail"]);
  });
});
