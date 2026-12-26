import type { StructuredVerification, VerifiedCommandRecord } from "./types.js";

export const READ_ONLY_INSPECTION_CMD_RE = /^(?:rg\b|git\s+(?:status|diff|log|show|branch)\b|wc\s+-l\b)/i;

export function isReadOnlyInspectionCommand(command: string): boolean {
  const trimmed = command.trim();
  return !hasUnquotedShellControlOperators(trimmed) && READ_ONLY_INSPECTION_CMD_RE.test(trimmed);
}

export interface VerificationTarget {
  key: string;
  family: "typecheck" | "lint" | "build" | "test" | "other";
  tool?: string;
  isSuite?: boolean;
  files?: string[];
  workspace?: string;
}

const LEADING_ENV_RE = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|(?:[^\s;&|<>$`"'()]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})*)\s+)+/;
const PKG_MGR_RUN_RE = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_-]+)/i;
const NPX_OR_LOCAL_BIN_RE = /^(?:npx\s+|\.?\/?node_modules\/\.bin\/)?([a-z0-9_-]+)/i;
const NODE_TEST_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--test(?:\s|$)/;
const NODE_CHECK_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--check(?:\s|$)/;
const TEST_FILE_TOKEN_RE = /(?:^|\/)[^\s"'`]+\.(?:test|spec)\.[a-z0-9]+$/i;
const GENERIC_FILE_TOKEN_RE = /^(?:\.\/)?[A-Za-z0-9_./-]+\.[a-z0-9]{1,8}$/i;

const CLI_USAGE_OUTPUT_RE =
  /(?:unknown\s+(?:compiler\s+)?option|unrecognized\s+(?:option|flag|arguments?)|unexpected\s+argument|invalid\s+(?:option|flag)|bad\s+option|flag\s+provided\s+but\s+not\s+defined|either\s+--test\s+or\s+--eval|unknown\s+argument)/i;

const TEST_EXECUTION_OUTPUT_RE =
  /\b(?:FAIL|FAILED|PASS|AssertionError|Tests\s+\d|Test Files\s+\d|passed|failed|failing|not ok)\b|#\s*(?:fail|pass)\s+\d+|[✓×❯]/;

const NOOP_LONG_FLAGS = new Set([
  "--version", "--help", "--list", "--list-tests", "--listtests",
  "--collect-only", "--co", "--show-config", "--showconfig",
]);

const SHORT_VERSION_FLAG_TOOLS = new Set([
  "tsc", "vue-tsc", "eslint", "jest", "vitest", "oxlint", "biome", "prettier",
  "node", "pkg:test", "pkg:typecheck", "pkg:lint", "pkg:format:check", "pkg:check", "pkg:build",
]);

const PYTHON_UNITTEST_CMD_RE = /^(?:\S*\/)?python3?\b[^\n]*\s-m\s+unittest\b/i;
const PYTHON_NO_TESTS_RAN_RE = /NO TESTS RAN|Ran 0 tests/i;
const PYTHON_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i;
const UNSUPPORTED_LINT_OUTPUT_RE = /No parser could be inferred|Unsupported file|No files matching/i;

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

function hasUnquotedShellControlOperators(command: string): boolean {
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "\\") { i++; continue; }
    if (ch === "$" && (command[i + 1] === "(" || command[i + 1] === "'")) return true;
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r" || ch === "<" || ch === ">" || ch === "`") return true;
  }
  return false;
}

function unquoteShellToken(token: string): string {
  let out = "";
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    if (!quote && ch === "$" && token[i + 1] === "'") { quote = "'"; i++; continue; }
    if (!quote && (ch === "'" || ch === '"')) { quote = ch; continue; }
    if (quote && ch === quote) { quote = ""; continue; }
    if (ch === "\\" && quote !== "'" && i + 1 < token.length) { out += token[++i]!; continue; }
    out += ch;
  }
  return out;
}

function isNoopFlagToken(token: string, tool = ""): boolean {
  const unquoted = unquoteShellToken(token);
  const flag = unquoted.includes("=") ? unquoted.slice(0, unquoted.indexOf("=")) : unquoted;
  if (flag === "-V" || flag === "-h") return true;
  if (flag.startsWith("--") && NOOP_LONG_FLAGS.has(flag.toLowerCase())) return true;
  if (tool === "go-test" && flag === "-list") return true;
  return flag === "-v" && (SHORT_VERSION_FLAG_TOOLS.has(tool) || /^pkg:(?:test|typecheck|lint|build):/.test(tool));
}

function hasTestFilterFlag(tokens: string[]): boolean {
  return tokens.some((raw) => {
    const tok = unquoteShellToken(raw);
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

function normalizeFileToken(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function escapeRegexText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function outputMentionsFile(file: string, excerpt: string): boolean {
  const normalized = normalizeFileToken(file);
  const basename = normalized.split("/").pop() ?? normalized;
  const haystack = excerpt.replace(/\\/g, "/");
  for (const candidate of new Set([normalized, basename])) {
    if (!candidate) continue;
    const re = new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegexText(candidate)}(?:$|[^A-Za-z0-9_.-])`, "i");
    if (re.test(haystack)) return true;
  }
  return false;
}

