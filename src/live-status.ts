import fs from "node:fs";
import path from "node:path";
import { readProcessStartTime } from "./run-log-lock.js";
import { redactText, writeFileAtomicPrivate } from "./security.js";
import type { RoleId, RoleName, TaskPhase, TaskStatus } from "./types.js";

export interface LiveRuntimeSnapshot {
  globalSlots: { active: number; limit: number; waiting: number };
  activeCooldowns: Array<{ scope: "provider" | "model"; key: string; untilMs: number }>;
}

export type LiveRuntimeProvider = () => LiveRuntimeSnapshot | undefined;

export function sanitizeLiveRuntimeSnapshot(raw: LiveRuntimeSnapshot | undefined): LiveRuntimeSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const slots = (raw as LiveRuntimeSnapshot).globalSlots;
  if (!slots || typeof slots !== "object") return undefined;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);
  const cooldowns = Array.isArray(raw.activeCooldowns) ? raw.activeCooldowns : [];
  return {
    globalSlots: { active: num(slots.active), limit: num(slots.limit), waiting: num(slots.waiting) },
    activeCooldowns: cooldowns
      .filter((c) => c && (c.scope === "provider" || c.scope === "model") && typeof c.key === "string" && typeof c.untilMs === "number")
      .slice(0, 20)
      .map((c) => ({ scope: c.scope, key: c.key.slice(0, 128), untilMs: Math.trunc(c.untilMs) })),
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export interface LiveTaskEntry {
  taskId: string;
  role: RoleId;
  baseRole: RoleName;
  modelUsed: string;
  status: TaskStatus;
  phase: TaskPhase;
  startedAt: number;
  execStartedAt?: number;
  lastEventAt: number;
  toolCount: number;
  reasoningChars?: number;
  outputChars?: number;
  activeBackgroundJobs?: number;
  lastTool?: string;
  pendingQuestion?: string;
  hydratedFromDisk?: boolean;
  cwd: string;
  mcpRoots?: string[];
}

export interface LiveInstanceRecord {
  pid: number;
  pidStartTime?: string;
  updatedAt: number;
  tasks: LiveTaskEntry[];
  runtime?: LiveRuntimeSnapshot;
}

/** Legacy shared-file shape (still read for sweeping and statusline compatibility). */
export interface LiveStatusFile {
  version: 1;
  instances: Record<string, LiveInstanceRecord>;
}

export interface LiveTaskLike {
  taskId: string;
  role: RoleId;
  baseRole: RoleName;
  modelUsed: string;
  status: TaskStatus;
  phase: TaskPhase;
  startedAt: number;
  execStartedAt?: number;
  lastEventAt: number;
  toolCount: number;
  reasoningChars?: number;
  outputChars?: number;
  activeBackgroundJobs?: number;
  lastTool?: string;
  pendingQuestion?: string;
  hydratedFromDisk?: boolean;
  cwd: string;
  mcpRoots?: string[];
}

const STALE_INSTANCE_MS = 10 * 60 * 1000;
const MIN_THROTTLE_MS = 150;
const LIVE_FILE_RE = /^live-.*\.json$/;
const LEGACY_FILE_NAME = "live-status.json";

/**
 * Sanitize an instance id into a safe single file-name segment.
 * Never allow path separators or reserved legacy names to escape/alias.
 */
function safeInstanceId(instanceId: string): string {
  const safe = (instanceId ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 96);
  if (!safe || safe === "status") return safe ? `${safe}-instance` : "instance";
  return safe;
}

export function getLiveStatusPath(dataDir: string, instanceId?: string): string {
  if (instanceId) {
    return path.join(dataDir, "runs", `live-${safeInstanceId(instanceId)}.json`);
  }
  return path.join(dataDir, "runs", LEGACY_FILE_NAME);
}

function isLiveStatus(status: TaskStatus): boolean {
  return status === "queued" || status === "running" || status === "needs_input";
}

/** A live owner with a pending question must stay visible past the freshness cutoff. */
function hasPendingInputTask(tasks: unknown): boolean {
  if (!Array.isArray(tasks)) return false;
  return tasks.some(
    (t) => Boolean(t) && typeof t === "object" && (t as { status?: unknown }).status === "needs_input",
  );
}

/** Legacy shared file: keep it only while it still describes a live, fresh instance. */
function legacyHasLiveInstance(parsed: unknown, now: number): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const instances = (parsed as Partial<LiveStatusFile>).instances;
  if (!instances || typeof instances !== "object") return false;
  for (const rec of Object.values(instances)) {
    if (!rec || typeof rec !== "object") continue;
    if (typeof rec.pid !== "number" || !Array.isArray(rec.tasks) || rec.tasks.length === 0) continue;
    if (!isProcessAlive(rec.pid)) continue;
    const fresh = now - (typeof rec.updatedAt === "number" ? rec.updatedAt : 0) <= STALE_INSTANCE_MS;
    if (fresh || hasPendingInputTask(rec.tasks)) return true;
  }
  return false;
}

