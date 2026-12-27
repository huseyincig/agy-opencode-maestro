import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "../roles/definitions.js";
import { matchesGlobPattern } from "../roles/permissions.js";
import { isOwnerProcessAlive, type PersistedTaskRecord } from "../run-log.js";
import { isPathInsideDir, resolveCanonicalPath } from "../security.js";
import { persistTask } from "./recovery.js";
import type { ManagedTask, RunnerState, WorktreeInfo } from "./types.js";
import { detachWorktreeFromTask } from "./worktree-integrate-helpers.js";
import { deriveParentRepoFromWorktree, describeWorktreeStatus, hasUnintegratedWorktreeCommits } from "./worktree-status.js";

const SAFE_WORKTREE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeWorktreeTaskId(taskId: string): boolean {
  return SAFE_WORKTREE_TASK_ID_RE.test(taskId) && taskId !== "." && taskId !== "..";
}

// F18: Only reject exact parent-traversal paths, mirroring isPathInsideDir. A valid child
// directory name such as "..cache" must NOT be treated as escaping the repository root.
function isNonTraversingRelativePath(rel: string): boolean {
  if (!rel || rel === ".") return false;
  if (path.isAbsolute(rel)) return false;
  if (rel === "..") return false;
  return !rel.startsWith("../") && !rel.startsWith("..\\");
}

export interface CreateCoderWorktreeOptions {
  base?: "head" | "working-tree";
  writeScope?: string[];
}

function listDirtyRepoPaths(repoRoot: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall", "-z"], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env: readonlyGitEnv(),
    });
    const tokens = out.split("\0");
    const rels: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3).replace(/\\/g, "/");
      if (xy.includes("R") || xy.includes("C")) i++;
      if (rel) rels.push(rel);
    }
    return rels;
  } catch {
    return [];
  }
}

function buildHeadDirtyWarning(dirtyPaths: string[], relSubdir: string, writeScope?: string[]): string | undefined {
  if (dirtyPaths.length === 0) return undefined;
  const normSub = relSubdir ? `${relSubdir.replace(/\\/g, "/").replace(/\/+$/, "")}/` : "";
  const overlapping = (writeScope && writeScope.length > 0)
    ? dirtyPaths.filter((p) => {
        const scoped = normSub && p.startsWith(normSub) ? p.slice(normSub.length) : p;
        return writeScope.some((pat) => matchesGlobPattern(scoped, pat) || matchesGlobPattern(p, pat));
      })
    : [];
  const sample = (overlapping.length > 0 ? overlapping : dirtyPaths).slice(0, 8);
  const more = (overlapping.length > 0 ? overlapping.length : dirtyPaths.length) - sample.length;
  const suffix = more > 0 ? `, +${more} more` : "";
  if (overlapping.length > 0) {
    return `Worktree branched from HEAD while ${overlapping.length} uncommitted file(s) overlap writeScope (${sample.join(", ")}${suffix}); these uncommitted edits are NOT in the worktree (use worktreeBase="working-tree" or commit first if needed).`;
  }
  return `Worktree branched from HEAD while main working tree has ${dirtyPaths.length} uncommitted change(s) (${sample.join(", ")}${suffix}); these uncommitted edits are NOT in the worktree (use worktreeBase="working-tree" if needed).`;
}

function applyWorkingTreeToWorktree(
  realRepoRoot: string, realWorktreeRoot: string, warnings: string[],
): void {
  const patch = execFileSync("git", ["diff", "--binary", "HEAD"], {
    cwd: realRepoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env: readonlyGitEnv(),
  });
  if (patch.length > 0) {
    execFileSync("git", ["apply", "--allow-empty", "--whitespace=nowarn"], {
      cwd: realWorktreeRoot, input: patch, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000,
    });
  }
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: realRepoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: readonlyGitEnv(),
  }).split("\0").filter(Boolean);
  const skipped: string[] = [];
  for (const rel of untracked) {
    const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!norm || FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(norm, pat))) {
      skipped.push(norm || rel);
      continue;
    }
    const src = path.resolve(realRepoRoot, rel);
    const dst = path.resolve(realWorktreeRoot, rel);
    if (!isPathInsideDir(src, realRepoRoot) || !isPathInsideDir(dst, realWorktreeRoot)) {
      skipped.push(norm);
      continue;
    }
    try {
      const lst = fs.lstatSync(src);
      if (lst.isSymbolicLink() || !lst.isFile()) { skipped.push(norm); continue; }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } catch {
      skipped.push(norm);
    }
  }
  if (skipped.length > 0) {
    const shown = skipped.slice(0, 6).join(", ");
    const more = skipped.length > 6 ? `, +${skipped.length - 6} more` : "";
    warnings.push(`worktreeBase="working-tree" skipped ${skipped.length} untracked non-regular/secret-floor path(s): ${shown}${more}.`);
  }
}

