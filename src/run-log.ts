import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  acquireIndexLock,
  parseIndexRecords,
  releaseIndexLock,
  type PersistedTaskRecord,
  type PersistedVerificationSummary,
} from "./run-log-lock.js";
import { ensurePrivateDir, redactText, redactValue, writeFileAtomicPrivate } from "./security.js";
import { compactLedgerRecord, enforceIndexByteBudget, isProtectedRecord, MAX_INDEX_BYTES } from "./run-log-compact.js";
import { sanitizePersistedExtensions } from "./run-log-validation.js";

export type { PersistedTaskRecord } from "./run-log-lock.js";
export { CURRENT_PROCESS_START_TIME, isOwnerProcessAlive, isProcessAlive } from "./run-log-lock.js";
export { compactAttempts, compactLedgerRecord, enforceIndexByteBudget, MAX_INDEX_BYTES } from "./run-log-compact.js";

export interface RunLogEntry {
  ts: string;
  type: string;
  summary?: string;
  data?: unknown;
}

interface RunLogEntryWithLine extends RunLogEntry { line: number; }
interface ReadParams { limit: number; isTail: boolean; tailCount: number; startCursor: number; }
interface TailItem { raw: string; line: number; }
interface ReadState { entries: RunLogEntryWithLine[]; tailRing: TailItem[]; totalLines: number; }
interface ReadLogsResult { entries: RunLogEntryWithLine[]; nextCursor: number; totalLines: number; logPath: string; }
interface LogFile { full: string; taskId: string; mtimeMs: number; }

const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_PERSISTED_SUMMARY_EXCERPT = 4_000;
const DEFAULT_HOT_LOG_RUNS = 50;
const LOG_READ_CHUNK_BYTES = 64 * 1024;

function parseLogLine(raw: string, line: number): RunLogEntryWithLine {
  try {
    const parsed = JSON.parse(raw) as RunLogEntry;
    return { ...parsed, line };
  } catch {
    return { ts: "", type: "raw", summary: raw, line };
  }
}

function sanitizeTextArray(values: string[], maxItems: number, maxChars: number): string[] {
  return values.slice(0, maxItems).map((value) => redactText(value).slice(0, maxChars));
}

function sanitizeVerification(
  summary: PersistedVerificationSummary | undefined,
): PersistedVerificationSummary | undefined {
  if (!summary) return undefined;
  return {
    ok: summary.ok,
    ...(summary.commands ? { commands: sanitizeTextArray(summary.commands, 30, 300) } : {}),
    ...(summary.failedTests ? { failedTests: sanitizeTextArray(summary.failedTests, 30, 200) } : {}),
    ...(summary.verifiedByToolEvents !== undefined ? { verifiedByToolEvents: summary.verifiedByToolEvents } : {}),
  };
}

function sanitizeRecord(record: PersistedTaskRecord): PersistedTaskRecord {
  const { pendingQuestion, error, fallbackReason, ...rest } = record;
  const sanitized: PersistedTaskRecord = {
    ...rest,
    updatedAt: record.updatedAt ?? Date.now(),
    summaryExcerpt: redactText(record.summaryExcerpt).slice(0, MAX_PERSISTED_SUMMARY_EXCERPT),
    ...(typeof pendingQuestion === "string" && pendingQuestion
      ? { pendingQuestion: redactText(pendingQuestion).slice(0, 1000) }
      : {}),
    ...(typeof error === "string" && error ? { error: redactText(error) } : {}),
    ...(typeof fallbackReason === "string" && fallbackReason
      ? { fallbackReason: redactText(fallbackReason).slice(0, 500) }
      : {}),
  };
  // F15: bound and redact persisted recovery/status evidence alongside the task identity.
  if (record.requestedSkills !== undefined) sanitized.requestedSkills = sanitizeTextArray(record.requestedSkills, 50, 200);
  if (record.resolvedEffort === "fast" || record.resolvedEffort === "balanced" || record.resolvedEffort === "deep") {
    sanitized.resolvedEffort = record.resolvedEffort;
  } else {
    delete sanitized.resolvedEffort;
  }
  if (record.skillsInjected) sanitized.skillsInjected = sanitizeTextArray(record.skillsInjected, 50, 200);
  if (record.skillsRecommended) sanitized.skillsRecommended = sanitizeTextArray(record.skillsRecommended, 50, 200);
  if (record.skillsUsed) sanitized.skillsUsed = sanitizeTextArray(record.skillsUsed, 50, 200);
  if (record.warnings) sanitized.warnings = sanitizeTextArray(record.warnings, 50, 500);
  if (record.structured) sanitized.structured = redactValue(record.structured);
  const verification = sanitizeVerification(record.verification);
  if (verification) sanitized.verification = verification;
  // G02/G03/G08: replace any unbounded extension fields carried via `rest` with bounded forms.
  const extensions = sanitizePersistedExtensions(record);
  for (const key of ["batchId", "batchItemId", "batchWave", "dependsOnTaskIds", "handoffFromTaskIds", "dependencyWaitMs", "previousSessionIds", "rotationReason", "executionStartedAt", "tokenPresence", "attempts"] as const) {
    if (key in extensions) sanitized[key] = extensions[key] as never;
    else delete sanitized[key];
  }
  return sanitized;
}

