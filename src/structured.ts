import { redactText } from "./security.js";
import {
  attachFullVerifiedCommands,
  compactVerifiedCommand,
  isReadOnlyInspectionCommand,
  summarizeExitEvidence,
  type ExitEvidenceSummary,
} from "./structured-verification.js";
import { resolveTextVerification } from "./structured-prose.js";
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

export { parseVerifierSummary } from "./structured-prose.js";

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

const REVIEW_ROLES = new Set<RoleName>(["architect", "sentinel", "vision"]);
const WORKER_ROLES = new Set<RoleName>(["coder", "designer"]);


const MODEL_POLICY_MARKERS = ["strict model policy", "no configured main/fallback model", "outside the user's authorized"];
const RATE_LIMIT_MARKERS = ["429", "rate limit", "too many requests", "quota", "cooldown", "capacity"];
const PERMISSION_MARKERS = [
  "permission", "denied", "outside allowed workspace", "allowagentpolicyescalation",
  "not allowed", "cannot be relaxed", "cannot modify",
];
const VALIDATION_MARKERS = ["does not support requested variant", "unknown role", "invalid ", "missing ", "requires "];
const PROVIDER_ERROR_MARKERS = ["500", "502", "503", "504", "econnrefused", "fetch failed", "provider", "opencode"];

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

function resolveWorkerOk(
  textVerification: StructuredVerification | undefined,
  summary: ExitEvidenceSummary,
  historicalOverride = false,
): boolean | undefined {
  if (summary.anyFailed) return false;
  const toolPass = summary.complete && summary.hasVerificationCommand;
  if (historicalOverride) return true;
  if (toolPass && textVerification?.ok === undefined) return true;
  return textVerification?.ok;
}

function selectBoundedVerifiedCommands(cmds: VerifiedCommandRecord[], limit = 30): VerifiedCommandRecord[] {
  const nonReadOnly = cmds.filter((c) =>
    Boolean((c as { commandTruncated?: boolean }).commandTruncated) || !isReadOnlyInspectionCommand(c.command));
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
  historicalOverride = false,
): StructuredVerification {
  const ok = resolveWorkerOk(textVerification, summary, historicalOverride);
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
  const cmds = verifiedCommands ?? [];
  const hasToolEvents = cmds.length > 0;

  // M18 + B15.3 + D044: Distinguish complete vs partial vs none exit-code tool evidence;
  // verifiedByToolEvents=true only when EVERY recorded command has an observed numeric exitCode.
  const summary = summarizeExitEvidence(cmds, text.trim().length > 0);
  const { verification, historicalOverride } = resolveTextVerification(text, summary);
  if (!verification && !historicalOverride && !hasToolEvents) return undefined;
  return { verification: buildVerification(verification, cmds, summary, hasToolEvents, historicalOverride) };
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
