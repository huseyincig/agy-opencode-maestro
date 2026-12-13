import path from "node:path";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { PLUGIN_VERSION } from "../version.js";
import { resolveCanonicalPath } from "../security.js";
import {
  ApiError, WorkspaceAuthorizer, assertNoForbiddenSecrets, buildApiErrorEnvelope,
  buildWorkspaceId, projectResponse,
} from "./security/project.js";
import { LogTooLargeError } from "./readers/logs.js";
import { createIndexReader } from "./readers/index-file.js";
import { createConfigAndDoctorReader } from "./readers/config.js";
import { buildSnapshot } from "./snapshot/build.js";
import { readActiveLeases } from "./readers/locks.js";
import { NativeSessionResolver } from "./native/resolve.js";

// Shared helpers: HTTP projection, query parsing, duck-typed collaborators,
// and the router context (snapshot/authorizer/native/capabilities resolution).

export type AnyRecord = Record<string, any>;
export function isRecord(v: unknown): v is AnyRecord { return Boolean(v) && typeof v === "object" && !Array.isArray(v); }
export function firstDefined<T>(...vs: T[]): T | undefined { return vs.find((v) => v !== undefined && v !== null); }
export function normalizeKey(k: string): string { return k.toLowerCase().replace(/[-_.\s]/g, ""); }
export function finiteOrNull(v: unknown): number | null { return typeof v === "number" && Number.isFinite(v) ? v : null; }

