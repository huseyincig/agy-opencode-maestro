// Pure Overview view-model (zero DOM, Node-safe). G08: missing stays null
// (labelled "Not reported"), cost uses provenance-aware display, and the
// four completion milestones are always reported separately.
import { computeCacheHitRate, formatCostDisplay, formatSampleDenominator } from "../../metrics/stats.js";
import type { ControlCenterSnapshot, SnapshotLiveTask, SnapshotTaskSummary, SnapshotToolCounts } from "../../snapshot/types.js";
import { scopeToParams } from "../router.js";
import type { ScopeParams } from "../router.js";
import { summaryLine } from "../format.js";

export interface MilestoneView {
  key: "execution" | "verification" | "integration" | "acceptance";
  label: string; state: string; detail: string; observed: boolean;
}

export function buildMilestones(task: SnapshotTaskSummary): MilestoneView[] {
  const integrationState = task.integrationState ?? task.worktreeStatus?.integrationState ?? null;
  const verification = task.verification;
  const hasVerification = verification !== null && verification !== undefined;
  const verifyState = !hasVerification ? "unknown" : verification.ok === true ? "verified" : verification.ok === false ? "failed" : "unknown";
  const verifyDetail = !hasVerification
    ? "No tool verification evidence"
    : verification.ok === true
      ? `Verified${verification.commands && verification.commands.length > 0 ? `: ${verification.commands.length} cmd(s) exit 0` : ""}`
      : verification.ok === false ? "Verification failed" : "No tool verification evidence";
  return [
    { key: "execution", label: `Execution: ${task.status}`, state: String(task.status), detail: String(task.status), observed: true },
    { key: "verification", label: `Verification: ${verifyState}`, state: verifyState, detail: verifyDetail, observed: hasVerification },
    { key: "integration", label: `Integration: ${integrationState ?? "unknown"}`, state: integrationState ?? "unknown", detail: integrationState ?? "unknown", observed: integrationState !== null && integrationState !== undefined },
    { key: "acceptance", label: "Acceptance: Unobservable", state: "unobservable", detail: "Acceptance: Unobservable — human only", observed: false },
  ];
}

function parseRangeMs(range: string | undefined): number | null {
  if (range === undefined) return null;
  const trimmed = range.trim().toLowerCase();
  if (trimmed === "" || trimmed === "all") return null;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  const match = /^(\d+(?:\.\d+)?)(m|h|d|w)$/.exec(trimmed);
  if (!match) return null;
  const value = Number.parseFloat(match[1] ?? "0");
  const factor = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : match[2] === "d" ? 86_400_000 : 604_800_000;
  return Math.round(value * factor);
}

export function scopeCutoffMs(snapshot: ControlCenterSnapshot, scope: ScopeParams): number | null {
  const rangeMs = parseRangeMs(scope.range);
  return rangeMs === null ? null : snapshot.asOf - rangeMs;
}

function matchesQuery(task: SnapshotTaskSummary, q: string | undefined): boolean {
  if (q === undefined || q.trim() === "") return true;
  const needle = q.trim().toLowerCase();
  const haystack = [
    task.taskId, task.role, task.baseRole, task.modelUsed, task.actualModelUsed ?? "",
    task.status, task.errorCategory ?? "", task.summaryExcerpt ?? "",
  ].join("\n").toLowerCase();
  return haystack.includes(needle);
}

const baseModel = (m: string | null | undefined): string => (m ?? "").split("#")[0] ?? "";

/** True when the scope narrows by a task attribute (role/model/status/batch/skill/attempt). */
export function hasTaskAttributeFilter(scope: ScopeParams): boolean {
  return scope.role !== undefined || scope.model !== undefined || scope.status !== undefined ||
    scope.batch !== undefined || scope.skill !== undefined ||
    scope.attemptModel !== undefined || scope.attemptStatus !== undefined;
}

