import { redactText } from "../security.js";
import { extractStructuredOutput } from "../structured.js";
import type { TaskResult, VerifiedCommandRecord } from "../types.js";
import { buildTerminalFailureResult, emptyTokens, snapshotTaskProgress } from "./helpers.js";
import {
  absorbResumePartialEvidence, appendResumeRunLogSafely, boundedSkillsUsed, collectResumeFileAudit,
} from "./resume-helpers.js";
import { isWriteRole } from "../roles.js";
import type { PrepState, TurnRunState } from "./session-resume.js";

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
  const now = Date.now();
  const partialStructured =
    partial.partialSummary.trim() || partial.partialVerifiedCommands.length > 0
      ? extractStructuredOutput(baseRole!, redactText(partial.partialSummary), partial.partialVerifiedCommands.map((c) => ({ ...c, command: redactText(c.command) })))
      : undefined;
  const { status, finalError, result: res } = buildTerminalFailureResult({
    taskId, sessionId: prep.resumedSessionId!, role: t.role, baseRole: baseRole!, modelUsed: resumedModelUsed!,
    fallbackUsed: false, startedAt: t.startedAt,
    queueMs: run.resumeQueueMs ?? Math.max(0, now - turnStartMs),
    executionMs: run.resumeExecStartMs !== undefined ? Math.max(0, now - run.resumeExecStartMs) : undefined,
    timeoutMs: run.deadline.getEffectiveBudgetMs(), stallThresholdMs: t.stallThresholdMs,
    signal: t.abortController.signal, err, logPath: run.logPath, toolCount: t.toolCount,
    tokens: partial.partialTokens, costUsd: partial.partialCostUsd,
    skillsInjected: prep.skillsInjected, skillsUsed: boundedSkillsUsed(partial.partialSkillsUsed),
    partialSummary: partial.partialSummary, maxOutputChars: prep.config!.maxOutputChars,
    structured: partialStructured, progress: snapshotTaskProgress(t, now),
    filesChanged: partial.filesChanged, boundaryViolation: partial.boundaryViolation,
    worktreePath: t.worktreePath, warnings: run.warnings,
    tokenPresence: t.tokenPresence, attempts: t.attempts, executionStartedAt: t.executionStartedAt,
  });
  appendResumeRunLogSafely(state, taskId, {
    ts: new Date().toISOString(), type: status, summary: finalError,
  }, run.warnings);
  return res;
}
