import type { ExitEvidenceSummary } from "./structured-verification.js";
import type { StructuredVerification } from "./types.js";

const FAIL_LINE_RE = /^(?:FAIL|×|✗|FAILED)\s+(.+)$/i;
const PASSED_PATTERNS: RegExp[] = [/\b(\d+)\s+(?:passed|passing)\b/i, /\bpassed\s*[:=]\s*(\d+)\b/i];
const SKIPPED_PATTERNS: RegExp[] = [/\b(\d+)\s+skipped\b/i, /\bskipped\s*[:=]\s*(\d+)\b/i];
const KEY_VALUE_FAILED = String.raw`\b(?:failed|failing|failures|errors)\s*[:=]\s*(\d+)\b`;
// The one failure-count matcher. Non-overlapping, so every count on a line is added exactly once.
const ALL_FAILED_RE = new RegExp([
  String.raw`\b(\d+)\s+(?:tests?\s+)?(?:failed|failing|failures?|errors?|fails?\b(?!-|\s+closed\b))\b`,
  // Non-zero only: "0 ... the build failed" must not read as a clean count.
  String.raw`\b([1-9]\d*)\s+(?:(?!(?:pass|fail|error|skip))[a-z][\w-]*\s+){1,3}(?:failed|failing)\b`,
  // Looser endings: "3 tests for error handling" and "2 new error cases" are not failure counts.
  String.raw`\b([1-9]\d*)\s+(?:(?!(?:pass|fail|error|skip|(?:for|about|to|no|zero|covers?|covering|catch(?:es)?|handles?|verif(?:y|ies))\b))[a-z][\w-]*\s+){1,3}(?:fails?|failures?|errors?)\b(?!-|\s+(?:closed|handling|paths?|cases?|messages?|scenarios?|types?|codes?|branch(?:es)?|boundar(?:y|ies)|modes?|states?|tests?)\b)`,
  KEY_VALUE_FAILED,
].join("|"), "gi");
// The object of a completed repair ("Fixed 3 failing tests") is not a current failure count.
const REPAIRED_COUNT_RE =
  /(?<!\b(?:not|never)\s+)\b(?:fixed|resolved|repaired|corrected|addressed|removed|eliminated|cleared|cleaned\s+up)\**\s+\**(?:(?:the|all|these|those|both)\s+)*\d+\s+(?:(?:failing|failed|broken)\s+(?:(?!(?:and|but)\b)[a-z][\w-]*\s+){0,2}(?:tests?|checks?|specs?|assertions?|cases?|suites?)|(?:(?:unit|integration|test|type|lint|build)\s+){0,2}(?:failures?|errors?))\b/gi;
const KEY_VALUE_FAILED_RE = new RegExp(KEY_VALUE_FAILED, "gi");
// "retries on 500 errors" names a status code, unless the line also reads like a tool or run result.
const HTTP_STATUS_ERROR_RE = /\b(?:40\d|41[0-8]|42[1-689]|431|451|50[0-8]|51[01])\s+errors?\b/gi;
const COUNT_CONTEXT_RE =
  /\b(?:tsc|eslint|ruff|mypy|pyright|clippy|lint|typecheck|type-check|build|compil\w+|reports?|reported|found|produced|emitted|total|still|remain\w*|there\s+(?:are|were)|(?:finished|completed|ended)\s+with|\d+\s+(?:passed|passing|failed))\b/i;
/** "Passed: 5 Failed: 2" must not be read as "5 Failed". */
const KEY_VALUE_LINE_RE =
  /\b(?:passed|failed|failing|failures|errors|skipped|total)\s*[:=]\s*\d+[\s,|;]+(?:passed|failed|failing|failures|errors|skipped)\s*[:=]/i;
const RATIO = String.raw`\b(\d+)\**\s*(?:\/|(?:out\s+)?of\b)\s*\**(\d+)`;
const RATIO_RES: RegExp[] = [
  new RegExp(String.raw`${RATIO}\**\s+(?:(?!(?:pass|fail))[a-z][\w-]*\s+){0,3}pass(?:ed|es|ing)?\b`, "gi"),
  new RegExp(String.raw`\b(?:passed|passing|pass(?:es)?(?=\s*[:=]))\s*[:=]?\s*\**${RATIO}\b`, "gi"),
];

