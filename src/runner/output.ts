import type { OpenCodeClient } from "../opencode/client.js";
import { formatModelRef, redactText } from "../security.js";
import type { RoleName, TokenUsage, VerifiedCommandRecord } from "../types.js";
import { emptyTokens, isShellToolName, isWriteToolName, parseExitCodeFromUnknown } from "./helpers.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { accumulateMessageTokens, extractShellOutput, mergeVerifiedCommands, readAssistantError } from "./turn-helpers.js";
import { auditSessionFiles } from "./write-audit.js";

export { buildPartialStructured } from "./turn-helpers.js";
export { buildHandoffContext } from "./handoff.js";

interface AssistantOutputExtraction {
  text: string; tokens: TokenUsage; costUsd: number; toolCallsFromMessages: number;
  successfulToolCalls: number;
  actualModelUsed?: string; lastFinishReason?: string; skillsUsed: string[]; touchedPaths: string[];
  verifiedCommands: VerifiedCommandRecord[]; error?: string; recoveredErrors?: string[];
}

interface ExtractionAccumulator {
  tokens: TokenUsage; costUsd: number; lastAssistantText: string; toolCallsFromMessages: number;
  successfulToolCalls: number;
  seenToolCallIds: Set<string>; seenSuccessfulToolCallIds: Set<string>;
  assistantError?: string; recoveredErrors: string[]; actualModelUsed?: string; lastFinishReason?: string;
  skillsUsed: Set<string>; touchedPaths: Set<string>; verifiedCommands: VerifiedCommandRecord[];
}

interface PartialAttemptEvidence {
  tokens: TokenUsage; costUsd: number; summaryText: string; skillsUsed: string[];
  verifiedCommands: VerifiedCommandRecord[]; filesChanged: string[]; boundaryViolation: boolean;
}

