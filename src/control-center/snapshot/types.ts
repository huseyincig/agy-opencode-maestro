// Canonical snapshot types: pure TypeScript, zero runtime imports (UI-safe).
// G08: metrics are `number | null` (missing is never 0); milestones stay separate.

import type { SnapshotBatchManifest } from "../readers/batches.js";
export type { SnapshotBatchItem, SnapshotBatchManifest } from "../readers/batches.js";

export type TaskStatusLike =
  | "queued" | "running" | "needs_input" | "completed"
  | "empty" | "failed" | "timed_out" | "cancelled";
export type TaskPhaseLike = TaskStatusLike | "receiving_reasoning" | "streaming_output" | "compacting";

export type TokenField = "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite";

export interface TokenPresence {
  reported: TokenField[];
  omitted: TokenField[];
}
/** Per-field token usage where missing/omitted fields are null, never 0. */
export interface TokenUsageSnapshot {
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  total: number | null;
}

export type CostProvenance = "measured" | "unknown";

export interface CostDisplaySnapshot {
  label: string;
  kind: "measured" | "measured_zero" | "unknown";
  value: number | null;
}

export interface VerificationSnapshot {
  ok: boolean | null;
  verifiedByToolEvents?: boolean;
  commands?: string[];
  failedTests?: string[];
}

export interface AttemptSnapshot {
  seq: number;
  model: string;
  credentialLabel?: string;
  status: string;
  errorCategory?: string;
  durationMs: number | null;
  queueMs?: number | null;
  retryOfSeq?: number;
}

export interface SnapshotTaskSummary {
  taskId: string;
  workspaceId: string | null;
  instanceId: string | null;
  ownerInstanceId?: string | null;
  ownerPid?: number | null;
  role: string;
  baseRole: string;
  status: TaskStatusLike | string;
  modelUsed: string;
  actualModelUsed?: string | null;
  startedAt: number;
  executionStartedAt: number | null;
  updatedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  queueMs: number | null;
  executionMs: number | null;
  dependencyWaitMs: number | null;
  toolCount: number | null;
  tokens: TokenUsageSnapshot;
  tokenPresence?: TokenPresence | null;
  costUsd: number | null;
  costProvenance?: CostProvenance;
  costDisplay?: CostDisplaySnapshot;
  error?: string | null;
  errorCategory?: string | null;
  boundaryViolation?: boolean;
  needsReconciliation?: boolean;
  pendingQuestion?: string | null;
  turnGeneration?: number | null;
  turnGenerationLegacy: boolean;
  sessionId?: string | null;
  sessionReused?: boolean | null;
  storageTier: "hot" | "cold";
  requestedSkills?: string[];
  skillsInjected?: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
  verification: VerificationSnapshot | null;
  contractOk?: boolean | null;
  hasWorktree?: boolean;
  worktreeStatus?: { integrationState: string | null } | null;
  integrationState?: string | null;
  acceptance: "unobservable";
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  filesChanged?: string[];
  filesChangedCount: number;
  summaryExcerpt?: string;
  collaborationGroupId?: string | null;
  batchId?: string | null;
  batchItemId?: string | null;
  batchWave?: number | null;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  previousSessionIds?: string[];
  rotationReason?: string | null;
  attempts?: AttemptSnapshot[];
  liveStatus?: string | null;
  livePhase?: string | null;
  lastEventAt?: number | null;
  source: "persisted" | "live" | "live+persisted";
}

export interface SnapshotLiveRuntime {
  globalSlots: { active: number; limit: number; waiting: number };
  activeCooldowns: Array<{ scope: "provider" | "model"; key: string; untilMs: number }>;
}

export interface SnapshotToolCounts {
  read: number;
  write: number;
  shell: number;
  other: number;
}

export interface SnapshotLiveTask {
  taskId: string;
  instanceId: string;
  workspaceId: string | null;
  role: string;
  baseRole: string;
  modelUsed: string;
  status: TaskStatusLike | string;
  phase: TaskPhaseLike | string;
  startedAt: number;
  execStartedAt?: number | null;
  lastEventAt: number;
  toolCount: number | null;
  toolCounts?: SnapshotToolCounts;
  reasoningChars: number | null;
  outputChars: number | null;
  activeBackgroundJobs?: number | null;
  lastTool?: string | null;
  touchedFiles?: string[];
  touchedCount?: number | null;
  lastBreadcrumb?: string | null;
  pendingQuestion?: string | null;
  stale: boolean;
  liveness: "alive" | "alive_unverified" | "stale" | "dead" | "unknown";
}

