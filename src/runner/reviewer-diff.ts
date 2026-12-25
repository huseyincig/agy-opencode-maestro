import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_DIFF_MAX_CHARS } from "../config/schema.js";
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
        repoRoot, gitOpts, ["--literal-pathspecs", "diff", "--no-ext-diff", diffTarget, "--", rel],
      );
      overflow = overflow || capture.overflow;
      const chunk = capture.stdout.replace(/\s+$/, "");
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
  if (whole.stdout.trim()) return { body: whole.stdout, overflow: true };
  return capturePerFilePatchBody(gitOpts, diffTarget, includedFiles, maxChars);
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

function formatExcludedNotice(label: string, files: string[]): string {
  const listed = files.slice(0, 25);
  const more = files.length > listed.length ? `, ... (+${files.length - listed.length} more)` : "";
  return `\n[${label} (${files.length}): ${listed.join(", ")}${more}]`;
}

function buildDiffHeader(fullStat: string, untrackedFiles: string[], excludedFiles: string[], excludedUntrackedFiles: string[] = []): string {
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
  if (excludedFiles.length > 0) headerLines.push(formatExcludedNotice("Excluded from patch body by lockfile/path filters", excludedFiles));
  if (excludedUntrackedFiles.length > 0) headerLines.push(formatExcludedNotice("Excluded untracked files by lockfile/path filters", excludedUntrackedFiles));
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

interface DiffFileBlock {
  filePath: string | null;
  text: string;
}

function splitDiffBlocks(bodies: string): DiffFileBlock[] {
  if (!bodies) return [];
  const rawParts = bodies.split(/(?=^diff --git )/m).map((p) => p.trimEnd()).filter(Boolean);
  return rawParts.map((text) => {
    const m = text.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    return { filePath: m ? m[2] : null, text };
  });
}

function sliceAtLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastNl = cut.lastIndexOf("\n");
  return lastNl > Math.floor(maxChars * 0.5) ? cut.slice(0, lastNl) : cut;
}

function formatTruncNotice(maxChars: number, omitted: string[], partialFile?: string): string {
  const tail = " — use your read tool to inspect omitted files directly before flagging missing context or conclusions]";
  const partialTag = partialFile ? ` (first file partially shown: ${partialFile})` : "";
  const build = (limit: number): string => {
    const listed = omitted.slice(0, limit);
    const more = omitted.length > listed.length ? `, ... (+${omitted.length - listed.length} more)` : "";
    const omittedClause = omitted.length > 0
      ? `\nOmitted patch bodies (${omitted.length} file(s)): ${listed.join(", ")}${more}`
      : "";
    return `\n\n[diff truncated at ${maxChars} chars${partialTag}${omittedClause}${tail}`;
  };
  let limit = Math.min(30, omitted.length);
  let notice = build(limit);
  while (notice.length > Math.floor(maxChars * 0.4) && limit > 1) {
    limit = Math.max(1, Math.floor(limit / 2));
    notice = build(limit);
  }
  if (notice.length > maxChars) {
    return `\n\n[diff truncated at ${maxChars} chars${tail}`.slice(0, maxChars);
  }
  return notice;
}

function packWholeFileDiffBlocks(
  bodies: string,
  header: string,
  maxChars: number,
  candidateFiles: string[],
): { kept: string; omitted: string[]; partialFile?: string } {
  const blocks = splitDiffBlocks(bodies);
  const candidateOmitted = (included: Set<string>) =>
    candidateFiles.filter((f) => !included.has(f));

  // Estimate worst-case notice size for all candidate files so packed body always fits cleanly.
  const maxNoticeLen = formatTruncNotice(maxChars, candidateFiles).length;
  const bodyBudget = Math.max(0, maxChars - header.length - maxNoticeLen);
  if (bodyBudget === 0 || blocks.length === 0) {
    return { kept: header.slice(0, Math.max(0, maxChars - maxNoticeLen)), omitted: [...candidateFiles] };
  }

  const packed: string[] = [];
  const includedPaths = new Set<string>();
  let partialFile: string | undefined;
  let used = 0;

  for (const block of blocks) {
    const sep = packed.length > 0 ? 2 : 0;
    if (used + sep + block.text.length <= bodyBudget) {
      packed.push(block.text);
      used += sep + block.text.length;
      if (block.filePath) includedPaths.add(block.filePath);
      continue;
    }
    // Whole-file packing: once >=1 complete file fits, stop cleanly on the file boundary (zero mid-hunk slicing).
    if (packed.length > 0) break;
    // Single-file fallback when even the first file exceeds the entire budget: slice cleanly at a newline boundary.
    packed.push(sliceAtLineBoundary(block.text, bodyBudget));
    if (block.filePath) {
      includedPaths.add(block.filePath);
      partialFile = block.filePath;
    }
    break;
  }

  const omitted = blocks.length > 0
    ? [
      ...blocks
        .filter((b) => b.filePath && !includedPaths.has(b.filePath))
        .map((b) => b.filePath!),
      ...candidateOmitted(includedPaths).filter((f) => !blocks.some((b) => b.filePath === f)),
    ]
    : candidateOmitted(includedPaths);

  const keptBody = packed.join("\n\n");
  return { kept: `${header}${keptBody}`, omitted: Array.from(new Set(omitted)), partialFile };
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
  const { kept, omitted, partialFile } = packWholeFileDiffBlocks(bodies, header, maxChars, candidateFiles);
  const truncNotice = formatTruncNotice(maxChars, omitted, partialFile);
  const finalKept = kept.length + truncNotice.length <= maxChars
    ? kept
    : sliceAtLineBoundary(kept, Math.max(0, maxChars - truncNotice.length));
  return { combined: `${finalKept}${truncNotice}`, warning: `Reviewer git diff truncated at ${maxChars} chars.` };
}

export function captureReviewerGitDiff(cwd: string, scope: GitDiffScope): { fenced: string; warning?: string } {
  const maxChars = Math.max(4_000, Math.min(200_000, Math.trunc(scope.maxChars ?? DEFAULT_DIFF_MAX_CHARS)));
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
        "(no non-excluded diff hunks; all changed files were excluded by lockfile/path filters — inspect via read tool if needed)";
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