interface PartialEvidenceState {
  tokens: TokenUsage; costUsd: number; summaryText: string; touchedPaths: string[];
  skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function pickObject(primary: unknown, secondary: unknown): Record<string, unknown> {
  if (primary && typeof primary === "object") return primary as Record<string, unknown>;
  if (secondary && typeof secondary === "object") return secondary as Record<string, unknown>;
  return {};
}

function getMessageInfo(msg: Record<string, unknown>): Record<string, unknown> {
  return msg.info && typeof msg.info === "object" ? (msg.info as Record<string, unknown>) : msg;
}

function getMessageParts(msg: Record<string, unknown>): unknown[] {
  if (Array.isArray(msg.content)) return msg.content;
  if (Array.isArray(msg.parts)) return msg.parts;
  return [];
}

function formatModelRefFromParts(parts: Record<string, unknown>): string | undefined {
  const providerID = parts.providerID;
  const modelID = parts.modelID;
  if (typeof providerID !== "string" || typeof modelID !== "string") return undefined;
  const variant = parts.variant;
  return formatModelRef({
    providerID,
    modelID,
    ...(typeof variant === "string" && variant ? { variant } : {}),
  });
}

function extractActualModelFromInfo(info: Record<string, unknown>): string | undefined {
  if (typeof info.model === "string" && info.model.includes("/")) return info.model;
  if (info.model && typeof info.model === "object") {
    const fromModel = formatModelRefFromParts(info.model as Record<string, unknown>);
    if (fromModel) return fromModel;
  }
  return formatModelRefFromParts(info);
}

export function extractMessageId(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const msg = raw as Record<string, unknown>;
  const info = (msg.info && typeof msg.info === "object" ? msg.info : msg) as Record<string, unknown>;
  for (const cand of [info.id, info.messageID, info.messageId, msg.id, msg.messageID, msg.messageId]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return undefined;
}

function accumulateAssistantMeta(
  info: Record<string, unknown>,
  msg: Record<string, unknown>,
  acc: ExtractionAccumulator,
): void {
  const detectedModel = extractActualModelFromInfo(info);
  if (detectedModel) acc.actualModelUsed = detectedModel;
  accumulateMessageTokens(acc.tokens, info.tokens ?? msg.tokens);
  const cost = info.cost ?? msg.cost;
  if (typeof cost === "number" && Number.isFinite(cost)) acc.costUsd += cost;
  const assistantError = readAssistantError(info);
  if (assistantError !== undefined) acc.assistantError = assistantError;
  const finish = typeof info.finish === "string" ? info.finish.trim() : typeof msg.finish === "string" ? msg.finish.trim() : "";
  if (finish) acc.lastFinishReason = finish;
}

function readToolStatus(state: Record<string, unknown>, part: Record<string, unknown>): string {
  const fromState = state.status;
  if (typeof fromState === "string" && fromState) return fromState.toLowerCase();
  const fromPart = part.status;
  return typeof fromPart === "string" ? fromPart.toLowerCase() : "";
}

const UNSUCCESSFUL_TOOL_STATUSES: ReadonlySet<string> = new Set([
  "error", "failed", "rejected", "denied", "pending", "running",
  "cancelled", "canceled", "aborted", "interrupted", "timed_out", "timeout",
]);

const COMPLETED_TOOL_STATUSES: ReadonlySet<string> = new Set(["completed", "succeeded", "success"]);

function hasUnsuccessfulStatus(state: Record<string, unknown>, part: Record<string, unknown>): boolean {
  const status = readToolStatus(state, part);
  // OpenCode v2.5 sets `executed: false` on every host-executed tool part (meaning not
  // provider-executed) while marking actual completion via `state.status: "completed"`.
  const unexecutedFlag =
    (state.executed === false || part.executed === false) && !COMPLETED_TOOL_STATUSES.has(status);
  return Boolean(
    state.error ||
      part.error ||
      unexecutedFlag ||
      part.isError === true ||
      UNSUCCESSFUL_TOOL_STATUSES.has(status),
  );
}

function resolveToolInput(state: Record<string, unknown>, part: Record<string, unknown>): Record<string, unknown> {
  const candidate = state.input && typeof state.input === "object" ? state.input : part.input;
  return (candidate ?? {}) as Record<string, unknown>;
}

function processSkillTool(
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  toolInput: Record<string, unknown>,
  acc: ExtractionAccumulator,
): void {
  if (hasUnsuccessfulStatus(state, part)) return;
  const skillName = String(toolInput.id ?? toolInput.name ?? toolInput.skill ?? "").trim();
  if (skillName) acc.skillsUsed.add(skillName);
}

function processWriteToolPart(
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  toolInput: Record<string, unknown>,
  acc: ExtractionAccumulator,
): void {
  // D010: Only count completed, non-errored write tool calls (exclude pending/running/failed/rejected).
  if (hasUnsuccessfulStatus(state, part)) return;
  const fp = String(toolInput.filePath ?? toolInput.path ?? toolInput.file ?? "").trim();
  if (fp) acc.touchedPaths.add(fp);
}

function readShellStatus(state: Record<string, unknown>, part: Record<string, unknown>): {
  notCompleted: boolean; failed: boolean; notExecuted: boolean;
} {
  const shellStatus = readToolStatus(state, part);
  return {
    notCompleted: shellStatus === "pending" || shellStatus === "running",
    failed:
      shellStatus === "error" ||
      shellStatus === "failed" ||
      shellStatus === "rejected" ||
      shellStatus === "denied" ||
      shellStatus === "cancelled" ||
      shellStatus === "canceled" ||
      shellStatus === "aborted" ||
      shellStatus === "interrupted" ||
      shellStatus === "timed_out" ||
      shellStatus === "timeout",
    // F46: rejected/denied/pending/running shell calls are never verified, even if a
    // spurious numeric exit code accompanies them. OpenCode v2.5 sets `executed: false`
    // on completed/errored host tools, so rely on explicit status + integer exit code.
    notExecuted:
      shellStatus === "rejected" ||
      shellStatus === "denied" ||
      shellStatus === "pending" ||
      shellStatus === "running",
  };
}

function extractShellExitCode(
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  outputObj: Record<string, unknown>,
): number | undefined {
  const meta = pickObject(state.metadata, part.metadata);
  return (
    parseExitCodeFromUnknown(meta.exit) ??
    parseExitCodeFromUnknown(meta.exitCode) ??
    parseExitCodeFromUnknown(state.exitCode) ??
    parseExitCodeFromUnknown(outputObj.exitCode) ??
    parseExitCodeFromUnknown(part.exitCode)
  );
}

function readShellOutput(
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  outputObj: Record<string, unknown>,
): string | undefined {
  const fromState = extractShellOutput(state);
  if (fromState !== undefined) return fromState;
  const fromPart = extractShellOutput(part);
  if (fromPart !== undefined) return fromPart;
  if (typeof outputObj.stdout === "string") return outputObj.stdout;
  return undefined;
}

function buildVerifiedCommand(
  cmd: string,
  exitCode: number | undefined,
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  outputObj: Record<string, unknown>,
): VerifiedCommandRecord {
  const rawOut = readShellOutput(state, part, outputObj);
  const callId = [part.id, part.callID, state.id, state.callID].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0,
  );
  return {
    command: redactText(cmd).slice(0, 300),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(callId ? { callID: callId.trim() } : {}),
    ...(rawOut ? { outputExcerpt: redactText(rawOut).slice(0, 300) } : {}),
  };
}

function processShellToolPart(
  state: Record<string, unknown>,
  part: Record<string, unknown>,
  toolInput: Record<string, unknown>,
  acc: ExtractionAccumulator,
): void {
  const cmd = String(toolInput.command ?? toolInput.cmd ?? "").trim();
  const shellStatus = readShellStatus(state, part);
  if (!cmd || shellStatus.notCompleted || shellStatus.notExecuted) return;
  const outputObj = pickObject(state.output, part.output);
  const exitCode = extractShellExitCode(state, part, outputObj);
  // F46: only executed shell invocations with a valid integer exit code count.
  // A failed-but-executed command (numeric exit) is retained as failure evidence.
  if (exitCode === undefined) return;
  acc.verifiedCommands.push(buildVerifiedCommand(cmd, exitCode, state, part, outputObj));
}

function extractToolCallId(part: Record<string, unknown>, state: Record<string, unknown>): string | undefined {
  for (const cand of [part.callID, part.callId, part.toolCallId, state.callID, state.callId, part.id]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return undefined;
}

function processToolPart(part: Record<string, unknown>, acc: ExtractionAccumulator): void {
  const state = asRecord(part.state);
  const pType = String(part.type ?? "").toLowerCase();
  const callId = extractToolCallId(part, state);
  const isResultPart = pType.includes("result");
  // AOM-08: Deduplicate paired tool-call / tool-result parts by callID so REST counts align with live SSE.
  if (callId) {
    if (!acc.seenToolCallIds.has(callId)) {
      acc.seenToolCallIds.add(callId);
      acc.toolCallsFromMessages++;
    }
  } else if (!isResultPart) {
    acc.toolCallsFromMessages++;
  }
  const toolName = String(part.tool ?? part.name ?? state.tool ?? "").trim();
  const toolInput = resolveToolInput(state, part);
  // F67-output: only meaningful/successful tool calls count as execution
  // evidence; rejected/denied/errored/pending attempts do not.
  if (!hasUnsuccessfulStatus(state, part)) {
    if (callId) {
      if (!acc.seenSuccessfulToolCallIds.has(callId)) {
        acc.seenSuccessfulToolCallIds.add(callId);
        acc.successfulToolCalls++;
      }
    } else if (!isResultPart) {
      acc.successfulToolCalls++;
    }
  }
  if (toolName.toLowerCase() === "skill") processSkillTool(state, part, toolInput, acc);
  if (isWriteToolName(toolName)) processWriteToolPart(state, part, toolInput, acc);
  if (isShellToolName(toolName)) processShellToolPart(state, part, toolInput, acc);
}

function processPart(part: unknown, acc: ExtractionAccumulator): string | undefined {
  if (!part || typeof part !== "object") return undefined;
  const p = part as Record<string, unknown>;
  const pType = String(p.type ?? "").toLowerCase();
  if (pType === "text" && typeof p.text === "string") return p.text;
  if (!pType.includes("tool")) return undefined;
  processToolPart(p, acc);
  return undefined;
}

function extractTextChunks(msg: Record<string, unknown>, acc: ExtractionAccumulator): string[] {
  const chunks: string[] = [];
  if (typeof msg.text === "string" && msg.text.trim()) chunks.push(msg.text);
  for (const part of getMessageParts(msg)) {
    const chunk = processPart(part, acc);
    if (chunk !== undefined) chunks.push(chunk);
  }
  return chunks;
}

function processAssistantMessage(msg: Record<string, unknown>, acc: ExtractionAccumulator): void {
  const info = getMessageInfo(msg);
  const role = String(info.role ?? msg.type ?? "").toLowerCase();
  if (role !== "assistant") return;
  const toolsBefore = acc.toolCallsFromMessages;
  const stepError = readAssistantError(info);
  acc.lastFinishReason = undefined;
  accumulateAssistantMeta(info, msg, acc);
  const joined = extractTextChunks(msg, acc).join("\n").trim();
  const producedProgress = Boolean(joined) || acc.toolCallsFromMessages > toolsBefore;
  // AOM-01: Clear an earlier intermediate step error once a later assistant step succeeds with real progress.
  if (stepError === undefined && acc.assistantError !== undefined && producedProgress) {
    acc.recoveredErrors.push(acc.assistantError);
    acc.assistantError = undefined;
  }
  if (joined) acc.lastAssistantText = joined;
}

function createExtractionAccumulator(): ExtractionAccumulator {
  return {
    tokens: emptyTokens(),
    costUsd: 0,
    lastAssistantText: "",
    toolCallsFromMessages: 0,
    successfulToolCalls: 0,
    seenToolCallIds: new Set<string>(),
    seenSuccessfulToolCallIds: new Set<string>(),
    assistantError: undefined,
    recoveredErrors: [],
    actualModelUsed: undefined,
    skillsUsed: new Set<string>(),
    touchedPaths: new Set<string>(),
    verifiedCommands: [],
  };
}

function scopeMessages(
  messages: unknown[],
  opts: { baselineMessageCount?: number; baselineMessageIds?: ReadonlySet<string> },
): unknown[] {
  // B07: Scope extraction strictly to messages produced during the current turn.
  const baselineCount = opts.baselineMessageCount ?? 0;
  const baselineIds = opts.baselineMessageIds;
  if (baselineIds && baselineIds.size > 0) {
    return messages.filter((raw, idx) => {
      const id = extractMessageId(raw);
      if (id) return !baselineIds.has(id);
      return idx >= baselineCount;
    });
  }
  if (baselineCount > 0) return messages.slice(baselineCount);
  return messages;
}

function buildExtractionResult(acc: ExtractionAccumulator): AssistantOutputExtraction {
  return {
    text: acc.lastAssistantText,
    tokens: acc.tokens,
    costUsd: acc.costUsd,
    toolCallsFromMessages: acc.toolCallsFromMessages,
    successfulToolCalls: acc.successfulToolCalls,
    ...(acc.actualModelUsed ? { actualModelUsed: acc.actualModelUsed } : {}),
    ...(acc.lastFinishReason ? { lastFinishReason: acc.lastFinishReason } : {}),
    skillsUsed: Array.from(acc.skillsUsed),
    touchedPaths: Array.from(acc.touchedPaths),
    verifiedCommands: acc.verifiedCommands,
    error: acc.assistantError,
    ...(acc.recoveredErrors.length > 0 ? { recoveredErrors: acc.recoveredErrors } : {}),
  };
}

export function extractAssistantOutput(
  messages: unknown[],
  opts: { baselineMessageCount?: number; baselineMessageIds?: ReadonlySet<string> } = {},
): AssistantOutputExtraction {
  const acc = createExtractionAccumulator();
  for (const raw of scopeMessages(messages, opts)) {
    if (!raw || typeof raw !== "object") continue;
    processAssistantMessage(raw as Record<string, unknown>, acc);
  }
  acc.tokens.total =
    acc.tokens.input + acc.tokens.output + acc.tokens.reasoning + acc.tokens.cacheRead + acc.tokens.cacheWrite;
  return buildExtractionResult(acc);
}

function createPartialEvidenceState(
  ssePartial?: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] },
): PartialEvidenceState {
  return {
    tokens: emptyTokens(),
    costUsd: 0,
    summaryText: "",
    touchedPaths: [],
    skillsUsed: new Set<string>(ssePartial?.skillsUsed ?? []),
    verifiedCommands: ssePartial?.verifiedCommands ? [...ssePartial.verifiedCommands] : [],
  };
}