function partitionRecords(
  sorted: PersistedTaskRecord[],
  activeIds: Set<string>,
  maxRetainedRuns: number,
  hotLogLimit: number,
): { retained: PersistedTaskRecord[]; logPruned: PersistedTaskRecord[] } {
  // Two-tier retention:
  // - Hot tier (protected + newest hotLogLimit terminal records): full index record + full .jsonl log file.
  // - Cold ledger tier (older terminal records up to maxRetainedRuns): compact index record, .jsonl pruned.
  // - Beyond maxRetainedRuns: evicted from index.json and .jsonl pruned.
  const retained: PersistedTaskRecord[] = [];
  const logPruned: PersistedTaskRecord[] = [];
  const effectiveHot = Math.max(1, Math.min(hotLogLimit, maxRetainedRuns));
  let nonProtectedKept = 0;
  for (const item of sorted) {
    if (isProtectedRecord(item, activeIds)) {
      retained.push(item);
      continue;
    }
    if (retained.length < maxRetainedRuns) {
      nonProtectedKept++;
      if (nonProtectedKept <= effectiveHot) {
        retained.push(item);
      } else {
        retained.push(compactLedgerRecord(item));
        logPruned.push(item);
      }
    } else {
      logPruned.push(item);
    }
  }
  return { retained, logPruned };
}

function pruneUnindexedLogs(files: LogFile[], opts: { activeIds: Set<string>; retainedIndexIds: Set<string>; protectTaskId?: string; maxUnindexed: number }): void {
  let unindexedKept = 0;
  for (const file of files) {
    if (opts.activeIds.has(file.taskId) || opts.retainedIndexIds.has(file.taskId)) {
      continue;
    }
    if (file.taskId === opts.protectTaskId) {
      unindexedKept++;
      continue;
    }
    if (unindexedKept < opts.maxUnindexed) {
      unindexedKept++;
      continue;
    }
    try {
      fs.unlinkSync(file.full);
    } catch {
      // ignore
    }
  }
}

function readLogsParams(opts: { cursor?: number; tail?: number; limit?: number }): ReadParams {
  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
  const isTail = typeof opts.tail === "number" && opts.tail > 0;
  const tailCount = isTail ? Math.min(Math.trunc(opts.tail!), 200) : 0;
  const startCursor = !isTail && typeof opts.cursor === "number" && opts.cursor >= 0 ? Math.trunc(opts.cursor) : 0;
  return { limit, isTail, tailCount, startCursor };
}

function streamLogLines(logPath: string, onLine: (rawLine: string) => void): void {
  const fd = fs.openSync(logPath, "r");
  try {
    const buf = Buffer.allocUnsafe(LOG_READ_CHUNK_BYTES);
    // B15.1: Use StringDecoder so multi-byte UTF-8 sequences split across chunks never corrupt.
    const decoder = new StringDecoder("utf8");
    let leftover = "";

    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, LOG_READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      const chunk = leftover + decoder.write(buf.subarray(0, bytesRead));
      const parts = chunk.split("\n");
      leftover = parts.pop() ?? "";
      for (const p of parts) {
        onLine(p);
      }
    }
    decoder.end();
    // F50: A fragment without a newline terminator is an incomplete JSONL record. Never emit it
    // and never advance the line cursor past it, so the next read observes the completed record
    // exactly once after the writer appends the rest of the line.
  } finally {
    fs.closeSync(fd);
  }
}

function collectLogLine(rawLine: string, state: ReadState, params: ReadParams): void {
  if (rawLine.trim().length === 0) return;
  const idx = state.totalLines++;
  if (params.isTail) {
    if (state.tailRing.length >= params.tailCount) {
      state.tailRing.shift();
    }
    state.tailRing.push({ raw: rawLine, line: idx });
    return;
  }
  if (idx >= params.startCursor && state.entries.length < params.limit) {
    state.entries.push(parseLogLine(rawLine, idx));
  }
}

