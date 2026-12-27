import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import type { TaskResult, TaskWorktreeStatus, WorktreeIntegrationState } from "../types.js";
import type { ManagedTask, WorktreeInfo } from "./types.js";

function parsePorcelainZ(statusOut: string): string[] {
  const changed: string[] = [];
  const tokens = statusOut.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusXY = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (statusXY.includes("R") || statusXY.includes("C")) i++;
    if (rel) changed.push(rel);
  }
  return changed;
}

function readShortHead(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2000,
      env: readonlyGitEnv(),
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function deriveParentRepoFromWorktree(worktreePath: string): string | undefined {
  try {
    const gitFile = path.join(worktreePath, ".git");
    if (!fs.existsSync(gitFile) || !fs.statSync(gitFile).isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitFile, "utf8"));
    if (!match) return undefined;
    const rawGitDir = match[1].trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(worktreePath, rawGitDir);
    const dotGitDir = path.dirname(path.dirname(gitDir));
    if (path.basename(dotGitDir) !== ".git") return undefined;
    const repoRoot = path.dirname(dotGitDir);
    return fs.existsSync(repoRoot) ? repoRoot : undefined;
  } catch {
    return undefined;
  }
}

function readFullHead(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2000,
      env: readonlyGitEnv(),
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function countUnintegratedCommits(worktreePath: string, targetHeadFull?: string): number | undefined {
  if (!targetHeadFull) return undefined;
  try {
    const out = execFileSync("git", ["rev-list", "--count", "HEAD", "--not", targetHeadFull], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
      env: readonlyGitEnv(),
    }).trim();
    const count = Number.parseInt(out, 10);
    return Number.isFinite(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

export function hasUnintegratedWorktreeCommits(worktreePath: string): boolean {
  const parentRepo = deriveParentRepoFromWorktree(worktreePath);
  const parentHeadFull = parentRepo ? readFullHead(parentRepo) : undefined;
  const count = countUnintegratedCommits(worktreePath, parentHeadFull);
  if (count === undefined) return true; // fail closed when target HEAD cannot be verified
  return count > 0;
}

function readDirtyStatus(worktreePath: string): { ok: boolean; changedFiles: string[] } {
  try {
    const statusOut = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
      env: readonlyGitEnv(),
    });
    return { ok: true, changedFiles: parsePorcelainZ(statusOut) };
  } catch {
    return { ok: false, changedFiles: [] };
  }
}

export interface DescribeWorktreeOptions {
  taskId: string;
  worktreePath: string;
  worktreeBase?: "head" | "working-tree";
  baseRevision?: string;
  isActiveTask?: boolean;
  /** Checkout to compare against; defaults to the primary checkout. */
  parentRepoRoot?: string;
}

export function describeWorktreeStatus(opts: DescribeWorktreeOptions): WorktreeInfo {
  const status = readDirtyStatus(opts.worktreePath);
  const parentRepo = opts.parentRepoRoot ?? deriveParentRepoFromWorktree(opts.worktreePath);
  const currentMainHead = parentRepo ? readShortHead(parentRepo) : undefined;
  const parentHeadFull = parentRepo ? readFullHead(parentRepo) : undefined;
  const unintegratedCommitCount = status.ok ? countUnintegratedCommits(opts.worktreePath, parentHeadFull) : undefined;
  const baseRevision = opts.baseRevision?.trim() || undefined;
  const headDrifted =
    baseRevision && currentMainHead ? baseRevision !== currentMainHead : undefined;

  let integrationState: WorktreeIntegrationState;
  if (opts.isActiveTask) {
    integrationState = "active";
  } else if (!status.ok || unintegratedCommitCount === undefined) {
    integrationState = "unknown";
  } else if (status.changedFiles.length > 0) {
    integrationState = "isolated_changes_pending";
  } else if (unintegratedCommitCount > 0) {
    integrationState = "unintegrated_commits";
  } else {
    integrationState = "clean_empty";
  }

  return {
    taskId: opts.taskId,
    worktreePath: opts.worktreePath,
    dirty: !status.ok || status.changedFiles.length > 0,
    changedFiles: status.changedFiles,
    ...(opts.worktreeBase ? { worktreeBase: opts.worktreeBase } : {}),
    ...(baseRevision ? { baseRevision } : {}),
    ...(currentMainHead ? { currentMainHead } : {}),
    ...(headDrifted !== undefined ? { headDrifted } : {}),
    ...(unintegratedCommitCount !== undefined ? { unintegratedCommitCount } : {}),
    integrationState,
  };
}

export function buildTaskWorktreeStatus(opts: DescribeWorktreeOptions): TaskWorktreeStatus {
  const info = describeWorktreeStatus(opts);
  return {
    dirty: info.dirty,
    integrationState: info.integrationState,
    ...(info.worktreeBase ? { worktreeBase: info.worktreeBase } : {}),
    ...(info.baseRevision ? { baseRevision: info.baseRevision } : {}),
    ...(info.currentMainHead ? { currentMainHead: info.currentMainHead } : {}),
    ...(info.headDrifted !== undefined ? { headDrifted: info.headDrifted } : {}),
    ...(info.unintegratedCommitCount !== undefined ? { unintegratedCommitCount: info.unintegratedCommitCount } : {}),
  };
}

export function attachTaskWorktreeStatus(managed: ManagedTask, result: TaskResult): void {
  if (!result.worktreePath) return;
  result.worktreeStatus = buildTaskWorktreeStatus({
    taskId: managed.taskId,
    worktreePath: result.worktreePath,
    worktreeBase: managed.worktreeBase,
    baseRevision: managed.worktreeBaseRevision,
    isActiveTask: result.status === "needs_input",
  });
}
