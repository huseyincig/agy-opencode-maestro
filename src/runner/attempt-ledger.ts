import type { PersistedAttemptRecord, AttemptStatus } from "../run-log-lock.js";
import type { ErrorCategory, ModelRef, TaskStatus } from "../types.js";

export type { PersistedAttemptRecord, AttemptStatus } from "../run-log-lock.js";

export const MAX_PERSISTED_ATTEMPTS = 10;

/** Clone attempt records so later attempts/resumes never mutate an earlier TaskResult. */
export function cloneAttempts(attempts: PersistedAttemptRecord[]): PersistedAttemptRecord[] {
  return attempts.map((attempt) => ({ ...attempt }));
}

export interface BeginAttemptOptions {
  model: string;
  credentialLabel?: string;
  queueMs?: number;
  startedAt?: number;
  sessionId?: string;
  retryOfSeq?: number;
}

export interface FinishAttemptPatch {
  status: AttemptStatus;
  durationMs?: number;
  endedAt?: number;
  errorCategory?: ErrorCategory;
  sessionId?: string;
  credentialLabel?: string;
  model?: string;
}

/** Caps the ledger at MAX_PERSISTED_ATTEMPTS, preserving the earliest and latest attempts. */
export function capAttempts(attempts: PersistedAttemptRecord[]): PersistedAttemptRecord[] {
  if (attempts.length <= MAX_PERSISTED_ATTEMPTS) return [...attempts];
  const headCount = Math.floor(MAX_PERSISTED_ATTEMPTS / 2);
  const tailCount = MAX_PERSISTED_ATTEMPTS - headCount;
  return [...attempts.slice(0, headCount), ...attempts.slice(-tailCount)];
}

export function nextAttemptSeq(attempts: PersistedAttemptRecord[] | undefined): number {
  if (!attempts || attempts.length === 0) return 0;
  return Math.max(...attempts.map((a) => a.seq)) + 1;
}

function sanitizeLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  if (!trimmed || /^cred_[A-Za-z0-9]/.test(trimmed)) return undefined;
  return trimmed.slice(0, 64);
}

/** Credential label only for OpenCode Go attempts; never an API key or credential id. */
export function credentialLabelForModel(
  model: ModelRef | string,
  getActiveCredentialLabel: () => string | undefined,
): string | undefined {
  const providerID = typeof model === "string" ? model.split("/")[0] : model.providerID;
  if (providerID !== "opencode-go") return undefined;
  try { return sanitizeLabel(getActiveCredentialLabel()); } catch { return undefined; }
}

export function beginAttempt(
  attempts: PersistedAttemptRecord[],
  opts: BeginAttemptOptions,
): PersistedAttemptRecord {
  const record: PersistedAttemptRecord = {
    seq: nextAttemptSeq(attempts),
    model: opts.model.slice(0, 120),
    ...(sanitizeLabel(opts.credentialLabel) ? { credentialLabel: sanitizeLabel(opts.credentialLabel) } : {}),
    status: "failed",
    durationMs: 0,
    ...(opts.queueMs !== undefined ? { queueMs: Math.max(0, Math.trunc(opts.queueMs)) } : {}),
    ...(opts.startedAt !== undefined ? { startedAt: Math.trunc(opts.startedAt) } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId.slice(0, 128) } : {}),
    ...(opts.retryOfSeq !== undefined ? { retryOfSeq: Math.trunc(opts.retryOfSeq) } : {}),
  };
  attempts.push(record);
  const capped = capAttempts(attempts);
  attempts.length = 0;
  attempts.push(...capped);
  return attempts.find((a) => a.seq === record.seq) ?? record;
}

export function appendAttempt(attempts: PersistedAttemptRecord[], record: PersistedAttemptRecord): PersistedAttemptRecord {
  attempts.push(record);
  const capped = capAttempts(attempts);
  attempts.length = 0;
  attempts.push(...capped);
  return record;
}

export function finishAttempt(
  attempts: PersistedAttemptRecord[] | undefined,
  seq: number,
  patch: FinishAttemptPatch,
): PersistedAttemptRecord | undefined {
  const record = attempts?.find((a) => a.seq === seq);
  if (!record) return undefined;
  record.status = patch.status;
  if (patch.durationMs !== undefined) record.durationMs = Math.max(0, Math.trunc(patch.durationMs));
  if (patch.endedAt !== undefined) record.endedAt = Math.trunc(patch.endedAt);
  if (patch.errorCategory) record.errorCategory = patch.errorCategory;
  if (patch.sessionId) record.sessionId = patch.sessionId.slice(0, 128);
  if (patch.model) record.model = patch.model.slice(0, 120);
  const label = sanitizeLabel(patch.credentialLabel);
  if (label) record.credentialLabel = label;
  return record;
}

export function recordSkippedAttempt(
  attempts: PersistedAttemptRecord[],
  opts: BeginAttemptOptions & { errorCategory?: ErrorCategory; durationMs?: number },
): PersistedAttemptRecord {
  const record = beginAttempt(attempts, opts);
  record.status = "skipped";
  record.durationMs = Math.max(0, Math.trunc(opts.durationMs ?? 0));
  if (opts.errorCategory) record.errorCategory = opts.errorCategory;
  return record;
}

export function statusFromTaskStatus(status: TaskStatus): AttemptStatus {
  switch (status) {
    case "completed": return "completed";
    case "needs_input": return "needs_input";
    case "empty": return "empty";
    case "timed_out": return "timed_out";
    case "cancelled": return "cancelled";
    default: return "failed";
  }
}

/** Cold shape: drops startedAt/endedAt/sessionId/queueMs, keeps the durable attempt identity. */
export function compactAttemptRecord(attempt: PersistedAttemptRecord): PersistedAttemptRecord {
  return {
    seq: attempt.seq,
    model: attempt.model.slice(0, 120),
    ...(attempt.credentialLabel ? { credentialLabel: attempt.credentialLabel.slice(0, 64) } : {}),
    status: attempt.status,
    ...(attempt.errorCategory ? { errorCategory: attempt.errorCategory } : {}),
    durationMs: attempt.durationMs,
    ...(attempt.retryOfSeq !== undefined ? { retryOfSeq: attempt.retryOfSeq } : {}),
  };
}