function sendBody(res: ServerResponse, status: number, ct: string, body: string | Buffer): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  if (!res.headersSent) {
    res.setHeader("Content-Type", ct); res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body));
  }
  res.end(body);
}
export function sendJson(res: ServerResponse, s: number, p: unknown): void { sendBody(res, s, "application/json; charset=utf-8", JSON.stringify(p)); }
export function sendText(res: ServerResponse, s: number, ct: string, b: string | Buffer): void { sendBody(res, s, ct, b); }
export function sendApiError(res: ServerResponse, err: unknown): void {
  if (res.writableEnded) return;
  if (err instanceof ApiError) sendJson(res, err.status, buildApiErrorEnvelope(err.code, err.message, err.retryable));
  else sendJson(res, 500, buildApiErrorEnvelope("internal", "Internal error"));
}
/** T4 tripwire always runs; a supplied Zod schema also parses via projectResponse. */
export function sendProjectedJson(res: ServerResponse, payload: unknown, schema?: z.ZodTypeAny): void {
  const projected = schema ? projectResponse(schema, payload) : payload;
  assertNoForbiddenSecrets(projected);
  sendJson(res, 200, projected);
}
export function projectedLoose<T extends z.ZodRawShape>(shape: T): z.ZodTypeAny { return z.object(shape).passthrough(); }
export function stripKeysDeep(value: unknown, drop: ReadonlySet<string>, seen = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((i) => stripKeysDeep(i, drop, seen));
    const out: AnyRecord = {};
    for (const [k, c] of Object.entries(value as AnyRecord)) if (!drop.has(normalizeKey(k))) out[k] = stripKeysDeep(c, drop, seen);
    return out;
  } finally { seen.delete(value); }
}
export function queryValue(url: URL, name: string): string | undefined { const v = url.searchParams.get(name); return v === null ? undefined : v; }
export function isOptIn(v: string | undefined): boolean { return v === "1" || v === "true"; }
export function parseIntQuery(url: URL, name: string): number | undefined {
  const raw = queryValue(url, name); if (raw === undefined || raw.trim() === "") return undefined;
  const p = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(p)) throw new ApiError("validation", `Invalid ${name} parameter`);
  return p;
}
export function parseRangeMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v === "all" || v === "full") return undefined;
  if (/^\d+$/.test(v)) return Number.parseInt(v, 10);
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|w)$/.exec(v);
  if (!m) throw new ApiError("validation", "Invalid range parameter");
  const mult = (m[2] as string) === "ms" ? 1 : (m[2] as string).startsWith("s") ? 1e3 : (m[2] as string).startsWith("m") ? 6e4 : (m[2] as string).startsWith("h") ? 36e5 : (m[2] as string) === "w" ? 6048e5 : 864e5;
  return Math.round(Number.parseFloat(m[1] as string) * mult);
}
export function parseTypes(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const t = raw.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);
  return t.length > 0 ? t : undefined;
}
export function findMethod(obj: unknown, names: readonly string[]): ((...a: any[]) => any) | null {
  if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return null;
  for (const n of names) { const fn = (obj as AnyRecord)[n]; if (typeof fn === "function") return fn.bind(obj as AnyRecord); }
  return null;
}
export async function callFirstMethod(obj: unknown, names: readonly string[], args: unknown[] = []): Promise<unknown> {
  const fn = findMethod(obj, names); return fn ? fn(...args) : undefined;
}
export async function callFirstDefinedFn(cands: readonly unknown[], names: readonly string[], args: unknown[] = []): Promise<{ found: boolean; value: unknown }> {
  for (const c of cands) {
    if (typeof c === "function") return { found: true, value: await (c as (...a: unknown[]) => unknown)(...args) };
    const fn = c ? findMethod(c, names) : null;
    if (fn) return { found: true, value: await fn(...args) };
  }
  return { found: false, value: undefined };
}
export function decodeSegment(s: string): string {
  try { return decodeURIComponent(s); } catch { throw new ApiError("validation", "Invalid URL encoding"); }
}
export function buildTaskHints(taskId: string) {
  const id = JSON.stringify(taskId);
  const steer = `aom_steer_task({ taskId: ${id}, message: "<your message>" })`;
  const cancel = `aom_cancel_task({ taskId: ${id} })`;
  return {
    steer, cancel, mcpSteer: steer, mcpCancel: cancel,
    antigravitySteer: `In Antigravity, call aom_steer_task with taskId ${id} to steer or answer this task.`,
    antigravityCancel: `In Antigravity, call aom_cancel_task with taskId ${id} to cancel this task.`,
  };
}
export function normalizeNativeResult(raw: unknown, sessionId: string): AnyRecord {
  if (isRecord(raw) && ("data" in raw || "source" in raw || "tier" in raw)) {
    return { ...raw, sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId };
  }
  return { source: "disk", tier: 3, sessionId, data: raw ?? null, degraded: true };
}
/** G08: window.limit <= 0 (or a non-finite ratio) yields usageRatio null, never Infinity/NaN. */
export function applyUsageLimitGuard(p: unknown): unknown {
  if (!isRecord(p)) return p;
  const limit = finiteOrNull(p.windowLimit) ?? (isRecord(p.window) ? finiteOrNull(p.window.limit) : null);
  const bad = typeof p.usageRatio === "number" && !Number.isFinite(p.usageRatio);
  return (limit !== null && limit <= 0) || bad ? { ...p, usageRatio: null } : p;
}
export function pickObject(deps: AnyRecord, names: string[]): unknown {
  for (const n of names) if (deps[n] !== undefined && deps[n] !== null) return deps[n];
  return undefined;
}
export function errorAsApi(err: unknown): ApiError {
  return err instanceof LogTooLargeError || err instanceof ApiError ? err : new ApiError("internal", "Internal error");
}

// ---------------------------------------------------------------------------
// Router context: collaborator resolution + workspace authorization
// ---------------------------------------------------------------------------
export interface TaskContext { record: AnyRecord | null; summary: AnyRecord | null; live: AnyRecord | null; workspaceId: string | null }
export interface RouterContext {
  deps: AnyRecord; now: () => number; dataDir?: string; runsDir?: string;
  effectiveAuthorizer: AnyRecord; isExplicitAuth: boolean;
  authorizerFn: (name: string) => ((...a: any[]) => any) | null;
  workspaceIdForRecord: (r: AnyRecord | null) => string | null;
  assertWorkspaceAllowed: (r: AnyRecord | null, s: AnyRecord | null, ws?: string) => string | null;
  derivedWorkspaceId: (c: unknown) => string | null;
  getSnapshot: () => Promise<AnyRecord>; getSnapshotSafe: () => Promise<AnyRecord | null>;
  getPersistedRecord: (id: string) => Promise<AnyRecord | null>;
  readIndexRecords: () => Promise<AnyRecord[]>;
  resolveTaskContext: (id: string, ws?: string) => Promise<TaskContext>;
  assertSessionAuthorized: (sessionId: string) => Promise<void>;
  filterSnapshot: (snapshot: AnyRecord) => AnyRecord;
  allowedWorkspaceIds: () => string[] | null;
  isAllowedWorkspaceId: (workspaceId: string | null | undefined) => boolean;
  getNativeResolver: () => AnyRecord | null; getConfigReader: () => AnyRecord | null;
  getWatcher: () => any; getCapabilitiesPayload: () => Promise<AnyRecord>;
}

