import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFeedbackDraft } from "../src/feedback.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { buildManagedTask, buildPersistedRecord } from "../src/runner/persisted-record.js";
import type { ModelInfo } from "../src/types.js";
import { buildHtmlExport } from "../src/control-center/export/html.js";
import { buildJsonExport } from "../src/control-center/export/json.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { WorkspaceAuthorizer } from "../src/control-center/security/project.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";

// F06/F07/F09 hardening regressions: real buildSnapshot over a real
// runs/index.json + real collab logs, driven through the real router handler
// with a mock req/res; F09 resume outcomes through a fake OpenCode client.
const NOW = 1_700_000_100_000;
const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

interface MockRes {
  statusCode: number; headers: Record<string, string>; body: string;
  headersSent: boolean; writableEnded: boolean;
  setHeader(k: string, v: string): void; end(data?: string | Buffer): void;
}
function mockRes(): MockRes {
  const r: MockRes = {
    statusCode: 0, headers: {}, body: "", headersSent: false, writableEnded: false,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = String(v); },
    end(data?: string | Buffer) {
      if (data !== undefined) this.body += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      this.headersSent = true; this.writableEnded = true;
    },
  };
  return r;
}
async function callApi(handler: any, urlPath: string): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  const res = mockRes();
  await handler({ method: "GET", url: urlPath }, res);
  return { status: res.statusCode, body: res.body, headers: res.headers };
}
const parse = (s: string): any => JSON.parse(s) as any;
const errCodeOf = (s: string): string => parse(s).error.code as string;
const taskIdsOf = (body: any): string[] => (body.tasks as any[]).map((t) => t.taskId).sort();

