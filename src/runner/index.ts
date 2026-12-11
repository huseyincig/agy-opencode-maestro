import crypto from "node:crypto";
import type { BatchSlotLimiter } from "../batch.js";
import { getEffectiveRoleConfig, loadEffectiveConfig } from "../config.js";
import { LiveStatusWriter } from "../live-status.js";
import { FileOwnershipLockManager } from "../locks.js";
import type { ModelCatalogService, ProviderCooldownTracker } from "../models.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { OpenCodeGoQuotaRotator, type GoAccountStatusSummary } from "../opencode/go-quota.js";
import { analyzeTaskRouting } from "../router.js";
import type { RunLogStore } from "../run-log.js";
import { formatModelRef, parseModelString, resolveSafeCwd } from "../security.js";
import type { RoleId, RoleName, RoutingDecision, TaskResult, TaskStatus } from "../types.js";
import { AsyncSemaphore } from "./admission.js";
import {
  CollaborationStore,
  type CollaborationGroupKind,
  type CollaborationPublishRequest,
  type CollaborationReadRequest,
  type CollaborationPublishResult,
  type CollaborationReadResult,
} from "./collaboration.js";
import {
  closeTeamGroup,
  getTeamGroupStatus,
  listTeamGroups,
  type TeamAccessOptions,
  type TeamGroupStatus,
  type TeamListOptions,
  type TeamListResult,
} from "./team.js";
import { executeManaged } from "./execution.js";
import { validateAsyncDependencies } from "./dependencies.js";
import { buildTerminalFailureResult, emptyTokens } from "./helpers.js";
import { notifyTaskProgress, subscribeTaskProgress } from "./helpers.js";
import { captureResultEvidence, hydratePersistedTasks, persistTask, reconcileHydratedTasks } from "./recovery.js";
import { cancelAll, cancelTask, steerTask } from "./session-control.js";
import type { SteerTaskResult } from "./resume-helpers.js";
import { getStatus, pruneTaskMap, waitTasks } from "./task-store.js";
import type { ManagedTask, ReconcileResult, RunnerState, RunSyncOptions, TaskInput, TaskSnapshot, WorktreeInfo } from "./types.js";
import { buildWorktreeMetaLookup, cleanupWorktree, listWorktrees } from "./worktree.js";

export { toInstructionSkillKey } from "./helpers.js";
export { captureReviewerGitDiff, DEFAULT_DIFF_EXCLUDE_PATTERNS } from "./reviewer-diff.js";
export type { ReconcileResult, RunSyncOptions, TaskInput, TaskSnapshot, WorktreeInfo } from "./types.js";

export class TaskRunner {
  private readonly state: RunnerState;
  private readonly collaboration: CollaborationStore;

  constructor(opts: {
    dataDir: string;
    pluginRoot?: string;
    getClient: () => Promise<OpenCodeClient>;
    models: ModelCatalogService;
    cooldowns: ProviderCooldownTracker;
    goQuotaRotator?: OpenCodeGoQuotaRotator;
    runLogs: RunLogStore;
  }) {
    const instanceId = crypto.randomUUID();
    const collaboration = new CollaborationStore(opts.dataDir, instanceId);
    this.collaboration = collaboration;
    this.state = {
      instanceId,
      dataDir: opts.dataDir,
      pluginRoot: opts.pluginRoot,
      getClient: opts.getClient,
      models: opts.models,
      cooldowns: opts.cooldowns,
      goQuotaRotator: opts.goQuotaRotator ?? new OpenCodeGoQuotaRotator({ dataDir: opts.dataDir }),
      runLogs: opts.runLogs,
      liveStatus: new LiveStatusWriter(opts.dataDir, instanceId),
      semaphore: new AsyncSemaphore(5),
      workspaceSemaphores: new Map(),
      modelSemaphores: new Map(),
      fileLocks: new FileOwnershipLockManager(),
      inflightInterrupts: new Map(),
      resumingTasks: new Set(),
      tasks: new Map(),
      collaboration,
      hydratedInFlightSessions: [],
      reconcilePromise: null,
      maxRetainedTasks: 100,
    };

    this.state.runLogs.setActiveTaskIdsProvider(() => {
      const active = new Set<string>();
      for (const [id, t] of this.state.tasks) {
        if (
          t.status === "queued" ||
          t.status === "running" ||
          t.status === "needs_input" ||
          t.needsReconciliation ||
          this.state.resumingTasks.has(id)
        ) {
          active.add(id);
        }
      }
      return active;
    });
    hydratePersistedTasks(this.state);
  }

