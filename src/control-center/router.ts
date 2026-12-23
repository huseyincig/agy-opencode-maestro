import { z } from "zod";
import { RunLogStore, type PersistedTaskRecord } from "../run-log.js";
import { buildFeedbackDraft, buildPrefilledIssueUrl } from "../feedback.js";
import type { ApiRouteHandler } from "./server.js";
import { ApiError } from "./security/project.js";
import { readTaskLogPage } from "./readers/logs.js";
import { createCollabReader } from "./readers/collab.js";
import { readActiveLeases } from "./readers/locks.js";
import { createWorktreeInspector, inspectEvidenceFreshness } from "./readers/worktrees.js";
import { computePerformanceReport } from "./metrics/aggregate.js";
import { applyExportScopeFilter, buildJsonExport } from "./export/json.js";
import { buildHtmlExport } from "./export/html.js";
import {
  applyUsageLimitGuard, assertCollabGroupAuthorized, assertExportWorkspaceAuthorized, buildTaskDetailPayload,
  callFirstDefinedFn, callFirstMethod, createRouterContext, decodeSegment, findMethod, isOptIn, isRecord,
  makeFeedbackRecordFilter, normalizeNativeResult, parseIntQuery, parseRangeMs, parseTypes, projectedLoose,
  queryValue, sendApiError, sendProjectedJson, sendText, stripKeysDeep, type AnyRecord,
} from "./router-helpers.js";

// Read-only Control Center HTTP router (P03 §5.1): all /api endpoints, SSE via
// the snapshot watcher, workspace-authorized task/native routes, T3 opt-in,
// and redacted export/feedback. No mutation routes are implemented here.

export interface ControlCenterRouterDeps {
  dataDir?: string; version?: string; protocolVersion?: string;
  opencodeVersion?: string | null; openCodeVersion?: string | null; now?: () => number;
  watcher?: unknown; snapshotWatcher?: unknown;
  getSnapshot?: unknown; currentSnapshot?: unknown; buildSnapshot?: unknown; snapshot?: unknown; snapshotFn?: unknown;
  authorizer?: unknown; workspaceAuthorizer?: unknown;
  workspaceRoots?: string[]; workspaces?: string[]; workspacePaths?: string[]; roots?: string[];
  indexReader?: unknown; runLogs?: RunLogStore | AnyRecord; records?: unknown[]; tasks?: unknown[];
  nativeResolver?: unknown; nativeSessionResolver?: unknown; resolver?: unknown;
  configReader?: unknown; doctorReader?: unknown; configDoctorReader?: unknown; doctorResolver?: unknown;
  getDoctor?: unknown; collabReader?: unknown; worktreeInspector?: unknown; logReader?: unknown; readTaskLogPage?: unknown;
  getLeases?: unknown; leases?: unknown;
  computePerformanceReport?: unknown; computePerformance?: unknown; getPerformanceReport?: unknown;
  inspectEvidenceFreshness?: unknown; evidenceFreshness?: unknown;
  buildFeedbackDraft?: unknown; getFeedbackDraft?: unknown; feedbackDraft?: unknown;
  findTaskBySessionId?: unknown; getTaskBySessionId?: unknown; handleEvents?: unknown; handleSse?: unknown;
  [key: string]: any;
}
export type ControlCenterRouterHandler = ApiRouteHandler & {
  handleApi: ApiRouteHandler; handleRequest: ApiRouteHandler; handle: ApiRouteHandler; handler: ApiRouteHandler;
  deps: ControlCenterRouterDeps;
};

const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,128}$/;
const INSTRUCTIONS_DROP = new Set(["instructions"]);
const capabilitiesSchema = projectedLoose({
  readOnly: z.literal(true),
  resolvedTier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});

