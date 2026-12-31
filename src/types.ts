import type { OutputContractPresetName } from "./output-contract-presets.js";

export const ROLE_NAMES = [
  "explorer",
  "architect",
  "sentinel",
  "coder",
  "designer",
  "writer",
  "vision",
] as const;

export type RoleName = (typeof ROLE_NAMES)[number];

export type RoleId = string;

export type RoleOption = "auto" | RoleId;

export type EffortLevel = "fast" | "balanced" | "deep";

export type EffortOption = "auto" | EffortLevel;

export type EffortVariantMap = Partial<Record<EffortLevel, string | null>>;

export interface RoutingDecision {
  requestedRole: RoleOption;
  resolvedRole: RoleId;
  baseRole: RoleName;
  requestedEffort: EffortOption;
  resolvedEffort: EffortLevel;
  preferredVariant?: string;
  autoSelectedSkills: string[];
  reason: string;
}

export type OutputFormat = "summary" | "structured" | "bullets";

export type TaskStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "completed"
  | "empty"
  | "failed"
  | "timed_out"
  | "cancelled";

export type TaskPhase =
  | "queued"
  | "running"
  | "receiving_reasoning"
  | "streaming_output"
  | "compacting"
  | "needs_input"
  | "completed"
  | "empty"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface TaskProgressInfo {
  phase: TaskPhase;
  reasoningChars: number;
  outputChars: number;
  activeTools: number;
  activeBackgroundJobs: number;
  lastEventAgeMs: number;
  timeoutExtendedMs?: number;
  budgetExtensions?: number;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export interface ModelRef {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface ModelInfo {
  id: string;
  providerID: string;
  modelID: string;
  name: string;
  isFree: boolean;
  contextLimit?: number;
  supportsTools: boolean;
  inputModalities?: string[];
  variants: string[];
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface GitDiffScope {
  mode: "working-tree" | "branch";
  baseRef?: string;
  excludeLockfiles?: boolean;
  excludePaths?: string[];
  maxChars?: number;
}

export interface StructuredFinding {
  severity: "critical" | "important" | "minor" | "info";
  file?: string;
  line?: number;
  message: string;
}

export type ErrorCategory =
  | "model_policy"
  | "rate_limit"
  | "timeout"
  | "cancelled"
  | "boundary_violation"
  | "permission"
  | "provider_error"
  | "validation"
  | "unknown";

export interface VerifiedCommandRecord {
  command: string;
  exitCode?: number;
  status?: string;
  callID?: string;
  outputExcerpt?: string;
}

export interface StructuredVerification {
  ok?: boolean;
  passed?: number;
  failed?: number;
  skipped?: number;
  failingTests: string[];
  verifiedByToolEvents?: boolean;
  verificationEvidence?: "complete" | "partial" | "none";
  intermediateFailures?: number;
  verifiedCommands?: VerifiedCommandRecord[];
}

export interface StructuredContractError {
  path: string;
  message: string;
}

export interface StructuredContractResult {
  ok: boolean;
  data?: Record<string, unknown>;
  /** The contract passed, but its data was too large or unserializable to retain. */
  dataOmitted?: boolean;
  errors?: StructuredContractError[];
}

export interface StructuredTaskOutput {
  findings?: StructuredFinding[];
  verification?: StructuredVerification;
  contract?: StructuredContractResult;
}

export type StructuredOutput = StructuredTaskOutput;
export type { TaskInput } from "./runner/types.js";

export type WorktreeIntegrationState =
  | "active"
  | "clean_empty"
  | "isolated_changes_pending"
  | "unintegrated_commits"
  | "unknown";

export interface TaskWorktreeStatus {
  dirty: boolean;
  worktreeBase?: "head" | "working-tree";
  baseRevision?: string;
  currentMainHead?: string;
  headDrifted?: boolean;
  unintegratedCommitCount?: number;
  integrationState: WorktreeIntegrationState;
}

export interface TaskResult {
  taskId: string;
  sessionId?: string;
  role: RoleId;
  baseRole?: RoleName;
  status: TaskStatus;
  modelUsed: string;
  actualModelUsed?: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  durationMs: number;
  queueMs?: number;
  executionMs?: number;
  skillsInjected: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
  summary: string;
  truncated: boolean;
  logPath: string;
  toolCount: number;
  tokens: TokenUsage;
  costUsd: number;
  costProvenance?: "measured" | "unknown";
  filesChanged: string[];
  worktreePath?: string;
  worktreeStatus?: TaskWorktreeStatus;
  pendingQuestion?: string;
  structured?: StructuredTaskOutput;
  warnings: string[];
  error?: string;
  errorCategory?: ErrorCategory;
  boundaryViolation?: boolean;
  progress?: TaskProgressInfo;
  routing?: RoutingDecision;
  collaborationGroupId?: string;
  /** Suggested follow-ups; omitted when there is nothing to do. */
  nextActions?: string[];
}

// TaskInput is defined in ./runner/types.ts; augment it here so owned contract types expose outputContract.
declare module "./runner/types.js" {
  interface TaskInput {
    outputContract?: Record<string, unknown>;
    outputContractPreset?: OutputContractPresetName;
    /** Internal budget for waiting on dependencies, separate from the execution timeoutMs; not in public MCP schemas. */
    dependencyWaitTimeoutMs?: number;
  }
}
