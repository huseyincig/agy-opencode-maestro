import fs from "node:fs";
import path from "node:path";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "../roles/definitions.js";
import { matchesGlobPattern } from "../roles/permissions.js";
import { isPathInsideDir } from "../security.js";
import type { GitDiffScope } from "../types.js";

// Lockfiles and generated/build outputs; `excludeLockfiles: false` opts back into all of them.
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
  // Anchored to repo and workspace-package roots: nested `src/build/` or `src/dist/` can be handwritten source.
  "dist/**",
  "packages/*/dist/**",
  "apps/*/dist/**",
  "mcps/*/dist/**",
  "build/**",
  "packages/*/build/**",
  "apps/*/build/**",
  ".next/**",
  "coverage/**",
  "*.tsbuildinfo",
] as const;

const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const MAX_UNTRACKED_LINES = 400;
const MAX_UNTRACKED_FILES = 40;
const MAX_UNTRACKED_NAMES = 100;

function sanitizeDiffExcludePattern(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  if (cleaned.startsWith(":") || cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) return null;
  const segments = cleaned.split("/");
  if (segments.some((s) => s === "..")) return null;
  return cleaned;
}

export function buildGitExcludePathspecs(patterns: string[]): string[] {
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

export function buildExcludePatterns(scope: GitDiffScope): string[] {
  const excludeLockfiles = scope.excludeLockfiles !== false;
  return [
    // D014: Always exclude secret-floor patterns from both tracked and untracked reviewer diffs.
    ...FLOOR_SECRET_AND_GIT_PATTERNS,
    ...(excludeLockfiles ? [...DEFAULT_DIFF_EXCLUDE_PATTERNS] : []),
    ...(scope.excludePaths ?? []),
  ];
}

const SOURCE_FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|cc|cpp|h|hpp|cs|swift|sh|sql|toml|yaml|yml)$/i;
const MANIFEST_FILE_RE = /^(package\.json|plugin\.json|hooks\.json|mcp_config\.json|tsconfig.*\.json)$/i;
const DOC_FILE_RE = /\.(md|mdx|txt|css|scss|html|json)$/i;

/** 0 = source/tests/manifests, 1 = docs/styles/markup/data, 2 = lockfiles, generated output, assets and the rest. */
export function diffPriorityTier(filePath: string): 0 | 1 | 2 {
  const norm = filePath.replace(/\\/g, "/");
  if (DEFAULT_DIFF_EXCLUDE_PATTERNS.some((pat) => matchesGlobPattern(norm, pat))) return 2;
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  if (MANIFEST_FILE_RE.test(base) || SOURCE_FILE_RE.test(base)) return 0;
  return DOC_FILE_RE.test(base) ? 1 : 2;
}

/** Stable sort: relative order is preserved within each tier. */
export function sortByDiffPriority<T>(items: T[], pathOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => diffPriorityTier(pathOf(a)) - diffPriorityTier(pathOf(b)));
}

function formatExcludedNotice(label: string, files: string[]): string {
  const listed = files.slice(0, 25);
  const more = files.length > listed.length ? `, ... (+${files.length - listed.length} more)` : "";
  return `\n[${label} (${files.length}): ${listed.join(", ")}${more}]`;
}