export function createControlCenterRouter(deps: ControlCenterRouterDeps = {}): ControlCenterRouterHandler {
  const ctx = createRouterContext(deps as AnyRecord);
  const { runsDir, dataDir } = ctx;
  let worktreeInspectorLazy: ReturnType<typeof createWorktreeInspector> | null = null;
  let collabReaderLazy: ReturnType<typeof createCollabReader> | null = null;

  const cleanVersion = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed && trimmed.toLowerCase() !== "unknown" ? trimmed : null;
  };
  const doctorVersion = (raw: unknown): string | null => {
    if (!isRecord(raw)) return null;
    return cleanVersion(raw.opencodeVersion) ?? cleanVersion(raw.openCodeVersion)
      ?? (isRecord(raw.probe) ? cleanVersion(raw.probe.version) : null);
  };
  const withSoftTimeout = async <T>(promise: Promise<T>): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 100);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const resolveFeedbackOpencodeVersion = async (): Promise<string | null> => {
    const direct = cleanVersion(deps.opencodeVersion) ?? cleanVersion(deps.openCodeVersion);
    if (direct) return direct;
    const viaDoctor = await withSoftTimeout(
      callFirstDefinedFn(
        [deps.getDoctor, deps.doctor, ctx.getConfigReader()],
        ["getDoctorSnapshot", "getDoctor", "readDoctor", "doctor"],
        [{ refresh: false }],
      ).then((result) => (result.found ? doctorVersion(result.value) : null)),
    );
    if (viaDoctor) return viaDoctor;
    const native = ctx.getNativeResolver();
    if (native) {
      const viaNative = await withSoftTimeout(
        callFirstMethod(native, ["probeHealth", "getHealth", "health"], [])
          .then((raw) => (isRecord(raw) ? cleanVersion(raw.version) : null)),
      );
      if (viaNative) return viaNative;
    }
    return null;
  };

  const handleEvents = async (req: any, res: any): Promise<void> => {
    const watcher = ctx.getWatcher();
    const countFn = watcher ? findMethod(watcher, ["clientCount", "getClientCount"]) : null;
    let count = 0;
    try { count = countFn ? Number(countFn()) || 0 : 0; } catch { count = 0; }
    const configured = Number(deps.maxSseClients ?? deps.maxClients ?? 8);
    const maxClients = Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : 8;
    if (count >= maxClients) throw new ApiError("rate_limited", "Too many SSE clients", true);
    // Direct handler overrides first, then the watcher shapes:
    // handleSseRequest/connect/handleConnection(req,res), or subscribe(req,res).
    const direct = await callFirstDefinedFn([deps.handleEvents, deps.handleSse, deps.subscribeEvents], ["handleSseRequest", "handleRequest", "connect", "handleConnection", "addClient"], [req, res]);
    let handled = direct.found && (direct.value === true || res.headersSent === true);
    if (!handled && watcher) {
      const sseFn = findMethod(watcher, ["handleSseRequest", "handleRequest", "connect", "handleConnection", "addClient"]);
      if (sseFn) handled = (await sseFn(req, res)) === true || res.headersSent === true;
      else if (typeof watcher.subscribe === "function") handled = (await watcher.subscribe(req, res)) === true || res.headersSent === true;
      else if (typeof watcher === "function") handled = (await watcher(req, res)) !== false || res.headersSent === true;
    }
    if (!handled) throw new ApiError("rate_limited", "Too many SSE clients", true);
  };

  const route = async (req: any, res: any, url: URL, pathname: string): Promise<boolean> => {
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return false;
    const seg = pathname.split("/").filter(Boolean);

    if (pathname === "/api/capabilities") { sendProjectedJson(res, await ctx.getCapabilitiesPayload(), capabilitiesSchema); return true; }
    if (pathname === "/api/snapshot") { sendProjectedJson(res, await ctx.getSnapshot()); return true; }
    if (pathname === "/api/events") { await handleEvents(req, res); return true; }
    if (pathname === "/api/leases") {
      let leases: AnyRecord[];
      const via = await callFirstDefinedFn([deps.getLeases, deps.readLeases], [], []);
      if (Array.isArray(via.value)) leases = via.value as AnyRecord[];
      else if (Array.isArray(deps.leases)) leases = deps.leases as AnyRecord[];
      else {
        const snap = await ctx.getSnapshotSafe();
        leases = snap && Array.isArray(snap.leases) ? (snap.leases as AnyRecord[])
          : dataDir ? (readActiveLeases(dataDir) as unknown as AnyRecord[]) : [];
      }
      const projectedAll = leases.map((lease) => {
        const { lockRoot, cwd: leaseCwd, ...rest } = lease;
        const candidate = typeof lockRoot === "string" ? lockRoot : typeof leaseCwd === "string" ? leaseCwd : null;
        let ws: string | null;
        if (ctx.isExplicitAuth) {
          const idFn = ctx.authorizerFn("workspaceIdForPath") ?? ctx.authorizerFn("workspaceIdForCwd");
          let viaAuthorizer: string | null = null;
          if (candidate && idFn) { try { viaAuthorizer = idFn(candidate) as string | null; } catch { viaAuthorizer = null; } }
          ws = viaAuthorizer ?? (typeof lease.workspaceId === "string" ? lease.workspaceId : null);
        } else {
          ws = typeof lease.workspaceId === "string" ? lease.workspaceId : candidate ? ctx.derivedWorkspaceId(candidate) : null;
        }
        return { ...rest, ...(ws ? { workspaceId: ws } : {}), reconciling: lease.reconciling === true };
      });
      const projected = projectedAll.filter((lease) => ctx.isAllowedWorkspaceId(typeof lease.workspaceId === "string" ? lease.workspaceId : null));
      sendProjectedJson(res, { leases: projected, activeLeases: projected, reconcilingLeases: projected.filter((l) => l.reconciling), count: projected.length, asOf: ctx.now() });
      return true;
    }
    if (pathname === "/api/performance") {
      const snapshot = await ctx.getSnapshot();
      const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
      const filter: AnyRecord = { nowMs: ctx.now() };
      const ws = queryValue(url, "ws");
      if (ws && ctx.isExplicitAuth && !ctx.isAllowedWorkspaceId(ws)) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      if (ws) filter.workspaceId = ws;
      const inst = queryValue(url, "instance"); if (inst) filter.instanceId = inst;
      const rangeMs = parseRangeMs(queryValue(url, "range") ?? queryValue(url, "rangeMs")); if (rangeMs !== undefined) filter.rangeMs = rangeMs;
      const via = await callFirstDefinedFn([deps.computePerformanceReport, deps.computePerformance, deps.getPerformanceReport, deps.performanceReport], [], [tasks, filter]);
      sendProjectedJson(res, via.found ? via.value : computePerformanceReport(tasks as never, filter as never));
      return true;
    }
    if (pathname === "/api/doctor") {
      const refresh = queryValue(url, "refresh") === "1" || queryValue(url, "refresh") === "true";
      const via = await callFirstDefinedFn([deps.getDoctor, deps.doctor, ctx.getConfigReader()], ["getDoctorSnapshot", "getDoctor", "readDoctor", "doctor"], [{ refresh }]);
      if (!via.found) throw new ApiError("source_unavailable", "Doctor source is unavailable", true);
      sendProjectedJson(res, stripKeysDeep(via.value, INSTRUCTIONS_DROP));
      return true;
    }
    if (pathname === "/api/config") {
      const ws = queryValue(url, "ws");
      let cwd: string | undefined;
      if (ws) {
        if (ctx.isExplicitAuth && !ctx.isAllowedWorkspaceId(ws)) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        const rootFn = ctx.authorizerFn("rootForWorkspaceId");
        let root: string | null = null;
        try { root = rootFn ? (rootFn(ws) as string | null) : null; } catch { root = null; }
        if (!root) {
          const found = (await ctx.readIndexRecords()).find((r) => ctx.workspaceIdForRecord(r) === ws);
          const cand = found?.cwd ?? found?.lockRoot; root = typeof cand === "string" ? cand : null;
        }
        if (!root) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        cwd = root;
      }
      const via = await callFirstDefinedFn([deps.getSafeConfig, deps.getConfig, deps.getConfigSnapshot, ctx.getConfigReader()], ["getSafeConfigSnapshot", "getConfigSnapshot", "getSafeConfig", "getConfig"], [cwd]);
      if (!via.found) throw new ApiError("source_unavailable", "Config source is unavailable", true);
      sendProjectedJson(res, stripKeysDeep(via.value, INSTRUCTIONS_DROP));
      return true;
    }
    if (pathname === "/api/feedback/draft") {
      // F07: under explicit restrictions (or an explicit ?ws=) every record is
      // verified against the authorizer BEFORE explicit taskIds matching.
      const wsQuery = queryValue(url, "ws");
      if (wsQuery && ctx.isExplicitAuth && !ctx.isAllowedWorkspaceId(wsQuery)) {
        throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      }
      const recordFilter = makeFeedbackRecordFilter(ctx, wsQuery);
      const taskIds = queryValue(url, "taskId")?.split(",").filter(Boolean);
      if (recordFilter && taskIds && taskIds.length > 0) {
        const requested = (await ctx.readIndexRecords()).filter((r) => taskIds.includes(String(r.taskId)));
        if (requested.length > 0 && requested.every((r) => !recordFilter(r))) {
          throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        }
      }
      const common = {
        runLogs: deps.runLogs ?? (dataDir ? new RunLogStore(dataDir) : undefined), dataDir,
        opencodeVersion: await resolveFeedbackOpencodeVersion(),
        taskIds,
        recordFilter: recordFilter as ((record: PersistedTaskRecord) => boolean) | undefined,
        limit: parseIntQuery(url, "limit"), sinceHours: parseIntQuery(url, "sinceHours"),
        title: queryValue(url, "title"), userNotes: queryValue(url, "userNotes"),
      };
      let draft: AnyRecord;
      const via = await callFirstDefinedFn([deps.buildFeedbackDraft, deps.getFeedbackDraft, deps.feedbackDraft], [], [common]);
      if (via.found && isRecord(via.value)) draft = via.value;
      else if (isRecord(deps.feedbackDraft)) draft = deps.feedbackDraft;
      else if (dataDir) draft = buildFeedbackDraft({ ...common, runLogs: (deps.runLogs as RunLogStore) ?? new RunLogStore(dataDir) }) as unknown as AnyRecord;
      else throw new ApiError("source_unavailable", "Feedback source is unavailable", true);
      const prefilledIssueUrl = typeof draft.title === "string" && Array.isArray(draft.labels) && typeof draft.body === "string"
        ? buildPrefilledIssueUrl(draft.title, draft.labels as string[], draft.body) : draft.prefilledIssueUrl;
      sendProjectedJson(res, { ...draft, prefilledIssueUrl, delivery: "url", method: "prefilled_url" });
      return true;
    }
    if (pathname === "/api/export") {
      const format = (queryValue(url, "format") ?? "json").toLowerCase();
      if (format !== "json" && format !== "html") throw new ApiError("validation", "Invalid export format");
      const includeT2 = isOptIn(queryValue(url, "includeT2"));
      const scope = queryValue(url, "scope") ?? "filtered";
      // F06: authorization boundary first (never widen), then selected-scope
      // filtering unless the user explicitly chose scope=all authorized data.
      const authorized = ctx.filterSnapshot(await ctx.getSnapshot());
      assertExportWorkspaceAuthorized(ctx, authorized, queryValue(url, "ws"));
      const snapshot = scope === "all" ? authorized : applyExportScopeFilter(authorized, {
        ws: queryValue(url, "ws"), instance: queryValue(url, "instance"), range: queryValue(url, "range"),
        q: queryValue(url, "q"), role: queryValue(url, "role"), model: queryValue(url, "model"),
        status: queryValue(url, "status"), batch: queryValue(url, "batch"), skill: queryValue(url, "skill"),
        attemptModel: queryValue(url, "attemptModel"), attemptStatus: queryValue(url, "attemptStatus"),
      });
      const built = format === "html" ? buildHtmlExport(snapshot as never, { scope }) : buildJsonExport(snapshot as never, { scope, includeT2 });
      if (!res.headersSent) {
        res.setHeader("Content-Disposition", `attachment; filename="${built.filename}"`);
        res.setHeader("Content-Type", built.contentType);
      }
      sendText(res, 200, built.contentType, built.body);
      return true;
    }

    if (seg[0] === "api" && seg[1] === "tasks" && seg[2]) {
      const taskId = decodeSegment(seg[2]);
      if (seg.length === 3) { sendProjectedJson(res, buildTaskDetailPayload(ctx, taskId, await ctx.resolveTaskContext(taskId, queryValue(url, "ws")))); return true; }
      if (seg.length === 4 && seg[3] === "logs") {
        await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const opts: AnyRecord = {};
        const cursor = queryValue(url, "cursor"); if (cursor !== undefined) opts.cursor = cursor;
        const tail = queryValue(url, "tail"); if (tail !== undefined) opts.tail = isOptIn(tail);
        const limit = parseIntQuery(url, "limit"); if (limit !== undefined) opts.limit = limit;
        const types = parseTypes(queryValue(url, "types")); if (types) opts.types = types;
        let page: unknown;
        const readerFn = deps.logReader ? findMethod(deps.logReader, ["readTaskLogPage", "readPage", "readLogs", "getLogs", "read"]) : null;
        if (readerFn) page = await readerFn(taskId, opts);
        else if (typeof deps.readTaskLogPage === "function") page = await (deps.readTaskLogPage as any)(runsDir, taskId, opts);
        else if (runsDir) page = readTaskLogPage(runsDir, taskId, opts);
        else throw new ApiError("source_unavailable", "Log source is unavailable", true);
        if (!isRecord(page)) throw new ApiError("source_unavailable", "Log source is unavailable", true);
        sendProjectedJson(res, { ...page, taskId });
        return true;
      }
      if (seg.length === 4 && seg[3] === "worktree") {
        const t = await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const worktreePath = typeof t.record?.worktreePath === "string" ? t.record.worktreePath
          : typeof t.record?.worktreeExecDir === "string" ? t.record.worktreeExecDir
          : typeof t.summary?.worktreePath === "string" ? t.summary.worktreePath : null;
        if (!worktreePath) {
          sendProjectedJson(res, { taskId, worktreePath: null, integrationState: null, dirty: false, changedFiles: [], cached: false, worktreeStatus: { integrationState: null } });
          return true;
        }
        const inspector = (deps.worktreeInspector ?? deps.worktreeReader) as AnyRecord | undefined;
        const refresh = isOptIn(queryValue(url, "refresh"));
        const fn = inspector ? findMethod(inspector, ["inspect", "getStatus", "getWorktreeStatus", "describe", "refresh"]) : null;
        let result: unknown;
        if (fn) { try { result = await fn(taskId, worktreePath, { refresh }); } catch { result = await fn({ taskId, worktreePath, refresh }); } }
        else { worktreeInspectorLazy ??= createWorktreeInspector(); result = await worktreeInspectorLazy.inspect(taskId, worktreePath, { refresh }); }
        if (!isRecord(result)) throw new ApiError("source_unavailable", "Worktree status is unavailable", true);
        sendProjectedJson(res, { ...result, taskId, worktreeStatus: result, cached: result.cached ?? false });
        return true;
      }
      if (seg.length === 5 && seg[3] === "evidence" && seg[4] === "freshness") {
        const t = await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const record: AnyRecord = {
          sourceRevision: t.record?.sourceRevision, fileFingerprints: t.record?.fileFingerprints,
          filesChanged: t.record?.filesChanged ?? t.summary?.filesChanged,
          worktreePath: t.record?.worktreePath, artifactScope: t.record?.artifactScope,
        };
        const cwd = typeof t.record?.cwd === "string" ? t.record.cwd : typeof t.record?.lockRoot === "string" ? t.record.lockRoot : "";
        const fn = typeof deps.inspectEvidenceFreshness === "function" ? deps.inspectEvidenceFreshness
          : typeof deps.evidenceFreshness === "function" ? deps.evidenceFreshness : inspectEvidenceFreshness;
        const result = await (fn as any)(cwd, record);
        if (!isRecord(result)) throw new ApiError("source_unavailable", "Evidence freshness is unavailable", true);
        sendProjectedJson(res, { ...result, taskId });
        return true;
      }
      return false;
    }

    if (seg[0] === "api" && seg[1] === "collab" && seg[2]) {
      const groupId = decodeSegment(seg[2]);
      const reader = (deps.collabReader ?? deps.collaborationReader) as AnyRecord | undefined;
      const fn = reader ? findMethod(reader, ["readGroup", "read", "get", "getGroup", "load"]) : null;
      let result: unknown;
      if (fn) result = await fn(groupId);
      else if (runsDir) { collabReaderLazy ??= createCollabReader(runsDir); result = collabReaderLazy.readGroup(groupId); }
      else throw new ApiError("source_unavailable", "Collaboration source is unavailable", true);
      if (!isRecord(result)) throw new ApiError("source_unavailable", "Collaboration source is unavailable", true);
      // F07: fail closed under explicit restrictions when the group's
      // workspace (entries/members/index records) is not authorized.
      await assertCollabGroupAuthorized(ctx, groupId, result);
      sendProjectedJson(res, result);
      return true;
    }

    if (seg[0] === "api" && seg[1] === "native" && seg[2] === "sessions" && seg[3]) {
      const sessionId = decodeSegment(seg[3]);
      if (!SESSION_ID_RE.test(sessionId)) throw new ApiError("validation", "Invalid sessionId");
      const resolver = ctx.getNativeResolver();
      if (seg.length === 4) {
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        const raw = await callFirstMethod(resolver, ["getSessionInfo", "getNativeSession", "getSession", "fetchSession", "sessionInfo"], [sessionId]);
        sendProjectedJson(res, normalizeNativeResult(raw, sessionId));
        return true;
      }
      const action = seg[4];
      if (seg.length === 5 && (action === "messages" || action === "diff")) {
        if (!isOptIn(queryValue(url, "optInT3"))) throw new ApiError("forbidden_workspace", "Tier-3 content requires optInT3=1");
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        let raw: unknown;
        if (action === "messages") {
          const opts: AnyRecord = {};
          const limit = parseIntQuery(url, "limit"); if (limit !== undefined) opts.limit = limit;
          const order = queryValue(url, "order"); if (order === "asc" || order === "desc") opts.order = order;
          const cursor = queryValue(url, "cursor"); if (cursor) opts.cursor = cursor;
          raw = await callFirstMethod(resolver, ["getSessionMessages", "getNativeSessionMessages", "getMessages", "sessionMessages"], [sessionId, opts]);
        } else raw = await callFirstMethod(resolver, ["getSessionDiff", "getNativeSessionDiff", "getDiff", "sessionDiff"], [sessionId]);
        sendProjectedJson(res, normalizeNativeResult(raw, sessionId));
        return true;
      }
      if (seg.length === 5 && action === "usage") {
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        const raw = await callFirstMethod(resolver, ["getSessionContextUsage", "getContextUsage", "getUsage", "sessionUsage", "usage"], [sessionId]);
        const projected = applyUsageLimitGuard(raw);
        sendProjectedJson(res, isRecord(projected) && !("sessionId" in projected) ? normalizeNativeResult(projected, sessionId) : projected);
        return true;
      }
      return false;
    }
    return false;
  };

  const handler = (async (req: any, res: any, ctxArg?: any): Promise<boolean> => {
    let url: URL;
    try { url = ctxArg?.url instanceof URL ? ctxArg.url : new URL(ctxArg?.url ?? req.url ?? "/", "http://127.0.0.1"); }
    catch { sendApiError(res, new ApiError("validation", "Invalid request URL")); return true; }
    const pathname = typeof ctxArg?.pathname === "string" ? ctxArg.pathname : url.pathname;
    try {
      return await route(req, res, url, pathname);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) sendApiError(res, err);
      else if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
      return true;
    }
  }) as ControlCenterRouterHandler;
  handler.handleApi = handler; handler.handleRequest = handler; handler.handle = handler; handler.handler = handler;
  handler.deps = deps;
  return handler;
}
export default createControlCenterRouter;
