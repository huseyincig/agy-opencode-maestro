import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicPrivate } from "../security.js";
import { getProcessStartIdentity, isPidRunning, terminateOwnedPid, verifyOpencodeServeProcess } from "./process.js";

export interface DaemonState { pid: number; ownerPid: number; startId?: string; ownerStartId?: string; url?: string; startedAt?: string }

interface DaemonStateEntry { filePath: string; state: DaemonState }

export function daemonStatePath(dataDir: string): string {
  return path.join(dataDir, "daemon.json");
}

export function daemonOwnerStatePath(dataDir: string, ownerPid: number): string {
  return path.join(dataDir, "daemons", `daemon-${ownerPid}.json`);
}

function parseDaemonState(rawText: string): DaemonState | null {
  try {
    const raw = JSON.parse(rawText) as Partial<DaemonState>;
    if (typeof raw.pid !== "number" || typeof raw.ownerPid !== "number") return null;
    return {
      pid: raw.pid, ownerPid: raw.ownerPid, startId: raw.startId, ownerStartId: raw.ownerStartId,
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    };
  } catch {
    return null;
  }
}

function readDaemonStateFile(filePath: string): DaemonState | null {
  try {
    return parseDaemonState(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listDaemonStateEntries(dataDir: string): DaemonStateEntry[] {
  const entries: DaemonStateEntry[] = [];
  const legacyPath = daemonStatePath(dataDir);
  const legacy = readDaemonStateFile(legacyPath);
  if (legacy) entries.push({ filePath: legacyPath, state: legacy });
  const ownersDir = path.join(dataDir, "daemons");
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(ownersDir, { withFileTypes: true }); } catch { return entries; }
  const names = dirents
    .filter((entry) => entry.isFile() && entry.name.startsWith("daemon-") && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    const filePath = path.join(ownersDir, name);
    const state = readDaemonStateFile(filePath);
    if (state) entries.push({ filePath, state });
  }
  return entries;
}

export function isDaemonOwnerProcessAlive(
  state: DaemonState,
  resolveStartId: (pid: number) => string | null = getProcessStartIdentity,
): boolean {
  if (state.ownerPid === process.pid) {
    if (!state.ownerStartId) return true;
    const currentStartId = resolveStartId(state.ownerPid);
    return currentStartId === null || currentStartId === state.ownerStartId;
  }
  if (!isPidRunning(state.ownerPid)) return false;
  if (state.ownerStartId) {
    const currentStartId = resolveStartId(state.ownerPid);
    if (currentStartId !== null && currentStartId !== state.ownerStartId) return false;
  }
  return true;
}

export function removeDaemonStateIfOwned(filePath: string, childPid: number | undefined, expectedStartId?: string): void {
  // N48 + E2-05: Only unlink a state file if it still records this exact owned PID and start identity.
  if (!childPid || !fs.existsSync(filePath)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pid?: unknown; startId?: unknown };
    if (parsed.pid === childPid && parsed.startId === expectedStartId) fs.unlinkSync(filePath);
  } catch { /* preserve unreadable or foreign owner state */ }
}

export function writeDaemonStateFiles(dataDir: string, ownerPid: number, state: Record<string, unknown>): void {
  const serialized = JSON.stringify(state, null, 2);
  writeFileAtomicPrivate(daemonStatePath(dataDir), serialized);
  writeFileAtomicPrivate(daemonOwnerStatePath(dataDir, ownerPid), serialized);
}

export function removeOwnedDaemonStates(
  dataDir: string,
  ownerPid: number,
  childPid: number | undefined,
  expectedStartId?: string,
): void {
  if (!childPid) return;
  removeDaemonStateIfOwned(daemonStatePath(dataDir), childPid, expectedStartId);
  removeDaemonStateIfOwned(daemonOwnerStatePath(dataDir, ownerPid), childPid, expectedStartId);
}

/**
 * F12 + F71: Only signal an orphan PID when the recorded start identity AND the exact
 * `opencode serve` command line both match. Legacy records without a start identity are
 * ambiguous and are never signalled. Ownership state is removed only after termination
 * is confirmed; otherwise the record is retained with a warning. Sweeps both legacy
 * `daemon.json` and every per-owner `daemons/daemon-*.json` record.
 */
export async function reapOrphanDaemonStates(dataDir: string, warnings: string[]): Promise<void> {
  const entries = listDaemonStateEntries(dataDir);
  for (const { filePath, state } of entries) {
    if (isDaemonOwnerProcessAlive(state)) continue;
    if (!isPidRunning(state.pid)) {
      removeDaemonStateIfOwned(filePath, state.pid, state.startId);
      continue;
    }
    if (!state.startId) {
      warnings.push(`Skipped terminating stale daemon PID ${state.pid}: legacy ownership record has no reliable start identity.`);
      continue;
    }
    if (!verifyOpencodeServeProcess(state.pid, state.startId)) {
      warnings.push(`Skipped terminating stale daemon PID ${state.pid} because its command line and start identity no longer match an owned "opencode serve" process.`);
      continue;
    }
    const { exited } = await terminateOwnedPid(state.pid, { termTimeoutMs: 1500, killTimeoutMs: 1000 });
    if (exited) {
      removeDaemonStateIfOwned(filePath, state.pid, state.startId);
      continue;
    }
    warnings.push(`Orphaned OpenCode daemon PID ${state.pid} could not be confirmed terminated; retaining ownership state.`);
  }
}
