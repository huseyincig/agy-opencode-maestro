import { redactText } from "./security.js";
import {
  attachFullVerifiedCommands,
  compactVerifiedCommand,
  isReadOnlyInspectionCommand,
  summarizeExitEvidence,
  type ExitEvidenceSummary,
} from "./structured-verification.js";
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

const HISTORICAL_RED_RE =
  /\bverified\s+red\b|\bred\b[^\r\n]{0,48}\b(?:first|phase|run|step|baseline|verification|proof)\b|\b(?:before|prior\s+to)\s+(?:the\s+)?(?:fix|implementation|change|patch|edit|refactor)\b|\bpre[- ]?fix\b|\bfailed\s+before\b|\bpreviously\s+fail(?:ed|ing|ures?)\b|\bfail(?:ed|ing|ures?)\s+previously\b|\bfailed\s+(?:earlier|before)\b|\b(?:earlier|previous|prior|original|initial)\s+(?:fail(?:ure|ures|ed|ing)?|errors?|red|broken)\b|\b(?:earlier|previous|prior|original)\s+(?:bug|regression|test\s+failures?)\b[^\r\n]{0,64}\b(?:fixed|resolved|repaired|corrected|addressed)\b|\b(?:was|were)\s+(?:previously\s+|earlier\s+|initially\s+|originally\s+)?(?:failing|failed|broken|red)\b|\bno\s+longer\s+(?:failing|failed|broken|red)\b/i;
const ACTIVE_FAILURE_RE =
  /\b(?:still|remains?|remaining|unresolved|unfixed|persists?|continues?\s+to\s+fail|currently\s+failing|not\s+(?:yet\s+)?(?:fixed|resolved))\b/i;
const RESOLVED_RECAP_RE =
  /\b(?:fixed|resolved|repaired|corrected|addressed|now\s+(?:pass(?:es|ed|ing)?|green|ok))\b/i;

function hasPassingSignal(text: string): boolean {
  return PASSED_PATTERNS.some((re) => re.test(text)) ||
    /\bGREEN\b[^\r\n]*\b(?:pass(?:ed|ing)?|ok|clean)\b/i.test(text);
}

function isGreenEvidenceLine(line: string): boolean {
  if (/\b(?:failed|failing|errors?)\b/i.test(line)) return false;
  return /\bGREEN\b/i.test(line) || PASSED_PATTERNS.some((re) => re.test(line));
}

function isFailureEvidenceLine(line: string): boolean {
  const trimmed = line.trim();
  return FAIL_LINE_RE.test(trimmed) || hasFailedSuiteSummary(line) ||
    FAILED_PATTERNS.some((re) => re.test(line));
}

function isHistoricalRedLine(line: string): boolean {
  return !ACTIVE_FAILURE_RE.test(line) && HISTORICAL_RED_RE.test(line);
}

function stripHistoricalRedEvidence(text: string): string {
  const lines = text.split(/\r?\n/);
  const activeLines = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (ACTIVE_FAILURE_RE.test(lines[i] ?? "")) activeLines.add(i);
  }
  const remove = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const markerLine = lines[i] ?? "";
    if (!isHistoricalRedLine(markerLine)) continue;
    const candidates = new Set<number>([i]);
    let green = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (isGreenEvidenceLine(lines[j] ?? "")) { green = j; break; }
    }
    if (green === -1) {
      if (RESOLVED_RECAP_RE.test(markerLine)) {
        for (let j = i - 1; j >= 0; j--) {
          if (remove.has(j) || !isFailureEvidenceLine(lines[j] ?? "")) break;
          candidates.add(j);
        }
      }
    } else {
      for (let j = i + 1; j < green; j++) {
        if (isFailureEvidenceLine(lines[j] ?? "")) candidates.add(j);
      }
      for (let j = i - 1; j >= 0; j--) {
        if (remove.has(j) || !isFailureEvidenceLine(lines[j] ?? "")) break;
        candidates.add(j);
      }
    }
    if (Array.from(candidates).some((idx) => activeLines.has(idx))) continue;
    for (const idx of candidates) remove.add(idx);
  }
  if (remove.size === 0) return text;
  return lines.filter((_, idx) => !remove.has(idx)).join("\n");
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

