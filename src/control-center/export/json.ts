import { sanitizeFeedbackText } from "../../feedback.js";
import { redactText } from "../../security.js";
import { assertNoForbiddenSecrets } from "../security/project.js";
import { parseRangeMs } from "../router-helpers.js";
import { filterBatchManifests } from "../snapshot/diff.js";

// Static redacted JSON export (P03 §3.4 / §5.1): T3 and T4 fields are stripped
// unconditionally, T2 workspace paths are excluded by default and only kept
// (scrubbed through sanitizeFeedbackText) when includeT2 === true. The result
// is validated with the T4 structural tripwire before serialization.

export interface JsonExportOptions {
  includeT2?: boolean;
  scope?: string;
}

export interface JsonExportResult {
  filename: string;
  contentType: "application/json; charset=utf-8";
  body: string;
}

const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'`)\],;]*/g;
const WIN_UNC_PATH_RE = /\\\\[^\s"'`)\],;]+/g;
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9_./:~-])\/[^\s"'`)\],;]+/g;

// T4 secret-bearing key names (normalized: lowercase, separators removed).
const FORBIDDEN_T4_KEYS = new Set([
  "password",
  "passwd",
  "apikey",
  "secret",
  "secretkey",
  "token",
  "privatekey",
  "authorization",
  "instructions",
  "cookie",
  "credentials",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "valuekey",
  "authtoken",
  "bearertoken",
  "clientsecret",
  "apisecret",
  "sessionkey",
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}

function isT4Key(norm: string, parentNorm: string | null): boolean {
  if (FORBIDDEN_T4_KEYS.has(norm)) return true;
  if (parentNorm !== null && parentNorm === "value" && norm === "key") return true;
  if (parentNorm !== null && norm === "value" && (parentNorm.includes("credential") || parentNorm === "credentials")) {
    return true;
  }
  // accessToken / refreshToken style names end in a secret-bearing suffix,
  // while token *counts* (tokenCount, tokens) are operational metadata.
  if (
    norm.endsWith("password") ||
    norm.endsWith("apikey") ||
    norm.endsWith("token") ||
    norm.endsWith("secretkey")
  ) {
    return true;
  }
  return false;
}

// T3 restricted-content keys: raw messages, prompts, tool outputs, diffs.
const T3_EXACT_KEYS = new Set([
  "t3",
  "tier3",
  "content",
  "contents",
  "rawcontent",
  "raw",
  "rawtext",
  "body",
  "text",
  "output",
  "outputtext",
  "tooloutput",
  "tooloutputs",
  "stdout",
  "stderr",
  "transcript",
  "fulltranscript",
  "summaryexcerpt",
  "rawsummary",
  "patch",
  "patches",
]);

function isT3Key(norm: string): boolean {
  if (T3_EXACT_KEYS.has(norm)) return true;
  // Raw-content variants (sessionMessages, messageBody, promptText, rawDiff)
  // are dropped, while operational counts (messageCount, promptTokens,
  // diffCount) survive as T0/T1 metadata.
  if (
    norm.endsWith("message") ||
    norm.endsWith("messages") ||
    norm.includes("messagebody") ||
    norm.includes("messagecontent") ||
    norm.includes("messagetext")
  ) {
    return true;
  }
  if (
    norm.endsWith("prompt") ||
    norm.endsWith("prompts") ||
    norm.includes("prompttext") ||
    norm.includes("promptbody") ||
    norm.includes("promptcontent")
  ) {
    return true;
  }
  if (
    norm.endsWith("diff") ||
    norm.endsWith("diffs") ||
    norm.includes("difftext") ||
    norm.includes("diffcontent") ||
    norm.includes("patchtext")
  ) {
    return true;
  }
  if (norm.endsWith("transcript")) return true;
  return false;
}

// T2 confidential workspace metadata (P02 tier table): paths + identifiers.
const T2_KEYS = new Set([
  "t2",
  "tier2",
  "cwd",
  "lockroot",
  "canonicaldir",
  "worktreepath",
  "logpath",
  "filepath",
  "filepaths",
  "fileschanged",
  "touchedfiles",
  "changedfiles",
  "configpaths",
  "configpath",
  "workspaceroot",
  "sourceworkspace",
  "workspacepath",
  "workspacepaths",
  "rootpath",
  "path",
  "paths",
  "file",
  "files",
  "ownerinstanceid",
  "canonicalscopes",
  "writescope",
  "directory",
  "dir",
]);

const TIER_MARKER_KEYS = new Set([
  "tier",
  "securitytier",
  "tierlevel",
  "classification",
  "tierclassification",
  "sensitivity",
]);

function tierMarkerLevel(value: unknown): "T2" | "T3" | "T4" | null {
  if (typeof value !== "string") return null;
  const norm = value.trim().toUpperCase().replace(/[\s_-]/g, "");
  if (norm === "T2" || norm === "TIER2") return "T2";
  if (norm === "T3" || norm === "TIER3") return "T3";
  if (norm === "T4" || norm === "TIER4") return "T4";
  return null;
}

function scrubString(text: string, includeT2: boolean): string {
  if (includeT2) return sanitizeFeedbackText(text);
  let out = redactText(text);
  out = out.replace(WIN_ABS_PATH_RE, "<path>");
  out = out.replace(WIN_UNC_PATH_RE, "<path>");
  out = out.replace(POSIX_ABS_PATH_RE, "<path>");
  return out;
}

const MAX_DEPTH = 64;

function processValue(
  value: unknown,
  parentNorm: string | null,
  includeT2: boolean,
  depth: number,
  seen: Set<object>,
): unknown {
  if (typeof value === "string") return scrubString(value, includeT2);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (depth > MAX_DEPTH) return null;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const processed = processValue(item, parentNorm, includeT2, depth + 1, seen);
        return processed === undefined ? null : processed;
      });
    }
    const record = value as Record<string, unknown>;
    // Explicit tier annotation on this object decides its fate wholesale.
    for (const [key, child] of Object.entries(record)) {
      if (!TIER_MARKER_KEYS.has(normalizeKey(key))) continue;
      const level = tierMarkerLevel(child);
      if (level === "T3" || level === "T4") return undefined;
      if (level === "T2" && !includeT2) return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      const norm = normalizeKey(key);
      const tokenOutput = parentNorm === "tokens" && norm === "output"
        && (child === null || (typeof child === "number" && Number.isFinite(child)));
      if (isT4Key(norm, parentNorm)) continue;
      if (isT3Key(norm) && !tokenOutput) continue;
      if (!includeT2 && T2_KEYS.has(norm)) continue;
      const processed = processValue(child, norm, includeT2, depth + 1, seen);
      if (processed !== undefined) out[key] = processed;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produce the export-safe projection of `snapshot`: T3/T4 stripped always,
 * T2 paths stripped unless includeT2, remaining text scrubbed. Validated
 * with assertNoForbiddenSecrets fail-closed before returning.
 */
export function buildRedactedExportSnapshot(
  snapshot: unknown,
  opts: { includeT2?: boolean } = {},
): unknown {
  const includeT2 = opts.includeT2 === true;
  const processed = processValue(snapshot, null, includeT2, 0, new Set());
  const safe = processed === undefined ? null : processed;
  assertNoForbiddenSecrets(safe);
  return safe;
}

// ---------------------------------------------------------------------------
// F06: selected-scope filtering for /api/export (server-side mirror of the UI
// scope semantics in ui/viewmodel/overview.ts). Callers MUST pass an already
// authorization-filtered snapshot; this narrows it further and recomputes
// counts/retentionStats so an export can never widen access.
// ---------------------------------------------------------------------------
export interface ExportScopeParams {
  ws?: string; instance?: string; range?: string; q?: string; role?: string;
  model?: string; status?: string; batch?: string; skill?: string;
  attemptModel?: string; attemptStatus?: string;
}

/** Alias matching the R02 naming for the same scope-filter shape. */
export type ExportScopeFilter = ExportScopeParams;

type ExportRecord = Record<string, any>;
function isExportRecord(v: unknown): v is ExportRecord {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
function exportModelMatches(modelUsed: unknown, actual: unknown, want: string): boolean {
  const base = (m: unknown): string => (typeof m === "string" ? m.split("#")[0] ?? "" : "");
  return want.includes("#") ? modelUsed === want || actual === want : base(modelUsed) === want || base(actual) === want;
}
function exportStatusMatches(status: unknown, want: string): boolean {
  const s = typeof status === "string" ? status : "";
  return want === "active" ? s === "running" || s === "queued"
    : want === "failed" ? s === "failed" || s === "timed_out" : s === want;
}
function recordTime(t: ExportRecord, keys: readonly string[]): number | null {
  for (const k of keys) if (typeof t[k] === "number" && Number.isFinite(t[k])) return t[k];
  return null;
}

/** Narrow an (already authorized) snapshot to the selected scope; recompute counts. */
export function applyExportScopeFilter(snapshot: unknown, scope: ExportScopeParams): ExportRecord {
  const source: ExportRecord = isExportRecord(snapshot) ? snapshot : {};
  const clean = (v: string | undefined): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
  const ws = clean(scope.ws); const instance = clean(scope.instance); const range = clean(scope.range);
  const q = clean(scope.q); const role = clean(scope.role); const model = clean(scope.model);
  const status = clean(scope.status); const batch = clean(scope.batch); const skill = clean(scope.skill);
  const attemptModel = clean(scope.attemptModel); const attemptStatus = clean(scope.attemptStatus);
  if (!ws && !instance && !range && !q && !role && !model && !status && !batch && !skill && !attemptModel && !attemptStatus) return source;
  const rangeMs = range ? parseRangeMs(range) : undefined;
  const asOf = typeof source.asOf === "number" && Number.isFinite(source.asOf) ? source.asOf : Date.now();
  const cutoff = rangeMs !== undefined ? asOf - rangeMs : null;
  const needle = q?.trim().toLowerCase();
  const skillsOf = (t: ExportRecord): string[] => [
    ...(Array.isArray(t.requestedSkills) ? t.requestedSkills : []),
    ...(Array.isArray(t.skillsInjected) ? t.skillsInjected : []),
    ...(Array.isArray(t.skillsRecommended) ? t.skillsRecommended : []),
    ...(Array.isArray(t.skillsUsed) ? t.skillsUsed : []),
  ].filter((x): x is string => typeof x === "string");
  const haystackMatches = (parts: readonly unknown[]): boolean =>
    !needle || parts.map((p) => (typeof p === "string" ? p : "")).join("\n").toLowerCase().includes(needle);
  const taskMatches = (t: ExportRecord): boolean => {
    if (ws && t.workspaceId !== ws) return false;
    if (instance && t.instanceId !== instance && t.ownerInstanceId !== instance) return false;
    if (role && t.role !== role && t.baseRole !== role) return false;
    if (model && !exportModelMatches(t.modelUsed, t.actualModelUsed, model)) return false;
    if (status && !exportStatusMatches(t.status, status)) return false;
    // R02 attempt drill-down: exact model+variant and exact attempt status on
    // the SAME recorded attempt; no fabricated memberships for legacy tasks
    // without an attempt ledger, and failed/timed_out stay distinct.
    if (attemptModel || attemptStatus) {
      const attempts = Array.isArray(t.attempts) ? t.attempts : [];
      const matchesAttempt = attempts.some(
        (attempt: unknown) =>
          isExportRecord(attempt) &&
          (!attemptModel || attempt.model === attemptModel) &&
          (!attemptStatus || attempt.status === attemptStatus),
      );
      if (!matchesAttempt) return false;
    }
    if (batch && (t.batchId ?? null) !== batch) return false;
    if (skill && !skillsOf(t).includes(skill)) return false;
    if (cutoff !== null) { const at = recordTime(t, ["finishedAt", "updatedAt", "startedAt"]); if (at === null || at < cutoff) return false; }
    return haystackMatches([t.taskId, t.role, t.baseRole, t.modelUsed, t.actualModelUsed, t.status, t.errorCategory, t.summaryExcerpt]);
  };
  const liveMatches = (t: ExportRecord): boolean => {
    if (ws && t.workspaceId !== ws) return false;
    if (instance && t.instanceId !== instance) return false;
    if (role && t.role !== role && t.baseRole !== role) return false;
    if (model && !exportModelMatches(t.modelUsed, null, model)) return false;
    if (status && !exportStatusMatches(t.status, status)) return false;
    if (cutoff !== null) { const at = recordTime(t, ["startedAt", "lastEventAt"]); if (at === null || at < cutoff) return false; }
    return haystackMatches([t.taskId, t.role, t.baseRole, t.modelUsed, t.status, t.phase]);
  };
  const filterList = (v: unknown, ok: (r: ExportRecord) => boolean): ExportRecord[] =>
    Array.isArray(v) ? v.filter((x): x is ExportRecord => isExportRecord(x) && ok(x)) : [];
  const tasks = filterList(source.tasks, taskMatches);
  const taskSummaries = Array.isArray(source.taskSummaries) ? filterList(source.taskSummaries, taskMatches) : tasks;
  const originalTaskIds = new Set<string>();
  for (const t of filterList(source.tasks, () => true)) if (typeof t.taskId === "string") originalTaskIds.add(t.taskId);
  for (const t of filterList(source.taskSummaries, () => true)) if (typeof t.taskId === "string") originalTaskIds.add(t.taskId);
  const keptTaskIds = new Set<string>();
  for (const t of [...tasks, ...taskSummaries]) if (typeof t.taskId === "string") keptTaskIds.add(t.taskId);
  // Live/lease rows have no batch/skill/attempt fields: when those filters are
  // active a row survives only if its task summary survived (or it has no summary).
  const joinFiltered = (taskId: unknown): boolean =>
    (!batch && !skill && !attemptModel && !attemptStatus) || !originalTaskIds.has(String(taskId)) || keptTaskIds.has(String(taskId));
  const liveTasks = filterList(source.liveTasks, (t) => liveMatches(t) && joinFiltered(t.taskId));
  const keptLiveIds = new Set(liveTasks.map((t) => String(t.taskId)));
  const batches = Array.isArray(source.batches) ? filterBatchManifests(source.batches,
    (m) => {
      if (ws && m.workspaceId !== ws) return false;
      if (instance && m.instanceId !== instance) return false;
      if (batch && m.batchId !== batch) return false;
      if (cutoff !== null) { const at = recordTime(m, ["finishedAt", "updatedAt", "createdAt"]); if (at === null || at < cutoff) return false; }
      return true;
    },
    (item, m) => {
      if (batch && m.batchId !== batch) return false;
      if (ws && (item.workspaceId ?? m.workspaceId) !== ws) return false;
      if (instance && m.instanceId !== instance) return false;
      if (role && item.role !== role) return false;
      if (model && !exportModelMatches(item.modelUsed ?? null, null, model)) return false;
      if (status && !exportStatusMatches(item.status, status)) return false;
      if (cutoff !== null) { const at = recordTime(item, ["finishedAt", "startedAt"]) ?? recordTime(m, ["createdAt"]); if (at !== null && at < cutoff) return false; }
      if (needle && !haystackMatches([item.itemId, item.taskId, item.role, item.modelUsed, item.status, item.errorCategory, item.errorExcerpt])) return false;
      if ((skill || attemptModel || attemptStatus) && typeof item.taskId !== "string") return false;
      if ((batch || skill || attemptModel || attemptStatus) && typeof item.taskId === "string" && originalTaskIds.has(item.taskId) && !keptTaskIds.has(item.taskId)) return false;
      return true;
    }) : undefined;
  const leases = filterList(source.leases, (l) => {
    if (ws && l.workspaceId !== ws) return false;
    if (instance && l.ownerInstanceId !== instance && l.instanceId !== instance) return false;
    if (needle && !(typeof l.taskId === "string" && l.taskId.toLowerCase().includes(needle))) return false;
    if (cutoff !== null) { const at = recordTime(l, ["acquiredAt"]); if (at !== null && at < cutoff) return false; }
    return joinFiltered(l.taskId);
  });
  const instances: ExportRecord[] = [];
  if (Array.isArray(source.instances)) {
    for (const inst of source.instances) {
      if (!isExportRecord(inst) || (instance && inst.instanceId !== instance)) continue;
      const nestedRaw = Array.isArray(inst.tasks) ? inst.tasks : [];
      const nested = nestedRaw.filter((x): x is ExportRecord =>
        isExportRecord(x) && (keptTaskIds.has(String(x.taskId)) || keptLiveIds.has(String(x.taskId))));
      if (nested.length === 0 && nestedRaw.length > 0) continue; // selected scope has no rows in this instance
      instances.push({ ...inst, tasks: nested, taskCount: nested.length });
    }
  }
  const workspaces: ExportRecord[] = [];
  if (Array.isArray(source.workspaces)) {
    for (const wsrc of source.workspaces) {
      if (!isExportRecord(wsrc) || (ws && wsrc.workspaceId !== ws)) continue;
      const wid = typeof wsrc.workspaceId === "string" ? wsrc.workspaceId : "";
      const wTasks = tasks.filter((t) => t.workspaceId === wid);
      const wLive = liveTasks.filter((t) => t.workspaceId === wid);
      const ids = [...new Set([...wTasks.map((t) => t.instanceId ?? t.ownerInstanceId), ...wLive.map((t) => t.instanceId)]
        .filter((x): x is string => typeof x === "string" && Boolean(x)))].sort();
      if (instance && !ids.includes(instance)) continue;
      workspaces.push({ ...wsrc, taskCount: wTasks.length, liveTaskCount: wLive.length, instanceIds: ids });
    }
  }
  const attentionSrc = Array.isArray(source.attention) ? source.attention
    : Array.isArray(source.attentionItems) ? source.attentionItems : undefined;
  const attention = attentionSrc?.filter((x): x is ExportRecord =>
    isExportRecord(x) && (keptTaskIds.has(String(x.taskId)) || keptLiveIds.has(String(x.taskId))));
  const hotCount = tasks.filter((t) => t.storageTier === "hot").length;
  const next: ExportRecord = { ...source, tasks, liveTasks, leases, instances, workspaces };
  if (batches !== undefined) next.batches = batches;
  if (Array.isArray(source.taskSummaries)) next.taskSummaries = taskSummaries;
  if (attention !== undefined) { next.attention = attention; next.attentionItems = attention; }
  if (isExportRecord(source.counts)) {
    next.counts = {
      ...source.counts, totalTasks: tasks.length, liveTasks: liveTasks.length, instances: instances.length,
      leases: leases.length, workspaces: workspaces.length,
      attention: attention !== undefined ? attention.length : source.counts.attention,
      hotCount, coldCount: tasks.length - hotCount,
    };
  }
  if (isExportRecord(source.retentionStats)) {
    next.retentionStats = { ...source.retentionStats, hotCount, coldCount: tasks.length - hotCount, totalRetained: tasks.length };
  }
  return next;
}

function exportFilename(scope: string | undefined, extension: string): string {
  const slug = (scope ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = "maestro-control-center-export";
  return slug ? `${base}-${slug}.${extension}` : `${base}.${extension}`;
}

export function buildJsonExport(snapshot: unknown, opts: JsonExportOptions = {}): JsonExportResult {
  const safe = buildRedactedExportSnapshot(snapshot, { includeT2: opts.includeT2 === true });
  const body = `${JSON.stringify(safe, null, 2)}\n`;
  return {
    filename: exportFilename(opts.scope, "json"),
    contentType: "application/json; charset=utf-8",
    body,
  };
}