function commandOutputExcerpt(cmd: VerifiedCommandRecord): string {
  return (cmd as VerifiedCommandRecord & { outputExcerpt?: string }).outputExcerpt ?? "";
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
      files.push(normalizeFileToken(tok));
    }
  }
  return Array.from(new Set(files)).sort();
}

function buildTestTarget(clean: string, tokens: string[], tool = ""): VerificationTarget {
  if (tokens.some((tok) => isNoopFlagToken(tok, tool))) return { key: clean, family: "other" };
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
  clean: string,
  family: "typecheck" | "lint",
  tool: string,
  tokens: string[],
): VerificationTarget {
  if (tokens.some((tok) => isNoopFlagToken(tok, tool))) return { key: clean, family: "other" };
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

/** Package-manager workspace selectors; tokens after `--` belong to the script. */
function splitWorkspaceSelectors(tokens: string[]): { rest: string[]; workspace?: string } {
  const rest: string[] = [];
  const selected = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--") { rest.push(...tokens.slice(i)); break; }
    if (tok === "--workspaces") { selected.add("*"); continue; }
    const match = tok.match(/^(?:-w|--workspace)(?:=(.*))?$/);
    const next = tokens[i + 1];
    const value = match && (match[1] ?? (next && !next.startsWith("-") ? tokens[++i] : undefined));
    if (value) selected.add(normalizeFileToken(value).replace(/\/+$/, ""));
    else rest.push(tok);
  }
  return { rest, ...(selected.size > 0 ? { workspace: Array.from(selected).sort().join(",") } : {}) };
}

function buildPackageScriptTarget(clean: string, script: string, extraTokens: string[]): VerificationTarget | undefined {
  const tool = `pkg:${script}`;
  if (script === "typecheck" || script.startsWith("typecheck:") || script === "check") {
    return buildScopedToolTarget(clean, "typecheck", tool, extraTokens);
  }
  if (script === "lint" || script.startsWith("lint:") || script === "format:check") {
    return buildScopedToolTarget(clean, "lint", tool, extraTokens);
  }
  const isBuild = script === "build" || script.startsWith("build:");
  if (isBuild || script.startsWith("test:")) {
    if (extraTokens.some((tok) => isNoopFlagToken(tok, tool))) return { key: clean, family: "other" };
    return isBuild
      ? { key: `verify:build:${tool}`, family: "build", tool, isSuite: true }
      : { key: `verify:test:script:${script}`, family: "test", isSuite: false };
  }
  return script === "test" ? buildTestTarget(clean, extraTokens, tool) : undefined;
}

