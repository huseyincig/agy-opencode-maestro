import fs from "node:fs";
import path from "node:path";
import { acquireSharedWriteOwnership } from "../lock-leases.js";
import type { PersistedTaskRecord } from "../run-log.js";
import { isPathInsideDir, redactText, resolveCanonicalPath } from "../security.js";
import {
  assertAuthorized, assertIdle, assertSafeChanges, assertTrustedOutcome, detachWorktreeFromTask, findOmittedOutputs,
  git, resolveRepoRoot, type IntegrationTarget, type WorktreeChange,
} from "./worktree-integrate-helpers.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { describeWorktreeStatus } from "./worktree-status.js";
import { isSafeWorktreeTaskId, removeGitWorktree, withTempIndex } from "./worktree.js";

const LOCK_WAIT_MS = 60_000;

export interface IntegrateWorktreeOptions {
  dryRun?: boolean;
  cleanupWorktree?: boolean;
  allowDriftedHead?: boolean;
  allowUnverified?: boolean;
  allowPartial?: boolean;
  mcpRoots?: string[];
}

export interface IntegrateWorktreeResult {
  ok: boolean;
  integrated: boolean;
  noChanges?: boolean;
  dryRun: boolean;
  cleanedUp: boolean;
  files: string[];
  conflicts?: string[];
  worktreePath?: string;
  warnings: string[];
}

function resolveBaseRef(taskId: string, task: ManagedTask | PersistedTaskRecord, worktreePath: string): string {
  const workingTree = task.worktreeBase === "working-tree";
  const ref = workingTree ? task.worktreeBaselineTree : task.worktreeBaseRevision ?? "HEAD";
  if (!ref) {
    throw new Error(
      `Task "${taskId}" has no recorded working-tree baseline (legacy worktree). Integrate manually: review "git -C ${worktreePath} diff" and apply only the worker's edits, so uncommitted main-tree changes are not clobbered.`,
    );
  }
  try {
    return git(worktreePath, ["rev-parse", "--verify", "--end-of-options", `${ref}^{${workingTree ? "tree" : "commit"}}`]).toString("utf8").trim();
  } catch {
    throw new Error(`Base ref "${ref}" for task "${taskId}" no longer resolves; integrate "${worktreePath}" manually.`);
  }
}

function resolveTarget(
  state: RunnerState, taskId: string, opts: IntegrateWorktreeOptions,
): IntegrationTarget & { partialWarning?: string } {
  if (!isSafeWorktreeTaskId(taskId)) throw new Error(`Invalid taskId for worktree integration: "${taskId}"`);
  const managed = state.tasks.get(taskId);
  const record = state.runLogs.getTaskRecord(taskId);
  const task = managed ?? record;
  if (!task) throw new Error(`Task "${taskId}" not found.`);
  assertAuthorized([task.cwd], opts.mcpRoots);
  assertIdle(state, taskId, managed, record);
  const partialWarning = assertTrustedOutcome(taskId, managed, record, opts);
  const { worktreePath } = task;
  if (!worktreePath) throw new Error(`Task "${taskId}" has no worktree to integrate.`);
  const worktreesRoot = path.join(state.dataDir, "worktrees");
  if (!isPathInsideDir(worktreePath, worktreesRoot) ||
    resolveCanonicalPath(worktreePath) !== path.join(resolveCanonicalPath(worktreesRoot), taskId)) {
    throw new Error(`Refusing to integrate "${worktreePath}": not the managed worktree of task "${taskId}".`);
  }
  if (!fs.existsSync(worktreePath)) throw new Error(`Worktree "${worktreePath}" for task "${taskId}" no longer exists.`);
  const repoRoot = resolveRepoRoot(taskId, worktreePath, task.cwd);
  const info = describeWorktreeStatus({
    taskId, worktreePath, worktreeBase: task.worktreeBase, baseRevision: task.worktreeBaseRevision, parentRepoRoot: repoRoot,
  });
  if (info.integrationState === "unknown") throw new Error(`Cannot determine the state of worktree "${worktreePath}".`);
  if (info.headDrifted && !opts.allowDriftedHead) {
    throw new Error(`Main HEAD moved (${info.baseRevision} -> ${info.currentMainHead}) since the worktree was created. Pass allowDriftedHead=true to 3-way merge anyway.`);
  }
  if (task.worktreeBase !== "working-tree" && !task.worktreeBaseRevision && info.unintegratedCommitCount) {
    throw new Error(`Task "${taskId}" has worktree commits but no recorded base revision; integrate manually.`);
  }
  const baseRef = resolveBaseRef(taskId, task, worktreePath);
  return { managed, record, cwd: task.cwd, worktreePath, repoRoot, baseRef, partialWarning };
}

