import fs from "node:fs";
import path from "node:path";
import { parseIndexRecords, type PersistedTaskRecord } from "../../run-log-lock.js";

// Lock-free index reader (P03 §3.1): reads runs/index.json read-only with a
// single-entry (mtimeMs, size, ino) cache, an 8 MiB hard cap, and last-good
// fallback on transient ENOENT / mid-rename parse errors. Never writes and
// never touches any writer lock file.

export const INDEX_MAX_BYTES = 8 * 1024 * 1024;
export const HOT_LOG_RUNS = 50;

export type StorageTier = "hot" | "cold";

export interface IndexedRecord extends PersistedTaskRecord {
  storageTier: StorageTier;
  turnGenerationLegacy: boolean;
}

export interface IndexReadResult {
  records: IndexedRecord[];
  indexBytes: number;
  asOf: number;
  degraded: boolean;
}

export interface IndexReader {
  read(): IndexReadResult;
  readRecords(): IndexedRecord[];
  getRecords(): IndexedRecord[];
  getIndexBytes(): number;
  clearCache(): void;
  getIndexPath(): string;
  indexPath: string;
}

interface Stamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

interface CacheEntry {
  stamp: Stamp;
  records: PersistedTaskRecord[];
  indexBytes: number;
  asOf: number;
}

function isProtected(rec: PersistedTaskRecord): boolean {
  return (
    rec.needsReconciliation === true ||
    rec.status === "needs_input" ||
    rec.status === "queued" ||
    rec.status === "running"
  );
}

function jsonlExists(dataDir: string, taskId: string): boolean {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(taskId)) return false;
  try {
    return fs.existsSync(path.join(dataDir, "runs", `${taskId}.jsonl`));
  } catch {
    return false;
  }
}

/**
 * Hot = protected record, one of the newest HOT_LOG_RUNS terminal records,
 * or a record whose .jsonl log still exists. Everything else is cold.
 */
export function deriveStorageTier(
  record: PersistedTaskRecord,
  hotTaskIds: ReadonlySet<string>,
  dataDir?: string,
): StorageTier {
  if (isProtected(record)) return "hot";
  if (hotTaskIds.has(record.taskId)) return "hot";
  if (dataDir && jsonlExists(dataDir, record.taskId)) return "hot";
  return "cold";
}

export function computeHotTaskIds(records: readonly PersistedTaskRecord[]): Set<string> {
  const hot = new Set<string>();
  let terminalKept = 0;
  const sorted = [...records].sort(
    (a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0),
  );
  for (const rec of sorted) {
    if (isProtected(rec)) {
      hot.add(rec.taskId);
      continue;
    }
    if (terminalKept < HOT_LOG_RUNS) {
      terminalKept++;
      hot.add(rec.taskId);
    }
  }
  return hot;
}

export function augmentRecords(
  records: readonly PersistedTaskRecord[],
  dataDir?: string,
): IndexedRecord[] {
  const hotIds = computeHotTaskIds(records);
  return records.map((rec) => ({
    ...rec,
    storageTier: (rec as IndexedRecord).storageTier === "cold" && !dataDir
      ? "cold"
      : deriveStorageTier(rec, hotIds, dataDir),
    turnGenerationLegacy:
      (rec as unknown as { turnGenerationLegacy?: unknown }).turnGenerationLegacy === true ||
      (typeof rec.turnGeneration === "number" && rec.turnGeneration >= 1000),
  }));
}

function cloneAugmented(records: readonly IndexedRecord[]): IndexedRecord[] {
  return records.map((r) => ({ ...r }));
}

export function createIndexReader(dataDir: string): IndexReader {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const indexPath = path.join(dataDir, "runs", "index.json");
  let cache: CacheEntry | null = null;
  let lastDegraded = false;

  const resultFrom = (entry: CacheEntry | null, degraded: boolean): IndexReadResult => {
    if (!entry) {
      return { records: [], indexBytes: 0, asOf: Date.now(), degraded };
    }
    return {
      records: augmentRecords(entry.records, dataDir),
      indexBytes: entry.indexBytes,
      asOf: entry.asOf,
      degraded,
    };
  };

  const read = (): IndexReadResult => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let before: fs.Stats;
      try {
        before = fs.statSync(indexPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          // Transient mid-rename ENOENT: keep retrying once, then last-good.
          if (attempt === 0) continue;
          lastDegraded = cache !== null;
          return resultFrom(cache, lastDegraded);
        }
        lastDegraded = cache !== null;
        return resultFrom(cache, true);
      }
      if (!before.isFile() || before.size > INDEX_MAX_BYTES) {
        lastDegraded = true;
        return resultFrom(cache, true);
      }
      if (
        cache &&
        cache.stamp.mtimeMs === before.mtimeMs &&
        cache.stamp.size === before.size &&
        cache.stamp.ino === before.ino
      ) {
        lastDegraded = false;
        return resultFrom(cache, false);
      }

      let rawText: string;
      try {
        rawText = fs.readFileSync(indexPath, "utf8");
      } catch {
        if (attempt === 0) continue; // mid-rename: retry once
        lastDegraded = cache !== null;
        return resultFrom(cache, true);
      }

      let parsedJson: unknown;
      let parseOk = true;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parseOk = false;
      }
      if (!parseOk || !Array.isArray(parsedJson)) {
        if (attempt === 0) continue; // torn read during atomic rename: retry
        lastDegraded = true;
        return resultFrom(cache, true);
      }

      let after: fs.Stats | null = null;
      try {
        after = fs.statSync(indexPath);
      } catch {
        after = null;
      }
      const unchanged =
        after !== null &&
        after.mtimeMs === before.mtimeMs &&
        after.size === before.size &&
        after.ino === before.ino;
      if (!unchanged && attempt === 0) continue; // changed mid-read: retry once

      const records = parseIndexRecords(rawText, false, indexPath);
      const entry: CacheEntry = {
        stamp: { mtimeMs: before.mtimeMs, size: before.size, ino: before.ino },
        records,
        indexBytes: before.size,
        asOf: Date.now(),
      };
      cache = entry;
      lastDegraded = false;
      return resultFrom(entry, false);
    }
    lastDegraded = cache !== null;
    return resultFrom(cache, lastDegraded);
  };

  const reader: IndexReader = {
    indexPath,
    read,
    readRecords: () => cloneAugmented(read().records),
    getRecords: () => cloneAugmented(read().records),
    getIndexBytes: () => read().indexBytes,
    clearCache: () => {
      cache = null;
      lastDegraded = false;
    },
    getIndexPath: () => indexPath,
  };
  return reader;
}

/** One-shot convenience read with a fresh (uncached) reader. */
export function readIndexFile(dataDir: string): IndexReadResult {
  return createIndexReader(dataDir).read();
}
