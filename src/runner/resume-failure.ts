import { DEFAULT_MAX_OUTPUT_CHARS } from "../config.js";
import { redactText } from "../security.js";
import { extractStructuredOutput } from "../structured.js";
import type { TaskResult, VerifiedCommandRecord } from "../types.js";
import type { PersistedTokenPresence } from "../run-log-lock.js";
import { addTokens, buildTerminalFailureResult, emptyTokens, snapshotTaskProgress } from "./helpers.js";
import {
  absorbResumePartialEvidence, appendResumeRunLogSafely, boundedSkillsUsed, collectResumeFileAudit,
} from "./resume-helpers.js";
import { isWriteRole } from "../roles.js";
import type { ManagedTask } from "./types.js";
import type { PrepState, TurnRunState } from "./session-resume.js";

export interface ResumePriorEvidence {
  filesChanged: string[];
  tokens: ReturnType<typeof emptyTokens>;
  costUsd: number;
  summary: string;
  truncated: boolean;
  tokenPresence?: PersistedTokenPresence;
  structured?: TaskResult["structured"];
  skillsUsed?: string[];
  verifiedCommands: VerifiedCommandRecord[];
  sourceRevision?: string;
  fileFingerprints?: Record<string, string>;
  boundaryViolation?: boolean;
}

export function captureResumePriorEvidence(t: ManagedTask): ResumePriorEvidence | undefined {
  const r = t.result;
  if (!r && t.sourceRevision === undefined && t.fileFingerprints === undefined) return undefined;
  const ext = r as (TaskResult & { tokenPresence?: PersistedTokenPresence }) | undefined;
  const tokenPresence = ext?.tokenPresence ?? t.tokenPresence;
  return {
    filesChanged: [...(r?.filesChanged ?? [])],
    tokens: r?.tokens ? { ...r.tokens } : emptyTokens(),
    costUsd: r?.costUsd ?? 0,
    summary: r?.summary ?? "",
    truncated: r?.truncated ?? false,
    ...(tokenPresence ? { tokenPresence } : {}),
    ...(r?.structured ? { structured: r.structured } : {}),
    ...(r?.skillsUsed ? { skillsUsed: [...r.skillsUsed] } : {}),
    verifiedCommands: [...(r?.structured?.verification?.verifiedCommands ?? [])],
    ...(t.sourceRevision !== undefined ? { sourceRevision: t.sourceRevision } : {}),
    ...(t.fileFingerprints ? { fileFingerprints: { ...t.fileFingerprints } } : {}),
    ...(r?.boundaryViolation ? { boundaryViolation: true } : {}),
  };
}

function mergePriorSummary(priorSummary: string, partialSummary: string): string {
  const old = priorSummary.trim();
  const next = partialSummary.trim();
  if (!old) return next;
  if (!next || next === old) return old;
  return `${old}\n\n${next}`;
}

export async function collectResumePartial(prep: PrepState, run: TurnRunState): Promise<{
  partialTokens: ReturnType<typeof emptyTokens>; partialCostUsd: number; partialSummary: string;
  partialSkillsUsed: Set<string>; partialVerifiedCommands: VerifiedCommandRecord[];
  filesChanged: string[]; boundaryViolation: boolean;
}> {
  const partialSkillsUsed = new Set<string>(run.ssePartial?.skillsUsed ?? []);
  const partialMsgs = run.turnDispatched
    ? await prep.client!.getSessionContext(prep.resumedSessionId!, AbortSignal.timeout(1500)).catch(() => [] as unknown[])
    : [];
  const evidence = absorbResumePartialEvidence(partialMsgs, {
    rotatedSession: prep.rotatedSession,
    capturedBaseline: run.capturedBaseline,
    ssePartial: run.ssePartial,
  }, partialSkillsUsed);
  const { filesChanged, boundaryViolation } = await collectResumePartialFiles(prep, run);
  return { ...evidence, partialSkillsUsed, filesChanged, boundaryViolation };
}

async function collectResumePartialFiles(
  prep: PrepState, run: TurnRunState,
): Promise<{ filesChanged: string[]; boundaryViolation: boolean }> {
  if (!run.turnDispatched || !isWriteRole(prep.baseRole!)) return { filesChanged: [], boundaryViolation: false };
  return collectResumeFileAudit({
    state: prep.state, managed: prep.t, client: prep.client!, sessionId: prep.resumedSessionId!,
    baseRole: prep.baseRole!, execDir: prep.execDir!, allowedWriteGlobs: prep.roleCfg!.allowedWriteGlobs,
    writeScope: prep.t.writeScope, preDirtySnapshot: run.capturedPreDirty,
    turnStartedAtMs: run.resumeExecStartMs, warnings: run.warnings,
  });
}

