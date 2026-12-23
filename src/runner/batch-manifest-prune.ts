import fs from "node:fs";
import path from "node:path";
import { isOwnerProcessAlive } from "../run-log-lock.js";

const BATCH_ID_RE = /^bat_[a-zA-Z0-9_-]{4,80}$/;
const MAX_MANIFEST_BYTES = 64 * 1024;
const STALE_RUNNING_MS = 24 * 60 * 60 * 1000;
// Timestamps below this floor are legacy/handcrafted fixtures, not real wall-clock ages.
const REALISTIC_EPOCH_FLOOR_MS = 946_684_800_000;

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface PruneEntry {
  name: string;
  running: boolean;
  staleRunning: boolean;
  ts: number;
  mtimeMs: number;
}

function runningOwnerDead(parsed: Record<string, unknown>): boolean {
  const pid = finiteOrNull(parsed.ownerPid);
  if (pid === null || pid <= 0 || pid === process.pid) return false;
  const startTime = typeof parsed.ownerPidStartTime === "string" ? parsed.ownerPidStartTime : undefined;
  return !isOwnerProcessAlive(pid, { expectedStartTime: startTime });
}

function isStaleRunning(parsed: Record<string, unknown>, ts: number, nowMs: number): boolean {
  if (runningOwnerDead(parsed)) return true;
  return ts >= REALISTIC_EPOCH_FLOOR_MS && nowMs - ts > STALE_RUNNING_MS;
}

export function pruneBatchDirUnlocked(
  batchesDir: string,
  maxRetainedRuns: number,
  nowMs: number = Date.now(),
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(batchesDir);
  } catch {
    return [];
  }
  const entries: PruneEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const batchId = name.slice(0, -".json".length);
    if (!BATCH_ID_RE.test(batchId)) continue;
    const filePath = path.join(batchesDir, name);
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      let parsed: Record<string, unknown> = {};
      try {
        if (st.size <= MAX_MANIFEST_BYTES) {
          parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
      const ts = finiteOrNull(parsed.updatedAt) ?? finiteOrNull(parsed.createdAt) ?? st.mtimeMs;
      const running = parsed.status === "running";
      entries.push({
        name,
        running,
        staleRunning: running && isStaleRunning(parsed, ts, nowMs),
        ts,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore disappearing or unreadable entries
    }
  }
  const removed: string[] = [];
  const unlink = (name: string) => {
    try {
      fs.unlinkSync(path.join(batchesDir, name));
      removed.push(name);
    } catch {
      // ignore
    }
  };
  const candidates: PruneEntry[] = [];
  for (const entry of entries) {
    if (entry.staleRunning) unlink(entry.name);
    else candidates.push(entry);
  }
  candidates.sort((a, b) => b.ts - a.ts || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const keep = new Set<string>();
  let keptCount = 0;
  for (const entry of candidates) {
    if (entry.running || keptCount < maxRetainedRuns) {
      keep.add(entry.name);
      keptCount++;
    }
  }
  for (const entry of candidates) {
    if (!keep.has(entry.name)) unlink(entry.name);
  }
  return removed;
}
