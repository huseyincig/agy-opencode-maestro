import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlCenterAuth } from "../src/control-center/auth.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { createControlCenterServer } from "../src/control-center/server.js";
import { ApiError, WorkspaceAuthorizer } from "../src/control-center/security/project.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";

// Real-socket integration: actual HTTP server + actual router + a snapshot
// from the real buildSnapshot over a real runs/index.json. Only outer
// collaborators (native resolver, config/doctor, log/collab/worktree
// readers, feedback builder) are fakes via the router's dependency seams.
const NOW = 1_700_000_100_000;
const HOST = { Host: "localhost:9999" };
const ORIGIN = { Origin: "http://localhost:9999" };
const tmpDirs: string[] = [];
const closables: Array<() => Promise<void>> = [];
function tmp(prefix: string): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; }
afterEach(async () => {
  while (closables.length > 0) await closables.pop()!();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

interface RawRes { status: number; headers: http.IncomingHttpHeaders; body: string }
function rawRequest(port: number, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<RawRes> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path ?? "/", headers: o.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (o.body) req.write(o.body);
    req.end();
  });
}
const json = (r: RawRes): any => JSON.parse(r.body) as any;
const errCode = (r: RawRes): string => json(r).error.code as string;

interface World {
  dataDir: string; wsRoot: string; outsideRoot: string; wsId: string; records: any[]; snapshot: any;
  liveSnapshot: any; logThrow: boolean; logCalls: any[]; nativeCalls: any[]; worktreeCalls: any[]; freshnessCalls: any[]; deps: Record<string, unknown>;
}