/** Runs git against a throwaway index copy, leaving the real index and `git status` untouched. */
export function withTempIndex<T>(dir: string, fn: (env: NodeJS.ProcessEnv) => T): T {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aom-index-"));
  try {
    const index = path.resolve(dir, execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: dir, encoding: "utf8", env: readonlyGitEnv() }).trim());
    const copy = path.join(tmp, "index");
    if (fs.existsSync(index)) {
      const { atime, mtime } = fs.statSync(index);
      fs.copyFileSync(index, copy);
      fs.utimesSync(copy, atime, mtime); // keeps git's racy-entry detection intact
    }
    return fn({ ...process.env, GIT_INDEX_FILE: copy });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function captureWorktreeTree(dir: string): string {
  return withTempIndex(dir, (env) => {
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "pipe", timeout: 15_000, env });
    return execFileSync("git", ["write-tree"], { cwd: dir, encoding: "utf8", stdio: "pipe", timeout: 10_000, env }).trim();
  });
}

export function createCoderWorktree(
  cwd: string,
  dataDir: string,
  taskId: string,
  options: CreateCoderWorktreeOptions = {},
): {
  worktreePath: string;
  worktreeExecDir: string;
  repoRoot: string;
  relSubdir: string;
  worktreeBase: "head" | "working-tree";
  baseRevision?: string;
  baselineTree?: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  let baselineTree: string | undefined;
  const base = options.base ?? "head";
  if (!isSafeWorktreeTaskId(taskId)) throw new Error(`Invalid taskId for worktree creation: "${taskId}"`);
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env: readonlyGitEnv(),
  }).trim();
  const realRepoRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd);
  const rawRel = path.relative(realRepoRoot, realCwd);
  const relSubdir = isNonTraversingRelativePath(rawRel) ? rawRel : "";

  const worktreesDir = path.join(dataDir, "worktrees");
  fs.mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  const worktreePath = path.join(worktreesDir, taskId);
  if (!isPathInsideDir(worktreePath, worktreesDir)) {
    throw new Error(`Refusing to create worktree outside managed worktrees root: "${worktreePath}"`);
  }
  const dirtyPaths = base === "head" ? listDirtyRepoPaths(realRepoRoot) : [];
  execFileSync("git", ["worktree", "add", "--detach", worktreePath, "HEAD"], {
    cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000,
  });
  const realWorktreeRoot = fs.existsSync(worktreePath) ? fs.realpathSync(worktreePath) : path.resolve(worktreePath);
  if (base === "working-tree") {
    try {
      applyWorkingTreeToWorktree(realRepoRoot, realWorktreeRoot, warnings);
      baselineTree = captureWorktreeTree(realWorktreeRoot);
    } catch (err) {
      removeGitWorktree(repoRoot, worktreePath);
      throw new Error(`Failed to snapshot working tree into worktree: ${(err as Error).message}`);
    }
  } else {
    const dirtyWarn = buildHeadDirtyWarning(dirtyPaths, relSubdir, options.writeScope);
    if (dirtyWarn) warnings.push(dirtyWarn);
  }
  const candidateExecDir = relSubdir ? path.join(worktreePath, relSubdir) : worktreePath;
  // D013: Never silently fall back to worktree root if requested subdirectory does not exist in HEAD.
  if (relSubdir && !fs.existsSync(candidateExecDir)) {
    removeGitWorktree(repoRoot, worktreePath);
    throw new Error(
      `Cannot create coder worktree for subdirectory "${relSubdir}": path does not exist in ${base === "working-tree" ? "working tree" : "HEAD"}. Commit it or run from the repository root.`,
    );
  }
  // F41: The mapped subdirectory may be a symlink committed in HEAD that escapes the worktree.
  // Resolve it canonically and fail closed instead of dispatching work outside the worktree.
  let realExecDir: string;
  try { realExecDir = fs.realpathSync(candidateExecDir); }
  catch {
    removeGitWorktree(repoRoot, worktreePath);
    throw new Error(`Cannot create coder worktree for subdirectory "${relSubdir || "."}": mapped path could not be resolved.`);
  }
  if (!isPathInsideDir(realExecDir, realWorktreeRoot)) {
    removeGitWorktree(repoRoot, worktreePath);
    throw new Error(`Refusing to dispatch coder task: mapped worktree subdirectory "${relSubdir || "."}" resolves outside worktree "${worktreePath}".`);
  }
  let mappedStat: fs.Stats;
  try { mappedStat = fs.statSync(realExecDir); }
  catch {
    removeGitWorktree(repoRoot, worktreePath);
    throw new Error(`Cannot create coder worktree for subdirectory "${relSubdir || "."}": mapped HEAD path could not be stated.`);
  }
  if (!mappedStat.isDirectory()) {
    removeGitWorktree(repoRoot, worktreePath);
    throw new Error(`Cannot create coder worktree for subdirectory "${relSubdir || "."}": mapped HEAD path is not a directory.`);
  }
  let baseRevision: string | undefined;
  try {
    baseRevision = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 2000, env: readonlyGitEnv(),
    }).trim() || undefined;
  } catch { /* ignore */ }
  return { worktreePath, worktreeExecDir: candidateExecDir, repoRoot, relSubdir, worktreeBase: base, baseRevision, baselineTree, warnings };
}