export function canonicalVerificationTarget(rawCommand: string): VerificationTarget {
  const clean = stripEnvPrefix(rawCommand);
  const lower = clean.toLowerCase();
  const tokens = clean.split(" ").map(unquoteShellToken);
  if (hasUnquotedShellControlOperators(rawCommand)) return { key: clean, family: "other" };

  const pkg = lower.match(PKG_MGR_RUN_RE);
  if (pkg) {
    const { rest, workspace } = splitWorkspaceSelectors(tokens.slice(tokens[1] === "run" ? 3 : 2));
    const target = buildPackageScriptTarget(clean, pkg[1]!, rest);
    if (target) {
      return workspace && target.family !== "other"
        ? { ...target, key: `${target.key}:ws:${workspace}`, workspace }
        : target;
    }
  }

  if (NODE_TEST_RE.test(clean)) return buildTestTarget(clean, tokens.slice(1), "node");
  if (NODE_CHECK_RE.test(clean)) return buildScopedToolTarget(clean, "typecheck", "node-check", tokens.slice(1));

  const binMatch = lower.match(NPX_OR_LOCAL_BIN_RE);
  const bin = binMatch?.[1] ?? "";
  const argStart = lower.startsWith("npx ") ? 2 : 1;
  if (["tsc", "vue-tsc", "svelte-check", "mypy", "pyright"].includes(bin)) {
    return buildScopedToolTarget(clean, "typecheck", bin, tokens.slice(argStart));
  }
  if (/^(?:cargo\s+check|go\s+vet)\b/.test(lower)) {
    return buildScopedToolTarget(clean, "typecheck", tokens.slice(0, 2).join("-").toLowerCase(), tokens.slice(2));
  }
  if (["oxlint", "eslint", "biome", "prettier", "ruff", "flake8", "golangci-lint", "staticcheck", "shellcheck"].includes(bin)) {
    return buildScopedToolTarget(clean, "lint", bin, tokens.slice(argStart));
  }
  if (/^cargo\s+(?:clippy|fmt)\b/.test(lower)) {
    return buildScopedToolTarget(clean, "lint", tokens.slice(0, 2).join("-").toLowerCase(), tokens.slice(2));
  }
  if (/^(?:cargo\s+build|go\s+build|dotnet\s+build|swift\s+build|make\s+build)\b/.test(lower)) {
    const buildTool = tokens.slice(0, 2).join("-").toLowerCase();
    if (tokens.slice(2).some((tok) => isNoopFlagToken(tok, buildTool))) return { key: clean, family: "other" };
    return { key: `verify:build:${clean}`, family: "build", isSuite: true };
  }
  if (
    ["vitest", "jest", "mocha", "pytest", "phpunit"].includes(bin) ||
    /^(?:(?:npx\s+)?playwright\s+test|go\s+test|cargo\s+test|dotnet\s+test|swift\s+test|make\s+test|python3?\s+-m\s+(?:pytest|unittest)|uv\s+run\s+pytest)\b/.test(lower)
  ) {
    const testTool = ["vitest", "jest", "mocha", "pytest", "phpunit"].includes(bin)
      ? bin
      : /\bgo\s+test\b/.test(lower) ? "go-test" : "test";
    return buildTestTarget(clean, tokens.slice(argStart), testTool);
  }

  return { key: clean, family: "other" };
}

export function isCliUsageProbeFailure(
  cmd: VerifiedCommandRecord,
  target?: VerificationTarget,
  passingFamilies?: ReadonlySet<string>,
): boolean {
  if (typeof cmd.exitCode !== "number" || cmd.exitCode === 0) return false;
  const excerpt = commandOutputExcerpt(cmd);
  if (TEST_EXECUTION_OUTPUT_RE.test(excerpt)) return false;
  const clean = stripEnvPrefix(cmd.command);
  // Preserve the explicit Node --test/--eval mutual-exclusion usage error.
  if (cmd.exitCode === 9 && /either\s+--test\s+or\s+--eval/i.test(excerpt)) return true;
  if (target?.family === "test" && target.isSuite) return false;
  // Node.js documented exit code 9 = Invalid Argument.
  if (cmd.exitCode === 9 && /^(?:\/usr(?:\/local)?\/bin\/)?node\b/.test(clean)) return true;
  // Python 3.12+ unittest exit code 5 = no tests ran, but only for a non-test source
  // module target once a real test suite passed; an emptied real test file must stay failed.
  if (cmd.exitCode === 5 && PYTHON_UNITTEST_CMD_RE.test(clean) && PYTHON_NO_TESTS_RAN_RE.test(excerpt)) {
    if (!target || !target.files || target.files.length === 0 || !passingFamilies?.has("test")) return false;
    if (target.files.some((file) => PYTHON_TEST_FILE_RE.test(normalizeFileToken(file)))) return false;
    return true;
  }
  return CLI_USAGE_OUTPUT_RE.test(excerpt);
}

