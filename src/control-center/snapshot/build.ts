import fs from "node:fs";
import path from "node:path";
import { redactText, resolveCanonicalPath } from "../../security.js";
import { buildWorkspaceId } from "../security/project.js";
import { createIndexReader, type IndexedRecord } from "../readers/index-file.js";
import { readBatchManifests } from "../readers/batches.js";
import { readLiveSnapshots, type LiveInstanceSnapshot } from "../readers/live-files.js";
import type { LeaseSummary } from "../readers/locks.js";
import { formatCostDisplay } from "../metrics/stats.js";
import type {
  AttentionItem, AttentionKind, ControlCenterSnapshot, SnapshotBatchManifest, SnapshotInstance, SnapshotLease,
  SnapshotLiveTask, SnapshotTaskSummary, SnapshotWorkspace, TokenField, TokenUsageSnapshot, VerificationSnapshot,
} from "./types.js";

// Canonical cross-process snapshot builder: deterministic join of persisted
// index + live files + caller-supplied leases by taskId. Workspaces map to
// opaque ids via the authorizer; raw paths never enter the snapshot.

export interface SnapshotAuthorizer {
  workspaceIdForPath?: (candidate: string) => string | null;
  workspaceIdForCwd?: (candidate: string) => string | null;
  workspaceIds?: () => string[];
  listWorkspaces?: () => Array<{ workspaceId: string }>;
  rootForWorkspaceId?: (workspaceId: string) => string | null;
}
export type IndexReaderLike =
  | { read(): unknown; getIndexBytes?: () => number } | { readRecords(): unknown }
  | readonly unknown[] | (() => unknown) | null | undefined;
export type LiveSnapshotsLike =
  | readonly LiveInstanceSnapshot[] | readonly SnapshotInstance[] | (() => unknown)
  | { read(): unknown } | null | undefined;
export interface BuildSnapshotOptions {
  dataDir: string;
  authorizer?: SnapshotAuthorizer | null;
  explicitWorkspace?: boolean;
  narrowToAuthorizer?: boolean;
  indexReader?: IndexReaderLike;
  liveSnapshots?: LiveSnapshotsLike;
  leases?: readonly LeaseSummary[] | readonly SnapshotLease[] | readonly Record<string, unknown>[] | null;
  nowMs?: number;
  seq?: number;
}

const ATTENTION_PRIORITY: Record<AttentionKind, number> = {
  needs_input: 0, boundary_violation: 1, needsReconciliation: 2, failed: 3, timed_out: 3, verification_failed: 3, stale: 4,
};
const ATTENTION_LABELS: Record<AttentionKind, string> = {
  needs_input: "Needs input", boundary_violation: "Boundary violation",
  needsReconciliation: "Needs reconciliation", failed: "Failed", timed_out: "Timed out",
  verification_failed: "Verification failed", stale: "Stale live task",
};
const ATTENTION_TERMINAL_WINDOW_MS = 24 * 60 * 60 * 1000;
type AnyRecord = Record<string, any>;
const TOKEN_NAMES = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
const SAFE_TASK_ID = /^[A-Za-z0-9._-]{1,100}$/;

