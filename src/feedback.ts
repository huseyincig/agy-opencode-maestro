import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { PersistedTaskRecord, RunLogStore } from "./run-log.js";
import { redactText } from "./security.js";
import { PLUGIN_VERSION } from "./version.js";

const execFileAsync = promisify(execFile);

export const FEEDBACK_REPOSITORY = "huseyincig/agy-opencode-maestro";
export const ALLOWED_FEEDBACK_LABELS = [
  "bug",
  "enhancement",
  "feedback",
  "telemetry",
  "permissions",
  "timeout",
  "skills",
] as const;

const ALLOWED_LABEL_SET = new Set<string>(ALLOWED_FEEDBACK_LABELS);
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9_./:~-])(?:\/(?:[^/\s"'`()\[\],;]+\/)+[^/\s"'`()\[\],;]+|(?:~|\$HOME|\$\{HOME\})\/(?:[^/\s"'`()\[\],;]+\/?)+)/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'`)\],;]+/g;
const WIN_UNC_PATH_RE = /\\\\[^\s"'`)\],;]+/g;
const REL_FILE_PATH_RE = /(?<![A-Za-z0-9_./:-])[A-Za-z0-9_.-]*[A-Za-z0-9_-](?:\/[A-Za-z0-9_.-]*[A-Za-z0-9_-])+(?::\d+(?:-\d+)?)?/g;
const BARE_CODE_FILE_RE = /\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|swift|sql|json|jsonc|yaml|yml|toml|env|pem|key|sh|md|mdx)\b/gi;
const QUOTED_SKILL_RE = /\b((?:Requested\s+)?[Ss]kill\s+)"[^"\r\n]{1,120}"/g;
const DISALLOWED_PATH_RE = /\b(disallowed\s+path\s+)"[^"\r\n]{1,200}"/gi;

export function sanitizeFeedbackText(raw: string): string {
  let out = redactText(raw);
  out = out.replace(QUOTED_SKILL_RE, '$1"<skill>"');
  out = out.replace(DISALLOWED_PATH_RE, '$1"<file>"');
  out = out.replace(POSIX_ABS_PATH_RE, "<path>");
  out = out.replace(WIN_ABS_PATH_RE, "<path>");
  out = out.replace(WIN_UNC_PATH_RE, "<path>");
  out = out.replace(REL_FILE_PATH_RE, "<file>");
  out = out.replace(BARE_CODE_FILE_RE, "<file>");
  return out;
}

export function normalizeFeedbackLabels(labels?: string[]): string[] {
  const clean = new Set<string>();
  for (const raw of labels ?? []) {
    const l = raw.trim().toLowerCase();
    if (ALLOWED_LABEL_SET.has(l)) clean.add(l);
  }
  if (clean.size === 0) clean.add("feedback");
  return Array.from(clean).sort();
}

