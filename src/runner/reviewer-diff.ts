import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "../roles/definitions.js";
import { matchesGlobPattern } from "../roles/permissions.js";
import { fenceUntrustedContent, isPathInsideDir, redactText, resolveCanonicalPath } from "../security.js";
import type { GitDiffScope } from "../types.js";

export const DEFAULT_DIFF_EXCLUDE_PATTERNS = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "*.min.js",
  "*.min.css",
  "*.map",
] as const;

type GitOpts = {
  cwd: string;
  encoding: "utf8";
  stdio: ["ignore", "pipe", "pipe"];
  timeout: number;
  maxBuffer: number;
  env?: NodeJS.ProcessEnv;
};

function sanitizeDiffExcludePattern(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  if (cleaned.startsWith(":") || cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) return null;
  const segments = cleaned.split("/");
  if (segments.some((s) => s === "..")) return null;
  return cleaned;
}

function buildGitExcludePathspecs(patterns: string[]): string[] {
  const specs: string[] = [];
  const seen = new Set<string>();
  const push = (spec: string) => {
    if (!seen.has(spec)) {
      seen.add(spec);
      specs.push(spec);
    }
  };
  for (const pat of patterns) {
    const safe = sanitizeDiffExcludePattern(pat);
    if (!safe) continue;
    push(`:(exclude,glob)${safe}`);
    if (!safe.includes("/")) {
      push(`:(exclude,glob)**/${safe}`);
    }
  }
  return specs;
}

function buildExcludePatterns(scope: GitDiffScope): string[] {
  const excludeLockfiles = scope.excludeLockfiles !== false;
  return [
    // D014: Always exclude secret-floor patterns from both tracked and untracked reviewer diffs.
    ...FLOOR_SECRET_AND_GIT_PATTERNS,
    ...(excludeLockfiles ? [...DEFAULT_DIFF_EXCLUDE_PATTERNS] : []),
    ...(scope.excludePaths ?? []),
  ];
}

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

function isNotSecretFloorPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  return !FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(norm, pat));
}