function finiteNum(v: unknown): number | null { return typeof v === "number" && Number.isFinite(v) ? v : null; }
function cleanStr(v: unknown, max: number): string | null {
  if (typeof v !== "string" || !v) return null;
  return redactText(v).slice(0, max) || null;
}
function strArray(v: unknown, maxItems: number, maxChars: number): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string").slice(0, maxItems).map((x) => redactText(x).slice(0, maxChars));
}
function safeTouchedPath(raw: string): boolean {
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return false;
  return !raw.split(/[\\/]/).some((segment) => segment === "..");
}
function cleanLiveToolCounts(v: unknown): SnapshotLiveTask["toolCounts"] | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const rec = v as AnyRecord;
  const n = (x: unknown): number => {
    const value = finiteNum(x);
    return value === null ? 0 : Math.max(0, Math.trunc(value));
  };
  const counts = { read: n(rec.read), write: n(rec.write), shell: n(rec.shell), other: n(rec.other) };
  return counts.read + counts.write + counts.shell + counts.other > 0 ? counts : undefined;
}
function cleanTouchedPaths(v: unknown): { touchedFiles?: string[]; safeCount: number } {
  if (!Array.isArray(v)) return { safeCount: 0 };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !safeTouchedPath(trimmed)) continue;
    const cleaned = redactText(trimmed).slice(0, 120);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return {
    ...(out.length > 0 ? { touchedFiles: out.slice(0, 8) } : {}),
    safeCount: out.length,
  };
}
function workspaceIdFor(auth: SnapshotAuthorizer | null | undefined, ...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c !== "string" || !c.trim()) continue;
    const candidate = c.trim();
    if (/^ws_[0-9a-f]{24}$/.test(candidate)) return candidate;
    if (!auth) {
      // No authorizer supplied: still emit opaque ids for the candidate roots.
      try { return buildWorkspaceId(resolveCanonicalPath(candidate)); } catch { continue; }
    }
    for (const name of ["workspaceIdForPath", "workspaceIdForCwd"] as const) {
      const fn: ((candidate: string) => string | null) | undefined = auth[name];
      if (typeof fn !== "function") continue;
      try { const id = fn.call(auth, candidate); if (id) return id; } catch { /* next candidate */ }
    }
  }
  return null;
}
function tokensSnapshot(rec: AnyRecord): TokenUsageSnapshot {
  const tokens = (rec.tokens && typeof rec.tokens === "object" ? rec.tokens : {}) as AnyRecord;
  const omitted = new Set<string>(Array.isArray(rec.tokenPresence?.omitted) ? rec.tokenPresence.omitted : []);
  const field = (n: string): number | null => (omitted.has(n) ? null : finiteNum(tokens[n]));
  const [input, output, reasoning, cacheRead, cacheWrite] =
    [field("input"), field("output"), field("reasoning"), field("cacheRead"), field("cacheWrite")];
  const hasPresence = Boolean(rec.tokenPresence && typeof rec.tokenPresence === "object");
  const allOmitted = input === null && output === null && reasoning === null && cacheRead === null && cacheWrite === null;
  const total = hasPresence && allOmitted
    ? null
    : finiteNum(tokens.total) ?? (input !== null && output !== null && reasoning !== null && cacheRead !== null && cacheWrite !== null
      ? input + output + reasoning + cacheRead + cacheWrite : null);
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}
function tokenPresence(rec: AnyRecord) {
  if (!rec.tokenPresence || typeof rec.tokenPresence !== "object") return null;
  const pick = (v: unknown): TokenField[] => ((strArray(v, 10, 50) ?? []) as string[])
    .filter((f): f is TokenField => TOKEN_NAMES.includes(f));
  return { reported: pick(rec.tokenPresence.reported), omitted: pick(rec.tokenPresence.omitted) };
}
export function verificationSnapshotFor(rec: AnyRecord): VerificationSnapshot | null {
  const raw = rec.verification ?? rec.structured?.verification;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as AnyRecord;
  const rawCommands = Array.isArray(v.commands) ? v.commands
    : Array.isArray(v.verifiedCommands) ? v.verifiedCommands.map((c: unknown) => (typeof c === "string" ? c : (c as AnyRecord)?.command)) : undefined;
  const rawFailed = Array.isArray(v.failedTests) ? v.failedTests
    : Array.isArray(v.failingTests) ? v.failingTests : undefined;
  const commands = strArray(rawCommands, 30, 300);
  const failedTests = strArray(rawFailed, 30, 200);
  return {
    ok: typeof v.ok === "boolean" ? v.ok : null,
    ...(typeof v.verifiedByToolEvents === "boolean" ? { verifiedByToolEvents: v.verifiedByToolEvents } : {}),
    ...(commands ? { commands } : {}),
    ...(failedTests ? { failedTests } : {}),
  };
}

