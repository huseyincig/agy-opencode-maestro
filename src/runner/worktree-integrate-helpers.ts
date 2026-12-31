import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../config.js";
import { readonlyGitEnv } from "../git-env.js";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "../roles/definitions.js";
import { matchesGlobPattern } from "../roles/permissions.js";
import { auditCoderDiff, auditWriterDiff } from "../roles/write-audit.js";
import type { PersistedTaskRecord } from "../run-log.js";
import { isPathInsideDir, resolveCanonicalPath } from "../security.js";
import { persistTask } from "./recovery.js";
import type { ManagedTask, RunnerState } from "./types.js";

export const MAX_PATCH_BYTES = 64 * 1024 * 1024;

export interface IntegrationTarget {
  managed?: ManagedTask;
  record?: PersistedTaskRecord;
  cwd: string;
  worktreePath: string;
  repoRoot: string;
  baseRef: string;
}

export interface WorktreeChange {
  path: string;
  mode: string;
}

export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = readonlyGitEnv(), input?: string | Buffer): Buffer {
  return execFileSync("git", args, { cwd, env, input, stdio: "pipe", timeout: 30_000, maxBuffer: MAX_PATCH_BYTES });
}

function isActiveStatus(status: string): boolean {
  return status === "queued" || status === "running" || status === "needs_input";
}

export function assertIdle(state: RunnerState, taskId: string, managed?: ManagedTask, record?: PersistedTaskRecord): void {
  const foreign = record && record.ownerInstanceId !== state.instanceId ? record : undefined;
  for (const task of [managed ?? record, foreign]) {
    if (!task) continue;
    if (isActiveStatus(task.status)) {
      throw new Error(`Cannot integrate active task "${taskId}" (status=${task.status}). Wait for it to finish or cancel it first.`);
    }
    if (task.needsReconciliation) {
      throw new Error(`Cannot integrate task "${taskId}" while session reconciliation is pending.`);
    }
  }
}

/** Throws for untrusted work; returns a warning when `allowPartial` salvages unsuccessful work. */
export function assertTrustedOutcome(
  taskId: string, managed: ManagedTask | undefined, record: PersistedTaskRecord | undefined,
  opts: { allowUnverified?: boolean; allowPartial?: boolean },
): string | undefined {
  const result = managed?.result;
  const boundary = result?.boundaryViolation === true || record?.boundaryViolation === true ||
    (result?.errorCategory ?? record?.errorCategory) === "boundary_violation";
  if (boundary) throw new Error(`Refusing to integrate task "${taskId}": it has a boundary violation. Review the worktree manually.`);
  const status = result?.status ?? (managed ?? record)?.status;
  const structured = result ? result.structured : record?.structured;
  const problems = [
    ...(status !== "completed" ? [`status=${status}`] : []),
    ...(structured?.contract?.ok === false ? ["output contract failed"] : []),
  ].join(", ");
  if (problems && opts.allowPartial !== true) {
    throw new Error(`Refusing to integrate task "${taskId}": unsuccessful outcome (${problems}). Pass allowPartial=true to salvage it.`);
  }
  const verified = result ? result.structured?.verification?.ok : record?.verification?.ok;
  if (verified === false && opts.allowUnverified !== true) {
    throw new Error(`Refusing to integrate task "${taskId}": verification failed. Pass allowUnverified=true to override.`);
  }
  return problems ? `Salvaging partial work from task "${taskId}" (${problems}); review it before relying on it.` : undefined;
}

function toRootPath(root: string): string | undefined {
  try { return fs.realpathSync(root.startsWith("file://") ? fileURLToPath(root) : root); }
  catch { return undefined; }
}

export function assertAuthorized(paths: string[], mcpRoots: string[] | undefined): void {
  if (!mcpRoots || mcpRoots.length === 0) return;
  const roots = mcpRoots.map(toRootPath).filter((r): r is string => Boolean(r));
  const denied = paths.find((p) => !roots.some((root) => isPathInsideDir(p, root)));
  if (denied !== undefined) throw new Error(`Workspace path "${denied}" is not inside an authorized MCP workspace root.`);
}

const commonGitDir = (dir: string) =>
  resolveCanonicalPath(path.resolve(dir, git(dir, ["rev-parse", "--git-common-dir"]).toString("utf8").trim()));

/** The checkout the task ran in, which may be a linked worktree rather than the primary checkout. */
export function resolveRepoRoot(taskId: string, worktreePath: string, cwd: string): string {
  const invalid = `"${worktreePath}" is not a valid git worktree of the repository containing task "${taskId}".`;
  try {
    const repoRoot = fs.realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).toString("utf8").trim());
    const wanted = resolveCanonicalPath(worktreePath);
    const listed = git(repoRoot, ["worktree", "list", "--porcelain"]).toString("utf8").split("\n")
      .some((l) => l.startsWith("worktree ") && resolveCanonicalPath(l.slice(9)) === wanted);
    if (listed && resolveCanonicalPath(repoRoot) !== wanted && commonGitDir(repoRoot) === commonGitDir(worktreePath)) return repoRoot;
  } catch (err) {
    throw new Error(invalid, { cause: err });
  }
  throw new Error(invalid);
}

const isProtectedPath = (rel: string) => FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(rel, pat));

function assertSafeSymlink(worktreePath: string, rel: string): void {
  const link = path.join(worktreePath, rel);
  const target = resolveCanonicalPath(link);
  if (path.isAbsolute(fs.readlinkSync(link)) || !isPathInsideDir(target, worktreePath) ||
    isProtectedPath(path.relative(resolveCanonicalPath(worktreePath), target).replace(/\\/g, "/"))) {
    throw new Error(`Refusing to integrate symlink "${rel}": its target is absolute, protected or outside the worktree.`);
  }
}