const HISTORICAL_RED_RE =
  /\bverified\s+red\b|(?:^|\|)\s*(?:#{1,6}\s*)?(?:(?:[-*]|\d+[.)])\s*)?red\s*:|\bintentional\s+failing[- ]test\s+(?:step|run|phase)\b|\b(?:failing|failed)\s+first\b|\bupdated\s+first\s+and\s+failed\b|\bpre[- ]?fix\b|\bfailed\s+before\b|\bpreviously\s+fail(?:ed|ing|ures?)\b|\bfail(?:ed|ing|ures?)\s+previously\b|\bfailed\s+(?:earlier|before)\b|\b(?:earlier|previous|prior|original|initial)\s+(?:fail(?:ure|ures|ed|ing)?|errors?|red|broken)\b|\b(?:earlier|previous|prior|original)\s+(?:bug|regression|test\s+failures?)\b[^\r\n]{0,64}\b(?:fixed|resolved|repaired|corrected|addressed)\b|\bno\s+longer\s+(?:failing|failed|broken|red)\b|\b(?:first|initial|previous|prior)\s+(?:test\s+)?run\s+failed\b|\breported\s+failure\b[^\r\n]{0,80}?\b(?:came|was)\s+from\b/i;
// Looser wording, never trusted on a line about the latest or current state.
const RED_RUN_RE = /\bred\b[^\r\n]{0,48}\b(?:first|phase|run|step|baseline|verification|proof)\b/i;
const WAS_FAILING_RE = /\b(?:was|were)\s+(?:\w+ly\s+|earlier\s+)?(?:failing|failed|broken|red)\b/i;
const EARLIER_RE = /\b(?:earlier|previously|initially|originally|pre[- ]?fix|before\s+(?:the\s+)?fix)\b/i;
const CURRENT_RE = /\b(?:latest|current(?:ly)?)\b/i;
const TDD_BASELINE_RE = /\bTDD\s+baseline\b/i;
// "before the fix" is historical only beside past-tense failure wording.
const BEFORE_CHANGE_RE =
  /\b(?:before|prior\s+to)\s+(?:(?:the|my|our|this|that)\s+)?(?:fix(?:es)?|implementation|changes?|patch(?:es)?|edits?|updates?|refactors?)\b|\bbefore\s+(?:i\s+|we\s+)?(?:implement(?:ed|ing)?|fix(?:ed|ing)?|edit(?:ed|ing)?|updat(?:ed|ing)?)\b/i;
const PAST_FAILURE_RE = /\b(?:failed|failures?|was|were|had|broke|errored|red)\b/i;
const FORWARD_LOOKING_RE = /\b(?:before|prior\s+to)\b[^.;,]{0,40}\b(?:can|could|will|would|should|may|might|must)\b/i;
const ACTIVE_FAILURE_RE =
  /\b(?:still|remains?|remaining|unresolved|unfixed|persists?|continues?\s+to\s+fail|currently\s+failing|not\s+(?:yet\s+)?(?:fixed|resolved))\b/i;
// A failure compared with the earlier state is still failing now, never historical RED.
const COMPARISON_RE = /\b(?:(?:same\s+)?as\s+before|also\s+failed\s+before|pre-?existing|unchanged)\b/i;
const FAILURE_CONTEXT_RE = /\b(?:fail(?:s|ed|ing|ures?)?|errors?|broken|red)\b/i;
const BACK_REFERENCE_RE =
  /^\W*(?:this|that|these|those|they|it|both|all|same|as\s+before|pre-?existing|unchanged|the(?:se)?\s+(?:failures?|errors?))\b/i;
const SCOPE_RE = /(?:\b(?:in|for|on|under|from|at)\s+(?:the\s+)?|\((?=[^\s()]+\)))([a-z_@./][\w@./-]*)/gi;
const NON_SCOPE_RE = /^(?:total|all|final|first|second|last|latest|initial|this|that)$/;
const TOOL_NAME_RE = /\b(?:tsc|eslint|ruff|mypy|clippy|build|lint|typecheck)\b/i;
const RESOLVED_RECAP_RE =
  /\b(?:fixed|resolved|repaired|corrected|addressed|now\s+(?:pass(?:es|ed|ing)?|green|ok))\b/i;
// A historical line that itself reports the later green outcome.
const SAME_LINE_REMEDIATION_RE =
  /\b(?:then|now|finally)\b[^\r\n]{0,60}?(?<!\d\s)\b(?:pass(?:ed|es|ing)?|green)\b|\b(?:re-?run|test\s+run)\s+exit(?:ed)?(?:\s+code)?\s+0\b|(?<!\d\s)\bpass(?:es|ed|ing)?\s+(?:now|after)\b/i;
const NEGATED_PASS_RE = /\b(?:not|never)\b[^.;,]{0,16}\b(?:pass|green)/i;

// Counts as historical only with remediation on the same line or a later green line.
const FIRST_RUN_AFTER_FIX_RE = /\bfirst\s+run\s+after\s+the\s+fix\b/i;
const EXIT_ZERO_RE = /\bexit(?:ed)?(?:\s+code)?\s+0\b/i;
const NEGATED_EXIT_RE =
  /\b(?:did\s+not|didn['’]?t|does\s+not|doesn['’]?t|never|not|non-?zero|failed\s+to)\b[^.;,]{0,24}\bexit/i;
const TEST_RUN_NAME_RE = /\b(?:tests?|specs?|vitest|jest|pytest|mocha)\b/i;
// Count-free prose ("one test still fails") that a passing tool run must not override.
const ACTIVE_PROSE_FAILURE_RES: RegExp[] = [
  /(?<!\bno\s)\b(?:tests?|checks?|build|typecheck|lint)\s+(?:is\s+|are\s+)?still\s+fail(?:s|ing)?\b(?!\s+closed\b)/i,
  /\bstill\s+fails\b(?!\s+closed\b)/i,
  /\b(?:and|but)\s+(?:one|two|three|\d+)\s+(?:of\s+them\s+)?(?:still\s+)?fails?\b/i,
  /\b(?:is|are)\s+(?:still\s+)?not\s+(?:yet\s+)?green\b/i,
  /\b(?:tests?|specs?|checks?|build|typecheck|lint)\s+(?:still\s+)?continues?\s+to\s+fail\b(?!\s+closed\b)/i,
  /(?<!\bno\s)\b(?:tests?|specs?|checks?)\s+(?:(?:is|are|was|were)\s+)?not\s+(?:yet\s+)?fixed\b/i,
];
// Claims that outweigh even a complete set of superseding tool reruns.
const UNRESOLVED_CLAIM_RES: RegExp[] = [
  ...ACTIVE_PROSE_FAILURE_RES,
  /\bstill\s+fail(?:s|ing)?\b(?!\s+closed\b)/i,
  /\b(?:remains?\s+(?:failing|broken|red)|currently\s+failing|unresolved|not\s+yet\s+green)\b/i,
  /\b(?:can(?:not|['’]t)|could\s+not|couldn['’]t)\s+(?:be\s+)?fix(?:ed)?\b/i,
];
const NEGATED_UNRESOLVED_RE = /\b(?:no|none|nothing|zero)\s+(?:(?:is|are|remains?)\s+)?unresolved\b/gi;
const EXPECTED_REJECTION_RE =
  /\b(?:invalid|expired|malformed|bad|unauthorized|missing)\s+[a-z0-9_-]+\s+still\s+fails\s+(?:validation|auth|authentication|verification|check|parsing)\b/gi;
const SUITE_NAME_RE =
  /\b(?:unit|integration|e2e|end-to-end|smoke|acceptance|api|ui|gui|frontend|backend|client|server|lint|typecheck)\b/gi;
const EARLY_RUN_RE = /\b(?:red|initial|first\s+run|run\s+1|before|pre-?fix)\b/i;
const LATE_RUN_RE = /\b(?:green|final|re-?run|run\s+[2-9]|after|post-?fix)\b/i;
// Label words that order runs or say nothing about which suite ran.
const NON_SUITE_WORDS_RE =
  /\b(?:(?:before|after)(?:\s+(?:the\s+)?fix)?|first\s+run|run(?:\s+\d+)?|re-?run|red|green|initial|final|pre-?fix|post-?fix|phase|step|full|suite|tests?|verification|results?|outcome|summary|status)\b/g;

function stripInlineMarkdown(line: string): string {
  return line.replace(/[*_`]/g, "");
}

function firstMatch(source: string, patterns: RegExp[]): number | undefined {
  for (const re of patterns) {
    const m = source.match(re);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function countPassed(line: string): number | undefined {
  return firstMatch(line, KEY_VALUE_LINE_RE.test(line) ? PASSED_PATTERNS.slice(1) : PASSED_PATTERNS);
}

function failureCounts(line: string): number[] {
  const re = KEY_VALUE_LINE_RE.test(line) ? KEY_VALUE_FAILED_RE : ALL_FAILED_RE;
  const unrepaired = line.replace(REPAIRED_COUNT_RE, "");
  const counted = COUNT_CONTEXT_RE.test(unrepaired) ? unrepaired : unrepaired.replace(HTTP_STATUS_ERROR_RE, "");
  return Array.from(counted.matchAll(re), (m) =>
    Number(m.slice(1).find((group) => group !== undefined)));
}

function countFailures(line: string): number | undefined {
  const counts = failureCounts(line);
  return counts.length > 0 ? counts.reduce((a, b) => a + b, 0) : undefined;
}

/** Rewrite "N/M passed" as explicit counts so M is never read as a pass count. */
function normalizeRatios(text: string): string {
  return text.split(/\r?\n/).map((line) => RATIO_RES.reduce((current, re) =>
    current.replace(re, (match, n: string, m: string) => {
      const missing = Number(m) - Number(n);
      if (missing < 0) return match;
      const skipped = firstMatch(line, SKIPPED_PATTERNS) ?? 0;
      const failed = countFailures(line) ?? 0;
      const accounted = missing === 0 || [skipped, failed, skipped + failed].includes(missing);
      return accounted ? `${n} passed` : `${n} passed, ${missing} failed`;
    }), line)).join("\n");
}

function findTestsSummaryLines(text: string): string[] {
  // Prefer dedicated "Tests ..." summary lines over "Test Files ..." / "Test Suites ..." (vitest/jest).
  return text
    .split(/\r?\n/)
    .filter((l) => /^\s*tests?\b/i.test(l) && !/^\s*test\s+(?:files?|suites?)\b/i.test(l) && /\b(?:passed|failed)\b/i.test(l));
}

function sumCounts(lines: string[], count: (line: string) => number | undefined): number | undefined {
  const values = lines.map(count).filter((value) => value !== undefined);
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) : undefined;
}

function collectFailingTests(text: string): string[] {
  const failingTests = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const name = rawLine.trim().match(FAIL_LINE_RE)?.[1]?.trim().slice(0, 200);
    if (name) failingTests.add(name);
  }
  return Array.from(failingTests);
}

function isActiveProseLine(rawLine: string): boolean {
  const claim = stripInlineMarkdown(rawLine).replace(EXPECTED_REJECTION_RE, "");
  return ACTIVE_PROSE_FAILURE_RES.some((re) => re.test(claim));
}

function hasActiveProseFailure(text: string): boolean {
  return text.split(/\r?\n/).some(isActiveProseLine);
}

function isTestExitZero(line: string): boolean {
  return EXIT_ZERO_RE.test(line) && !NEGATED_EXIT_RE.test(line) && TEST_RUN_NAME_RE.test(line);
}

function hasPassingSignal(text: string): boolean {
  return PASSED_PATTERNS.some((re) => re.test(text)) ||
    /\bGREEN\b[^\r\n]*\b(?:pass(?:ed|ing)?|ok|clean)\b/i.test(text) ||
    text.split(/\r?\n/).map(stripInlineMarkdown).some(isTestExitZero);
}

function isGreenEvidenceLine(line: string): boolean {
  if ((countFailures(line) ?? 0) > 0) return false;
  // Any count left is zero; a failure word outside those counts is not green.
  const uncounted = line.replace(REPAIRED_COUNT_RE, "").replace(ALL_FAILED_RE, "");
  if (/\b(?:failed|failing|failures?|errors?)\b/i.test(uncounted)) return false;
  return /\bGREEN\b/i.test(line) || isTestExitZero(line) || PASSED_PATTERNS.some((re) => re.test(line));
}

function hasFailedSuiteSummary(text: string): boolean {
  const suiteLines = text.split(/\r?\n/).filter(isSuiteSummaryLine);
  return (sumCounts(suiteLines, countFailures) ?? 0) > 0;
}

function isSuiteSummaryLine(line: string): boolean {
  return /^\s*test\s+(?:files?|suites?)\b/i.test(line);
}

function isFailureEvidenceLine(line: string): boolean {
  return FAIL_LINE_RE.test(line.trim()) || countFailures(line) !== undefined;
}

function hasMultipleFailureCounts(line: string): boolean {
  return failureCounts(line).filter((count) => count > 0).length > 1;
}

/** Comparison wording, plus the failure line above that it refers back to. */
function markComparisons(lines: string[]): boolean[] {
  const marked = lines.map(() => false);
  let previous = -1;
  lines.forEach((line, i) => {
    if (COMPARISON_RE.test(line)) {
      const above = previous !== -1 && countFailures(line) === undefined &&
        BACK_REFERENCE_RE.test(line) && isFailureEvidenceLine(lines[previous]!);
      if (above) marked[previous] = true;
      if (above || FAILURE_CONTEXT_RE.test(line)) marked[i] = true;
    }
    if (line.trim()) previous = i;
  });
  return marked;
}

function isHistoricalLine(line: string): boolean {
  if (FORWARD_LOOKING_RE.test(line)) return false;
  if (HISTORICAL_RED_RE.test(line) || (BEFORE_CHANGE_RE.test(line) && PAST_FAILURE_RE.test(line))) return true;
  if (CURRENT_RE.test(line)) return false;
  return RED_RUN_RE.test(line) || (WAS_FAILING_RE.test(line) && EARLIER_RE.test(line));
}

/** The normalized text before ":" or "|" on a markdown-stripped line. */
function lineLabel(line: string): string {
  const body = line.replace(/^[\s|#>]*(?:(?:[-+]|\d+[.)])\s+)?/, "");
  const label = body.match(/^([^:|]{1,60})[:|]/)?.[1]?.trim().toLowerCase() ?? "";
  const isCount = /^(?:passed|failed|skipped|errors?|total)$/.test(label) || /\d\s+(?:tests?\s+)?(?:passed|failed|errors?)\b/.test(label);
  return isCount ? "" : label;
}

function labelSuite(label: string): string {
  return label.replace(NON_SUITE_WORDS_RE, " ").replace(/\s+/g, " ").trim();
}

/** Suite names labelling a count line, e.g. "Unit:" or "Integration tests". */
function suiteNames(line: string): string {
  const label = line.split(/\b\d+\b/)[0] ?? "";
  return Array.from(new Set(label.toLowerCase().match(SUITE_NAME_RE) ?? [])).sort().join(",");
}

function suiteOf(line: string): string {
  return suiteNames(line) || labelSuite(lineLabel(line));
}

/** A named test failure, or the "Tests" summary directly under one; a tool's own count never qualifies. */
function isDetailLine(line: string, above: string): boolean {
  if (TOOL_NAME_RE.test(line) && (countFailures(line) ?? 0) > 0) return false;
  return FAIL_LINE_RE.test(line.trim()) || (/^\s*tests\b/i.test(line) && FAIL_LINE_RE.test(above.trim()));
}

/** Drop remediated failure evidence. Single pass over the lines; every lookahead is precomputed. */
function stripHistoricalRedEvidence(text: string): { text: string; remediatedOnLine: boolean } {
  const raw = text.split(/\r?\n/);
  const lines = raw.map(stripInlineMarkdown);
  const failure = raw.map(isFailureEvidenceLine);
  const compared = markComparisons(lines);
  const active = lines.map((line, i) =>
    compared[i] || ACTIVE_FAILURE_RE.test(line) || isActiveProseLine(raw[i]!) || hasMultipleFailureCounts(line));
  const suites = lines.map(suiteOf);
  // Nearest later green line that can remediate each line: its own suite's, or an unlabelled one.
  const nextGreen = new Array<number>(lines.length);
  const nextActiveFailure = new Array<number>(lines.length);
  const greens = new Map<string, number>();
  let anyGreen = -1;
  for (let i = lines.length - 1, blocked = lines.length; i >= 0; i--) {
    const suite = suites[i]!;
    const own = suite ? [greens.get(suite), greens.get("")].filter((g) => g !== undefined) : [];
    nextGreen[i] = suite ? (own.length > 0 ? Math.min(...own) : -1) : anyGreen;
    nextActiveFailure[i] = blocked;
    if (isGreenEvidenceLine(lines[i]!)) {
      greens.set(suite, i);
      anyGreen = i;
    }
    if (active[i] && failure[i]) blocked = i;
  }

  const remove = new Set<number>();
  let remediatedOnLine = false;
  for (let i = 0; i < lines.length; i++) {
    if (active[i] || remove.has(i)) continue;
    const line = lines[i]!;
    const historical = isHistoricalLine(line);
    if (!historical && !FIRST_RUN_AFTER_FIX_RE.test(line)) continue;
    const green = nextGreen[i]!;
    const resolved = RESOLVED_RECAP_RE.test(line);
    if (!historical && green === -1 && !resolved) continue;
    const selfRemediated = SAME_LINE_REMEDIATION_RE.test(line) && !NEGATED_PASS_RE.test(line) && !NEGATED_EXIT_RE.test(line);
    // A green line for another suite says nothing about this one.
    if (suites[i] && green === -1 && anyGreen !== -1 && !resolved && !selfRemediated) continue;
    if (green !== -1 && nextActiveFailure[i]! < green) continue;
    remove.add(i);
    remediatedOnLine ||= selfRemediated;
    for (let j = i + 1; j < green && failure[j] && !remove.has(j) && isDetailLine(lines[j]!, lines[j - 1]!); j++) remove.add(j);
  }
  if (remove.size === 0) return { text, remediatedOnLine };
  return { text: raw.filter((_, idx) => !remove.has(idx)).join("\n"), remediatedOnLine };
}

/** Same label, or explicit earlier and later run labels of the same suite. */
function sameRunLabel(failing: string, clean: string): boolean {
  return failing === clean ||
    (EARLY_RUN_RE.test(failing) && LATE_RUN_RE.test(clean) && labelSuite(failing) === labelSuite(clean));
}

/** The "in/for/on <name>" or "(name)" scopes trailing a count; durations such as "in 2s" are not scopes. */
function trailingScope(line: string): string {
  const tail = line.slice(line.search(/\b(?:passed|passing|failed|failing|failures?|errors?)\b/i));
  return Array.from(tail.matchAll(SCOPE_RE), (m) => m[1]!.toLowerCase().replace(/\.+$/, ""))
    .filter((name) => !NON_SCOPE_RE.test(name)).join(",");
}

/** A remediated chronological recap ends in an explicit clean run; earlier counts are superseded. */
function findFinalCleanRun(text: string): string | undefined {
  const lines = text.split(/\r?\n/).map(stripInlineMarkdown);
  if (lines.some((line) => ACTIVE_FAILURE_RE.test(line)) || markComparisons(lines).includes(true)) return undefined;
  const counted = lines.flatMap((line, index) =>
    countPassed(line) !== undefined || countFailures(line) !== undefined ? [{ line, index }] : []);
  const last = counted[counted.length - 1];
  if (counted.length < 2 || !last || countFailures(last.line) !== 0 || !countPassed(last.line)) return undefined;
  const failing = counted.filter(({ line }) => (countFailures(line) ?? 0) > 0);
  const suite = suiteNames(last.line);
  const label = lineLabel(last.line);
  if (failing.some(({ line }) => !sameRunLabel(lineLabel(line), label) || trailingScope(line) !== trailingScope(last.line) ||
    (suite && (suiteNames(line) || suite) !== suite))) return undefined;
  // Without remediation wording, an earlier failing suite is not assumed to be an earlier run.
  const from = failing[failing.length - 1]?.index ?? 0;
  return lines.slice(from, last.index + 1).some((line) => RESOLVED_RECAP_RE.test(line)) ? last.line : undefined;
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
  const failingTests = collectFailingTests(text);
  const suiteFailed = hasFailedSuiteSummary(text);
  const activeProse = hasActiveProseFailure(text);
  const finalRun = summaryLines.length === 0 && failingTests.length === 0 && !suiteFailed && !activeProse
    ? findFinalCleanRun(text)
    : undefined;
  // "Tests" summary lines only guard the pass totals against double counting.
  const totals = (count: (line: string) => number | undefined) => summaryLines.length > 0
    ? sumCounts(summaryLines, count)
    : (finalRun ?? text).split(/\r?\n/).map(count).find((value) => value !== undefined);
  const passed = totals(countPassed);
  const skipped = totals((line) => firstMatch(line, SKIPPED_PATTERNS));
  // Failures are counted on every line; suite totals would repeat the "Tests" failures.
  const failureLines = (finalRun ?? text).split(/\r?\n/)
    .filter((line) => summaryLines.length === 0 || !isSuiteSummaryLine(line));
  const failed = sumCounts(failureLines, countFailures);

  if (passed === undefined && failed === undefined && skipped === undefined && failingTests.length === 0 && !suiteFailed && !activeProse) {
    return undefined;
  }

  const ok = activeProse ? false : resolveVerificationOk(failed, failingTests, passed, suiteFailed);
  return {
    ...(ok !== undefined ? { ok } : {}),
    ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(skipped !== undefined ? { skipped } : {}),
    failingTests: failingTests.slice(0, 30),
  };
}

export function parseVerifierSummary(text: string): StructuredVerification | undefined {
  const source = normalizeRatios(text);
  const stripped = stripHistoricalRedEvidence(source).text;
  return parseVerifierSummaryText(stripped !== source && hasPassingSignal(stripped) ? stripped : source);
}

function claimsUnresolvedFailure(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const claim = stripInlineMarkdown(line).replace(EXPECTED_REJECTION_RE, "").replace(NEGATED_UNRESOLVED_RE, "");
    return UNRESOLVED_CLAIM_RES.some((re) => re.test(claim));
  });
}

/** Runner-shaped results ("Tests 2 failed", "FAIL x") are reports, not narrated recaps. */
function reportsFailedRun(text: string): boolean {
  const source = stripHistoricalRedEvidence(normalizeRatios(text)).text;
  return collectFailingTests(source).length > 0 || hasFailedSuiteSummary(source) ||
    findTestsSummaryLines(source).some((line) => (countFailures(line) ?? 0) > 0);
}

/** Positive past or pre-fix framing, with nothing saying the failure is still there. */
function isFailureRecap(line: string): boolean {
  if (ACTIVE_FAILURE_RE.test(line) || COMPARISON_RE.test(line) || FORWARD_LOOKING_RE.test(line)) return false;
  if (HISTORICAL_RED_RE.test(line) || (BEFORE_CHANGE_RE.test(line) && PAST_FAILURE_RE.test(line))) return true;
  if (CURRENT_RE.test(line)) return false;
  return RED_RUN_RE.test(line) || WAS_FAILING_RE.test(line) || EARLIER_RE.test(line) || TDD_BASELINE_RE.test(line);
}

function narratesOnlyPastFailures(text: string): boolean {
  return normalizeRatios(text).split(/\r?\n/).map(stripInlineMarkdown)
    .every((line) => (countFailures(line) ?? 0) === 0 || isFailureRecap(line));
}

type TextVerdict = { verification: StructuredVerification | undefined; historicalOverride: boolean };

/** Complete exit evidence with superseded test failures outranks failure counts only when every one is a recap. */
export function resolveTextVerification(text: string, summary: ExitEvidenceSummary): TextVerdict {
  const verdict = reconcileHistoricalLines(text, summary);
  const superseded = summary.complete && summary.hasVerificationCommand && !summary.anyFailed &&
    summary.intermediateFailures > 0 && summary.passingFamilies.includes("test");
  if (!superseded || verdict.verification?.ok !== false || claimsUnresolvedFailure(text) || reportsFailedRun(text) ||
    !narratesOnlyPastFailures(text)) {
    return verdict;
  }
  const { failed: _superseded, ...rest } = verdict.verification;
  return { verification: { ...rest, ok: true }, historicalOverride: true };
}

/** Reconcile the prose verdict with tool evidence before historical failures may be discounted. */
function reconcileHistoricalLines(text: string, summary: ExitEvidenceSummary): TextVerdict {
  const source = normalizeRatios(text);
  const stripped = stripHistoricalRedEvidence(source);
  const full = parseVerifierSummaryText(source);
  const keep = (verification: StructuredVerification | undefined) => ({ verification, historicalOverride: false });
  if (stripped.text === source) return keep(full);
  const candidate = parseVerifierSummaryText(stripped.text);
  const passing = hasPassingSignal(stripped.text);
  if (full?.ok !== false) return keep(passing ? candidate : full);
  if (!summary.passingFamilies.includes("test") || candidate?.ok === false) return keep(full);
  const remediated = candidate?.ok === true || stripped.remediatedOnLine ||
    (summary.intermediateFailures > 0 && !hasActiveProseFailure(stripped.text));
  if (remediated && summary.complete && summary.hasVerificationCommand) {
    return { verification: candidate, historicalOverride: true };
  }
  return keep(passing ? candidate : full);
}