interface ResolvedIndex { records: AnyRecord[]; indexBytes: number; degraded: boolean }
function resolveIndex(opts: BuildSnapshotOptions): ResolvedIndex {
  const fromValue = (value: unknown): ResolvedIndex | null => {
    if (Array.isArray(value)) {
      return { records: value as AnyRecord[], indexBytes: Buffer.byteLength(`${JSON.stringify(value)}\n`, "utf8"), degraded: false };
    }
    const rec = value && typeof value === "object" ? (value as AnyRecord) : null;
    if (rec && Array.isArray(rec.records)) {
      return { records: rec.records as AnyRecord[], degraded: rec.degraded === true,
        indexBytes: finiteNum(rec.indexBytes) ?? Buffer.byteLength(`${JSON.stringify(rec.records)}\n`, "utf8") };
    }
    return null;
  };
  try {
    const reader = opts.indexReader;
    if (typeof reader === "function") { const r = fromValue((reader as () => unknown)()); if (r) return r; }
    else if (Array.isArray(reader)) return fromValue(reader) as ResolvedIndex;
    else if (reader && typeof reader === "object") {
      const obj = reader as AnyRecord;
      if (typeof obj.read === "function") {
        const r = fromValue(obj.read());
        if (r) { const b = typeof obj.getIndexBytes === "function" ? finiteNum(obj.getIndexBytes()) : null; if (b !== null) r.indexBytes = b; return r; }
      }
      if (typeof obj.readRecords === "function") { const r = fromValue(obj.readRecords()); if (r) return r; }
    }
  } catch { return { records: [], indexBytes: 0, degraded: true }; }
  if (opts.dataDir) {
    try { const f = createIndexReader(opts.dataDir).read(); return { records: f.records as unknown as AnyRecord[], indexBytes: f.indexBytes, degraded: f.degraded }; }
    catch { return { records: [], indexBytes: 0, degraded: true }; }
  }
  return { records: [], indexBytes: 0, degraded: false };
}
function resolveLive(opts: BuildSnapshotOptions, nowMs: number): LiveInstanceSnapshot[] {
  try {
    const live = opts.liveSnapshots;
    if (typeof live === "function") { const v = (live as () => unknown)(); if (Array.isArray(v)) return v as LiveInstanceSnapshot[]; }
    else if (Array.isArray(live)) return live as LiveInstanceSnapshot[];
    else if (live && typeof live === "object" && typeof (live as AnyRecord).read === "function") {
      const v = (live as AnyRecord).read(); if (Array.isArray(v)) return v as LiveInstanceSnapshot[];
    }
  } catch { return []; }
  if (opts.dataDir) { try { return readLiveSnapshots(opts.dataDir, { nowMs }); } catch { return []; } }
  return [];
}
function hotIdsFor(records: readonly AnyRecord[]): Set<string> {
  const hot = new Set<string>(); let terminal = 0;
  const sorted = [...records].sort((a, b) => (finiteNum(b.updatedAt) ?? finiteNum(b.startedAt) ?? 0) - (finiteNum(a.updatedAt) ?? finiteNum(a.startedAt) ?? 0));
  for (const rec of sorted) {
    if (rec.needsReconciliation === true || rec.status === "needs_input" || rec.status === "queued" || rec.status === "running") { hot.add(String(rec.taskId)); continue; }
    if (terminal < 50) { terminal++; hot.add(String(rec.taskId)); }
  }
  return hot;
}
function storageTierFor(rec: AnyRecord, hotIds: ReadonlySet<string>, dataDir: string): "hot" | "cold" {
  const jsonl = SAFE_TASK_ID.test(String(rec.taskId)) && dataDir && fs.existsSync(path.join(dataDir, "runs", `${rec.taskId}.jsonl`));
  if (rec.storageTier === "hot" || jsonl) return "hot";
  if (rec.storageTier === "cold") return "cold";
  return hotIds.has(String(rec.taskId)) ? "hot" : "cold";
}
function toTaskSummary(rec: AnyRecord, auth: SnapshotAuthorizer | null | undefined, hotIds: ReadonlySet<string>, dataDir: string): SnapshotTaskSummary {
  const provenance = rec.costProvenance === "measured" ? "measured" : "unknown" as const;
  const costUsd = finiteNum(rec.costUsd);
  const turnGeneration = finiteNum(rec.turnGeneration);
  const filesChangedAll = Array.isArray(rec.filesChanged) ? rec.filesChanged.filter((x: unknown): x is string => typeof x === "string") : [];
  const filesChanged = strArray(rec.filesChanged, 100, 500) ?? [];
  const verification = verificationSnapshotFor(rec);
  const integrationState = typeof rec.worktreeStatus?.integrationState === "string" ? rec.worktreeStatus.integrationState
    : typeof rec.integrationState === "string" ? rec.integrationState : null;
  const hasWorktree = typeof rec.worktreePath === "string" && rec.worktreePath.trim().length > 0;
  return {
    taskId: String(rec.taskId ?? ""), workspaceId: workspaceIdFor(auth, rec.cwd, rec.lockRoot),
    instanceId: typeof rec.ownerInstanceId === "string" ? rec.ownerInstanceId : typeof rec.instanceId === "string" ? rec.instanceId : null,
    ownerInstanceId: typeof rec.ownerInstanceId === "string" ? rec.ownerInstanceId : null,
    ownerPid: finiteNum(rec.ownerPid), role: String(rec.role ?? ""), baseRole: String(rec.baseRole ?? rec.role ?? ""),
    status: String(rec.status ?? "unknown"), modelUsed: String(rec.actualModelUsed ?? rec.modelUsed ?? ""),
    actualModelUsed: typeof rec.actualModelUsed === "string" ? rec.actualModelUsed : null,
    startedAt: finiteNum(rec.startedAt) ?? 0, executionStartedAt: finiteNum(rec.executionStartedAt),
    updatedAt: finiteNum(rec.updatedAt), finishedAt: finiteNum(rec.finishedAt), durationMs: finiteNum(rec.durationMs),
    queueMs: finiteNum(rec.queueMs), executionMs: finiteNum(rec.executionMs), dependencyWaitMs: finiteNum(rec.dependencyWaitMs),
    toolCount: finiteNum(rec.toolCount), tokens: tokensSnapshot(rec), tokenPresence: tokenPresence(rec),
    costUsd, costProvenance: provenance, costDisplay: formatCostDisplay(costUsd, provenance),
    error: cleanStr(rec.error, 1000), errorCategory: typeof rec.errorCategory === "string" ? rec.errorCategory : null,
    boundaryViolation: rec.boundaryViolation === true, needsReconciliation: rec.needsReconciliation === true,
    pendingQuestion: cleanStr(rec.pendingQuestion, 1000), turnGeneration,
    turnGenerationLegacy: rec.turnGenerationLegacy === true || (turnGeneration !== null && turnGeneration >= 1000),
    sessionId: typeof rec.sessionId === "string" ? rec.sessionId : null,
    // F09: project only the genuine persisted outcome; never guess from turnGeneration.
    ...(typeof rec.sessionReused === "boolean" ? { sessionReused: rec.sessionReused } : {}),
    storageTier: storageTierFor(rec, hotIds, dataDir),
    requestedSkills: strArray(rec.requestedSkills, 50, 200), skillsInjected: strArray(rec.skillsInjected, 50, 200),
    skillsRecommended: strArray(rec.skillsRecommended, 50, 200), skillsUsed: strArray(rec.skillsUsed, 50, 200),
    verification, ...(typeof (rec.structured?.contract?.ok ?? rec.contract?.ok) === "boolean" ? { contractOk: Boolean(rec.structured?.contract?.ok ?? rec.contract?.ok) } : {}),
    hasWorktree, worktreeStatus: hasWorktree || integrationState !== null ? { integrationState } : null, integrationState, acceptance: "unobservable",
    fallbackUsed: typeof rec.fallbackUsed === "boolean" ? rec.fallbackUsed : undefined,
    fallbackReason: cleanStr(rec.fallbackReason, 500), filesChanged, filesChangedCount: filesChangedAll.length,
    summaryExcerpt: cleanStr(rec.summaryExcerpt, 1000) ?? undefined,
    collaborationGroupId: typeof rec.collaborationGroupId === "string" ? rec.collaborationGroupId : null,
    batchId: typeof rec.batchId === "string" ? rec.batchId : null,
    batchItemId: typeof rec.batchItemId === "string" ? rec.batchItemId : null, batchWave: finiteNum(rec.batchWave),
    dependsOnTaskIds: strArray(rec.dependsOnTaskIds, 20, 200), handoffFromTaskIds: strArray(rec.handoffFromTaskIds, 20, 200),
    previousSessionIds: strArray(rec.previousSessionIds, 10, 200),
    rotationReason: typeof rec.rotationReason === "string" ? rec.rotationReason : null,
    attempts: Array.isArray(rec.attempts) ? rec.attempts.slice(0, 10).map((a: AnyRecord) => ({
      seq: finiteNum(a.seq) ?? 0, model: String(a.model ?? ""),
      ...(typeof a.credentialLabel === "string" ? { credentialLabel: a.credentialLabel.slice(0, 64) } : {}),
      status: String(a.status ?? ""), ...(typeof a.errorCategory === "string" ? { errorCategory: a.errorCategory } : {}),
      durationMs: finiteNum(a.durationMs), ...(a.queueMs !== undefined ? { queueMs: finiteNum(a.queueMs) } : {}),
      ...(a.retryOfSeq !== undefined ? { retryOfSeq: finiteNum(a.retryOfSeq) ?? undefined } : {}),
    })) : undefined,
    source: "persisted",
  };
}
function liveToSnapshotTask(inst: LiveInstanceSnapshot, task: AnyRecord, auth: SnapshotAuthorizer | null | undefined): SnapshotLiveTask {
  const stale = task.stale === true || inst.stale === true;
  const toolCounts = cleanLiveToolCounts(task.toolCounts);
  const touched = cleanTouchedPaths(task.touchedFiles);
  const rawTouchedCount = finiteNum(task.touchedCount);
  const touchedCount = Math.max(
    rawTouchedCount === null ? 0 : Math.max(0, Math.trunc(rawTouchedCount)),
    touched.safeCount,
  );
  const lastBreadcrumb = cleanStr(task.lastBreadcrumb, 120);
  return {
    taskId: String(task.taskId ?? ""), instanceId: inst.instanceId, workspaceId: workspaceIdFor(auth, task.cwd),
    role: String(task.role ?? ""), baseRole: String(task.baseRole ?? task.role ?? ""), modelUsed: String(task.modelUsed ?? ""),
    status: String(task.status ?? "running"), phase: String(task.phase ?? task.status ?? "running"),
    startedAt: finiteNum(task.startedAt) ?? 0, execStartedAt: finiteNum(task.execStartedAt),
    lastEventAt: finiteNum(task.lastEventAt) ?? finiteNum(task.startedAt) ?? 0, toolCount: finiteNum(task.toolCount),
    reasoningChars: finiteNum(task.reasoningChars), outputChars: finiteNum(task.outputChars),
    ...(task.activeBackgroundJobs !== undefined ? { activeBackgroundJobs: finiteNum(task.activeBackgroundJobs) } : {}),
    ...(toolCounts ? { toolCounts } : {}),
    ...(touched.touchedFiles ? { touchedFiles: touched.touchedFiles } : {}),
    ...(touchedCount > 0 ? { touchedCount } : {}),
    ...(lastBreadcrumb ? { lastBreadcrumb } : {}),
    lastTool: cleanStr(task.lastTool, 48), pendingQuestion: cleanStr(task.pendingQuestion, 80),
    stale, liveness: stale ? (inst.liveness ?? "stale") : (inst.liveness ?? "unknown"),
  };
}
function synthesizeFromLive(lt: SnapshotLiveTask): SnapshotTaskSummary {
  return {
    taskId: lt.taskId, workspaceId: lt.workspaceId, instanceId: lt.instanceId, ownerInstanceId: lt.instanceId, ownerPid: null,
    role: lt.role, baseRole: lt.baseRole, status: lt.status, modelUsed: lt.modelUsed, actualModelUsed: null,
    startedAt: lt.startedAt, executionStartedAt: lt.execStartedAt ?? null, updatedAt: lt.lastEventAt, finishedAt: null,
    durationMs: null, queueMs: null, executionMs: null, dependencyWaitMs: null, toolCount: lt.toolCount,
    tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null }, tokenPresence: null,
    costUsd: null, costProvenance: "unknown", costDisplay: formatCostDisplay(null, "unknown"), error: null, errorCategory: null,
    boundaryViolation: false, needsReconciliation: false, pendingQuestion: lt.pendingQuestion, turnGeneration: null,
    turnGenerationLegacy: false, sessionId: null, sessionReused: null, storageTier: "hot", verification: null,
    hasWorktree: false, worktreeStatus: null, integrationState: null, acceptance: "unobservable",
    filesChanged: [], filesChangedCount: 0, collaborationGroupId: null, batchId: null, batchItemId: null, batchWave: null,
    rotationReason: null, liveStatus: lt.status, livePhase: lt.phase, lastEventAt: lt.lastEventAt, source: "live",
  };
}
function verificationFailureMessage(v: SnapshotTaskSummary["verification"]): string {
  const failed = v?.failedTests?.find((value) => typeof value === "string" && value.trim().length > 0);
  if (failed) return `Verification failed: ${failed}`;
  const count = v?.commands?.length ?? 0;
  return count > 0 ? `Verification failed (${count} command${count === 1 ? "" : "s"})` : "Verification checks failed";
}
function buildAttention(tasks: readonly SnapshotTaskSummary[], liveTasks: readonly SnapshotLiveTask[], nowMs: number): AttentionItem[] {
  const byTask = new Map<string, Omit<AttentionItem, "rank">>();
  const consider = (item: Omit<AttentionItem, "rank">) => {
    const existing = byTask.get(item.taskId);
    if (!existing || item.priority < existing.priority) byTask.set(item.taskId, item);
  };
  const add = (t: SnapshotTaskSummary, kind: AttentionKind, at: number | null, message: string | null | undefined) =>
    consider({ taskId: t.taskId, kind, label: ATTENTION_LABELS[kind], priority: ATTENTION_PRIORITY[kind], workspaceId: t.workspaceId, instanceId: t.instanceId, status: t.status, at, message: message ?? null });
  for (const t of tasks) {
    const at = t.updatedAt ?? t.finishedAt ?? t.startedAt;
    const terminalAt = t.finishedAt ?? t.updatedAt ?? t.startedAt;
    const recentTerminal = typeof terminalAt === "number" && Number.isFinite(terminalAt) && nowMs - terminalAt <= ATTENTION_TERMINAL_WINDOW_MS;
    if (t.status === "needs_input") add(t, "needs_input", at, t.pendingQuestion);
    if (t.needsReconciliation === true) add(t, "needsReconciliation", at, t.error);
    if (recentTerminal && t.boundaryViolation === true) add(t, "boundary_violation", terminalAt, t.error);
    if (recentTerminal && t.status === "failed") add(t, "failed", terminalAt, t.error);
    if (recentTerminal && t.status === "timed_out") add(t, "timed_out", terminalAt, t.error);
    if (recentTerminal && t.status === "completed" && (t.verification?.ok === false || t.contractOk === false)) {
      add(t, "verification_failed", terminalAt, t.verification?.ok === false && t.contractOk === false ? "Verification and output contract failed" : t.contractOk === false ? "Output contract validation failed" : verificationFailureMessage(t.verification));
    }
  }
  for (const lt of liveTasks) {
    if (lt.stale) consider({ taskId: lt.taskId, kind: "stale", label: ATTENTION_LABELS.stale, priority: ATTENTION_PRIORITY.stale, workspaceId: lt.workspaceId, instanceId: lt.instanceId, status: lt.status, at: lt.lastEventAt, message: lt.pendingQuestion });
  }
  const sorted = [...byTask.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const [x, y] = [a.at ?? 0, b.at ?? 0];
    return (a.kind === "needs_input" || a.kind === "stale" ? x - y : y - x) || a.taskId.localeCompare(b.taskId);
  });
  return sorted.map((item, i) => ({ ...item, rank: i + 1 }));
}