/** Same rules as the post-turn write audit, applied relative to the task cwd inside the target checkout. */
function assertWithinTaskScope(state: RunnerState, target: IntegrationTarget, changes: WorktreeChange[]): void {
  const task = (target.managed ?? target.record)!;
  const writeScope = task.writeScope?.length ? task.writeScope : undefined;
  // allowedWriteGlobs is not persisted, so restarted tasks use the current role configuration.
  const globs = target.managed?.allowedWriteGlobs ?? getEffectiveRoleConfig(
    loadEffectiveConfig({ dataDir: state.dataDir, cwd: target.cwd, strictUserPolicy: true }), task.role,
  ).allowedWriteGlobs;
  // An explicit empty list is deny-all, so only an absent one may skip the audit.
  if (!writeScope && globs === undefined) return;
  const paths = changes.map((c) => path.join(target.repoRoot, c.path));
  const audit = task.baseRole === "writer"
    ? auditWriterDiff(target.cwd, paths, globs, writeScope)
    : auditCoderDiff(target.cwd, paths, writeScope, globs);
  if (audit.violations.length === 0) return;
  const details = audit.violations.slice(0, 5).map((v) => `"${v.path}" (${v.reason})`).join("; ");
  throw new Error(`Refusing to integrate task "${task.taskId}": boundary violation, changes outside its write scope: ${details}.`);
}

export function assertSafeChanges(
  state: RunnerState, target: IntegrationTarget, changes: WorktreeChange[], mcpRoots: string[] | undefined,
): void {
  for (const { path: rel, mode } of changes) {
    if (!rel || path.isAbsolute(rel) || rel.split("/").includes("..")) throw new Error(`Unsafe changed path "${rel}".`);
    if (isProtectedPath(rel)) throw new Error(`Refusing to integrate protected (secret/git floor) path "${rel}".`);
    if (mode === "160000") throw new Error(`Refusing to integrate nested repository/submodule "${rel}".`);
    if (mode === "120000") assertSafeSymlink(target.worktreePath, rel);
    if (!isPathInsideDir(path.join(target.repoRoot, rel), target.repoRoot)) {
      throw new Error(`Changed path "${rel}" resolves outside the repository.`);
    }
  }
  assertAuthorized(changes.map((c) => path.join(target.repoRoot, c.path)), mcpRoots);
  assertWithinTaskScope(state, target, changes);
}

function existsInTree(worktreePath: string, ref: string, rel: string): boolean {
  try { git(worktreePath, ["cat-file", "-e", `${ref}:${rel}`]); return true; }
  catch { return false; }
}

/** Outputs still on disk that the diff cannot carry (gitignored), and would be lost with the worktree. */
export function findOmittedOutputs(target: IntegrationTarget, changes: WorktreeChange[]): string[] {
  const { managed, record, worktreePath, baseRef } = target;
  const root = resolveCanonicalPath(worktreePath);
  const execDir = (managed ?? record)?.worktreeExecDir ?? worktreePath;
  const inDiff = new Set(changes.map((c) => c.path));
  const omitted = new Set<string>();
  for (const file of managed?.result?.filesChanged ?? record?.filesChanged ?? []) {
    const abs = [execDir, worktreePath].map((dir) => path.resolve(dir, file)).find((p) => fs.existsSync(p));
    if (!abs || fs.statSync(abs).isDirectory()) continue;
    const rel = path.relative(root, path.join(resolveCanonicalPath(path.dirname(abs)), path.basename(abs))).replace(/\\/g, "/");
    // A path identical to the base tree (e.g. edited then reverted) has nothing to lose.
    if (rel.startsWith("../") || inDiff.has(rel) || existsInTree(worktreePath, baseRef, rel)) continue;
    omitted.add(rel);
  }
  const ignored = git(worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"]);
  for (const entry of ignored.toString("utf8").split("\0").filter(Boolean)) {
    const rel = entry.replace(/\/$/, "");
    if (path.basename(rel) === "node_modules" && fs.lstatSync(path.join(worktreePath, rel)).isSymbolicLink()) continue;
    omitted.add(entry);
  }
  return [...omitted];
}

export const PENDING_WORKTREE_ACTION_PREFIX = "Pending isolated worktree changes";

function dropPendingWorktreeAction(holder: { nextActions?: string[] }): void {
  const kept = holder.nextActions?.filter((action) => !action.startsWith(PENDING_WORKTREE_ACTION_PREFIX));
  if (kept?.length) holder.nextActions = kept;
  else delete holder.nextActions;
}

/**
 * Forgets a removed worktree. The permission hash is dropped because the session is bound to the
 * deleted directory, so the next steer must rotate to a fresh one. The caller persists.
 */
export function markWorktreeDetachedInMemory(managed: ManagedTask): void {
  managed.worktreePath = undefined;
  managed.worktreeExecDir = undefined;
  managed.worktreeBaselineTree = undefined;
  managed.permissionHash = undefined;
  managed.sessionDirectoryChanged = true;
  if (managed.result) {
    delete managed.result.worktreePath;
    delete managed.result.worktreeStatus;
    dropPendingWorktreeAction(managed.result);
  }
}

export function detachWorktreeFromTask(state: RunnerState, managed?: ManagedTask, record?: PersistedTaskRecord): void {
  if (managed) {
    markWorktreeDetachedInMemory(managed);
    persistTask(state, managed, managed.result);
  } else if (record) {
    const { worktreePath: _path, worktreeExecDir: _dir, worktreeBaselineTree: _tree, permissionHash: _hash, ...rest } = record;
    dropPendingWorktreeAction(rest as { nextActions?: string[] });
    state.runLogs.saveTaskRecord(rest);
  }
}
