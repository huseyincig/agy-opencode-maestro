import fs from "node:fs";
import path from "node:path";
import { redactText } from "../../security.js";
import { ApiError } from "../security/project.js";
import { openRegularFile } from "./safe-read.js";

// Bounded, lock-free collaboration reader (P03 §3.1). Mirrors the on-disk
// convention in src/runner/collaboration.ts: `collab-<groupId>.jsonl` inside
// the runs directory. Groups read from disk belong to a (possibly previous)
// process lifetime, so they are always reported as historical.

export const COLLAB_GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
export const COLLAB_MAX_BYTES = 256 * 1024;
export const COLLAB_CACHE_MAX_ENTRIES = 32;

export interface CollabEntryPublic {
  id: string;
  groupId: string;
  from: { taskId?: string; role: string; turn?: number };
  to?: string;
  kind: string;
  topic?: string;
  text: string;
  references?: Array<Record<string, unknown>>;
  replyTo?: string;
  supersedes?: string;
  supersededBy?: string;
  replayId?: string;
  createdAt: number;
  [key: string]: unknown;
}

export interface CollabGroupResult {
  groupId: string;
  entries: CollabEntryPublic[];
  unresolvedQuestions: CollabEntryPublic[];
  unresolvedBlockers: CollabEntryPublic[];
  questions: CollabEntryPublic[];
  blockers: CollabEntryPublic[];
  unresolvedQuestionCount: number;
  blockerCount: number;
  entryCount: number;
  historical: true;
  status: "closed";
  truncated: boolean;
  totalSizeBytes: number;
}

export interface CollabReader {
  readGroup(groupId: string): CollabGroupResult;
  read(groupId: string): CollabGroupResult;
  get(groupId: string): CollabGroupResult;
  getGroup(groupId: string): CollabGroupResult;
  load(groupId: string): CollabGroupResult;
  clearCache(): void;
  cacheSize(): number;
}

const VALID_KINDS = new Set(["evidence", "inform", "question", "answer", "blocker"]);

interface CacheSlot {
  groupId: string;
  result: CollabGroupResult;
}

function assertValidGroupId(groupId: string): void {
  if (typeof groupId !== "string" || !COLLAB_GROUP_ID_RE.test(groupId)) {
    throw new ApiError("validation", "Invalid collaboration groupId");
  }
}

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

function cloneResult(result: CollabGroupResult): CollabGroupResult {
  try {
    return structuredClone(result);
  } catch {
    return JSON.parse(JSON.stringify(result)) as CollabGroupResult;
  }
}

function toEntry(parsed: Record<string, unknown>, groupId: string): CollabEntryPublic | null {
  const from = parsed.from as Record<string, unknown> | null;
  if (
    typeof parsed.id !== "string" ||
    typeof parsed.groupId !== "string" ||
    parsed.groupId !== groupId ||
    !from ||
    typeof from !== "object" ||
    typeof from.role !== "string" ||
    typeof parsed.kind !== "string" ||
    !VALID_KINDS.has(parsed.kind) ||
    typeof parsed.text !== "string" ||
    typeof parsed.createdAt !== "number" ||
    !Number.isFinite(parsed.createdAt)
  ) {
    return null;
  }
  return redactStrings(parsed, new Set()) as CollabEntryPublic;
}

function emptyResult(groupId: string, totalSizeBytes: number, truncated: boolean): CollabGroupResult {
  return {
    groupId,
    entries: [],
    unresolvedQuestions: [],
    unresolvedBlockers: [],
    questions: [],
    blockers: [],
    unresolvedQuestionCount: 0,
    blockerCount: 0,
    entryCount: 0,
    historical: true,
    status: "closed",
    truncated,
    totalSizeBytes,
  };
}