function collectWorktreeDiff(worktreePath: string, baseRef: string): { patch: Buffer; changes: WorktreeChange[] } {
  return withTempIndex(worktreePath, (env) => {
    git(worktreePath, ["add", "-A"], env);
    const diff = ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative"];
    const tokens = git(worktreePath, [...diff, "--raw", "-z", baseRef], env).toString("utf8").split("\0");
    const changes: WorktreeChange[] = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      // ":<oldMode> <newMode> <oldSha> <newSha> <status>" followed by the path
      changes.push({ mode: tokens[i].split(" ")[1], path: tokens[i + 1] });
    }
    const patch = git(worktreePath, [...diff, "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", baseRef], env);
    return { patch, changes };
  });
}

function collectSafeDiff(state: RunnerState, target: IntegrationTarget, mcpRoots: string[] | undefined) {
  const { patch, changes } = collectWorktreeDiff(target.worktreePath, target.baseRef);
  assertSafeChanges(state, target, changes, mcpRoots);
  return { patch, files: changes.map((c) => c.path), omitted: findOmittedOutputs(target, changes) };
}

/**
 * `git apply --3way` implies `--index`, so it runs against a temporary index holding the current
 * main-tree content of the touched files: dirty files merge and the real index is never staged.
 */
function applyPatch(repoRoot: string, files: string[], patch: Buffer, dryRun: boolean): string | undefined {
  const withCurrentTree = (args: string[]) => withTempIndex(repoRoot, (env) => {
    git(repoRoot, ["update-index", "--add", "--remove", "-z", "--stdin"], env, `${files.join("\0")}\0`);
    git(repoRoot, ["apply", ...args, "--3way", "--whitespace=nowarn"], env, patch);
  });
  try {
    const unmerged = git(repoRoot, ["--literal-pathspecs", "ls-files", "-u", "--", ...files]);
    if (unmerged.length > 0) return "Main tree has unresolved merge conflicts in files changed by this task.";
    // `--check --3way` can exit 0 for merges that would conflict; an index-only apply does not.
    withCurrentTree(["--cached"]);
    withCurrentTree(["--check"]);
    if (!dryRun) withCurrentTree([]);
    return undefined;
  } catch (err) {
    const failure = err as Error & { stderr?: Buffer };
    return redactText(failure.stderr?.toString("utf8").trim() || failure.message);
  }
}

function removeIntegratedWorktree(state: RunnerState, target: IntegrationTarget, warnings: string[]): boolean {
  if (!removeGitWorktree(target.repoRoot, target.worktreePath)) {
    warnings.push(`Could not remove worktree "${target.worktreePath}"; remove it manually.`);
    return false;
  }
  try {
    detachWorktreeFromTask(state, target.managed, target.record);
  } catch (err) {
    warnings.push(`Worktree removed but the task record was not updated: ${redactText((err as Error).message)}`);
  }
  return true;
}

/** Written after cleanup: detaching rebuilds the record without a worktree status. */
function recordIntegrationState(state: RunnerState, taskId: string, integrationState: string, warnings: string[]): void {
  const record = state.runLogs.getTaskRecord(taskId);
  if (!record) return;
  try {
    state.runLogs.saveTaskRecord({ ...record, integrationState }, { strict: true });
  } catch (err) {
    warnings.push(`The integration state was not recorded: ${redactText((err as Error).message)}`);
  }
}

