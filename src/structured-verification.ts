import type { VerifiedCommandRecord } from "./types.js";

export const READ_ONLY_INSPECTION_CMD_RE = /^(?:rg\b|git\s+(?:status|diff|log|show|branch)\b|wc\s+-l\b)/i;

export function isReadOnlyInspectionCommand(command: string): boolean {
  return READ_ONLY_INSPECTION_CMD_RE.test(command.trim());
}

export interface VerificationTarget {
  key: string;
  family: "typecheck" | "lint" | "build" | "test" | "other";
  tool?: string;
  isSuite?: boolean;
  files?: string[];
}

const LEADING_ENV_RE = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/;
const PKG_MGR_RUN_RE = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_-]+)/i;
const NPX_OR_LOCAL_BIN_RE = /^(?:npx\s+|\.?\/?node_modules\/\.bin\/)?([a-z0-9_-]+)/i;
const NODE_TEST_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--test(?:\s|$)/;
const NODE_CHECK_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--check(?:\s|$)/;
const TEST_FILE_TOKEN_RE = /(?:^|\/)[^\s"'`]+\.(?:test|spec)\.[a-z0-9]+$/i;
const GENERIC_FILE_TOKEN_RE = /^(?:\.\/)?[A-Za-z0-9_./-]+\.[a-z0-9]{1,8}$/i;

const CLI_USAGE_OUTPUT_RE =
  /(?:unknown\s+(?:compiler\s+)?option|unrecognized\s+(?:option|flag|arguments?)|unexpected\s+argument|invalid\s+(?:option|flag)|bad\s+option|flag\s+provided\s+but\s+not\s+defined|either\s+--test\s+or\s+--eval|unknown\s+argument)/i;

const FLAGS_WITH_VALUE = new Set([
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--import", "--require", "--loader", "--conditions", "--tsconfig", "--project",
  "-t", "-g", "-k", "-p", "-c", "--config", "--reporter", "--filter", "--grep", "-m", "--testNamePattern",
]);

const TEST_FILTER_FLAGS = new Set([
  "--test-name-pattern", "-t", "-g", "-k", "--grep", "--filter", "-m", "--testNamePattern",
]);

const PROJECT_FLAGS = new Set(["-p", "--project", "--tsconfig", "-c", "--config"]);

function stripEnvPrefix(cmd: string): string {
  return cmd.trim().replace(/\s+/g, " ").replace(LEADING_ENV_RE, "").trim();
}

function hasTestFilterFlag(tokens: string[]): boolean {
  return tokens.some((tok) => {
    const flag = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
    return TEST_FILTER_FLAGS.has(flag);
  });
}

function extractProjectScope(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (PROJECT_FLAGS.has(tok) && i + 1 < tokens.length) return tokens[i + 1].replace(/^\.\//, "");
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0 && PROJECT_FLAGS.has(tok.slice(0, eqIdx))) return tok.slice(eqIdx + 1).replace(/^\.\//, "");
  }
  return undefined;
}

function extractTargetFiles(tokens: string[]): string[] {
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (FLAGS_WITH_VALUE.has(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    if (TEST_FILE_TOKEN_RE.test(tok) || GENERIC_FILE_TOKEN_RE.test(tok) || (tok.includes("/") && !tok.startsWith("http"))) {
      files.push(tok.replace(/^\.\//, ""));
    }
  }
  return Array.from(new Set(files)).sort();
}

function buildTestTarget(clean: string, tokens: string[]): VerificationTarget {
  const files = extractTargetFiles(tokens);
  const filtered = hasTestFilterFlag(tokens);
  if (filtered) {
    return {
      key: `verify:test:filtered:${clean}`,
      family: "test",
      isSuite: false,
      ...(files.length > 0 ? { files } : {}),
    };
  }
  return files.length > 0
    ? { key: `verify:test:files:${files.join(",")}`, family: "test", files }
    : { key: "verify:test:suite", family: "test", isSuite: true };
}

function buildScopedToolTarget(
  family: "typecheck" | "lint",
  tool: string,
  tokens: string[],
): VerificationTarget {
  const project = extractProjectScope(tokens);
  const files = extractTargetFiles(tokens);
  if (project) {
    return { key: `verify:${family}:${tool}:project:${project}`, family, tool, isSuite: false };
  }
  if (files.length > 0) {
    return { key: `verify:${family}:${tool}:files:${files.join(",")}`, family, tool, files, isSuite: false };
  }
  return { key: `verify:${family}:${tool}:suite`, family, tool, isSuite: true };
}

export function canonicalVerificationTarget(rawCommand: string): VerificationTarget {
  const clean = stripEnvPrefix(rawCommand);
  const lower = clean.toLowerCase();
  const tokens = clean.split(" ");

  const pkg = lower.match(PKG_MGR_RUN_RE);
  if (pkg) {
    const script = pkg[1];
    const extraTokens = tokens.slice(tokens[1] === "run" ? 3 : 2);
    if (script === "typecheck" || script === "check") return buildScopedToolTarget("typecheck", `pkg:${script}`, extraTokens);
    if (script === "lint" || script === "format:check") return buildScopedToolTarget("lint", `pkg:${script}`, extraTokens);
    if (script === "build") return { key: `verify:build:pkg:${script}`, family: "build", tool: `pkg:${script}`, isSuite: true };
    if (script === "test" || script.startsWith("test:")) return buildTestTarget(clean, extraTokens);
  }

  if (NODE_TEST_RE.test(clean)) return buildTestTarget(clean, tokens.slice(1));
  if (NODE_CHECK_RE.test(clean)) return buildScopedToolTarget("typecheck", "node-check", tokens.slice(1));

  const binMatch = lower.match(NPX_OR_LOCAL_BIN_RE);
  const bin = binMatch?.[1] ?? "";
  const argStart = lower.startsWith("npx ") ? 2 : 1;
  if (["tsc", "vue-tsc", "svelte-check", "mypy", "pyright"].includes(bin)) {
    return buildScopedToolTarget("typecheck", bin, tokens.slice(argStart));
  }
  if (/^(?:cargo\s+check|go\s+vet)\b/.test(lower)) {
    return buildScopedToolTarget("typecheck", tokens.slice(0, 2).join("-").toLowerCase(), tokens.slice(2));
  }
  if (["oxlint", "eslint", "biome", "prettier", "ruff", "flake8", "golangci-lint", "staticcheck", "shellcheck"].includes(bin)) {
    return buildScopedToolTarget("lint", bin, tokens.slice(argStart));
  }
  if (/^cargo\s+(?:clippy|fmt)\b/.test(lower)) {
    return buildScopedToolTarget("lint", tokens.slice(0, 2).join("-").toLowerCase(), tokens.slice(2));
  }
  if (/^(?:cargo\s+build|go\s+build|dotnet\s+build|swift\s+build|make\s+build)\b/.test(lower)) {
    return { key: `verify:build:${clean}`, family: "build", isSuite: true };
  }
  if (
    ["vitest", "jest", "mocha", "pytest", "phpunit"].includes(bin) ||
    /^(?:(?:npx\s+)?playwright\s+test|go\s+test|cargo\s+test|dotnet\s+test|swift\s+test|make\s+test|python3?\s+-m\s+(?:pytest|unittest)|uv\s+run\s+pytest)\b/.test(lower)
  ) {
    return buildTestTarget(clean, tokens.slice(argStart));
  }

  return { key: clean, family: "other" };
}

export function isCliUsageProbeFailure(cmd: VerifiedCommandRecord): boolean {
  if (typeof cmd.exitCode !== "number" || cmd.exitCode === 0) return false;
  const excerpt = (cmd as VerifiedCommandRecord & { outputExcerpt?: string }).outputExcerpt ?? "";
  // Node.js documented exit code 9 = Invalid Argument.
  if (cmd.exitCode === 9 && /^(?:\/usr(?:\/local)?\/bin\/)?node\b/.test(stripEnvPrefix(cmd.command))) return true;
  return CLI_USAGE_OUTPUT_RE.test(excerpt);
}

export interface ExitEvidenceSummary {
  complete: boolean;
  evidence: "complete" | "partial" | "none";
  anyFailed: boolean;
  hasVerificationCommand: boolean;
  intermediateFailures: number;
}

function isSubset(subset: string[] | undefined, superset: string[] | undefined): boolean {
  if (!subset || subset.length === 0 || !superset || superset.length === 0) return false;
  const set = new Set(superset);
  return subset.every((f) => set.has(f));
}

function supersedesPrevious(prev: VerificationTarget, next: VerificationTarget): boolean {
  if (prev.family !== next.family) return false;
  if (next.family === "test") {
    if (next.isSuite) return true;
    return isSubset(prev.files, next.files) && !next.key.startsWith("verify:test:filtered:");
  }
  if ((next.family === "typecheck" || next.family === "lint") && prev.tool === next.tool) {
    if (next.isSuite && prev.files && prev.files.length > 0) return true;
    return isSubset(prev.files, next.files);
  }
  return false;
}

export function summarizeExitEvidence(cmds: VerifiedCommandRecord[], allowRerunRecovery: boolean): ExitEvidenceSummary {
  const exitCodes = cmds.map((c) => c.exitCode).filter((c): c is number => typeof c === "number");
  const complete = cmds.length > 0 && exitCodes.length === cmds.length;
  const partial = exitCodes.length > 0 && exitCodes.length < cmds.length;

  const verificationCmds = cmds.filter((c) => !isReadOnlyInspectionCommand(c.command));
  const callIdExits = new Map<string, Set<number>>();
  let hasCallIdConflict = false;
  let anyRawFailure = false;
  let rawFailures = 0;

  const passingFamilies = new Set<VerificationTarget["family"]>();
  for (const c of verificationCmds) {
    const target = canonicalVerificationTarget(c.command);
    if (c.exitCode === 0 && target.family !== "other") passingFamilies.add(target.family);
  }

  const latestByKey = new Map<string, { exitCode: number; target: VerificationTarget }>();
  let ignoredUsageProbes = 0;

  for (const c of verificationCmds) {
    if (typeof c.exitCode !== "number") continue;
    const cid = (c as VerifiedCommandRecord & { callID?: string }).callID;
    if (cid) {
      const seen = callIdExits.get(cid) ?? new Set<number>();
      seen.add(c.exitCode);
      callIdExits.set(cid, seen);
      if (seen.size > 1) hasCallIdConflict = true;
    }
    const target = canonicalVerificationTarget(c.command);
    if (c.exitCode !== 0) {
      anyRawFailure = true;
      rawFailures++;
      if (allowRerunRecovery && target.family !== "other" && passingFamilies.has(target.family) && isCliUsageProbeFailure(c)) {
        ignoredUsageProbes++;
        continue;
      }
    }
    latestByKey.set(target.key, { exitCode: c.exitCode, target });
    if (allowRerunRecovery && c.exitCode === 0 && target.family !== "other") {
      for (const [prevKey, prev] of latestByKey) {
        if (prevKey === target.key || prev.exitCode === 0) continue;
        if (supersedesPrevious(prev.target, target)) {
          latestByKey.set(prevKey, { exitCode: 0, target: prev.target });
        }
      }
    }
  }

  const surviving = Array.from(latestByKey.values());
  const remainingFailures = surviving.filter((v) => v.exitCode !== 0).length;
  const hasRecognizedVerification = surviving.some((v) => v.target.family !== "other");
  const anyFailed = allowRerunRecovery ? hasCallIdConflict || remainingFailures > 0 : anyRawFailure;
  const intermediateFailures = allowRerunRecovery
    ? Math.max(0, rawFailures - remainingFailures)
    : ignoredUsageProbes;

  return {
    complete,
    evidence: complete ? "complete" : partial ? "partial" : "none",
    anyFailed,
    hasVerificationCommand: hasRecognizedVerification,
    intermediateFailures,
  };
}

export function compactVerifiedCommand(cmd: VerifiedCommandRecord): VerifiedCommandRecord {
  const extended = cmd as VerifiedCommandRecord & { outputExcerpt?: string; callID?: string };
  const out: VerifiedCommandRecord = {
    command: cmd.command,
    ...(cmd.exitCode !== undefined ? { exitCode: cmd.exitCode } : {}),
    ...(cmd.status !== undefined ? { status: cmd.status } : {}),
  };
  if (typeof cmd.exitCode === "number" && cmd.exitCode !== 0 && extended.outputExcerpt) {
    (out as VerifiedCommandRecord & { outputExcerpt?: string }).outputExcerpt = extended.outputExcerpt.slice(0, 200);
  }
  return out;
}
