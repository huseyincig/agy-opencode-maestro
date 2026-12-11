import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import type { WorktreeInfo, WorktreeIntegrationState } from "./types.js";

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

function countUnintegratedCommits(worktreePath: string): number | undefined {
  try {
    const out = execFileSync("git", ["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"], {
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
}

export function describeWorktreeStatus(opts: DescribeWorktreeOptions): WorktreeInfo {
  const status = readDirtyStatus(opts.worktreePath);
  const unintegratedCommitCount = status.ok ? countUnintegratedCommits(opts.worktreePath) : undefined;
  const parentRepo = deriveParentRepoFromWorktree(opts.worktreePath);
  const currentMainHead = parentRepo ? readShortHead(parentRepo) : undefined;
  const baseRevision = opts.baseRevision ?? (status.ok ? readShortHead(opts.worktreePath) : undefined);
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