/** Per-instance file: never remove one whose live PID owns a fresh or pending-input snapshot. */
function isDeadInstanceFile(parsed: unknown, now: number): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const rec = parsed as Partial<LiveInstanceRecord>;
  if (typeof rec.pid !== "number") return false;
  if (!isProcessAlive(rec.pid)) return true;
  if (hasPendingInputTask(rec.tasks)) return false;
  return now - (typeof rec.updatedAt === "number" ? rec.updatedAt : 0) > STALE_INSTANCE_MS;
}

function cleanLiveText(text: string | undefined, maxLen: number): string | undefined {
  if (!text) return undefined;
  return redactText(text).replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function toLiveTaskEntry(t: LiveTaskLike): LiveTaskEntry {
  const cleanTool = cleanLiveText(t.lastTool, 48);
  const cleanQ = cleanLiveText(t.pendingQuestion, 80);
  return {
    taskId: t.taskId,
    role: t.role,
    baseRole: t.baseRole,
    modelUsed: t.modelUsed,
    status: t.status,
    phase: t.phase,
    startedAt: t.startedAt,
    ...(t.execStartedAt !== undefined ? { execStartedAt: t.execStartedAt } : {}),
    lastEventAt: t.lastEventAt,
    toolCount: t.toolCount,
    ...(t.reasoningChars ? { reasoningChars: t.reasoningChars } : {}),
    ...(t.outputChars ? { outputChars: t.outputChars } : {}),
    ...(t.activeBackgroundJobs ? { activeBackgroundJobs: t.activeBackgroundJobs } : {}),
    ...(cleanTool ? { lastTool: cleanTool } : {}),
    ...(cleanQ ? { pendingQuestion: cleanQ } : {}),
    cwd: t.cwd,
    ...(t.mcpRoots && t.mcpRoots.length > 0 ? { mcpRoots: [...t.mcpRoots] } : {}),
  };
}

function collectActiveTasks(tasks: Iterable<LiveTaskLike>): LiveTaskEntry[] {
  const active: LiveTaskEntry[] = [];
  for (const t of tasks) {
    if (t.hydratedFromDisk) continue;
    if (isLiveStatus(t.status)) active.push(toLiveTaskEntry(t));
  }
  return active;
}

function computeLiveSignature(active: LiveTaskEntry[], runtime?: LiveRuntimeSnapshot): string {
  return JSON.stringify([
    runtime ?? null,
    active.map((a) => [
      a.taskId,
      a.role,
      a.modelUsed,
      a.status,
      a.phase,
      a.toolCount,
      Math.floor((a.reasoningChars ?? 0) / 500),
      Math.floor((a.outputChars ?? 0) / 200),
      a.activeBackgroundJobs ?? 0,
      a.lastTool ?? "",
      a.pendingQuestion ?? "",
    ]),
  ]);
}

function shouldThrottleWrite(lastSignature: string, lastWriteAt: number, sig: string, now: number): boolean {
  if (sig === lastSignature && now - lastWriteAt < 1000) return true;
  return now - lastWriteAt < MIN_THROTTLE_MS;
}

function sweepSiblingFile(dir: string, name: string, now: number): void {
  const siblingPath = path.join(dir, name);
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(siblingPath, "utf8"));
    } catch {
      // Corrupt/mid-write leftovers: only reclaim them once clearly old.
      const st = fs.statSync(siblingPath);
      if (now - st.mtimeMs > STALE_INSTANCE_MS) fs.rmSync(siblingPath, { force: true });
      return;
    }
    const dead =
      name === LEGACY_FILE_NAME ? !legacyHasLiveInstance(parsed, now) : isDeadInstanceFile(parsed, now);
    if (dead) fs.rmSync(siblingPath, { force: true });
  } catch {
    // Ignore individual sweep failures; other live writers may be rotating files.
  }
}

