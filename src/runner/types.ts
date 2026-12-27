import type { BatchSlotLimiter } from "../batch.js";
import type { LiveStatusWriter } from "../live-status.js";
import type { FileOwnershipLockManager } from "../locks.js";
import type { ModelCatalogService, ProviderCooldownTracker } from "../models.js";
import type { OpenCodeClient } from "../opencode/client.js";
import type { OpenCodeGoQuotaRotator } from "../opencode/go-quota.js";
import type { RunLogStore } from "../run-log.js";
import type {
  EffortLevel,
  EffortOption,
  GitDiffScope,
  OutputFormat,
  RoleId,
  RoleName,
  RoleOption,
  RoutingDecision,
  TaskPhase,
  TaskResult,
  TaskStatus,
  WorktreeIntegrationState,
} from "../types.js";
import type { PersistedAttemptRecord, PersistedLineageFields, PersistedTokenPresence } from "../run-log-lock.js";
import type { AsyncSemaphore } from "./admission.js";

export type { PersistedAttemptRecord, PersistedLineageFields, PersistedTokenPresence };
import type { CollaborationStore } from "./collaboration.js";
import type { HandoffSource } from "./handoff.js";

export interface TaskInput {
  id?: string;
  role?: RoleOption;
  effort?: EffortOption;
  prompt: string;
  cwd?: string;
  model?: string;
  strictExplicitModel?: boolean;
  agent?: string;
  skills?: string[];
  attachments?: string[];
  contextFiles?: string[];
  writeScope?: string[];
  useWorktree?: boolean;
  worktreeBase?: "head" | "working-tree";
  handoffFromTaskIds?: string[];
  /** Already-launched taskIds that must succeed before this task may acquire any execution resource. */
  dependsOnTaskIds?: string[];
  collaborationGroupId?: string;
  outputFormat?: OutputFormat;
  maxOutputChars?: number;
  timeoutMs?: number;
  /** Internal runtime hard cap (e.g. remaining batch deadline); not exposed in public MCP schemas. */
  hardCapMs?: number;
  gitDiffScope?: GitDiffScope;
  upstreamContext?: string;
  /** Internal structured evidence from upstream tasks; rendered through the unified handoff budget. */
  upstreamSources?: HandoffSource[];
  batchId?: string;
  batchItemId?: string;
  batchWave?: number;
}

export interface ToolCounts {
  read: number;
  write: number;
  shell: number;
  other: number;
}

export interface CompactTaskResultSummary {
  status: TaskStatus;
  summaryChars: number;
  summaryExcerpt?: string;
  filesChangedCount?: number;
}

export interface TaskSnapshot {
  taskId: string;
  sessionId?: string;
  role: RoleId;
  baseRole: RoleName;
  status: TaskStatus;
  phase: TaskPhase;
  modelUsed?: string;
  worktreePath?: string;
  elapsedMs: number;
  queueMs?: number;
  executionMs?: number;
  lastEventAgeMs: number;
  stale: boolean;
  staleWarning?: string;
  pendingQuestion?: string;
  toolCount: number;
  lastTool?: string;
  touchedFiles?: string[];
  touchedCount?: number;
  toolCounts?: ToolCounts;
  resultSummary?: CompactTaskResultSummary;
  permissionRejectionCount?: number;
  reasoningChars?: number;
  outputChars?: number;
  activeTools?: number;
  activeBackgroundJobs?: number;
  recentBreadcrumbs: string[];
  result?: TaskResult;
  waitingForTaskIds?: string[];
  waitReason?: string;
  dependencyWaitMs?: number;
}

export type { WorktreeIntegrationState };

export interface WorktreeInfo {
  taskId: string;
  worktreePath: string;
  dirty: boolean;
  changedFiles: string[];
  worktreeBase?: "head" | "working-tree";
  baseRevision?: string;
  currentMainHead?: string;
  headDrifted?: boolean;
  unintegratedCommitCount?: number;
  integrationState: WorktreeIntegrationState;
}

