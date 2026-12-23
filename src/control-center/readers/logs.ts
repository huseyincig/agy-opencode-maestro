import fs from "node:fs";
import path from "node:path";
import { redactText } from "../../security.js";
import { ApiError } from "../security/project.js";
import { openRegularFile } from "./safe-read.js";

// Bounded, lock-free task-log reader (P03 §3.1): reads at most one 256 KiB
// window per page, never loads a whole multi-MB log into memory, and never
// creates directories or touches any writer lock file.

export const LOG_TASK_ID_RE = /^tsk_[A-Za-z0-9_-]{1,80}$/;
export const MAX_LOG_BYTES = 32 * 1024 * 1024;
export const LOG_PAGE_MAX_BYTES = 256 * 1024;
export const LOG_PAGE_MAX_LINES = 200;
export const LOG_PAGE_DEFAULT_LINES = 200;

export interface ReadTaskLogPageOptions {
  cursor?: string;
  tail?: boolean;
  limit?: number;
  types?: string[];
}

export interface TaskLogPage {
  entries: Array<Record<string, unknown>>;
  nextCursor: string | null;
  prevCursor: string | null;
  truncated: boolean;
  totalSizeBytes: number;
  storageTier: "hot" | "cold";
}

/** Typed refusal for oversized logs; carries the observed byte size. */
export class LogTooLargeError extends ApiError {
  readonly sizeBytes: number;
  constructor(sizeBytes: number) {
    super("log_too_large", `Task log exceeds the ${MAX_LOG_BYTES} byte limit`);
    this.name = "LogTooLargeError";
    this.sizeBytes = sizeBytes;
  }
}

function encodeCursor(byteOffset: number): string {
  return String(Math.max(0, Math.trunc(byteOffset)));
}

/**
 * Cursors are opaque decimal byte offsets (the offset of the next line to
 * read in forward mode, or the exclusive end offset in tail mode). A
 * `v1:<line>:<byte>` cursor is also accepted for forward compatibility,
 * taking the byte component; anything else is a validation error.
 */
function decodeCursor(cursor: string | undefined, fileSize: number): number | null {
  if (cursor === undefined || cursor === null || cursor === "") return null;
  const raw = String(cursor).trim();
  const versioned = /^v1:(\d+):(\d+)$/.exec(raw);
  const digits = versioned ? versioned[2] : /^\d+$/.test(raw) ? raw : null;
  if (digits === null) throw new ApiError("validation", "Invalid log cursor");
  const offset = Number.parseInt(digits as string, 10);
  if (!Number.isFinite(offset) || offset < 0) throw new ApiError("validation", "Invalid log cursor");
  return Math.min(offset, fileSize);
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LOG_PAGE_DEFAULT_LINES;
  return Math.max(1, Math.min(LOG_PAGE_MAX_LINES, Math.trunc(limit)));
}

/** Recursively apply redactText to every string value (keys untouched). */
function redactStrings(value: unknown, seen: Set<object>): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactStrings(item, seen));
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactStrings(child, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

interface WindowLine {
  start: number;
  end: number; // offset just after the terminating newline (or window end)
  raw: string;
  terminated: boolean;
}

/** Split a bounded buffer into lines with absolute byte offsets. */
function splitWindowLines(buf: Buffer, windowStart: number): WindowLine[] {
  const lines: WindowLine[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) {
      lines.push({
        start: windowStart + start,
        end: windowStart + i + 1,
        raw: buf.toString("utf8", start, i).replace(/\r$/, ""),
        terminated: true,
      });
      start = i + 1;
    }
  }
  if (start < buf.length) {
    lines.push({
      start: windowStart + start,
      end: windowStart + buf.length,
      raw: buf.toString("utf8", start, buf.length).replace(/\r$/, ""),
      terminated: false,
    });
  }
  return lines;
}

function readWindow(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(Math.max(0, length));
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, start + read);
    if (n <= 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}

function byteBefore(fd: number, offset: number): number {
  if (offset <= 0) return -1;
  const one = Buffer.allocUnsafe(1);
  const n = fs.readSync(fd, one, 0, 1, offset - 1);
  return n === 1 ? (one[0] as number) : -1;
}

function parseEntry(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return redactStrings(parsed, new Set()) as Record<string, unknown>;
  } catch {
    return null; // malformed / partial line: skip, never fatal
  }
}

/**
 * Read one bounded page of `runsDir/<taskId>.jsonl`.
 *
 * - Forward (default): `cursor` is the byte offset to start from; the next
 *   cursor is the offset just after the last scanned line.
 * - Tail: returns the last page ending at `cursor` (or EOF when omitted);
 *   its `prevCursor` is the start offset of the first returned entry and
 *   can be passed back with `tail: true` to walk backwards.
 * - A missing log file is a cold-tier task: an empty page, not an error.
 */