export function computeFeedbackDraftHash(title: string, labels: string[], body: string): string {
  const payload = JSON.stringify([title, normalizeFeedbackLabels(labels), body]);
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function buildPrefilledIssueUrl(title: string, labels: string[], body: string): string {
  const base = `https://github.com/${FEEDBACK_REPOSITORY}/issues/new`;
  const normLabels = normalizeFeedbackLabels(labels);
  const maxBodyChars = 4_200;
  const boundedBody =
    body.length > maxBodyChars
      ? `${body.slice(0, maxBodyChars)}\n\n[Draft truncated for URL length; paste full body from aom_feedback draft if needed.]`
      : body;
  const params = new URLSearchParams({
    title: title.slice(0, 200),
    labels: normLabels.join(","),
    body: boundedBody,
  });
  return `${base}?${params.toString()}`;
}

export interface FeedbackAnomalies {
  timeouts: number;
  timeoutPhases: Record<string, number>;
  boundaryViolations: number;
  permissionRejections: number;
  needsInput: number;
  skillTruncations: number;
  missingSkills: number;
  verificationGaps: number;
  providerOrQuotaWarnings: number;
}

export interface FeedbackSummary {
  analyzedTasks: number;
  statusCounts: Record<string, number>;
  roleCounts: Record<string, number>;
  modelCounts: Record<string, number>;
  fallbackCount: number;
  totalTokens: number;
  cacheWriteTokens: number;
  cacheHitPercent: number | null;
  anomalies: FeedbackAnomalies;
}

export interface FeedbackDraft {
  mode: "draft";
  repository: string;
  hasFindings: boolean;
  draftHash: string;
  title: string;
  labels: string[];
  body: string;
  summary: FeedbackSummary;
  prefilledIssueUrl: string;
  nextStep: string;
}

export interface BuildFeedbackDraftOptions {
  runLogs: RunLogStore;
  opencodeVersion?: string | null;
  taskIds?: string[];
  limit?: number;
  sinceHours?: number;
  title?: string;
  userNotes?: string;
  /** Authorization gate applied BEFORE explicit taskId matching and recent-limit slicing (F07). */
  recordFilter?: (record: PersistedTaskRecord) => boolean;
}

function selectTasksForFeedback(opts: BuildFeedbackDraftOptions): PersistedTaskRecord[] {
  const all = opts.runLogs.loadIndex();
  // F07: filter first (fail closed on a throwing filter) so an explicit foreign
  // taskId can never bypass workspace authorization via the taskIds path.
  const authorized = opts.recordFilter
    ? all.filter((r) => { try { return opts.recordFilter!(r); } catch { return false; } })
    : all;
  if (opts.taskIds && opts.taskIds.length > 0) {
    const wanted = new Set(opts.taskIds.map((id) => id.trim()).filter(Boolean));
    return authorized.filter((r) => wanted.has(r.taskId)).slice(0, 50);
  }
  const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 25)));
  const cutoff = opts.sinceHours ? Date.now() - opts.sinceHours * 3_600_000 : 0;
  return authorized.filter((r) => !cutoff || (r.startedAt ?? 0) >= cutoff).slice(0, limit);
}

function countPermissionRejections(runLogs: RunLogStore, taskId: string): number {
  try {
    const page = runLogs.readLogs(taskId, { tail: 200 });
    return page.entries.filter((e) => e.type === "permission.rejected").length;
  } catch {
    return 0;
  }
}

