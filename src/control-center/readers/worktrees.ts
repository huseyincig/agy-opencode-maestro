import path from "node:path";
import { readonlyGitEnv } from "../../git-env.js";
import {
  classifyEvidenceFreshness,
  normalizeEvidencePath,
  readShortGitHeadSync,
  type EvidenceFreshness,
} from "../../runner/handoff-freshness.js";
import { describeWorktreeStatus } from "../../runner/worktree-status.js";
import type { WorktreeInfo } from "../../runner/types.js";
import { ApiError } from "../security/project.js";

// Lazy single-task worktree inspector (P03 §3.1 / §4.1): concurrency 1,
// single-flight per taskId, 30 s cache TTL, 5 s per-task refresh cooldown.
// The underlying describeWorktreeStatus applies readonlyGitEnv() from
// src/git-env.ts (GIT_OPTIONAL_LOCKS=0) to every git invocation, so reads
// never contend on the workspace index lock; this module re-checks that
// invariant before delegating.

export const WORKTREE_CACHE_TTL_MS = 30_000;
export const WORKTREE_REFRESH_COOLDOWN_MS = 5_000;

export interface WorktreeInspectRequest {
  taskId: string;
  worktreePath: string;
  worktreeBase?: "head" | "working-tree";
  baseRevision?: string;
  isActiveTask?: boolean;
  refresh?: boolean;
  forceRefresh?: boolean;
  force?: boolean;
}

export type WorktreeInspectResult = WorktreeInfo & { cached: boolean };

export interface WorktreeInspectorOptions {
  now?: () => number;
  cacheTtlMs?: number;
  refreshCooldownMs?: number;
}

export interface WorktreeInspector {
  inspect(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): Promise<WorktreeInspectResult>;
  inspect(request: WorktreeInspectRequest): Promise<WorktreeInspectResult>;
  getStatus(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): Promise<WorktreeInspectResult>;
  getWorktreeStatus(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): Promise<WorktreeInspectResult>;
  describe(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): Promise<WorktreeInspectResult>;
  refresh(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): Promise<WorktreeInspectResult>;
  inspectSync(taskId: string, worktreePath: string, opts?: Partial<WorktreeInspectRequest>): WorktreeInspectResult;
  clearCache(): void;
  cacheSize(): number;
  inFlightCount(): number;
  gitEnv(): NodeJS.ProcessEnv;
}

