import type { PersistedTokenPresence } from "../run-log-lock.js";
import { fenceUntrustedContent, redactText } from "../security.js";
import {
  attachFullVerifiedCommands,
  compactVerifiedCommand,
  getFullVerifiedCommands,
  hasUnquotedShellControlOperators,
  type RecordedCommand,
  recordedTarget,
  supersedesPrevious,
  type VerificationTarget,
} from "../structured-verification.js";
import type { StructuredVerification, TaskResult, VerifiedCommandRecord } from "../types.js";
import { safeRunLogAppend, type ExecCtx } from "./execution-helpers.js";
import { isRetryableProviderError } from "./helpers.js";
import { runSessionTurn, type TurnParams } from "./session-turn.js";
import type { RunnerState } from "./types.js";

const MIN_REPAIR_BUDGET_MS = 30_000;
const MAX_REPAIR_EVIDENCE_CHARS = 2_800;

type OutcomeWithExtras = TaskResult & { tokenPresence?: PersistedTokenPresence };

function maxRepairTurns(ctx: ExecCtx): number {
  const stateCap = (ctx.state as RunnerState & {
    config?: { maxVerificationRepairTurns?: number };
  }).config?.maxVerificationRepairTurns;
  const configured = ctx.config?.maxVerificationRepairTurns ?? stateCap ?? 1;
  const numeric = typeof configured === "number" && Number.isFinite(configured) ? configured : 1;
  return Math.max(0, Math.min(3, Math.trunc(numeric)));
}

/** Remaining total deadline from the existing controller; repair turns never restart the clock. */
function remainingDeadlineMs(ctx: ExecCtx, now = Date.now()): number {
  const startedAt = ctx.firstExecStartMs ?? ctx.managed.executionStartedAt ?? ctx.managed.execStartedAt ?? now;
  const elapsed = Math.max(0, now - startedAt);
  return Math.max(0, ctx.deadline.getEffectiveBudgetMs() - elapsed);
}

function cloneVerification(verification: StructuredVerification): StructuredVerification {
  const cloned: StructuredVerification = {
    ...verification,
    failingTests: [...(verification.failingTests ?? [])],
    ...(verification.verifiedCommands
      ? { verifiedCommands: verification.verifiedCommands.map((cmd) => ({ ...cmd })) }
      : {}),
  };
  return attachFullVerifiedCommands(
    cloned,
    getFullVerifiedCommands(verification).map((cmd) => ({ ...cmd })),
  );
}

function isFailingVerification(outcome: TaskResult): boolean {
  return outcome.structured?.verification?.ok === false;
}

function isFailingContract(ctx: ExecCtx, outcome: TaskResult): boolean {
  return Boolean(ctx.input.outputContract) && outcome.structured?.contract?.ok === false;
}

function isVerificationRepairRole(ctx: ExecCtx): boolean {
  return ctx.baseRole === "coder" || ctx.baseRole === "designer";
}