export class LiveStatusWriter {
  private readonly filePath: string;
  private readonly instanceId: string;
  private lastWriteAt = 0;
  private lastSignature = "";
  private runtimeProvider?: LiveRuntimeProvider;
  private pidStartTime?: string;

  constructor(
    dataDir: string,
    instanceId: string,
    runtimeProviderOrOptions?: LiveRuntimeProvider | { runtimeProvider?: LiveRuntimeProvider; pidStartTime?: string },
  ) {
    this.instanceId = instanceId;
    // Each instance owns exactly one file, so writes never race other processes.
    this.filePath = getLiveStatusPath(dataDir, instanceId);
    if (typeof runtimeProviderOrOptions === "function") this.runtimeProvider = runtimeProviderOrOptions;
    else if (runtimeProviderOrOptions) {
      this.runtimeProvider = runtimeProviderOrOptions.runtimeProvider;
      this.pidStartTime = runtimeProviderOrOptions.pidStartTime;
    }
    if (!this.pidStartTime) {
      try { this.pidStartTime = readProcessStartTime(process.pid); } catch { this.pidStartTime = undefined; }
    }
  }

  setRuntimeProvider(provider: LiveRuntimeProvider | undefined): void {
    this.runtimeProvider = provider;
  }

  getRuntimeSnapshot(): LiveRuntimeSnapshot | undefined {
    if (!this.runtimeProvider) return undefined;
    try { return sanitizeLiveRuntimeSnapshot(this.runtimeProvider()); } catch { return undefined; }
  }

  getPath(): string {
    return this.filePath;
  }

  sync(tasks: Iterable<LiveTaskLike>, opts: { immediate?: boolean } = {}): void {
    const now = Date.now();
    const active = collectActiveTasks(tasks);
    active.sort((a, b) => a.startedAt - b.startedAt);

    // Idle: remove our own snapshot promptly and passively sweep dead siblings.
    if (active.length === 0) {
      this.syncIdle(now);
      return;
    }

    const sig = computeLiveSignature(active, this.getRuntimeSnapshot());
    if (!opts.immediate && shouldThrottleWrite(this.lastSignature, this.lastWriteAt, sig, now)) {
      return;
    }

    this.writeSnapshot(active, now);
    this.lastWriteAt = now;
    this.lastSignature = sig;
  }

  private syncIdle(now: number): void {
    if (this.lastSignature === "[]" && this.lastWriteAt !== 0) return;
    this.writeSnapshot([], now);
    this.lastWriteAt = now;
    this.lastSignature = "[]";
  }

  clear(): void {
    this.writeSnapshot([], Date.now());
    this.lastSignature = "[]";
    this.lastWriteAt = Date.now();
  }

  private buildSnapshotPayload(active: LiveTaskEntry[], now: number): string {
    const runtime = this.getRuntimeSnapshot();
    const record: LiveInstanceRecord & { version: number; instanceId: string } = {
      version: 1,
      instanceId: this.instanceId,
      pid: process.pid,
      ...(this.pidStartTime ? { pidStartTime: this.pidStartTime } : {}),
      updatedAt: now,
      tasks: active,
      ...(runtime ? { runtime } : {}),
    };
    return `${JSON.stringify(record)}\n`;
  }

  private writeSnapshot(active: LiveTaskEntry[], now: number): void {
    try {
      if (active.length === 0) {
        fs.rmSync(this.filePath, { force: true });
      } else {
        writeFileAtomicPrivate(this.filePath, this.buildSnapshotPayload(active, now));
      }
    } catch {
      // Never fail task execution because of advisory statusline I/O
    }
    this.sweepSiblings(now);
  }

  /**
   * Best-effort removal of stale/dead sibling snapshots. A file is only removed when its
   * PID is dead or its timestamp is stale, except that a live PID's pending-input snapshot
   * is preserved so its question stays visible. Live, freshly updated peers are never touched.
   */
  private sweepSiblings(now: number): void {
    const dir = path.dirname(this.filePath);
    const ownName = path.basename(this.filePath);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!LIVE_FILE_RE.test(name) || name === ownName) continue;
      sweepSiblingFile(dir, name, now);
    }
  }
}
