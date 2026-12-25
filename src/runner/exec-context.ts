import type { BatchSlotLimiter } from "../batch.js";
import { loadEffectiveConfig } from "../config.js";
import { createExecutionDeadline, emptyTokens } from "./helpers.js";
import { safeRunLogAppend, type ExecCtx } from "./execution-helpers.js";
import { captureLineage } from "./lineage.js";
import type { ManagedTask, RunnerState, TaskInput } from "./types.js";

export function createExecContext(
  state: RunnerState, managed: ManagedTask, input: TaskInput, batchLimiter?: BatchSlotLimiter,
): ExecCtx {
  // G02: capture bounded lineage before any prompt launch so it survives failure/cancel/restart.
  captureLineage(managed, input);
  const configCapturedAtMs = Date.now();
  const userPolicy = loadEffectiveConfig({ dataDir: state.dataDir, strictUserPolicy: true });
  const config = loadEffectiveConfig({ dataDir: state.dataDir, cwd: managed.cwd, strictUserPolicy: true });
  managed.stallThresholdMs = config.stallThresholdMs;
  const maxOutputChars = input.maxOutputChars ?? config.maxOutputChars;
  const explicitTimeout = input.timeoutMs !== undefined;
  const timeoutMs = Math.max(50, Math.min(1_800_000, Math.trunc(input.timeoutMs ?? 120_000)));
  const hardCapMs = typeof input.hardCapMs === "number" && Number.isFinite(input.hardCapMs) ? input.hardCapMs : undefined;
  const warnings: string[] = [...config.warnings];
  const logPath = state.runLogs.getLogPath(managed.taskId);
  const deadline = createExecutionDeadline({
    managed, baseTimeoutMs: timeoutMs, explicitTimeout, hardCapMs,
    onExtend: ({ extendedByMs, totalExtendedMs, totalBudgetMs, count }) => {
      const logMsg = `Granted +${Math.round(extendedByMs / 1000)}s streaming finish grace (#${count}, +${Math.round(totalExtendedMs / 1000)}s total, cap ${Math.round(totalBudgetMs / 1000)}s) while worker actively streamed final output.`;
      safeRunLogAppend(state, managed.taskId, { ts: new Date().toISOString(), type: "progress", summary: logMsg }, warnings);
    },
    onWrapUp: ({ remainingMs }) => {
      if (!managed.sessionId) return;
      const secs = Math.round(remainingMs / 1000);
      const warnMsg = `Final wrap-up cue sent near execution deadline (~${secs}s remaining); verify summary and changed files before assuming full completion.`;
      warnings.push(warnMsg);
      const steerText = `Approaching execution time limit (~${secs}s remaining). Stop starting new tool calls and write your concise final response now with verified findings, changed paths, and remaining gaps.`;
      safeRunLogAppend(
        state, managed.taskId,
        { ts: new Date().toISOString(), type: "progress", summary: `Sent final wrap-up cue (~${secs}s remaining)` },
        warnings,
      );
      void state.getClient().then((c) => c.promptSession(managed.sessionId!, { text: steerText, delivery: "steer" }, AbortSignal.timeout(5000))).catch(() => undefined);
    },
  });
  return {
    state, managed, input, batchLimiter, userPolicy, config, configCapturedAtMs, maxOutputChars, warnings, logPath, deadline,
    routing: undefined, resolvedRole: managed.role, baseRole: managed.baseRole, fallbackRoleModel: "",
    fallbackUsed: false, fallbackReason: undefined, execDir: managed.cwd, worktreeRepoRoot: undefined,
    accTokens: emptyTokens(), accCostUsd: 0, skillsInjected: [], skillsRecommended: [], nativeSkillAttachments: [], skillBodies: [],
    partialSkillsUsed: new Set(), partialVerifiedCommands: [], partialSummaryText: "", firstExecStartMs: undefined,
    lastQueueMs: undefined, partialModifiedFiles: new Set(), priorBoundaryViolation: false,
    releaseOuterWriteLock: null, roleCfg: undefined as unknown as ExecCtx["roleCfg"],
    resolvedAgent: undefined, permissions: [], roleInstructions: "", attemptCandidates: [],
    lastError: undefined, goAccountRotations: 0, dispatchSeq: 0, validatedContextFiles: undefined, validatedWriteScope: undefined,
    useCodeWorktree: false, isWriteTask: false, needsWriteLock: false,
    client: undefined as unknown as ExecCtx["client"], combinedUpstreamContext: undefined, fencedDiff: undefined,
  };
}
