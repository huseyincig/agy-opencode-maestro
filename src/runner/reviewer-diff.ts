import { execFileSync, spawnSync } from "node:child_process";
import { DEFAULT_DIFF_MAX_CHARS } from "../config/schema.js";
import { readonlyGitEnv } from "../git-env.js";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "../roles/definitions.js";
import { matchesGlobPattern } from "../roles/permissions.js";
import { fenceUntrustedContent, redactText, resolveCanonicalPath } from "../security.js";
import type { GitDiffScope } from "../types.js";
import {
  assembleDiffBody,
  blockPriorityPath,
  buildDiffHeader,
  buildExcludePatterns,
  buildGitExcludePathspecs,
  buildLocalCoverageNotice,
  buildUntrackedSections,
  sortByDiffPriority,
  splitDiffBlocks,
} from "./reviewer-diff-helpers.js";

export { DEFAULT_DIFF_EXCLUDE_PATTERNS } from "./reviewer-diff-helpers.js";

type GitOpts = {
  cwd: string;
  encoding: "utf8";
  stdio: ["ignore", "pipe", "pipe"];
  timeout: number;
  maxBuffer: number;
  env?: NodeJS.ProcessEnv;
};

function createGitOpts(cwd: string): GitOpts {
  return {
    cwd,
    encoding: "utf8" as const,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    env: readonlyGitEnv(),
  };
}

function resolveDiffTarget(cwd: string, scope: GitDiffScope): string {
  if (scope.mode !== "branch") return "HEAD";
  const ref = scope.baseRef?.trim() || "HEAD~1";
  const sha = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
    env: readonlyGitEnv(),
  }).trim();
  return `${sha}...HEAD`;
}

function spawnPatchCapture(cwd: string, gitOpts: GitOpts, args: string[]): { stdout: string; overflow: boolean } {
  const res = spawnSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    timeout: gitOpts.timeout, maxBuffer: gitOpts.maxBuffer, env: gitOpts.env,
  });
  if (!res.error) return { stdout: typeof res.stdout === "string" ? res.stdout : "", overflow: false };
  const code = (res.error as NodeJS.ErrnoException).code;
  if (code === "ENOBUFS") return { stdout: typeof res.stdout === "string" ? res.stdout : "", overflow: true };
  throw res.error;
}

function capturePerFilePatchBody(
  gitOpts: GitOpts,
  diffTarget: string,
  files: string[],
  maxChars: number,
): { body: string; overflow: boolean } {
  if (files.length === 0) return { body: "", overflow: false };
  let repoRoot = gitOpts.cwd;
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], gitOpts).trim() || gitOpts.cwd;
  } catch { /* keep cwd */ }
  const parts: string[] = [];
  let used = 0;
  let overflow = false;
  for (const rel of files) {
    if (used >= maxChars) break;
    try {
      const capture = spawnPatchCapture(
        repoRoot, gitOpts, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-renames", diffTarget, "--", rel],
      );
      overflow = overflow || capture.overflow;
      // A literal pathspec also matches a directory's contents (`config` -> `config/.env`), so re-apply the secret floor.
      // --no-renames keeps removed secret lines from being paired under an allowed destination header.
      const chunk = splitDiffBlocks(capture.stdout)
        .filter((block) => isNotSecretFloorPath(blockPriorityPath(block)))
        .map((block) => block.text)
        .join("\n");
      if (chunk) {
        parts.push(chunk);
        used += chunk.length;
      } else if (capture.overflow) {
        const placeholder = `diff --git a/${rel} b/${rel}\n[file diff omitted: patch exceeded capture buffer]`;
        parts.push(placeholder);
        used += placeholder.length;
        break;
      }
    } catch {
      // skip unreadable per-file entries
    }
  }
  return { body: parts.join("\n"), overflow };
}

function capturePatchBody(
  gitOpts: GitOpts,
  diffTarget: string,
  excludeSpecs: string[],
  includedFiles: string[],
  maxChars: number,
): { body: string; overflow: boolean } {
  const whole = spawnPatchCapture(
    gitOpts.cwd, gitOpts, ["diff", "--no-ext-diff", diffTarget, "--", ".", ...excludeSpecs],
  );
  if (!whole.overflow) return { body: whole.stdout, overflow: false };
  // A clipped whole capture is in path order, so recapture per file to keep high-priority files.
  const perFile = capturePerFilePatchBody(gitOpts, diffTarget, sortByDiffPriority(includedFiles, (f) => f), maxChars);
  return { body: perFile.body || whole.stdout, overflow: true };
}

function isNotSecretFloorPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return !FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(norm, pat));
}

// B15.2 + D014: Surface untracked new files in working-tree mode using NUL-delimited listing and strict boundary checks.
function collectUntrackedFiles(scope: GitDiffScope, gitOpts: GitOpts, excludeSpecs: string[] = []): string[] {
  if (scope.mode === "branch") return [];
  const untrackedArgs = ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...excludeSpecs];
  return execFileSync("git", untrackedArgs, gitOpts)
    .split("\0")
    // F16: Do not trim — leading/trailing spaces are part of the filename.
    .filter((rel) => rel.length > 0 && isNotSecretFloorPath(rel));
}

