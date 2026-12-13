import type { OpenCodeClient } from "../opencode/client.js";
import { emptyTokens } from "./helpers.js";
import { extractAssistantOutput } from "./output.js";
import type { ManagedTask, RunnerState } from "./types.js";
import type { RoleName, TokenUsage, VerifiedCommandRecord } from "../types.js";
import type { PersistedTokenPresence } from "../run-log-lock.js";
import { mergeVerifiedCommands } from "./turn-helpers.js";
import { auditSessionFiles } from "./write-audit.js";

export interface PartialAttemptEvidence {
  tokens: TokenUsage; costUsd: number; summaryText: string; skillsUsed: string[];
  verifiedCommands: VerifiedCommandRecord[]; filesChanged: string[]; boundaryViolation: boolean;
  tokenPresence?: PersistedTokenPresence;
}

interface PartialEvidenceState {
  tokens: TokenUsage; costUsd: number; summaryText: string; touchedPaths: string[];
  skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[];
  tokenPresence?: PersistedTokenPresence;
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

function mergePartialExtraction(state: PartialEvidenceState, partial: ReturnType<typeof extractAssistantOutput>): void {
  state.tokens = partial.tokens;
  state.costUsd = partial.costUsd;
  state.tokenPresence = partial.tokenPresence;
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
  return { filesChanged: partialAudit.filesChanged, boundaryViolation: partialAudit.boundaryViolation };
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
    ...(state.tokenPresence ? { tokenPresence: state.tokenPresence } : {}),
  };
}
