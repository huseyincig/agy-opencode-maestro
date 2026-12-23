// Pure Recovery view-model (zero DOM, Node-safe). Failures cluster by
// error category (one entry per task), leases project into
// active/reconciling/stale, and worktree audit items keep the four
// completion milestones strictly separate.
import type {
  ControlCenterSnapshot,
  SnapshotLease,
  SnapshotTaskSummary,
} from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { summaryLine } from "../format.js";
import {
  buildMilestones,
  scopeCutoffMs,
  taskHref,
  taskMatchesScope,
} from "./overview.js";
import type { MilestoneView } from "./overview.js";

export interface FailureTaskRow {
  taskId: string;
  status: string;
  role: string;
  modelUsed: string;
  startedAt: number;
  finishedAt: number | null;
  href: string;
  error: string | null;
  errorExcerpt: string | null;
  boundaryViolation: boolean;
}

export interface FailureCluster {
  errorCategory: string;
  errorCategoryLabel: string;
  count: number;
  taskIds: string[];
  boundaryViolationCount: number;
  tasks: FailureTaskRow[];
  hrefs: string[];
}

export interface LeaseRow {
  leaseId: string | null;
  taskId: string;
  workspaceId: string | null;
  ownerInstanceId: string;
  ownerPid: number | null;
  ownerPidLabel: string;
  acquiredAt: number;
  reconciling: boolean;
  stale: boolean;
  state: "reconciling" | "stale" | "active";
  label: string;
  writeScope: string[];
  href: string;
}

export interface WorktreeAuditItem {
  taskId: string;
  role: string;
  status: string;
  integrationState: string | null;
  integrationStateLabel: string;
  verificationLabel: string;
  milestones: MilestoneView[];
  executionMilestone: MilestoneView;
  verificationMilestone: MilestoneView;
  integrationMilestone: MilestoneView;
  acceptanceMilestone: MilestoneView;
  acceptance: "unobservable";
  href: string;
}

export interface RecoveryViewModel {
  failureClusters: FailureCluster[];
  clusters: FailureCluster[];
  errorClusters: FailureCluster[];
  failures: FailureCluster[];
  failedTaskCount: number;
  boundaryViolationCount: number;
  needsReconciliationCount: number;
  leases: LeaseRow[];
  leaseRows: LeaseRow[];
  activeLeases: LeaseRow[];
  reconcilingLeases: LeaseRow[];
  staleLeases: LeaseRow[];
  leaseGroups: { active: LeaseRow[]; reconciling: LeaseRow[]; stale: LeaseRow[] };
  activeLeaseCount: number;
  reconcilingLeaseCount: number;
  staleLeaseCount: number;
  worktreeAudit: WorktreeAuditItem[];
  integrationAudit: WorktreeAuditItem[];
  auditItems: WorktreeAuditItem[];
  unintegratedCount: number;
  isEmpty: boolean;
}

function isFailureStatus(status: string): boolean {
  return status === "failed" || status === "timed_out";
}

function integrationOf(task: SnapshotTaskSummary): string | null {
  return task.integrationState ?? task.worktreeStatus?.integrationState ?? null;
}

function isUnintegratedState(state: string | null): boolean {
  if (state === null) return false;
  const lowered = state.toLowerCase();
  if (lowered === "unknown" || lowered === "integrated" || lowered === "clean" || lowered === "clean_empty" || lowered === "merged") {
    return false;
  }
  return true;
}