export function createRouterContext(deps: AnyRecord): RouterContext {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const dataDir: string | undefined = typeof deps.dataDir === "string" ? deps.dataDir : undefined;
  const runsDir = dataDir ? path.join(dataDir, "runs") : undefined;
  const explicitRoots = firstDefined(deps.workspaceRoots, deps.workspaces, deps.workspacePaths, deps.roots) as string[] | undefined;
  const authorizerObj = pickObject(deps, ["authorizer", "workspaceAuthorizer", "workspaceAuth", "authz"]) as AnyRecord | undefined;
  const explicitAuthorizer: AnyRecord | null = explicitRoots ? (new WorkspaceAuthorizer(explicitRoots) as unknown as AnyRecord) : authorizerObj ?? null;
  const isExplicitAuth = explicitAuthorizer !== null || explicitRoots !== undefined;

  let indexReaderLazy: ReturnType<typeof createIndexReader> | null = null;
  const getIndexReader = (): AnyRecord | null => {
    if (deps.indexReader) return deps.indexReader as AnyRecord;
    if (!dataDir) return null;
    indexReaderLazy ??= createIndexReader(dataDir);
    return indexReaderLazy as unknown as AnyRecord;
  };
  const readIndexRecords = async (): Promise<AnyRecord[]> => {
    const reader = getIndexReader();
    if (reader) {
      const via = await callFirstDefinedFn([reader], ["readRecords", "getRecords", "read", "getIndex"], []);
      if (Array.isArray(via.value)) {
        const first = via.value[0] as AnyRecord | undefined;
        return first && Array.isArray(first.records) ? first.records : (via.value as AnyRecord[]);
      }
    }
    return Array.isArray(deps.records) ? (deps.records as AnyRecord[]) : [];
  };
  const derivedWorkspaceId = (candidate: unknown): string | null => {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    try { return buildWorkspaceId(resolveCanonicalPath(candidate)); } catch { return null; }
  };
  const derivedAuthorizer: AnyRecord = {
    workspaceIdForPath: (c: string) => derivedWorkspaceId(c),
    workspaceIdForCwd: (c: string) => derivedWorkspaceId(c),
    workspaceIds: () => [], listWorkspaces: () => [], rootForWorkspaceId: () => null,
    isAuthorized: (c: string) => derivedWorkspaceId(c) !== null,
    verifyRecordCwd: (record: AnyRecord) => {
      const cand = typeof record.cwd === "string" && record.cwd ? record.cwd : typeof record.lockRoot === "string" ? record.lockRoot : null;
      if (!cand) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
      return { workspaceId: derivedWorkspaceId(cand), cwd: resolveCanonicalPath(cand) };
    },
  };
  const effectiveAuthorizer: AnyRecord = explicitAuthorizer ?? derivedAuthorizer;
  const authorizerFn = (name: string) => { const fn = effectiveAuthorizer?.[name]; return typeof fn === "function" ? fn.bind(effectiveAuthorizer) : null; };
  const recordCandidate = (r: AnyRecord | null): string | null => !r ? null : typeof r.cwd === "string" && r.cwd ? r.cwd : typeof r.lockRoot === "string" ? r.lockRoot : null;
  const workspaceIdForRecord = (record: AnyRecord | null): string | null => {
    const cand = recordCandidate(record); if (!cand) return null;
    const fn = authorizerFn("workspaceIdForPath") ?? authorizerFn("workspaceIdForCwd");
    try { return fn ? (fn(cand) as string | null) : derivedWorkspaceId(cand); } catch { return null; }
  };
  const assertWorkspaceAllowed = (record: AnyRecord | null, summary: AnyRecord | null, wsQuery?: string): string | null => {
    const summaryWs = typeof summary?.workspaceId === "string" ? summary.workspaceId : null;
    const recordWs = workspaceIdForRecord(record);
    if (wsQuery && ((summaryWs && summaryWs !== wsQuery) || (recordWs && recordWs !== wsQuery))) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
    const cand = recordCandidate(record);
    if (cand) {
      const verify = authorizerFn("verifyRecordCwd");
      if (verify) { try { return (verify(record) as AnyRecord).workspaceId ?? recordWs; } catch (e) { throw errorAsApi(e); } }
      const idFn = authorizerFn("workspaceIdForPath") ?? authorizerFn("workspaceIdForCwd");
      if (idFn) { let id: string | null = null; try { id = idFn(cand) as string | null; } catch { id = null; } if (!id) throw new ApiError("forbidden_workspace", "Workspace is not authorized"); return id; }
      return recordWs;
    }
    const effectiveWs = summaryWs ?? recordWs;
    if (effectiveWs) {
      let ids: string[] | null = null;
      try {
        const idsFn = authorizerFn("workspaceIds"); const listFn = authorizerFn("listWorkspaces");
        if (idsFn) ids = idsFn() as string[]; else if (listFn) ids = (listFn() as AnyRecord[]).map((w) => String(w.workspaceId));
      } catch { ids = null; }
      if (ids && ids.length > 0 && !ids.includes(effectiveWs)) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      if (isExplicitAuth && ids && ids.length === 0) {
        const rootFn = authorizerFn("rootForWorkspaceId");
        if (rootFn) { let root: string | null = null; try { root = rootFn(effectiveWs) as string | null; } catch { root = null; } if (!root) throw new ApiError("forbidden_workspace", "Workspace is not authorized"); }
      }
    }
    return effectiveWs;
  };
  const allowedWorkspaceIds = (): string[] | null => {
    if (!isExplicitAuth) return null;
    try {
      const idsFn = authorizerFn("workspaceIds");
      const listFn = authorizerFn("listWorkspaces");
      const ids = idsFn ? (idsFn() as unknown) : listFn ? (listFn() as AnyRecord[]).map((w) => String(w.workspaceId)) : null;
      if (!Array.isArray(ids)) return null;
      const clean = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
      return clean.length > 0 ? clean : null;
    } catch { return null; }
  };
  const isAllowedWorkspaceId = (workspaceId: string | null | undefined): boolean => {
    if (!isExplicitAuth) return true;
    if (typeof workspaceId !== "string" || !workspaceId) return false;
    const allowed = allowedWorkspaceIds();
    return allowed === null || allowed.includes(workspaceId);
  };
  const filterSnapshot = (snapshot: AnyRecord): AnyRecord => {
    if (!isExplicitAuth || !isRecord(snapshot)) return snapshot;
    const allowed = allowedWorkspaceIds();
    const keep = (ws: unknown): boolean =>
      typeof ws === "string" && ws.length > 0 && (allowed === null || allowed.includes(ws));
    const filterByWs = <T extends AnyRecord>(items: unknown): T[] =>
      Array.isArray(items) ? (items.filter((item) => isRecord(item) && keep(item.workspaceId)) as T[]) : [];
    const tasks = Array.isArray(snapshot.tasks) ? filterByWs<AnyRecord>(snapshot.tasks) : snapshot.tasks;
    const taskSummaries = Array.isArray(snapshot.taskSummaries) ? filterByWs<AnyRecord>(snapshot.taskSummaries) : snapshot.taskSummaries;
    const liveTasks = Array.isArray(snapshot.liveTasks) ? filterByWs<AnyRecord>(snapshot.liveTasks) : snapshot.liveTasks;
    const leases = Array.isArray(snapshot.leases) ? filterByWs<AnyRecord>(snapshot.leases) : snapshot.leases;
    const attentionSrc = Array.isArray(snapshot.attention) ? snapshot.attention
      : Array.isArray(snapshot.attentionItems) ? snapshot.attentionItems : undefined;
    const attention = attentionSrc !== undefined ? filterByWs<AnyRecord>(attentionSrc) : undefined;
    const instances = Array.isArray(snapshot.instances)
      ? snapshot.instances.map((inst: AnyRecord) => {
          const instTasks = Array.isArray(inst.tasks) ? inst.tasks.filter((t: AnyRecord) => isRecord(t) && keep(t.workspaceId)) : inst.tasks;
          return { ...inst, tasks: instTasks, taskCount: Array.isArray(instTasks) ? instTasks.length : inst.taskCount };
        })
      : snapshot.instances;
    const workspaces = Array.isArray(snapshot.workspaces)
      ? snapshot.workspaces.filter((w: AnyRecord) => isRecord(w) && keep(w.workspaceId))
      : snapshot.workspaces;
    const next: AnyRecord = { ...snapshot, tasks, taskSummaries, liveTasks, leases, instances, workspaces };
    if (attention !== undefined) { next.attention = attention; next.attentionItems = attention; }
    if (isRecord(snapshot.counts)) {
      const hotCount = Array.isArray(tasks) ? tasks.filter((t: AnyRecord) => t.storageTier === "hot").length : snapshot.counts.hotCount;
      next.counts = {
        ...snapshot.counts,
        totalTasks: Array.isArray(tasks) ? tasks.length : snapshot.counts.totalTasks,
        liveTasks: Array.isArray(liveTasks) ? liveTasks.length : snapshot.counts.liveTasks,
        leases: Array.isArray(leases) ? leases.length : snapshot.counts.leases,
        workspaces: Array.isArray(workspaces) ? workspaces.length : snapshot.counts.workspaces,
        attention: attention !== undefined ? attention.length : snapshot.counts.attention,
        ...(typeof hotCount === "number" ? { hotCount, coldCount: (Array.isArray(tasks) ? tasks.length : snapshot.counts.totalTasks ?? 0) - hotCount } : {}),
      };
    }
    return next;
  };

  let nativeLazy: AnyRecord | null = null;
  const getNativeResolver = (): AnyRecord | null => {
    const provided = pickObject(deps, ["nativeResolver", "nativeSessionResolver", "resolver", "native", "serviceResolver"]);
    if (provided) return provided as AnyRecord;
    if (!dataDir) return null;
    nativeLazy ??= new NativeSessionResolver({ dataDir }) as unknown as AnyRecord;
    return nativeLazy;
  };
  let readerLazy: ReturnType<typeof createConfigAndDoctorReader> | null = null;
  const getConfigReader = (): AnyRecord | null => {
    const provided = pickObject(deps, ["configReader", "doctorReader", "configDoctorReader"]);
    if (provided) return provided as AnyRecord;
    if (!dataDir) return null;
    readerLazy ??= createConfigAndDoctorReader({
      dataDir,
      resolver: deps.doctorResolver ?? (getNativeResolver() ? { getCapabilities: () => callFirstMethod(getNativeResolver(), ["getCapabilities", "capabilities"], []) } : null),
    } as never);
    return readerLazy as unknown as AnyRecord;
  };
  const getWatcher = (): any => pickObject(deps, ["watcher", "snapshotWatcher", "events", "sse"]);
  const leasesForSnapshot = (): unknown[] => {
    if (Array.isArray(deps.leases)) return deps.leases;
    if (!dataDir) return [];
    try { return readActiveLeases(dataDir) as unknown[]; } catch { return []; }
  };
  const getSnapshot = async (): Promise<AnyRecord> => {
    const via = await callFirstDefinedFn([deps.getSnapshot, deps.currentSnapshot, deps.snapshotFn, deps.getCurrentSnapshot], [], [{ dataDir, authorizer: effectiveAuthorizer, leases: leasesForSnapshot(), explicitWorkspace: isExplicitAuth }]);
    if (via.found && isRecord(via.value)) return filterSnapshot(via.value);
    const watcher = getWatcher();
    if (watcher) {
      const current = findMethod(watcher, ["getSnapshot", "currentSnapshot"]);
      if (current) { const v = current(); if (isRecord(v)) return filterSnapshot(v); }
      const refreshed = await callFirstDefinedFn([watcher], ["refresh", "rebuild"], []);
      if (isRecord(refreshed.value)) return filterSnapshot(refreshed.value);
    }
    const built = await callFirstDefinedFn([deps.buildSnapshot], [], [{ dataDir, authorizer: effectiveAuthorizer, leases: leasesForSnapshot(), explicitWorkspace: isExplicitAuth }]);
    if (built.found && isRecord(built.value)) return filterSnapshot(built.value);
    if (isRecord(deps.snapshot)) return filterSnapshot(deps.snapshot);
    if (!dataDir) throw new ApiError("source_unavailable", "Snapshot source is unavailable", true);
    return filterSnapshot(buildSnapshot({ dataDir, authorizer: effectiveAuthorizer as never, leases: leasesForSnapshot() as never, explicitWorkspace: isExplicitAuth }) as unknown as AnyRecord);
  };
  const getSnapshotSafe = async (): Promise<AnyRecord | null> => { try { return await getSnapshot(); } catch { return null; } };
  const getPersistedRecord = async (taskId: string): Promise<AnyRecord | null> => {
    const via = await callFirstDefinedFn([deps.getTaskRecord, deps.getRecord, deps.findTaskRecord, deps.taskRecord, deps.runLogs, deps.store, deps.runLogStore], ["getTaskRecord", "getRecord", "loadRecord"], [taskId]);
    if (isRecord(via.value)) return via.value;
    const records = await readIndexRecords();
    return records.find((r) => r.taskId === taskId) ?? null;
  };
  const resolveTaskContext = async (taskId: string, wsQuery?: string): Promise<TaskContext> => {
    const record = await getPersistedRecord(taskId);
    const snapshot = await getSnapshotSafe();
    const tasks = snapshot && Array.isArray(snapshot.tasks) ? (snapshot.tasks as AnyRecord[]) : [];
    const summary = tasks.find((t) => t.taskId === taskId)
      ?? (Array.isArray(deps.tasks) ? (deps.tasks as AnyRecord[]).find((t) => t.taskId === taskId) : undefined) ?? null;
    const live = snapshot && Array.isArray(snapshot.liveTasks) ? (snapshot.liveTasks as AnyRecord[]).find((t) => t.taskId === taskId) ?? null : null;
    if (!record && !summary && !live) throw new ApiError("not_found", "Task not found");
    return { record, summary, live, workspaceId: assertWorkspaceAllowed(record, summary, wsQuery) };
  };
  const assertSessionAuthorized = async (sessionId: string): Promise<void> => {
    const via = await callFirstDefinedFn([deps.findTaskBySessionId, deps.getTaskBySessionId, deps.taskForSessionId, deps.findOwningTask], [], [sessionId]);
    let record: AnyRecord | null = null; let summary: AnyRecord | null = null;
    if (isRecord(via.value)) record = via.value;
    else {
      const matches = (r: AnyRecord) => r.sessionId === sessionId
        || (Array.isArray(r.previousSessionIds) && r.previousSessionIds.includes(sessionId))
        || (Array.isArray(r.attempts) && r.attempts.some((a: AnyRecord) => a?.sessionId === sessionId));
      record = (await readIndexRecords()).find(matches) ?? null;
      if (!record) {
        const snap = await getSnapshotSafe();
        const tasks = snap && Array.isArray(snap.tasks) ? (snap.tasks as AnyRecord[]) : [];
        summary = tasks.find(matches) ?? (Array.isArray(deps.tasks) ? (deps.tasks as AnyRecord[]).find(matches) : undefined) ?? null;
      }
    }
    if (record || summary) { assertWorkspaceAllowed(record, summary); return; }
    throw new ApiError("forbidden_workspace", "Session workspace is not authorized");
  };

  let capCache: { at: number; value: AnyRecord } | null = null;
  const getCapabilitiesPayload = async (): Promise<AnyRecord> => {
    const t = now();
    if (capCache && t - capCache.at < 30_000) return structuredClone(capCache.value);
    const resolver = getNativeResolver();
    const rawResult = resolver ? await callFirstDefinedFn([resolver], ["getCapabilities", "capabilities", "getNativeCapabilities"], []) : { found: false, value: undefined };
    const raw: AnyRecord = isRecord(rawResult.value) ? (stripKeysDeep(rawResult.value, new Set(["password", "token", "secret", "apikey", "authorization", "cookie"])) as AnyRecord) : {};
    const tierRaw = firstDefined(raw.resolvedTier, raw.tier, raw.nativeTier);
    const resolvedTier = tierRaw === 1 || tierRaw === 2 || tierRaw === 3 ? tierRaw : 3;
    const tiersRaw = isRecord(raw.tiers) ? raw.tiers : {};
    const registration = isRecord(tiersRaw.tier1) && isRecord(tiersRaw.tier1.registration) ? tiersRaw.tier1.registration : null;
    const opencodeVersion = firstDefined(deps.opencodeVersion, deps.openCodeVersion,
      typeof raw.opencodeVersion === "string" ? raw.opencodeVersion : undefined,
      typeof raw.openCodeVersion === "string" ? raw.openCodeVersion : undefined,
      registration && typeof registration.version === "string" ? registration.version : undefined) ?? null;
    const experimentalRaw = isRecord(raw.experimental) ? raw.experimental : {};
    const payload: AnyRecord = {
      ...raw, version: deps.version ?? PLUGIN_VERSION, pluginVersion: deps.version ?? PLUGIN_VERSION,
      protocolVersion: deps.protocolVersion ?? (typeof raw.protocolVersion === "string" ? raw.protocolVersion : "1"),
      opencodeVersion, openCodeVersion: opencodeVersion, readOnly: true,
      resolvedTier, tier: resolvedTier, nativeTier: resolvedTier,
      source: typeof raw.source === "string" ? raw.source : resolvedTier === 1 ? "service" : resolvedTier === 2 ? "standalone" : "disk",
      experimental: { ...experimentalRaw, contextUsage: typeof experimentalRaw.contextUsage === "boolean" ? experimentalRaw.contextUsage : resolvedTier !== 3 },
      tiers: Object.keys(tiersRaw).length > 0 ? tiersRaw : { tier1: { available: resolvedTier === 1 }, tier2: { available: resolvedTier === 2 }, tier3: { available: true } },
    };
    capCache = { at: t, value: payload };
    return structuredClone(payload);
  };

  return {
    deps, now, dataDir, runsDir, effectiveAuthorizer, isExplicitAuth, authorizerFn,
    workspaceIdForRecord, assertWorkspaceAllowed, derivedWorkspaceId, getSnapshot, getSnapshotSafe,
    getPersistedRecord, readIndexRecords, resolveTaskContext, assertSessionAuthorized,
    filterSnapshot, allowedWorkspaceIds, isAllowedWorkspaceId,
    getNativeResolver, getConfigReader, getWatcher, getCapabilitiesPayload,
  };
}