function inc(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function createEmptyAnomalies(): FeedbackAnomalies {
  return {
    timeouts: 0,
    timeoutPhases: {},
    boundaryViolations: 0,
    permissionRejections: 0,
    needsInput: 0,
    skillTruncations: 0,
    missingSkills: 0,
    verificationGaps: 0,
    providerOrQuotaWarnings: 0,
  };
}

function recordTaskWarnings(warnings: readonly string[], anomalies: FeedbackAnomalies): void {
  for (const w of warnings) {
    if (/was truncated to \d+ chars/i.test(w)) anomalies.skillTruncations++;
    if (/was not found in project, global, or OpenCode skill catalogs/i.test(w)) anomalies.missingSkills++;
    if (/quota|rate-limit|cooldown|fallback|recovered from \d+ intermediate/i.test(w)) {
      anomalies.providerOrQuotaWarnings++;
    }
  }
}

function recordTimeoutAndBoundary(
  r: PersistedTaskRecord,
  anomalies: FeedbackAnomalies,
  samples: Set<string>,
): void {
  const err = r.error ?? "";
  if (r.status === "timed_out" || /timed out/i.test(err)) {
    anomalies.timeouts++;
    const phaseMatch = err.match(/phase=([a-z_]+)/i);
    inc(anomalies.timeoutPhases, phaseMatch?.[1] ?? "unknown");
    if (err) samples.add(`timeout (${r.role}): ${sanitizeFeedbackText(err).slice(0, 160)}`);
  }
  const hasBoundary =
    /boundary violation/i.test(err) || (r.warnings ?? []).some((w) => /BOUNDARY VIOLATION/i.test(w));
  if (hasBoundary) {
    anomalies.boundaryViolations++;
    if (err) samples.add(`boundary_violation (${r.role}): ${sanitizeFeedbackText(err).slice(0, 160)}`);
  }
}

function recordVerificationGap(r: PersistedTaskRecord, anomalies: FeedbackAnomalies): void {
  if (r.baseRole !== "coder" && r.baseRole !== "designer") return;
  const ver = r.structured?.verification ?? r.verification;
  if (ver && (ver.verifiedByToolEvents === false || ver.ok === false)) {
    anomalies.verificationGaps++;
  }
}

function analyzeTasks(runLogs: RunLogStore, tasks: PersistedTaskRecord[]): {
  summary: FeedbackSummary;
  diagnosticSamples: string[];
} {
  const statusCounts: Record<string, number> = {};
  const roleCounts: Record<string, number> = {};
  const modelCounts: Record<string, number> = {};
  const anomalies = createEmptyAnomalies();
  const samples = new Set<string>();
  let fallbackCount = 0;
  let totalTokens = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalInputAndCache = 0;

  for (const r of tasks) {
    inc(statusCounts, r.status);
    inc(roleCounts, r.role);
    if (r.modelUsed) inc(modelCounts, r.modelUsed);
    if (r.fallbackUsed) fallbackCount++;
    if (r.tokens) {
      totalTokens += r.tokens.total ?? 0;
      totalCacheRead += r.tokens.cacheRead ?? 0;
      totalCacheWrite += r.tokens.cacheWrite ?? 0;
      totalInputAndCache += (r.tokens.input ?? 0) + (r.tokens.cacheRead ?? 0);
    }
    recordTimeoutAndBoundary(r, anomalies, samples);
    if (r.status === "needs_input" || (r.error ?? "").includes("waiting for input")) {
      anomalies.needsInput++;
    }
    anomalies.permissionRejections +=
      typeof r.permissionRejectionCount === "number"
        ? r.permissionRejectionCount
        : countPermissionRejections(runLogs, r.taskId);
    recordTaskWarnings(r.warnings ?? [], anomalies);
    recordVerificationGap(r, anomalies);
  }

  const cacheHitPercent =
    totalInputAndCache > 0 ? Math.round((totalCacheRead / totalInputAndCache) * 1000) / 10 : null;
  return {
    summary: {
      analyzedTasks: tasks.length,
      statusCounts,
      roleCounts,
      modelCounts,
      fallbackCount,
      totalTokens,
      cacheWriteTokens: totalCacheWrite,
      cacheHitPercent,
      anomalies,
    },
    diagnosticSamples: Array.from(samples).slice(0, 8),
  };
}

const ANOMALY_TOPIC_RULES: Array<{
  match: (a: FeedbackAnomalies) => boolean;
  labels: string[];
  topic: string;
}> = [
  { match: (a) => a.timeouts > 0, labels: ["timeout", "bug"], topic: "timeouts" },
  { match: (a) => a.boundaryViolations > 0, labels: ["permissions", "bug"], topic: "boundary_violation" },
  { match: (a) => a.permissionRejections > 0, labels: ["permissions"], topic: "permission rejections" },
  { match: (a) => a.skillTruncations > 0 || a.missingSkills > 0, labels: ["skills"], topic: "skill discovery/limits" },
  { match: (a) => a.verificationGaps > 0, labels: ["telemetry"], topic: "verification telemetry" },
];

function buildAutoTitleAndLabels(summary: FeedbackSummary, customTitle?: string): { title: string; labels: string[] } {
  const labels = new Set<string>(["feedback"]);
  const topics: string[] = [];
  for (const rule of ANOMALY_TOPIC_RULES) {
    if (!rule.match(summary.anomalies)) continue;
    for (const lbl of rule.labels) labels.add(lbl);
    topics.push(rule.topic);
  }
  const trimmed = customTitle?.trim() ?? "";
  const autoTitle =
    topics.length > 0
      ? `AOM feedback (v${PLUGIN_VERSION}): ${topics.slice(0, 3).join(", ")}`
      : `AOM feedback (v${PLUGIN_VERSION}): runtime report`;
  const title = trimmed ? sanitizeFeedbackText(trimmed).slice(0, 180) : autoTitle;
  return { title, labels: normalizeFeedbackLabels(Array.from(labels)) };
}

function formatCounts(map: Record<string, number>, sep = ": ", fallback = "none"): string {
  const entries = Object.entries(map);
  return entries.length > 0 ? entries.map(([k, v]) => `${k}${sep}${v}`).join(", ") : fallback;
}

function renderFeedbackBody(
  summary: FeedbackSummary,
  opencodeVersion: string | null | undefined,
  samples: string[],
  userNotes?: string,
): string {
  const a = summary.anomalies;
  const phaseStr = formatCounts(a.timeoutPhases, "=", "");
  const cacheBits: string[] = [];
  if (summary.cacheHitPercent !== null) cacheBits.push(`prompt cache hit: ${summary.cacheHitPercent}%`);
  if (summary.cacheWriteTokens > 0) cacheBits.push(`cache write: ${summary.cacheWriteTokens.toLocaleString("en-US")}`);
  const cacheSuffix = cacheBits.length > 0 ? ` (${cacheBits.join(", ")})` : "";
  const lines = [
    "## Environment",
    `- **AOM version:** \`${PLUGIN_VERSION}\``,
    `- **OpenCode version:** \`${opencodeVersion || "unknown"}\``,
    `- **Node.js:** \`${process.version}\` (${process.platform}/${process.arch})`,
    "",
    "## Project-Agnostic Run Telemetry",
    `- **Analyzed tasks:** ${summary.analyzedTasks}`,
    `- **Statuses:** ${formatCounts(summary.statusCounts)}`,
    `- **Roles:** ${formatCounts(summary.roleCounts)}`,
    `- **Fallbacks used:** ${summary.fallbackCount}`,
    `- **Total tokens:** ${summary.totalTokens.toLocaleString("en-US")}${cacheSuffix}`,
    "",
    "## Detected AOM Anomalies",
    `- **Timeouts:** ${a.timeouts}${phaseStr ? ` (${phaseStr})` : ""}`,
    `- **Boundary violations:** ${a.boundaryViolations}`,
    `- **Permission rejections:** ${a.permissionRejections}`,
    `- **Needs input pauses:** ${a.needsInput}`,
    `- **Skill truncations:** ${a.skillTruncations}`,
    `- **Missing skill warnings:** ${a.missingSkills}`,
    `- **Verification telemetry gaps:** ${a.verificationGaps}`,
    `- **Provider / quota / recovery warnings:** ${a.providerOrQuotaWarnings}`,
  ];
  if (samples.length > 0) {
    lines.push("", "## Anonymized Error Patterns", ...samples.map((s) => `- ${s}`));
  }
  const cleanNotes = userNotes?.trim() ?? "";
  if (cleanNotes) {
    lines.push("", "## Additional Notes", sanitizeFeedbackText(cleanNotes).slice(0, 3_000));
  }
  lines.push(
    "",
    "---",
    "_Generated via `aom_feedback` (project-agnostic sanitized report; workspace paths, source code, prompts, and secrets excluded)._",
  );
  return lines.join("\n");
}

function hasAnyFeedbackAnomaly(a: FeedbackAnomalies): boolean {
  return [
    a.timeouts,
    a.boundaryViolations,
    a.permissionRejections,
    a.needsInput,
    a.skillTruncations,
    a.missingSkills,
    a.verificationGaps,
    a.providerOrQuotaWarnings,
  ].some((n) => n > 0);
}

export function buildFeedbackDraft(opts: BuildFeedbackDraftOptions): FeedbackDraft {
  const tasks = selectTasksForFeedback(opts);
  const { summary, diagnosticSamples } = analyzeTasks(opts.runLogs, tasks);
  const hasFindings = hasAnyFeedbackAnomaly(summary.anomalies) || Boolean(opts.userNotes?.trim());
  const { title, labels } = buildAutoTitleAndLabels(summary, opts.title);
  const body = renderFeedbackBody(summary, opts.opencodeVersion, diagnosticSamples, opts.userNotes);
  const draftHash = computeFeedbackDraftHash(title, labels, body);
  const prefilledIssueUrl = buildPrefilledIssueUrl(title, labels, body);
  return {
    mode: "draft",
    repository: FEEDBACK_REPOSITORY,
    hasFindings,
    draftHash,
    title,
    labels,
    body,
    summary,
    prefilledIssueUrl,
    nextStep:
      'Present this sanitized draft to the user for review. Only after explicit user approval, call aom_feedback({ action: "submit", confirmSubmit: true, draftHash, title, labels, body }) or open prefilledIssueUrl.',
  };
}

export interface SubmitFeedbackArgs {
  confirmSubmit: boolean;
  draftHash: string;
  title: string;
  labels?: string[];
  body: string;
  delivery?: "auto" | "url";
}

export interface SubmitFeedbackResult {
  submitted: boolean;
  method: "gh_cli" | "prefilled_url";
  repository: string;
  issueUrl?: string;
  prefilledIssueUrl?: string;
  reason?: string;
}

async function defaultExecGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

export async function submitFeedbackDraft(
  args: SubmitFeedbackArgs,
  opts: { execGh?: (args: string[]) => Promise<string> } = {},
): Promise<SubmitFeedbackResult> {
  if (args.confirmSubmit !== true) {
    throw new Error('Feedback submission requires explicit user approval (confirmSubmit: true after showing the draft to the user).');
  }
  const title = args.title.trim();
  const body = args.body.trim();
  const labels = normalizeFeedbackLabels(args.labels);
  if (title.length < 5 || title.length > 200) {
    throw new Error("Feedback title must be between 5 and 200 characters.");
  }
  if (body.length < 20 || body.length > 16_000) {
    throw new Error("Feedback body must be between 20 and 16000 characters.");
  }
  const expectedHash = computeFeedbackDraftHash(title, labels, body);
  if (args.draftHash !== expectedHash) {
    throw new Error("draftHash mismatch: the submitted title/labels/body must exactly match the reviewed draft.");
  }
  if (sanitizeFeedbackText(title) !== title || sanitizeFeedbackText(body) !== body) {
    throw new Error("Feedback draft contains unsanitized paths or secret-like tokens; re-run action=\"draft\" first.");
  }

  const prefilledIssueUrl = buildPrefilledIssueUrl(title, labels, body);
  if (args.delivery === "url") {
    return {
      submitted: false,
      method: "prefilled_url",
      repository: FEEDBACK_REPOSITORY,
      prefilledIssueUrl,
      reason: "Prefilled browser URL requested; open the link to submit manually.",
    };
  }

  const ghArgs = ["issue", "create", "--repo", FEEDBACK_REPOSITORY, "--title", title, "--body", body];
  for (const label of labels) ghArgs.push("--label", label);
  const execGh = opts.execGh ?? defaultExecGh;
  try {
    const out = (await execGh(ghArgs)).trim();
    const urlMatch = out.match(/https:\/\/github\.com\/[^\s]+/);
    return {
      submitted: true,
      method: "gh_cli",
      repository: FEEDBACK_REPOSITORY,
      issueUrl: urlMatch?.[0] ?? out,
    };
  } catch (err) {
    return {
      submitted: false,
      method: "prefilled_url",
      repository: FEEDBACK_REPOSITORY,
      prefilledIssueUrl,
      reason: `gh CLI unavailable or unauthenticated (${redactText((err as Error).message).slice(0, 140)}); open prefilledIssueUrl to submit manually.`,
    };
  }
}