export interface ManagedTask extends PersistedLineageFields {
  taskId: string;
  role: RoleId;
  baseRole: RoleName;
  cwd: string;
  lockRoot?: string;
  mcpRoots?: string[];
  workspaceRoots?: string[];
  worktreePath?: string;
  worktreeExecDir?: string;
  worktreeBase?: "head" | "working-tree";
  worktreeBaseRevision?: string;
  worktreeBaselineTree?: string;
  /** Set when a worktree is removed so a subsequent steer rotates out of the deleted directory. */
  sessionDirectoryChanged?: boolean;
  allowedWriteGlobs?: string[];
  writeScope?: string[];
  writeScopeRecorded: boolean;
  collaborationGroupId?: string;
  agent?: string;
  explicitAgent?: string;
  requestedSkills?: string[];
  /** True when hydrated from a record that predates task-specific requestedSkills tracking. */
  legacySkillsUntracked?: boolean;
  resolvedEffort?: EffortLevel;
  sourceRevision?: string;
  fileFingerprints?: Record<string, string>;
  hydratedFromDisk?: boolean;
  sessionId?: string;
  /** Genuine outcome: true only when a resume actually reused the existing OpenCode session (F09). */
  sessionReused?: boolean;
  modelUsed: string;
  permissionHash?: string;
  stallThresholdMs: number;
  status: TaskStatus;
  phase: TaskPhase;
  pendingQuestion?: string;
  needsReconciliation?: boolean;
  confirmedSessionTerminal?: boolean;
  writeLeaseId?: string;
  turnGeneration: number;
  activeTurnGeneration?: number;
  steerSeq?: number;
  confirmedTouchedPaths: Set<string>;
  confirmedTouchedPathsAt?: Map<string, number>;
  startedAt: number;
  executionStartedAt?: number;
  tokenPresence?: PersistedTokenPresence;
  attempts?: PersistedAttemptRecord[];
  turnStartedAt?: number;
  execStartedAt?: number;
  finishedAt?: number;
  lastEventAt: number;
  lastProgressAt?: number;
  toolCount: number;
  permissionRejectionCount?: number;
  reasoningChars?: number;
  outputChars?: number;
  activeToolCalls?: number;
  activeBackgroundJobs?: number;
  timeoutExtendedMs?: number;
  budgetExtensions?: number;
  lastTool?: string;
  toolCounts?: ToolCounts;
  recentBreadcrumbs: string[];
  abortController: AbortController;
  resumePrepPromise?: Promise<unknown>;
  lifecycleTransition?: Promise<unknown>;
  promise: Promise<TaskResult>;
  result?: TaskResult;
  waitingForTaskIds?: string[];
  waitReason?: string;
  dependencyWaitMs?: number;
}

export interface ReconcileResult {
  status: "clean" | "quarantined" | "unknown";
  checked: number;
  interrupted: string[];
  quarantined: string[];
}

export interface HydratedInFlightSession {
  taskId: string;
  sessionId: string;
  baseRole: RoleName;
  execDir: string;
  workspaceRoots?: string[];
  leaseId?: string;
  ownerInstanceId?: string;
  ownerPid?: number;
}

export interface RunnerState {
  instanceId: string;
  dataDir: string;
  pluginRoot?: string;
  getClient: () => Promise<OpenCodeClient>;
  models: ModelCatalogService;
  cooldowns: ProviderCooldownTracker;
  goQuotaRotator: OpenCodeGoQuotaRotator;
  runLogs: RunLogStore;
  liveStatus: LiveStatusWriter;
  semaphore: AsyncSemaphore;
  workspaceSemaphores: Map<string, AsyncSemaphore>;
  modelSemaphores: Map<string, AsyncSemaphore>;
  fileLocks: FileOwnershipLockManager;
  inflightInterrupts: Map<string, Promise<boolean>>;
  resumingTasks: Set<string>;
  integratingTasks?: Set<string>;
  resumeSignals?: Map<string, Set<() => void>>;
  progressListeners?: Set<(taskId: string) => void>;
  tasks: Map<string, ManagedTask>;
  /** Present on every runner-created state; optional only for lightweight test fixtures. */
  collaboration?: CollaborationStore;
  hydratedInFlightSessions: HydratedInFlightSession[];
  reconcilePromise: Promise<ReconcileResult> | null;
  maxRetainedTasks: number;
}

export interface RunSyncOptions {
  signal?: AbortSignal;
  mcpRoots?: string[];
  allowCwdFallback?: boolean;
  batchLimiter?: BatchSlotLimiter;
  onTaskLaunched?: (taskId: string) => void;
}