export function buildRecoveryViewModel(
  snapshot: ControlCenterSnapshot | null,
  scope: ScopeParams | null = {},
): RecoveryViewModel {
  scope = scope ?? {};
  const emptyGroups = { active: [] as LeaseRow[], reconciling: [] as LeaseRow[], stale: [] as LeaseRow[] };
  if (snapshot === null) {
    return {
      failureClusters: [], clusters: [], errorClusters: [], failures: [],
      failedTaskCount: 0, boundaryViolationCount: 0, needsReconciliationCount: 0,
      leases: [], leaseRows: [], activeLeases: [], reconcilingLeases: [], staleLeases: [],
      leaseGroups: emptyGroups, activeLeaseCount: 0, reconcilingLeaseCount: 0, staleLeaseCount: 0,
      worktreeAudit: [], integrationAudit: [], auditItems: [], unintegratedCount: 0, isEmpty: true,
    };
  }
  const cutoff = scopeCutoffMs(snapshot, scope);
  const tasks = (snapshot.tasks ?? snapshot.taskSummaries ?? []).filter((t) =>
    taskMatchesScope(t, scope, cutoff),
  );

  // One failure entry per taskId, then cluster by category.
  const seenTasks = new Set<string>();
  const clusterMap = new Map<string, FailureCluster>();
  let boundaryViolations = 0;
  let reconciliationCount = 0;
  for (const task of tasks) {
    if (task.needsReconciliation === true) reconciliationCount += 1;
    if (!isFailureStatus(task.status) || seenTasks.has(task.taskId)) continue;
    seenTasks.add(task.taskId);
    if (task.boundaryViolation === true) boundaryViolations += 1;
    const category = task.errorCategory ?? "unknown";
    const existing = clusterMap.get(category);
    const entry = {
      taskId: task.taskId,
      status: task.status,
      role: task.role,
      modelUsed: task.modelUsed || "Not reported",
      startedAt: task.startedAt,
      finishedAt: task.finishedAt ?? null,
      href: taskHref(task.taskId, scope),
      error: task.error ?? null,
      errorExcerpt: summaryLine(task.error ?? null, 140),
      boundaryViolation: task.boundaryViolation === true || task.errorCategory === "boundary_violation",
    };
    if (existing) {
      existing.count += 1;
      existing.taskIds.push(task.taskId);
      existing.tasks.push(entry);
      existing.hrefs.push(entry.href);
      if (task.boundaryViolation === true) existing.boundaryViolationCount += 1;
    } else {
      clusterMap.set(category, {
        errorCategory: category,
        errorCategoryLabel: task.errorCategory ?? "Not reported",
        count: 1,
        taskIds: [task.taskId],
        boundaryViolationCount: task.boundaryViolation === true ? 1 : 0,
        tasks: [entry],
        hrefs: [entry.href],
      });
    }
  }
  const failureClusters = [...clusterMap.values()].sort(
    (a, b) => b.count - a.count || a.errorCategory.localeCompare(b.errorCategory),
  );

  const leaseRows: LeaseRow[] = (snapshot.leases ?? [])
    .filter((lease: SnapshotLease) => {
      if (scope.ws !== undefined && lease.workspaceId !== scope.ws) return false;
      if (scope.instance !== undefined && lease.ownerInstanceId !== scope.instance) return false;
      if (scope.q !== undefined && scope.q.trim() !== "" && !lease.taskId.toLowerCase().includes(scope.q.trim().toLowerCase())) return false;
      return true;
    })
    .map((lease) => {
      const state: LeaseRow["state"] = lease.reconciling ? "reconciling" : lease.stale ? "stale" : "active";
      return {
        leaseId: lease.leaseId ?? null,
        taskId: lease.taskId,
        workspaceId: lease.workspaceId,
        ownerInstanceId: lease.ownerInstanceId,
        ownerPid: lease.ownerPid,
        ownerPidLabel: lease.ownerPid === null ? "Not reported" : String(lease.ownerPid),
        acquiredAt: lease.acquiredAt,
        reconciling: lease.reconciling,
        stale: lease.stale,
        state,
        label: state === "reconciling" ? "Reconciling" : state === "stale" ? "Stale" : "Active",
        writeScope: [...lease.writeScope],
        href: taskHref(lease.taskId, scope),
      };
    })
    .sort((a, b) => a.acquiredAt - b.acquiredAt || a.taskId.localeCompare(b.taskId));
  const leaseGroups = {
    active: leaseRows.filter((l) => l.state === "active"),
    reconciling: leaseRows.filter((l) => l.state === "reconciling"),
    stale: leaseRows.filter((l) => l.state === "stale"),
  };

  const worktreeAudit: WorktreeAuditItem[] = tasks
    .filter((task) => {
      const state = integrationOf(task);
      return state !== null && state !== undefined;
    })
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
    .map((task) => {
      const milestones = buildMilestones(task);
      const state = integrationOf(task);
      return {
        taskId: task.taskId,
        role: task.role,
        status: task.status,
        integrationState: state,
        integrationStateLabel: state ?? "Not reported",
        verificationLabel: (milestones[1] as MilestoneView).detail,
        milestones,
        executionMilestone: milestones[0] as MilestoneView,
        verificationMilestone: milestones[1] as MilestoneView,
        integrationMilestone: milestones[2] as MilestoneView,
        acceptanceMilestone: milestones[3] as MilestoneView,
        acceptance: "unobservable" as const,
        href: taskHref(task.taskId, scope),
      };
    });

  return {
    failureClusters,
    clusters: failureClusters,
    errorClusters: failureClusters,
    failures: failureClusters,
    failedTaskCount: seenTasks.size,
    boundaryViolationCount: boundaryViolations,
    needsReconciliationCount: reconciliationCount,
    leases: leaseRows,
    leaseRows,
    activeLeases: leaseGroups.active,
    reconcilingLeases: leaseGroups.reconciling,
    staleLeases: leaseGroups.stale,
    leaseGroups,
    activeLeaseCount: leaseGroups.active.length,
    reconcilingLeaseCount: leaseGroups.reconciling.length,
    staleLeaseCount: leaseGroups.stale.length,
    worktreeAudit,
    integrationAudit: worktreeAudit,
    auditItems: worktreeAudit,
    unintegratedCount: worktreeAudit.filter((item) => isUnintegratedState(item.integrationState)).length,
    isEmpty: failureClusters.length === 0 && leaseRows.length === 0 && worktreeAudit.length === 0,
  };
}
