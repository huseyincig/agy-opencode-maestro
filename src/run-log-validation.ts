import type { EffortLevel, ErrorCategory, TaskStatus, TokenUsage } from "./types.js";
import type {
  PersistedAttemptRecord,
  PersistedTaskRecord,
  PersistedTokenPresence,
} from "./run-log-lock.js";

export const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
const ROTATION_REASONS = new Set(["policy_or_model_drift", "context_saturated", "session_unarchive_failed", "session_unavailable", "worktree_removed"]);
const ATTEMPT_STATUSES = new Set(["completed", "failed", "timed_out", "cancelled", "needs_input", "empty", "skipped"]);
const ERROR_CATEGORIES = new Set<ErrorCategory>(["model_policy", "rate_limit", "timeout", "cancelled", "boundary_violation", "permission", "provider_error", "validation", "unknown"]);
const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const TASK_STATUSES = new Set<TaskStatus>(["queued", "running", "needs_input", "completed", "empty", "failed", "timed_out", "cancelled"]);
const EFFORT_LEVELS = new Set<EffortLevel>(["fast", "balanced", "deep"]);

function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && EFFORT_LEVELS.has(value as EffortLevel);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (!value || typeof value !== "object") return false;
  const tokens = value as Record<string, unknown>;
  return ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"].every((key) => isFiniteNumber(tokens[key]));
}

function isVerificationSummary(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const summary = value as Record<string, unknown>;
  if (typeof summary.ok !== "boolean") return false;
  if (summary.commands !== undefined && !isStringArray(summary.commands)) return false;
  if (summary.failedTests !== undefined && !isStringArray(summary.failedTests)) return false;
  if (summary.verifiedByToolEvents !== undefined && typeof summary.verifiedByToolEvents !== "boolean") return false;
  return true;
}

function isStructuredFinding(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.severity !== "string" || typeof item.message !== "string") return false;
  if (item.file !== undefined && typeof item.file !== "string") return false;
  if (item.line !== undefined && !isFiniteNumber(item.line)) return false;
  return true;
}

function isStructuredVerification(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.ok !== undefined && typeof v.ok !== "boolean") return false;
  if (v.passed !== undefined && !isFiniteNumber(v.passed)) return false;
  if (v.failed !== undefined && !isFiniteNumber(v.failed)) return false;
  if (v.skipped !== undefined && !isFiniteNumber(v.skipped)) return false;
  if (v.failingTests !== undefined && !isStringArray(v.failingTests)) return false;
  if (v.verifiedByToolEvents !== undefined && typeof v.verifiedByToolEvents !== "boolean") return false;
  if (v.verificationEvidence !== undefined && !["complete", "partial", "none"].includes(String(v.verificationEvidence))) return false;
  if (v.verifiedCommands !== undefined) {
    if (!Array.isArray(v.verifiedCommands)) return false;
    for (const cmd of v.verifiedCommands) {
      if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) return false;
      const rec = cmd as Record<string, unknown>;
      if (typeof rec.command !== "string") return false;
      if (rec.exitCode !== undefined && !isFiniteNumber(rec.exitCode)) return false;
    }
  }
  return true;
}

function isStructuredTaskOutput(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const out = value as Record<string, unknown>;
  if (out.findings !== undefined && (!Array.isArray(out.findings) || !out.findings.every(isStructuredFinding))) return false;
  if (out.verification !== undefined && !isStructuredVerification(out.verification)) return false;
  return true;
}

export function isTokenPresence(value: unknown): value is PersistedTokenPresence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const presence = value as Record<string, unknown>;
  const valid = (field: unknown): boolean => typeof field === "string" && (TOKEN_FIELDS as readonly string[]).includes(field);
  return Array.isArray(presence.reported) && presence.reported.every(valid)
    && Array.isArray(presence.omitted) && presence.omitted.every(valid);
}

export function isPersistedAttemptRecord(value: unknown): value is PersistedAttemptRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const attempt = value as Record<string, unknown>;
  if (!isFiniteNumber(attempt.seq) || attempt.seq < 0) return false;
  if (typeof attempt.model !== "string" || attempt.model.length === 0) return false;
  if (typeof attempt.status !== "string" || !ATTEMPT_STATUSES.has(attempt.status)) return false;
  if (!isFiniteNumber(attempt.durationMs) || attempt.durationMs < 0) return false;
  if (attempt.credentialLabel !== undefined && typeof attempt.credentialLabel !== "string") return false;
  if (attempt.errorCategory !== undefined && !ERROR_CATEGORIES.has(attempt.errorCategory as ErrorCategory)) return false;
  if (attempt.queueMs !== undefined && !isFiniteNumber(attempt.queueMs)) return false;
  if (attempt.startedAt !== undefined && !isFiniteNumber(attempt.startedAt)) return false;
  if (attempt.endedAt !== undefined && !isFiniteNumber(attempt.endedAt)) return false;
  if (attempt.sessionId !== undefined && typeof attempt.sessionId !== "string") return false;
  if (attempt.retryOfSeq !== undefined && !isFiniteNumber(attempt.retryOfSeq)) return false;
  return true;
}

