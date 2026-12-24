import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir } from "../security.js";
import {
  DEFAULT_WRITER_GLOBS,
  FLOOR_SECRET_AND_GIT_PATTERNS,
  NON_OVERRIDABLE_CODE_EXTENSIONS,
} from "./definitions.js";
import { matchesGlobPattern } from "./permissions.js";

interface DiffViolation {
  path: string;
  reason: string;
}

interface DiffAuditResult {
  allowed: string[];
  violations: DiffViolation[];
}

function isDisallowedCodeExtension(relPath: string): boolean {
  const ext = path.extname(relPath).toLowerCase().replace(/^\./, "");
  return (NON_OVERRIDABLE_CODE_EXTENSIONS as readonly string[]).includes(ext);
}

function toPlatformRelPath(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p;
}

function isFloorBlockedPath(relPath: string): boolean {
  const normalized = toPlatformRelPath(relPath).replace(/^\.\//, "");
  return FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(normalized, pat));
}

/** True when a workspace-relative path escapes cwd or hits the non-overridable .git/secret floor. */
export function isFloorBlockedInWorkspace(cwd: string, rawPath: string): boolean {
  return !prepareChangedPath(resolveRealCwd(cwd), rawPath).ok;
}

function resolveRealCwd(cwd: string): string {
  return fs.existsSync(cwd) ? fs.realpathSync(path.resolve(cwd)) : path.resolve(cwd);
}

function effectiveScopeGlobs(writeScope?: string[]): string[] {
  // F19: Preserve recursive wildcards so union semantics match permission
  // compilation (["**/*", "src/a.ts"] must still allow every in-scope path).
  return writeScope && writeScope.length > 0 ? writeScope.filter((g) => Boolean(g)) : [];
}

function matchesEveryPattern(displayPath: string, canonicalRel: string, patterns: string[]): boolean {
  return (
    patterns.some((pat) => matchesGlobPattern(displayPath, pat)) &&
    patterns.some((pat) => matchesGlobPattern(canonicalRel, pat))
  );
}

type PreparedPath =
  | { ok: true; displayPath: string; canonicalRel: string }
  | { ok: false; violation: DiffViolation };

/**
 * Performs the checks shared by writer and coder audits: workspace containment,
 * canonical path resolution, and the non-overridable .git/secret floor.
 */