export function buildDiffHeader(fullStat: string, untrackedFiles: string[], excludedFiles: string[], excludedUntrackedFiles: string[] = []): string {
  const headerLines: string[] = [];
  if (fullStat) {
    headerLines.push("### Diff Summary (--stat)", fullStat);
  }
  if (untrackedFiles.length > 0) {
    headerLines.push(
      `${fullStat ? "\n" : ""}### Untracked New Files (${untrackedFiles.length})`,
      ...untrackedFiles.slice(0, MAX_UNTRACKED_NAMES).map((f) => `- ${f}`),
    );
  }
  if (excludedFiles.length > 0) headerLines.push(formatExcludedNotice("Excluded from patch body by lockfile/build/path filters", excludedFiles));
  if (excludedUntrackedFiles.length > 0) headerLines.push(formatExcludedNotice("Excluded untracked files by lockfile/build/path filters", excludedUntrackedFiles));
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
    if (lst.size > MAX_UNTRACKED_FILE_BYTES) {
      return { section: `diff --git a/${rel} b/${rel}\nnew file (omitted: ${lst.size} bytes)`, omittedLines: 0 };
    }
    const content = fs.readFileSync(fullPath, "utf8");
    const lines = content.split(/\r?\n/);
    const added = lines
      .slice(0, MAX_UNTRACKED_LINES)
      .map((l) => `+${l}`)
      .join("\n");
    return {
      section: `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${added}`,
      omittedLines: Math.max(0, lines.length - MAX_UNTRACKED_LINES),
    };
  } catch {
    return null;
  }
}

export interface UntrackedSections {
  body: string;
  omittedByFileCap: number;
  omittedLines: number;
}

export function buildUntrackedSections(untrackedFiles: string[], realCwd: string): UntrackedSections {
  const sections: string[] = [];
  let omittedLines = 0;
  for (const rel of untrackedFiles.slice(0, MAX_UNTRACKED_FILES)) {
    const rendered = renderUntrackedFile(rel, realCwd);
    if (rendered !== null) {
      sections.push(rendered.section);
      omittedLines += rendered.omittedLines;
    }
  }
  return {
    body: sections.join("\n\n"),
    omittedByFileCap: Math.max(0, untrackedFiles.length - MAX_UNTRACKED_FILES),
    omittedLines,
  };
}

export function buildLocalCoverageNotice(
  untrackedFiles: string[],
  sections: UntrackedSections,
): string | undefined {
  // F16: Report local caps even when the global character budget is not hit.
  const omittedNames = Math.max(0, untrackedFiles.length - MAX_UNTRACKED_NAMES);
  const parts: string[] = [];
  if (sections.omittedByFileCap > 0) {
    parts.push(`${sections.omittedByFileCap} untracked file(s) beyond the ${MAX_UNTRACKED_FILES}-file body cap`);
  }
  if (sections.omittedLines > 0) {
    parts.push(`${sections.omittedLines} line(s) beyond the ${MAX_UNTRACKED_LINES}-line body cap`);
  }
  if (omittedNames > 0) {
    parts.push(`${omittedNames} untracked filename(s) beyond the ${MAX_UNTRACKED_NAMES}-name header cap`);
  }
  if (parts.length === 0) return undefined;
  return `\n[Local diff coverage limits: ${parts.join("; ")} — use your read tool to inspect omitted paths before flagging missing context]`;
}

interface DiffFileBlock {
  filePath: string | null;
  text: string;
}

export function splitDiffBlocks(bodies: string): DiffFileBlock[] {
  if (!bodies) return [];
  const rawParts = bodies.split(/(?=^diff --git )/m).map((p) => p.trimEnd()).filter(Boolean);
  return rawParts.map((text) => {
    const m = text.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    return { filePath: m ? m[2] : null, text };
  });
}

// Git quotes unusual paths, so unparsed headers are classified from the raw first line.
export function blockPriorityPath(block: DiffFileBlock): string {
  return block.filePath ?? block.text.split("\n", 1)[0]!.replace(/"$/, "");
}

export function sliceAtLineBoundary(text: string, maxChars: number): string {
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
  const blocks = sortByDiffPriority(splitDiffBlocks(bodies), blockPriorityPath);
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

  const omitted = [
    ...blocks
      .filter((b) => b.filePath && !includedPaths.has(b.filePath))
      .map((b) => b.filePath!),
    ...candidateOmitted(includedPaths).filter((f) => !blocks.some((b) => b.filePath === f)),
  ];

  const keptBody = packed.join("\n\n");
  return { kept: `${header}${keptBody}`, omitted: Array.from(new Set(omitted)), partialFile };
}

export function assembleDiffBody(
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