export function removeGitWorktree(repoRoot: string | undefined, worktreePath: string): boolean {
  if (!fs.existsSync(worktreePath)) return true;
  if (repoRoot) {
    try {
      execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
        cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
      });
      return true;
    } catch {
      // fall through to filesystem cleanup + prune
    }
  }
  try {
    fs.rmSync(worktreePath, { recursive: true, force: true });
    if (repoRoot) {
      execFileSync("git", ["worktree", "prune"], {
        cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000,
      });
    }
    return true;
  } catch {
    return false;
  }
}

function parseNulSeparatedPorcelain(statusOut: string): string[] {
  const changedPaths: string[] = [];
  const tokens = statusOut.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusXY = entry.slice(0, 2);
    // F62: With -z entries are NUL-delimited and paths are verbatim. Never trim, so legal
    // leading/trailing spaces in filenames survive losslessly.
    const rel = entry.slice(3);
    if (statusXY.includes("R") || statusXY.includes("C")) {
      i++; // rename/copy source path follows as the next NUL token
    }
    if (rel) changedPaths.push(rel);
  }
  return changedPaths;
}

export function cleanupEmptyWorktree(repoRoot: string, worktreePath: string): { kept: boolean; changedPaths: string[] } {
  try {
    // F62: Force all untracked files and NUL-delimited output so a repo config such as
    // status.showUntrackedFiles=no can never hide a dirty worktree and get it deleted.
    const statusOut = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env: readonlyGitEnv(),
    });
    if (!statusOut) {
      // N31: Preserve clean worktrees holding detached/unintegrated commits not reachable from any ref.
      if (hasUnintegratedWorktreeCommits(worktreePath)) {
        return { kept: true, changedPaths: [] };
      }
      // B12: Only report worktree removed if git/fs removal actually succeeded.
      const removed = removeGitWorktree(repoRoot, worktreePath);
      return { kept: !removed, changedPaths: [] };
    }
    return { kept: true, changedPaths: parseNulSeparatedPorcelain(statusOut) };
  } catch {
    return { kept: true, changedPaths: [] };
  }
}