/** Safe persisted projection (no cwd/logPath/structured secrets) for task detail. */
export function persistedSafeFields(record: AnyRecord | null, summary: AnyRecord | null, wsId: (r: AnyRecord | null) => string | null): AnyRecord {
  if (summary) return summary;
  const rec = record ?? {};
  const omitted = new Set<string>(Array.isArray(rec.tokenPresence?.omitted) ? rec.tokenPresence.omitted : []);
  const f = (n: string) => (omitted.has(n) ? null : finiteOrNull(rec.tokens?.[n]));
  return {
    taskId: rec.taskId ?? null, workspaceId: wsId(rec), role: rec.role ?? null, baseRole: rec.baseRole ?? rec.role ?? null,
    status: rec.status ?? null, modelUsed: rec.actualModelUsed ?? rec.modelUsed ?? null, actualModelUsed: rec.actualModelUsed ?? null,
    startedAt: finiteOrNull(rec.startedAt), executionStartedAt: finiteOrNull(rec.executionStartedAt),
    updatedAt: finiteOrNull(rec.updatedAt), finishedAt: finiteOrNull(rec.finishedAt), durationMs: finiteOrNull(rec.durationMs),
    queueMs: finiteOrNull(rec.queueMs), executionMs: finiteOrNull(rec.executionMs), dependencyWaitMs: finiteOrNull(rec.dependencyWaitMs),
    toolCount: finiteOrNull(rec.toolCount),
    tokens: { input: f("input"), output: f("output"), reasoning: f("reasoning"), cacheRead: f("cacheRead"), cacheWrite: f("cacheWrite"), total: finiteOrNull(rec.tokens?.total) },
    tokenPresence: rec.tokenPresence ?? null, costUsd: finiteOrNull(rec.costUsd), costProvenance: rec.costProvenance ?? "unknown",
    error: rec.error ?? null, errorCategory: rec.errorCategory ?? null, boundaryViolation: rec.boundaryViolation === true,
    needsReconciliation: rec.needsReconciliation === true, pendingQuestion: rec.pendingQuestion ?? null,
    turnGeneration: finiteOrNull(rec.turnGeneration), turnGenerationLegacy: rec.turnGenerationLegacy === true || (finiteOrNull(rec.turnGeneration) ?? 0) >= 1000,
    sessionId: rec.sessionId ?? null, storageTier: rec.storageTier ?? "hot",
    requestedSkills: rec.requestedSkills, skillsInjected: rec.skillsInjected, skillsRecommended: rec.skillsRecommended, skillsUsed: rec.skillsUsed,
    verification: rec.verification ?? null, acceptance: "unobservable", fallbackUsed: rec.fallbackUsed,
    fallbackReason: rec.fallbackReason ?? null, filesChanged: rec.filesChanged ?? [],
    filesChangedCount: Array.isArray(rec.filesChanged) ? rec.filesChanged.length : 0, summaryExcerpt: rec.summaryExcerpt,
    collaborationGroupId: rec.collaborationGroupId ?? null, batchId: rec.batchId ?? null, batchItemId: rec.batchItemId ?? null,
    batchWave: finiteOrNull(rec.batchWave), dependsOnTaskIds: rec.dependsOnTaskIds, handoffFromTaskIds: rec.handoffFromTaskIds,
    previousSessionIds: rec.previousSessionIds, rotationReason: rec.rotationReason ?? null, attempts: rec.attempts, source: "persisted",
  };
}

