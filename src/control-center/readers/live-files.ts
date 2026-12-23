import fs from "node:fs";
import path from "node:path";
import { redactText } from "../../security.js";
import { sanitizeLiveRuntimeSnapshot, type LiveRuntimeSnapshot } from "../../live-status.js";
import { readProcessStartTime } from "../../run-log-lock.js";
import { readRegularFileText, statRegularFile } from "./safe-read.js";

// Lock-free live-status reader (P03 §3.1 / G06): enumerates runs/live-*.json
// read-only. Transient ENOENT / torn reads skip the file (or serve the last
// parsed state from the small LRU). Staleness comes from updatedAt age plus
// owner PID liveness; PID reuse is only claimed when a start-time comparison
// actually proves it — otherwise liveness stays "alive_unverified"/"unknown".

export const LIVE_MAX_BYTES_PER_FILE = 1024 * 1024;
export const LIVE_STALE_MS = 10 * 60 * 1000;
export const LIVE_CACHE_MAX = 64;

export type LiveLiveness = "alive" | "alive_unverified" | "stale" | "dead" | "unknown";
export type PidReuseState = "verified" | "unknown" | "mismatch";

export interface LiveFileTask {
  taskId: string;
  role: string;
  baseRole: string;
  modelUsed: string;
  status: string;
  phase: string;
  startedAt: number | null;
  execStartedAt?: number;
  lastEventAt: number;
  toolCount: number | null;
  reasoningChars?: number;
  outputChars?: number;
  activeBackgroundJobs?: number;
  lastTool?: string;
  toolCounts?: { read: number; write: number; shell: number; other: number };
  touchedFiles?: string[];
  touchedCount?: number;
  lastBreadcrumb?: string;
  pendingQuestion?: string;
  cwd: string;
  stale: boolean;
}

export interface LiveInstanceSnapshot {
  instanceId: string;
  pid: number | null;
  pidStartTime: string | null;
  pidReuse: PidReuseState;
  alive: boolean | null;
  liveness: LiveLiveness;
  stale: boolean;
  updatedAt: number;
  ageMs: number | null;
  runtime: LiveRuntimeSnapshot | null;
  tasks: LiveFileTask[];
}

export type LiveSnapshot = LiveInstanceSnapshot;

export interface ReadLiveOptions {
  nowMs?: number;
  staleMs?: number;
}

interface RawInstance {
  instanceId?: unknown;
  pid?: unknown;
  pidStartTime?: unknown;
  updatedAt?: unknown;
  tasks?: unknown;
  runtime?: unknown;
}

interface CacheSlot {
  mtimeMs: number;
  size: number;
  ino: number;
  raw: RawInstance;
}

const cache = new Map<string, CacheSlot>();
const LIVE_FILE_RE = /^live-.+\.json$/;
const LEGACY_FILE_NAME = "live-status.json";

export function clearLiveCache(): void {
  cache.clear();
}

function isPidAlive(pid: number): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    return null;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function cleanText(text: unknown, maxLen: number): string | undefined {
  if (typeof text !== "string" || !text) return undefined;
  const cleaned = redactText(text).replace(/\s+/g, " ").trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : undefined;
}

function hasPendingInput(tasks: readonly LiveFileTask[]): boolean {
  return tasks.some((t) => t.status === "needs_input");
}

export function classifyLiveness(input: {
  pid: number | null;
  pidStartTime: string | null;
  updatedAt: number;
  hasPendingInput?: boolean;
  nowMs: number;
  staleMs?: number;
}): { alive: boolean | null; liveness: LiveLiveness; pidReuse: PidReuseState; stale: boolean; ageMs: number | null } {
  const staleMs = input.staleMs ?? LIVE_STALE_MS;
  const ageMs = Number.isFinite(input.updatedAt) ? Math.max(0, input.nowMs - input.updatedAt) : null;
  const fresh = ageMs !== null && ageMs <= staleMs;
  if (input.pid === null || !Number.isInteger(input.pid) || input.pid <= 0) {
    const stale = !fresh && !input.hasPendingInput;
    return { alive: null, liveness: stale ? "stale" : "unknown", pidReuse: "unknown", stale, ageMs };
  }
  const alive = isPidAlive(input.pid);
  if (alive === false) {
    return { alive: false, liveness: "dead", pidReuse: "unknown", stale: true, ageMs };
  }
  // PID-reuse guard: only a concrete start-time mismatch proves reuse.
  let pidReuse: PidReuseState = "unknown";
  if (input.pidStartTime) {
    let liveStart: string | undefined;
    try {
      liveStart = readProcessStartTime(input.pid);
    } catch {
      liveStart = undefined;
    }
    if (liveStart) {
      pidReuse = liveStart === input.pidStartTime ? "verified" : "mismatch";
    }
  }
  if (pidReuse === "mismatch") {
    return { alive: false, liveness: "dead", pidReuse, stale: true, ageMs };
  }
  if (alive === null) {
    const stale = !fresh && !input.hasPendingInput;
    return { alive: null, liveness: stale ? "stale" : "unknown", pidReuse, stale, ageMs };
  }
  if (!fresh && !input.hasPendingInput) {
    return { alive: true, liveness: "stale", pidReuse, stale: true, ageMs };
  }
  return {
    alive: true,
    liveness: pidReuse === "verified" ? "alive" : "alive_unverified",
    pidReuse,
    stale: false,
    ageMs,
  };
}