function mergePartialExtraction(state: PartialEvidenceState, partial: AssistantOutputExtraction): void {
  state.tokens = partial.tokens;
  state.costUsd = partial.costUsd;
  state.touchedPaths = partial.touchedPaths;
  if (partial.text.trim()) state.summaryText = partial.text;
  for (const skill of partial.skillsUsed) state.skillsUsed.add(skill);
  state.verifiedCommands = mergeVerifiedCommands(partial.verifiedCommands, state.verifiedCommands);
}

function applyPartialMessages(
  partialMessages: unknown[],
  ssePartial?: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] },
): PartialEvidenceState {
  const state = createPartialEvidenceState(ssePartial);
  if (partialMessages.length > 0) mergePartialExtraction(state, extractAssistantOutput(partialMessages));
  return state;
}

function fetchPartialMessages(opts: {
  client: OpenCodeClient;
  sessionId: string;
  alreadyAccounted: boolean;
}): Promise<unknown[]> {
  if (opts.alreadyAccounted) return Promise.resolve([]);
  return opts.client.getSessionContext(opts.sessionId, AbortSignal.timeout(1500)).catch(() => [] as unknown[]);
}

interface PartialAuditOpts {
  state: RunnerState; client: OpenCodeClient; managed: ManagedTask; sessionId: string;
  baseRole: RoleName; execDir: string; allowedWriteGlobs: string[]; writeScope?: string[];
  preDirtySnapshot?: Map<string, string>; turnStartedAtMs?: number; warnings: string[];
}

