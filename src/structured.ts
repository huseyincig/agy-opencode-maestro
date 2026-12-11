import { redactText } from "./security.js";
import type {
  ErrorCategory,
  RoleName,
  StructuredFinding,
  StructuredTaskOutput,
  StructuredVerification,
  TaskStatus,
  VerifiedCommandRecord,
} from "./types.js";

const NEEDS_INPUT_RE = /(?:^|\r?\n)\s*\[NEEDS_INPUT\]\s*:\s*([^\r\n]+)/i;
const TRIVIAL_NEEDS_INPUT_RE = /^(?:none|n\/?a|nothing|null|no|[-–—]+)[.!]?$/i;

function stripFencedCodeBlocks(text: string): string {
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!fenceChar) {
      const open = trimmed.match(/^(`{3,}|~{3,})/);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(trimmed)) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

export function extractNeedsInputQuestion(text: string): string | undefined {
  const unfenced = stripFencedCodeBlocks(text);
  const m = unfenced.trim().match(NEEDS_INPUT_RE);
  if (!m) return undefined;
  const q = redactText(m[1].trim());
  if (!q || TRIVIAL_NEEDS_INPUT_RE.test(q)) return undefined;
  return q.slice(0, 1000);
}

const SEVERITY_HEADER_RE = /^#{1,4}\s*(critical|high|important|medium|minor|low|info)\b/i;
const INLINE_FINDING_RE =
  /^\s*(?:[-*]|\d+[.)])\s*(?:\*\*)?(?:\[(critical|high|important|medium|minor|low|info)\](?:\*\*)?\s*[:\-–—]?|(critical|high|important|medium|minor|low|info)\b(?:\*\*)?\s*[:\-–—])\s*(.+)$/i;
const FILE_LINE_RE = /`?([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})(?::(\d+))`?/;
const FAIL_LINE_RE = /^(?:FAIL|×|✗|FAILED)\s+(.+)$/i;

const REVIEW_ROLES = new Set<RoleName>(["architect", "sentinel", "vision"]);
const WORKER_ROLES = new Set<RoleName>(["coder", "designer"]);

const PASSED_PATTERNS: RegExp[] = [
  /\b(\d+)\s+passed\b/i,
  /\bpassed\s*[:=]\s*(\d+)\b/i,
  /\b(\d+)\s*\/\s*\d+\s+(?:tests?\s+)?passed\b/i,
];
const FAILED_PATTERNS: RegExp[] = [
  /\b(\d+)\s+failed\b/i,
  /\bfailed\s*[:=]\s*(\d+)\b/i,
  /\b(\d+)\s+errors?\b/i,
];
const SKIPPED_PATTERNS: RegExp[] = [
  /\b(\d+)\s+skipped\b/i,
  /\bskipped\s*[:=]\s*(\d+)\b/i,
];

const MODEL_POLICY_MARKERS = [
  "strict model policy",
  "no configured main/fallback model",
  "outside the user's authorized",
];
const RATE_LIMIT_MARKERS = ["429", "rate limit", "too many requests", "quota", "cooldown", "capacity"];
const PERMISSION_MARKERS = [
  "permission",
  "denied",
  "outside allowed workspace",
  "allowagentpolicyescalation",
  "not allowed",
  "cannot be relaxed",
  "cannot modify",
];
const VALIDATION_MARKERS = [
  "does not support requested variant",
  "unknown role",
  "invalid ",
  "missing ",
  "requires ",
];
const PROVIDER_ERROR_MARKERS = [
  "500",
  "502",
  "503",
  "504",
  "econnrefused",
  "fetch failed",
  "provider",
  "opencode",
];

function normalizeSeverity(raw: string): StructuredFinding["severity"] {
  const s = raw.toLowerCase();
  if (s === "critical" || s === "high") return "critical";
  if (s === "important" || s === "medium") return "important";
  if (s === "minor" || s === "low") return "minor";
  return "info";
}

function buildFinding(severity: StructuredFinding["severity"], message: string): StructuredFinding {
  const loc = message.match(FILE_LINE_RE);
  return {
    severity,
    ...(loc?.[1] ? { file: loc[1] } : {}),
    ...(loc?.[2] ? { line: Number(loc[2]) } : {}),
    message,
  };
}

export function parseReviewerFindings(text: string): StructuredFinding[] {
  const findings: StructuredFinding[] = [];
  let sectionSeverity: StructuredFinding["severity"] | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const headerMatch = line.match(SEVERITY_HEADER_RE);
    if (headerMatch) {
      sectionSeverity = normalizeSeverity(headerMatch[1]);
      continue;
    }
    // D045: Any non-severity Markdown heading resets active section severity so later summary/recommendation bullets do not inherit it.
    if (/^#{1,6}\s+/.test(line)) {
      sectionSeverity = null;
      continue;
    }

    const inlineMatch = line.match(INLINE_FINDING_RE);
    if (inlineMatch) {
      // Group 1 captures bracketed severities, group 2 bare severities, group 3 the message.
      const severity = normalizeSeverity(inlineMatch[1] ?? inlineMatch[2]);
      findings.push(buildFinding(severity, inlineMatch[3].trim()));
      continue;
    }

    if (sectionSeverity && /^(?:[-*]|\d+[.)])\s+/.test(line)) {
      const message = line.replace(/^(?:[-*]|\d+[.)])\s+/, "").trim();
      if (message.length < 4) continue;
      findings.push(buildFinding(sectionSeverity, message));
    }
  }

  return findings.slice(0, 50);
}

function findTestsSummaryLines(text: string): string[] {
  // Prefer dedicated "Tests ..." summary lines over "Test Files ..." / "Test Suites ..." (vitest/jest).
  return text
    .split(/\r?\n/)
    .filter((l) => /^\s*tests?\b/i.test(l) && !/^\s*test\s+(?:files?|suites?)\b/i.test(l) && /\b(?:passed|failed)\b/i.test(l));
}

function firstMatch(source: string, patterns: RegExp[]): number | undefined {
  for (const re of patterns) {
    const m = source.match(re);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function aggregateSummaryCounts(lines: string[], patterns: RegExp[]): number | undefined {
  let total = 0;
  let found = false;
  for (const line of lines) {
    const value = firstMatch(line, patterns);
    if (value !== undefined) {
      total += value;
      found = true;
    }
  }
  return found ? total : undefined;
}

function collectFailingTests(text: string): string[] {
  const failingTests: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const failLine = line.match(FAIL_LINE_RE);
    if (!failLine || !failLine[1]) continue;
    const name = failLine[1].trim().slice(0, 200);
    if (name && !seen.has(name)) {
      seen.add(name);
      failingTests.push(name);
    }
  }
  return failingTests;
}

function hasFailedSuiteSummary(text: string): boolean {
  const suiteLines = text
    .split(/\r?\n/)
    .filter((l) => /^\s*test\s+(?:files?|suites?)\b/i.test(l) && /\b(?:failed|errors?)\b/i.test(l));
  const suiteFailed = aggregateSummaryCounts(suiteLines, FAILED_PATTERNS);
  return typeof suiteFailed === "number" && suiteFailed > 0;
}

function resolveVerificationOk(
  failed: number | undefined,
  failingTests: string[],
  passed: number | undefined,
  suiteFailed: boolean,
): boolean | undefined {
  // F20: Explicit named failing tests or suite/file-level failures contradict a passing test count.
  if (failingTests.length > 0 || suiteFailed) return false;
  if (typeof failed === "number") return failed === 0;
  if (typeof passed === "number" && passed > 0) return true;
  return undefined;
}

export function parseVerifierSummary(text: string): StructuredVerification | undefined {
  const summaryLines = findTestsSummaryLines(text);
  const sources = summaryLines.length > 0 ? summaryLines : [text];
  const passed = aggregateSummaryCounts(sources, PASSED_PATTERNS);
  const failed = aggregateSummaryCounts(sources, FAILED_PATTERNS);
  const skipped = aggregateSummaryCounts(sources, SKIPPED_PATTERNS);
  const failingTests = collectFailingTests(text);
  const suiteFailed = hasFailedSuiteSummary(text);

  if (passed === undefined && failed === undefined && skipped === undefined && failingTests.length === 0 && !suiteFailed) {
    return undefined;
  }

  const ok = resolveVerificationOk(failed, failingTests, passed, suiteFailed);
  return {
    ...(ok !== undefined ? { ok } : {}),
    ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(skipped !== undefined ? { skipped } : {}),
    failingTests: failingTests.slice(0, 30),
  };
}

interface ExitEvidenceSummary {
  complete: boolean;
  evidence: "complete" | "partial" | "none";
  anyFailed: boolean;
  hasVerificationCommand: boolean;
}

const READ_ONLY_INSPECTION_CMD_RE = /^(?:rg\b|git\s+(?:status|diff|log|show|branch)\b|wc\s+-l\b)/i;

function isReadOnlyInspectionCommand(command: string): boolean {
  return READ_ONLY_INSPECTION_CMD_RE.test(command.trim());
}

function summarizeExitEvidence(cmds: VerifiedCommandRecord[], allowRerunRecovery: boolean): ExitEvidenceSummary {
  const exitCodes = cmds.map((c) => c.exitCode).filter((c): c is number => typeof c === "number");
  const complete = cmds.length > 0 && exitCodes.length === cmds.length;
  const partial = exitCodes.length > 0 && exitCodes.length < cmds.length;

  // Evaluate verification pass/fail only on actual verification commands (not read-only
  // inspection like `rg`, where exit 1 merely means "no matches"). On completed turns with
  // worker output (allowRerunRecovery=true), if the exact same verification command is re-run
  // in a later distinct call (TDD red -> fix -> green), use its latest observed exit code.
  const verificationCmds = cmds.filter((c) => !isReadOnlyInspectionCommand(c.command));
  const callIdExits = new Map<string, Set<number>>();
  let hasCallIdConflict = false;
  let anyRawFailure = false;
  const latestByNormCmd = new Map<string, number>();

  for (const c of verificationCmds) {
    if (typeof c.exitCode !== "number") continue;
    if (c.exitCode !== 0) anyRawFailure = true;
    const cid = (c as VerifiedCommandRecord & { callID?: string }).callID;
    if (cid) {
      const seen = callIdExits.get(cid) ?? new Set<number>();
      seen.add(c.exitCode);
      callIdExits.set(cid, seen);
      if (seen.size > 1) hasCallIdConflict = true;
    }
    const key = c.command.trim().replace(/\s+/g, " ");
    latestByNormCmd.set(key, c.exitCode);
  }

  const anyFailed = allowRerunRecovery
    ? hasCallIdConflict || Array.from(latestByNormCmd.values()).some((code) => code !== 0)
    : anyRawFailure;
  return {
    complete,
    evidence: complete ? "complete" : partial ? "partial" : "none",
    anyFailed,
    hasVerificationCommand: latestByNormCmd.size > 0,
  };
}

function resolveWorkerOk(
  textVerification: StructuredVerification | undefined,
  summary: ExitEvidenceSummary,
): boolean | undefined {
  if (summary.anyFailed) return false;
  if (summary.complete && summary.hasVerificationCommand && textVerification?.ok === undefined) return true;
  return textVerification?.ok;
}

function selectBoundedVerifiedCommands(cmds: VerifiedCommandRecord[], limit = 30): VerifiedCommandRecord[] {
  if (cmds.length <= limit) return cmds;
  const failures = cmds.filter((c) => typeof c.exitCode === "number" && c.exitCode !== 0);
  if (failures.length === 0) return cmds.slice(0, limit);
  if (failures.length >= limit) return failures.slice(0, limit);
  const retained = new Set(failures);
  const out: VerifiedCommandRecord[] = [];
  let nonFailureBudget = limit - failures.length;
  for (const c of cmds) {
    if (retained.has(c)) {
      out.push(c);
    } else if (nonFailureBudget > 0) {
      out.push(c);
      nonFailureBudget--;
    }
  }
  return out;
}

function buildVerification(
  textVerification: StructuredVerification | undefined,
  cmds: VerifiedCommandRecord[],
  summary: ExitEvidenceSummary,
  hasToolEvents: boolean,
): StructuredVerification {
  const ok = resolveWorkerOk(textVerification, summary);
  return {
    ...(ok !== undefined ? { ok } : {}),
    ...(textVerification?.passed !== undefined ? { passed: textVerification.passed } : {}),
    ...(textVerification?.failed !== undefined ? { failed: textVerification.failed } : {}),
    ...(textVerification?.skipped !== undefined ? { skipped: textVerification.skipped } : {}),
    failingTests: textVerification?.failingTests ?? [],
    verifiedByToolEvents: summary.complete,
    verificationEvidence: summary.evidence,
    ...(hasToolEvents ? { verifiedCommands: selectBoundedVerifiedCommands(cmds, 30) } : {}),
  };
}

function buildReviewerOutput(text: string): StructuredTaskOutput | undefined {
  if (!text.trim()) return undefined;
  const findings = parseReviewerFindings(text);
  return findings.length > 0 ? { findings } : undefined;
}

function buildWorkerOutput(
  text: string,
  verifiedCommands: VerifiedCommandRecord[] | undefined,
): StructuredTaskOutput | undefined {
  const textVerification = text.trim() ? parseVerifierSummary(text) : undefined;
  const cmds = verifiedCommands ?? [];
  const hasToolEvents = cmds.length > 0;
  if (!textVerification && !hasToolEvents) return undefined;

  // M18 + B15.3 + D044: Distinguish complete vs partial vs none exit-code tool evidence;
  // verifiedByToolEvents=true only when EVERY recorded command has an observed numeric exitCode.
  const summary = summarizeExitEvidence(cmds, text.trim().length > 0);
  return { verification: buildVerification(textVerification, cmds, summary, hasToolEvents) };
}

export function extractStructuredOutput(
  baseRole: RoleName,
  text: string,
  verifiedCommands?: VerifiedCommandRecord[],
): StructuredTaskOutput | undefined {
  if (REVIEW_ROLES.has(baseRole)) return buildReviewerOutput(text);
  if (WORKER_ROLES.has(baseRole)) return buildWorkerOutput(text, verifiedCommands);
  return undefined;
}

function includesAny(msg: string, markers: string[]): boolean {
  return markers.some((marker) => msg.includes(marker));
}

function classifyMessage(msg: string): ErrorCategory {
  if (includesAny(msg, MODEL_POLICY_MARKERS)) return "model_policy";
  if (includesAny(msg, RATE_LIMIT_MARKERS)) return "rate_limit";
  if (includesAny(msg, PERMISSION_MARKERS)) return "permission";
  if (includesAny(msg, VALIDATION_MARKERS)) return "validation";
  if (msg.includes("timed out") || msg.includes("timeout")) return "timeout";
  if (msg.includes("cancel") || msg.includes("interrupt")) return "cancelled";
  if (includesAny(msg, PROVIDER_ERROR_MARKERS)) return "provider_error";
  return "unknown";
}

export function classifyErrorCategory(opts: {
  status?: TaskStatus;
  error?: string;
  boundaryViolation?: boolean;
}): ErrorCategory {
  if (opts.boundaryViolation) return "boundary_violation";
  if (opts.status === "timed_out") return "timeout";
  if (opts.status === "cancelled") return "cancelled";
  const msg = (opts.error ?? "").toLowerCase();
  if (!msg) return "unknown";
  return classifyMessage(msg);
}