function cleanLiveToolCounts(raw: unknown): LiveFileTask["toolCounts"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const n = (v: unknown): number => {
    const value = num(v);
    return value === null ? 0 : Math.max(0, Math.trunc(value));
  };
  const counts = { read: n(rec.read), write: n(rec.write), shell: n(rec.shell), other: n(rec.other) };
  return counts.read + counts.write + counts.shell + counts.other > 0 ? counts : undefined;
}

function isSafeTouchedPath(raw: string): boolean {
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return false;
  return !raw.split(/[\\/]/).some((segment) => segment === "..");
}

function cleanTouched(
  rawFiles: unknown,
  rawCount: unknown,
): { touchedFiles?: string[]; touchedCount?: number } {
  const safe: string[] = [];
  if (Array.isArray(rawFiles)) {
    const seen = new Set<string>();
    for (const value of rawFiles) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed || !isSafeTouchedPath(trimmed)) continue;
      const cleaned = cleanText(trimmed, 120);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      safe.push(cleaned);
    }
  }
  const parsed = num(rawCount);
  const explicit = parsed !== null ? Math.max(0, Math.trunc(parsed)) : 0;
  const touchedCount = Math.max(explicit, safe.length);
  if (safe.length === 0 && touchedCount === 0) return {};
  return {
    ...(safe.length > 0 ? { touchedFiles: safe.slice(0, 8) } : {}),
    touchedCount,
  };
}

function toLiveTask(rawTask: unknown, instanceStale: boolean): LiveFileTask | null {
  if (!rawTask || typeof rawTask !== "object") return null;
  const t = rawTask as Record<string, unknown>;
  const taskId = str(t.taskId);
  if (!taskId) return null;
  const startedAt = num(t.startedAt);
  const lastEventAt = num(t.lastEventAt) ?? startedAt ?? 0;
  const reasoningChars = num(t.reasoningChars);
  const outputChars = num(t.outputChars);
  const execStartedAt = num(t.execStartedAt);
  const activeBackgroundJobs = num(t.activeBackgroundJobs);
  const lastTool = cleanText(t.lastTool, 48);
  const pendingQuestion = cleanText(t.pendingQuestion, 80);
  const toolCounts = cleanLiveToolCounts(t.toolCounts);
  const touched = cleanTouched(t.touchedFiles, t.touchedCount);
  const lastBreadcrumb = cleanText(t.lastBreadcrumb, 120);
  return {
    taskId: redactText(taskId).slice(0, 200),
    role: str(t.role),
    baseRole: str(t.baseRole) || str(t.role),
    modelUsed: str(t.modelUsed),
    status: str(t.status) || "running",
    phase: str(t.phase) || str(t.status) || "running",
    startedAt,
    ...(execStartedAt !== null ? { execStartedAt } : {}),
    lastEventAt,
    toolCount: num(t.toolCount),
    ...(reasoningChars !== null ? { reasoningChars } : {}),
    ...(outputChars !== null ? { outputChars } : {}),
    ...(activeBackgroundJobs !== null ? { activeBackgroundJobs } : {}),
    ...(lastTool ? { lastTool } : {}),
    ...(toolCounts ? { toolCounts } : {}),
    ...(touched.touchedFiles ? { touchedFiles: touched.touchedFiles } : {}),
    ...(touched.touchedCount !== undefined ? { touchedCount: touched.touchedCount } : {}),
    ...(lastBreadcrumb ? { lastBreadcrumb } : {}),
    ...(pendingQuestion ? { pendingQuestion } : {}),
    cwd: str(t.cwd),
    stale: instanceStale,
  };
}