function parseVerifierSummaryText(text: string): StructuredVerification | undefined {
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

export function parseVerifierSummary(text: string): StructuredVerification | undefined {
  const stripped = stripHistoricalRedEvidence(text);
  const source = stripped !== text && hasPassingSignal(stripped) ? stripped : text;
  return parseVerifierSummaryText(source);
}

function resolveWorkerOk(
  textVerification: StructuredVerification | undefined,
  summary: ExitEvidenceSummary,
  historicalOnlyFailure = false,
  fullyStrippedHistoricalText = false,
): boolean | undefined {
  if (summary.anyFailed) return false;
  const toolPass = summary.complete && summary.hasVerificationCommand;
  if (toolPass && textVerification?.ok === false) {
    const testFamilyCovered = summary.passingFamilies.includes("test");
    if (historicalOnlyFailure && (summary.intermediateFailures > 0 || testFamilyCovered)) return true;
    if (fullyStrippedHistoricalText && summary.intermediateFailures > 0 && testFamilyCovered) return true;
  }
  if (toolPass && textVerification?.ok === undefined) return true;
  return textVerification?.ok;
}

function selectBoundedVerifiedCommands(cmds: VerifiedCommandRecord[], limit = 30): VerifiedCommandRecord[] {
  const nonReadOnly = cmds.filter((c) => !isReadOnlyInspectionCommand(c.command));
  const pool = nonReadOnly.length > 0 ? nonReadOnly : cmds;
  let selected: VerifiedCommandRecord[];
  if (pool.length <= limit) {
    selected = pool;
  } else {
    const failures = pool.filter((c) => typeof c.exitCode === "number" && c.exitCode !== 0);
    if (failures.length === 0) selected = pool.slice(0, limit);
    else if (failures.length >= limit) selected = failures.slice(0, limit);
    else {
      const retained = new Set(failures);
      selected = [];
      let nonFailureBudget = limit - failures.length;
      for (const c of pool) {
        if (retained.has(c)) selected.push(c);
        else if (nonFailureBudget > 0) {
          selected.push(c);
          nonFailureBudget--;
        }
      }
    }
  }
  return selected.map(compactVerifiedCommand);
}

function buildVerification(
  textVerification: StructuredVerification | undefined,
  cmds: VerifiedCommandRecord[],
  summary: ExitEvidenceSummary,
  hasToolEvents: boolean,
  historicalOnlyFailure = false,
  fullyStrippedHistoricalText = false,
): StructuredVerification {
  const ok = resolveWorkerOk(textVerification, summary, historicalOnlyFailure, fullyStrippedHistoricalText);
  return attachFullVerifiedCommands({
    ...(ok !== undefined ? { ok } : {}),
    ...(textVerification?.passed !== undefined ? { passed: textVerification.passed } : {}),
    ...(textVerification?.failed !== undefined ? { failed: textVerification.failed } : {}),
    ...(textVerification?.skipped !== undefined ? { skipped: textVerification.skipped } : {}),
    failingTests: textVerification?.failingTests ?? [],
    verifiedByToolEvents: summary.complete,
    verificationEvidence: summary.evidence,
    ...(summary.intermediateFailures > 0 ? { intermediateFailures: summary.intermediateFailures } : {}),
    ...(hasToolEvents ? { verifiedCommands: selectBoundedVerifiedCommands(cmds, 30) } : {}),
  }, cmds);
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
  const stripped = text.trim() ? stripHistoricalRedEvidence(text) : text;
  const historicalOnlyFailure =
    stripped !== text && parseVerifierSummaryText(stripped)?.ok === true;
  const fullyStrippedHistoricalText = text.trim().length > 0 && stripped.trim().length === 0;
  return {
    verification: buildVerification(
      textVerification, cmds, summary, hasToolEvents, historicalOnlyFailure, fullyStrippedHistoricalText,
    ),
  };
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
