import { truncateSummary } from "../run-log.js";
import { auditCoderDiff, auditWriterDiff, isCodeWriteRole, isWriteRole } from "../roles.js";
import { redactText } from "../security.js";
import { classifyErrorCategory, extractStructuredOutput } from "../structured.js";
import type { RoleName, StructuredTaskOutput, TaskStatus, TokenUsage, VerifiedCommandRecord } from "../types.js";
import type { PersistedTokenPresence, TokenField } from "../run-log-lock.js";
import { isShellToolName, isWriteToolName, parseExitCodeFromUnknown } from "./helpers.js";
import type { ManagedTask } from "./types.js";

export type { PersistedTokenPresence, TokenField } from "../run-log-lock.js";
export const TOKEN_FIELDS: readonly TokenField[] = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
/** Mutable presence tracker: fields reported as numbers on at least one assistant message. */
export type TokenPresenceTracker = Set<TokenField> | { reported: Set<TokenField> | TokenField[] };
export function createTokenPresenceTracker(): TokenPresenceTracker { return new Set<TokenField>(); }
export function buildTokenPresence(
  reported: ReadonlySet<TokenField> | readonly TokenField[] | TokenPresenceTracker,
): PersistedTokenPresence {
  const source = reported instanceof Set || Array.isArray(reported) ? reported : (reported as { reported: TokenField[] | Set<TokenField> }).reported;
  const reportedSet = source instanceof Set ? source : new Set<TokenField>(source);
  return { reported: TOKEN_FIELDS.filter((f) => reportedSet.has(f)), omitted: TOKEN_FIELDS.filter((f) => !reportedSet.has(f)) };
}
export function mergeTokenPresence(a: PersistedTokenPresence | undefined, b: PersistedTokenPresence | undefined): PersistedTokenPresence | undefined {
  if (!a) return b;
  if (!b) return a;
  return buildTokenPresence(new Set<TokenField>([...a.reported, ...b.reported]));
}
// ---------------------------------------------------------------------------
// Event payload helpers shared with the SSE turn tracker.
// ---------------------------------------------------------------------------
export function extractEventMessageId(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.assistantMessageID === "string") return payload.assistantMessageID;
  if (typeof payload.messageID === "string") return payload.messageID;
  return typeof payload.messageId === "string" ? payload.messageId : undefined;
}

const FAILED_TOOL_STATUSES: ReadonlySet<string> = new Set([
  "error", "failed", "rejected", "denied", "pending", "running", "aborted", "cancelled", "canceled",
]);

const SUCCEEDED_TOOL_STATUSES: ReadonlySet<string> = new Set(["completed", "succeeded", "success"]);

export function isToolEventFailed(
  type: string, payload: Record<string, unknown>, evStatus: string,
): boolean {
  if (type === "session.tool.failed") return true;
  if (payload.error || payload.isError === true || FAILED_TOOL_STATUSES.has(evStatus)) return true;
  // OpenCode v2.5 sets `executed: false` on host-executed tools even on `session.tool.success`
  // or `status: "completed"`; only treat `executed: false` as failed when status is ambiguous.
  if (payload.executed === false && type !== "session.tool.success" && !SUCCEEDED_TOOL_STATUSES.has(evStatus)) {
    return true;
  }
  return false;
}

const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set([
  "completed", "failed", "cancelled", "canceled", "ended", "stopped", "error",
  "success", "succeeded", "done", "timed_out",
]);

/** Applies a background job status frame; ignores empty/missing job identity or status. */
export function applyJobStatusUpdate(
  managed: ManagedTask, activeJobIds: Set<string>, payload: Record<string, unknown>,
): boolean {
  const jobObj = payload.info && typeof payload.info === "object" ? (payload.info as Record<string, unknown>) : payload;
  const jobId = String(jobObj.id ?? jobObj.jobID ?? "").trim();
  const jobStatus = String(jobObj.status ?? jobObj.state ?? "").trim().toLowerCase();
  if (!jobId || !jobStatus) return false;
  if (TERMINAL_JOB_STATUSES.has(jobStatus)) activeJobIds.delete(jobId);
  else activeJobIds.add(jobId);
  managed.activeBackgroundJobs = activeJobIds.size;
  return true;
}