export type PidReuseState = "verified" | "unknown" | "mismatch";

export interface SnapshotInstance {
  instanceId: string;
  pid: number | null;
  pidStartTime: string | null;
  pidReuse: PidReuseState;
  alive: boolean | null;
  liveness: "alive" | "alive_unverified" | "stale" | "dead" | "unknown";
  stale: boolean;
  updatedAt: number;
  ageMs: number | null;
  tasks: SnapshotLiveTask[];
  taskCount: number;
  runtime: SnapshotLiveRuntime | null;
}

export interface SnapshotWorkspace {
  workspaceId: string;
  label?: string;
  taskCount: number;
  liveTaskCount: number;
  instanceIds: string[];
}

export interface SnapshotLease {
  leaseId?: string;
  taskId: string;
  workspaceId: string | null;
  lockRoot?: string;
  workspaceName?: string;
  ownerPid: number | null;
  ownerInstanceId: string;
  acquiredAt: number;
  reconciling: boolean;
  stale: boolean;
  writeScope: string[];
}

export type AttentionKind =
  | "needs_input" | "boundary_violation" | "needsReconciliation"
  | "failed" | "timed_out" | "verification_failed" | "stale";

export interface AttentionItem {
  taskId: string;
  kind: AttentionKind;
  label: string;
  priority: number;
  rank: number;
  workspaceId: string | null;
  instanceId: string | null;
  status: string | null;
  at: number | null;
  message?: string | null;
}

export interface RetentionStats {
  hotCount: number;
  coldCount: number;
  totalRetained: number;
  indexBytes: number;
}

export interface SnapshotCounts {
  totalTasks: number;
  liveTasks: number;
  instances: number;
  leases: number;
  workspaces: number;
  attention: number;
  hotCount: number;
  coldCount: number;
}

export interface SnapshotSourceAsOf {
  indexAsOf: number | null;
  liveAsOf: number | null;
  leasesAsOf: number | null;
}
export interface ControlCenterSnapshot {
  seq: number;
  asOf: number;
  resync?: boolean;
  degraded?: boolean;
  workspaces: SnapshotWorkspace[];
  instances: SnapshotInstance[];
  tasks: SnapshotTaskSummary[];
  taskSummaries: SnapshotTaskSummary[];
  batches?: SnapshotBatchManifest[];
  liveTasks: SnapshotLiveTask[];
  leases: SnapshotLease[];
  attention: AttentionItem[];
  attentionItems: AttentionItem[];
  retentionStats: RetentionStats;
  counts: SnapshotCounts;
  sources: SnapshotSourceAsOf;
}

export interface SnapshotDelta {
  seq: number;
  prevSeq: number | null;
  asOf: number;
  resyncRequired?: boolean;
  taskUpserts: SnapshotTaskSummary[];
  tasksUpserted: SnapshotTaskSummary[];
  upsertedTasks: SnapshotTaskSummary[];
  taskRemovals: string[];
  tasksRemoved: string[];
  removedTaskIds: string[];
  liveTaskUpserts: SnapshotLiveTask[];
  liveTasksUpserted: SnapshotLiveTask[];
  liveTaskRemovals: string[];
  liveTasksRemoved: string[];
  instanceUpserts: SnapshotInstance[];
  instancesUpserted: SnapshotInstance[];
  instanceRemovals: string[];
  instancesRemoved: string[];
  leaseUpserts: SnapshotLease[];
  leasesUpserted: SnapshotLease[];
  leaseRemovals: string[];
  leasesRemoved: string[];
  workspaceUpserts: SnapshotWorkspace[];
  workspacesUpserted: SnapshotWorkspace[];
  workspaceRemovals: string[];
  upsertedBatches?: SnapshotBatchManifest[];
  removedBatchIds?: string[];
  degraded?: boolean;
  sources?: SnapshotSourceAsOf;
  attention: AttentionItem[];
  retentionStats: RetentionStats;
  counts: SnapshotCounts;
  changedTaskIds: string[];
  changedInstanceIds: string[];
  meta: { changedTasks: number; changedLiveTasks: number; changedInstances: number; changedLeases: number };
}

// Performance report (G08: explicit K/N denominators, missing != 0, no score)

export interface MetricStats {
  known: number;
  total: number;
  sampleDenominator: string;
  p50: number | null;
  p95: number | null;
  max: number | null;
  mean: number | null;
}

export interface CostAggregate {
  measuredCount: number;
  measuredZeroCount: number;
  unknownCount: number;
  totalKnown: number;
  total: number;
  sampleDenominator: string;
  measuredTotalUsd: number | null;
}