  async reconcileHydratedTasks(): Promise<ReconcileResult> {
    return reconcileHydratedTasks(this.state);
  }

  async getGoAccountsSummary(signal?: AbortSignal): Promise<GoAccountStatusSummary[]> {
    const client = await this.state.getClient();
    return this.state.goQuotaRotator.getAccountsSummary(client, signal);
  }

  listWorktrees(): WorktreeInfo[] {
    return listWorktrees(this.state.dataDir, buildWorktreeMetaLookup(this.state));
  }

  cleanupWorktree(taskId: string, opts?: { force?: boolean }): { taskId: string; removed: boolean; worktreePath?: string } {
    return cleanupWorktree(this.state, taskId, opts);
  }

  /**
   * Synchronously validates a task launch without creating a session, enrolling a group, or
   * registering a task. Callers that launch several tasks must run this for every item first so a
   * later invalid item cannot leave earlier tasks running or leak an unused collaboration group.
   */
  validateStartTask(
    input: TaskInput,
    opts: { mcpRoots?: string[]; allowCwdFallback?: boolean } = {},
  ): { cwd: string; dependsOnTaskIds?: string[] } {
    const userPolicy = loadEffectiveConfig({ dataDir: this.state.dataDir, strictUserPolicy: true });
    const cwd = resolveSafeCwd({
      explicitCwd: input.cwd,
      mcpRoots: opts.mcpRoots,
      pluginRoot: this.state.pluginRoot,
      fallbackCwd: opts.allowCwdFallback === false ? undefined : process.cwd(),
      allowExternalCwd: userPolicy.allowExternalCwd,
      allowedExternalRoots: userPolicy.allowedExternalRoots,
      requireAuthorizedRoot: true,
    });
    const workspaceRoots = [...(opts.mcpRoots ?? []), ...userPolicy.allowedExternalRoots];
    let dependsOnTaskIds: string[] | undefined;
    if (input.dependsOnTaskIds && input.dependsOnTaskIds.length > 0) {
      dependsOnTaskIds = validateAsyncDependencies(this.state, input.dependsOnTaskIds, {
        // The real taskId is generated at launch; self-dependency is re-checked there.
        taskId: input.id ?? "",
        cwd,
        ...(workspaceRoots.length > 0 ? { workspaceRoots } : {}),
      });
    }
    if (input.collaborationGroupId) {
      this.collaboration.assertEnrollable(input.collaborationGroupId, cwd, workspaceRoots);
    }
    return { cwd, ...(dependsOnTaskIds ? { dependsOnTaskIds } : {}) };
  }

  validateCollaborationGroupCreation(
    plannedWorkspaceRoot: string,
    consumerWorkspaces: string[],
    opts: { mcpRoots?: string[] } = {},
  ): void {
    const userPolicy = loadEffectiveConfig({ dataDir: this.state.dataDir, strictUserPolicy: true });
    const workspaceRoots = [...(opts.mcpRoots ?? []), ...userPolicy.allowedExternalRoots];
    this.collaboration.assertCanCreateAndEnroll(
      plannedWorkspaceRoot,
      consumerWorkspaces,
      workspaceRoots.length > 0 ? workspaceRoots : undefined,
    );
  }

  acquireCollaborationGroupHold(groupId: string): () => void {
    return this.collaboration.acquireGroupHold(groupId, (id) => this.isTaskActive(id));
  }

  createCollaborationGroup(opts: { workspaceRoot: string; label?: string; kind?: CollaborationGroupKind }): {
    groupId: string;
    workspaceRoot: string;
    status: "active";
    kind: CollaborationGroupKind;
  } {
    return this.collaboration.createGroup({
      workspaceRoot: opts.workspaceRoot,
      ownerInstanceId: this.state.instanceId,
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
    });
  }

  listTeamGroups(opts: TeamListOptions = {}): TeamListResult {
    return listTeamGroups(this.state, opts);
  }