const OPTIONAL_STRING_RECORD_KEYS = [
  "sessionId", "lockRoot", "worktreePath", "worktreeExecDir", "worktreeBase", "worktreeBaseRevision", "worktreeBaselineTree",
  "collaborationGroupId", "agent", "explicitAgent", "ownerInstanceId", "ownerPidStartTime", "writeLeaseId", "actualModelUsed", "permissionHash",
  "costProvenance", "pendingQuestion", "error", "errorCategory", "fallbackReason", "sourceRevision",
  "batchId", "batchItemId", "rotationReason", "integrationState",
] as const;
const OPTIONAL_EFFORT_RECORD_KEYS = ["resolvedEffort"] as const;
const OPTIONAL_NUMBER_RECORD_KEYS = ["updatedAt", "finishedAt", "ownerPid", "turnGeneration", "queueMs", "executionMs", "permissionRejectionCount", "executionStartedAt", "batchWave", "dependencyWaitMs"] as const;
const OPTIONAL_BOOL_RECORD_KEYS = ["writeScopeRecorded", "needsReconciliation", "boundaryViolation", "fallbackUsed", "truncated", "sessionReused"] as const;
const OPTIONAL_STRING_ARRAY_RECORD_KEYS = [
  "workspaceRoots", "writeScope", "requestedSkills", "skillsInjected", "skillsRecommended", "skillsUsed", "warnings",
  "dependsOnTaskIds", "handoffFromTaskIds", "previousSessionIds",
] as const;

function hasRequiredTaskFields(record: Record<string, unknown>): boolean {
  return (
    typeof record.taskId === "string" && SAFE_TASK_ID_RE.test(record.taskId)
    && typeof record.role === "string" && record.role.length > 0
    && typeof record.baseRole === "string" && record.baseRole.length > 0
    && typeof record.cwd === "string"
    && typeof record.modelUsed === "string"
    && typeof record.status === "string" && TASK_STATUSES.has(record.status as TaskStatus)
    && isFiniteNumber(record.startedAt) && isFiniteNumber(record.durationMs) && isFiniteNumber(record.toolCount)
    && isTokenUsage(record.tokens) && isFiniteNumber(record.costUsd)
    && isStringArray(record.filesChanged)
    && typeof record.summaryExcerpt === "string" && typeof record.logPath === "string"
  );
}

function isContractSummary(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && typeof (value as Record<string, unknown>).ok === "boolean";
}

function hasValidOptionalTaskFields(record: Record<string, unknown>): boolean {
  if (record.contract !== undefined && !isContractSummary(record.contract)) return false;
  if (!OPTIONAL_NUMBER_RECORD_KEYS.every((k) => record[k] === undefined || isFiniteNumber(record[k]))) return false;
  if (!OPTIONAL_STRING_RECORD_KEYS.every((k) => record[k] === undefined || typeof record[k] === "string")) return false;
  if (!OPTIONAL_BOOL_RECORD_KEYS.every((k) => record[k] === undefined || typeof record[k] === "boolean")) return false;
  if (!OPTIONAL_STRING_ARRAY_RECORD_KEYS.every((k) => record[k] === undefined || isStringArray(record[k]))) return false;
  if (!OPTIONAL_EFFORT_RECORD_KEYS.every((k) => record[k] === undefined || isEffortLevel(record[k]))) return false;
  if (record.rotationReason !== undefined && !ROTATION_REASONS.has(String(record.rotationReason))) return false;
  if (record.routing !== undefined) {
    if (!record.routing || typeof record.routing !== "object" || Array.isArray(record.routing)) return false;
    const routing = record.routing as Record<string, unknown>;
    if (routing.resolvedEffort !== undefined && !isEffortLevel(routing.resolvedEffort)) return false;
    if (
      routing.preferredVariant !== undefined &&
      routing.preferredVariant !== null &&
      typeof routing.preferredVariant !== "string"
    ) return false;
  }
  if (record.structured !== undefined && !isStructuredTaskOutput(record.structured)) return false;
  if (record.verification !== undefined && !isVerificationSummary(record.verification)) return false;
  if (record.tokenPresence !== undefined && !isTokenPresence(record.tokenPresence)) return false;
  if (record.attempts !== undefined && (!Array.isArray(record.attempts) || !record.attempts.every(isPersistedAttemptRecord))) return false;
  if (record.fileFingerprints !== undefined) {
    if (!record.fileFingerprints || typeof record.fileFingerprints !== "object" || Array.isArray(record.fileFingerprints)) return false;
    for (const v of Object.values(record.fileFingerprints as Record<string, unknown>)) if (typeof v !== "string") return false;
  }
  return true;
}

