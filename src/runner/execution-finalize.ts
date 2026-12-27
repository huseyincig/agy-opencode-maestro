import { isWriteRole } from "../roles.js";
import type { TaskResult, VerifiedCommandRecord } from "../types.js";
import { type ExecCtx } from "./execution-helpers.js";
import { addTokens } from "./helpers.js";
import { collectPartialAttemptEvidence } from "./partial-evidence.js";
import { mergeTokenPresence, mergeVerifiedCommands } from "./turn-helpers.js";
import { cleanupEmptyWorktree, removeGitWorktree } from "./worktree.js";
import { markWorktreeDetachedInMemory } from "./worktree-integrate-helpers.js";
import { attachTaskWorktreeStatus, hasUnintegratedWorktreeCommits } from "./worktree-status.js";

export function finalizeAttemptSuccess(ctx: ExecCtx, runOutcome: TaskResult): void {
  const { managed, input } = ctx;
  if (!ctx.worktreeRepoRoot || !managed.worktreePath || managed.needsReconciliation) return;
  // F02/F66: A resumable task still needs its worktree; never clean it up on an intermediate/retry path.
  if (runOutcome.status === "needs_input") { attachTaskWorktreeStatus(managed, runOutcome); return; }
  if (input.worktreeBase === "working-tree") {
    const auditUncertain = runOutcome.boundaryViolation === true ||
      runOutcome.warnings.some((w) => /BOUNDARY AUDIT ERROR|file audit timed out|file audit failed/i.test(w));
    if (!auditUncertain && runOutcome.filesChanged.length === 0 && !hasUnintegratedWorktreeCommits(managed.worktreePath) &&
      removeGitWorktree(ctx.worktreeRepoRoot, managed.worktreePath)) {
      markWorktreeDetachedInMemory(managed); delete runOutcome.worktreePath;
    } else {
      runOutcome.worktreePath = managed.worktreePath; attachTaskWorktreeStatus(managed, runOutcome);
    }
    return;
  }
  const wtCleanup = cleanupEmptyWorktree(ctx.worktreeRepoRoot, managed.worktreePath);
  if (!wtCleanup.kept) {
    markWorktreeDetachedInMemory(managed); delete runOutcome.worktreePath;
    return;
  }
  runOutcome.worktreePath = managed.worktreePath;
  if (runOutcome.filesChanged.length === 0 && wtCleanup.changedPaths.length > 0) runOutcome.filesChanged = wtCleanup.changedPaths;
  attachTaskWorktreeStatus(managed, runOutcome);
}

export async function handleAttemptFailure(
  ctx: ExecCtx, sessionId: string, attemptErr: unknown, preDirty: Map<string, string> | undefined,
  ssePartial: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] } | undefined,
): Promise<void> {
  const collected = await collectPartialAttemptEvidence({
    state: ctx.state, client: ctx.client, managed: ctx.managed, sessionId, baseRole: ctx.baseRole,
    execDir: ctx.execDir, allowedWriteGlobs: ctx.roleCfg.allowedWriteGlobs, writeScope: ctx.validatedWriteScope,
    preDirtySnapshot: preDirty, turnStartedAtMs: ctx.managed.execStartedAt,
    alreadyAccounted: Boolean((attemptErr as { alreadyAccounted?: boolean })?.alreadyAccounted),
    isWrite: isWriteRole(ctx.baseRole), ssePartial, warnings: ctx.warnings,
  });
  ctx.accTokens = addTokens(ctx.accTokens, collected.tokens);
  if (collected.tokenPresence) ctx.managed.tokenPresence = mergeTokenPresence(ctx.managed.tokenPresence, collected.tokenPresence);
  ctx.accCostUsd += collected.costUsd;
  if (collected.summaryText) ctx.partialSummaryText = collected.summaryText;
  for (const s of collected.skillsUsed) ctx.partialSkillsUsed.add(s);
  if (collected.verifiedCommands.length > 0) {
    ctx.partialVerifiedCommands = mergeVerifiedCommands(ctx.partialVerifiedCommands, collected.verifiedCommands);
  }
  for (const f of collected.filesChanged) ctx.partialModifiedFiles.add(f);
  if (collected.boundaryViolation) ctx.priorBoundaryViolation = true;
}