export interface WorktreeMetaHint {
  worktreeBase?: "head" | "working-tree";
  baseRevision?: string;
  isActiveTask?: boolean;
}

function describeWorktreeEntry(
  worktreesDir: string,
  entry: string,
  metaLookup?: (taskId: string) => WorktreeMetaHint | undefined,
): WorktreeInfo | undefined {
  const wtPath = path.join(worktreesDir, entry);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(wtPath);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory()) return undefined;
  const meta = metaLookup?.(entry);
  return describeWorktreeStatus({
    taskId: entry,
    worktreePath: wtPath,
    worktreeBase: meta?.worktreeBase,
    baseRevision: meta?.baseRevision,
    isActiveTask: meta?.isActiveTask,
  });
}

export function buildWorktreeMetaLookup(state: RunnerState): (taskId: string) => WorktreeMetaHint | undefined {
  let indexCache: Map<string, PersistedTaskRecord> | null = null;
  return (taskId: string) => {
    const t = state.tasks.get(taskId);
    if (t) {
      const isActiveTask =
        t.status === "queued" || t.status === "running" || t.status === "needs_input" || state.resumingTasks.has(taskId);
      return { worktreeBase: t.worktreeBase, baseRevision: t.worktreeBaseRevision, isActiveTask };
    }
    if (!indexCache) {
      indexCache = new Map(state.runLogs.loadIndex().map((r) => [r.taskId, r]));
    }
    const rec = indexCache.get(taskId);
    return rec ? { worktreeBase: rec.worktreeBase, baseRevision: rec.worktreeBaseRevision } : undefined;
  };
}

export function listWorktrees(
  dataDir: string,
  metaLookup?: (taskId: string) => WorktreeMetaHint | undefined,
): WorktreeInfo[] {
  const worktreesDir = path.join(dataDir, "worktrees");
  if (!fs.existsSync(worktreesDir)) return [];
  const results: WorktreeInfo[] = [];
  try {
    for (const entry of fs.readdirSync(worktreesDir)) {
      const info = describeWorktreeEntry(worktreesDir, entry, metaLookup);
      if (info) results.push(info);
    }
  } catch {
    return [];
  }
  return results;
}

function assertWorktreeCleanupAllowed(
  state: RunnerState,
  taskId: string,
  t: ManagedTask | undefined,
  allowFinalizing = false,
  force = false,
): void {
  if (state.integratingTasks?.has(taskId)) throw new Error(`Cannot clean up worktree for task "${taskId}" while it is being integrated.`);
  const finalizingConfirmed =
    allowFinalizing && t?.confirmedSessionTerminal === true && !t.needsReconciliation && !state.resumingTasks.has(taskId);
  const active = t && (t.status === "queued" || t.status === "running" || state.resumingTasks.has(taskId));
  if (t && !finalizingConfirmed && (active || (t.status === "needs_input" && !force))) {
    throw new Error(`Cannot clean up worktree for active/resuming task "${taskId}" (status=${t.status}). Cancel the task first.`);
  }
  if (t?.needsReconciliation) {
    throw new Error(`Cannot clean up worktree for task "${taskId}" while session termination has not been confirmed (reconciliation pending).`);
  }
}

function assertWorktreePathWithinRoot(worktreePath: string, worktreesRoot: string): void {
  if (
    !isPathInsideDir(worktreePath, worktreesRoot) ||
    resolveCanonicalPath(worktreePath) === resolveCanonicalPath(worktreesRoot)
  ) {
    throw new Error(`Refusing to clean up worktree path outside managed worktrees root: "${worktreePath}"`);
  }
}

function readDirtyFilesOrThrow(worktreePath: string, taskId: string): string[] {
  try {
    // F62: Never let status.showUntrackedFiles=no make a dirty worktree look clean.
    const statusOut = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: worktreePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000, env: readonlyGitEnv(),
    });
    return parseNulSeparatedPorcelain(statusOut);
  } catch {
    throw new Error(
      `Cannot verify cleanliness of worktree "${worktreePath}" for task "${taskId}". Pass force=true (or forceCleanupWorktree=true) to force removal.`,
    );
  }
}

