// Pure Tasks view-model (zero DOM, Node-safe). Emits Gantt/DAG inputs,
// batch groups, G08 truthful-value row projections, and copyable read-only
// MCP command hints (Control Center never executes mutations itself).
import { computeCacheHitRate, formatCostDisplay, formatReasoningNote } from "../../metrics/stats.js";
import type {
  ControlCenterSnapshot,
  SnapshotTaskSummary,
} from "../../snapshot/types.js";
import type { GanttInputItem } from "../layout/gantt.js";
import type { DagInputNode } from "../layout/dag.js";
import type { ScopeParams } from "../router.js";
import { dayKey, dayLabel, formatClockShort, formatDateTime, shortId, summaryLine } from "../format.js";
import {
  buildMilestones,
  scopeCutoffMs,
  taskHref,
  taskMatchesScope,
} from "./overview.js";
import type { MilestoneView } from "./overview.js";
import { buildBatchHistoryCards } from "./batches.js";
import type { BatchHistoryCardView } from "./batches.js";

export interface TaskRow {
  /** First meaningful line of the worker summary (clipped), for scanning lists. */
  summary: string | null;
  taskId: string;
  role: string;
  baseRole: string;
  status: string;
  modelUsed: string;
  actualModelUsed: string | null;
  workspaceId: string | null;
  instanceId: string | null;
  startedAt: number;
  executionStartedAt: number | null;
  finishedAt: number | null;
  updatedAt: number | null;
  durationMs: number | null;
  durationLabel: string;
  queueMs: number | null;
  queueLabel: string;
  executionMs: number | null;
  executionLabel: string;
  dependencyWaitMs: number | null;
  dependencyWaitLabel: string;
  toolCount: number | null;
  tokens: SnapshotTaskSummary["tokens"];
  tokenPresence: SnapshotTaskSummary["tokenPresence"];
  tokensTotal: number | null;
  cacheHitPct: number | null;
  reasoningLabel: string;
  reasoningKind: string;
  costUsd: number | null;
  costProvenance: string | undefined;
  costLabel: string;
  costKind: string;
  hasMeasuredCost: boolean;
  filesChangedCount: number;
  errorCategory: string | null;
  errorCategoryLabel: string;
  error: string | null;
  errorExcerpt: string | null;
  boundaryViolation: boolean;
  needsReconciliation: boolean;
  pendingQuestion: string | null;
  turnGeneration: number | null;
  turnGenerationLegacy: boolean;
  sessionReused: boolean;
  storageTier: "hot" | "cold";
  batchId: string | null;
  batchItemId: string | null;
  batchWave: number | null;
  dependsOnTaskIds: string[];
  handoffFromTaskIds: string[];
  previousSessionIds: string[];
  rotationReason: string | null;
  verification: SnapshotTaskSummary["verification"];
  integrationState: string | null;
  milestones: MilestoneView[];
  acceptance: "unobservable";
  isLegacyPreG02: boolean;
  href: string;
}

export interface TaskBatchGroup {
  batchId: string | null;
  label: string;
  count: number;
  waves: number[];
  tasks: TaskRow[];
  rows: TaskRow[];
}

export interface TasksViewModel {
  tasks: TaskRow[];
  rows: TaskRow[];
  filteredTasks: TaskRow[];
  total: number;
  /** Distinct taskIds in `rows` (a task with multiple matching attempts appears once). */
  distinctTaskCount: number;
  /** Active recorded-attempt drill-down (R02), distinct from final-task model/status. */
  attemptModel: string | null;
  attemptStatus: string | null;
  hasAttemptFilter: boolean;
  attemptFilterLabel: string | null;
  groups: TaskBatchGroup[];
  batches: TaskBatchGroup[];
  batchManifests: BatchHistoryCardView[];
  ganttItems: GanttInputItem[];
  ganttInputs: GanttInputItem[];
  dagNodes: DagInputNode[];
  dagInputs: DagInputNode[];
  legacyCount: number;
  hasLegacyPreG02: boolean;
  hasMeasuredCost: boolean;
  isEmpty: boolean;
}

function labelFor(value: number | null, suffix = ""): string {
  return value === null ? "Not reported" : `${value}${suffix}`;
}

