import { createHash } from "node:crypto";
import { redactExcerpt, redactText } from "./security.js";
import type { StructuredVerification, VerifiedCommandRecord } from "./types.js";
import {
  buildScopedToolTarget,
  buildTestTarget,
  isNoopFlagToken,
  normalizeFileToken,
  optionCarrierModifiers,
  splitWorkspaceSelectors,
  tokenizeShellArgs,
  type VerificationTarget,
} from "./structured-verification-helpers.js";

export type { VerificationTarget };

/**
 * `commandTruncated`: the stored command no longer classifies like the one that ran.
 * `commandHash` identifies the full command; `truncatedTool` names the runner whose full suite also covers it.
 * `truncatedFamily`: the full command verifies nothing, whatever its stored prefix looks like.
 */
export type RecordedCommand = VerifiedCommandRecord & {
  commandTruncated?: boolean;
  commandHash?: string;
  truncatedTool?: string;
  truncatedFamily?: "other";
};

const MAX_COMMAND_LENGTH = 300;

export const READ_ONLY_INSPECTION_CMD_RE = /^(?:rg\b|git\s+(?:status|diff|log|show|branch)\b|wc\s+-l\b)/i;

export function isReadOnlyInspectionCommand(command: string): boolean {
  const trimmed = command.trim();
  return !hasUnquotedShellControlOperators(trimmed) && READ_ONLY_INSPECTION_CMD_RE.test(trimmed);
}

const LEADING_ENV_RE = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|(?:[^\s;&|<>$`"'()]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})*)\s+)+/;
const PKG_MGR_RUN_RE = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_-]+)/i;
const NPX_OR_LOCAL_BIN_RE = /^(?:npx\s+|\.?\/?node_modules\/\.bin\/)?([a-z0-9_-]+)/i;
const NODE_TEST_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--test(?:\s|$)/;
const NODE_CHECK_RE = /^(?:\/usr(?:\/local)?\/bin\/)?node\b.*\s--check(?:\s|$)/;
/** Interpreter and `-m <module>` are stripped so Python's `-m` is not read as a marker filter. */
const PYTHON_MODULE_TEST_RE = /^(?:\S*\/)?python3?(?: -[BuEIs])* -m (pytest|unittest)(?= |$)/i;

const CLI_USAGE_OUTPUT_RE =
  /(?:unknown\s+(?:compiler\s+)?option|unrecognized\s+(?:option|flag|arguments?)|unexpected\s+argument|invalid\s+(?:option|flag)|bad\s+option|flag\s+provided\s+but\s+not\s+defined|either\s+--test\s+or\s+--eval|unknown\s+argument)/i;

const TEST_EXECUTION_OUTPUT_RE =
  /\b(?:FAIL|FAILED|PASS|AssertionError|Tests\s+\d|Test Files\s+\d|passed|failed|failing|not ok)\b|#\s*(?:fail|pass)\s+\d+|[✓×❯]/;

const PYTHON_UNITTEST_CMD_RE = /^(?:\S*\/)?python3?\b[^\n]*\s-m\s+unittest\b/i;
const PYTHON_NO_TESTS_RAN_RE = /NO TESTS RAN|Ran 0 tests/i;
const PYTHON_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i;
const UNSUPPORTED_LINT_OUTPUT_RE = /No parser could be inferred|Unsupported file|No files matching/i;

const RECURSIVE_RUNNERS = new Set(["vitest", "jest", "pytest"]);
/** `pkg:test` is the only runner-agnostic identity: its underlying runner is unknown. */
const GENERIC_RUNNER = "pkg:test";
const JS_RUNNERS = new Set(["vitest", "jest", "mocha", "node"]);
const HARMLESS_BUILD_TOKENS = new Set(["--", "--silent", "--quiet", "--verbose", "--color", "--no-color"]);

const SUBCOMMAND_RUNNERS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:npx\s+)?playwright\s+test\b/, "playwright"],
  [/^go\s+test\b/, "go-test"],
  [/^cargo\s+test\b/, "cargo-test"],
  [/^dotnet\s+test\b/, "dotnet-test"],
  [/^swift\s+test\b/, "swift-test"],
  [/^make\s+test\b/, "make-test"],
];

function stripEnvPrefix(cmd: string): string {
  return cmd.trim().replace(/\s+/g, " ").replace(LEADING_ENV_RE, "").trim();
}

export function hasUnquotedShellControlOperators(command: string): boolean {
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
    // A comment hides the rest of the line from the shell but not from the tokenizer.
    if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]!))) return true;
    if (ch === "$" && (command[i + 1] === "(" || command[i + 1] === "'")) return true;
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r" || ch === "<" || ch === ">" || ch === "`") return true;
  }
  return false;
}