function makeWorld(): World {
  const dataDir = tmp("cc-http-data-"); const wsRoot = tmp("cc-http-ws-"); const outsideRoot = tmp("cc-http-outside-");
  fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true }); fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
  const authz = new WorkspaceAuthorizer([wsRoot]);
  // Pass the class instance directly: buildSnapshot must invoke its methods bound.
  const authorizer = authz;
  const wsId = authz.workspaceIdForPath(wsRoot) as string;
  const rec = (o: Record<string, unknown>): any => ({
    taskId: "tsk_done", role: "coder", baseRole: "coder", cwd: wsRoot, lockRoot: wsRoot, modelUsed: "mock/m1",
    status: "completed", startedAt: NOW - 10_000, executionStartedAt: NOW - 9_000, updatedAt: NOW - 5_000,
    finishedAt: NOW - 5_000, durationMs: 5_000, queueMs: 1_000, executionMs: 4_000, dependencyWaitMs: 0, toolCount: 2,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 50, cacheWrite: 0, total: 160 },
    costUsd: 0, costProvenance: "measured", filesChanged: ["src/a.ts"], summaryExcerpt: "SECRET-EXCERPT-MARKER done",
    logPath: "runs/tsk_done.jsonl", sessionId: "ses_ok123", batchId: "bat_1", batchWave: 0, ...o,
  });
  const records: any[] = [
    rec({ taskId: "tsk_done", worktreePath: path.join(wsRoot, "wt-done") }),
    rec({ taskId: "tsk_fail", status: "failed", errorCategory: "provider_error", error: "boom", startedAt: NOW - 20_000, finishedAt: NOW - 15_000 }),
    rec({ taskId: "tsk_input", status: "needs_input", pendingQuestion: "which file?", startedAt: NOW - 8_000, finishedAt: undefined }),
    rec({ taskId: "tsk_foreign", cwd: outsideRoot, lockRoot: outsideRoot, sessionId: "ses_foreign1" }),
  ];
  fs.writeFileSync(path.join(dataDir, "runs", "index.json"), JSON.stringify(records));
  fs.writeFileSync(path.join(dataDir, "runs", "tsk_done.jsonl"), "{}\n");
  const snapshot = buildSnapshot({
    dataDir, authorizer, indexReader: records, nowMs: NOW, seq: 7, explicitWorkspace: true,
    leases: [
      { taskId: "tsk_done", lockRoot: wsRoot, ownerPid: 4242, ownerInstanceId: "inst-a", acquiredAt: NOW - 1_000, reconciling: false, stale: false, writeScope: ["src/**"] },
      { taskId: "tsk_foreign", lockRoot: outsideRoot, ownerPid: 4243, ownerInstanceId: "inst-b", acquiredAt: NOW - 500, reconciling: false, stale: false, writeScope: ["src/**"] },
    ] as never,
  }) as unknown as any;
  const world: World = { dataDir, wsRoot, outsideRoot, wsId, records, snapshot, liveSnapshot: snapshot, logThrow: false, logCalls: [], nativeCalls: [], worktreeCalls: [], freshnessCalls: [], deps: {} };
  world.deps = {
    dataDir, workspaceRoots: [wsRoot], records, version: "9.9.9-router",
    getSnapshot: async () => world.liveSnapshot,
    nativeResolver: {
      getCapabilities: async () => ({ readOnly: true, resolvedTier: 2, tier: 2, opencodeVersion: "2.5.1", password: "should-not-leak", experimental: { contextUsage: true } }),
      getSessionInfo: async (id: string) => { world.nativeCalls.push({ kind: "info", id }); return { source: "service", tier: 1, data: { id, title: "Native title" } }; },
      getSessionMessages: async (id: string, opts: unknown) => { world.nativeCalls.push({ kind: "messages", id, opts }); return { source: "service", tier: 1, data: [{ role: "user", text: "hello" }] }; },
      getSessionDiff: async (id: string) => { world.nativeCalls.push({ kind: "diff", id }); return { source: "service", tier: 1, data: [{ file: "src/a.ts" }] }; },
      getSessionContextUsage: async (id: string) => { world.nativeCalls.push({ kind: "usage", id }); return { window: { limit: 0, used: 50 }, usageRatio: Number.POSITIVE_INFINITY }; },
    },
    configReader: {
      getDoctorSnapshot: async () => ({ ok: true, serviceHealthy: true, rolesReady: true, modelCount: 1, instructions: "RAW-INSTRUCTIONS-MARKER", models: [{ id: "mock/m1" }] }),
      getSafeConfigSnapshot: (cwd?: string) => ({ roles: [{ role: "coder", model: "mock/m1", hasInstructions: true, instructionsChars: 9, instructions: "RAW-INSTRUCTIONS-MARKER" }], cwdSeen: cwd ?? null }),
    },
    logReader: { readTaskLogPage: async (taskId: string, opts: unknown) => { world.logCalls.push({ taskId, opts }); if (world.logThrow) throw new ApiError("internal", "failed at /home/alice/secret.ts password=hunter2secret"); return { entries: [{ seq: 1, text: "hello log" }], nextCursor: null, truncated: false }; } },
    collabReader: { readGroup: (groupId: string) => ({ groupId, historical: false, entries: [{ taskId: "tsk_input", author: "coder", text: "collab hello" }], unresolvedQuestions: [], blockers: [] }) },
    worktreeInspector: { inspect: async (taskId: string, p: string, o: unknown) => { world.worktreeCalls.push({ taskId, path: p, opts: o }); return { integrationState: "unintegrated", dirty: true, changedFiles: ["src/a.ts"], cached: false }; } },
    inspectEvidenceFreshness: async (cwd: string, record: any) => { world.freshnessCalls.push({ cwd, filesChanged: record?.filesChanged }); return { fresh: true, checkedFiles: 2, staleFiles: [] }; },
    buildFeedbackDraft: () => ({ title: "Control Center feedback", labels: ["feedback"], body: "Body text" }),
  };
  return world;
}