interface World {
  dataDir: string; wsA: string; wsB: string; wsAId: string; wsBId: string;
  records: any[]; snapshotAll: any; snapshotA: any; store: RunLogStore;
}
function makeWorld(): World {
  const dataDir = tmp("cc-f06-data-"); const wsA = tmp("cc-f06-wsa-"); const wsB = tmp("cc-f06-wsb-");
  fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
  const both = new WorkspaceAuthorizer([wsA, wsB]);
  const wsAId = both.workspaceIdForPath(wsA) as string;
  const wsBId = both.workspaceIdForPath(wsB) as string;
  const rec = (o: Record<string, unknown>): any => ({
    role: "coder", baseRole: "coder", cwd: wsA, lockRoot: wsA, modelUsed: "mock/m1", status: "completed",
    startedAt: NOW - 5000, updatedAt: NOW - 4000, finishedAt: NOW - 4000, durationMs: 1000, queueMs: 10, executionMs: 900,
    toolCount: 2, tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 50, cacheWrite: 0, total: 160 },
    costUsd: 0, costProvenance: "measured", filesChanged: ["src/a.ts"], summaryExcerpt: "ordinary summary",
    ownerInstanceId: "inst-a", turnGeneration: 1, sessionReused: false, ...o,
  });
  const records: any[] = [
    rec({ taskId: "tsk_wsA_1", sessionId: "ses_wsA_1", logPath: "runs/tsk_wsA_1.jsonl", turnGeneration: 2, sessionReused: true, collaborationGroupId: "grp_a", batchId: "bat_1", skillsUsed: ["skill-a"], summaryExcerpt: "T3EXCERPTSECRET-A" }),
    rec({ taskId: "tsk_wsA_2", sessionId: "ses_wsA_2", logPath: "runs/tsk_wsA_2.jsonl", role: "explorer", baseRole: "explorer", modelUsed: "mock/m2", status: "failed", error: "boom-a", errorCategory: "provider_error", collaborationGroupId: "grp_a", startedAt: NOW - 6000 }),
    rec({ taskId: "tsk_wsA_3", sessionId: "ses_wsA_3", logPath: "runs/tsk_wsA_3.jsonl", collaborationGroupId: "grp_mixed", batchId: "bat_1", startedAt: NOW - 7000 }),
    rec({ taskId: "tsk_wsB_1", sessionId: "ses_wsB_1", logPath: "runs/tsk_wsB_1.jsonl", cwd: wsB, lockRoot: wsB, ownerInstanceId: "inst-b", collaborationGroupId: "grp_b", batchId: "bat_2", skillsUsed: ["skill-b"], summaryExcerpt: "T3EXCERPTSECRET-B" }),
    rec({ taskId: "tsk_wsB_2", sessionId: "ses_wsB_2", logPath: "runs/tsk_wsB_2.jsonl", cwd: wsB, lockRoot: wsB, ownerInstanceId: "inst-b", role: "explorer", baseRole: "explorer", modelUsed: "mock/m2", status: "failed", error: "boom-b", errorCategory: "provider_error", collaborationGroupId: "grp_mixed", startedAt: NOW - 6000 }),
  ];
  const store = new RunLogStore(dataDir);
  for (const r of records) store.saveTaskRecord(r);
  const collabLine = (groupId: string, id: string, taskId: string, text: string): string =>
    JSON.stringify({ id, groupId, from: { taskId, role: "coder" }, kind: "evidence", text, createdAt: NOW - 3000 });
  const writeCollab = (groupId: string, lines: string[]): void =>
    fs.writeFileSync(path.join(dataDir, "runs", `collab-${groupId}.jsonl`), `${lines.join("\n")}\n`);
  writeCollab("grp_a", [collabLine("grp_a", "e1", "tsk_wsA_1", "GRP-A-ENTRY"), collabLine("grp_a", "e2", "tsk_wsA_2", "grp a second")]);
  writeCollab("grp_b", [collabLine("grp_b", "e1", "tsk_wsB_1", "GRP-B-ENTRY-SECRET")]);
  writeCollab("grp_mixed", [collabLine("grp_mixed", "e1", "tsk_wsA_3", "GRP-MIXED-A"), collabLine("grp_mixed", "e2", "tsk_wsB_2", "GRP-MIXED-B-SECRET")]);
  writeCollab("grp_unknown", [collabLine("grp_unknown", "e1", "tsk_ghost", "GRP-GHOST-ENTRY-SECRET")]);
  const liveFor = (instanceId: string, task: any): any => ({
    instanceId, pid: 4242, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive", stale: false,
    updatedAt: NOW - 1000, ageMs: 1000, runtime: null,
    tasks: [{ taskId: task.taskId, role: task.role, baseRole: task.baseRole, modelUsed: task.modelUsed, status: "running", phase: "running", startedAt: NOW - 5000, execStartedAt: NOW - 4900, lastEventAt: NOW - 1000, toolCount: 1, cwd: task.cwd, stale: false }],
  });
  const leases = [
    { taskId: "tsk_wsA_1", lockRoot: wsA, ownerPid: 1, ownerInstanceId: "inst-a", acquiredAt: NOW - 2000, reconciling: false, stale: false, writeScope: ["src/**"] },
    { taskId: "tsk_wsB_1", lockRoot: wsB, ownerPid: 1, ownerInstanceId: "inst-b", acquiredAt: NOW - 2000, reconciling: false, stale: false, writeScope: ["src/**"] },
  ];
  const build = (roots: string[]): any => buildSnapshot({
    dataDir, authorizer: new WorkspaceAuthorizer(roots), indexReader: records, nowMs: NOW, seq: 3,
    explicitWorkspace: true, liveSnapshots: [liveFor("inst-a", records[0]), liveFor("inst-b", records[3])] as never, leases: leases as never,
  }) as unknown as any;
  return { dataDir, wsA, wsB, wsAId, wsBId, records, snapshotAll: build([wsA, wsB]), snapshotA: build([wsA]), store };
}

function routerFor(w: World, mode: "both" | "aOnly" | "none"): any {
  const deps: Record<string, unknown> = {
    dataDir: w.dataDir,
    getSnapshot: async () => (mode === "aOnly" ? w.snapshotA : w.snapshotAll),
    records: w.records,
  };
  if (mode === "both") deps.workspaceRoots = [w.wsA, w.wsB];
  if (mode === "aOnly") deps.workspaceRoots = [w.wsA];
  return createControlCenterRouter(deps as never);
}