  getTeamGroupStatus(groupId: string, opts: TeamAccessOptions = {}): TeamGroupStatus {
    return getTeamGroupStatus(this.state, groupId, opts);
  }

  closeTeamGroup(groupId: string, opts: TeamAccessOptions = {}): TeamGroupStatus {
    return closeTeamGroup(this.state, groupId, opts);
  }

  publishCollaborationEntry(req: Omit<CollaborationPublishRequest, "caller">): CollaborationPublishResult {
    return this.collaboration.publish({ ...req, caller: { kind: "manager" } });
  }

  readCollaborationGroup(req: Omit<CollaborationReadRequest, "caller">): CollaborationReadResult {
    const fullReq: CollaborationReadRequest = { ...req, caller: { kind: "manager" } };
    if (this.collaboration.hasLiveGroup(req.groupId)) {
      return this.collaboration.read(fullReq);
    }
    // N09: Fall back to authorized read-only historical collaboration log after restart without reopening membership.
    let hist: TeamGroupStatus | undefined;
    try {
      hist = getTeamGroupStatus(this.state, req.groupId, { workspaceRoots: req.workspaceRoots });
    } catch {
      hist = undefined;
    }
    if (hist && hist.kind === "historical") {
      return this.collaboration.readHistoricalGroup({
        groupId: hist.groupId,
        workspaceRoot: hist.workspaceRoot,
        memberTaskIds: hist.members.map((m) => m.taskId),
        createdAt: hist.createdAt,
        closedAt: hist.closedAt,
        req: fullReq,
      });
    }
    return this.collaboration.read(fullReq);
  }

  async runSync(input: TaskInput, opts: RunSyncOptions = {}): Promise<TaskResult> {
    const task = this.launchInternal(input, {
      mcpRoots: opts.mcpRoots, allowCwdFallback: opts.allowCwdFallback,
      externalSignal: opts.signal, batchLimiter: opts.batchLimiter,
    });
    opts.onTaskLaunched?.(task.taskId);
    return task.promise;
  }

  getTaskEvidence(taskId: string): { sourceRevision?: string; fileFingerprints?: Record<string, string> } | undefined {
    const t = this.state.tasks.get(taskId);
    if (t) return { sourceRevision: t.sourceRevision, fileFingerprints: t.fileFingerprints };
    const rec = this.state.runLogs.getTaskRecord(taskId);
    return rec ? { sourceRevision: rec.sourceRevision, fileFingerprints: rec.fileFingerprints } : undefined;
  }

  async startAsync(
    input: TaskInput,
    opts: { mcpRoots?: string[]; allowCwdFallback?: boolean } = {},
  ): Promise<{
    taskId: string;
    sessionId?: string;
    role: RoleId;
    baseRole: RoleName;
    model: string;
    status: TaskStatus;
    routing?: RoutingDecision;
    waitingForTaskIds?: string[];
    collaborationGroupId?: string;
  }> {
    const task = this.launchInternal(input, { mcpRoots: opts.mcpRoots, allowCwdFallback: opts.allowCwdFallback });
    await Promise.race([
      new Promise((r) => setTimeout(r, 30)),
      task.promise.catch(() => undefined),
    ]);
    // D017: Report truthful live/terminal status instead of coercing fast-completed/failed tasks to "running".
    return {
      taskId: task.taskId,
      sessionId: task.sessionId,
      role: task.role,
      baseRole: task.baseRole,
      model: task.modelUsed,
      status: task.status,
      ...(task.result?.routing ? { routing: task.result.routing } : {}),
      ...(task.waitingForTaskIds && task.waitingForTaskIds.length > 0
        ? { waitingForTaskIds: [...task.waitingForTaskIds] }
        : {}),
      ...(task.collaborationGroupId ? { collaborationGroupId: task.collaborationGroupId } : {}),
    };
  }