interface Boot {
  port: number; cookie: string; csrf: string; code: string;
  get(p: string, headers?: Record<string, string>): Promise<RawRes>;
  send(method: string, p: string, o?: { body?: unknown; csrf?: string | false; origin?: string }): Promise<RawRes>;
}
async function boot(deps: Record<string, unknown>, opts: { authenticate?: boolean } = {}): Promise<Boot> {
  const auth = new ControlCenterAuth(); const code = auth.issueBootstrapCode();
  const handle = createControlCenterServer({
    auth, instanceId: "http-it", version: "9.9.9-server", protocolVersion: "1",
    assets: {
      "app.js": { body: "console.log(1)", contentType: "text/javascript" },
      "app.abcdef123456.js": { body: "console.log(1)", contentType: "text/javascript", immutable: true },
    },
    handleApi: createControlCenterRouter(deps as never),
  });
  closables.push(() => handle.close());
  const { port } = await handle.listen();
  if (!port) throw new Error("no port");
  const postAuth = (body: unknown, headers: Record<string, string> = {}) => rawRequest(port, { method: "POST", path: "/api/auth/session", headers: { ...HOST, ...ORIGIN, "X-Maestro-CSRF": "1", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  let cookie = ""; let csrf = "";
  if (opts.authenticate !== false) {
    const exchanged = await postAuth({ code });
    if (exchanged.status !== 200) throw new Error(`bootstrap exchange failed: ${exchanged.status} ${exchanged.body}`);
    cookie = String(exchanged.headers["set-cookie"] ?? "").split(";")[0] as string;
    csrf = json(exchanged).csrfToken as string;
  }
  return {
    port, cookie, csrf, code,
    get: (p, headers = {}) => rawRequest(port, { path: p, headers: { ...HOST, Cookie: cookie, ...headers } }),
    send: (method, p, o = {}) => rawRequest(port, {
      method, path: p,
      headers: { ...HOST, ...(o.origin === undefined ? ORIGIN : o.origin === "" ? {} : { Origin: o.origin }), Cookie: cookie, ...(o.csrf === false ? {} : { "X-Maestro-CSRF": o.csrf ?? csrf }), ...(o.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    }),
  };
}

describe("HTTP shell: health, index, assets, host/origin/auth gates", () => {
  it("serves public /api/health with version fields and strict security headers", async () => {
    const b = await boot(makeWorld().deps, { authenticate: false });
    const r = await rawRequest(b.port, { path: "/api/health", headers: HOST });
    expect(r.status).toBe(200);
    expect(json(r)).toMatchObject({ ok: true, version: "9.9.9-server", protocolVersion: "1", instanceId: "http-it" });
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(r.headers["x-frame-options"]).toBe("DENY"); expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["cache-control"]).toBe("no-store"); expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves no-store index, no-cache+ETag stable assets, immutable hashed assets; traversal and misses are 404", async () => {
    const b = await boot(makeWorld().deps, { authenticate: false });
    const index = await rawRequest(b.port, { path: "/", headers: HOST });
    expect(index.status).toBe(200); expect(index.headers["content-type"]).toContain("text/html");
    expect(index.headers["cache-control"]).toBe("no-store");
    expect(index.body).toContain("Maestro Control Center");
    const asset = await rawRequest(b.port, { path: "/assets/app.js", headers: HOST });
    expect(asset.status).toBe(200); expect(asset.headers["cache-control"]).toBe("no-cache");
    expect(asset.headers.etag).toBeTypeOf("string");
    expect(asset.body).toContain("console.log(1)");
    const notMod = await rawRequest(b.port, { path: "/assets/app.js", headers: { ...HOST, "If-None-Match": String(asset.headers.etag) } });
    expect(notMod.status).toBe(304);
    const hashed = await rawRequest(b.port, { path: "/assets/app.abcdef123456.js", headers: HOST });
    expect(hashed.status).toBe(200); expect(hashed.headers["cache-control"]).toContain("immutable");
    for (const p of ["/assets/..%2fserver.ts", "/assets/nope.js", "/no-such-page"]) {
      expect((await rawRequest(b.port, { path: p, headers: HOST })).status, p).toBe(404);
    }
  });

  it("rejects bad Host (403), unauthenticated API (401 envelope), bad Origin (403), wrong and replayed codes (401)", async () => {
    const b = await boot(makeWorld().deps, { authenticate: false });
    const post = (body: unknown, headers: Record<string, string> = {}) => rawRequest(b.port, { method: "POST", path: "/api/auth/session", headers: { ...HOST, ...ORIGIN, "X-Maestro-CSRF": "1", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const badHost = await rawRequest(b.port, { path: "/api/health", headers: { Host: "attacker.example:7777" } });
    expect(badHost.status).toBe(403); expect(errCode(badHost)).toBe("forbidden_host");
    const unauth = await rawRequest(b.port, { path: "/api/snapshot", headers: HOST });
    expect(unauth.status).toBe(401); expect(errCode(unauth)).toBe("unauthorized");
    expect(json(unauth).error.message).toBeTypeOf("string");
    const nullOrigin = await post({ code: b.code }, { Origin: "null" });
    expect(nullOrigin.status).toBe(403); expect(errCode(nullOrigin)).toBe("forbidden_origin");
    const wrong = await post({ code: "AAAAAAAAAAAAAAAAAAAAAAAAAA" });
    expect(wrong.status).toBe(401); expect(errCode(wrong)).toBe("unauthorized");
    const ok = await post({ code: b.code });
    expect(ok.status).toBe(200);
    const setCookie = String(ok.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("aom_cc="); expect(setCookie).toContain("HttpOnly"); expect(setCookie).toContain("SameSite=Strict");
    expect(json(ok).csrfToken).toBeTypeOf("string");
    const replay = await post({ code: b.code });
    expect(replay.status).toBe(401);
  });
});

describe("authenticated read routes over the real router", () => {
  it("capabilities: read-only, resolved tier from resolver, secrets stripped", async () => {
    const b = await boot(makeWorld().deps);
    const r = await b.get("/api/capabilities");
    expect(r.status).toBe(200);
    expect(json(r)).toMatchObject({ readOnly: true, resolvedTier: 2, version: "9.9.9-router", opencodeVersion: "2.5.1" });
    expect(r.body).not.toContain("should-not-leak"); expect(json(r).password).toBeUndefined();
  });

  it("snapshot: real buildSnapshot join, opaque workspace ids, no raw paths, seq preserved", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const r = await b.get("/api/snapshot");
    expect(r.status).toBe(200); expect(r.headers["cache-control"]).toBe("no-store");
    const body = json(r);
    expect(body.seq).toBe(7); expect(body.counts.totalTasks).toBe(3);
    expect(body.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_done", "tsk_fail", "tsk_input"]);
    expect(body.workspaces).toHaveLength(1); expect(body.workspaces[0].workspaceId).toBe(w.wsId);
    expect(body.workspaces[0].taskCount).toBe(3);
    expect(body.tasks.find((t: any) => t.taskId === "tsk_done").workspaceId).toBe(w.wsId);
    expect(body.tasks.find((t: any) => t.taskId === "tsk_foreign")).toBeUndefined();
    expect(r.body).not.toContain("tsk_foreign");
    expect(r.body).not.toContain(w.wsRoot); expect(r.body).not.toContain(w.outsideRoot);
  });

  it("unknown API route is a 404 envelope; mutations never reach the router (403 without CSRF, 404 with)", async () => {
    const b = await boot(makeWorld().deps);
    const missing = await b.get("/api/definitely-not-a-route");
    expect(missing.status).toBe(404); expect(errCode(missing)).toBe("not_found");
    const noCsrf = await b.send("POST", "/api/snapshot", { csrf: false });
    expect(noCsrf.status).toBe(403); expect(errCode(noCsrf)).toBe("forbidden_origin");
    const withCsrf = await b.send("POST", "/api/snapshot", { body: {} });
    expect(withCsrf.status).toBe(404); expect(errCode(withCsrf)).toBe("not_found");
    const bootCsrf = await b.send("POST", "/api/snapshot", { body: {}, csrf: "1" });
    expect(bootCsrf.status).toBe(403); expect(errCode(bootCsrf)).toBe("forbidden_origin");
    const wrongCsrf = await b.send("POST", "/api/snapshot", { body: {}, csrf: "wrong-token-value" });
    expect(wrongCsrf.status).toBe(403); expect(errCode(wrongCsrf)).toBe("forbidden_origin");
    expect((await b.send("DELETE", "/api/tasks/tsk_done")).status).toBe(404);
  });

  it("DELETE /api/auth/session requires the real session CSRF token (\"1\" and wrong tokens rejected)", async () => {
    const b = await boot(makeWorld().deps);
    expect(b.csrf).toBeTypeOf("string"); expect(b.csrf.length).toBeGreaterThan(0);
    const bootDel = await b.send("DELETE", "/api/auth/session", { csrf: "1" });
    expect(bootDel.status).toBe(403); expect(errCode(bootDel)).toBe("forbidden_origin");
    const wrongDel = await b.send("DELETE", "/api/auth/session", { csrf: "wrong-token-value" });
    expect(wrongDel.status).toBe(403); expect(errCode(wrongDel)).toBe("forbidden_origin");
    expect((await b.get("/api/snapshot")).status).toBe(200);
    const okDel = await b.send("DELETE", "/api/auth/session");
    expect(okDel.status).toBe(200);
    expect((await b.get("/api/snapshot")).status).toBe(401);
  });

  it("T4 tripwire: a snapshot carrying a secret key fails closed with 400 and never echoes the value", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    w.liveSnapshot = { ...w.snapshot, tasks: w.snapshot.tasks.map((t: any, i: number) => (i === 0 ? { ...t, password: "supersecretvalue" } : t)) };
    const r = await b.get("/api/snapshot");
    expect(r.status).toBe(400); expect(errCode(r)).toBe("validation");
    expect(r.body).not.toContain("supersecretvalue");
  });
});

describe("task routes: detail, logs, worktree, evidence freshness, authorization", () => {
  it("detail payload carries summary, lineage, acceptance and read-only hints; unknown/foreign/mismatched ws handled", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const r = await b.get("/api/tasks/tsk_done");
    expect(r.status).toBe(200);
    const body = json(r);
    expect(body).toMatchObject({ taskId: "tsk_done", acceptance: "unobservable" });
    expect(body.task.taskId).toBe("tsk_done"); expect(body.lineage.batchId).toBe("bat_1");
    expect(body.hints.steer).toContain("aom_steer_task"); expect(body.hints.steer).toContain("tsk_done");
    expect(body.hints.cancel).toContain("aom_cancel_task");
    expect(r.body).not.toContain(w.wsRoot);
    const missing = await b.get("/api/tasks/tsk_ghost");
    expect(missing.status).toBe(404); expect(errCode(missing)).toBe("not_found");
    for (const p of ["/api/tasks/tsk_foreign", "/api/tasks/tsk_done?ws=ws_bogus"]) {
      const denied = await b.get(p);
      expect(denied.status, p).toBe(403); expect(errCode(denied), p).toBe("forbidden_workspace");
    }
    expect((await b.get(`/api/tasks/tsk_done?ws=${w.wsId}`)).status).toBe(200);
  });

  it("logs: page projected with taskId and parsed options; invalid limit is 400; reader errors are sanitized", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const r = await b.get("/api/tasks/tsk_done/logs?limit=5&tail=1");
    expect(r.status).toBe(200);
    expect(json(r)).toMatchObject({ taskId: "tsk_done" });
    expect(json(r).entries[0].text).toBe("hello log");
    expect(w.logCalls[0]).toMatchObject({ taskId: "tsk_done", opts: { limit: 5, tail: true } });
    const bad = await b.get("/api/tasks/tsk_done/logs?limit=abc");
    expect(bad.status).toBe(400); expect(errCode(bad)).toBe("validation");
    w.logThrow = true;
    const boom = await b.get("/api/tasks/tsk_done/logs");
    expect(boom.status).toBe(500);
    expect(boom.body).not.toContain("hunter2secret"); expect(boom.body).not.toContain("/home/alice");
  });

  it("worktree uses the recorded worktreePath through the inspector; evidence freshness delegates and stamps taskId", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const wt = await b.get("/api/tasks/tsk_done/worktree");
    expect(wt.status).toBe(200);
    expect(json(wt)).toMatchObject({ taskId: "tsk_done", integrationState: "unintegrated", dirty: true });
    expect(json(wt).worktreeStatus.integrationState).toBe("unintegrated");
    expect(w.worktreeCalls[0].path).toContain("wt-done");
    const fresh = await b.get("/api/tasks/tsk_done/evidence/freshness");
    expect(fresh.status).toBe(200);
    expect(json(fresh)).toMatchObject({ taskId: "tsk_done", fresh: true, checkedFiles: 2 });
    expect(w.freshnessCalls[0].cwd).toBe(w.wsRoot);
  });
});

describe("leases, performance, doctor, config", () => {
  it("leases: lockRoot stripped, opaque workspaceId, reconciling projected", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const r = await b.get("/api/leases");
    expect(r.status).toBe(200);
    const body = json(r);
    expect(body.count).toBe(1);
    expect(body.leases[0]).toMatchObject({ taskId: "tsk_done", workspaceId: w.wsId, reconciling: false });
    expect(body.leases[0].lockRoot).toBeUndefined(); expect(body.reconcilingLeases).toHaveLength(0);
    expect(r.body).not.toContain("tsk_foreign");
    expect(r.body).not.toContain(w.wsRoot); expect(r.body).not.toContain(w.outsideRoot);
  });

  it("performance: computed from the snapshot with G08 denominators and no score; filters and bad range handled", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const r = await b.get("/api/performance");
    expect(r.status).toBe(200);
    const body = json(r);
    expect(body.totalTasks).toBe(3); expect(body.acceptance).toBe("unobservable");
    expect(body.models[0].model).toBe("mock/m1"); expect(body.models[0].sampleDenominator).toBe("3/3");
    expect(r.body.toLowerCase()).not.toContain("score");
    expect(json(await b.get(`/api/performance?ws=${w.wsId}`)).totalTasks).toBe(3);
    const badRange = await b.get("/api/performance?range=bogus");
    expect(badRange.status).toBe(400); expect(errCode(badRange)).toBe("validation");
  });

  it("doctor/config: instructions stripped deep; config resolves ?ws= through the authorizer and 403s unknown workspaces", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const doc = await b.get("/api/doctor");
    expect(doc.status).toBe(200);
    expect(json(doc)).toMatchObject({ ok: true, serviceHealthy: true, modelCount: 1 });
    expect(doc.body).not.toContain("RAW-INSTRUCTIONS-MARKER"); expect(json(doc).instructions).toBeUndefined();
    const cfg = await b.get(`/api/config?ws=${w.wsId}`);
    expect(cfg.status).toBe(200);
    expect(json(cfg).cwdSeen).toBe(new WorkspaceAuthorizer([w.wsRoot]).rootForWorkspaceId(w.wsId));
    expect(json(cfg).roles[0]).toMatchObject({ role: "coder", hasInstructions: true });
    expect(cfg.body).not.toContain("RAW-INSTRUCTIONS-MARKER"); expect(json(cfg).roles[0].instructions).toBeUndefined();
    const badWs = await b.get("/api/config?ws=ws_bogus");
    expect(badWs.status).toBe(403); expect(errCode(badWs)).toBe("forbidden_workspace");
  });

  it("doctor without a config source is 503 source_unavailable and retryable", async () => {
    const w = makeWorld(); const b = await boot({ getSnapshot: async () => w.snapshot });
    const r = await b.get("/api/doctor");
    expect(r.status).toBe(503);
    expect(json(r).error).toMatchObject({ code: "source_unavailable", retryable: true });
  });
});

describe("native sessions, collab, export, feedback", () => {
  it("native info requires a workspace-owned session; unknown owners and malformed ids are rejected", async () => {
    const b = await boot(makeWorld().deps);
    const ok = await b.get("/api/native/sessions/ses_ok123");
    expect(ok.status).toBe(200);
    expect(json(ok)).toMatchObject({ sessionId: "ses_ok123", source: "service", tier: 1 });
    expect(json(ok).data.title).toBe("Native title");
    const foreign = await b.get("/api/native/sessions/ses_other999");
    expect(foreign.status).toBe(403); expect(errCode(foreign)).toBe("forbidden_workspace");
    const unknown = await b.get("/api/native/sessions/ses_unknown_123");
    expect(unknown.status).toBe(403); expect(errCode(unknown)).toBe("forbidden_workspace");
    const malformed = await b.get("/api/native/sessions/ses_..%2e%2e");
    expect(malformed.status).toBe(400); expect(errCode(malformed)).toBe("validation");
  });

  it("messages/diff require optInT3=1; usage guards window.limit <= 0 to a null ratio", async () => {
    const b = await boot(makeWorld().deps);
    const denied = await b.get("/api/native/sessions/ses_ok123/messages");
    expect(denied.status).toBe(403); expect(errCode(denied)).toBe("forbidden_workspace");
    const allowed = await b.get("/api/native/sessions/ses_ok123/messages?optInT3=1&limit=10");
    expect(allowed.status).toBe(200); expect(json(allowed).data[0].text).toBe("hello");
    const diff = await b.get("/api/native/sessions/ses_ok123/diff?optInT3=1");
    expect(diff.status).toBe(200); expect(json(diff).data[0].file).toBe("src/a.ts");
    const usage = await b.get("/api/native/sessions/ses_ok123/usage");
    expect(usage.status).toBe(200);
    expect(json(usage).data.usageRatio).toBeNull(); expect(usage.body).not.toContain("Infinity");
  });

  it("collab groups come from the injected reader", async () => {
    const b = await boot(makeWorld().deps);
    const r = await b.get("/api/collab/grp_1");
    expect(r.status).toBe(200);
    expect(json(r).entries[0]).toMatchObject({ taskId: "tsk_input", text: "collab hello" });
  });

  it("export: json/html are redacted downloads (no excerpts, paths or filesChanged by default); bad format is 400", async () => {
    const w = makeWorld(); const b = await boot(w.deps);
    const js = await b.get("/api/export?format=json");
    expect(js.status).toBe(200);
    expect(js.headers["content-disposition"]).toContain("attachment");
    expect(js.headers["content-disposition"]).toContain(".json");
    expect(js.body).toContain("tsk_done"); expect(js.body).not.toContain("SECRET-EXCERPT-MARKER");
    expect(js.body).not.toContain("tsk_foreign");
    expect(js.body).not.toContain(w.wsRoot); expect(js.body).not.toContain(w.outsideRoot); expect(js.body).not.toContain("src/a.ts");
    const parsed = json(js);
    expect(parsed.tasks[0].filesChanged).toBeUndefined(); expect(parsed.tasks[0].summaryExcerpt).toBeUndefined();
    const html = await b.get("/api/export?format=html");
    expect(html.status).toBe(200);
    expect(html.headers["content-type"]).toContain("text/html");
    expect(html.headers["content-disposition"]).toContain(".html");
    expect(html.body).toContain("<title>"); expect(html.body).toContain("tsk_done"); expect(html.body).not.toContain("tsk_foreign");
    expect(html.body).not.toContain("<script"); expect(html.body).not.toContain("SECRET-EXCERPT-MARKER");
    const bad = await b.get("/api/export?format=xml");
    expect(bad.status).toBe(400); expect(errCode(bad)).toBe("validation");
  });

  it("feedback draft: delivery is url-only with a prefilled GitHub issue URL", async () => {
    const b = await boot(makeWorld().deps);
    const r = await b.get("/api/feedback/draft");
    expect(r.status).toBe(200);
    const body = json(r);
    expect(body.title).toBe("Control Center feedback");
    expect(body.delivery).toBe("url"); expect(body.method).toBe("prefilled_url");
    expect(body.prefilledIssueUrl).toContain("issues/new"); expect(body.prefilledIssueUrl).toContain("title=");
  });
});

describe("SSE over real sockets", () => {
  it("streams an initial snapshot event and rate-limits beyond the watcher client cap", async () => {
    const w = makeWorld();
    const watcher = createSnapshotWatcher({ dataDir: w.dataDir, maxClients: 1, buildFn: () => w.snapshot as never });
    closables.push(() => watcher.close());
    const b = await boot({ ...w.deps, watcher });
    const holder: { req: http.ClientRequest | null } = { req: null };
    try {
      const firstChunk = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for SSE snapshot")), 5_000);
        holder.req = http.request({ host: "127.0.0.1", port: b.port, method: "GET", path: "/api/events", headers: { ...HOST, Cookie: b.cookie } }, (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers["content-type"]).toContain("text/event-stream");
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => { text += c; if (text.includes("event: snapshot")) { clearTimeout(timer); resolve(text); } });
        });
        holder.req.on("error", reject);
        holder.req.end();
      });
      expect(firstChunk).toContain("event: snapshot"); expect(firstChunk).toContain("tsk_done");
      const second = await b.get("/api/events");
      expect(second.status).toBe(429);
      expect(json(second).error).toMatchObject({ code: "rate_limited", retryable: true });
    } finally {
      holder.req?.destroy();
      await watcher.close();
    }
  });

  it("events without a watcher source is 429 rate_limited carrying the envelope", async () => {
    const b = await boot(makeWorld().deps);
    const r = await b.get("/api/events");
    expect(r.status).toBe(429); expect(errCode(r)).toBe("rate_limited");
  });

  it("F11: revoking one session over HTTP immediately terminates only its live SSE stream", async () => {
    const w = makeWorld();
    let seq = 1;
    const watcher = createSnapshotWatcher({ dataDir: w.dataDir, maxClients: 4, buildFn: () => ({ ...w.snapshot, seq: seq++ }) as never });
    closables.push(() => watcher.close());
    const auth = new ControlCenterAuth();
    const sA = auth.createSession(); const sB = auth.createSession();
    const handle = createControlCenterServer({ auth, instanceId: "f11-it", handleApi: createControlCenterRouter({ ...w.deps, watcher } as never) });
    closables.push(() => handle.close());
    const { port } = await handle.listen();
    if (!port) throw new Error("no port");
    const openSse = (token: string) => new Promise<{ req: http.ClientRequest; res: http.IncomingMessage; ended: Promise<void>; chunks: string[] }>((resolve, reject) => {
      const chunks: string[] = []; let settled = false;
      let done!: () => void; const ended = new Promise<void>((r) => { done = r; });
      const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "/api/events", headers: { ...HOST, Cookie: `aom_cc=${token}` } }, (res) => {
        res.setEncoding("utf8");
        res.on("end", done); res.on("close", done);
        res.on("data", (c: string) => { chunks.push(c); if (!settled && chunks.join("").includes("event: snapshot")) { settled = true; resolve({ req, res, ended, chunks }); } });
      });
      req.on("error", (e) => { if (!settled) reject(e); else done(); }); req.end();
    });
    const a = await openSse(sA.token); const b = await openSse(sB.token);
    try {
      let bEnded = false; void b.ended.then(() => { bEnded = true; });
      const del = await rawRequest(port, { method: "DELETE", path: "/api/auth/session", headers: { ...HOST, ...ORIGIN, Cookie: `aom_cc=${sA.token}`, "X-Maestro-CSRF": sA.csrfToken } });
      expect(del.status).toBe(200);
      await Promise.race([a.ended, new Promise((_, rej) => setTimeout(() => rej(new Error("Session A SSE stayed open")), 2_000))]);
      expect(bEnded).toBe(false);
      await watcher.refresh();
      expect(watcher.clientCount()).toBe(1);
    } finally { a.req.destroy(); b.req.destroy(); await watcher.close(); }
  });
});