export function readTaskLogPage(
  runsDir: string,
  taskId: string,
  opts: ReadTaskLogPageOptions = {},
): TaskLogPage {
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new ApiError("validation", "runsDir is required");
  }
  if (typeof taskId !== "string" || !LOG_TASK_ID_RE.test(taskId)) {
    throw new ApiError("validation", "Invalid taskId");
  }
  const filePath = path.join(runsDir, `${taskId}.jsonl`);
  const opened = openRegularFile(filePath, { maxBytes: MAX_LOG_BYTES });
  if (!opened.ok) {
    if (opened.reason === "not_found") {
      return {
        entries: [],
        nextCursor: null,
        prevCursor: null,
        truncated: false,
        totalSizeBytes: 0,
        storageTier: "cold",
      };
    }
    if (opened.reason === "too_large") throw new LogTooLargeError(opened.size ?? 0);
    throw new ApiError("source_unavailable", "Task log is unavailable");
  }
  const totalSizeBytes = opened.stat.size;
  const fd = opened.fd;
  try {
    const limit = clampLimit(opts.limit);
    const typeFilter =
      opts.types && opts.types.length > 0 ? new Set(opts.types.map((t) => String(t))) : null;
    const cursorOffset = decodeCursor(opts.cursor, totalSizeBytes);
    const isTail = opts.tail === true;
    const windowEnd = isTail ? (cursorOffset ?? totalSizeBytes) : totalSizeBytes;
    const windowStart = isTail
      ? Math.max(0, windowEnd - LOG_PAGE_MAX_BYTES)
      : (cursorOffset ?? 0);
    const readLength = Math.min(LOG_PAGE_MAX_BYTES, Math.max(0, windowEnd - windowStart));
    const buf = readWindow(fd, windowStart, readLength);
    const firstComplete = windowStart === 0 || byteBefore(fd, windowStart) === 10;
    const lines = splitWindowLines(buf, windowStart);
    const atEof = windowStart + buf.length >= totalSizeBytes;

    const matches: Array<{ start: number; end: number; entry: Record<string, unknown> }> = [];
    let pageEnd = windowStart;
    let lastScannedEnd = windowStart;
    let firstCompleteStart: number | null = null;
    if (
      !isTail &&
      firstComplete &&
      lines.length === 1 &&
      !(lines[0] as WindowLine).terminated &&
      !atEof
    ) {
      // A single line longer than the whole page window: advance past this
      // window so pagination progresses instead of repeating the same page.
      lastScannedEnd = windowStart + buf.length;
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as WindowLine;
      if (i === 0 && !firstComplete) continue; // fragment of a previous line
      if (!line.terminated && !atEof) continue; // cut off by the byte budget
      if (firstCompleteStart === null) firstCompleteStart = line.start;
      lastScannedEnd = line.end;
      const entry = parseEntry(line.raw);
      if (!entry) continue;
      if (typeFilter && (typeof entry.type !== "string" || !typeFilter.has(entry.type))) continue;
      matches.push({ start: line.start, end: line.end, entry });
      pageEnd = line.end;
      if (!isTail && matches.length >= limit) break;
    }

    if (isTail) {
      const page = matches.slice(-limit);
      const first = page[0];
      const reachedLimit = matches.length >= limit;
      const fallbackBoundary = firstCompleteStart ?? windowStart;
      const boundary = reachedLimit && first ? first.start : fallbackBoundary;
      const prevCursor = boundary > 0 && boundary < windowEnd ? encodeCursor(boundary) : null;
      const nextCursor = windowEnd < totalSizeBytes ? encodeCursor(windowEnd) : null;
      return {
        entries: page.map((m) => m.entry),
        nextCursor,
        prevCursor,
        truncated: prevCursor !== null || nextCursor !== null,
        totalSizeBytes,
        storageTier: "hot",
      };
    }

    const first = matches[0];
    const prevCursor =
      first && first.start > 0 ? encodeCursor(first.start) : null;
    const reachedLimit = matches.length >= limit;
    const scanEnd = reachedLimit ? pageEnd : lastScannedEnd;
    const nextCursor = scanEnd < totalSizeBytes ? encodeCursor(scanEnd) : null;
    return {
      entries: matches.map((m) => m.entry),
      nextCursor,
      prevCursor,
      truncated: nextCursor !== null || prevCursor !== null,
      totalSizeBytes,
      storageTier: "hot",
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("source_unavailable", "Task log is unavailable");
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}