const MAX_SHELL_OUTPUT_CHARS = 65_536;

export function extractShellOutput(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.output === "string") return payload.output.slice(0, MAX_SHELL_OUTPUT_CHARS);
  if (!Array.isArray(payload.content)) return undefined;
  let out = "";
  let count = 0;
  for (const part of payload.content) {
    if (!part || typeof part !== "object") continue;
    const text = (part as Record<string, unknown>).text;
    if (typeof text !== "string") continue;
    if (out.length < MAX_SHELL_OUTPUT_CHARS && count > 0) out += "\n";
    if (out.length < MAX_SHELL_OUTPUT_CHARS) {
      out += text.slice(0, MAX_SHELL_OUTPUT_CHARS - out.length);
    }
    count++;
  }
  return count > 0 ? out : undefined;
}

const READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read", "view_file", "glob", "grep", "list", "ls", "lsp", "webfetch", "websearch", "skill",
  "find_by_name", "grep_search", "list_dir",
]);

export function recordToolCount(t: ManagedTask, toolName: string): void {
  t.toolCounts ??= { read: 0, write: 0, shell: 0, other: 0 };
  const lower = toolName.trim().toLowerCase();
  if (READ_TOOL_NAMES.has(lower)) t.toolCounts.read++;
  else if (isWriteToolName(lower)) t.toolCounts.write++;
  else if (isShellToolName(lower)) t.toolCounts.shell++;
  else t.toolCounts.other++;
}

export function shellExitCode(payload: Record<string, unknown>): number | undefined {
  const meta = (payload.metadata && typeof payload.metadata === "object" ? payload.metadata : {}) as Record<string, unknown>;
  return (
    parseExitCodeFromUnknown(meta.exit) ??
    parseExitCodeFromUnknown(meta.exitCode) ??
    parseExitCodeFromUnknown(payload.exitCode)
  );
}

// ---------------------------------------------------------------------------
// Token / assistant metadata accumulation helpers (kept here so output.ts stays
// focused and under the module size bound).
// ---------------------------------------------------------------------------