/** Unless the caller decides, a worktree holding partial or omitted work is preserved. */
function planCleanup(
  opts: IntegrateWorktreeOptions, worktreePath: string, partialWarning: string | undefined, omitted: string[],
): { cleanup: boolean; warnings: string[] } {
  const warnings = partialWarning ? [partialWarning] : [];
  if (omitted.length > 0) {
    const more = omitted.length > 10 ? ` (+${omitted.length - 10} more)` : "";
    warnings.push(`Not integrated (gitignored or otherwise omitted from the diff): ${omitted.slice(0, 10).join(", ")}${more}.`);
  }
  const preserve = warnings.length > 0 && opts.cleanupWorktree === undefined;
  if (preserve) warnings.push(`Worktree "${worktreePath}" is preserved; pass cleanupWorktree=true to remove it.`);
  return { cleanup: opts.dryRun !== true && !preserve && opts.cleanupWorktree !== false, warnings };
}

async function integrateClaimed(
  state: RunnerState, taskId: string, opts: IntegrateWorktreeOptions, initial: ReturnType<typeof resolveTarget>,
): Promise<IntegrateWorktreeResult> {
  const dryRun = opts.dryRun === true;
  let target = initial;
  let diff = collectSafeDiff(state, target, opts.mcpRoots);
  const { files } = diff;
  if (files.length === 0) {
    const { cleanup, warnings } = planCleanup(opts, target.worktreePath, target.partialWarning, diff.omitted);
    const cleanedUp = cleanup && removeIntegratedWorktree(state, target, warnings);
    if (!dryRun && (cleanedUp || diff.omitted.length === 0)) recordIntegrationState(state, taskId, "clean_empty", warnings);
    return { ok: true, integrated: false, noChanges: true, dryRun, cleanedUp, files, ...(cleanedUp ? {} : { worktreePath: target.worktreePath }), warnings };
  }
  const ownership = await acquireSharedWriteOwnership(state, {
    taskId, dir: target.repoRoot, writeScope: files, signal: AbortSignal.timeout(LOCK_WAIT_MS),
  });
  let conflict: string | undefined;
  try {
    // HEAD, the task and the worktree may all have changed while we waited for the lock.
    if (state.resumingTasks.has(taskId)) throw new Error(`Cannot integrate active task "${taskId}" (resume in progress).`);
    target = resolveTarget(state, taskId, opts);
    diff = collectSafeDiff(state, target, opts.mcpRoots);
    if (diff.files.join("\0") !== files.join("\0")) {
      throw new Error(`Worktree of task "${taskId}" changed while waiting for the write lock; retry the integration.`);
    }
    conflict = applyPatch(target.repoRoot, files, diff.patch, dryRun);
  } finally {
    ownership.release();
  }
  const { worktreePath } = target;
  const { cleanup, warnings } = planCleanup(opts, worktreePath, target.partialWarning, diff.omitted);
  if (conflict !== undefined) {
    return { ok: false, integrated: false, dryRun, cleanedUp: false, files, conflicts: [conflict], worktreePath, warnings };
  }
  if (dryRun) return { ok: true, integrated: false, dryRun, cleanedUp: false, files, worktreePath, warnings };
  const cleanedUp = cleanup && removeIntegratedWorktree(state, target, warnings);
  // A preserved worktree with omitted outputs still holds work that was not integrated.
  if (cleanedUp || diff.omitted.length === 0) recordIntegrationState(state, taskId, "integrated", warnings);
  return { ok: true, integrated: true, dryRun, cleanedUp, files, ...(cleanedUp ? {} : { worktreePath }), warnings };
}

export async function integrateTaskWorktree(
  state: RunnerState,
  taskId: string,
  opts: IntegrateWorktreeOptions = {},
): Promise<IntegrateWorktreeResult> {
  if (state.resumingTasks.has(taskId) || state.integratingTasks?.has(taskId)) {
    throw new Error(`Cannot integrate active task "${taskId}" (resume or integration in progress).`);
  }
  const target = resolveTarget(state, taskId, opts);
  // Blocks cleanup and a second integration while we await the lock. Deliberately not
  // `resumingTasks`, which would make waiters and dependents treat the result as stale.
  const claims = (state.integratingTasks ??= new Set());
  claims.add(taskId);
  try {
    return await integrateClaimed(state, taskId, opts, target);
  } finally {
    claims.delete(taskId);
  }
}
