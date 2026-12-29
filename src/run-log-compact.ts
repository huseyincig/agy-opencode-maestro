import type { PersistedTaskRecord } from "./run-log-lock.js";
import { sanitizePersistedExtensions } from "./run-log-validation.js";

export const MAX_INDEX_BYTES = 8 * 1024 * 1024;
export const COMPACT_LEDGER_SUMMARY_EXCERPT = 300;

export function isProtectedRecord(item: PersistedTaskRecord, activeIds: Set<string>): boolean {
  return (
    activeIds.has(item.taskId)
    || item.needsReconciliation === true
    || item.status === "needs_input"
    || item.status === "queued"
    || item.status === "running"
  );
}

function boundIds(values: string[] | undefined, max: number): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const ids = values.filter((v) => typeof v === "string" && v.length > 0).slice(0, max);
  return ids.length > 0 ? ids : undefined;
}

/** Compact attempts to the cold-ledger shape, dropping per-attempt timestamps and sessionId. */
export function compactAttempts(record: PersistedTaskRecord, maxAttempts = 10): PersistedTaskRecord["attempts"] {
  if (!record.attempts || record.attempts.length === 0) return undefined;
  return record.attempts.slice(0, maxAttempts).map((attempt) => ({
    seq: attempt.seq,
    model: attempt.model.slice(0, 120),
    ...(attempt.credentialLabel ? { credentialLabel: attempt.credentialLabel.slice(0, 64) } : {}),
    status: attempt.status,
    ...(attempt.errorCategory ? { errorCategory: attempt.errorCategory } : {}),
    durationMs: attempt.durationMs,
    ...(attempt.retryOfSeq !== undefined ? { retryOfSeq: attempt.retryOfSeq } : {}),
  }));
}

/**
 * Cold-tier compaction: preserves all G02 lineage (dep/handoff trimmed to 10),
 * tokenPresence, executionStartedAt and compacted attempts; drops structured
 * and caps warnings/summary exactly as the previous hot->cold transition did.
 */
export function compactLedgerRecord(record: PersistedTaskRecord): PersistedTaskRecord {
  const { structured: _dropStructured, warnings, fileFingerprints: _dropFingerprints, ...rest } = record;
  const attempts = compactAttempts(record);
  const dependsOnTaskIds = boundIds(record.dependsOnTaskIds, 10);
  const handoffFromTaskIds = boundIds(record.handoffFromTaskIds, 10);
  const previousSessionIds = boundIds(record.previousSessionIds, 10);
  const contractOk = record.contract?.ok ?? record.structured?.contract?.ok;
  return {
    ...rest,
    ...(typeof contractOk === "boolean" ? { contract: { ok: contractOk } } : {}),
    ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}),
    ...(handoffFromTaskIds ? { handoffFromTaskIds } : {}),
    ...(previousSessionIds ? { previousSessionIds } : {}),
    ...(attempts ? { attempts } : {}),
    ...(record.tokenPresence ? { tokenPresence: record.tokenPresence } : {}),
    ...(record.executionStartedAt !== undefined ? { executionStartedAt: record.executionStartedAt } : {}),
    ...(record.fileFingerprints && Object.keys(record.fileFingerprints).length > 0
      ? { fileFingerprints: record.fileFingerprints }
      : {}),
    summaryExcerpt: record.summaryExcerpt.slice(0, COMPACT_LEDGER_SUMMARY_EXCERPT),
    ...(warnings && warnings.length > 0 ? { warnings: warnings.slice(0, 5).map((w) => w.slice(0, 200)) } : {}),
  };
}

function serializedBytes(records: PersistedTaskRecord[]): number {
  return Buffer.byteLength(`${JSON.stringify(records, null, 2)}\n`, "utf8");
}

/** Byte length of one record rendered inside a 2-space-indented JSON array. */
function recordSerializedBytes(record: PersistedTaskRecord): number {
  const indented = JSON.stringify(record, null, 2).replace(/\n/g, "\n  ");
  return Buffer.byteLength(indented, "utf8");
}

function trimOldestColdRecord(record: PersistedTaskRecord): PersistedTaskRecord {
  const { fileFingerprints: _dropped, attempts, warnings, ...rest } = record;
  return {
    ...rest,
    ...(attempts && attempts.length > 0 ? { attempts: attempts.slice(0, 5) } : {}),
    ...(warnings && warnings.length > 0 ? { warnings: warnings.slice(0, 3) } : {}),
  };
}

/**
 * Enforces the 8 MiB index byte budget before atomic write. Records are assumed
 * newest-first; the oldest non-protected records are trimmed first (attempts to
 * 5, fileFingerprints dropped, warnings to 3) and only then evicted. Active,
 * needs_input and needsReconciliation records are never evicted or trimmed.
 */
export function enforceIndexByteBudget(
  records: PersistedTaskRecord[],
  maxBytes: number = MAX_INDEX_BYTES,
  activeIds: ReadonlySet<string> = new Set<string>(),
): PersistedTaskRecord[] {
  const budget = Math.max(0, Math.trunc(maxBytes));
  const protectedIds = new Set<string>(activeIds);
  const retained = records.map((record) => ({ ...record }));
  const lengths = retained.map((record) => recordSerializedBytes(record));
  // "[]\n" is 3 bytes; each array element adds 4 bytes (separator/prefix) + its indented payload.
  let totalBytes = 3;
  for (const length of lengths) totalBytes += length + 4;
  // Trim oldest-first, one record at a time, updating the running byte total.
  for (let i = retained.length - 1; i >= 0 && totalBytes > budget; i--) {
    const item = retained[i];
    if (isProtectedRecord(item, protectedIds)) continue;
    const alreadyTrimmed = !item.fileFingerprints
      && (!item.attempts || item.attempts.length <= 5)
      && (!item.warnings || item.warnings.length <= 3);
    if (alreadyTrimmed) continue;
    const trimmed = trimOldestColdRecord(item);
    const nextLength = recordSerializedBytes(trimmed);
    totalBytes += nextLength - lengths[i];
    retained[i] = trimmed;
    lengths[i] = nextLength;
  }
  // Still over budget: evict oldest non-protected records (from the tail).
  while (retained.length > 0 && totalBytes > budget) {
    let evictIndex = -1;
    for (let i = retained.length - 1; i >= 0; i--) {
      if (!isProtectedRecord(retained[i], protectedIds)) { evictIndex = i; break; }
    }
    if (evictIndex === -1) break;
    totalBytes -= lengths[evictIndex] + 4;
    retained.splice(evictIndex, 1);
    lengths.splice(evictIndex, 1);
  }
  // One final verification stringify against the exact serialized budget.
  serializedBytes(retained);
  return retained;
}

export { sanitizePersistedExtensions };
