// On-disk Control Center sessions. Only hashes are stored: never raw cookie or
// CSRF tokens. Reads fail closed; writes are atomic and owner-only (0600).
import fs from "node:fs";
import { writeFileAtomic } from "../security.js";

const MAX_STORE_BYTES = 64 * 1024;
const MAX_STORED_SESSIONS = 32;
const HASH_HEX_RE = /^[0-9a-f]{64}$/;

export interface SessionRecord {
  sessionId: string;
  tokenHashHex: string;
  csrfHashHex: string;
  createdAt: number;
  lastSeenAt: number;
}

function isPrivateRegularFile(st: fs.Stats): boolean {
  if (!st.isFile() || st.size > MAX_STORE_BYTES) return false;
  if (process.platform === "win32") return true;
  return st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
}

function readPrivateFile(filePath: string): string | null {
  const before = fs.lstatSync(filePath);
  if (!isPrivateRegularFile(before)) return null;
  // O_NONBLOCK keeps a FIFO swapped in after lstat from hanging startup.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!isPrivateRegularFile(opened) || opened.ino !== before.ino || opened.dev !== before.dev) return null;
    const buffer = Buffer.alloc(MAX_STORE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > MAX_STORE_BYTES ? null : buffer.toString("utf8", 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function toRecord(value: unknown): SessionRecord | null {
  if (!value || typeof value !== "object") return null;
  const { sessionId, tokenHashHex, csrfHashHex, createdAt, lastSeenAt } = value as Record<string, unknown>;
  if (typeof tokenHashHex !== "string" || !HASH_HEX_RE.test(tokenHashHex)) return null;
  if (typeof csrfHashHex !== "string" || !HASH_HEX_RE.test(csrfHashHex)) return null;
  if (sessionId !== tokenHashHex.slice(0, 24) || !isTimestamp(createdAt) || !isTimestamp(lastSeenAt)) return null;
  return { sessionId, tokenHashHex, csrfHashHex, createdAt, lastSeenAt };
}

/** Returns [] for a missing, unsafe, oversized or malformed store. */
export function loadSessionRecords(filePath: string): SessionRecord[] {
  try {
    const text = readPrivateFile(filePath);
    if (text === null) return [];
    const parsed = JSON.parse(text) as { version?: unknown; sessions?: unknown } | null;
    if (parsed?.version !== 1 || !Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_STORED_SESSIONS) return [];
    const records = parsed.sessions.map(toRecord);
    return records.every((r): r is SessionRecord => r !== null) ? records : [];
  } catch {
    return [];
  }
}

/** Emptying the file needs no write access to its directory, unlike rename or unlink. */
function truncatePrivateFile(filePath: string): void {
  const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    if (isPrivateRegularFile(fs.fstatSync(fd))) fs.ftruncateSync(fd, 0);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Best effort: a failed write never breaks the live session. The old file is
 * removed (or emptied) instead, so a revoked session cannot come back from stale data.
 */
export function saveSessionRecords(filePath: string, records: SessionRecord[], expiredBefore: number): void {
  const sessions = records
    .filter((r) => r.lastSeenAt >= expiredBefore)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.createdAt - a.createdAt)
    .slice(0, MAX_STORED_SESSIONS);
  try {
    writeFileAtomic(filePath, `${JSON.stringify({ version: 1, sessions })}\n`, { fileMode: 0o600 });
  } catch {
    try {
      fs.unlinkSync(filePath);
    } catch {
      try { truncatePrivateFile(filePath); } catch { /* absent or file not writable */ }
    }
  }
}