/** F22 + N36: validate record identity and nested durable shapes without dropping damaged records in strict mode. */
export function isPersistedTaskRecord(value: unknown): value is PersistedTaskRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return hasRequiredTaskFields(record) && hasValidOptionalTaskFields(record);
}

/** Rebuilds only the G02/G03/G08 extension fields in bounded, canonical form for persistence. */
export function sanitizePersistedExtensions(record: PersistedTaskRecord): Partial<PersistedTaskRecord> {
  const out: Partial<PersistedTaskRecord> = {};
  const boundIds = (values: string[] | undefined, max: number): string[] | undefined => {
    if (!values || values.length === 0) return undefined;
    const seen = new Set<string>(); const ids: string[] = [];
    for (const raw of values) { const id = String(raw).trim(); if (id && !seen.has(id)) { seen.add(id); ids.push(id.slice(0, 128)); } if (ids.length >= max) break; }
    return ids.length > 0 ? ids : undefined;
  };
  const dependsOnTaskIds = boundIds(record.dependsOnTaskIds, 20);
  const handoffFromTaskIds = boundIds(record.handoffFromTaskIds, 20);
  const previousSessionIds = boundIds(record.previousSessionIds, 10);
  if (record.batchId) out.batchId = record.batchId.slice(0, 64);
  if (record.batchItemId) out.batchItemId = record.batchItemId.slice(0, 64);
  if (isFiniteNumber(record.batchWave) && record.batchWave >= 0) out.batchWave = Math.trunc(record.batchWave);
  if (dependsOnTaskIds) out.dependsOnTaskIds = dependsOnTaskIds;
  if (handoffFromTaskIds) out.handoffFromTaskIds = handoffFromTaskIds;
  if (isFiniteNumber(record.dependencyWaitMs) && record.dependencyWaitMs >= 0) out.dependencyWaitMs = Math.trunc(record.dependencyWaitMs);
  if (previousSessionIds) out.previousSessionIds = previousSessionIds;
  if (record.rotationReason && ROTATION_REASONS.has(record.rotationReason)) out.rotationReason = record.rotationReason;
  if (isFiniteNumber(record.executionStartedAt)) out.executionStartedAt = Math.trunc(record.executionStartedAt);
  if (record.tokenPresence && isTokenPresence(record.tokenPresence)) {
    const reported = TOKEN_FIELDS.filter((f) => record.tokenPresence!.reported.includes(f));
    const omitted = TOKEN_FIELDS.filter((f) => record.tokenPresence!.omitted.includes(f) && !reported.includes(f));
    out.tokenPresence = { reported: [...reported], omitted: [...omitted] };
  }
  if (record.attempts && record.attempts.length > 0) {
    out.attempts = record.attempts.slice(0, 10).flatMap((attempt) => {
      if (!isPersistedAttemptRecord(attempt)) return [];
      const label = attempt.credentialLabel && !/^cred_[A-Za-z0-9]/.test(attempt.credentialLabel) ? attempt.credentialLabel.slice(0, 64) : undefined;
      return [{
        seq: Math.trunc(attempt.seq), model: attempt.model.slice(0, 120), ...(label ? { credentialLabel: label } : {}),
        status: attempt.status, ...(attempt.errorCategory ? { errorCategory: attempt.errorCategory } : {}),
        durationMs: Math.max(0, Math.trunc(attempt.durationMs)),
        ...(isFiniteNumber(attempt.queueMs) ? { queueMs: Math.max(0, Math.trunc(attempt.queueMs)) } : {}),
        ...(isFiniteNumber(attempt.startedAt) ? { startedAt: Math.trunc(attempt.startedAt) } : {}),
        ...(isFiniteNumber(attempt.endedAt) ? { endedAt: Math.trunc(attempt.endedAt) } : {}),
        ...(attempt.sessionId ? { sessionId: attempt.sessionId.slice(0, 128) } : {}),
        ...(isFiniteNumber(attempt.retryOfSeq) ? { retryOfSeq: Math.trunc(attempt.retryOfSeq) } : {}),
      }];
    });
  }
  return out;
}