const escapeRegexText = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
    if (isBuild) {
      return extraTokens.every((tok) => HARMLESS_BUILD_TOKENS.has(tok))
        ? { key: `verify:build:${tool}`, family: "build", tool, isSuite: true }
        : { key: `verify:build:filtered:${clean}`, family: "build", tool, isSuite: false };
    }
    const args = buildTestTarget(clean, extraTokens, tool, ["run", "watch"]);
    // A narrowed rerun must not overwrite the whole script's result.
    if (args.key.startsWith(`verify:test:${tool}:filtered:`) || args.workspace !== undefined) {
      return { key: `verify:test:${tool}:filtered:${clean}`, family: "test", tool, isSuite: false };
    }
    if (args.files) {
      return { key: `verify:test:script:${script}:files:${args.files.join(",")}`, family: "test", tool, files: args.files };
    }
    return { key: `verify:test:script:${script}`, family: "test", tool, isSuite: true };
  }
  return script === "test" ? buildTestTarget(clean, extraTokens, GENERIC_RUNNER, ["run", "watch"]) : undefined;
}

export function canonicalVerificationTarget(rawCommand: string): VerificationTarget {
  const target = classifyCommand(rawCommand);
  const normalized = rawCommand.trim().replace(/\s+/g, " ");
  const carriers = optionCarrierModifiers(normalized.match(LEADING_ENV_RE)?.[0] ?? "");
  if (carriers.length === 0) return target;
  if (target.family === "other") return { key: normalized, family: "other" };
  return {
    key: `verify:${target.family}:filtered:${normalized}`,
    family: target.family,
    isSuite: false,
    ...(target.tool ? { tool: target.tool } : {}),
    ...(target.workspace !== undefined ? { workspace: target.workspace } : {}),
    modifiers: [...(target.modifiers ?? []), ...carriers],
  };
}

/** Classify the full command before it is shortened, so a late `|| true` or filter cannot vanish. */
export function recordedCommand(
  rawCommand: string,
): Pick<RecordedCommand, "command" | "commandTruncated" | "commandHash" | "truncatedTool" | "truncatedFamily"> {
  const command = redactExcerpt(rawCommand, MAX_COMMAND_LENGTH);
  if (rawCommand.length <= MAX_COMMAND_LENGTH && redactText(rawCommand).length <= MAX_COMMAND_LENGTH) return { command };
  if (isReadOnlyInspectionCommand(rawCommand)) return { command };
  const full = canonicalVerificationTarget(rawCommand);
  if (full.family !== "other" && full.key === canonicalVerificationTarget(command).key) return { command };
  const commandHash = createHash("sha256").update(rawCommand.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 16);
  if (full.family === "other") return { command, commandTruncated: true, commandHash, truncatedFamily: "other" };
  // Only a plain file list is covered by the runner's full suite; filters, scopes and modifiers are not.
  const suiteCoverable = full.family === "test" && full.tool !== GENERIC_RUNNER && full.files !== undefined &&
    full.modifiers === undefined && full.workspace === undefined;
  return { command, commandTruncated: true, commandHash, ...(suiteCoverable ? { truncatedTool: full.tool } : {}) };
}

const isTruncated = (cmd: VerifiedCommandRecord): boolean => (cmd as RecordedCommand).commandTruncated === true;
const hashOf = (cmd: VerifiedCommandRecord): string | undefined => (cmd as RecordedCommand).commandHash;

/** Identity of a recorded command; a truncated one is never classified by its stored text alone. */
export function recordedTarget(cmd: VerifiedCommandRecord): VerificationTarget {
  if (!isTruncated(cmd)) return canonicalVerificationTarget(cmd.command);
  const { commandHash, truncatedTool, truncatedFamily } = cmd as RecordedCommand;
  if (!commandHash) return { key: `truncated:${cmd.command}`, family: "other" };
  if (truncatedFamily === "other") return { key: `truncated:hash:${commandHash}`, family: "other" };
  const { family } = canonicalVerificationTarget(cmd.command);
  return { key: `truncated:hash:${commandHash}`, family, ...(truncatedTool ? { tool: truncatedTool } : {}) };
}