export interface AttemptModelAggregate {
  model: string;
  attemptCount: number;
  taskCount: number;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  skippedCount: number;
  durationMsTotal: number | null;
  durationP50Ms: number | null;
  sampleDenominator: string;
}

export interface ModelPerformanceRow {
  model: string;
  multiModelTaskCount?: number;
  taskCount: number;
  known: number;
  total: number;
  sampleDenominator: string;
  statusCounts: Record<string, number>;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  cancelledCount: number;
  needsInputCount: number;
  queueMs: MetricStats;
  executionMs: MetricStats;
  durationMs: MetricStats;
  dependencyWaitMs: MetricStats;
  fallbackCount: number;
  fallbackKnown: number;
  fallbackRatio: number | null;
  cost: CostAggregate;
  verification: { okCount: number; verifiedByToolEventsCount: number; known: number; total: number; sampleDenominator: string };
  integration: { known: number; total: number; sampleDenominator: string; states: Record<string, number> };
  acceptance: "unobservable";
  errorCategories: Record<string, number>;
}

export interface RolePerformanceRow extends Omit<ModelPerformanceRow, "model"> {
  role: string;
  baseRole: string;
}

export type SkillStage = "requested" | "injected" | "recommended" | "used";

export interface SkillStageStats {
  stage: SkillStage;
  knownCount: number;
  totalCount: number;
  sampleDenominator: string;
  taskCount: number;
  assignmentCount: number;
  distinctSkills: number;
}

export interface SkillFunnelRow {
  skill: string;
  requestedCount: number;
  injectedCount: number;
  recommendedCount: number;
  usedCount: number;
  injectedFromRequested: number | null;
  recommendedFromRequested: number | null;
  usedFromRequested: number | null;
  usedFromInjected: number | null;
}

export interface SkillsFunnelReport {
  totalTasks: number;
  stages: Record<SkillStage, SkillStageStats>;
  funnel: SkillStageStats[];
  rows: SkillFunnelRow[];
  perSkill: SkillFunnelRow[];
  conversions: {
    injectedTaskRatio: number | null;
    recommendedTaskRatio: number | null;
    usedTaskRatio: number | null;
    usedFromRequested: number | null;
    usedFromInjected: number | null;
  };
}

export interface TokenFieldReport {
  field: TokenField;
  knownCount: number;
  omittedCount: number;
  missingCount: number;
  totalCount: number;
  sampleDenominator: string;
  total: number | null;
  reportedZeroCount: number;
}

export interface TokenCacheReport {
  totalTasks: number;
  fields: Record<TokenField, TokenFieldReport>;
  input: TokenFieldReport;
  output: TokenFieldReport;
  reasoning: TokenFieldReport;
  cacheRead: TokenFieldReport;
  cacheWrite: TokenFieldReport;
  reasoningZeroCount: number;
  reasoningOmittedCount: number;
  reasoningZeroLabel: string | null;
  cacheHitRatePercent: number | null;
  cacheHitPercent: number | null;
  cacheEligibleCount: number;
  cacheSampleDenominator: string;
  cost: CostAggregate;
}

export interface ErrorCategoryRow {
  category: string;
  count: number;
  known: number;
  total: number;
  sampleDenominator: string;
  percent: number | null;
  boundaryViolationCount: number;
}

export interface PerformanceReport {
  asOf: number;
  generatedAt: number;
  rangeMs: number | null;
  totalTasks: number;
  sampleSize: number;
  totalCount: number;
  models: ModelPerformanceRow[];
  byModel: ModelPerformanceRow[];
  attemptModels?: AttemptModelAggregate[];
  roles: RolePerformanceRow[];
  byRole: RolePerformanceRow[];
  skills: SkillsFunnelReport;
  skillsFunnel: SkillsFunnelReport;
  tokens: TokenCacheReport;
  tokensCache: TokenCacheReport;
  cache: TokenCacheReport;
  errorCategories: ErrorCategoryRow[];
  errors: ErrorCategoryRow[];
  errorSummary: {
    totalErrors: number;
    boundaryViolationCount: number;
    knownCategoryCount: number;
    totalCount: number;
    sampleDenominator: string;
  };
  timing: { queueMs: MetricStats; executionMs: MetricStats; durationMs: MetricStats; dependencyWaitMs: MetricStats };
  acceptance: "unobservable";
}

export interface PerformanceFilter {
  workspaceId?: string;
  instanceId?: string;
  rangeMs?: number;
  nowMs?: number;
}