function toInstance(raw: RawInstance, instanceId: string, nowMs: number, staleMs: number): LiveInstanceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const pid = num(raw.pid);
  const updatedAt = num(raw.updatedAt) ?? 0;
  const pidStartTime = typeof raw.pidStartTime === "string" && raw.pidStartTime ? raw.pidStartTime : null;
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  // First pass with stale=false to detect pending-input exemption, then classify.
  const draftTasks = rawTasks
    .map((t) => toLiveTask(t, false))
    .filter((t): t is LiveFileTask => t !== null);
  const cls = classifyLiveness({
    pid,
    pidStartTime,
    updatedAt,
    hasPendingInput: hasPendingInput(draftTasks),
    nowMs,
    staleMs,
  });
  const tasks = draftTasks.map((t) => ({ ...t, stale: cls.stale }));
  const runtime = sanitizeLiveRuntimeSnapshot(raw.runtime as LiveRuntimeSnapshot | undefined) ?? null;
  return {
    instanceId: redactText(instanceId).slice(0, 200) || "instance",
    pid,
    pidStartTime,
    pidReuse: cls.pidReuse,
    alive: cls.alive,
    liveness: cls.liveness,
    stale: cls.stale,
    updatedAt,
    ageMs: cls.ageMs,
    runtime,
    tasks,
  };
}

function readRawInstance(filePath: string): RawInstance | null {
  const cached = cache.get(filePath);
  const checked = statRegularFile(filePath, { maxBytes: LIVE_MAX_BYTES_PER_FILE });
  if (!checked.ok) {
    if (checked.reason === "not_found") cache.delete(filePath);
    return null;
  }
  const before = checked.stat;
  if (cached && cached.mtimeMs === before.mtimeMs && cached.size === before.size && cached.ino === before.ino) {
    cache.delete(filePath);
    cache.set(filePath, cached);
    return cached.raw;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = readRegularFileText(filePath, { maxBytes: LIVE_MAX_BYTES_PER_FILE });
    if (!read.ok) return cached?.raw ?? null; // transient ENOENT / mid-rename
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      if (attempt === 0) continue;
      return cached?.raw ?? null; // torn read: last-good
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return cached?.raw ?? null;
    }
    const raw = parsed as RawInstance;
    cache.set(filePath, { mtimeMs: read.stat.mtimeMs, size: read.stat.size, ino: read.stat.ino, raw });
    while (cache.size > LIVE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return raw;
  }
  return cached?.raw ?? null;
}

function instanceIdFromFile(name: string, raw: RawInstance): string {
  if (typeof raw.instanceId === "string" && raw.instanceId.trim()) return raw.instanceId.trim();
  const base = name.replace(/^live-/, "").replace(/\.json$/, "");
  return base || "instance";
}

/**
 * Read every per-instance live snapshot under `<dataDir>/runs`. The legacy
 * shared file is only consulted when no per-instance files exist. Missing
 * directory yields an empty list. Read-only throughout.
 */
export function readLiveSnapshots(dataDir: string, opts: ReadLiveOptions = {}): LiveInstanceSnapshot[] {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const nowMs = opts.nowMs ?? Date.now();
  const staleMs = opts.staleMs ?? LIVE_STALE_MS;
  const runsDir = path.join(dataDir, "runs");
  let names: string[];
  try {
    names = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const perInstance = names
    .filter((n) => LIVE_FILE_RE.test(n) && n !== LEGACY_FILE_NAME)
    .sort();
  const out: LiveInstanceSnapshot[] = [];
  if (perInstance.length > 0) {
    for (const name of perInstance) {
      const raw = readRawInstance(path.join(runsDir, name));
      if (!raw) continue;
      const inst = toInstance(raw, instanceIdFromFile(name, raw), nowMs, staleMs);
      if (inst) out.push(inst);
    }
  } else if (names.includes(LEGACY_FILE_NAME)) {
    const raw = readRawInstance(path.join(runsDir, LEGACY_FILE_NAME)) as
      | (RawInstance & { instances?: Record<string, RawInstance> })
      | null;
    const instances = raw?.instances;
    if (instances && typeof instances === "object") {
      for (const [instanceId, rec] of Object.entries(instances).sort(([a], [b]) => a.localeCompare(b))) {
        const inst = toInstance(rec, instanceId, nowMs, staleMs);
        if (inst) out.push(inst);
      }
    }
  }
  out.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  return out;
}