function classifyCommand(rawCommand: string): VerificationTarget {
  const clean = stripEnvPrefix(rawCommand);
  const lower = clean.toLowerCase();
  const tokens = tokenizeShellArgs(clean);
  if (hasUnquotedShellControlOperators(rawCommand)) return { key: clean, family: "other" };

  const pkg = lower.match(PKG_MGR_RUN_RE);
  if (pkg) {
    const { rest, workspace } = splitWorkspaceSelectors(tokens.slice(tokens[1] === "run" ? 3 : 2));
    const target = buildPackageScriptTarget(clean, pkg[1]!, rest);
    if (target) {
      return workspace && target.family !== "other"
        ? { ...target, key: `${target.key}:ws:${workspace}`, workspace: [workspace, target.workspace].filter(Boolean).join("|") }
        : target;
    }
  }

  if (NODE_TEST_RE.test(clean)) return buildTestTarget(clean, tokens.slice(1), "node");
  if (NODE_CHECK_RE.test(clean)) return buildScopedToolTarget(clean, "typecheck", "node-check", tokens.slice(1));

  const python = clean.match(PYTHON_MODULE_TEST_RE);
  if (python) {
    const module = python[1]!.toLowerCase();
    return buildTestTarget(clean, tokens.slice(python[0].split(" ").length), module, module === "unittest" ? ["discover"] : []);
  }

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
  if (/^uv\s+run\s+pytest\b/.test(lower)) return buildTestTarget(clean, tokens.slice(3), "pytest");
  const runner = SUBCOMMAND_RUNNERS.find(([re]) => re.test(lower))?.[1];
  if (runner) return buildTestTarget(clean, tokens.slice(argStart), runner, ["test"]);
  if (["vitest", "jest", "mocha", "pytest", "phpunit"].includes(bin)) {
    return buildTestTarget(clean, tokens.slice(argStart), bin, bin === "vitest" ? ["run", "watch"] : []);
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
  // A test run that names no specific files stands for the whole run and is never dismissed.
  if (target?.family === "test" && !target.files?.some((file) => file !== ".")) return false;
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

/** Exact files always match; containment needs the same runner and one known to descend into `n`. */
function isTestTargetCovered(prev: VerificationTarget, next: VerificationTarget): boolean {
  if (!prev.files?.length || !next.files?.length) return false;
  const tool = prev.tool === next.tool ? next.tool ?? "" : "";
  const recursive = RECURSIVE_RUNNERS.has(tool) || (tool === "mocha" && next.recursive === true);
  const prefixFilters = tool === "vitest" || tool === "jest";
  return prev.files.every((p) => next.files!.some((n) => {
    if (p === n) return true;
    if (tool === "go-test") {
      return n === "..." || (n.endsWith("/...") && (p === n.slice(0, -4) || p.startsWith(n.slice(0, -3))));
    }
    if (recursive && p.startsWith(n.endsWith("/") ? n : `${n}/`)) return true;
    // A package script's runner is unknown, so only an explicit path prefix (`tests/`, `tests/gui-`) counts,
    // and it is not assumed to descend into subdirectories.
    const filters = prefixFilters || (tool === GENERIC_RUNNER && prev.workspace === next.workspace &&
      n.includes("/") && /[-_/]$/.test(n) && !p.slice(n.length).includes("/"));
    return filters && n.length >= 2 && !/\.[a-z0-9]{1,8}$/i.test(n) && /^[A-Za-z0-9_./-]+$/.test(n) && p.startsWith(n);
  }));
}

/** Distinct concrete runners never stand in for each other; a named script is cleared only by itself or `npm test`. */
function isRunnerCompatible(prev: VerificationTarget, next: VerificationTarget): boolean {
  if (prev.tool === next.tool) return true;
  if (prev.tool === GENERIC_RUNNER) return JS_RUNNERS.has(next.tool ?? "");
  if (next.tool !== GENERIC_RUNNER) return false;
  return JS_RUNNERS.has(prev.tool ?? "") || (next.isSuite === true && prev.tool?.startsWith("pkg:") === true);
}

function isUnsupportedLintProbeFailure(cmd: VerifiedCommandRecord, target: VerificationTarget): boolean {
  if (typeof cmd.exitCode !== "number" || cmd.exitCode === 0) return false;
  if (target.family !== "lint" || !target.tool || !target.files || target.files.length === 0) return false;
  return UNSUPPORTED_LINT_OUTPUT_RE.test(commandOutputExcerpt(cmd));
}

function unsupportedLintProbeCovered(prev: VerificationTarget, next: VerificationTarget, excerpt: string): boolean {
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
  if (!(prev.modifiers ?? []).every((modifier) => next.modifiers?.includes(modifier))) return false;
  if (prev.key.startsWith("truncated:")) {
    return next.isSuite === true && prev.tool !== undefined && prev.tool === next.tool;
  }
  if (next.family === "test") {
    if (!isRunnerCompatible(prev, next)) return false;
    if (next.isSuite) return true;
    // Includes env-carrier keys (`verify:test:filtered:`), which name no tool.
    return !next.key.includes(":filtered:") && isTestTargetCovered(prev, next);
  }
  if ((next.family === "typecheck" || next.family === "lint") && prev.tool === next.tool) {
    if (next.isSuite && (prev.isSuite || (prev.files && prev.files.length > 0))) return true;
    return isSubset(prev.files, next.files);
  }
  return false;
}

const FULL_VERIFIED_COMMANDS = Symbol("aom.fullVerifiedCommands");
type HiddenVerificationCommands = { [FULL_VERIFIED_COMMANDS]?: VerifiedCommandRecord[] };

export function attachFullVerifiedCommands(verification: StructuredVerification, commands: VerifiedCommandRecord[]): StructuredVerification {
  Object.defineProperty(verification, FULL_VERIFIED_COMMANDS, { value: commands, enumerable: false, configurable: true, writable: true });
  return verification;
}

export function getFullVerifiedCommands(verification: StructuredVerification | undefined): VerifiedCommandRecord[] {
  if (!verification) return [];
  const hidden = (verification as StructuredVerification & HiddenVerificationCommands)[FULL_VERIFIED_COMMANDS];
  const commands = Array.isArray(hidden) ? hidden : (verification.verifiedCommands ?? []);
  // A truncated pass without a digest has no identity and is not evidence.
  return commands.filter((c) => !(c.exitCode === 0 && isTruncated(c) && !hashOf(c)));
}

export function summarizeExitEvidence(cmds: VerifiedCommandRecord[], allowRerunRecovery: boolean): ExitEvidenceSummary {
  const exitCodes = cmds.map((c) => c.exitCode).filter((c): c is number => typeof c === "number");
  const complete = cmds.length > 0 && exitCodes.length === cmds.length;
  const partial = exitCodes.length > 0 && exitCodes.length < cmds.length;

  const verificationCmds = cmds.filter((c) => isTruncated(c) || !isReadOnlyInspectionCommand(c.command));
  const callIdExits = new Map<string, Set<number>>();
  let hasCallIdConflict = false;
  let anyRawFailure = false;
  let rawFailures = 0;

  const passingFamilies = new Set<VerificationTarget["family"]>();
  for (const c of verificationCmds) {
    if (c.exitCode !== 0) continue;
    const { family } = recordedTarget(c);
    if (family !== "other") passingFamilies.add(family);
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
    // A truncated pass clears only the identical command; without a digest it proves nothing.
    if (isTruncated(c) && c.exitCode === 0 && !hashOf(c)) continue;
    const target = recordedTarget(c);
    if (c.exitCode !== 0) {
      anyRawFailure = true;
      rawFailures++;
      if (allowRerunRecovery && !isTruncated(c) && target.family !== "other" && passingFamilies.has(target.family) &&
        isCliUsageProbeFailure(c, target, passingFamilies)) {
        ignoredUsageProbes++;
        continue;
      }
    }
    latestByKey.set(target.key, {
      exitCode: c.exitCode,
      target,
      ...(c.exitCode !== 0 && !isTruncated(c) && isUnsupportedLintProbeFailure(c, target)
        ? { unsupportedLintProbe: true, lintProbeExcerpt: commandOutputExcerpt(c) }
        : {}),
    });
    if (allowRerunRecovery && c.exitCode === 0 && !isTruncated(c) && target.family !== "other") {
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

export function compactVerifiedCommand(cmd: VerifiedCommandRecord): RecordedCommand {
  const extended = cmd as VerifiedCommandRecord & { outputExcerpt?: string; callID?: string };
  const out: RecordedCommand = {
    command: cmd.command,
    ...(cmd.exitCode !== undefined ? { exitCode: cmd.exitCode } : {}),
    ...(cmd.status !== undefined ? { status: cmd.status } : {}),
    ...(isTruncated(cmd) ? { commandTruncated: true } : {}),
    ...(hashOf(cmd) ? { commandHash: hashOf(cmd) } : {}),
    ...((cmd as RecordedCommand).truncatedTool ? { truncatedTool: (cmd as RecordedCommand).truncatedTool } : {}),
    ...((cmd as RecordedCommand).truncatedFamily ? { truncatedFamily: (cmd as RecordedCommand).truncatedFamily } : {}),
  };
  if (typeof cmd.exitCode === "number" && cmd.exitCode !== 0 && extended.outputExcerpt) {
    (out as VerifiedCommandRecord & { outputExcerpt?: string }).outputExcerpt = extended.outputExcerpt.slice(0, 200);
  }
  return out;
}