export function statusMatches(status: string, want: string): boolean {
  if (want === "active") return status === "running" || status === "queued";
  if (want === "failed") return status === "failed" || status === "timed_out";
  return status === want;
}

function modelMatches(modelUsed: string, actual: string | null | undefined, want: string): boolean {
  if (want.includes("#")) return modelUsed === want || actual === want;
  return baseModel(modelUsed) === want || baseModel(actual) === want;
}

export function taskMatchesScope(
  task: SnapshotTaskSummary,
  scope: ScopeParams,
  cutoffMs: number | null,
): boolean {
  if (scope.ws !== undefined && task.workspaceId !== scope.ws) return false;
  if (scope.role !== undefined && task.role !== scope.role && task.baseRole !== scope.role) return false;
  if (scope.model !== undefined && !modelMatches(task.modelUsed, task.actualModelUsed, scope.model)) return false;
  if (scope.status !== undefined && !statusMatches(String(task.status), scope.status)) return false;
  // Attempt drill-down (R02): exact model+variant and exact attempt status must
  // match the SAME recorded attempt. Never fabricate memberships for legacy
  // tasks without an attempt ledger; `failed`/`timed_out` stay distinct here
  // (unlike the final-task `statusMatches` aggregation above).
  if (scope.attemptModel !== undefined || scope.attemptStatus !== undefined) {
    const attempts = task.attempts;
    if (!attempts || attempts.length === 0) return false;
    const matchesAttempt = attempts.some((attempt) => {
      if (scope.attemptModel !== undefined && attempt.model !== scope.attemptModel) return false;
      if (scope.attemptStatus === undefined) return true;
      if (attempt.status === scope.attemptStatus) return true;
      return scope.attemptStatus === "timed_out" && attempt.status === "timeout";
    });
    if (!matchesAttempt) return false;
  }
  if (scope.batch !== undefined && (task.batchId ?? null) !== scope.batch) return false;
  if (scope.skill !== undefined) {
    const skills = [
      ...(task.requestedSkills ?? []),
      ...(task.skillsInjected ?? []),
      ...(task.skillsRecommended ?? []),
      ...(task.skillsUsed ?? []),
    ];
    if (!skills.includes(scope.skill)) return false;
  }
  if (scope.instance !== undefined && task.instanceId !== scope.instance && (task.ownerInstanceId ?? null) !== scope.instance) return false;
  if (cutoffMs !== null) {
    const at = task.finishedAt ?? task.updatedAt ?? task.startedAt;
    if (typeof at !== "number" || at < cutoffMs) return false;
  }
  return matchesQuery(task, scope.q);
}