describe("F06: export enforces selected scope server-side", () => {
  it("filtered JSON export contains ONLY the selected workspace/instance data with recomputed counts", async () => {
    const w = makeWorld(); const h = routerFor(w, "both");
    const r = await callApi(h, `/api/export?format=json&scope=filtered&includeT2=0&ws=${w.wsAId}`);
    expect(r.status).toBe(200);
    const body = parse(r.body);
    expect(taskIdsOf(body)).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3"]);
    expect(r.body).not.toContain("tsk_wsB"); expect(r.body).not.toContain(w.wsB); expect(r.body).not.toContain(w.wsA);
    expect(r.body).not.toContain("T3EXCERPTSECRET");
    expect((body.tasks as any[]).every((t) => t.filesChanged === undefined)).toBe(true);
    expect(body.tasks.every((t: any) => t.summaryExcerpt === undefined)).toBe(true);
    expect(body.counts.totalTasks).toBe(3); expect(body.retentionStats.totalRetained).toBe(3);
    expect(body.instances.map((i: any) => i.instanceId)).toEqual(["inst-a"]);
    expect(body.workspaces.map((x: any) => x.workspaceId)).toEqual([w.wsAId]);
    expect(body.workspaces[0].taskCount).toBe(3);
    expect(body.leases.map((l: any) => l.taskId)).toEqual(["tsk_wsA_1"]);
    expect(body.liveTasks.map((t: any) => t.taskId)).toEqual(["tsk_wsA_1"]);
  });

  it("filtered HTML export mirrors the scope and omits T2/T3 content", async () => {
    const w = makeWorld(); const h = routerFor(w, "both");
    const r = await callApi(h, `/api/export?format=html&scope=filtered&includeT2=1&ws=${w.wsAId}`);
    expect(r.status).toBe(200); expect(r.headers["content-type"]).toContain("text/html");
    expect(r.body).toContain("tsk_wsA_1"); expect(r.body).not.toContain("tsk_wsB_1");
    expect(r.body).not.toContain("<script"); expect(r.body).not.toContain("T3EXCERPTSECRET");
    expect(r.body).not.toContain(w.wsA); expect(r.body).not.toContain("src/a.ts");
  });

  it("scope=all is explicit unfiltered authorized data; query filters each narrow consistently", async () => {
    const w = makeWorld(); const h = routerFor(w, "both");
    const all = parse((await callApi(h, "/api/export?format=json&scope=all")).body);
    expect(all.counts.totalTasks).toBe(5);
    expect(taskIdsOf(all)).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3", "tsk_wsB_1", "tsk_wsB_2"]);
    const byInstance = parse((await callApi(h, "/api/export?format=json&scope=filtered&instance=inst-b")).body);
    expect(taskIdsOf(byInstance)).toEqual(["tsk_wsB_1", "tsk_wsB_2"]);
    expect(byInstance.instances.map((i: any) => i.instanceId)).toEqual(["inst-b"]);
    const byQuery = parse((await callApi(h, "/api/export?format=json&scope=filtered&q=tsk_wsB_1")).body);
    expect(taskIdsOf(byQuery)).toEqual(["tsk_wsB_1"]);
    const byStatus = parse((await callApi(h, "/api/export?format=json&scope=filtered&status=failed")).body);
    expect(taskIdsOf(byStatus)).toEqual(["tsk_wsA_2", "tsk_wsB_2"]);
    const byBatch = parse((await callApi(h, "/api/export?format=json&scope=filtered&batch=bat_1")).body);
    expect(taskIdsOf(byBatch)).toEqual(["tsk_wsA_1", "tsk_wsA_3"]);
    const bySkill = parse((await callApi(h, "/api/export?format=json&scope=filtered&skill=skill-b")).body);
    expect(taskIdsOf(bySkill)).toEqual(["tsk_wsB_1"]);
    const byRange = parse((await callApi(h, "/api/export?format=json&scope=filtered&range=1s")).body);
    expect(taskIdsOf(byRange)).toEqual([]); expect(byRange.counts.totalTasks).toBe(0);
    const mismatch = parse((await callApi(h, `/api/export?format=json&scope=filtered&ws=${w.wsAId}&instance=inst-b`)).body);
    expect(taskIdsOf(mismatch)).toEqual([]);
  });

  it("unauthorized ?ws= returns 403 and never widens access", async () => {
    const w = makeWorld();
    const bogus = await callApi(routerFor(w, "both"), "/api/export?format=json&scope=filtered&ws=ws_bogus");
    expect(bogus.status).toBe(403); expect(errCodeOf(bogus.body)).toBe("forbidden_workspace");
    const h = routerFor(w, "aOnly");
    const foreign = await callApi(h, `/api/export?format=json&scope=filtered&ws=${w.wsBId}`);
    expect(foreign.status).toBe(403); expect(errCodeOf(foreign.body)).toBe("forbidden_workspace");
    expect(foreign.body).not.toContain("tsk_wsB");
    expect((await callApi(h, `/api/export?format=json&scope=filtered&ws=${w.wsAId}`)).status).toBe(200);
    // Even scope=all stays inside the authorization boundary.
    const allA = parse((await callApi(h, "/api/export?format=json&scope=all")).body);
    expect(taskIdsOf(allA)).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3"]);
  });

  it("includeT2 is opt-in on JSON (scrubbed) and HTML always omits T2", async () => {
    const w = makeWorld(); const h = routerFor(w, "both");
    const withT2 = await callApi(h, `/api/export?format=json&scope=filtered&includeT2=1&ws=${w.wsAId}`);
    expect(withT2.body).toContain('"filesChanged"'); expect(withT2.body).not.toContain(w.wsA);
    const without = await callApi(h, `/api/export?format=json&scope=filtered&ws=${w.wsAId}`);
    expect(without.body).not.toContain('"filesChanged"');
  });

  it("exporters strip T3/T4 unconditionally even with includeT2", () => {
    const w = makeWorld();
    const evil = { tasks: [{ taskId: "tsk_evil", workspaceId: w.wsAId, summaryExcerpt: "T3SECRET", transcript: "T3SECRET2", messages: [{ text: "x" }], password: "T4SECRET", cwd: w.wsA, filesChanged: ["src/a.ts"] }] };
    const json = buildJsonExport(evil, { scope: "filtered", includeT2: true });
    expect(json.body).not.toContain("T3SECRET"); expect(json.body).not.toContain("T4SECRET");
    expect(json.body).not.toContain("password"); expect(json.body).toContain('"filesChanged"');
    expect(parse(json.body).tasks[0].transcript).toBeUndefined();
    const html = buildHtmlExport(evil, { scope: "filtered" });
    expect(html.body).not.toContain("T3SECRET"); expect(html.body).not.toContain("T4SECRET");
    expect(html.body).not.toContain(w.wsA); expect(html.body).not.toContain("src/a.ts");
  });
});