function errorExcerptOf(error: string | null | undefined, max = 160): string | null {
  if (typeof error !== "string") return null;
  const line = error.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function isLegacyPreG02(task: SnapshotTaskSummary): boolean {
  return (
    (task.executionStartedAt === null || task.executionStartedAt === undefined) &&
    task.queueMs === null
  );
}

function toRow(task: SnapshotTaskSummary, scope: ScopeParams): TaskRow {
  const cost = formatCostDisplay(task.costUsd, task.costProvenance);
  const omitted = (task.tokenPresence?.omitted ?? []).includes("reasoning");
  const reasoning = formatReasoningNote(task.tokens?.reasoning ?? null, omitted);
  const hasMeasuredCost = task.costProvenance === "measured" && typeof task.costUsd === "number" && Number.isFinite(task.costUsd) && task.costUsd >= 0;
  const integrationState = task.integrationState ?? task.worktreeStatus?.integrationState ?? null;
  const legacy = isLegacyPreG02(task);
  const turnGeneration = task.turnGeneration ?? null;
  const rawTotal = task.tokens?.total;
  const tokensTotal = typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : null;
  const cacheHitPct = computeCacheHitRate(task.tokens?.input, task.tokens?.cacheRead, task.tokenPresence?.omitted);
  const rawFiles = task.filesChangedCount;
  const filesChangedCount = typeof rawFiles === "number" && Number.isFinite(rawFiles)
    ? Math.max(0, Math.trunc(rawFiles))
    : (task.filesChanged?.length ?? 0);
  return {
    summary: summaryLine(task.summaryExcerpt),
    taskId: task.taskId,
    role: task.role,
    baseRole: task.baseRole,
    status: task.status,
    modelUsed: task.modelUsed,
    actualModelUsed: task.actualModelUsed ?? null,
    workspaceId: task.workspaceId,
    instanceId: task.instanceId ?? task.ownerInstanceId ?? null,
    startedAt: task.startedAt,
    executionStartedAt: task.executionStartedAt ?? null,
    finishedAt: task.finishedAt,
    updatedAt: task.updatedAt,
    durationMs: task.durationMs,
    durationLabel: labelFor(task.durationMs, " ms"),
    queueMs: task.queueMs,
    queueLabel: labelFor(task.queueMs, " ms"),
    executionMs: task.executionMs,
    executionLabel: labelFor(task.executionMs, " ms"),
    dependencyWaitMs: task.dependencyWaitMs,
    dependencyWaitLabel: labelFor(task.dependencyWaitMs, " ms"),
    toolCount: task.toolCount,
    tokens: task.tokens,
    tokenPresence: task.tokenPresence ?? null,
    tokensTotal,
    cacheHitPct,
    reasoningLabel: reasoning.label,
    reasoningKind: reasoning.kind,
    costUsd: task.costUsd,
    costProvenance: task.costProvenance,
    costLabel: cost.label,
    costKind: cost.kind,
    hasMeasuredCost,
    filesChangedCount,
    errorCategory: task.errorCategory ?? null,
    errorCategoryLabel: task.errorCategory ?? "Not reported",
    error: task.error ?? null,
    errorExcerpt: errorExcerptOf(task.error),
    boundaryViolation: task.boundaryViolation === true,
    needsReconciliation: task.needsReconciliation === true,
    pendingQuestion: task.pendingQuestion ?? null,
    turnGeneration,
    turnGenerationLegacy: task.turnGenerationLegacy === true || (turnGeneration !== null && turnGeneration >= 1000),
    sessionReused: task.sessionReused === true,
    storageTier: task.storageTier,
    batchId: task.batchId ?? null,
    batchItemId: task.batchItemId ?? null,
    batchWave: task.batchWave ?? null,
    dependsOnTaskIds: [...(task.dependsOnTaskIds ?? [])],
    handoffFromTaskIds: [...(task.handoffFromTaskIds ?? [])],
    previousSessionIds: [...(task.previousSessionIds ?? [])],
    rotationReason: task.rotationReason ?? null,
    verification: task.verification,
    integrationState,
    milestones: buildMilestones(task),
    acceptance: "unobservable",
    isLegacyPreG02: legacy,
    href: taskHref(task.taskId, scope),
  };
}

/** Row label that identifies a bar at a glance: role, local start time, id tail. */
export function ganttLabel(role: string, startedAt: number, taskId: string): string {
  return `${role} ${formatClockShort(startedAt)} · ${taskId.slice(-8)}`;
}

export type TaskGroupMode = "day" | "session" | "batch";

export interface TaskGroup {
  key: string;
  label: string;
  /** Local time span "HH:MM–HH:MM" (or date-time span across days). */
  span: string;
  /** Filter patch that reproduces this group in the Tasks screen (null for "no batch"/"unknown"). */
  scopePatch: Partial<ScopeParams> | null;
  rows: TaskRow[];
}

function spanLabel(rows: TaskRow[]): string {
  let start = Infinity;
  let end = -Infinity;
  for (const r of rows) {
    start = Math.min(start, r.startedAt);
    end = Math.max(end, r.finishedAt ?? r.updatedAt ?? r.startedAt);
  }
  if (!Number.isFinite(start)) return "";
  return dayKey(start) === dayKey(end)
    ? `${formatClockShort(start)}–${formatClockShort(end)}`
    : `${formatDateTime(start)} → ${formatDateTime(end)}`;
}

/**
 * Group rows (already newest-first) by local day, Antigravity session
 * (Maestro instance) or batch. Groups are ordered newest-first; rows inside a
 * group keep newest-first order.
 */
export function groupTaskRows(rows: TaskRow[], mode: TaskGroupMode, nowMs: number): TaskGroup[] {
  const map = new Map<string, TaskRow[]>();
  const keyOf = (r: TaskRow): string =>
    mode === "day" ? dayKey(r.startedAt) : mode === "session" ? (r.instanceId ?? "") : (r.batchId ?? "");
  for (const r of rows) {
    const k = keyOf(r);
    const list = map.get(k) ?? [];
    list.push(r);
    map.set(k, list);
  }
  const groups: TaskGroup[] = [...map.entries()].map(([key, list]) => {
    const first = list[0] as TaskRow;
    let label: string;
    let scopePatch: Partial<ScopeParams> | null = null;
    if (mode === "day") label = dayLabel(first.startedAt, nowMs);
    else if (mode === "session") {
      label = key ? `Session ${shortId(key)}` : "Session unknown";
      scopePatch = key ? { instance: key } : null;
    } else {
      label = key ? `Batch ${shortId(key)}` : "No batch (single tasks)";
      scopePatch = key ? { batch: key } : null;
    }
    return { key, label, span: spanLabel(list), scopePatch, rows: list };
  });
  const newest = (g: TaskGroup): number => Math.max(...g.rows.map((r) => r.startedAt));
  // "no batch" / "unknown session" buckets sink to the bottom; the rest newest-first.
  return groups.sort((a, b) => {
    if (a.key === "" && b.key !== "") return 1;
    if (b.key === "" && a.key !== "") return -1;
    return newest(b) - newest(a);
  });
}

export type GanttWindowKey = "auto" | "1h" | "6h" | "24h" | "all";
export const GANTT_WINDOWS: ReadonlyArray<{ key: GanttWindowKey; label: string }> = [
  { key: "auto", label: "Latest work burst" },
  { key: "1h", label: "Last hour" },
  { key: "6h", label: "Last 6 hours" },
  { key: "24h", label: "Last 24 hours" },
  { key: "all", label: "All history" },
];
const BURST_GAP_MS = 30 * 60_000;

/**
 * Narrow Gantt input to a readable window. "auto" walks back from the newest
 * task while consecutive work stays within 30 minutes of each other, so the
 * chart shows the latest run instead of squeezing days of history into pixels.
 */
export function focusGanttItems(items: GanttInputItem[], key: GanttWindowKey, nowMs: number): GanttInputItem[] {
  if (key === "all" || items.length === 0) return items;
  const endOf = (i: GanttInputItem): number => i.finishedAt ?? nowMs;
  if (key === "auto") {
    const byStartDesc = [...items].sort((a, b) => b.startedAt - a.startedAt);
    const keep = new Set<string>();
    let earliest = byStartDesc[0]!.startedAt;
    for (const item of byStartDesc) {
      if (keep.size === 0 || endOf(item) >= earliest - BURST_GAP_MS) {
        keep.add(item.taskId);
        earliest = Math.min(earliest, item.startedAt);
      }
    }
    return items.filter((i) => keep.has(i.taskId));
  }
  const windowMs = key === "1h" ? 3_600_000 : key === "6h" ? 21_600_000 : 86_400_000;
  return items.filter((i) => endOf(i) >= nowMs - windowMs);
}

export function buildTasksViewModel(
  snapshot: ControlCenterSnapshot | null,
  scope: ScopeParams | null = {},
): TasksViewModel {
  scope = scope ?? {};
  const attemptModel = scope.attemptModel ?? null;
  const attemptStatus = scope.attemptStatus ?? null;
  const hasAttemptFilter = attemptModel !== null || attemptStatus !== null;
  const attemptFilterLabel = hasAttemptFilter
    ? `Attempt filter: ${[
        attemptModel !== null ? `attemptModel=${attemptModel}` : null,
        attemptStatus !== null ? `attemptStatus=${attemptStatus}` : null,
      ].filter((part): part is string => part !== null).join(", ")} (single recorded attempt, not final task model/status)`
    : null;
  if (snapshot === null) {
    return {
      tasks: [], rows: [], filteredTasks: [], total: 0, distinctTaskCount: 0,
      attemptModel, attemptStatus, hasAttemptFilter, attemptFilterLabel,
      groups: [], batches: [], batchManifests: [], ganttItems: [], ganttInputs: [],
      dagNodes: [], dagInputs: [], legacyCount: 0, hasLegacyPreG02: false, hasMeasuredCost: false, isEmpty: true,
    };
  }
  const cutoff = scopeCutoffMs(snapshot, scope);
  const filtered = (snapshot.tasks ?? snapshot.taskSummaries ?? [])
    .filter((t) => taskMatchesScope(t, scope, cutoff))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.taskId.localeCompare(b.taskId));
  const rows = filtered.map((task) => toRow(task, scope));

  const groupMap = new Map<string | null, TaskRow[]>();
  for (const row of rows) {
    const key = row.batchId;
    const list = groupMap.get(key) ?? [];
    list.push(row);
    groupMap.set(key, list);
  }
  const groups: TaskBatchGroup[] = [...groupMap.entries()]
    .map(([batchId, groupRows]) => ({
      batchId,
      label: batchId ?? "No batch",
      count: groupRows.length,
      waves: [...new Set(groupRows.map((r) => r.batchWave).filter((w): w is number => typeof w === "number"))].sort((a, b) => a - b),
      tasks: groupRows,
      rows: groupRows,
    }))
    .sort((a, b) => {
      if (a.batchId === null) return 1;
      if (b.batchId === null) return -1;
      return a.batchId.localeCompare(b.batchId);
    });

  const ganttItems: GanttInputItem[] = filtered.map((task) => ({
    taskId: task.taskId,
    label: ganttLabel(task.role, task.startedAt, task.taskId),
    role: task.role,
    status: task.status,
    startedAt: task.startedAt,
    ...(task.executionStartedAt !== null && task.executionStartedAt !== undefined
      ? { executionStartedAt: task.executionStartedAt }
      : {}),
    ...(task.finishedAt !== null && task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.dependencyWaitMs !== null && task.dependencyWaitMs !== undefined
      ? { dependencyWaitMs: task.dependencyWaitMs }
      : {}),
    ...(task.queueMs !== null && task.queueMs !== undefined ? { queueMs: task.queueMs } : {}),
    ...(task.batchId ? { batchId: task.batchId } : {}),
    ...(typeof task.batchWave === "number" ? { batchWave: task.batchWave } : {}),
    isLegacyPreG02: isLegacyPreG02(task),
  }));

  const dagNodes: DagInputNode[] = filtered.map((task) => ({
    taskId: task.taskId,
    label: task.taskId,
    role: task.role,
    status: task.status,
    ...(task.batchId ? { batchId: task.batchId } : {}),
    ...(typeof task.batchWave === "number" ? { batchWave: task.batchWave } : {}),
    dependsOnTaskIds: [...(task.dependsOnTaskIds ?? [])],
    handoffFromTaskIds: [...(task.handoffFromTaskIds ?? [])],
  }));

  const legacyCount = rows.filter((r) => r.isLegacyPreG02).length;
  const batchManifests = buildBatchHistoryCards(snapshot.batches, snapshot, scope);
  return {
    tasks: rows,
    rows,
    filteredTasks: rows,
    total: rows.length,
    distinctTaskCount: new Set(rows.map((r) => r.taskId)).size,
    attemptModel, attemptStatus, hasAttemptFilter, attemptFilterLabel,
    groups,
    batches: groups,
    batchManifests,
    ganttItems,
    ganttInputs: ganttItems,
    dagNodes,
    dagInputs: dagNodes,
    legacyCount,
    hasLegacyPreG02: legacyCount > 0,
    hasMeasuredCost: rows.some((r) => r.hasMeasuredCost),
    isEmpty: rows.length === 0 && batchManifests.length === 0,
  };
}