function prepareChangedPath(realCwd: string, rawPath: string): PreparedPath {
  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(realCwd, rawPath);
  const displayPath = path.isAbsolute(rawPath)
    ? toPlatformRelPath(path.relative(realCwd, abs))
    : toPlatformRelPath(rawPath).replace(/^\.\//, "");

  if (!isPathInsideDir(abs, realCwd)) {
    return { ok: false, violation: { path: displayPath, reason: "Path escapes workspace cwd (or symlink escape)" } };
  }

  let canonicalRel = displayPath;
  try {
    if (fs.existsSync(abs)) {
      const realTarget = fs.realpathSync(abs);
      canonicalRel = toPlatformRelPath(path.relative(realCwd, realTarget));
    }
  } catch {
    return { ok: false, violation: { path: displayPath, reason: "Failed to canonicalize changed path" } };
  }

  if (isFloorBlockedPath(displayPath) || isFloorBlockedPath(canonicalRel)) {
    return {
      ok: false,
      violation: { path: displayPath, reason: `Path hits non-overridable .git or secret floor (${canonicalRel})` },
    };
  }

  return { ok: true, displayPath, canonicalRel };
}

export function auditWriterDiff(
  cwd: string,
  changedPaths: string[],
  allowedWriteGlobs: string[] = DEFAULT_WRITER_GLOBS,
  writeScope?: string[],
): DiffAuditResult {
  const allowed: string[] = [];
  const violations: DiffViolation[] = [];
  const realCwd = resolveRealCwd(cwd);
  const effectiveScope = effectiveScopeGlobs(writeScope);

  for (const rawPath of changedPaths) {
    const prepared = prepareChangedPath(realCwd, rawPath);
    if (!prepared.ok) {
      violations.push(prepared.violation);
      continue;
    }
    const { displayPath, canonicalRel } = prepared;

    if (isDisallowedCodeExtension(displayPath) || isDisallowedCodeExtension(canonicalRel)) {
      violations.push({
        path: displayPath,
        reason: `Source code extension is blocked by non-overridable writer floor (${canonicalRel})`,
      });
      continue;
    }

    if (!matchesEveryPattern(displayPath, canonicalRel, allowedWriteGlobs)) {
      violations.push({ path: displayPath, reason: `Path does not match allowedWriteGlobs (${canonicalRel})` });
      continue;
    }

    // B04: Enforce task-level writeScope narrowing for writers too.
    if (effectiveScope.length > 0 && !matchesEveryPattern(displayPath, canonicalRel, effectiveScope)) {
      violations.push({
        path: displayPath,
        reason: `Path outside assigned writeScope [${effectiveScope.join(", ")}] (${canonicalRel})`,
      });
      continue;
    }
    allowed.push(canonicalRel);
  }

  return { allowed, violations };
}

interface CoderScopePolicy {
  explicitEmptyUserGlobs: boolean;
  effectiveUserGlobs: string[];
  effectiveScope: string[];
}

type CheckedCoderPath = { ok: true; canonicalRel: string } | { ok: false; violation: DiffViolation };

function buildCoderScopePolicy(writeScope: string[] | undefined, allowedWriteGlobs: string[] | undefined): CoderScopePolicy {
  const effectiveScope = effectiveScopeGlobs(writeScope);
  const explicitEmptyUserGlobs = allowedWriteGlobs !== undefined && allowedWriteGlobs.length === 0;
  const userAllowsAll =
    allowedWriteGlobs === undefined || allowedWriteGlobs.some((g) => g === "**" || g === "**/*");
  const effectiveUserGlobs =
    !userAllowsAll && allowedWriteGlobs
      ? allowedWriteGlobs.filter((g) => g && g !== "**" && g !== "**/*")
      : [];
  return { explicitEmptyUserGlobs, effectiveUserGlobs, effectiveScope };
}

function checkCoderPath(realCwd: string, rawPath: string, policy: CoderScopePolicy): CheckedCoderPath {
  const prepared = prepareChangedPath(realCwd, rawPath);
  if (!prepared.ok) return prepared;
  const { displayPath, canonicalRel } = prepared;

  if (policy.explicitEmptyUserGlobs) {
    return {
      ok: false,
      violation: {
        path: displayPath,
        reason: `User allowedWriteGlobs is explicitly empty ([]) — all file writes are disallowed (${canonicalRel})`,
      },
    };
  }

  if (policy.effectiveUserGlobs.length > 0 && !matchesEveryPattern(displayPath, canonicalRel, policy.effectiveUserGlobs)) {
    return {
      ok: false,
      violation: {
        path: displayPath,
        reason: `Path outside user allowedWriteGlobs [${policy.effectiveUserGlobs.join(", ")}] (${canonicalRel})`,
      },
    };
  }

  if (policy.effectiveScope.length > 0 && !matchesEveryPattern(displayPath, canonicalRel, policy.effectiveScope)) {
    return {
      ok: false,
      violation: {
        path: displayPath,
        reason: `Path outside assigned writeScope [${policy.effectiveScope.join(", ")}] (${canonicalRel})`,
      },
    };
  }
  return { ok: true, canonicalRel };
}

export function auditCoderDiff(
  cwd: string,
  changedPaths: string[],
  writeScope?: string[],
  allowedWriteGlobs?: string[],
): DiffAuditResult {
  const allowed: string[] = [];
  const violations: DiffViolation[] = [];
  const realCwd = resolveRealCwd(cwd);
  const policy = buildCoderScopePolicy(writeScope, allowedWriteGlobs);

  for (const rawPath of changedPaths) {
    const checked = checkCoderPath(realCwd, rawPath, policy);
    if (!checked.ok) {
      violations.push(checked.violation);
      continue;
    }
    allowed.push(checked.canonicalRel);
  }

  return { allowed, violations };
}
