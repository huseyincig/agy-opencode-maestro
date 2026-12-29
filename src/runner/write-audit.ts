import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { auditCoderDiff, auditWriterDiff, isFloorBlockedInWorkspace, isWriteRole } from "../roles.js";
import { isPathInsideDir, redactText, resolveCanonicalPath } from "../security.js";
import type { RoleName } from "../types.js";
import { extractAssistantOutput } from "./output.js";
import type { ManagedTask, RunnerState } from "./types.js";

const MAX_SNAPSHOT_HASH_BYTES = 2 * 1024 * 1024;

interface PeerWriteClaim {
  path: string;
  atMs?: number;
}

interface AuditSessionOptions {
  client: OpenCodeClient;
  managed: ManagedTask;
  sessionId: string;
  baseRole: RoleName;
  execDir: string;
  allowedWriteGlobs: string[];
  writeScope?: string[];
  sessionTouchedPaths?: string[];
  preDirtySnapshot?: Map<string, string>;
  /**
   * F49: Optional start of the current turn. When supplied, sibling evidence
   * created before this instant is not allowed to mask a current violation.
   */
  turnStartedAtMs?: number;
  /** F49: Optional timestamped peer write claims (filtered by turnStartedAtMs). */
  peerClaims?: PeerWriteClaim[];
  signal?: AbortSignal;
  warnings: string[];
}

type AuditResult = { filesChanged: string[]; boundaryViolation: boolean };

function toPlatformSlashes(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p;
}

/** Resolve parent directories canonically while preserving the lexical leaf name (e.g. `.env` symlink). */
function resolveParentPreservingLeaf(absPath: string): string {
  const normalized = path.resolve(absPath);
  const parent = path.dirname(normalized);
  const leaf = path.basename(normalized);
  if (!leaf || parent === normalized) return resolveCanonicalPath(normalized);
  return path.join(resolveCanonicalPath(parent), leaf);
}

export function normalizeRelRepoPath(execDir: string, rawPath: string): string {
  // F40 + N30: Preserve leading/trailing spaces, POSIX backslashes, and lexical symlink leaf names.
  if (!rawPath) return "";
  const realExecDir = resolveCanonicalPath(execDir);
  const abs = path.isAbsolute(rawPath)
    ? resolveParentPreservingLeaf(rawPath)
    : path.resolve(realExecDir, rawPath);
  const rel = isPathInsideDir(abs, realExecDir)
    ? path.relative(realExecDir, abs)
    : path.isAbsolute(rawPath)
      ? path.relative(realExecDir, rawPath)
      : rawPath;
  return toPlatformSlashes(rel).replace(/^\.\//, "");
}

function hashLargeFileStreaming(fullPath: string): string {
  // F69: Bounded-memory streaming hash so same-size, mtime-preserving edits
  // to large pre-dirty files are still detected.
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(fullPath, "r");
  try {
    let position = 0;
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex").slice(0, 16);
}

function fingerprintFile(fullPath: string): string {
  try {
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink()) {
      return `symlink:${fs.readlinkSync(fullPath)}`;
    }
    if (!lst.isFile()) return `other:${lst.mtimeMs}:${lst.size}`;
    const hash =
      lst.size <= MAX_SNAPSHOT_HASH_BYTES
        ? crypto.createHash("sha256").update(fs.readFileSync(fullPath)).digest("hex").slice(0, 16)
        : hashLargeFileStreaming(fullPath);
    // N29: Include file mode bits so mode-only changes (e.g. chmod +x) invalidate pre-dirty snapshots.
    return `sha256:${lst.mode & 0o7777}:${lst.size}:${hash}`;
  } catch {
    return "deleted";
  }
}

function resolveGitTopLevel(execDir: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: execDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
      env: readonlyGitEnv(),
    }).trim();
    return out ? resolveCanonicalPath(out) : null;
  } catch {
    return null;
  }
}

