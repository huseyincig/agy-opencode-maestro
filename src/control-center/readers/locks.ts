import fs from "node:fs";
import path from "node:path";
import { redactText } from "../../security.js";
import { ApiError } from "../security/project.js";

// Lock-free lease reader (P03 §3.1): enumerates `<dataDir>/locks/*.json`
// read-only. It never creates the locks directory, never writes, and never
// touches any writer lock file; transient torn reads during a writer's
// atomic rename fall back to the last known-good parsed state per file.

export const LEASE_MAX_BYTES_PER_FILE = 256 * 1024;
export const LEASE_MAX_SCOPES = 50;

export interface LeaseSummary {
  leaseId?: string;
  lockRoot: string;
  workspaceName: string;
  taskId: string;
  ownerPid: number;
  ownerInstanceId: string;
  acquiredAt: number;
  reconciling: boolean;
  stale: boolean;
  writeScope: string[];
}

interface CacheSlot {
  mtimeMs: number;
  size: number;
  ino: number;
  summaries: LeaseSummary[];
}

const cache = new Map<string, CacheSlot>();

export function clearLeaseCache(): void {
  cache.clear();
}

export function clearLeasesCache(): void {
  cache.clear();
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function strField(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function numField(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const asNum = Number(value);
      if (Number.isFinite(asNum)) return asNum;
      const asDate = Date.parse(value);
      if (Number.isFinite(asDate)) return asDate;
    }
  }
  return undefined;
}

function boolField(rec: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    if (typeof rec[key] === "boolean") return rec[key] as boolean;
  }
  return false;
}

function scopeField(rec: Record<string, unknown>): string[] {
  for (const key of ["canonicalScopes", "writeScope", "scopes"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) return [value];
    if (Array.isArray(value)) {
      return value
        .filter((s): s is string => typeof s === "string")
        .slice(0, LEASE_MAX_SCOPES)
        .map((s) => redactText(s).slice(0, 2000));
    }
  }
  return [];
}

function workspaceNameFor(rec: Record<string, unknown>, lockRoot: string): string {
  const explicit = strField(rec, "workspaceName", "workspace");
  if (explicit) return redactText(explicit).slice(0, 200);
  const source = strField(rec, "canonicalDir") ?? lockRoot;
  const base = path.basename(source.replace(/\\/g, "/"));
  const name = base && base !== "/" && base !== "." ? base : "workspace";
  return redactText(name).slice(0, 200);
}

function toSummary(raw: unknown): LeaseSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const ownerPid = numField(rec, "pid", "ownerPid");
  const taskId = strField(rec, "taskId");
  const lockRootRaw = strField(rec, "lockRoot") ?? strField(rec, "canonicalDir");
  if (ownerPid === undefined || (!taskId && !lockRootRaw)) return null;
  const leaseId = strField(rec, "leaseId", "id");
  const acquiredAt = numField(rec, "startedAt", "acquiredAt") ?? 0;
  const summary: LeaseSummary = {
    ...(leaseId ? { leaseId: redactText(leaseId).slice(0, 200) } : {}),
    lockRoot: redactText(lockRootRaw ?? "").slice(0, 2000),
    workspaceName: workspaceNameFor(rec, lockRootRaw ?? ""),
    taskId: redactText(taskId ?? "").slice(0, 200),
    ownerPid,
    ownerInstanceId: redactText(strField(rec, "instanceId", "ownerInstanceId") ?? "").slice(0, 200),
    acquiredAt,
    reconciling: boolField(rec, "needsReconciliation", "reconciling"),
    stale: !isPidAlive(ownerPid),
    writeScope: scopeField(rec),
  };
  return summary;
}

function cloneSummaries(summaries: LeaseSummary[]): LeaseSummary[] {
  return summaries.map((s) => ({ ...s, writeScope: [...s.writeScope] }));
}

function parseLeaseFile(filePath: string): LeaseSummary[] | null {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return null; // ENOENT mid-rename or transient read failure
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null; // torn read during atomic rename: caller keeps last-good
  }
  const records = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  const summaries: LeaseSummary[] = [];
  for (const record of records) {
    const summary = toSummary(record);
    if (summary) summaries.push(summary);
  }
  return summaries;
}

function readLeaseFileWithStamp(filePath: string): { summaries: LeaseSummary[] | null; stamp: CacheSlot | null } {
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: fs.Stats;
    try {
      before = fs.statSync(filePath);
    } catch {
      return { summaries: null, stamp: null };
    }
    if (!before.isFile() || before.size > LEASE_MAX_BYTES_PER_FILE) {
      return { summaries: null, stamp: null };
    }
    const summaries = parseLeaseFile(filePath);
    let after: fs.Stats | null = null;
    try {
      after = fs.statSync(filePath);
    } catch {
      after = null;
    }
    const unchanged =
      after !== null && after.mtimeMs === before.mtimeMs && after.size === before.size && after.ino === before.ino;
    if (unchanged || attempt === 1) {
      return {
        summaries,
        stamp: summaries ? { mtimeMs: before.mtimeMs, size: before.size, ino: before.ino, summaries } : null,
      };
    }
    // File changed mid-read (atomic rename in progress): retry once.
  }
  return { summaries: null, stamp: null };
}

/**
 * Read sanitized summaries of every active lease under `<dataDir>/locks`.
 * Missing directory or files yield no leases; unreadable files are skipped
 * (or served from the mtime cache's last-good state). Read-only throughout.
 */
export function readActiveLeases(dataDir: string): LeaseSummary[] {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new ApiError("validation", "dataDir is required");
  }
  const locksDir = path.join(dataDir, "locks");
  let names: string[];
  try {
    names = fs.readdirSync(locksDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new ApiError("source_unavailable", "Lease directory is unavailable");
  }
  const files = names
    .filter((name) => name.endsWith(".json"))
    .sort();
  const seenPaths = new Set<string>();
  const out: LeaseSummary[] = [];
  for (const name of files) {
    const filePath = path.join(locksDir, name);
    seenPaths.add(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      cache.delete(filePath); // vanished (e.g. released lease): prune cache
      continue;
    }
    if (!stat.isFile() || stat.size > LEASE_MAX_BYTES_PER_FILE) continue;
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
      out.push(...cloneSummaries(cached.summaries));
      continue;
    }
    const { summaries, stamp } = readLeaseFileWithStamp(filePath);
    if (summaries && stamp) {
      cache.set(filePath, stamp);
      out.push(...cloneSummaries(summaries));
    } else if (cached) {
      out.push(...cloneSummaries(cached.summaries)); // last-good on transient failure
    }
  }
  for (const key of [...cache.keys()]) {
    if (!seenPaths.has(key)) cache.delete(key);
  }
  out.sort((a, b) => a.acquiredAt - b.acquiredAt || String(a.leaseId ?? "").localeCompare(String(b.leaseId ?? "")));
  return out;
}

export interface LocksReader {
  readActiveLeases(): LeaseSummary[];
  read(): LeaseSummary[];
  clearCache(): void;
}

/** Bound reader for callers that prefer a factory over the free function. */
export function createLocksReader(dataDir: string): LocksReader {
  const read = (): LeaseSummary[] => readActiveLeases(dataDir);
  return { readActiveLeases: read, read, clearCache: clearLeaseCache };
}