// B15.2 + D014: Surface untracked new files in working-tree mode using NUL-delimited listing and strict boundary checks.
function collectUntrackedFiles(scope: GitDiffScope, gitOpts: GitOpts, excludeSpecs: string[]): string[] {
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

function buildDiffHeader(fullStat: string, untrackedFiles: string[], excludedFiles: string[]): string {
  const headerLines: string[] = [];
  if (fullStat) {
    headerLines.push("### Diff Summary (--stat)", fullStat);
  }
  if (untrackedFiles.length > 0) {
    headerLines.push(
      `${fullStat ? "\n" : ""}### Untracked New Files (${untrackedFiles.length})`,
      ...untrackedFiles.slice(0, 50).map((f) => `- ${f}`),
    );
  }
  if (excludedFiles.length > 0) {
    const listed = excludedFiles.slice(0, 25);
    const more = excludedFiles.length > listed.length ? `, ... (+${excludedFiles.length - listed.length} more)` : "";
    headerLines.push(
      `\n[Excluded from patch body by lockfile/path filters (${excludedFiles.length}): ${listed.join(", ")}${more}]`,
    );
  }
  return `${headerLines.join("\n")}\n\n`;
}

interface RenderedUntrackedFile {
  section: string;
  omittedLines: number;
}

function renderUntrackedFile(rel: string, realCwd: string): RenderedUntrackedFile | null {
  try {
    const fullPath = path.resolve(realCwd, rel);
    // D014: Never follow symlinks or read outside workspace / secret floor when capturing untracked files.
    const lst = fs.lstatSync(fullPath);
    if (lst.isSymbolicLink()) {
      return { section: `diff --git a/${rel} b/${rel}\nnew symlink (omitted for boundary safety)`, omittedLines: 0 };
    }
    if (!lst.isFile() || !isPathInsideDir(fullPath, realCwd)) {
      return null;
    }
    if (lst.size > 64 * 1024) {
      return { section: `diff --git a/${rel} b/${rel}\nnew file (omitted: ${lst.size} bytes)`, omittedLines: 0 };
    }
    const content = fs.readFileSync(fullPath, "utf8");
    const lines = content.split(/\r?\n/);
    const added = lines
      .slice(0, 200)
      .map((l) => `+${l}`)
      .join("\n");
    return {
      section: `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${added}`,
      omittedLines: Math.max(0, lines.length - 200),
    };
  } catch {
    return null;
  }
}

interface UntrackedSections {
  body: string;
  omittedByFileCap: number;
  omittedLines: number;
}

function buildUntrackedSections(untrackedFiles: string[], realCwd: string): UntrackedSections {
  const sections: string[] = [];
  let omittedLines = 0;
  for (const rel of untrackedFiles.slice(0, 20)) {
    const rendered = renderUntrackedFile(rel, realCwd);
    if (rendered !== null) {
      sections.push(rendered.section);
      omittedLines += rendered.omittedLines;
    }
  }
  return {
    body: sections.join("\n\n"),
    omittedByFileCap: Math.max(0, untrackedFiles.length - 20),
    omittedLines,
  };
}

function buildLocalCoverageNotice(
  untrackedFiles: string[],
  sections: UntrackedSections,
): string | undefined {
  // F16: Report local caps even when the global character budget is not hit.
  const omittedNames = Math.max(0, untrackedFiles.length - 50);
  const parts: string[] = [];
  if (sections.omittedByFileCap > 0) {
    parts.push(`${sections.omittedByFileCap} untracked file(s) beyond the 20-file body cap`);
  }
  if (sections.omittedLines > 0) {
    parts.push(`${sections.omittedLines} line(s) beyond the 200-line body cap`);
  }
  if (omittedNames > 0) {
    parts.push(`${omittedNames} untracked filename(s) beyond the 50-name header cap`);
  }
  if (parts.length === 0) return undefined;
  return `\n[Local diff coverage limits: ${parts.join("; ")} — use your read tool to inspect omitted paths before flagging missing context]`;
}

function findOmittedDiffFiles(keptPatchSlice: string, candidateFiles: string[]): string[] {
  if (candidateFiles.length === 0) return [];
  const omitted: string[] = [];
  for (const rel of candidateFiles) {
    if (!keptPatchSlice.includes(`diff --git a/${rel} b/${rel}`) && !keptPatchSlice.includes(`+++ b/${rel}`)) {
      omitted.push(rel);
    }
  }
  return omitted;
}

function assembleDiffBody(
  patchBody: string,
  untrackedBody: string,
  header: string,
  maxChars: number,
  candidateFiles: string[] = [],
): { combined: string; warning?: string } {
  const bodies = [patchBody.trim(), untrackedBody.trim()].filter(Boolean).join("\n\n");
  const combined = `${header}${bodies}`;
  if (combined.length <= maxChars) return { combined };
  const baseNotice = `\n\n[diff truncated at ${maxChars} chars — use your read tool to inspect omitted files listed in the diff summary above before flagging missing context]`;
  const prelimKeep = Math.max(0, maxChars - baseNotice.length);
  const prelimBodySlice = prelimKeep > header.length ? bodies.slice(0, prelimKeep - header.length) : "";
  const omitted = findOmittedDiffFiles(prelimBodySlice, candidateFiles);
  const omittedClause = omitted.length > 0
    ? `\nOmitted patch bodies (${omitted.length} file(s)): ${omitted.slice(0, 30).join(", ")}${omitted.length > 30 ? `, ... (+${omitted.length - 30} more)` : ""}`
    : "";
  const truncNotice = `\n\n[diff truncated at ${maxChars} chars${omittedClause} — use your read tool to inspect omitted files before flagging missing context]`;
  const keepBudget = Math.max(0, maxChars - truncNotice.length);
  const kept = header.length <= keepBudget
    ? `${header}${bodies.slice(0, keepBudget - header.length)}`
    : combined.slice(0, keepBudget);
  return { combined: `${kept}${truncNotice}`, warning: `Reviewer git diff truncated at ${maxChars} chars.` };
}

export function captureReviewerGitDiff(cwd: string, scope: GitDiffScope): { fenced: string; warning?: string } {
  const maxChars = Math.max(4_000, Math.min(200_000, Math.trunc(scope.maxChars ?? 48_000)));
  const excludeSpecs = buildGitExcludePathspecs(buildExcludePatterns(scope));
  const realCwd = resolveCanonicalPath(cwd);

  try {
    const diffTarget = resolveDiffTarget(cwd, scope);
    const gitOpts = createGitOpts(cwd);
    const fullStat = execFileSync("git", ["diff", "--no-ext-diff", "--stat=200,160", diffTarget, "--", "."], gitOpts).trim();
    const untrackedFiles = collectUntrackedFiles(scope, gitOpts, excludeSpecs);

    if (!fullStat && untrackedFiles.length === 0) {
      return {
        fenced: fenceUntrustedContent("GIT DIFF", "(no changes detected)").fenced,
        warning: "Requested gitDiffScope produced an empty diff.",
      };
    }

    const allChangedFiles = fullStat ? collectNameOnlyFiles(gitOpts, diffTarget) : [];
    const includedFiles = collectIncludedFiles(fullStat, gitOpts, diffTarget, excludeSpecs, allChangedFiles);
    const excludedFiles = allChangedFiles.filter((f) => !includedFiles.has(f));
    const patchBody = fullStat
      ? execFileSync("git", ["diff", "--no-ext-diff", diffTarget, "--", ".", ...excludeSpecs], gitOpts)
      : "";

    const untrackedSections = buildUntrackedSections(untrackedFiles, realCwd);
    const coverageNotice = buildLocalCoverageNotice(untrackedFiles, untrackedSections);
    const header = `${buildDiffHeader(fullStat, untrackedFiles, excludedFiles)}${coverageNotice ? `${coverageNotice}\n\n` : ""}`;
    const untrackedBody = untrackedSections.body;

    if (!patchBody.trim() && !untrackedBody.trim()) {
      // N34: Route excluded-only output through the same maxChars budget cap as normal diffs.
      const onlyExcludedNotice =
        "(no non-excluded diff hunks; all changed files were excluded by lockfile/path filters — inspect via read tool if needed)";
      const { combined } = assembleDiffBody(onlyExcludedNotice, "", header, maxChars);
      const listed = excludedFiles.slice(0, 20);
      const more = excludedFiles.length > listed.length ? `, ... (+${excludedFiles.length - listed.length} more)` : "";
      return {
        fenced: fenceUntrustedContent("GIT DIFF", redactText(combined)).fenced,
        warning:
          excludedFiles.length > 0
            ? `All changed files were excluded by diff filters (${listed.join(", ")}${more}).`
            : "Requested gitDiffScope produced an empty diff.",
      };
    }

    const candidateFiles = [...allChangedFiles.filter((f) => includedFiles.has(f)), ...untrackedFiles];
    const { combined, warning } = assembleDiffBody(patchBody, untrackedBody, header, maxChars, candidateFiles);
    return { fenced: fenceUntrustedContent("GIT DIFF", redactText(combined)).fenced, warning };
  } catch (err) {
    return {
      fenced: fenceUntrustedContent("GIT DIFF", "(failed to capture git diff)").fenced,
      warning: `Could not capture gitDiffScope: ${redactText((err as Error).message)}`,
    };
  }
}