function isRepairTriggered(ctx: ExecCtx, outcome: TaskResult): boolean {
  if (isFailingVerification(outcome) && isVerificationRepairRole(ctx)) return true;
  return isFailingContract(ctx, outcome);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRetryableOrAbortFailure(ctx: ExecCtx, err: unknown): boolean {
  if (ctx.managed.abortController.signal.aborted) return true;
  if (isRetryableProviderError(err)) return true;
  return /(?:^|\b)(?:timeout|timed out|cancelled|canceled)(?:\b|$)/i.test(errorMessage(err));
}

function latestTargetStatuses(commands: VerifiedCommandRecord[] | undefined): Array<{
  target: VerificationTarget;
  command: string;
  exitCode?: number;
}> {
  const latest = new Map<string, { target: VerificationTarget; command: string; exitCode?: number }>();
  for (const command of commands ?? []) {
    const target = recordedTarget(command);
    latest.set(target.key, { target, command: command.command, exitCode: command.exitCode });
  }
  return Array.from(latest.values());
}

function hasObservedFailingCommands(verification: StructuredVerification | undefined): boolean {
  return getFullVerifiedCommands(verification).some(
    (command) => typeof command.exitCode === "number" && command.exitCode !== 0,
  );
}

export function failingTargetsFor(verification: StructuredVerification | undefined): VerificationTarget[] {
  return latestTargetStatuses(getFullVerifiedCommands(verification))
    .filter((entry) =>
      // A compound command classifies as "other" but may hide a real check; only its own rerun clears it.
      (entry.target.family !== "other" || entry.target.key.startsWith("truncated:") ||
        hasUnquotedShellControlOperators(entry.command)) &&
      typeof entry.exitCode === "number" &&
      entry.exitCode !== 0)
    .map((entry) => entry.target);
}

function passingCommandsOf(verification: StructuredVerification): VerifiedCommandRecord[] {
  return getFullVerifiedCommands(verification).filter((command) => command.exitCode === 0);
}

export function targetCoveredBy(previousTarget: VerificationTarget, passingCommands: VerifiedCommandRecord[]): boolean {
  return passingCommands.some((command) => {
    const nextTarget = recordedTarget(command);
    if (nextTarget.key === previousTarget.key) return true;
    // A truncated pass clears only its identical command.
    return !nextTarget.key.startsWith("truncated:") && supersedesPrevious(previousTarget, nextTarget);
  });
}

function repairVerificationAccepted(
  next: StructuredVerification,
  failingTargets: readonly VerificationTarget[],
  hadObservedFailure: boolean,
): boolean {
  if (next.ok !== true) return false;
  if (!hadObservedFailure) return true;
  if (next.verifiedByToolEvents !== true) return false;
  if (failingTargets.length === 0) return true;
  const passingCommands = passingCommandsOf(next);
  return failingTargets.every((previousTarget) => targetCoveredBy(previousTarget, passingCommands));
}

function mergePreservedVerification(
  preserved: StructuredVerification,
  current: StructuredVerification | undefined,
): StructuredVerification {
  const base = cloneVerification(preserved);
  const merged: VerifiedCommandRecord[] = [];
  const seen = new Set<string>();
  const push = (command: VerifiedCommandRecord): void => {
    const identity = (command as RecordedCommand).commandHash ?? command.command;
    const key = `${identity}\u0000${command.exitCode ?? ""}\u0000${command.status ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(command);
  };
  const preservedCommands = getFullVerifiedCommands(preserved);
  const currentCommands = getFullVerifiedCommands(current);
  for (const command of preservedCommands) {
    if (typeof command.exitCode === "number" && command.exitCode !== 0) push(command);
  }
  for (const command of currentCommands) {
    if (command.exitCode === 0) push(command);
  }
  for (const command of currentCommands) {
    if (typeof command.exitCode === "number" && command.exitCode !== 0) push(command);
  }
  for (const command of preservedCommands) push(command);
  const out: StructuredVerification = { ...base, ok: false };
  if (merged.length > 0 || base.verifiedCommands !== undefined) {
    out.verifiedCommands = merged.slice(0, 30).map(compactVerifiedCommand);
  }
  return attachFullVerifiedCommands(out, merged.map((command) => ({ ...command })));
}

function preserveCompletedOutcome(
  prior: TaskResult,
  repairOutcome: TaskResult | null,
): TaskResult {
  if (!repairOutcome) return prior;
  const repairExt = repairOutcome as OutcomeWithExtras;
  return {
    ...prior,
    tokens: repairOutcome.tokens,
    costUsd: repairOutcome.costUsd,
    ...(repairExt.tokenPresence ? { tokenPresence: repairExt.tokenPresence } : {}),
    filesChanged: Array.from(new Set([...prior.filesChanged, ...repairOutcome.filesChanged])),
  };
}

function isRepairEligible(ctx: ExecCtx, outcome: TaskResult): boolean {
  return (
    outcome.status === "completed" &&
    !outcome.boundaryViolation &&
    !outcome.pendingQuestion &&
    !ctx.managed.needsReconciliation &&
    !ctx.managed.abortController.signal.aborted
  );
}

function collectRepairEvidence(ctx: ExecCtx, outcome: TaskResult): { reasons: string[]; lines: string[] } {
  const reasons: string[] = [];
  const lines: string[] = [];
  const verification = outcome.structured?.verification;
  if (verification?.ok === false) {
    reasons.push("verification.ok=false");
    lines.push("Failing verification evidence:");
    const failingCommands = (verification.verifiedCommands ?? []).filter(
      (cmd) => typeof cmd.exitCode === "number" && cmd.exitCode !== 0,
    );
    for (const cmd of failingCommands.slice(0, 5)) {
      const command = redactText(cmd.command).replace(/\s+/g, " ").trim();
      lines.push(`- Command: ${command} (exit code ${cmd.exitCode})`);
      if (cmd.outputExcerpt) {
        const excerpt = redactText(cmd.outputExcerpt).replace(/\s+/g, " ").slice(0, 360);
        lines.push(`  Output excerpt: ${excerpt}`);
      }
    }
    if ((verification.failingTests?.length ?? 0) > 0) {
      const tests = verification.failingTests.slice(0, 10).map((t) => `"${redactText(t)}"`).join(", ");
      lines.push(`- Failing tests: ${tests}`);
    }
    if (verification.failed !== undefined || verification.passed !== undefined || verification.skipped !== undefined) {
      lines.push(
        `- Reported tests: passed=${verification.passed ?? 0}, failed=${verification.failed ?? 0}, skipped=${verification.skipped ?? 0}`,
      );
    }
    if (failingCommands.length === 0 && (verification.failingTests?.length ?? 0) === 0) {
      lines.push("- Verification reported ok=false; inspect the workspace and rerun the relevant checks.");
    }
  }
  const contract = outcome.structured?.contract;
  if (Boolean(ctx.input.outputContract) && contract?.ok === false) {
    reasons.push(`outputContract validation failed (${contract.errors?.length ?? 0} error(s))`);
    lines.push("OutputContract validation errors:");
    for (const error of (contract.errors ?? []).slice(0, 8)) {
      lines.push(`- ${redactText(error.path)}: ${redactText(error.message)}`);
    }
    if ((contract.errors?.length ?? 0) === 0) {
      lines.push("- No valid fenced ```json object matching the requested outputContract was found.");
    }
  }
  return { reasons, lines };
}