function collectNameOnlyFiles(gitOpts: GitOpts, diffTarget: string, excludeSpecs: string[] = []): string[] {
  // F16: NUL-delimited name-only output avoids trimming/line-splitting filenames.
  return execFileSync(
    "git",
    ["diff", "--no-ext-diff", "--name-only", "-z", diffTarget, "--", ".", ...excludeSpecs],
    gitOpts,
  )
    .split("\0")
    .filter((s) => s.length > 0);
}

function collectIncludedFiles(
  fullStat: string,
  gitOpts: GitOpts,
  diffTarget: string,
  excludeSpecs: string[],
  allChangedFiles: string[],
): Set<string> {
  if (excludeSpecs.length === 0 || !fullStat) return new Set(allChangedFiles);
  return new Set(collectNameOnlyFiles(gitOpts, diffTarget, excludeSpecs));
}

export function captureReviewerGitDiff(cwd: string, scope: GitDiffScope): { fenced: string; warning?: string } {
  const maxChars = Math.max(4_000, Math.min(500_000, Math.trunc(scope.maxChars ?? DEFAULT_DIFF_MAX_CHARS)));
  const excludeSpecs = buildGitExcludePathspecs(buildExcludePatterns(scope));
  const realCwd = resolveCanonicalPath(cwd);

  try {
    const diffTarget = resolveDiffTarget(cwd, scope);
    const gitOpts = createGitOpts(cwd);
    const fullStat = execFileSync("git", ["diff", "--no-ext-diff", "--stat=200,160", diffTarget, "--", "."], gitOpts).trim();
    const untrackedFiles = collectUntrackedFiles(scope, gitOpts, excludeSpecs);
    const includedUntracked = new Set(untrackedFiles);
    const excludedUntrackedFiles = collectUntrackedFiles(scope, gitOpts).filter((f) => !includedUntracked.has(f));

    if (!fullStat && untrackedFiles.length === 0 && excludedUntrackedFiles.length === 0) {
      return {
        fenced: fenceUntrustedContent("GIT DIFF", "(no changes detected)").fenced,
        warning: "Requested gitDiffScope produced an empty diff.",
      };
    }

    const allChangedFiles = fullStat ? collectNameOnlyFiles(gitOpts, diffTarget) : [];
    const includedFiles = collectIncludedFiles(fullStat, gitOpts, diffTarget, excludeSpecs, allChangedFiles);
    const excludedFiles = allChangedFiles.filter((f) => !includedFiles.has(f));
    const patchCapture = fullStat
      ? capturePatchBody(
          gitOpts, diffTarget, excludeSpecs,
          allChangedFiles.filter((f) => includedFiles.has(f)), maxChars,
        )
      : { body: "", overflow: false };
    const patchBody = patchCapture.body;

    const untrackedSections = buildUntrackedSections(untrackedFiles, realCwd);
    const coverageNotice = buildLocalCoverageNotice(untrackedFiles, untrackedSections);
    const header = `${buildDiffHeader(fullStat, untrackedFiles, excludedFiles, excludedUntrackedFiles)}${coverageNotice ? `${coverageNotice}\n\n` : ""}`;
    const untrackedBody = untrackedSections.body;

    if (!patchBody.trim() && !untrackedBody.trim()) {
      // N34: Route excluded-only output through the same maxChars budget cap as normal diffs.
      const onlyExcludedNotice =
        "(no non-excluded diff hunks; all changed files were excluded by lockfile/build/path filters (lockfiles, dist//build/ outputs, minified/sourcemap files, excludePaths) — inspect via read tool if needed)";
      const { combined } = assembleDiffBody(onlyExcludedNotice, "", header, maxChars);
      const allExcluded = [...excludedFiles, ...excludedUntrackedFiles];
      const listed = allExcluded.slice(0, 20);
      const more = allExcluded.length > listed.length ? `, ... (+${allExcluded.length - listed.length} more)` : "";
      return {
        fenced: fenceUntrustedContent("GIT DIFF", redactText(combined)).fenced,
        warning:
          allExcluded.length > 0
            ? `All changed files were excluded by diff filters (${listed.join(", ")}${more}).`
            : "Requested gitDiffScope produced an empty diff.",
      };
    }

    const candidateFiles = [...allChangedFiles.filter((f) => includedFiles.has(f)), ...untrackedFiles];
    const assembled = assembleDiffBody(patchBody, untrackedBody, header, maxChars, candidateFiles);
    let { combined, warning } = assembled;
    if (patchCapture.overflow) {
      warning ??= `Reviewer git diff truncated at ${maxChars} chars: git patch output exceeded the capture buffer.`;
      if (!assembled.warning) {
        const note = "\n\n[diff truncated: git patch output exceeded the capture buffer — use your read tool to inspect omitted files directly]";
        combined = `${combined.slice(0, Math.max(0, maxChars - note.length))}${note}`;
      }
    }
    return { fenced: fenceUntrustedContent("GIT DIFF", redactText(combined)).fenced, warning };
  } catch (err) {
    return {
      fenced: fenceUntrustedContent("GIT DIFF", "(failed to capture git diff)").fenced,
      warning: `Could not capture gitDiffScope: ${redactText((err as Error).message)}`,
    };
  }
}