export function createCollabReader(runsDir: string): CollabReader {
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new ApiError("validation", "runsDir is required");
  }
  // LRU keyed by groupId + mtime/size stamp; Map insertion order is the LRU order.
  const cache = new Map<string, CacheSlot>();

  function cacheGet(key: string): CollabGroupResult | undefined {
    const slot = cache.get(key);
    if (!slot) return undefined;
    cache.delete(key);
    cache.set(key, slot);
    return cloneResult(slot.result);
  }

  function cachePut(key: string, groupId: string, result: CollabGroupResult): void {
    // Drop superseded stamps for the same group before inserting the fresh one.
    for (const existing of [...cache.keys()]) {
      if (cache.get(existing)?.groupId === groupId) cache.delete(existing);
    }
    cache.set(key, { groupId, result: cloneResult(result) });
    while (cache.size > COLLAB_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value as string;
      cache.delete(oldest);
    }
  }

  function readGroup(groupId: string): CollabGroupResult {
    assertValidGroupId(groupId);
    const filePath = path.join(runsDir, `collab-${groupId}.jsonl`);
    const opened = openRegularFile(filePath, { maxBytes: COLLAB_MAX_BYTES, allowOversize: true });
    if (!opened.ok) {
      if (opened.reason === "not_found") return emptyResult(groupId, 0, false);
      if (opened.reason === "symlink" || opened.reason === "not_regular") return emptyResult(groupId, 0, false);
      throw new ApiError("source_unavailable", "Collaboration log is unavailable");
    }
    try {
      const stat = opened.stat;
      const cacheKey = `${groupId}:${stat.mtimeMs}:${stat.size}`;
      const hit = cacheGet(cacheKey);
      if (hit) return hit;
      const totalSizeBytes = stat.size;
      const truncated = totalSizeBytes > COLLAB_MAX_BYTES;
      const readLength = Math.min(COLLAB_MAX_BYTES, totalSizeBytes);
      const buf = Buffer.allocUnsafe(readLength);
      let read = 0;
      while (read < readLength) {
        const n = fs.readSync(opened.fd, buf, read, readLength - read, read);
        if (n <= 0) break;
        read += n;
      }
      const text = buf.subarray(0, read).toString("utf8");
      const rawLines = text.split("\n");
      // Drop the unterminated tail fragment when the byte cap cut a line.
      if (truncated && rawLines.length > 0) rawLines.pop();
      const entries: CollabEntryPublic[] = [];
      const byId = new Map<string, CollabEntryPublic>();
      for (const line of rawLines) {
        if (!line.trim()) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // malformed / partial line: skip
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const entry = toEntry(parsed, groupId);
        if (!entry) continue;
        entries.push(entry);
        byId.set(entry.id, entry);
      }
      // Reconstruct supersession links recorded only via `supersedes`.
      for (const entry of entries) {
        if (typeof entry.supersedes === "string") {
          const prev = byId.get(entry.supersedes);
          if (prev) prev.supersededBy = entry.id;
        }
      }
      const answered = new Set(
        entries
          .filter((e) => e.kind === "answer" && !e.supersededBy && typeof e.replyTo === "string")
          .map((e) => e.replyTo as string),
      );
      const unresolvedQuestions = entries.filter(
        (e) => e.kind === "question" && !e.supersededBy && !answered.has(e.id),
      );
      const unresolvedBlockers = entries.filter((e) => e.kind === "blocker" && !e.supersededBy);
      const result: CollabGroupResult = {
        groupId,
        entries,
        unresolvedQuestions,
        unresolvedBlockers,
        questions: unresolvedQuestions,
        blockers: unresolvedBlockers,
        unresolvedQuestionCount: unresolvedQuestions.length,
        blockerCount: unresolvedBlockers.length,
        entryCount: entries.length,
        historical: true,
        status: "closed",
        truncated,
        totalSizeBytes,
      };
      cachePut(cacheKey, groupId, result);
      return cloneResult(result);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError("source_unavailable", "Collaboration log is unavailable");
    } finally {
      try { fs.closeSync(opened.fd); } catch { /* ignore */ }
    }
  }

  return {
    readGroup,
    read: readGroup,
    get: readGroup,
    getGroup: readGroup,
    load: readGroup,
    clearCache(): void {
      cache.clear();
    },
    cacheSize(): number {
      return cache.size;
    },
  };
}

/** One-shot convenience wrapper around createCollabReader. */
export function readCollabGroup(runsDir: string, groupId: string): CollabGroupResult {
  return createCollabReader(runsDir).readGroup(groupId);
}