function finalizeRead(state: ReadState, params: ReadParams, logPath: string): ReadLogsResult {
  if (!params.isTail) {
    const nextCursor = Math.min(state.totalLines, params.startCursor + state.entries.length);
    return { entries: state.entries, nextCursor, totalLines: state.totalLines, logPath };
  }

  const slice = state.tailRing.slice(-params.limit);
  for (const item of slice) {
    state.entries.push(parseLogLine(item.raw, item.line));
  }
  const nextCursor = state.entries.length > 0 ? state.entries[state.entries.length - 1].line + 1 : state.totalLines;
  return { entries: state.entries, nextCursor, totalLines: state.totalLines, logPath };
}

export class RunLogStore {
  private readonly runsDir: string;
  private maxRetainedRuns: number;
  private readonly hotLogLimit: number;
  private getActiveTaskIds?: () => Set<string>;

  constructor(dataDir: string, maxRetainedRuns = 200, hotLogLimit = DEFAULT_HOT_LOG_RUNS) {
    this.runsDir = path.join(dataDir, "runs");
    this.maxRetainedRuns = Math.max(1, maxRetainedRuns);
    this.hotLogLimit = Math.max(1, Math.trunc(hotLogLimit));
  }

  setMaxRetainedRuns(limit: number): void {
    if (Number.isFinite(limit)) this.maxRetainedRuns = Math.max(1, Math.min(1_000, Math.trunc(limit)));
  }

  setActiveTaskIdsProvider(fn: () => Set<string>): void {
    this.getActiveTaskIds = fn;
  }

  getLogPath(taskId: string): string {
    if (!SAFE_TASK_ID_RE.test(taskId)) {
      throw new Error(`Invalid taskId for run log: "${taskId}"`);
    }
    return path.join(this.runsDir, `${taskId}.jsonl`);
  }

  getIndexPath(): string {
    return path.join(this.runsDir, "index.json");
  }

  // F31: Delegate lock acquisition (owner token + stale reclamation) and token/inode-checked
  // release to run-log-lock so a contender can never delete a lock it does not own.
  private withIndexLock<T>(fn: () => T): T {
    ensurePrivateDir(this.runsDir);
    const handle = acquireIndexLock(`${this.getIndexPath()}.lock`);
    try {
      return fn();
    } finally {
      releaseIndexLock(handle);
    }
  }