describe("F07: explicit workspace restrictions on collab + feedback", () => {
  it("collab: workspace-A-only CC cannot read B/mixed/unknown groups (fail closed), A group works", async () => {
    const w = makeWorld(); const h = routerFor(w, "aOnly");
    const ok = await callApi(h, "/api/collab/grp_a");
    expect(ok.status).toBe(200); expect(parse(ok.body).entries).toHaveLength(2);
    expect(ok.body).toContain("GRP-A-ENTRY");
    for (const pathStr of ["/api/collab/grp_b", "/api/collab/grp_mixed", "/api/collab/grp_unknown", "/api/collab/grp_missing"]) {
      const denied = await callApi(h, pathStr);
      expect(denied.status, pathStr).toBe(403); expect(errCodeOf(denied.body), pathStr).toBe("forbidden_workspace");
      expect(denied.body).not.toContain("SECRET");
    }
  });

  it("collab: unrestricted mode still reads any group including empty ones", async () => {
    const w = makeWorld(); const h = routerFor(w, "none");
    expect((await callApi(h, "/api/collab/grp_b")).status).toBe(200);
    expect((await callApi(h, "/api/collab/grp_mixed")).status).toBe(200);
    const missing = await callApi(h, "/api/collab/grp_missing");
    expect(missing.status).toBe(200); expect(parse(missing.body).entries).toEqual([]);
  });

  it("feedback: A-only aggregation excludes B records and explicit foreign taskIds cannot bypass", async () => {
    const w = makeWorld(); const h = routerFor(w, "aOnly");
    const agg = await callApi(h, "/api/feedback/draft");
    expect(agg.status).toBe(200); expect(parse(agg.body).summary.analyzedTasks).toBe(3);
    const foreign = await callApi(h, "/api/feedback/draft?taskId=tsk_wsB_1");
    expect(foreign.status).toBe(403); expect(errCodeOf(foreign.body)).toBe("forbidden_workspace");
    const mixed = await callApi(h, "/api/feedback/draft?taskId=tsk_wsA_1,tsk_wsB_1");
    expect(mixed.status).toBe(200); expect(parse(mixed.body).summary.analyzedTasks).toBe(1);
    const badWs = await callApi(h, `/api/feedback/draft?ws=${w.wsBId}`);
    expect(badWs.status).toBe(403); expect(errCodeOf(badWs.body)).toBe("forbidden_workspace");
    const goodWs = await callApi(h, `/api/feedback/draft?ws=${w.wsAId}`);
    expect(goodWs.status).toBe(200); expect(parse(goodWs.body).summary.analyzedTasks).toBe(3);
  });

  it("feedback: unrestricted aggregates normally; recordFilter runs BEFORE taskIds matching (fail closed)", () => {
    const w = makeWorld(); const h = routerFor(w, "none");
    return callApi(h, "/api/feedback/draft").then((agg) => {
      expect(agg.status).toBe(200); expect(parse(agg.body).summary.analyzedTasks).toBe(5);
      const direct = buildFeedbackDraft({ runLogs: w.store, taskIds: ["tsk_wsB_1"], recordFilter: (r) => r.cwd === w.wsA });
      expect(direct.summary.analyzedTasks).toBe(0);
      const throwing = buildFeedbackDraft({ runLogs: w.store, recordFilter: () => { throw new Error("boom"); } });
      expect(throwing.summary.analyzedTasks).toBe(0);
      const allowed = buildFeedbackDraft({ runLogs: w.store, taskIds: ["tsk_wsB_1"], recordFilter: (r) => r.cwd === w.wsB });
      expect(allowed.summary.analyzedTasks).toBe(1);
    });
  });
});