export async function handleResumeFailure(
  prep: PrepState, run: TurnRunState, err: unknown, turnStartMs: number,
): Promise<TaskResult> {
  const { state, t, taskId, baseRole, resumedModelUsed } = prep;
  const partial = await collectResumePartial(prep, run);
  const prior = prep.priorEvidence;
  const now = Date.now();
  const mergedSummary = mergePriorSummary(prior?.summary ?? "", partial.partialSummary);
  const mergedFiles = Array.from(new Set([...(prior?.filesChanged ?? []), ...partial.filesChanged]));
  const mergedCommands = [...(prior?.verifiedCommands ?? []), ...partial.partialVerifiedCommands];
  const mergedSkills = new Set<string>([...(prior?.skillsUsed ?? []), ...partial.partialSkillsUsed]);
  const mergedTokens = prior ? addTokens(prior.tokens, partial.partialTokens) : partial.partialTokens;
  const mergedCostUsd = (prior?.costUsd ?? 0) + partial.partialCostUsd;
  const mergedTokenPresence = prior?.tokenPresence ?? t.tokenPresence;
  const partialStructured =
    mergedSummary.trim() || mergedCommands.length > 0
      ? extractStructuredOutput(baseRole!, redactText(mergedSummary), mergedCommands.map((c) => ({ ...c, command: redactText(c.command) })))
      : prior?.structured;
  const { status, finalError, result: res } = buildTerminalFailureResult({
    taskId, sessionId: prep.resumedSessionId!, role: t.role, baseRole: baseRole!, modelUsed: resumedModelUsed!,
    fallbackUsed: false, startedAt: t.startedAt,
    queueMs: run.resumeQueueMs ?? Math.max(0, now - turnStartMs),
    executionMs: run.resumeExecStartMs !== undefined ? Math.max(0, now - run.resumeExecStartMs) : undefined,
    timeoutMs: run.deadline.getEffectiveBudgetMs(), stallThresholdMs: t.stallThresholdMs,
    signal: t.abortController.signal, err, logPath: run.logPath, toolCount: t.toolCount,
    tokens: mergedTokens, costUsd: mergedCostUsd,
    skillsInjected: prep.skillsInjected, skillsUsed: boundedSkillsUsed(mergedSkills),
    partialSummary: mergedSummary, maxOutputChars: prep.config!.maxOutputChars,
    structured: partialStructured, progress: snapshotTaskProgress(t, now),
    filesChanged: mergedFiles, boundaryViolation: partial.boundaryViolation || prior?.boundaryViolation === true,
    worktreePath: t.worktreePath, warnings: run.warnings,
    tokenPresence: mergedTokenPresence, attempts: t.attempts, executionStartedAt: t.executionStartedAt,
  });
  appendResumeRunLogSafely(state, taskId, {
    ts: new Date().toISOString(), type: status, summary: finalError,
  }, run.warnings);
  return res;
}

export function buildResumePriorFailureResult(prep: PrepState, err: unknown, turnStartMs: number): TaskResult {
  const { state, t, taskId, baseRole } = prep;
  const prior = prep.priorEvidence;
  const now = Date.now();
  const summary = prior?.summary ?? "";
  const commands = prior?.verifiedCommands ?? [];
  const structured = prior?.structured ?? (summary.trim() || commands.length > 0
    ? extractStructuredOutput(baseRole ?? t.baseRole, redactText(summary), commands.map((c) => ({ ...c, command: redactText(c.command) })))
    : undefined);
  const { status, finalError, result } = buildTerminalFailureResult({
    taskId, sessionId: prep.resumedSessionId ?? t.sessionId, role: t.role, baseRole: baseRole ?? t.baseRole,
    modelUsed: prep.resumedModelUsed ?? t.modelUsed, fallbackUsed: false, startedAt: t.startedAt,
    queueMs: Math.max(0, now - turnStartMs), timeoutMs: prep.timeoutMs ?? 120_000,
    stallThresholdMs: t.stallThresholdMs, signal: t.abortController.signal, err,
    logPath: state.runLogs.getLogPath(taskId), toolCount: t.toolCount,
    tokens: prior?.tokens ?? emptyTokens(), costUsd: prior?.costUsd ?? 0,
    skillsInjected: prep.skillsInjected,
    skillsUsed: prior?.skillsUsed?.length ? boundedSkillsUsed(new Set(prior.skillsUsed)) : undefined,
    partialSummary: summary, maxOutputChars: prep.config?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
    structured, progress: snapshotTaskProgress(t, now), filesChanged: [...(prior?.filesChanged ?? [])],
    boundaryViolation: prior?.boundaryViolation === true, worktreePath: t.worktreePath, warnings: prep.prepWarnings,
    tokenPresence: prior?.tokenPresence ?? t.tokenPresence, attempts: t.attempts, executionStartedAt: t.executionStartedAt,
  });
  appendResumeRunLogSafely(state, taskId, {
    ts: new Date().toISOString(), type: status, summary: finalError,
  }, prep.prepWarnings);
  return result;
}