  loadIndex(opts: { strict?: boolean } = {}): PersistedTaskRecord[] {
    const indexPath = this.getIndexPath();
    let rawText: string;
    try {
      rawText = fs.readFileSync(indexPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      if (opts.strict) {
        throw new Error(`Run-log index "${indexPath}" is unreadable: ${(err as Error).message}`);
      }
      return [];
    }
    return parseIndexRecords(rawText, opts.strict === true, indexPath);
  }

  getTaskRecord(taskId: string): PersistedTaskRecord | undefined {
    if (!SAFE_TASK_ID_RE.test(taskId)) return undefined;
    return this.loadIndex().find((r) => r.taskId === taskId);
  }

  private removeEvictedLogs(evicted: PersistedTaskRecord[], activeIds: Set<string>): void {
    for (const item of evicted) {
      if (isProtectedRecord(item, activeIds)) continue;
      try {
        const p = this.getLogPath(item.taskId);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  }

  saveTaskRecord(record: PersistedTaskRecord, opts: { strict?: boolean } = {}): void {
    if (!SAFE_TASK_ID_RE.test(record.taskId)) return;
    try {
      // B10 + D005: Serialize index.json read-modify-write and NEVER overwrite a corrupt/unreadable index.
      this.withIndexLock(() => {
        const activeIds = this.getActiveTaskIds?.() ?? new Set<string>();
        const existing = this.loadIndex({ strict: true }).filter((r) => r.taskId !== record.taskId);
        const sanitized = sanitizeRecord(record);
        const sorted = [sanitized, ...existing].sort(
          (a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0),
        );
        const { retained: partitioned, logPruned } = partitionRecords(sorted, activeIds, this.maxRetainedRuns, this.hotLogLimit);
        const retained = enforceIndexByteBudget(partitioned, MAX_INDEX_BYTES, activeIds);

        writeFileAtomicPrivate(this.getIndexPath(), `${JSON.stringify(retained, null, 2)}\n`);

        // Remove JSONL files for cold-tier and evicted records in lockstep
        this.removeEvictedLogs(logPruned, activeIds);
      });
    } catch (err) {
      if (!opts.strict) return;
      throw new Error(
        `Failed to durably persist task "${record.taskId}" to run-log index: ${redactText(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }

  append(taskId: string, entry: RunLogEntry): string {
    ensurePrivateDir(this.runsDir);
    const filePath = this.getLogPath(taskId);
    const isNewFile = !fs.existsSync(filePath);

    const sanitized: RunLogEntry = {
      ts: entry.ts,
      type: entry.type,
      ...(entry.summary !== undefined ? { summary: redactText(entry.summary) } : {}),
      ...(entry.data !== undefined ? { data: redactValue(entry.data) } : {}),
    };

    const line = `${JSON.stringify(sanitized)}\n`;
    fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
    if (isNewFile) {
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(filePath, 0o600);
        } catch {
          // ignore chmod errors
        }
      }
      // Always prune across all platforms (including Windows), protecting the file just created
      this.pruneOldRuns(taskId);
    }
    return filePath;
  }

  private listLogFiles(protectTaskId?: string): LogFile[] {
    return fs
      .readdirSync(this.runsDir)
      // N10b: Collaboration audit logs are owned by CollaborationStore; never prune them as unindexed task logs.
      .filter((f) => f.endsWith(".jsonl") && !f.startsWith("collab-"))
      .map((f) => {
        const full = path.join(this.runsDir, f);
        const taskId = f.slice(0, -".jsonl".length);
        return { full, taskId, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => {
        if (protectTaskId && a.taskId === protectTaskId) return -1;
        if (protectTaskId && b.taskId === protectTaskId) return 1;
        return b.mtimeMs - a.mtimeMs;
      });
  }

  pruneOldRuns(protectTaskId?: string): void {
    try {
      if (!fs.existsSync(this.runsDir)) return;
      const activeIds = this.getActiveTaskIds?.() ?? new Set<string>();
      // M20: index.json is the single owner of retention for indexed tasks.
      // Never delete a .jsonl file belonging to an active, indexed, or currently written task; only prune unindexed orphan logs.
      // F22: Read the index strictly. If it is corrupt/unreadable or holds malformed records,
      // abort pruning entirely so protected logs and the corrupt bytes are preserved.
      const indexed = this.loadIndex({ strict: true });
      const effectiveHot = Math.max(1, Math.min(this.hotLogLimit, this.maxRetainedRuns));
      const hotIndexIds = new Set<string>();
      let hotTerminal = 0;
      for (const rec of indexed) {
        if (isProtectedRecord(rec, activeIds)) {
          hotIndexIds.add(rec.taskId);
        } else if (hotTerminal < effectiveHot) {
          hotTerminal++;
          hotIndexIds.add(rec.taskId);
        }
      }
      const maxUnindexed = indexed.length > 0
        ? Math.max(0, this.maxRetainedRuns - indexed.length)
        : this.maxRetainedRuns;

      pruneUnindexedLogs(this.listLogFiles(protectTaskId), {
        activeIds,
        retainedIndexIds: hotIndexIds,
        protectTaskId,
        maxUnindexed,
      });
    } catch {
      // ignore pruning errors
    }
  }

  readLogs(taskId: string, opts: { cursor?: number; tail?: number; limit?: number } = {}): ReadLogsResult {
    // N10a: Collaboration group audit logs require workspace-authorized aom_collab_read, never aom_task_logs.
    if (taskId.startsWith("collab-")) {
      throw new Error(`Invalid taskId "${taskId}": collaboration group logs must be read through aom_collab_read.`);
    }
    const logPath = this.getLogPath(taskId);
    if (!fs.existsSync(logPath)) {
      return { entries: [], nextCursor: 0, totalLines: 0, logPath };
    }

    // F12: Chunked streaming reader — bounded O(limit) memory even on multi-MB JSONL logs
    const params = readLogsParams(opts);
    const state: ReadState = { entries: [], tailRing: [], totalLines: 0 };
    streamLogLines(logPath, (line) => collectLogLine(line, state, params));
    return finalizeRead(state, params, logPath);
  }
}

export function truncateSummary(text: string, maxChars: number, logPath: string): { summary: string; truncated: boolean } {
  const safeMax = Math.max(200, Math.trunc(maxChars));
  if (text.length <= safeMax) {
    return { summary: text, truncated: false };
  }
  const fullNotice = `\n\n...[truncated at ${safeMax} chars; full lossless archive at ${logPath} — inspect with aom_task_logs]`;
  const shortNotice = `\n\n...[truncated at ${safeMax} chars; inspect with aom_task_logs]`;
  const notice = fullNotice.length < safeMax - 40 ? fullNotice : shortNotice;
  const sliceLen = Math.max(0, safeMax - notice.length);
  return {
    summary: `${text.slice(0, sliceLen)}${notice}`.slice(0, safeMax),
    truncated: true,
  };
}