// F54: A worktree may belong to a live foreign Maestro process whose task record is not in
// this process's in-memory task map (e.g. immediately after a restart). Never delete it.
function findForeignLiveOwner(state: RunnerState, taskId: string): PersistedTaskRecord | undefined {
  try {
    const rec = state.runLogs.loadIndex().find((r) => r.taskId === taskId);
    if (!rec) return undefined;
    if (rec.ownerInstanceId === state.instanceId) return undefined;
    const ownerLive = typeof rec.ownerPid === "number" && isOwnerProcessAlive(rec.ownerPid, {
      expectedStartTime: rec.ownerPidStartTime, recordStartedAt: rec.updatedAt ?? rec.startedAt, sameProcessForeignInstance: true,
    });
    if (!ownerLive) return undefined;
    const active =
      rec.status === "queued" ||
      rec.status === "running" ||
      rec.status === "needs_input" ||
      rec.needsReconciliation === true;
    return active ? rec : undefined;
  } catch {
    // Best-effort ownership lookup; path/dirty/reachability guards still apply.
    return undefined;
  }
}

function resolveCleanupRepoRoot(cwd: string | undefined, worktreePath: string): string | undefined {
  let repoRoot: string | undefined;
  if (cwd) {
    try {
      repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env: readonlyGitEnv(),
      }).trim();
    } catch {
      repoRoot = undefined;
    }
  }
  if (!repoRoot) {
    repoRoot = deriveParentRepoFromWorktree(worktreePath);
  }
  return repoRoot;
}

export function cleanupWorktree(
  state: RunnerState,
  taskId: string,
  opts: { force?: boolean; allowFinalizing?: boolean } = {},
): { taskId: string; removed: boolean; worktreePath?: string } {
  if (!isSafeWorktreeTaskId(taskId)) {
    throw new Error(`Invalid taskId for worktree cleanup: "${taskId}"`);
  }
  const t = state.tasks.get(taskId);
  assertWorktreeCleanupAllowed(state, taskId, t, opts.allowFinalizing === true, opts.force === true);
  if (!t) {
    const foreignOwner = findForeignLiveOwner(state, taskId);
    if (foreignOwner) {
      throw new Error(
        `Cannot clean up worktree for task "${taskId}" owned by another live Maestro process (pid=${foreignOwner.ownerPid}, status=${foreignOwner.status}). Stop that process first.`,
      );
    }
  }
  const worktreesRoot = path.join(state.dataDir, "worktrees");
  const worktreePath = t?.worktreePath ?? path.join(worktreesRoot, taskId);
  assertWorktreePathWithinRoot(worktreePath, worktreesRoot);
  if (!fs.existsSync(worktreePath)) {
    if (t?.worktreePath) detachWorktreeFromTask(state, t);
    else if (t) persistTask(state, t, t.result);
    return { taskId, removed: false };
  }
  if (!opts.force) {
    const dirtyFiles = readDirtyFilesOrThrow(worktreePath, taskId);
    if (dirtyFiles.length > 0) {
      throw new Error(
        `Worktree for task "${taskId}" has uncommitted changes ([${dirtyFiles.slice(0, 10).join(", ")}]). Pass force=true (or forceCleanupWorktree=true) to permanently delete it.`,
      );
    }
    // F66 + AOM-R05: Preserve clean worktrees that still hold commits not integrated into parent HEAD.
    if (hasUnintegratedWorktreeCommits(worktreePath)) {
      throw new Error(
        `Worktree for task "${taskId}" has commits not yet integrated into parent repository HEAD (unintegrated work). Pass force=true (or forceCleanupWorktree=true) to permanently delete it.`,
      );
    }
  }
  const repoRoot = resolveCleanupRepoRoot(t?.cwd, worktreePath);
  const removed = removeGitWorktree(repoRoot, worktreePath);
  if (removed) detachWorktreeFromTask(state, t, t ? undefined : state.runLogs.getTaskRecord(taskId));
  return { taskId, removed, worktreePath };
}