function normalizeGitRootPath(
  execDir: string,
  gitRoot: string | null,
  rawPath: string,
  rootRelative = false,
): { norm: string; full: string } {
  // F40 + N30: Preserve leading/trailing spaces, POSIX backslashes, and lexical symlink names.
  const candidate = toPlatformSlashes(rawPath).replace(/^\.\//, "");
  const realExecDir = resolveCanonicalPath(execDir);
  if (!candidate) return { norm: "", full: realExecDir };
  if (path.isAbsolute(candidate)) {
    const abs = resolveParentPreservingLeaf(candidate);
    const rel = toPlatformSlashes(path.relative(realExecDir, abs)).replace(/^\.\//, "");
    return { norm: rel, full: abs };
  }
  const repoRoot = gitRoot ?? realExecDir;
  let full: string;
  if (rootRelative) {
    full = path.resolve(repoRoot, candidate);
  } else {
    const relSub = gitRoot && gitRoot !== realExecDir && isPathInsideDir(realExecDir, gitRoot)
      ? toPlatformSlashes(path.relative(gitRoot, realExecDir)).replace(/^\.\//, "").replace(/\/+$/, "")
      : "";
    const repoPrefixed = Boolean(relSub && (candidate === relSub || candidate.startsWith(`${relSub}/`)));
    full = path.resolve(repoPrefixed ? repoRoot : realExecDir, candidate);
  }
  const rel = toPlatformSlashes(path.relative(realExecDir, full)).replace(/^\.\//, "");
  return { norm: rel, full };
}

function readPorcelainTokens(execDir: string): string[] {
  // D012: Use NUL-delimited `-z` output so filenames with quotes, spaces, Unicode, or newlines parse losslessly.
  // Force repo-root-relative paths so normalizeGitRootPath attribution is deterministic from subdirectories.
  const out = execFileSync("git", ["-c", "status.relativePaths=false", "status", "--porcelain", "-uall", "-z"], {
    cwd: execDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 3000,
    env: readonlyGitEnv(),
  });
  return out.split("\0");
}

function extractDirtyEntries(tokens: string[]): string[] {
  const rels: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusXY = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (statusXY.includes("R") || statusXY.includes("C")) {
      // Second NUL entry is the original path in rename/copy records; skip it.
      i++;
    }
    if (rel) rels.push(rel);
  }
  return rels;
}

export function capturePreDirtySnapshot(execDir: string): Map<string, string> {
  const snap = new Map<string, string>();
  try {
    const gitRoot = resolveGitTopLevel(execDir);
    for (const rel of extractDirtyEntries(readPorcelainTokens(execDir))) {
      const { norm, full } = normalizeGitRootPath(execDir, gitRoot, rel, true);
      if (norm) snap.set(norm, fingerprintFile(full));
    }
  } catch {
    // non-git workspace or git unavailable -> empty snapshot
  }
  return snap;
}

function isUnchangedFromSnapshot(execDir: string, relPath: string, snapshot?: Map<string, string>): boolean {
  if (!snapshot || !snapshot.has(relPath)) return false;
  const expected = snapshot.get(relPath);
  const full = path.resolve(resolveCanonicalPath(execDir), relPath);
  return fingerprintFile(full) === expected;
}

function getOverlappingSiblings(state: RunnerState, managed: ManagedTask, now: number): ManagedTask[] {
  if (managed.worktreePath) return [];
  const selfRoot = state.fileLocks.resolveLockRoot(managed.cwd, managed.workspaceRoots);
  const siblings: ManagedTask[] = [];
  for (const other of state.tasks.values()) {
    if (other.taskId === managed.taskId) continue;
    if (other.worktreePath) continue;
    if (!isWriteRole(other.baseRole)) continue;
    const hasScope = (other.writeScope?.length ?? 0) > 0 || (other.allowedWriteGlobs?.length ?? 0) > 0;
    if (!hasScope) continue;
    const otherRoot = state.fileLocks.resolveLockRoot(other.cwd, other.workspaceRoots);
    if (otherRoot !== selfRoot) continue;
    const otherEnd = other.finishedAt ?? now;
    if (other.startedAt <= now && otherEnd >= managed.startedAt) {
      siblings.push(other);
    }
  }
  return siblings;
}

function toCanonicalAbs(baseDir: string, relOrAbs: string): string {
  const realBase = resolveCanonicalPath(baseDir);
  return path.isAbsolute(relOrAbs)
    ? resolveCanonicalPath(relOrAbs)
    : resolveCanonicalPath(path.resolve(realBase, relOrAbs));
}

function resolveSiblingExecDir(other: ManagedTask, targetAbs: string): string | null {
  const otherScope = other.writeScope && other.writeScope.length > 0 ? other.writeScope : undefined;
  const otherAllowed = other.allowedWriteGlobs && other.allowedWriteGlobs.length > 0 ? other.allowedWriteGlobs : undefined;
  if (!otherScope && !otherAllowed) return null;
  const otherExecDir = resolveCanonicalPath(other.worktreeExecDir ?? other.worktreePath ?? other.cwd);
  if (!isPathInsideDir(targetAbs, otherExecDir)) return null;
  const relInOther = path.relative(otherExecDir, targetAbs).replace(/\\/g, "/");
  const audit = other.baseRole === "writer"
    ? auditWriterDiff(otherExecDir, [relInOther], otherAllowed ?? otherScope ?? [], otherScope)
    : auditCoderDiff(otherExecDir, [relInOther], otherScope, otherAllowed);
  if (audit.violations.length > 0) return null;
  return otherExecDir;
}

function messageCreatedAtMs(raw: unknown): number | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const info = record.info && typeof record.info === "object" ? (record.info as Record<string, unknown>) : record;
  const time = info.time;
  if (time && typeof time === "object") {
    const created = (time as Record<string, unknown>).created;
    if (typeof created === "number" && Number.isFinite(created)) {
      return created < 1e11 ? created * 1000 : created;
    }
  }
  for (const key of ["createdAtMs", "createdAt", "timestamp"]) {
    const value = info[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function isSiblingEvidenceEligible(other: ManagedTask, sinceMs?: number): boolean {
  // F49: Without a turn window keep legacy behaviour. With one, only accept a
  // sibling whose active/finalizing execution or completed turn intersects the window.
  if (sinceMs === undefined) return true;
  if (other.activeTurnGeneration !== undefined) return true;
  // A sibling between activeTurnGeneration clear (session-turn finally) and finishedAt stamp
  // (e.g. awaiting updateSession({ archived: true })) is still running and overlaps [sinceMs, now].
  if (other.finishedAt === undefined && other.status === "running") return true;
  return other.finishedAt !== undefined && other.finishedAt >= sinceMs;
}

function hasConfirmedTouchedPath(
  other: ManagedTask,
  otherExecDir: string,
  targetAbs: string,
  sinceMs?: number,
): boolean {
  if (!isSiblingEvidenceEligible(other, sinceMs)) return false;
  const siblingStillRunning =
    other.activeTurnGeneration !== undefined || (other.finishedAt === undefined && other.status === "running");
  for (const tp of other.confirmedTouchedPaths) {
    if (toCanonicalAbs(otherExecDir, tp) !== targetAbs) continue;
    if (sinceMs === undefined) return true;
    const at = other.confirmedTouchedPathsAt?.get(tp);
    if (at !== undefined ? at >= sinceMs : siblingStillRunning) return true;
  }
  // If a sibling already completed inside our turn window, its finalized filesChanged is positive evidence
  // even after its OpenCode session has been archived.
  if (other.result?.filesChanged?.length && other.finishedAt !== undefined && (sinceMs === undefined || other.finishedAt >= sinceMs)) {
    for (const fc of other.result.filesChanged) {
      if (toCanonicalAbs(otherExecDir, fc) === targetAbs) return true;
    }
  }
  return false;
}

async function loadSiblingEvidence(
  client: OpenCodeClient,
  sibling: ManagedTask,
  siblingExecDir: string,
  cache: Map<string, Set<string>>,
  sinceMs?: number,
): Promise<Set<string>> {
  const sessionId = sibling.sessionId;
  const cached = sessionId ? cache.get(sessionId) : undefined;
  if (cached) return cached;
  const evidence = new Set<string>();
  try {
    const msgs = await client.getSessionContext(sessionId!, AbortSignal.timeout(1500));
    const singleTurnOverlap = sibling.turnGeneration <= 1 && isSiblingEvidenceEligible(sibling, sinceMs);
    const scoped =
      sinceMs === undefined
        ? msgs
        : msgs.filter((raw) => {
            const created = messageCreatedAtMs(raw);
            if (created !== undefined) return created >= sinceMs;
            return singleTurnOverlap;
          });
    const extracted = extractAssistantOutput(scoped);
    const stampedAt = scoped.reduce<number | undefined>((max, raw) => {
      const ts = messageCreatedAtMs(raw);
      return ts !== undefined && (max === undefined || ts > max) ? ts : max;
    }, undefined) ?? (sinceMs ?? Date.now());
    for (const tp of extracted.touchedPaths) {
      const absTp = toCanonicalAbs(siblingExecDir, tp);
      evidence.add(absTp);
      const relTp = normalizeRelRepoPath(siblingExecDir, absTp);
      if (relTp) {
        sibling.confirmedTouchedPaths.add(relTp);
        const map = (sibling.confirmedTouchedPathsAt ??= new Map<string, number>());
        const prev = map.get(relTp);
        if (prev === undefined || stampedAt > prev) map.set(relTp, stampedAt);
      }
    }
  } catch {
    // If sibling context cannot be inspected, do NOT assume the sibling modified this file.
  }
  if (sessionId) cache.set(sessionId, evidence);
  return evidence;
}

async function hasSiblingSessionEvidence(
  client: OpenCodeClient,
  sibling: ManagedTask,
  siblingExecDir: string,
  targetAbs: string,
  cache: Map<string, Set<string>>,
  sinceMs?: number,
): Promise<boolean> {
  if (!sibling.sessionId) return false;
  const evidence = await loadSiblingEvidence(client, sibling, siblingExecDir, cache, sinceMs);
  return evidence.has(targetAbs);
}

function peerClaimEvidence(execDir: string, claims: PeerWriteClaim[] | undefined, sinceMs?: number): Set<string> {
  const evidence = new Set<string>();
  for (const claim of claims ?? []) {
    if (!claim.path) continue;
    if (sinceMs !== undefined && (claim.atMs === undefined || claim.atMs < sinceMs)) continue;
    evidence.add(toCanonicalAbs(execDir, claim.path));
  }
  return evidence;
}

async function siblingHasPositiveWriteEvidence(
  client: OpenCodeClient,
  siblings: ManagedTask[],
  execDir: string,
  normPath: string,
  siblingEvidenceCache: Map<string, Set<string>>,
  sinceMs?: number,
  peerEvidence: Set<string> = new Set<string>(),
): Promise<boolean> {
  // D010: Compare canonical physical absolute paths across potentially different sibling CWDs!
  const targetAbs = toCanonicalAbs(execDir, normPath);
  if (peerEvidence.has(targetAbs)) return true;
  for (const other of siblings) {
    if (!isSiblingEvidenceEligible(other, sinceMs)) continue;
    const otherExecDir = resolveSiblingExecDir(other, targetAbs);
    if (!otherExecDir) continue;
    if (hasConfirmedTouchedPath(other, otherExecDir, targetAbs, sinceMs)) return true;
    if (await hasSiblingSessionEvidence(client, other, otherExecDir, targetAbs, siblingEvidenceCache, sinceMs)) {
      return true;
    }
  }
  return false;
}

function pickDiffEntryPath(entry: { path?: string; file?: string }): string {
  // F45: Only fall back to `file` when `path` is absent OR empty, so
  // { path: "", file: "unauthorized.ts" } cannot evade the audit.
  return entry.path && entry.path.length > 0 ? entry.path : (entry.file ?? "");
}

function normalizeDiffPaths(
  diffEntries: Awaited<ReturnType<OpenCodeClient["getSessionDiff"]>>,
  execDir: string,
  gitRoot: string | null,
): string[] {
  const rawPaths = diffEntries.map(pickDiffEntryPath).filter((p) => p.length > 0);
  const realExecDir = resolveCanonicalPath(execDir);
  let repoMode = false;
  if (gitRoot && gitRoot !== realExecDir && isPathInsideDir(realExecDir, gitRoot)) {
    const relSub = toPlatformSlashes(path.relative(gitRoot, realExecDir)).replace(/^\.\//, "").replace(/\/+$/, "");
    repoMode = Boolean(relSub && rawPaths.some((p) => {
      const c = toPlatformSlashes(p).replace(/^\.\//, "");
      return c === relSub || c.startsWith(`${relSub}/`);
    }));
  }
  return rawPaths.map((p) => normalizeGitRootPath(execDir, gitRoot, p, repoMode).norm).filter(Boolean);
}

function collectOwnTouchedNorm(opts: AuditSessionOptions, execDir: string): Set<string> {
  return new Set((opts.sessionTouchedPaths ?? []).map((p) => normalizeRelRepoPath(execDir, p)).filter(Boolean));
}

const EPHEMERAL_TOOL_CACHE_RE =
  /(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.vitest)(?:\/|$)|\.(?:pyc|pyo|tsbuildinfo)$/i;
const BUILD_ARTIFACT_SEGMENT_RE = /(?:^|\/)(?:dist|build)(?:\/|$)/i;
const MAX_BOUNDARY_VIOLATION_WARNINGS = 10;
const FLOOR_REASON_RE = /^(?:Path hits non-overridable|Path escapes workspace|Failed to canonicalize|Source code extension is blocked)/;

async function collectAuditedPaths(
  opts: AuditSessionOptions,
  rawDiffPaths: string[],
  ownTouchedNorm: Set<string>,
  siblings: ManagedTask[],
): Promise<string[]> {
  const { client, execDir, preDirtySnapshot } = opts;
  const siblingEvidenceCache = new Map<string, Set<string>>();
  const sinceMs = opts.turnStartedAtMs;
  const peerEvidence = peerClaimEvidence(execDir, opts.peerClaims, sinceMs);
  const rawPathsSet = new Set<string>();
  for (const p of rawDiffPaths) {
    const norm = normalizeRelRepoPath(execDir, p);
    if (ownTouchedNorm.has(norm)) { rawPathsSet.add(p); continue; }
    if (isUnchangedFromSnapshot(execDir, norm, preDirtySnapshot)) continue;
    // Never allow ephemeral cache or sibling excuses to bypass the non-overridable .git/secret floor.
    if (isFloorBlockedInWorkspace(execDir, norm)) { rawPathsSet.add(p); continue; }
    if (EPHEMERAL_TOOL_CACHE_RE.test(norm.replace(/\\/g, "/"))) continue;
    // B04: Require positive sibling write evidence (never excuse solely by scope).
    if (
      (siblings.length > 0 || peerEvidence.size > 0) &&
      (await siblingHasPositiveWriteEvidence(client, siblings, execDir, norm, siblingEvidenceCache, sinceMs, peerEvidence))
    ) continue;
    rawPathsSet.add(p);
  }
  for (const touched of ownTouchedNorm) {
    if (!Array.from(rawPathsSet).some((p) => normalizeRelRepoPath(execDir, p) === touched)) rawPathsSet.add(touched);
  }
  return Array.from(rawPathsSet);
}

function applyBoundaryAudit(
  baseRole: RoleName,
  execDir: string,
  rawPaths: string[],
  allowedWriteGlobs: string[],
  writeScope: string[] | undefined,
  warnings: string[],
  hasOverlappingSiblings = false,
): AuditResult {
  const audit = baseRole === "writer"
    ? auditWriterDiff(execDir, rawPaths, allowedWriteGlobs, writeScope)
    : auditCoderDiff(execDir, rawPaths, writeScope, allowedWriteGlobs);
  if (audit.violations.length === 0) return { filesChanged: rawPaths, boundaryViolation: false };
  const floorFirst = [...audit.violations].sort((a, b) => Number(FLOOR_REASON_RE.test(b.reason)) - Number(FLOOR_REASON_RE.test(a.reason)));
  for (const v of floorFirst.slice(0, MAX_BOUNDARY_VIOLATION_WARNINGS)) {
    warnings.push(`BOUNDARY VIOLATION: ${baseRole} modified disallowed path "${v.path}" (${v.reason})`);
  }
  const hidden = audit.violations.length - MAX_BOUNDARY_VIOLATION_WARNINGS;
  if (hidden > 0) warnings.push(`BOUNDARY VIOLATION: ... and ${hidden} additional disallowed path(s) (see filesChanged for full list).`);
  if (hasOverlappingSiblings && audit.violations.some((v) => BUILD_ARTIFACT_SEGMENT_RE.test(v.path))) {
    warnings.push("Hint: overlapping shared-tree write sibling(s) were active during this turn; for parallel monorepo builds emitting tracked dist/ artifacts, use useWorktree: true or --noEmit checks.");
  }
  return { filesChanged: rawPaths, boundaryViolation: true };
}

export async function auditSessionFiles(
  state: RunnerState,
  opts: AuditSessionOptions,
): Promise<AuditResult> {
  const { client, managed, sessionId, baseRole, execDir, allowedWriteGlobs, writeScope, signal, warnings } = opts;
  if (!isWriteRole(baseRole)) return { filesChanged: [], boundaryViolation: false };
  try {
    const diffEntries = await client.getSessionDiff(sessionId, signal);
    const gitRoot = resolveGitTopLevel(execDir);
    const rawDiffPaths = normalizeDiffPaths(diffEntries, execDir, gitRoot);
    const ownTouchedNorm = collectOwnTouchedNorm(opts, execDir);
    const siblings = getOverlappingSiblings(state, managed, Date.now());
    const rawPaths = await collectAuditedPaths(opts, rawDiffPaths, ownTouchedNorm, siblings);
    return applyBoundaryAudit(baseRole, execDir, rawPaths, allowedWriteGlobs, writeScope, warnings, siblings.length > 0);
  } catch (diffErr) {
    warnings.push(`BOUNDARY AUDIT ERROR: failed to fetch ${baseRole} session diff (${redactText((diffErr as Error).message)})`);
    return { filesChanged: Array.from(collectOwnTouchedNorm(opts, execDir)), boundaryViolation: true };
  }
}