describe("R03: explicit workspace authorization fails closed", () => {
  function brokenAuthorizer(w: World, kind: "empty" | "throwing" | "malformed"): any {
    const both = new WorkspaceAuthorizer([w.wsA, w.wsB]);
    const base = {
      workspaceIdForPath: (c: string) => both.workspaceIdForPath(c),
      workspaceIdForCwd: (c: string) => both.workspaceIdForCwd(c),
      rootForWorkspaceId: (id: string) => both.rootForWorkspaceId(id),
      verifyRecordCwd: (r: any) => both.verifyRecordCwd(r),
      isAuthorized: (c: string) => both.isAuthorized(c),
    };
    if (kind === "empty") return { ...base, workspaceIds: () => [], listWorkspaces: () => [] };
    if (kind === "throwing") return { ...base, workspaceIds: () => { throw new Error("boom"); } };
    return { ...base, workspaceIds: () => "ws_nope" as never };
  }
  function buildWith(w: World, authorizer: any): any {
    const liveFor = (instanceId: string, task: any): any => ({
      instanceId, pid: 4242, pidStartTime: null, pidReuse: "unknown", alive: true, liveness: "alive", stale: false,
      updatedAt: NOW - 1000, ageMs: 1000, runtime: null,
      tasks: [{ taskId: task.taskId, role: task.role, baseRole: task.baseRole, modelUsed: task.modelUsed, status: "running", phase: "running", startedAt: NOW - 5000, execStartedAt: NOW - 4900, lastEventAt: NOW - 1000, toolCount: 1, cwd: task.cwd, stale: false }],
    });
    const leases = [
      { taskId: "tsk_wsA_1", lockRoot: w.wsA, ownerPid: 1, ownerInstanceId: "inst-a", acquiredAt: NOW - 2000, reconciling: false, stale: false, writeScope: ["src/**"] },
      { taskId: "tsk_wsB_1", lockRoot: w.wsB, ownerPid: 1, ownerInstanceId: "inst-b", acquiredAt: NOW - 2000, reconciling: false, stale: false, writeScope: ["src/**"] },
    ];
    return buildSnapshot({
      dataDir: w.dataDir, authorizer, indexReader: w.records, nowMs: NOW, seq: 9, explicitWorkspace: true,
      liveSnapshots: [liveFor("inst-a", w.records[0]), liveFor("inst-b", w.records[3])] as never, leases: leases as never,
    }) as unknown as any;
  }
  function expectEmptySnapshot(snap: any): void {
    expect(snap.tasks).toEqual([]); expect(snap.taskSummaries).toEqual([]); expect(snap.liveTasks).toEqual([]);
    expect(snap.leases).toEqual([]); expect(snap.attention).toEqual([]); expect(snap.attentionItems ?? snap.attention).toEqual([]);
    expect(snap.workspaces).toEqual([]);
    expect((snap.instances as any[]).flatMap((i) => i.tasks)).toEqual([]);
    expect((snap.instances as any[]).every((i) => i.taskCount === 0)).toBe(true);
    expect(snap.counts.totalTasks).toBe(0); expect(snap.counts.liveTasks).toBe(0); expect(snap.counts.leases).toBe(0);
    expect(snap.counts.workspaces).toBe(0); expect(snap.counts.attention).toBe(0);
    expect(JSON.stringify(snap)).not.toContain("tsk_wsA"); expect(JSON.stringify(snap)).not.toContain("tsk_wsB");
  }
  function routerWith(w: World, authorizer: any): any {
    return createControlCenterRouter({ dataDir: w.dataDir, authorizer, records: w.records, getSnapshot: async () => w.snapshotAll } as never);
  }

  it("R03 explicit authorizer returns []: buildSnapshot and router fail closed everywhere", async () => {
    const w = makeWorld(); const auth = brokenAuthorizer(w, "empty");
    expectEmptySnapshot(buildWith(w, auth));
    const h = routerWith(w, auth);
    const snapR = await callApi(h, "/api/snapshot");
    expect(snapR.status).toBe(200); expectEmptySnapshot(parse(snapR.body));
    for (const id of ["tsk_wsA_1", "tsk_wsB_1"]) {
      const denied = await callApi(h, `/api/tasks/${id}`);
      expect(denied.status, id).toBe(403); expect(errCodeOf(denied.body)).toBe("forbidden_workspace");
    }
    const collab = await callApi(h, "/api/collab/grp_a");
    expect(collab.status).toBe(403); expect(collab.body).not.toContain("SECRET");
    expect((await callApi(h, "/api/feedback/draft?taskId=tsk_wsA_1")).status).toBe(403);
    const agg = await callApi(h, "/api/feedback/draft");
    expect(agg.status).toBe(200); expect(parse(agg.body).summary.analyzedTasks).toBe(0);
    expect((await callApi(h, `/api/export?format=json&ws=${w.wsAId}`)).status).toBe(403);
    const exp = await callApi(h, "/api/export?format=json&scope=all");
    expect(exp.status).toBe(200); expect(parse(exp.body).tasks).toEqual([]); expect(exp.body).not.toContain("tsk_ws");
    expect((await callApi(h, `/api/config?ws=${w.wsAId}`)).status).toBe(403);
    expect((await callApi(h, `/api/performance?ws=${w.wsAId}`)).status).toBe(403);
    const leases = parse((await callApi(h, "/api/leases")).body);
    expect(leases.leases).toEqual([]); expect(leases.count).toBe(0);
  });

  it("R03 explicit authorizer throwing/malformed enumeration fails closed (buildSnapshot, snapshot, tasks, export, collab, feedback)", async () => {
    const w = makeWorld();
    for (const kind of ["throwing", "malformed"] as const) {
      const auth = brokenAuthorizer(w, kind);
      expectEmptySnapshot(buildWith(w, auth));
      const h = routerWith(w, auth);
      const snapR = await callApi(h, "/api/snapshot");
      expect(snapR.status, kind).toBe(200); expectEmptySnapshot(parse(snapR.body));
      expect((await callApi(h, "/api/tasks/tsk_wsA_1")).status, kind).toBe(403);
      expect((await callApi(h, `/api/export?format=json&ws=${w.wsAId}`)).status, kind).toBe(403);
      expect((await callApi(h, "/api/collab/grp_a")).status, kind).toBe(403);
      expect((await callApi(h, "/api/feedback/draft?taskId=tsk_wsA_1")).status, kind).toBe(403);
      expect((await callApi(h, `/api/config?ws=${w.wsAId}`)).status, kind).toBe(403);
    }
  });

  it("R03 explicit A-only: B excluded from snapshot/nested/export/collab/feedback and foreign ?ws=B is 403", async () => {
    const w = makeWorld();
    const h = createControlCenterRouter({
      dataDir: w.dataDir, workspaceRoots: [w.wsA], records: w.records, getSnapshot: async () => w.snapshotAll,
    } as never);
    const snapR = await callApi(h, "/api/snapshot");
    expect(snapR.status).toBe(200);
    const snap = parse(snapR.body);
    expect(taskIdsOf(snap)).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3"]);
    expect(snap.liveTasks.map((t: any) => t.taskId)).toEqual(["tsk_wsA_1"]);
    expect(snap.leases.map((l: any) => l.taskId)).toEqual(["tsk_wsA_1"]);
    expect(snap.workspaces.map((x: any) => x.workspaceId)).toEqual([w.wsAId]);
    expect(snap.instances.find((i: any) => i.instanceId === "inst-b")?.tasks).toEqual([]);
    expect(snap.instances.find((i: any) => i.instanceId === "inst-b")?.taskCount).toBe(0);
    expect(snap.counts).toMatchObject({ totalTasks: 3, liveTasks: 1, leases: 1, workspaces: 1 });
    expect(snapR.body).not.toContain("tsk_wsB");
    expect((await callApi(h, "/api/tasks/tsk_wsB_1")).status).toBe(403);
    expect((await callApi(h, `/api/tasks/tsk_wsA_1?ws=${w.wsBId}`)).status).toBe(403);
    expect((await callApi(h, "/api/tasks/tsk_wsA_1")).status).toBe(200);
    expect((await callApi(h, "/api/collab/grp_b")).status).toBe(403);
    expect((await callApi(h, "/api/collab/grp_a")).status).toBe(200);
    expect((await callApi(h, `/api/feedback/draft?ws=${w.wsBId}`)).status).toBe(403);
    expect((await callApi(h, "/api/feedback/draft?taskId=tsk_wsB_1")).status).toBe(403);
    expect(parse((await callApi(h, "/api/feedback/draft")).body).summary.analyzedTasks).toBe(3);
    expect((await callApi(h, `/api/export?format=json&scope=all&ws=${w.wsBId}`)).status).toBe(403);
    expect(taskIdsOf(parse((await callApi(h, "/api/export?format=json&scope=all")).body))).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3"]);
    expect((await callApi(h, `/api/config?ws=${w.wsBId}`)).status).toBe(403);
    expect((await callApi(h, `/api/performance?ws=${w.wsBId}`)).status).toBe(403);
  });

  it("R03 unrestricted mode: shared-data aggregation of A and B remains fully functional", async () => {
    const w = makeWorld(); const h = routerFor(w, "none");
    const snap = parse((await callApi(h, "/api/snapshot")).body);
    expect(taskIdsOf(snap)).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3", "tsk_wsB_1", "tsk_wsB_2"]);
    expect(snap.workspaces.map((x: any) => x.workspaceId).sort()).toEqual([w.wsAId, w.wsBId].sort());
    expect((await callApi(h, "/api/tasks/tsk_wsB_1")).status).toBe(200);
    expect((await callApi(h, "/api/collab/grp_b")).status).toBe(200);
    expect(parse((await callApi(h, "/api/feedback/draft")).body).summary.analyzedTasks).toBe(5);
    expect((await callApi(h, `/api/export?format=json&scope=filtered&ws=${w.wsBId}`)).status).toBe(200);
    const direct = buildSnapshot({ dataDir: w.dataDir, indexReader: w.records, nowMs: NOW }) as unknown as any;
    expect(direct.tasks.map((t: any) => t.taskId).sort()).toEqual(["tsk_wsA_1", "tsk_wsA_2", "tsk_wsA_3", "tsk_wsB_1", "tsk_wsB_2"]);
  });
});

