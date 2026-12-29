// Shapes rendered by the Task Detail screen (pure types, shared with detail.ts).

export interface DetailAttempt {
  seq: number;
  model: string;
  credentialLabel?: string;
  status: string;
  errorCategory?: string;
  durationMs: number | null;
  retryOfSeq?: number;
}

export interface DetailToolCounts {
  read: number;
  write: number;
  shell: number;
  other: number;
}

export interface DetailTokenUsage {
  input?: number | null;
  output?: number | null;
  reasoning?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  total?: number | null;
}

export interface DetailVerification {
  ok: boolean | null;
  commands?: string[];
  failedTests?: string[];
  verifiedByToolEvents?: boolean;
}

export interface DetailContractError {
  path: string;
  message: string;
}

export interface DetailContract {
  ok: boolean;
  data?: Record<string, unknown>;
  dataOmitted?: boolean;
  errors?: DetailContractError[];
}

export interface DetailTask {
  taskId: string;
  role: string;
  baseRole: string;
  status: string;
  modelUsed: string;
  actualModelUsed?: string | null;
  workspaceId: string | null;
  instanceId?: string | null;
  startedAt: number;
  executionStartedAt?: number | null;
  finishedAt?: number | null;
  updatedAt?: number | null;
  durationMs?: number | null;
  queueMs?: number | null;
  executionMs?: number | null;
  dependencyWaitMs?: number | null;
  toolCount?: number | null;
  tokens?: DetailTokenUsage | null;
  tokenPresence?: { reported: string[]; omitted: string[] } | null;
  costUsd?: number | null;
  costProvenance?: string;
  errorCategory?: string | null;
  error?: string | null;
  boundaryViolation?: boolean;
  needsReconciliation?: boolean;
  pendingQuestion?: string | null;
  turnGeneration?: number | null;
  turnGenerationLegacy?: boolean;
  sessionReused?: boolean;
  sessionId?: string | null;
  storageTier?: string | null;
  batchId?: string | null;
  batchWave?: number | null;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  previousSessionIds?: string[];
  rotationReason?: string | null;
  attempts?: DetailAttempt[];
  verification?: DetailVerification | null;
  contract?: DetailContract | null;
  filesChanged?: string[];
  filesChangedCount?: number;
  integrationState?: string | null;
  hasWorktree?: boolean;
  warnings?: string[];
  summaryExcerpt?: string | null;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  collaborationGroupId?: string | null;
  requestedSkills?: string[];
  skillsInjected?: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
  // Live activity projection (from snapshot liveTask/live or flat payloads).
  lastTool?: string | null;
  toolCounts?: DetailToolCounts | null;
  touchedFiles?: string[];
  touchedCount?: number | null;
  lastBreadcrumb?: string | null;
  reasoningChars?: number | null;
  outputChars?: number | null;
  activeBackgroundJobs?: number | null;
  liveStatus?: string | null;
  livePhase?: string | null;
  lastEventAt?: number | null;
  stale?: boolean;
  liveness?: string | null;
}
