// Normalizes GET /api/tasks/:id into the flat shape the Task Detail screen
// renders. The endpoint nests the persisted summary under `task` (mirrored in
// `summary`/`persisted`) and adds `lineage`, `attempts`, `tokens`,
// `tokenPresence`, `verification` and `sessionId` at the top level. A flat
// payload (older shape / fixtures) is accepted unchanged.
import type {
  DetailContract,
  DetailTask,
  DetailTokenUsage,
  DetailToolCounts,
  DetailVerification,
} from "./detail-types.js";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
}

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegInt(value: unknown): number | null {
  const n = finiteNumber(value);
  return n === null ? null : Math.max(0, Math.trunc(n));
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeTokens(value: unknown): DetailTokenUsage | null | undefined {
  if (value === null) return null;
  const src = rec(value);
  if (!src) return undefined;
  const out: DetailTokenUsage = {};
  for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"] as const) {
    if (key in src && src[key] !== undefined) out[key] = finiteNumber(src[key]);
  }
  return out;
}

function normalizeVerification(value: unknown): DetailVerification | null | undefined {
  if (value === null) return null;
  const src = rec(value);
  if (!src) return undefined;
  const out: DetailVerification = { ok: typeof src.ok === "boolean" ? src.ok : null };
  const commands = stringList(src.commands);
  if (commands) out.commands = commands;
  const failedTests = stringList(src.failedTests);
  if (failedTests) out.failedTests = failedTests;
  if (typeof src.verifiedByToolEvents === "boolean") out.verifiedByToolEvents = src.verifiedByToolEvents;
  return out;
}

function normalizeToolCounts(value: unknown): DetailToolCounts | null | undefined {
  if (value === null) return null;
  const src = rec(value);
  if (!src) return undefined;
  return {
    read: nonNegInt(src.read) ?? 0,
    write: nonNegInt(src.write) ?? 0,
    shell: nonNegInt(src.shell) ?? 0,
    other: nonNegInt(src.other) ?? 0,
  };
}

function normalizeContract(value: unknown): DetailContract | null | undefined {
  if (value === null) return null;
  const src = rec(value);
  if (!src || typeof src.ok !== "boolean") return undefined;
  const out: DetailContract = { ok: src.ok };
  const data = rec(src.data);
  if (data) out.data = data;
  if (src.dataOmitted === true) out.dataOmitted = true;
  if (Array.isArray(src.errors)) {
    out.errors = src.errors.flatMap((entry) => {
      const err = rec(entry);
      if (!err || typeof err.path !== "string" || typeof err.message !== "string") return [];
      return [{ path: err.path, message: err.message }];
    });
  }
  return out;
}

const TOP_LEVEL_KEYS = [
  "attempts", "tokens", "tokenPresence", "verification", "sessionId", "acceptance", "workspaceId",
  "error", "errorCategory", "filesChanged", "filesChangedCount", "warnings", "costUsd",
  "costProvenance", "summaryExcerpt", "integrationState", "hasWorktree", "boundaryViolation",
  "needsReconciliation", "pendingQuestion", "requestedSkills", "skillsInjected",
  "skillsRecommended", "skillsUsed", "lastTool", "toolCounts", "touchedFiles",
  "touchedCount", "lastBreadcrumb", "liveStatus", "livePhase", "lastEventAt", "stale", "liveness",
] as const;

const LIVE_ACTIVITY_KEYS = [
  "lastTool", "toolCounts", "touchedFiles", "touchedCount", "lastBreadcrumb",
  "reasoningChars", "outputChars", "activeBackgroundJobs", "toolCount", "lastEventAt",
  "stale", "liveness",
] as const;