export function liveMatchesScope(
  live: SnapshotLiveTask,
  scope: ScopeParams,
  cutoffMs: number | null,
): boolean {
  if (scope.ws !== undefined && live.workspaceId !== scope.ws) return false;
  if (scope.instance !== undefined && live.instanceId !== scope.instance) return false;
  if (scope.role !== undefined && live.role !== scope.role && live.baseRole !== scope.role) return false;
  if (scope.model !== undefined && !modelMatches(live.modelUsed, null, scope.model)) return false;
  if (scope.status !== undefined && !statusMatches(String(live.status), scope.status)) return false;
  if (cutoffMs !== null && live.startedAt < cutoffMs) return false;
  if (scope.q !== undefined && scope.q.trim() !== "") {
    const needle = scope.q.trim().toLowerCase();
    const haystack = [live.taskId, live.role, live.baseRole, live.modelUsed, live.status, live.phase]
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function taskHref(taskId: string, scope: ScopeParams): string {
  const query = scopeToParams(scope).toString();
  return `#/tasks/${encodeURIComponent(taskId)}${query.length > 0 ? `?${query}` : ""}`;
}

function taskTime(task: SnapshotTaskSummary): number {
  return task.finishedAt ?? task.updatedAt ?? task.startedAt;
}

export interface OverviewAttentionItem {
  taskId: string; kind: string; label: string; tone: string; priority: number; rank: number;
  workspaceId: string | null; instanceId: string | null; status: string | null;
  at: number | null; message: string | null; href: string;
}

export interface OverviewWorkerRow {
  summary: string | null; taskId: string; role: string; baseRole: string; modelUsed: string;
  status: string; phase: string; instanceId: string | null; workspaceId: string | null;
  startedAt: number; lastEventAt: number | null; toolCount: number | null; toolCountLabel: string;
  lastTool: string | null; toolCounts: SnapshotToolCounts | null; touchedCount: number | null;
  lastBreadcrumb: string | null; stale: boolean; liveness: string; href: string;
}

export interface OverviewCompletionRow {
  summary: string | null; startedAt: number; taskId: string; role: string; baseRole: string;
  modelUsed: string; status: string; finishedAt: number | null; durationMs: number | null;
  durationLabel: string; costLabel: string; costKind: string;
  tokensTotal: number | null; cacheHitPct: number | null; filesChangedCount: number;
  verifiedOk: boolean | null; verifiedCommandsCount: number;
  integrationState: string | null; worktreeTracked: boolean;
  milestones: MilestoneView[]; executionMilestone: MilestoneView; verificationMilestone: MilestoneView;
  integrationMilestone: MilestoneView; acceptanceMilestone: MilestoneView; href: string;
}

export interface OverviewHealth {
  active: number; queued: number; attention: number; totalRetained: number; hot: number; cold: number;
  totalTasks: number; liveTasks: number; instances: number; workspaces: number; sampleDenominator: string;
}

export interface OverviewTokenSummary {
  totalTokens: number | null; cacheHitRate: number | null; cacheHitLabel: string;
  hasMeasuredCost: boolean; measuredCostUsd: number | null; knownTokenTasks: number; totalTasks: number;
}

export interface OverviewWorkspaceRow {
  workspaceId: string; label: string; taskCount: number; liveTaskCount: number;
}

export interface OverviewViewModel {
  health: OverviewHealth; healthStrip: OverviewHealth; counts: OverviewHealth;
  attentionStack: OverviewAttentionItem[]; attentionItems: OverviewAttentionItem[]; attention: OverviewAttentionItem[];
  activeWorkers: OverviewWorkerRow[]; workers: OverviewWorkerRow[];
  recentCompletions: OverviewCompletionRow[]; completions: OverviewCompletionRow[];
  tokenSummary: OverviewTokenSummary; workspaces: OverviewWorkspaceRow[];
  isEmpty: boolean; hasActive: boolean; asOf: number; seq: number;
  historicalFailureCount: number;
}

const EMPTY_TOKEN_SUMMARY: OverviewTokenSummary = {
  totalTokens: null, cacheHitRate: null, cacheHitLabel: "Not reported",
  hasMeasuredCost: false, measuredCostUsd: null, knownTokenTasks: 0, totalTasks: 0,
};

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
function countOrNull(value: unknown): number | null {
  const num = finiteNum(value);
  return num === null ? null : Math.max(0, Math.trunc(num));
}
function toolCountsOf(value: SnapshotToolCounts | undefined): SnapshotToolCounts | null {
  if (!value || typeof value !== "object") return null;
  const n = (v: unknown): number => {
    const num = finiteNum(v);
    return num === null ? 0 : Math.max(0, Math.trunc(num));
  };
  return { read: n(value.read), write: n(value.write), shell: n(value.shell), other: n(value.other) };
}

function buildTokenSummary(tasks: readonly SnapshotTaskSummary[]): OverviewTokenSummary {
  let totalTokens: number | null = null;
  let knownTokenTasks = 0;
  let input = 0;
  let cacheRead = 0;
  let cacheEligible = 0;
  let hasMeasuredCost = false;
  let measuredCostUsd = 0;
  for (const task of tasks) {
    const total = finiteNum(task.tokens?.total);
    if (total !== null) {
      totalTokens = (totalTokens ?? 0) + total;
      knownTokenTasks++;
    }
    const inp = finiteNum(task.tokens?.input);
    const cr = finiteNum(task.tokens?.cacheRead);
    const omitted = task.tokenPresence?.omitted ?? [];
    if (inp !== null && cr !== null && !omitted.includes("input") && !omitted.includes("cacheRead")) {
      cacheEligible++;
      input += inp;
      cacheRead += cr;
    }
    const cost = finiteNum(task.costUsd);
    if (task.costProvenance === "measured" && cost !== null && cost >= 0) {
      hasMeasuredCost = true;
      measuredCostUsd += cost;
    }
  }
  const cacheHitRate = cacheEligible > 0 ? computeCacheHitRate(input, cacheRead) : null;
  return {
    totalTokens, cacheHitRate,
    cacheHitLabel: cacheHitRate === null ? "Not reported" : `${cacheHitRate}%`,
    hasMeasuredCost, measuredCostUsd: hasMeasuredCost ? Math.round(measuredCostUsd * 100) / 100 : null,
    knownTokenTasks, totalTasks: tasks.length,
  };
}

function buildWorkspaceRows(snapshot: ControlCenterSnapshot): OverviewWorkspaceRow[] {
  return (snapshot.workspaces ?? []).map((ws) => ({
    workspaceId: ws.workspaceId, label: nonEmpty(ws.label) ?? ws.workspaceId,
    taskCount: countOrNull(ws.taskCount) ?? 0, liveTaskCount: countOrNull(ws.liveTaskCount) ?? 0,
  }));
}

export function buildOverviewViewModel(
  snapshot: ControlCenterSnapshot | null,
  scope: ScopeParams | null = {},
): OverviewViewModel {
  scope = scope ?? {};
  if (snapshot === null) {
    const health: OverviewHealth = {
      active: 0, queued: 0, attention: 0, totalRetained: 0, hot: 0, cold: 0,
      totalTasks: 0, liveTasks: 0, instances: 0, workspaces: 0, sampleDenominator: "0/0",
    };
    return {
      health, healthStrip: health, counts: health,
      attentionStack: [], attentionItems: [], attention: [],
      activeWorkers: [], workers: [], recentCompletions: [], completions: [],
      tokenSummary: EMPTY_TOKEN_SUMMARY, workspaces: [],
      isEmpty: true, hasActive: false, asOf: 0, seq: 0, historicalFailureCount: 0,
    };
  }
  const cutoff = scopeCutoffMs(snapshot, scope);
  const allTasks = snapshot.tasks ?? snapshot.taskSummaries ?? [];
  const tasks = allTasks.filter((t) => taskMatchesScope(t, scope, cutoff));
  const taskById = new Map(tasks.map((t) => [t.taskId, t]));
  const needsTaskJoin =
    scope.batch !== undefined || scope.skill !== undefined ||
    scope.attemptModel !== undefined || scope.attemptStatus !== undefined;
  const liveTasks = (snapshot.liveTasks ?? []).filter(
    (l) => liveMatchesScope(l, scope, cutoff) && (!needsTaskJoin || taskById.has(l.taskId)),
  );

  // Deduplicated attention: one item per task (lowest rank wins), <= 4 shown.
  const rawAttention = snapshot.attention ?? snapshot.attentionItems ?? [];
  const bestByTask = new Map<string, (typeof rawAttention)[number]>();
  for (const item of rawAttention) {
    const task = taskById.get(item.taskId);
    if (task === undefined) {
      if (
        scope.ws !== undefined || scope.instance !== undefined || scope.range !== undefined ||
        scope.q !== undefined || hasTaskAttributeFilter(scope)
      ) continue;
    }
    const at = item.at ?? (task !== undefined ? (task.finishedAt ?? task.updatedAt ?? task.startedAt) : null);
    if (cutoff !== null && at !== null && at < cutoff) continue;
    const current = bestByTask.get(item.taskId);
    if (
      current === undefined ||
      item.rank < current.rank ||
      (item.rank === current.rank && item.priority > current.priority)
    ) {
      bestByTask.set(item.taskId, item);
    }
  }
  const attentionStack: OverviewAttentionItem[] = [...bestByTask.values()]
    .sort((a, b) => a.rank - b.rank || b.priority - a.priority || (a.at ?? 0) - (b.at ?? 0))
    .slice(0, 4)
    .map((item) => ({
      taskId: item.taskId,
      kind: item.kind,
      label: item.label,
      tone:
        item.kind === "needs_input"
          ? "needs-input"
          : item.kind === "failed" || item.kind === "timed_out" || item.kind === "boundary_violation"
            ? "failed"
            : "stale",
      priority: item.priority,
      rank: item.rank,
      workspaceId: item.workspaceId ?? taskById.get(item.taskId)?.workspaceId ?? null,
      instanceId: item.instanceId ?? taskById.get(item.taskId)?.instanceId ?? null,
      status: item.status ?? taskById.get(item.taskId)?.status ?? null,
      at: item.at ?? taskById.get(item.taskId)?.finishedAt ?? taskById.get(item.taskId)?.updatedAt ?? null,
      message: item.message ?? null,
      href: taskHref(item.taskId, scope),
    }));

  const activeIds = new Set<string>();
  for (const live of liveTasks) activeIds.add(live.taskId);
  for (const task of tasks) {
    if (task.status === "running" || task.status === "queued") activeIds.add(task.taskId);
  }
  const queuedIds = new Set<string>();
  for (const live of liveTasks) if (live.status === "queued" || live.phase === "queued") queuedIds.add(live.taskId);
  for (const task of tasks) if (task.status === "queued") queuedIds.add(task.taskId);

  const workerById = new Map<string, OverviewWorkerRow>();
  for (const live of liveTasks) {
    workerById.set(live.taskId, {
      summary: summaryLine(taskById.get(live.taskId)?.summaryExcerpt),
      taskId: live.taskId,
      role: live.role,
      baseRole: live.baseRole,
      modelUsed: live.modelUsed,
      status: live.status,
      phase: live.phase,
      instanceId: live.instanceId,
      workspaceId: live.workspaceId,
      startedAt: live.startedAt,
      lastEventAt: live.lastEventAt,
      toolCount: live.toolCount,
      toolCountLabel: live.toolCount === null ? "Not reported" : String(live.toolCount),
      lastTool: nonEmpty(live.lastTool),
      toolCounts: toolCountsOf(live.toolCounts),
      touchedCount: countOrNull(live.touchedCount),
      lastBreadcrumb: nonEmpty(live.lastBreadcrumb),
      stale: live.stale,
      liveness: live.liveness,
      href: taskHref(live.taskId, scope),
    });
  }
  for (const task of tasks) {
    if (!activeIds.has(task.taskId) || workerById.has(task.taskId)) continue;
    workerById.set(task.taskId, {
      summary: summaryLine(task.summaryExcerpt),
      taskId: task.taskId,
      role: task.role,
      baseRole: task.baseRole,
      modelUsed: task.modelUsed,
      status: task.status,
      phase: task.livePhase ?? task.status,
      instanceId: task.instanceId ?? task.ownerInstanceId ?? null,
      workspaceId: task.workspaceId,
      startedAt: task.startedAt,
      lastEventAt: task.lastEventAt ?? task.updatedAt,
      toolCount: task.toolCount,
      toolCountLabel: task.toolCount === null ? "Not reported" : String(task.toolCount),
      lastTool: null,
      toolCounts: null,
      touchedCount: null,
      lastBreadcrumb: null,
      stale: task.liveStatus === "stale",
      liveness: task.liveStatus ?? "unknown",
      href: taskHref(task.taskId, scope),
    });
  }
  const activeWorkers = [...workerById.values()].sort((a, b) => b.startedAt - a.startedAt);

  const recentCompletions: OverviewCompletionRow[] = tasks
    .filter((t) => t.status === "completed")
    .sort((a, b) => taskTime(b) - taskTime(a))
    .slice(0, 10)
    .map((task) => {
      const cost = formatCostDisplay(task.costUsd, task.costProvenance);
      const milestones = buildMilestones(task);
      const verification = task.verification;
      const tokensTotal = finiteNum(task.tokens?.total);
      const cacheHitPct = computeCacheHitRate(task.tokens?.input, task.tokens?.cacheRead, task.tokenPresence?.omitted);
      const filesChanged = finiteNum(task.filesChangedCount);
      return {
        summary: summaryLine(task.summaryExcerpt),
        startedAt: task.startedAt,
        taskId: task.taskId,
        role: task.role,
        baseRole: task.baseRole,
        modelUsed: task.modelUsed,
        status: task.status,
        finishedAt: task.finishedAt,
        durationMs: task.durationMs,
        durationLabel: task.durationMs === null ? "Not reported" : `${task.durationMs} ms`,
        costLabel: cost.label,
        costKind: cost.kind,
        tokensTotal,
        cacheHitPct,
        filesChangedCount: filesChanged === null ? (task.filesChanged?.length ?? 0) : Math.max(0, Math.trunc(filesChanged)),
        verifiedOk: verification === null || verification === undefined ? null : verification.ok === true ? true : verification.ok === false ? false : null,
        verifiedCommandsCount: Array.isArray(verification?.commands) ? verification.commands.length : 0,
        integrationState: task.integrationState ?? task.worktreeStatus?.integrationState ?? null,
        worktreeTracked: task.worktreeStatus != null || typeof (task as { worktreePath?: unknown }).worktreePath === "string",
        milestones,
        executionMilestone: milestones[0] as MilestoneView,
        verificationMilestone: milestones[1] as MilestoneView,
        integrationMilestone: milestones[2] as MilestoneView,
        acceptanceMilestone: milestones[3] as MilestoneView,
        href: taskHref(task.taskId, scope),
      };
    });

  const scoped = scope.ws !== undefined || scope.instance !== undefined || scope.range !== undefined || scope.q !== undefined || hasTaskAttributeFilter(scope);
  const retention = snapshot.retentionStats;
  const health: OverviewHealth = {
    active: activeIds.size,
    queued: queuedIds.size,
    attention: bestByTask.size,
    totalRetained: scoped ? tasks.length : (retention?.totalRetained ?? tasks.length),
    hot: scoped ? tasks.filter((t) => t.storageTier === "hot").length : (retention?.hotCount ?? tasks.filter((t) => t.storageTier === "hot").length),
    cold: scoped ? tasks.filter((t) => t.storageTier === "cold").length : (retention?.coldCount ?? tasks.filter((t) => t.storageTier === "cold").length),
    totalTasks: tasks.length,
    liveTasks: liveTasks.length,
    instances: snapshot.instances?.length ?? 0,
    workspaces: snapshot.workspaces?.length ?? 0,
    sampleDenominator: formatSampleDenominator(activeIds.size, tasks.length),
  };

  return {
    health,
    healthStrip: health,
    counts: health,
    attentionStack,
    attentionItems: attentionStack,
    attention: attentionStack,
    activeWorkers,
    workers: activeWorkers,
    recentCompletions,
    completions: recentCompletions,
    tokenSummary: buildTokenSummary(tasks),
    workspaces: buildWorkspaceRows(snapshot),
    isEmpty: tasks.length === 0 && liveTasks.length === 0,
    hasActive: activeWorkers.length > 0,
    asOf: snapshot.asOf,
    seq: snapshot.seq,
    historicalFailureCount: tasks.filter((t) => t.status === "failed" || t.status === "timed_out").length,
  };
}
