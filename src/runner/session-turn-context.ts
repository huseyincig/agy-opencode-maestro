import type { OpenCodeClient, PromptFileAttachment, PromptSkillAttachment } from "../opencode/client.js";
import { isWriteRole } from "../roles.js";
import type {
  RoleId, RoleName, RoutingDecision, TaskResult, TokenUsage, VerifiedCommandRecord,
} from "../types.js";
import type { PersistedTokenPresence } from "../run-log-lock.js";
import type { TurnEventTracker } from "./session-events.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { capturePreDirtySnapshot } from "./write-audit.js";

export interface TurnParams {
  client: OpenCodeClient;
  managed: ManagedTask;
  sessionId: string;
  execDir: string;
  promptText: string;
  attempt?: number;
  files?: PromptFileAttachment[];
  revalidateFiles?: () => PromptFileAttachment[];
  skills?: PromptSkillAttachment[];
  delivery?: "steer" | "queue";
  sendPrompt: boolean;
  isReusedSession?: boolean;
  allowAutoContinue?: boolean;
  resolvedRole: RoleId;
  baseRole: RoleName;
  modelStr: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  routing?: RoutingDecision;
  skillsInjected: string[];
  skillsRecommended: string[];
  allowedWriteGlobs: string[];
  writeScope?: string[];
  maxOutputChars: number;
  logPath: string;
  warnings: string[];
  queueMs: number;
  execStartMs: number;
  priorTokens?: TokenUsage;
  priorCostUsd?: number;
  priorTokenPresence?: PersistedTokenPresence;
  priorModifiedFiles?: ReadonlySet<string>;
  priorBoundaryViolation?: boolean;
  priorSkillsUsed?: ReadonlySet<string> | string[];
  priorVerifiedCommands?: VerifiedCommandRecord[];
  onPreDirtySnapshot?: (snap: Map<string, string>) => void;
  onPartialEvidence?: (evidence: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] }) => void;
  onBaselineSnapshot?: (baseline: { count: number; ids: Set<string> }) => void;
}

export interface TurnCtx {
  state: RunnerState;
  params: TurnParams;
  client: OpenCodeClient;
  managed: ManagedTask;
  sessionId: string;
  execDir: string;
  resolvedRole: RoleId;
  baseRole: RoleName;
  signal: AbortSignal;
  waitAbort: AbortController;
  tracker: TurnEventTracker;
  preDirtySnapshot?: Map<string, string>;
  baselineMessageCount: number;
  baselineMessageIds: Set<string>;
  turnGen: number; promptDispatched: boolean; sessionConfirmedTerminal: boolean;
  autoContinue?: { tokens: TokenUsage; costUsd: number; skillsUsed: string[]; verifiedCommands: VerifiedCommandRecord[]; summaryLen: number; toolCalls: number; streamTruncated: boolean; finishReason?: string; tokenPresence?: PersistedTokenPresence };
}

export function createTurnContext(state: RunnerState, params: TurnParams): TurnCtx {
  const { client, managed, sessionId, execDir, resolvedRole, baseRole } = params;
  const preDirtySnapshot = isWriteRole(baseRole) ? capturePreDirtySnapshot(execDir) : undefined;
  if (preDirtySnapshot) params.onPreDirtySnapshot?.(preDirtySnapshot);
  managed.confirmedTouchedPaths.clear();
  managed.confirmedTouchedPathsAt = new Map<string, number>();
  managed.execStartedAt = params.execStartMs;
  if (managed.executionStartedAt === undefined) managed.executionStartedAt = params.execStartMs;
  if (managed.turnStartedAt === undefined) managed.turnStartedAt = managed.startedAt ?? params.execStartMs;
  managed.reasoningChars = 0;
  managed.outputChars = 0;
  managed.activeToolCalls = 0;
  managed.activeBackgroundJobs = 0;
  return {
    state, params, client, managed, sessionId, execDir, resolvedRole, baseRole,
    signal: managed.abortController.signal,
    waitAbort: new AbortController(),
    tracker: undefined as unknown as TurnEventTracker,
    preDirtySnapshot,
    baselineMessageCount: 0,
    baselineMessageIds: new Set(),
    turnGen: 0,
    promptDispatched: !params.sendPrompt,
    sessionConfirmedTerminal: false,
  };
}

/** F03: keep the managed task's confirmed-terminal flag in sync with the turn. */
export function markSessionConfirmed(ctx: TurnCtx): void {
  ctx.sessionConfirmedTerminal = true;
  ctx.managed.confirmedSessionTerminal = true;
}

export type { TaskResult };
