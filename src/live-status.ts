import fs from "node:fs";
import path from "node:path";
import { readProcessStartTime } from "./run-log-lock.js";
import { redactExcerpt, redactText, writeFileAtomicPrivate } from "./security.js";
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

export interface LiveToolCounts {
  read: number;
  write: number;
  shell: number;
  other: number;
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
  toolCounts?: LiveToolCounts;
  touchedFiles?: string[];
  touchedCount?: number;
  lastBreadcrumb?: string;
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
  workspaceRoots?: string[];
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
  toolCounts?: LiveToolCounts;
  touchedFiles?: string[];
  touchedCount?: number;
  lastBreadcrumb?: string;
  /** Compatibility inputs from ManagedTask; serialized as bounded live fields. */
  recentBreadcrumbs?: readonly string[];
  confirmedTouchedPaths?: Iterable<string>;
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

function cleanNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : undefined;
}

function cleanLiveToolCounts(raw: unknown): LiveToolCounts | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const counts: LiveToolCounts = {
    read: cleanNonNegInt(rec.read) ?? 0,
    write: cleanNonNegInt(rec.write) ?? 0,
    shell: cleanNonNegInt(rec.shell) ?? 0,
    other: cleanNonNegInt(rec.other) ?? 0,
  };
  return counts.read + counts.write + counts.shell + counts.other > 0 ? counts : undefined;
}

function isSafeLiveTouchedPath(raw: string): boolean {
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return false;
  return !raw.split(/[\\/]/).some((segment) => segment === "..");
}

function cleanLiveTouchedPaths(
  raw: Iterable<string> | undefined,
): { touchedFiles?: string[]; touchedCount?: number } {
  if (!raw || typeof raw === "string") return {};
  const safe: string[] = [];
  const seen = new Set<string>();
  try {
    for (const value of raw) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed || !isSafeLiveTouchedPath(trimmed)) continue;
      const cleaned = redactExcerpt(trimmed, 120);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      safe.push(cleaned);
    }
  } catch {
    return {};
  }
  if (safe.length === 0) return {};
  return { touchedFiles: safe.slice(0, 8), touchedCount: safe.length };
}

function toLiveTaskEntry(t: LiveTaskLike): LiveTaskEntry {
  const cleanTool = cleanLiveText(t.lastTool, 48);
  const cleanQ = cleanLiveText(t.pendingQuestion, 80);
  const toolCounts = cleanLiveToolCounts(t.toolCounts);
  const touched = cleanLiveTouchedPaths(t.touchedFiles ?? t.confirmedTouchedPaths);
  const explicitTouchedCount = cleanNonNegInt(t.touchedCount);
  const touchedCount = Math.max(touched.touchedCount ?? 0, explicitTouchedCount ?? 0);
  const latestBreadcrumb = t.lastBreadcrumb || t.recentBreadcrumbs?.at(-1);
  const cleanBreadcrumb = cleanLiveText(latestBreadcrumb, 120);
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
    ...(toolCounts ? { toolCounts } : {}),
    ...(touched.touchedFiles ? { touchedFiles: touched.touchedFiles } : {}),
    ...(touchedCount > 0 ? { touchedCount } : {}),
    ...(cleanBreadcrumb ? { lastBreadcrumb: cleanBreadcrumb } : {}),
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
      a.toolCounts ? [a.toolCounts.read, a.toolCounts.write, a.toolCounts.shell, a.toolCounts.other] : null,
      a.touchedFiles ?? [],
      a.touchedCount ?? 0,
      a.lastBreadcrumb ?? "",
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
  let fd: number | null = null;
  try {
    let stat: fs.Stats;
    let raw: string;
    try {
      fd = fs.openSync(siblingPath, fs.constants.O_RDONLY);
      stat = fs.fstatSync(fd);
      raw = fs.readFileSync(fd, "utf8");
    } catch {
      // Vanished or unreadable; nothing safe to remove.
      return;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    let dead = false;
    try {
      const parsed: unknown = JSON.parse(raw);
      dead = name === LEGACY_FILE_NAME ? !legacyHasLiveInstance(parsed, now) : isDeadInstanceFile(parsed, now);
    } catch {
      // Corrupt/mid-write leftovers: only reclaim them once clearly old.
      dead = now - stat.mtimeMs > STALE_INSTANCE_MS;
    }
    if (!dead) return;
    // E2-14: Verify the path still identifies the same dev/ino before unlinking so an
    // atomically replaced fresh sibling file cannot be removed due to TOCTOU.
    const current = fs.lstatSync(siblingPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino) return;
    fs.rmSync(siblingPath, { force: true });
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
  private currentActive: LiveTaskEntry[] = [];
  private presence = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private workspaceRoots: string[] = [];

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
    this.currentActive = active;

    // Idle: remove our own snapshot unless presence keeps an idle instance visible.
    if (active.length === 0 && !this.presence) {
      this.syncIdle(now);
      return;
    }
    if (active.length === 0) {
      if (this.lastSignature === "[]" && !opts.immediate) return;
      this.writeSnapshot([], now);
      this.lastWriteAt = now;
      this.lastSignature = "[]";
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

  startPresence(opts: { workspaceRoots?: string[]; intervalMs?: number } = {}): void {
    this.setPresenceWorkspaceRoots(opts.workspaceRoots);
    this.presence = true;
    this.publishPresence();
    if (this.heartbeatTimer) return;
    const every = Math.max(10, Math.trunc(opts.intervalMs ?? 30_000));
    this.heartbeatTimer = setInterval(() => this.publishPresence(), every);
    this.heartbeatTimer.unref?.();
  }

  setPresenceWorkspaceRoots(roots?: string[]): void {
    this.workspaceRoots = Array.isArray(roots)
      ? [...new Set(roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()))].slice(0, 32)
      : [];
    if (this.presence) this.publishPresence();
  }

  private publishPresence(): void {
    if (!this.presence) return;
    const now = Date.now();
    this.writeSnapshot(this.currentActive, now);
    this.lastWriteAt = now;
    this.lastSignature = this.currentActive.length === 0 ? "[]" : computeLiveSignature(this.currentActive, this.getRuntimeSnapshot());
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  clear(): void {
    this.stopHeartbeat();
    this.presence = false;
    this.currentActive = [];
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
      ...(this.workspaceRoots.length > 0 ? { workspaceRoots: [...this.workspaceRoots] } : {}),
      ...(runtime ? { runtime } : {}),
    };
    return `${JSON.stringify(record)}\n`;
  }

  private writeSnapshot(active: LiveTaskEntry[], now: number): void {
    try {
      if (active.length === 0 && !this.presence) {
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