export function normalizeTaskDetail(raw: unknown): DetailTask {
  const top = rec(raw) ?? {};
  const base = rec(top.task) ?? rec(top.summary) ?? rec(top.persisted) ?? top;
  const merged: Rec = { ...base };
  const lineage = rec(top.lineage);
  if (lineage) {
    for (const [k, v] of Object.entries(lineage)) if (present(v)) merged[k] = v;
  }
  for (const key of TOP_LEVEL_KEYS) {
    if (present(top[key])) merged[key] = top[key];
  }
  const live = rec(top.liveTask) ?? rec(top.live);
  if (live) {
    for (const key of LIVE_ACTIVITY_KEYS) {
      if (present(live[key])) merged[key] = live[key];
    }
    if (typeof live.status === "string" && live.status) merged.liveStatus = live.status;
    if (typeof live.phase === "string" && live.phase) merged.livePhase = live.phase;
  }
  if (!present(merged.taskId) && typeof top.taskId === "string") merged.taskId = top.taskId;

  // Output contract: accept top-level `structured.contract` (or a safe `contract` projection).
  const structured = rec(top.structured) ?? rec(merged.structured);
  if (structured && present(structured.contract)) merged.contract = structured.contract;
  else if (present(top.contract)) merged.contract = top.contract;
  if ("structured" in merged) delete merged.structured;
  if ("contract" in merged) {
    const normalized = normalizeContract(merged.contract);
    if (normalized === undefined) delete merged.contract;
    else merged.contract = normalized;
  }

  // Files changed: keep an array + derive an honest count from it.
  if (Array.isArray(merged.filesChanged)) {
    const files = stringList(merged.filesChanged) ?? [];
    merged.filesChanged = files;
    merged.filesChangedCount = files.length;
  } else if ("filesChanged" in merged) {
    delete merged.filesChanged;
  }
  if ("filesChangedCount" in merged) {
    const count = nonNegInt(merged.filesChangedCount);
    if (count === null) delete merged.filesChangedCount;
    else merged.filesChangedCount = count;
  }

  if ("verification" in merged) {
    const normalized = normalizeVerification(merged.verification);
    if (normalized === undefined) delete merged.verification;
    else merged.verification = normalized;
  }
  if ("warnings" in merged) {
    const warnings = stringList(merged.warnings);
    if (warnings) merged.warnings = warnings;
    else delete merged.warnings;
  }
  if ("tokens" in merged) {
    const normalized = normalizeTokens(merged.tokens);
    if (normalized === undefined) delete merged.tokens;
    else merged.tokens = normalized;
  }
  if ("tokenPresence" in merged) {
    if (merged.tokenPresence === null) {
      merged.tokenPresence = null;
    } else {
      const presence = rec(merged.tokenPresence);
      if (!presence) delete merged.tokenPresence;
      else {
        merged.tokenPresence = {
          reported: stringList(presence.reported) ?? [],
          omitted: stringList(presence.omitted) ?? [],
        };
      }
    }
  }
  for (const key of ["error", "errorCategory"] as const) {
    if (key in merged) merged[key] = typeof merged[key] === "string" ? merged[key] : null;
  }
  if ("costUsd" in merged) merged.costUsd = finiteNumber(merged.costUsd);
  if ("costProvenance" in merged && typeof merged.costProvenance !== "string") merged.costProvenance = "unknown";

  if ("toolCounts" in merged) {
    const normalized = normalizeToolCounts(merged.toolCounts);
    if (normalized === undefined) delete merged.toolCounts;
    else merged.toolCounts = normalized;
  }
  if ("touchedFiles" in merged) {
    const files = stringList(merged.touchedFiles);
    if (files) merged.touchedFiles = files;
    else delete merged.touchedFiles;
  }
  if (Array.isArray(merged.touchedFiles)) {
    const explicit = nonNegInt(merged.touchedCount);
    merged.touchedCount = Math.max(explicit ?? 0, (merged.touchedFiles as string[]).length);
  } else if ("touchedCount" in merged) {
    const count = nonNegInt(merged.touchedCount);
    if (count === null || count === 0) delete merged.touchedCount;
    else merged.touchedCount = count;
  }
  for (const key of ["lastTool", "lastBreadcrumb", "liveStatus", "livePhase", "liveness"] as const) {
    if (key in merged && typeof merged[key] !== "string") merged[key] = null;
  }
  for (const key of ["reasoningChars", "outputChars", "activeBackgroundJobs", "toolCount", "lastEventAt"] as const) {
    if (key in merged) merged[key] = finiteNumber(merged[key]);
  }
  return merged as unknown as DetailTask;
}
