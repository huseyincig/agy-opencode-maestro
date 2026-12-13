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
  tokens?: { input?: number | null; output?: number | null; reasoning?: number | null; cacheRead?: number | null; cacheWrite?: number | null } | null;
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
  verification?: { ok: boolean | null; commands?: string[] } | null;
  integrationState?: string | null;
  warnings?: string[];
  summaryExcerpt?: string | null;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  collaborationGroupId?: string | null;
  requestedSkills?: string[];
  skillsInjected?: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
}