export function toNumberOrZero(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

export function readCacheCounter(
  cache: Record<string, unknown>,
  tok: Record<string, unknown>,
  cacheKey: string,
  fallbackKey: string,
): number {
  const direct = cache[cacheKey];
  if (typeof direct === "number") return direct;
  return toNumberOrZero(tok[fallbackKey]);
}

export function accumulateMessageTokens(tokens: TokenUsage, rawTok: unknown, presence?: TokenPresenceTracker): void {
  if (!rawTok || typeof rawTok !== "object") return;
  const tok = rawTok as Record<string, unknown>;
  const cache = (tok.cache && typeof tok.cache === "object" ? tok.cache : {}) as Record<string, unknown>;
  if (presence) {
    const reported: Set<TokenField> | TokenField[] = presence instanceof Set ? presence : presence.reported;
    const add = (field: TokenField) => {
      if (reported instanceof Set) reported.add(field);
      else if (!reported.includes(field)) reported.push(field);
    };
    if (typeof tok.input === "number") add("input");
    if (typeof tok.output === "number") add("output");
    if (typeof tok.reasoning === "number") add("reasoning");
    if (typeof cache.read === "number" || typeof tok.cacheRead === "number") add("cacheRead");
    if (typeof cache.write === "number" || typeof tok.cacheWrite === "number") add("cacheWrite");
  }
  tokens.input += toNumberOrZero(tok.input);
  tokens.output += toNumberOrZero(tok.output);
  tokens.reasoning += toNumberOrZero(tok.reasoning);
  tokens.cacheRead += readCacheCounter(cache, tok, "read", "cacheRead");
  tokens.cacheWrite += readCacheCounter(cache, tok, "write", "cacheWrite");
}

export function readAssistantError(info: Record<string, unknown>): string | undefined {
  if (typeof info.error === "string") return info.error;
  if (info.error && typeof info.error === "object") return JSON.stringify(info.error);
  return undefined;
}

// ---------------------------------------------------------------------------
// Verified command identity / merging (F25)
// ---------------------------------------------------------------------------

type CommandWithCallId = VerifiedCommandRecord & { callID?: string };

function commandIdentity(record: CommandWithCallId, ordinal: number): string {
  const callId = typeof record.callID === "string" ? record.callID.trim() : "";
  if (callId) return `call:${callId}`;
  return `cmd:${record.command}#${record.exitCode ?? ""}#${ordinal}`;
}

/**
 * F25: Merge REST-extracted and SSE-observed verified commands by stable
 * invocation identity instead of letting a nonempty REST list discard SSE
 * evidence (or vice versa). Failed invocations are retained alongside later
 * successful ones.
 */
export function mergeVerifiedCommands(
  restCmds: VerifiedCommandRecord[] | undefined,
  sseCmds: VerifiedCommandRecord[] | undefined,
): VerifiedCommandRecord[] {
  const merged: VerifiedCommandRecord[] = [];
  const byKey = new Map<string, number>();
  const addAll = (records: VerifiedCommandRecord[] | undefined): void => {
    (records ?? []).forEach((record, ordinal) => {
      const key = commandIdentity(record as CommandWithCallId, ordinal);
      const existingIdx = byKey.get(key);
      if (existingIdx === undefined) {
        byKey.set(key, merged.length);
        merged.push(record);
        return;
      }
      const existing = merged[existingIdx];
      if (existing.exitCode === undefined && record.exitCode !== undefined) {
        merged[existingIdx] = { ...existing, ...record };
        return;
      }
      // N11: Preserve conflicting numeric exit codes for the same callID instead of letting
      // an earlier passing record mask a nonzero failure from the other transport.
      if (existing.exitCode !== undefined && record.exitCode !== undefined && existing.exitCode !== record.exitCode) {
        const conflictKey = `${key}#exit:${record.exitCode}`;
        if (!byKey.has(conflictKey)) {
          byKey.set(conflictKey, merged.length);
          merged.push(record);
        }
      }
    });
  };
  addAll(restCmds);
  addAll(sseCmds);
  return merged;
}

// ---------------------------------------------------------------------------
// Completed-turn evidence resolution (F06-turn / F25)
// ---------------------------------------------------------------------------

export interface TurnEvidenceInput {
  extractedSkills: string[];
  sseSkills: Iterable<string>;
  priorSkills?: ReadonlySet<string> | string[];
  extractedVerified: VerifiedCommandRecord[];
  sseVerified: VerifiedCommandRecord[];
  priorVerified?: VerifiedCommandRecord[];
  /** Number of files audited as changed during the current turn only. */
  currentTurnFileCount: number;
  warnings: string[];
}

export function resolveTurnEvidence(input: TurnEvidenceInput): {
  verifiedCommands: VerifiedCommandRecord[];
  skillsUsed: string[];
} {
  // F06-turn: prior-attempt skills remain accurate usage evidence for the task.
  const skillsUsed = Array.from(
    new Set([...(input.priorSkills ?? []), ...input.extractedSkills, ...input.sseSkills]),
  );
  const currentCommands = mergeVerifiedCommands(input.extractedVerified, input.sseVerified);
  const priorCommands = input.priorVerified ?? [];
  let verifiedCommands = currentCommands;
  if (priorCommands.length > 0) {
    if (input.currentTurnFileCount > 0) {
      // F06-turn: earlier commands predated the final edits, so they must not be
      // promoted as passing verification of the new file state.
      input.warnings.push(
        "Earlier-attempt verification commands were not credited because the final attempt made further file edits after they ran.",
      );
    } else {
      verifiedCommands = mergeVerifiedCommands(priorCommands, currentCommands);
    }
  }
  return { verifiedCommands, skillsUsed };
}

// ---------------------------------------------------------------------------
// Partial / interrupted turn evidence (F36-turn, F68-turn)
// ---------------------------------------------------------------------------

export interface PartialEvidenceSource {
  text: string;
  skillsUsed: string[];
  verifiedCommands: VerifiedCommandRecord[];
}

export interface PartialSummaryEvidence {
  summary: string;
  truncated: boolean;
  structured?: StructuredTaskOutput;
  skillsUsed: string[];
  verifiedCommands: VerifiedCommandRecord[];
}

const DANGLING_WORD_RE = /\b(?:a|an|the|is|are|was|were|to|of|in|on|for|with|and|or|but|by|from|as|at|that|which|this|these|those|not|be|has|have|had|can|will|should|would|could|ve|ile|için|bir|bu|şu)\s*$/i;
const FILE_LOCATOR_TAIL_RE = /[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?$/;

function isTruncatedPartialLine(line: string, hasPrecedingLines: boolean): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (((trimmed.match(/\*\*/g) ?? []).length % 2) === 1) return true;
  if (((trimmed.match(/`/g) ?? []).length % 2) === 1) return true;
  if ((trimmed.match(/\(/g) ?? []).length > (trimmed.match(/\)/g) ?? []).length) return true;
  if ((trimmed.match(/\[/g) ?? []).length > (trimmed.match(/\]/g) ?? []).length) return true;
  if (/[,/\\=+&|\-–—]$/.test(trimmed) || DANGLING_WORD_RE.test(trimmed)) return true;
  if (!hasPrecedingLines) return false;
  return !/[.!?`)\]'"…:;]$/.test(trimmed) && !FILE_LOCATOR_TAIL_RE.test(trimmed);
}

function stripIncompleteTrailingLine(text: string): string {
  if (!text || /\r?\n$/.test(text)) return text;
  const lastNl = text.lastIndexOf("\n");
  const lastLine = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  if (!isTruncatedPartialLine(lastLine, lastNl >= 0)) return text;
  return lastNl >= 0 ? text.slice(0, lastNl) : "";
}

export function buildPartialStructured(
  baseRole: RoleName,
  partialSummary: string,
  verifiedCommands: VerifiedCommandRecord[],
): StructuredTaskOutput | undefined {
  if (!partialSummary.trim() && verifiedCommands.length === 0) return undefined;
  return extractStructuredOutput(
    baseRole,
    stripIncompleteTrailingLine(redactText(partialSummary)),
    verifiedCommands.map((c) => ({ ...c, command: redactText(c.command) })),
  );
}

/**
 * F36-turn: bounded, redacted partial assistant evidence for form-blocked and
 * native-interrupted turns. F68-turn: redaction happens before truncation so a
 * secret spanning the truncation boundary cannot leak partially.
 */
export function buildPartialSummaryEvidence(opts: {
  baseRole: RoleName;
  partialExt: PartialEvidenceSource | null;
  sseSkills: Iterable<string>;
  sseVerified: VerifiedCommandRecord[];
  priorSkills?: ReadonlySet<string> | string[];
  maxOutputChars: number;
  logPath: string;
}): PartialSummaryEvidence {
  const skillsUsed = Array.from(
    new Set([...(opts.priorSkills ?? []), ...(opts.partialExt?.skillsUsed ?? []), ...opts.sseSkills]),
  );
  const verifiedCommands = mergeVerifiedCommands(opts.partialExt?.verifiedCommands, opts.sseVerified);
  const redacted = redactText(opts.partialExt?.text ?? "");
  const { summary, truncated } = truncateSummary(redacted, opts.maxOutputChars, opts.logPath);
  const structured = buildPartialStructured(opts.baseRole, redacted, verifiedCommands);
  return { summary, truncated, structured, skillsUsed, verifiedCommands };
}

// ---------------------------------------------------------------------------
// Completed-turn classification helpers (F67-turn)
// ---------------------------------------------------------------------------

export function isSilentTurn(input: {
  text: string;
  executedToolCalls: number;
  currentTurnFileCount: number;
  pendingQuestion: string | undefined;
}): boolean {
  return (
    !input.text.trim() &&
    input.executedToolCalls === 0 &&
    input.currentTurnFileCount === 0 &&
    !input.pendingQuestion
  );
}

export function classifyTurnStatus(input: {
  text: string;
  error?: string;
}, boundaryViolation: boolean, pendingQuestion: string | undefined, isSilentNoop: boolean): {
  finalStatus: TaskStatus;
  finalError: string | undefined;
  errorCategory: ReturnType<typeof classifyErrorCategory> | undefined;
} {
  let finalStatus: TaskStatus;
  let finalError = input.error ? redactText(input.error) : undefined;
  if (boundaryViolation) {
    finalStatus = "failed";
    if (!finalError) {
      finalError = "Boundary violation: worker modified files outside allowed write scope (see warnings and filesChanged).";
    }
  } else if (input.error) {
    finalStatus = "failed";
  } else if (pendingQuestion) {
    finalStatus = "needs_input";
  } else if (isSilentNoop) {
    finalStatus = "empty";
  } else {
    finalStatus = "completed";
  }
  const errorCategory = finalStatus === "failed"
    ? classifyErrorCategory({ status: finalStatus, error: finalError, boundaryViolation })
    : undefined;
  return { finalStatus, finalError, errorCategory };
}

export function turnSummaryText(
  input: { text: string }, pendingQuestion: string | undefined, isSilentNoop: boolean,
): string {
  if (input.text) return redactText(input.text);
  if (pendingQuestion) return `[NEEDS_INPUT]: ${pendingQuestion}`;
  return isSilentNoop ? "(empty response)" : "";
}

export function combineTurnUsage(
  prior: { priorTokens?: TokenUsage; priorCostUsd?: number; priorTokenPresence?: PersistedTokenPresence },
  current: { tokens: TokenUsage; costUsd: number; tokenPresence?: PersistedTokenPresence },
): { tokens: TokenUsage; costUsd: number; tokenPresence?: PersistedTokenPresence } {
  const tokens = prior.priorTokens
    ? {
        input: prior.priorTokens.input + current.tokens.input,
        output: prior.priorTokens.output + current.tokens.output,
        reasoning: prior.priorTokens.reasoning + current.tokens.reasoning,
        cacheRead: prior.priorTokens.cacheRead + current.tokens.cacheRead,
        cacheWrite: prior.priorTokens.cacheWrite + current.tokens.cacheWrite,
        total:
          prior.priorTokens.total +
          current.tokens.input +
          current.tokens.output +
          current.tokens.reasoning +
          current.tokens.cacheRead +
          current.tokens.cacheWrite,
      }
    : current.tokens;
  const tokenPresence = prior.priorTokenPresence || current.tokenPresence
    ? mergeTokenPresence(prior.priorTokenPresence, current.tokenPresence)
    : undefined;
  return { tokens, costUsd: (prior.priorCostUsd ?? 0) + current.costUsd, ...(tokenPresence ? { tokenPresence } : {}) };
}

const INCOMPLETE_FINISH_REASONS: ReadonlySet<string> = new Set([
  "length",
  "tool-calls",
  "unknown",
]);
const INTERMEDIATE_NARRATION_RE =
  /\b(?:let me|i(?:'ll| will)|need(?:\s+to)?|going to)\s+(?:\w+\s+)?(?:read|check|grep|glob|inspect|search|look|open|examine|run|verify|review|scan|find|use)\b/i;
const DANGLING_SUFFIX_RE = /(?::|\.{3}|…)\s*$/;
const FILE_LOCATOR_RE = /\b[A-Za-z0-9_./-]+\.[a-z]{1,6}:\d+\b/;

const STREAM_TRUNCATION_ERR_RE = /(?:provider\.invalid-output|without\s+finish_reason|stream\s+ended|unexpected\s+eof)/i;
const DISABLED_SHELL_ERR_RE = /no\s+tool\s+named\s+["']?(?:shell|bash)["']?/i;

export function isIncompleteFinishReason(finishReason?: string): boolean {
  return Boolean(finishReason && INCOMPLETE_FINISH_REASONS.has(finishReason.trim().toLowerCase()));
}

export function hasStructuredSections(text: string): boolean {
  return (
    /^#{1,4}\s/m.test(text) ||
    /(?:^|\n)\s*(?:[-*]|\d+[.)])\s+/.test(text) ||
    /```/.test(text) ||
    FILE_LOCATOR_RE.test(text)
  );
}

export function isSuspectedIncompleteNarration(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 240) return false;
  if (hasStructuredSections(trimmed)) return false;
  return INTERMEDIATE_NARRATION_RE.test(trimmed) || DANGLING_SUFFIX_RE.test(trimmed);
}

export function hasStreamTruncationError(recoveredErrors?: string[]): boolean {
  return Boolean(recoveredErrors?.some((err) => STREAM_TRUNCATION_ERR_RE.test(err)));
}

export function shouldAutoContinueIncompleteTurn(opts: {
  finalStatus: TaskStatus;
  boundaryViolation: boolean;
  pendingQuestion?: string;
  currentTurnFileCount: number;
  text: string;
  toolCalls: number;
  finishReason?: string;
  recoveredErrors?: string[];
}): boolean {
  if (opts.finalStatus !== "completed" || opts.boundaryViolation || opts.pendingQuestion || opts.currentTurnFileCount > 0) {
    return false;
  }
  // 1. Authoritative OpenCode v2.5 protocol signal: non-stop finish reason (length, tool-calls, content-filter, unknown).
  if (isIncompleteFinishReason(opts.finishReason)) return true;
  const trimmed = opts.text.trim();
  const streamTruncated = hasStreamTruncationError(opts.recoveredErrors);
  // 2. Provider stream truncation before producing substantive structured content.
  if (streamTruncated && trimmed.length < 240 && !hasStructuredSections(trimmed)) return true;
  // 3. Language-agnostic structural fragment or mid-thought narration after tool work.
  if (isSuspectedIncompleteNarration(trimmed) && (opts.toolCalls >= 3 || streamTruncated)) return true;
  return false;
}

export function normalizeToolErrorDetail(baseRole: RoleName, toolName: string, errDetail: string): string {
  const lowerTool = toolName.toLowerCase();
  if (!isCodeWriteRole(baseRole) && (lowerTool === "bash" || lowerTool === "shell") && DISABLED_SHELL_ERR_RE.test(errDetail)) {
    return `Role policy: bash/shell tool disabled for ${baseRole} role (host alias: shell)`;
  }
  return errDetail;
}

export function auditTurnFilesForViolations(baseRole: RoleName, execDir: string, files: string[], allowedWriteGlobs: string[], writeScope: string[] | undefined, warnings: string[]): boolean {
  if (files.length === 0 || !isWriteRole(baseRole)) return false;
  const audit = baseRole === "writer" ? auditWriterDiff(execDir, files, allowedWriteGlobs, writeScope) : auditCoderDiff(execDir, files, writeScope, allowedWriteGlobs);
  for (const v of audit.violations) warnings.push(`BOUNDARY VIOLATION: ${baseRole} modified disallowed path "${v.path}" (${v.reason})`);
  return audit.violations.length > 0;
}

export const AUTO_CONTINUE_PROMPT =
  "Your previous step stopped mid-task before producing the final report. Finish any remaining checks using your authorized tools and return the complete requested response now.";

export { appendTurnTelemetryWarnings } from "./turn-telemetry.js";