export function buildTaskDetailPayload(ctx: RouterContext, taskId: string, t: TaskContext): AnyRecord {
  const persisted = persistedSafeFields(t.record, t.summary, ctx.workspaceIdForRecord);
  const src: AnyRecord = t.summary ?? t.record ?? {};
  const hints = buildTaskHints(taskId);
  return {
    taskId, workspaceId: t.workspaceId ?? persisted.workspaceId ?? null,
    task: persisted, summary: persisted, persisted, liveTask: t.live, live: t.live,
    lineage: {
      batchId: src.batchId ?? null, batchItemId: src.batchItemId ?? null, batchWave: src.batchWave ?? null,
      dependsOnTaskIds: src.dependsOnTaskIds ?? [], handoffFromTaskIds: src.handoffFromTaskIds ?? [],
      dependencyWaitMs: src.dependencyWaitMs ?? null, previousSessionIds: src.previousSessionIds ?? [],
      rotationReason: src.rotationReason ?? null, collaborationGroupId: src.collaborationGroupId ?? null,
    },
    attempts: Array.isArray(src.attempts) ? src.attempts : Array.isArray(persisted.attempts) ? persisted.attempts : [],
    tokenPresence: src.tokenPresence ?? persisted.tokenPresence ?? null,
    tokens: src.tokens ?? persisted.tokens ?? null,
    verification: src.verification ?? persisted.verification ?? null,
    sessionId: src.sessionId ?? persisted.sessionId ?? null,
    acceptance: "unobservable", hints, cliHints: hints, steerHint: hints.steer, cancelHint: hints.cancel,
  };
}