  private launchInternal(
    input: TaskInput,
    opts: { mcpRoots?: string[]; allowCwdFallback?: boolean; externalSignal?: AbortSignal; batchLimiter?: BatchSlotLimiter },
  ): ManagedTask {
    const userPolicy = loadEffectiveConfig({ dataDir: this.state.dataDir, strictUserPolicy: true });
    const cwd = resolveSafeCwd({
      explicitCwd: input.cwd,
      mcpRoots: opts.mcpRoots,
      pluginRoot: this.state.pluginRoot,
      fallbackCwd: opts.allowCwdFallback === false ? undefined : process.cwd(),
      allowExternalCwd: userPolicy.allowExternalCwd,
      allowedExternalRoots: userPolicy.allowedExternalRoots,
      requireAuthorizedRoot: true,
    });
    const preConfig = loadEffectiveConfig({ dataDir: this.state.dataDir, cwd, strictUserPolicy: true });
    let preRouting: RoutingDecision | undefined;
    let initialRole: RoleId = "explorer";
    let initialBaseRole: RoleName = "explorer";
    try {
      preRouting = analyzeTaskRouting({
        prompt: input.prompt, requestedRole: input.role ?? "auto", requestedEffort: input.effort ?? "auto",
        contextFiles: input.contextFiles, writeScope: input.writeScope, gitDiffScope: input.gitDiffScope,
        config: preConfig, explicitSkills: input.skills,
      });
      initialRole = preRouting.resolvedRole;
      initialBaseRole = preRouting.baseRole;
    } catch {
      initialRole = input.role && input.role !== "auto" ? input.role : "explorer";
      initialBaseRole = "explorer";
    }

    const taskId = `tsk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort(opts.externalSignal?.reason);

    if (opts.externalSignal) {
      if (opts.externalSignal.aborted) abortController.abort(opts.externalSignal.reason);
      else opts.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const workspaceRoots = [
      ...(opts.mcpRoots ?? []),
      ...userPolicy.allowedExternalRoots,
    ];

    if (input.dependsOnTaskIds && input.dependsOnTaskIds.length > 0) {
      try {
        input = {
          ...input,
          dependsOnTaskIds: validateAsyncDependencies(this.state, input.dependsOnTaskIds, {
            taskId,
            cwd,
            ...(workspaceRoots.length > 0 ? { workspaceRoots } : {}),
          }),
        };
      } catch (err) {
        opts.externalSignal?.removeEventListener("abort", onExternalAbort);
        throw err;
      }
    }

    if (input.collaborationGroupId) {
      try {
        this.collaboration.enrollTask(input.collaborationGroupId, taskId, cwd, workspaceRoots);
      } catch (err) {
        opts.externalSignal?.removeEventListener("abort", onExternalAbort);
        throw err;
      }
    }

    let initialModel = input.model?.trim() || "";
    if (!initialModel) {
      try {
        const rc = getEffectiveRoleConfig(preConfig, initialRole);
        if (rc.model) {
          const parsed = parseModelString(rc.model);
          // AOM-04: Reflect the effort-resolved preferredVariant immediately at launch time.
          initialModel = preRouting?.preferredVariant
            ? formatModelRef({ providerID: parsed.providerID, modelID: parsed.modelID, variant: preRouting.preferredVariant })
            : rc.model;
        }
      } catch {
        initialModel = "";
      }
    }

    const managed: ManagedTask = {
      taskId,
      role: initialRole,
      baseRole: initialBaseRole,
      cwd,
      ...(opts.mcpRoots && opts.mcpRoots.length > 0 ? { mcpRoots: [...opts.mcpRoots] } : {}),
      ...(workspaceRoots.length > 0 ? { workspaceRoots } : {}),
      writeScope: input.writeScope,
      writeScopeRecorded: true,
      ...(input.collaborationGroupId ? { collaborationGroupId: input.collaborationGroupId } : {}),
      requestedSkills: input.skills ? [...input.skills] : undefined,
      agent: input.agent,
      explicitAgent: input.agent?.trim() || undefined,
      modelUsed: initialModel,
      stallThresholdMs: preConfig.stallThresholdMs,
      status: "queued",
      phase: "queued",
      turnGeneration: 0,
      confirmedTouchedPaths: new Set<string>(),
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      toolCount: 0,
      reasoningChars: 0,
      outputChars: 0,
      activeToolCalls: 0,
      activeBackgroundJobs: 0,
      timeoutExtendedMs: 0,
      recentBreadcrumbs: [],
      abortController,
      promise: Promise.resolve(undefined as unknown as TaskResult),
    };
    this.state.tasks.set(taskId, managed);
    persistTask(this.state, managed);

    managed.promise = executeManaged(this.state, managed, input, opts.batchLimiter)
      .then((result) => {
        managed.result = result;
        managed.status = result.status;
        managed.phase = result.status;
        managed.finishedAt = Date.now();
        // Stamp the group id onto the result BEFORE persisting so the durable record is complete.
        if (managed.collaborationGroupId) result.collaborationGroupId = managed.collaborationGroupId;
        // F38: Local persistence/pruning failures must never strand a task in a non-terminal state.
        try {
          captureResultEvidence(managed, result);
          persistTask(this.state, managed, result);
          pruneTaskMap(this.state);
        } catch {
          // In-memory terminal state remains authoritative for status/waiters.
        }
        this.stampCollaborationTerminal(managed, result);
        notifyTaskProgress(this.state, managed.taskId);
        return result;
      })
      .catch((err) => {
        // F38: Even an unexpected finalization rejection must publish a truthful terminal state and resolve waiters.
        const { result } = buildTerminalFailureResult({
          taskId: managed.taskId, sessionId: managed.sessionId, role: managed.role, baseRole: managed.baseRole,
          modelUsed: managed.modelUsed, fallbackUsed: false, startedAt: managed.startedAt,
          timeoutMs: input.timeoutMs ?? 120_000, signal: managed.abortController.signal, err,
          logPath: this.state.runLogs.getLogPath(managed.taskId), toolCount: managed.toolCount,
          tokens: emptyTokens(), costUsd: 0, filesChanged: [], warnings: [],
        });
        managed.result = result;
        managed.status = result.status;
        managed.phase = result.status;
        managed.finishedAt = Date.now();
        if (managed.collaborationGroupId) result.collaborationGroupId = managed.collaborationGroupId;
        try {
          captureResultEvidence(managed, result);
          persistTask(this.state, managed, result);
          pruneTaskMap(this.state);
        } catch {
          // Keep the resolved in-memory terminal state.
        }
        this.stampCollaborationTerminal(managed, result);
        notifyTaskProgress(this.state, managed.taskId);
        return result;
      })
      .finally(() => {
        opts.externalSignal?.removeEventListener("abort", onExternalAbort);
      });

    return managed;
  }

  private stampCollaborationTerminal(managed: ManagedTask, result: TaskResult): void {
    if (managed.collaborationGroupId) result.collaborationGroupId = managed.collaborationGroupId;
    try { this.collaboration.onTaskTerminal(managed.taskId, (id) => this.isTaskActive(id)); } catch { /* non-fatal */ }
  }

  private isTaskActive(taskId: string): boolean {
    const task = this.state.tasks.get(taskId);
    return Boolean(task && (task.status === "queued" || task.status === "running" ||
      task.status === "needs_input" || this.state.resumingTasks.has(taskId)));
  }

  async waitTasks(
    taskIds: string[],
    opts?: {
      mode?: "all" | "any"; timeoutMs?: number; signal?: AbortSignal;
      onProgress?: (progress: { completed: number; total: number; message: string }) => void;
    },
  ): Promise<{ completed: TaskResult[]; running: TaskSnapshot[]; missing: string[] }> {
    return waitTasks(this.state, taskIds, opts);
  }

  subscribeProgress(listener: (taskId: string) => void): () => void {
    return subscribeTaskProgress(this.state, listener);
  }

  getStatus(taskId?: string): TaskSnapshot | TaskSnapshot[] {
    return getStatus(this.state, taskId);
  }

  async steerTask(
    taskId: string, message: string, delivery: "steer" | "queue" = "steer",
    timeoutMsOverride?: number, liveMcpRoots?: string[], allowCwdFallback = true,
  ): Promise<SteerTaskResult> {
    return steerTask(this.state, taskId, message, delivery, timeoutMsOverride, liveMcpRoots, allowCwdFallback);
  }

  async cancelTask(
    taskId: string, opts?: { cleanupWorktree?: boolean; forceCleanupWorktree?: boolean },
  ): Promise<{ taskId: string; cancelled: boolean; status: TaskStatus; worktreeRemoved?: boolean }> {
    return cancelTask(this.state, taskId, opts);
  }

  async cancelAll(): Promise<void> {
    await cancelAll(this.state);
    this.state.liveStatus.clear();
  }
}