async function auditPartialWrite(
  opts: PartialAuditOpts,
  sessionTouchedPaths: string[],
): Promise<{ filesChanged: string[]; boundaryViolation: boolean }> {
  const partialAudit = await auditSessionFiles(opts.state, {
    client: opts.client,
    managed: opts.managed,
    sessionId: opts.sessionId,
    baseRole: opts.baseRole,
    execDir: opts.execDir,
    allowedWriteGlobs: opts.allowedWriteGlobs,
    writeScope: opts.writeScope,
    sessionTouchedPaths,
    preDirtySnapshot: opts.preDirtySnapshot,
    turnStartedAtMs: opts.turnStartedAtMs,
    signal: AbortSignal.timeout(1500),
    warnings: opts.warnings,
  });
  return {
    filesChanged: partialAudit.filesChanged,
    boundaryViolation: partialAudit.boundaryViolation,
  };
}

interface CollectPartialAttemptEvidenceOptions extends PartialAuditOpts {
  alreadyAccounted: boolean;
  isWrite: boolean;
  ssePartial?: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] };
}

export async function collectPartialAttemptEvidence(
  opts: CollectPartialAttemptEvidenceOptions,
): Promise<PartialAttemptEvidence> {
  const partialMessages = await fetchPartialMessages(opts);
  const state = applyPartialMessages(partialMessages, opts.ssePartial);
  const audit = opts.isWrite
    ? await auditPartialWrite(opts, state.touchedPaths)
    : { filesChanged: [] as string[], boundaryViolation: false };
  return {
    tokens: state.tokens,
    costUsd: state.costUsd,
    summaryText: state.summaryText,
    skillsUsed: Array.from(state.skillsUsed),
    verifiedCommands: state.verifiedCommands,
    filesChanged: audit.filesChanged,
    boundaryViolation: audit.boundaryViolation,
  };
}