export function buildSnapshot(opts: BuildSnapshotOptions): ControlCenterSnapshot {
  const nowMs = opts.nowMs ?? Date.now();
  const dataDir = opts.dataDir ?? "";
  const auth = opts.authorizer ?? null;
  const restrictToAuthorizer = opts.explicitWorkspace ?? opts.narrowToAuthorizer ?? (auth !== null);
  // R03: explicit restriction needs positive evidence. `null` here means only
  // "unrestricted" or "non-enumerable explicit" (rootForWorkspaceId decides);
  // empty/throwing/malformed enumeration yields an EMPTY set (fail closed).
  let allowedWorkspaceIds: ReadonlySet<string> | null = null;
  if (restrictToAuthorizer && !auth) allowedWorkspaceIds = new Set();
  else if (restrictToAuthorizer && auth) {
    try {
      if (typeof auth.workspaceIds === "function" || typeof auth.listWorkspaces === "function") {
        const useIds = typeof auth.workspaceIds === "function";
        const raw: unknown = useIds ? auth.workspaceIds!() : auth.listWorkspaces!();
        const list: unknown[] = Array.isArray(raw) ? raw : [];
        const ids = useIds ? list : list.map((w: any) => (typeof w === "string" ? w : w?.workspaceId));
        allowedWorkspaceIds = new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0));
      } else if (typeof auth.rootForWorkspaceId !== "function") allowedWorkspaceIds = new Set();
    } catch { allowedWorkspaceIds = new Set(); }
  }
  const isAllowedWorkspace = (id: string | null): boolean => {
    if (!restrictToAuthorizer) return true;
    if (typeof id !== "string" || !id) return false;
    if (allowedWorkspaceIds !== null) return allowedWorkspaceIds.has(id);
    try { const root = auth?.rootForWorkspaceId?.(id); return typeof root === "string" && root.length > 0; } catch { return false; }
  };
  const index = resolveIndex(opts);
  const live = resolveLive(opts, nowMs);
  const hotIds = hotIdsFor(index.records);
  const tasksById = new Map<string, SnapshotTaskSummary>();
  for (const rec of index.records) {
    if (!rec || typeof rec.taskId !== "string" || !rec.taskId || tasksById.has(rec.taskId)) continue;
    const summary = toTaskSummary(rec, auth, hotIds, dataDir);
    if (!isAllowedWorkspace(summary.workspaceId)) continue;
    tasksById.set(rec.taskId, summary);
  }
  const instances: SnapshotInstance[] = [];
  const liveByTask = new Map<string, SnapshotLiveTask>();
  for (const inst of live) {
    const snapTasks: SnapshotLiveTask[] = [];
    for (const rawTask of (inst.tasks ?? []) as AnyRecord[]) {
      const lt = liveToSnapshotTask(inst, rawTask, auth);
      if (!lt.taskId || !isAllowedWorkspace(lt.workspaceId)) continue;
      snapTasks.push(lt);
      const existing = liveByTask.get(lt.taskId);
      if (!existing) liveByTask.set(lt.taskId, lt);
      else {
        const prevInst = instances.find((i) => i.instanceId === existing.instanceId);
        const prevAlive = prevInst ? prevInst.alive === true && !prevInst.stale : false;
        const newAlive = inst.alive === true && !inst.stale;
        if ((newAlive && !prevAlive) || (newAlive === prevAlive && lt.lastEventAt > existing.lastEventAt)) liveByTask.set(lt.taskId, lt);
      }
    }
    instances.push({
      instanceId: inst.instanceId, pid: finiteNum((inst as AnyRecord).pid),
      pidStartTime: typeof (inst as AnyRecord).pidStartTime === "string" ? (inst as AnyRecord).pidStartTime : null,
      pidReuse: ((inst as AnyRecord).pidReuse as SnapshotInstance["pidReuse"]) ?? "unknown",
      alive: typeof (inst as AnyRecord).alive === "boolean" ? (inst as AnyRecord).alive : null,
      liveness: ((inst as AnyRecord).liveness as SnapshotInstance["liveness"]) ?? "unknown",
      stale: inst.stale === true, updatedAt: finiteNum((inst as AnyRecord).updatedAt) ?? 0,
      ageMs: finiteNum((inst as AnyRecord).ageMs), tasks: snapTasks, taskCount: snapTasks.length,
      runtime: ((inst as AnyRecord).runtime as SnapshotInstance["runtime"]) ?? null,
    });
  }
  instances.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  for (const lt of liveByTask.values()) {
    const existing = tasksById.get(lt.taskId);
    if (existing) {
      existing.liveStatus = lt.status; existing.livePhase = lt.phase; existing.lastEventAt = lt.lastEventAt;
      existing.instanceId = lt.instanceId; existing.source = "live+persisted";
    } else tasksById.set(lt.taskId, synthesizeFromLive(lt));
  }
  const tasks = [...tasksById.values()].sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0) || a.taskId.localeCompare(b.taskId));
  const retainedTaskIds = new Set(tasks.map((task) => task.taskId));
  const batchFilter = restrictToAuthorizer && allowedWorkspaceIds !== null
    ? { allowedWorkspaces: [...allowedWorkspaceIds] }
    : undefined;
  const batches: SnapshotBatchManifest[] = readBatchManifests(dataDir, batchFilter).flatMap((manifest) => {
    const manifestWsId = workspaceIdFor(auth, manifest.workspaceId);
    const mappedItems = manifest.items.flatMap((item) => {
      const itemWsId = item.workspaceId ? workspaceIdFor(auth, item.workspaceId) : workspaceIdFor(auth, manifest.workspaceId);
      if (restrictToAuthorizer && !isAllowedWorkspace(itemWsId)) return [];
      return [{
        ...item,
        workspaceId: itemWsId,
        taskAvailable: Boolean(item.taskId && retainedTaskIds.has(item.taskId)),
      }];
    });
    if (restrictToAuthorizer && mappedItems.length === 0) return [];
    const retainedIds = new Set(mappedItems.map((item) => item.itemId));
    const items = restrictToAuthorizer
      ? mappedItems.map((item) => ({ ...item, dependsOn: item.dependsOn.filter((dep) => retainedIds.has(dep)) }))
      : mappedItems;
    const plannedWaves = restrictToAuthorizer
      ? manifest.plannedWaves.map((wave) => wave.filter((id) => retainedIds.has(id))).filter((wave) => wave.length > 0)
      : manifest.plannedWaves;
    const workspaceId = !restrictToAuthorizer || isAllowedWorkspace(manifestWsId)
      ? manifestWsId : (items[0]?.workspaceId ?? null);
    return [{ ...manifest, workspaceId, plannedWaves, items }];
  });
  const liveTasks = [...liveByTask.values()].sort((a, b) => b.lastEventAt - a.lastEventAt || a.taskId.localeCompare(b.taskId));
  const leases: SnapshotLease[] = (opts.leases ?? []).map((raw) => {
    const rec = raw as AnyRecord;
    const scopes = Array.isArray(rec.writeScope) ? rec.writeScope : Array.isArray(rec.canonicalScopes) ? rec.canonicalScopes : [];
    return {
      ...(typeof rec.leaseId === "string" ? { leaseId: rec.leaseId } : {}),
      taskId: String(rec.taskId ?? ""), workspaceId: workspaceIdFor(auth, rec.lockRoot, rec.cwd),
      workspaceName: typeof rec.workspaceName === "string" ? rec.workspaceName : undefined,
      ownerPid: finiteNum(rec.ownerPid ?? rec.pid), ownerInstanceId: String(rec.ownerInstanceId ?? rec.instanceId ?? ""),
      acquiredAt: finiteNum(rec.acquiredAt ?? rec.startedAt) ?? 0,
      reconciling: rec.reconciling === true || rec.needsReconciliation === true, stale: rec.stale === true,
      writeScope: scopes.filter((s: unknown): s is string => typeof s === "string").slice(0, 50),
    };
  }).filter((lease) => isAllowedWorkspace(lease.workspaceId))
    .sort((a, b) => a.acquiredAt - b.acquiredAt || a.taskId.localeCompare(b.taskId));
  const workspaceMap = new Map<string, SnapshotWorkspace>();
  const ensureWorkspace = (id: string | null): SnapshotWorkspace | null => {
    if (!id) return null;
    let ws = workspaceMap.get(id);
    if (!ws) { ws = { workspaceId: id, taskCount: 0, liveTaskCount: 0, instanceIds: [] }; workspaceMap.set(id, ws); }
    return ws;
  };
  try {
    const listed = typeof auth?.listWorkspaces === "function" ? auth.listWorkspaces()
      : typeof auth?.workspaceIds === "function" ? auth.workspaceIds().map((workspaceId) => ({ workspaceId })) : [];
    for (const entry of listed) {
      if (!isAllowedWorkspace(entry.workspaceId)) continue;
      const ws = ensureWorkspace(entry.workspaceId);
      const root = ws && typeof auth?.rootForWorkspaceId === "function" ? auth.rootForWorkspaceId(entry.workspaceId) : null;
      if (ws && root) ws.label = redactText(path.basename(root.replace(/\\/g, "/"))).slice(0, 200) || "workspace";
    }
  } catch { /* derived workspaces below still apply */ }
  for (const t of tasks) {
    const ws = ensureWorkspace(t.workspaceId);
    if (ws) { ws.taskCount++; if (t.instanceId && !ws.instanceIds.includes(t.instanceId)) ws.instanceIds.push(t.instanceId); }
  }
  for (const lt of liveTasks) {
    const ws = ensureWorkspace(lt.workspaceId);
    if (ws) { ws.liveTaskCount++; if (!ws.instanceIds.includes(lt.instanceId)) ws.instanceIds.push(lt.instanceId); }
  }
  for (const ws of workspaceMap.values()) ws.instanceIds.sort();
  const workspaces = [...workspaceMap.values()].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  const attention = buildAttention(tasks, liveTasks, nowMs);
  const hotCount = tasks.filter((t) => t.storageTier === "hot").length;
  return {
    seq: opts.seq ?? 0, asOf: nowMs, degraded: index.degraded, workspaces, instances, tasks, taskSummaries: tasks,
    batches, liveTasks, leases, attention, attentionItems: attention,
    retentionStats: { hotCount, coldCount: tasks.length - hotCount, totalRetained: tasks.length, indexBytes: index.indexBytes },
    counts: { totalTasks: tasks.length, liveTasks: liveTasks.length, instances: instances.length, leases: leases.length, workspaces: workspaces.length, attention: attention.length, hotCount, coldCount: tasks.length - hotCount },
    sources: { indexAsOf: nowMs, liveAsOf: instances.reduce((m, i) => Math.max(m, i.updatedAt), 0) || null, leasesAsOf: nowMs },
  };
}
export type { IndexedRecord };