export interface CommandHintTaskInput {
  taskId: string;
  status?: string | null;
  phase?: string | null;
  integrationState?: string | null;
  worktreeStatus?: { integrationState?: string | null } | null;
}

export interface ReadOnlyCommandHint {
  tool: string;
  name: string;
  label: string;
  description: string;
  command: string;
  args: Record<string, unknown>;
  readOnly: true;
  executesInControlCenter: false;
}

const ACTIVE_STATUSES = new Set(["running", "queued", "receiving_reasoning", "streaming_output", "compacting"]);

function isUnintegrated(task: CommandHintTaskInput): boolean {
  const state = (task.integrationState ?? task.worktreeStatus?.integrationState ?? "").toLowerCase();
  if (state === "" || state === "unknown" || state === "integrated" || state === "clean" || state === "clean_empty" || state === "merged") {
    return false;
  }
  return state.includes("unintegrated") || state.includes("not_integrated") || state.includes("pending") || state.includes("dirty");
}

function hint(tool: string, label: string, description: string, args: Record<string, unknown>): ReadOnlyCommandHint {
  return {
    tool,
    name: tool,
    label,
    description,
    command: `${tool}(${JSON.stringify(args)})`,
    args,
    readOnly: true,
    executesInControlCenter: false,
  };
}