function buildRepairPrompt(ctx: ExecCtx, outcome: TaskResult, turnNumber: number, maxTurns: number): string {
  const { reasons, lines } = collectRepairEvidence(ctx, outcome);
  const evidence = fenceUntrustedContent(
    "REPAIR EVIDENCE",
    lines.join("\n").slice(0, MAX_REPAIR_EVIDENCE_CHARS),
  ).fenced;
  const scope =
    ctx.validatedWriteScope && ctx.validatedWriteScope.length > 0
      ? ` (${ctx.validatedWriteScope.join(", ")})`
      : "";
  const contractLine = Boolean(ctx.input.outputContract) && outcome.structured?.contract?.ok === false
    ? ["- Return a valid final fenced ```json object that satisfies the requested outputContract."]
    : [];
  return [
    `Automatic verification repair turn ${turnNumber}/${maxTurns}: the previous turn completed but ${reasons.join(" and ")}.`,
    "",
    evidence,
    "",
    "Repair instructions:",
    "- Diagnose the root cause from the failing evidence above.",
    `- Apply the fix only within your assigned writeScope${scope}.`,
    "- Re-run the failing verification check(s) and confirm each exits 0; report the command and observed exit code.",
    ...contractLine,
    "- If a failing check is caused by out-of-scope files, concurrent sibling edits, or an environment blocker outside your assigned writeScope, you MUST report the failure clearly with evidence in a normal completed response.",
    "- You MUST NOT emit [NEEDS_INPUT] merely because another file is outside your writeScope; reserve [NEEDS_INPUT] only for genuine ambiguity blocking your own in-scope work.",
    "- Never fabricate results, weaken or skip checks, or claim success without observed exit 0.",
  ].join("\n");
}

/**
 * Runs bounded same-session verification/outputContract repair turns while the
 * original execution slots, write lease, session and shared deadline remain active.
 */