function setupRunner(opts: { failUnarchive?: boolean } = {}): { runner: TaskRunner; cwd: string; runLogs: RunLogStore } {
  const dataDir = tmp("aom-f09-data-"); const cwd = tmp("aom-f09-cwd-");
  let createCount = 0; let promptCount = 0;
  const messagesBySession = new Map<string, unknown[]>();
  const modelsList: ModelInfo[] = [{
    id: "opencode-go/beam-contributor", providerID: "opencode-go", modelID: "beam-contributor", name: "Beam",
    isFree: false, contextLimit: 100_000, supportsTools: true, variants: ["high", "xhigh", "max"],
  }];
  const client = {
    listModels: vi.fn(async () => modelsList), getDefaultModel: vi.fn(async () => null),
    listAgents: vi.fn(async () => []), listSkills: vi.fn(async () => []),
    createSession: vi.fn(async () => { createCount++; const id = `ses_run_${createCount}`; messagesBySession.set(id, []); return { id }; }),
    putSessionInstruction: vi.fn(async () => undefined),
    promptSession: vi.fn(async (sid: string) => {
      promptCount++; const list = messagesBySession.get(sid) ?? [];
      list.push({ role: "assistant", id: `msg_a_${promptCount}`, tokens: { input: 1000, output: 200, cache: { read: 0, write: 0 } }, content: [{ type: "text", text: `Turn ${promptCount} output` }] });
      messagesBySession.set(sid, list);
    }),
    waitSession: vi.fn(async () => undefined), listActiveSessions: vi.fn(async () => []),
    getSessionContext: vi.fn(async (sid: string) => [...(messagesBySession.get(sid) ?? [])]), getSessionDiff: vi.fn(async () => []),
    updateSession: vi.fn(async (_sid: string, patch: { archived?: boolean }) => {
      if (patch.archived === false && opts.failUnarchive) throw new OpenCodeHttpError(404, "Session not found", "not found");
    }),
    interruptSession: vi.fn(async () => ({ interrupted: true })), subscribeEvents: vi.fn(() => () => undefined),
    waitEventStreamReady: vi.fn(async () => true), close: vi.fn(),
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
  const runLogs = new RunLogStore(dataDir);
  const runner = new TaskRunner({ dataDir, getClient: () => Promise.resolve(client), models, cooldowns, runLogs });
  return { runner, cwd, runLogs };
}

describe("F09: genuine sessionReused persisted and projected (never inferred)", () => {
  it("initial execution persists sessionReused=false", async () => {
    const { runner, cwd, runLogs } = setupRunner();
    const first = await runner.runSync({ role: "explorer", prompt: "First look", cwd }, { mcpRoots: [cwd] });
    expect(first.status).toBe("completed");
    const rec = runLogs.getTaskRecord(first.taskId);
    expect(rec?.sessionReused).toBe(false); expect(rec?.turnGeneration).toBe(1);
  });

  it("genuine same-session resume persists sessionReused=true", async () => {
    const { runner, cwd, runLogs } = setupRunner();
    const first = await runner.runSync({ role: "explorer", prompt: "First look", cwd }, { mcpRoots: [cwd] });
    const steered = await runner.steerTask(first.taskId, "Follow-up check", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(true); expect(steered.rotatedSession).toBeUndefined();
    expect(steered.sessionId).toBe(first.sessionId);
    await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    const rec = runLogs.getTaskRecord(first.taskId);
    expect(rec?.sessionReused).toBe(true); expect(rec?.turnGeneration).toBeGreaterThan(1);
  });

  it("rotated session persists sessionReused=false even though turnGeneration rose", async () => {
    const { runner, cwd, runLogs } = setupRunner({ failUnarchive: true });
    const first = await runner.runSync({ role: "explorer", prompt: "First look", cwd }, { mcpRoots: [cwd] });
    const steered = await runner.steerTask(first.taskId, "Continue", "steer", undefined, [cwd]);
    expect(steered.sessionReused).toBe(false); expect(steered.rotatedSession).toBe(true);
    expect(steered.sessionId).not.toBe(first.sessionId);
    await runner.waitTasks([first.taskId], { mode: "all", timeoutMs: 10_000 });
    const rec = runLogs.getTaskRecord(first.taskId);
    expect(rec?.sessionReused).toBe(false); expect(rec?.turnGeneration).toBeGreaterThan(1);
  });

  it("snapshot projects only genuine sessionReused; legacy turnGeneration=1002 stays undefined", () => {
    const ws = tmp("aom-f09-ws-");
    const srec = (o: Record<string, unknown>): any => ({
      role: "explorer", baseRole: "explorer", cwd: ws, lockRoot: ws, modelUsed: "mock/m1", status: "completed",
      startedAt: NOW - 5000, updatedAt: NOW - 4000, durationMs: 1000, toolCount: 1,
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 }, costUsd: 0,
      filesChanged: [], summaryExcerpt: "x", logPath: "runs/x.jsonl", ...o,
    });
    const records = [
      srec({ taskId: "tsk_legacy", turnGeneration: 1002 }),
      srec({ taskId: "tsk_genuine", turnGeneration: 2, sessionReused: true }),
      srec({ taskId: "tsk_rotated", turnGeneration: 2, sessionReused: false }),
      srec({ taskId: "tsk_initial", turnGeneration: 1, sessionReused: false }),
    ];
    const snap = buildSnapshot({ dataDir: tmp("aom-f09-empty-"), indexReader: records as never, nowMs: NOW }) as unknown as any;
    const byId = new Map<string, any>((snap.tasks as any[]).map((t) => [t.taskId, t]));
    expect(byId.get("tsk_genuine")?.sessionReused).toBe(true);
    expect(byId.get("tsk_rotated")?.sessionReused).toBe(false);
    expect(byId.get("tsk_initial")?.sessionReused).toBe(false);
    expect(byId.get("tsk_legacy")?.sessionReused).toBeUndefined();
    expect("sessionReused" in (byId.get("tsk_legacy") ?? {})).toBe(false);
  });

  it("persisted-record round-trip preserves genuine sessionReused and leaves legacy unknown", () => {
    const ws = tmp("aom-f09-ws2-");
    const managed: any = {
      taskId: "tsk_x", sessionId: "ses_x", role: "explorer", baseRole: "explorer", cwd: ws, lockRoot: ws,
      writeScopeRecorded: false, modelUsed: "mock/m1", status: "completed", phase: "completed",
      turnGeneration: 2, sessionReused: true, startedAt: NOW, lastEventAt: NOW, toolCount: 0,
      confirmedTouchedPaths: new Set(), recentBreadcrumbs: [], abortController: new AbortController(),
      promise: Promise.resolve(undefined),
    };
    const state: any = { instanceId: "inst-test", runLogs: { getLogPath: (id: string) => `runs/${id}.jsonl` } };
    const genuine = buildPersistedRecord(state, managed, undefined, ws);
    expect(genuine.sessionReused).toBe(true);
    const legacy = buildPersistedRecord(state, { ...managed, sessionReused: undefined }, undefined, ws);
    expect("sessionReused" in legacy).toBe(false);
    expect(buildManagedTask(genuine, "explorer", "completed", undefined, false, {} as never).sessionReused).toBe(true);
    expect(buildManagedTask(legacy, "explorer", "completed", undefined, false, {} as never).sessionReused).toBeUndefined();
  });
});