/**
 * Copyable MCP commands for a human operator. Control Center is read-only:
 * hints are text to paste into an authorized MCP client, never buttons the
 * UI executes. Steer/cancel hints appear only for active, needs_input, or
 * unintegrated-worktree tasks.
 */
export function buildReadOnlyCommandHints(task: CommandHintTaskInput): ReadOnlyCommandHint[] {
  const taskId = task.taskId;
  const status = String(task.status ?? "").toLowerCase();
  const phase = String(task.phase ?? "").toLowerCase();
  const hints: ReadOnlyCommandHint[] = [
    hint("aom_task_status", "Inspect status", "Read-only: inspect task/session state.", { taskId }),
    hint("aom_task_logs", "View logs", "Read-only: inspect redacted task logs.", { taskId }),
  ];
  const isActive = ACTIVE_STATUSES.has(status) || ACTIVE_STATUSES.has(phase);
  const needsInput = status === "needs_input";
  const unintegrated = isUnintegrated(task);
  if (unintegrated) {
    hints.push(hint("aom_integrate_worktree", "Preview worktree merge", "Dry-run 3-way merge check in your MCP client (Control Center does not execute it).", { taskId, dryRun: true }));
  }
  if (isActive || needsInput || unintegrated) {
    hints.push(
      hint("aom_steer_task", needsInput ? "Answer via steer" : "Steer task", needsInput ? "Answer the pending question in your MCP client (Control Center does not send it)." : "Send a follow-up instruction in your MCP client (Control Center does not send it).", needsInput ? { taskId, message: "<your reply>" } : { taskId, message: "<your instruction>" }),
      hint("aom_cancel_task", "Cancel task", "Stop the task from your MCP client; worktree cleanup stays off unless you explicitly choose it there.", { taskId }),
    );
  }
  return hints;
}