export async function applyVerificationRepair(
  ctx: ExecCtx,
  baseParams: TurnParams,
  initialOutcome: TaskResult,
): Promise<TaskResult> {
  const maxTurns = maxRepairTurns(ctx);
  if (maxTurns === 0) return initialOutcome;
  if (!isRepairEligible(ctx, initialOutcome)) return initialOutcome;
  if (!isRepairTriggered(ctx, initialOutcome)) return initialOutcome;

  const warningsBefore = ctx.warnings.length;
  let current = initialOutcome;
  let repairTurns = 0;
  const initialVerificationFailing =
    isVerificationRepairRole(ctx) && isFailingVerification(initialOutcome);
  let verificationTriggered = initialVerificationFailing;
  const pinnedTargets = new Map<string, VerificationTarget>();
  let pinnedHadObservedFailure = false;
  const pinFailingVerification = (verification: StructuredVerification | undefined): void => {
    if (!verification) return;
    if (hasObservedFailingCommands(verification)) pinnedHadObservedFailure = true;
    for (const target of failingTargetsFor(verification)) {
      if (!pinnedTargets.has(target.key)) pinnedTargets.set(target.key, target);
    }
  };
  let lastFailingVerification: StructuredVerification | undefined;
  if (initialVerificationFailing) {
    pinFailingVerification(initialOutcome.structured?.verification);
    lastFailingVerification = cloneVerification(initialOutcome.structured!.verification!);
  }
  const accumulatedFiles = new Set<string>(initialOutcome.filesChanged);
  let lastRepairCoverageRejected = false;

  while (repairTurns < maxTurns) {
    if (!isRepairEligible(ctx, current)) break;
    const verificationFailing = isVerificationRepairRole(ctx) && isFailingVerification(current);
    const contractFailing = isFailingContract(ctx, current);
    if (!verificationFailing && !contractFailing) break;
    if (verificationFailing) {
      verificationTriggered = true;
      pinFailingVerification(current.structured?.verification);
      lastFailingVerification = cloneVerification(current.structured!.verification!);
    }
    lastRepairCoverageRejected = false;
    const remainingMs = remainingDeadlineMs(ctx);
    if (remainingMs < MIN_REPAIR_BUDGET_MS) {
      ctx.warnings.push(
        `Automatic verification repair skipped after ${repairTurns}/${maxTurns} turn(s): remaining deadline budget ${remainingMs}ms is below ${MIN_REPAIR_BUDGET_MS}ms.`,
      );
      break;
    }
    const turnNumber = repairTurns + 1;
    const { reasons } = collectRepairEvidence(ctx, current);
    const prompt = buildRepairPrompt(ctx, current, turnNumber, maxTurns);
    const repairWarning =
      `Automatic verification repair turn ${turnNumber}/${maxTurns} started in the same session: ${reasons.join(" and ")}.`;
    ctx.warnings.push(repairWarning);
    safeRunLogAppend(
      ctx.state,
      ctx.managed.taskId,
      {
        ts: new Date().toISOString(),
        type: "progress",
        summary: repairWarning,
        data: {
          repairTurn: turnNumber,
          maxRepairTurns: maxTurns,
          sessionId: baseParams.sessionId,
          reasons,
        },
      },
      ctx.warnings,
    );
    const currentExt = current as OutcomeWithExtras;
    const repairParams: TurnParams = {
      ...baseParams,
      promptText: prompt,
      sendPrompt: true,
      isReusedSession: true,
      delivery: "steer",
      allowAutoContinue: false,
      files: undefined,
      revalidateFiles: undefined,
      skills: undefined,
      priorTokens: current.tokens,
      priorCostUsd: current.costUsd,
      priorTokenPresence: currentExt.tokenPresence ?? ctx.managed.tokenPresence,
      priorModifiedFiles: new Set(accumulatedFiles),
      priorBoundaryViolation: current.boundaryViolation === true,
      priorSkillsUsed: current.skillsUsed ?? Array.from(ctx.partialSkillsUsed),
      priorVerifiedCommands:
        current.structured?.verification?.verifiedCommands ?? ctx.partialVerifiedCommands,
      ...(ctx.input.outputContract ? { outputContract: ctx.input.outputContract } : {}),
      onPreDirtySnapshot: undefined,
      onPartialEvidence: undefined,
      onBaselineSnapshot: undefined,
    };
    let repaired: TaskResult;
    try {
      repaired = await runSessionTurn(ctx.state, repairParams);
    } catch (err) {
      repairTurns = turnNumber;
      if (isRetryableOrAbortFailure(ctx, err)) throw err;
      ctx.warnings.push(
        `Automatic verification repair turn ${turnNumber}/${maxTurns} did not complete cleanly (${redactText(errorMessage(err))}); preserving prior completed outcome and failing verification evidence.`,
      );
      break;
    }
    repairTurns = turnNumber;
    for (const file of repaired.filesChanged) accumulatedFiles.add(file);
    const repairedOutcome: TaskResult = { ...repaired, filesChanged: Array.from(accumulatedFiles) };
    if (repairedOutcome.status === "empty") {
      current = preserveCompletedOutcome(current, repairedOutcome);
      ctx.warnings.push(
        `Automatic verification repair turn ${turnNumber}/${maxTurns} returned an empty response and did not complete cleanly; preserving prior completed outcome and failing verification evidence.`,
      );
      break;
    }
    if (
      repairedOutcome.status === "failed" &&
      repairedOutcome.error &&
      !repairedOutcome.boundaryViolation &&
      !isRetryableOrAbortFailure(ctx, repairedOutcome.error)
    ) {
      current = preserveCompletedOutcome(current, repairedOutcome);
      ctx.warnings.push(
        `Automatic verification repair turn ${turnNumber}/${maxTurns} did not complete cleanly (${redactText(repairedOutcome.error)}); preserving prior completed outcome and failing verification evidence.`,
      );
      break;
    }
    let nextOutcome = repairedOutcome;
    const nextVerification = nextOutcome.structured?.verification;
    if (
      verificationFailing &&
      lastFailingVerification &&
      nextVerification?.ok === true
    ) {
      const failingTargets = Array.from(pinnedTargets.values());
      if (!repairVerificationAccepted(nextVerification, failingTargets, pinnedHadObservedFailure)) {
        const passingCommands = passingCommandsOf(nextVerification);
        const unresolvedTargets = failingTargets
          .filter((target) => !targetCoveredBy(target, passingCommands))
          .map((target) => target.key);
        lastRepairCoverageRejected = true;
        ctx.warnings.push(
          `Automatic verification repair turn ${turnNumber}/${maxTurns} claimed verification.ok=true without passing tool coverage for original failing target(s)${unresolvedTargets.length > 0 ? `: ${unresolvedTargets.join(", ")}` : ""}; rejecting false pass and preserving verification.ok=false.`,
        );
        nextOutcome = {
          ...nextOutcome,
          structured: {
            ...(nextOutcome.structured ?? {}),
            verification: mergePreservedVerification(lastFailingVerification, nextVerification),
          },
        };
      } else {
        lastFailingVerification = undefined;
        verificationTriggered = false;
      }
    }
    current = nextOutcome;
    if (isVerificationRepairRole(ctx) && isFailingVerification(current)) {
      verificationTriggered = true;
      pinFailingVerification(current.structured?.verification);
      lastFailingVerification = cloneVerification(current.structured!.verification!);
    }
    if (current.status !== "completed" || current.boundaryViolation || current.pendingQuestion) break;
  }

  if (repairTurns > 0) {
    if (verificationTriggered && current.structured?.verification?.ok !== true && lastFailingVerification) {
      current = {
        ...current,
        structured: {
          ...(current.structured ?? {}),
          verification: mergePreservedVerification(
            lastFailingVerification,
            current.structured?.verification,
          ),
        },
      };
      if (!lastRepairCoverageRejected) {
        ctx.warnings.push(
          `Verification remained unresolved after automatic repair turn ${repairTurns}: the repair turn did not produce verification.ok === true; preserving prior failing verification evidence.`,
        );
      }
    }
    const verificationStillFailing = isVerificationRepairRole(ctx) && current.structured?.verification?.ok === false;
    const contractStillFailing = Boolean(ctx.input.outputContract) && current.structured?.contract?.ok === false;
    if (current.status === "needs_input") {
      ctx.warnings.push(
        `Automatic verification repair turn ${repairTurns}/${maxTurns} paused for input (needs_input); answer via aom_steer_task or close via aom_cancel_task.`,
      );
    } else if (verificationStillFailing || contractStillFailing) {
      const failing: string[] = [];
      if (verificationStillFailing) failing.push("verification.ok=false");
      if (contractStillFailing) failing.push("outputContract failed");
      ctx.warnings.push(
        `Automatic verification repair exhausted after ${repairTurns}/${maxTurns} turn(s); ${failing.join(" and ")} remains unresolved and the task is not verified.`,
      );
    }
  }

  if (ctx.warnings.length !== warningsBefore || repairTurns > 0) {
    return { ...current, warnings: ctx.warnings.map((w) => redactText(w)) };
  }
  return current;
}