export interface ExitEvidenceSummary {
  complete: boolean;
  evidence: "complete" | "partial" | "none";
  anyFailed: boolean;
  hasVerificationCommand: boolean;
  intermediateFailures: number;
  passingFamilies: VerificationTarget["family"][];
}

function isSubset(subset: string[] | undefined, superset: string[] | undefined): boolean {
  if (!subset || subset.length === 0 || !superset || superset.length === 0) return false;
  const set = new Set(superset);
  return subset.every((f) => set.has(f));
}

function isUnsupportedLintProbeFailure(cmd: VerifiedCommandRecord, target: VerificationTarget): boolean {
  if (typeof cmd.exitCode !== "number" || cmd.exitCode === 0) return false;
  if (target.family !== "lint" || !target.tool || !target.files || target.files.length === 0) return false;
  return UNSUPPORTED_LINT_OUTPUT_RE.test(commandOutputExcerpt(cmd));
}

function unsupportedLintProbeCovered(
  prev: VerificationTarget,
  next: VerificationTarget,
  excerpt: string,
): boolean {
  if (next.family !== "lint" || prev.tool !== next.tool || prev.workspace !== next.workspace) return false;
  const prevFiles = prev.files ?? [];
  if (prevFiles.length === 0) return false;
  const unsupported = new Set(prevFiles.filter((file) => outputMentionsFile(file, excerpt)));
  if (unsupported.size === 0) return false;
  const supported = prevFiles.filter((file) => !unsupported.has(file));
  if (next.isSuite) return true;
  const nextFiles = new Set((next.files ?? []).map(normalizeFileToken));
  return supported.every((file) => nextFiles.has(normalizeFileToken(file)));
}

export function supersedesPrevious(prev: VerificationTarget, next: VerificationTarget): boolean {
  if (prev.family !== next.family || prev.workspace !== next.workspace) return false;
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

const FULL_VERIFIED_COMMANDS = Symbol("aom.fullVerifiedCommands");
type HiddenVerificationCommands = { [FULL_VERIFIED_COMMANDS]?: VerifiedCommandRecord[] };

export function attachFullVerifiedCommands(
  verification: StructuredVerification,
  commands: VerifiedCommandRecord[],
): StructuredVerification {
  Object.defineProperty(verification, FULL_VERIFIED_COMMANDS, {
    value: commands,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return verification;
}

export function getFullVerifiedCommands(
  verification: StructuredVerification | undefined,
): VerifiedCommandRecord[] {
  if (!verification) return [];
  const hidden = (verification as StructuredVerification & HiddenVerificationCommands)[FULL_VERIFIED_COMMANDS];
  return Array.isArray(hidden) ? hidden : (verification.verifiedCommands ?? []);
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

  const latestByKey = new Map<string, {
    exitCode: number;
    target: VerificationTarget;
    unsupportedLintProbe?: boolean;
    lintProbeExcerpt?: string;
  }>();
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
      if (allowRerunRecovery && target.family !== "other" && passingFamilies.has(target.family) &&
        isCliUsageProbeFailure(c, target, passingFamilies)) {
        ignoredUsageProbes++;
        continue;
      }
    }
    latestByKey.set(target.key, {
      exitCode: c.exitCode,
      target,
      ...(c.exitCode !== 0 && isUnsupportedLintProbeFailure(c, target)
        ? { unsupportedLintProbe: true, lintProbeExcerpt: commandOutputExcerpt(c) }
        : {}),
    });
    if (allowRerunRecovery && c.exitCode === 0 && target.family !== "other") {
      for (const [prevKey, prev] of latestByKey) {
        if (prevKey === target.key || prev.exitCode === 0) continue;
        const superseded = supersedesPrevious(prev.target, target) ||
          (prev.unsupportedLintProbe === true && prev.lintProbeExcerpt !== undefined &&
            unsupportedLintProbeCovered(prev.target, target, prev.lintProbeExcerpt));
        if (superseded) {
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
    passingFamilies: Array.from(passingFamilies),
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