interface CacheSlot {
  result: WorktreeInfo;
  worktreePath: string;
  computedAt: number;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function parseArgs(args: unknown[]): WorktreeInspectRequest {
  let request: WorktreeInspectRequest;
  const [first, second, third] = args;
  if (first && typeof first === "object" && !Array.isArray(first)) {
    request = { ...(first as WorktreeInspectRequest) };
  } else {
    const opts =
      second && typeof second === "object" && !Array.isArray(second)
        ? (second as Partial<WorktreeInspectRequest>)
        : third && typeof third === "object" && !Array.isArray(third)
          ? (third as Partial<WorktreeInspectRequest>)
          : {};
    request = {
      taskId: typeof first === "string" ? first : "",
      worktreePath:
        typeof second === "string" ? second : typeof opts.worktreePath === "string" ? opts.worktreePath : "",
      ...opts,
    };
  }
  if (typeof request.taskId !== "string" || !request.taskId.trim() || /[\0\r\n]/.test(request.taskId)) {
    throw new ApiError("validation", "Invalid taskId");
  }
  if (typeof request.worktreePath !== "string" || !request.worktreePath.trim() || /[\0\r\n]/.test(request.worktreePath)) {
    throw new ApiError("validation", "A worktreePath is required");
  }
  return request;
}

export function createWorktreeInspector(options: WorktreeInspectorOptions = {}): WorktreeInspector {
  const now = options.now ?? (() => Date.now());
  const ttlMs = positiveMs(options.cacheTtlMs, WORKTREE_CACHE_TTL_MS);
  const cooldownMs = positiveMs(options.refreshCooldownMs, WORKTREE_REFRESH_COOLDOWN_MS);
  const cache = new Map<string, CacheSlot>();
  const inFlight = new Map<string, Promise<WorktreeInspectResult>>();
  let queueTail: Promise<void> = Promise.resolve();

  function schedule<T>(fn: () => T): Promise<T> {
    const run = queueTail.then(fn);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function cachedHit(request: WorktreeInspectRequest): WorktreeInspectResult | undefined {
    const slot = cache.get(request.taskId);
    if (!slot || slot.worktreePath !== request.worktreePath) return undefined;
    const age = now() - slot.computedAt;
    const wantsRefresh = request.refresh === true || request.forceRefresh === true || request.force === true;
    if (age < 0) return { ...slot.result, cached: true };
    if (age < ttlMs) {
      if (wantsRefresh && age >= cooldownMs) return undefined; // eligible refresh
      return { ...slot.result, cached: true };
    }
    // Past TTL: recompute unless a refresh cooldown is still in effect
    // (only reachable when a custom TTL is shorter than the cooldown).
    if (wantsRefresh && age < cooldownMs) return { ...slot.result, cached: true };
    return undefined;
  }

  function compute(request: WorktreeInspectRequest): WorktreeInspectResult {
    // Fail closed if the read-only git environment invariant ever regresses;
    // describeWorktreeStatus invokes git through this same helper.
    if (readonlyGitEnv().GIT_OPTIONAL_LOCKS !== "0") {
      throw new ApiError("source_unavailable", "Read-only git environment is unavailable");
    }
    const info = describeWorktreeStatus({
      taskId: request.taskId,
      worktreePath: request.worktreePath,
      ...(request.worktreeBase ? { worktreeBase: request.worktreeBase } : {}),
      ...(request.baseRevision ? { baseRevision: request.baseRevision } : {}),
      ...(request.isActiveTask !== undefined ? { isActiveTask: request.isActiveTask } : {}),
    });
    cache.set(request.taskId, { result: info, worktreePath: request.worktreePath, computedAt: now() });
    return { ...info, cached: false };
  }

  async function inspectWithDefaultRefresh(
    defaultRefresh: boolean,
    ...args: unknown[]
  ): Promise<WorktreeInspectResult> {
    const request = parseArgs(args);
    if (defaultRefresh) request.refresh = true;
    const hit = cachedHit(request);
    if (hit) return hit;
    const pending = inFlight.get(request.taskId);
    if (pending) return pending;
    const promise = schedule(() => {
      // A queued duplicate may have populated the cache while we waited.
      return cachedHit(request) ?? compute(request);
    });
    inFlight.set(request.taskId, promise);
    const cleanup = (): void => {
      if (inFlight.get(request.taskId) === promise) inFlight.delete(request.taskId);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  function inspectSync(taskId: string, worktreePath: string, opts: Partial<WorktreeInspectRequest> = {}): WorktreeInspectResult {
    const request = parseArgs([taskId, worktreePath, opts]);
    return cachedHit(request) ?? compute(request);
  }

  const inspectAsync = (...args: unknown[]): Promise<WorktreeInspectResult> =>
    inspectWithDefaultRefresh(false, ...args);

  return {
    inspect: inspectAsync as WorktreeInspector["inspect"],
    getStatus: inspectAsync as WorktreeInspector["getStatus"],
    getWorktreeStatus: inspectAsync as WorktreeInspector["getWorktreeStatus"],
    describe: inspectAsync as WorktreeInspector["describe"],
    refresh: ((...args: unknown[]) =>
      inspectWithDefaultRefresh(true, ...args)) as WorktreeInspector["refresh"],
    inspectSync,
    clearCache(): void {
      cache.clear();
    },
    cacheSize(): number {
      return cache.size;
    },
    inFlightCount(): number {
      return inFlight.size;
    },
    gitEnv(): NodeJS.ProcessEnv {
      return readonlyGitEnv();
    },
  };
}

// ---------------------------------------------------------------------------
// Evidence freshness (on-demand; reuses classifyEvidenceFreshness)
// ---------------------------------------------------------------------------

export interface EvidenceFreshnessRecord {
  sourceRevision?: string;
  fileFingerprints?: Record<string, string>;
  filesChanged?: string[];
  worktreePath?: string;
  artifactScope?: "shared-workspace" | "isolated-worktree" | "unknown";
}

export interface EvidenceFreshnessResult {
  freshness: EvidenceFreshness;
  overall: EvidenceFreshness;
  status: EvidenceFreshness;
  freshnessByFile: Record<string, EvidenceFreshness>;
  files: Array<{ path: string; freshness: EvidenceFreshness }>;
  currentRevision?: string;
  sourceRevision?: string;
}

const OVERALL_PRECEDENCE: EvidenceFreshness[] = ["stale", "missing", "isolated", "unverified", "valid"];

function overallFreshness(perFile: EvidenceFreshness[]): EvidenceFreshness {
  for (const level of OVERALL_PRECEDENCE) {
    if (perFile.includes(level)) return level;
  }
  return "unverified";
}

function samePath(a: string, b: string): boolean {
  try {
    return path.resolve(a) === path.resolve(b);
  } catch {
    return a === b;
  }
}

/**
 * Classify recorded evidence against the current workspace at `cwd`.
 * A distinct `worktreePath` marks the artifacts as isolated-worktree
 * evidence (their bytes live outside the shared workspace), matching the
 * handoff semantics in src/runner/handoff.ts.
 */
export function inspectEvidenceFreshness(
  cwd: string,
  record: EvidenceFreshnessRecord,
): EvidenceFreshnessResult {
  const consumerCwd = typeof cwd === "string" && cwd.trim() ? cwd : record?.worktreePath ?? "";
  const currentRevision = consumerCwd ? readShortGitHeadSync(consumerCwd) : undefined;
  const normalizedFingerprints = new Map<string, string>();
  for (const [rawPath, fingerprint] of Object.entries(record?.fileFingerprints ?? {})) {
    const norm = normalizeEvidencePath(rawPath);
    if (norm && typeof fingerprint === "string" && fingerprint) normalizedFingerprints.set(norm, fingerprint);
  }
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const raw of record?.filesChanged ?? []) {
    const norm = normalizeEvidencePath(String(raw));
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  }
  for (const norm of normalizedFingerprints.keys()) {
    if (!seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  }
  const artifactScope =
    record?.artifactScope ??
    (record?.worktreePath && consumerCwd && !samePath(record.worktreePath, consumerCwd)
      ? "isolated-worktree"
      : "shared-workspace");
  const freshnessByFile: Record<string, EvidenceFreshness> = {};
  const files: Array<{ path: string; freshness: EvidenceFreshness }> = [];
  for (const norm of paths.slice(0, 100)) {
    const freshness = classifyEvidenceFreshness({
      filePath: norm,
      artifactScope,
      consumerCwd: consumerCwd || undefined,
      recordedFingerprint: normalizedFingerprints.get(norm),
      recordedRevision: record?.sourceRevision,
      currentRevision,
    });
    freshnessByFile[norm] = freshness;
    files.push({ path: norm, freshness });
  }
  let freshness: EvidenceFreshness;
  if (files.length > 0) {
    freshness = overallFreshness(files.map((f) => f.freshness));
  } else if (
    record?.sourceRevision &&
    currentRevision &&
    record.sourceRevision !== currentRevision
  ) {
    freshness = "stale";
  } else {
    freshness = "unverified";
  }
  return {
    freshness,
    overall: freshness,
    status: freshness,
    freshnessByFile,
    files,
    ...(currentRevision ? { currentRevision } : {}),
    ...(record?.sourceRevision ? { sourceRevision: record.sourceRevision } : {}),
  };
}
