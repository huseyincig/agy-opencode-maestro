// Recovery screen: failure triage clustered by error category (one entry
// per task), active/reconciling/stale write leases, and the worktree
// integration audit with all four milestones kept strictly separate.
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import type { ScopeParams } from "../router.js";
import { buildRecoveryViewModel } from "../viewmodel/recovery.js";
import type { RecoveryViewModel } from "../viewmodel/recovery.js";
import type { ControlCenterSnapshot, SnapshotLease } from "../../snapshot/types.js";
import { Banner, EmptyState, MilestoneBadges, SkeletonRows } from "../components/States.js";
import { formatAgo } from "../format.js";

interface RecoveryScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

export interface LeasesPayload {
  leases?: unknown;
  activeLeases?: unknown;
  reconcilingLeases?: unknown;
}

function asLeaseRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Normalize the /api/leases payload into snapshot lease rows (whitelisted fields only). */
export function leasesFromPayload(payload: LeasesPayload | null | undefined): SnapshotLease[] {
  if (payload === null || payload === undefined || typeof payload !== "object") return [];
  const candidates = [payload.leases, payload.activeLeases, payload.reconcilingLeases];
  const raw = candidates.find((list): list is unknown[] => Array.isArray(list) && list.length > 0)
    ?? (Array.isArray(payload.leases) ? payload.leases : []);
  const out: SnapshotLease[] = [];
  for (const item of raw) {
    const rec = asLeaseRecord(item);
    if (rec === null) continue;
    const taskId = typeof rec.taskId === "string" && rec.taskId.length > 0 ? rec.taskId : null;
    if (taskId === null) continue;
    const lease: SnapshotLease = {
      taskId,
      workspaceId: typeof rec.workspaceId === "string" ? rec.workspaceId : null,
      ownerPid: typeof rec.ownerPid === "number" && Number.isFinite(rec.ownerPid) ? rec.ownerPid : null,
      ownerInstanceId: typeof rec.ownerInstanceId === "string" && rec.ownerInstanceId.length > 0 ? rec.ownerInstanceId : "unknown",
      acquiredAt: typeof rec.acquiredAt === "number" && Number.isFinite(rec.acquiredAt) ? rec.acquiredAt : 0,
      reconciling: rec.reconciling === true,
      stale: rec.stale === true,
      writeScope: Array.isArray(rec.writeScope) ? rec.writeScope.filter((v): v is string => typeof v === "string") : [],
    };
    if (typeof rec.leaseId === "string" && rec.leaseId.length > 0) lease.leaseId = rec.leaseId;
    if (typeof rec.lockRoot === "string") lease.lockRoot = rec.lockRoot;
    if (typeof rec.workspaceName === "string") lease.workspaceName = rec.workspaceName;
    out.push(lease);
  }
  return out;
}

/** Use /api/leases rows only when the snapshot carries no leases of its own. */
export function applyLeasesFallback(
  snapshot: ControlCenterSnapshot | null,
  payload: LeasesPayload | null | undefined,
): ControlCenterSnapshot | null {
  if (snapshot === null) return null;
  if ((snapshot.leases ?? []).length > 0) return snapshot;
  const leases = leasesFromPayload(payload);
  if (leases.length === 0) return snapshot;
  return { ...snapshot, leases };
}

export function recoveryCopyKey(taskId: string, hint: string): string {
  return `copy:${taskId}\u0000${hint}`;
}

export interface RecoveryContentProps {
  vm: RecoveryViewModel;
  snapshot: ControlCenterSnapshot | null;
  leasesLoading: boolean;
  leasesError: string | null;
  leasesPayload: LeasesPayload | null;
  copied: string | null;
  onSelectTask: (taskId: string) => void;
  onCopyHint: (hint: string, taskId: string) => void;
}

const READONLY_HINTS = ["git status --short --branch", "git log --oneline -5"];

export function RecoveryContent(props: RecoveryContentProps): JSX.Element {
  const { vm, snapshot, leasesLoading, leasesError, leasesPayload, copied } = props;
  const nowMs = snapshot?.asOf ?? Date.now();
  const [expandedClusters, setExpandedClusters] = useState<Record<string, boolean>>({});
  return (
    <section aria-label="Recovery">
      <div class="cc-section-head">
        <h1 class="cc-page-title">Recovery</h1>
        <span class="cc-freshness">{`${vm.failedTaskCount} failed · ${vm.needsReconciliationCount} need reconciliation`}</span>
      </div>
      {snapshot === null ? <Banner tone="info">Snapshot not loaded — showing last-known recovery state only.</Banner> : null}

      <div class="cc-card">
        <h2 class="cc-card-title">Failure triage by error category</h2>
        {vm.failureClusters.length === 0 ? <EmptyState title="No failures" body="No failed or timed-out tasks in this scope." /> : (
          <ul class="cc-attention-list">
            {vm.failureClusters.map((cluster) => {
              const isLong = cluster.tasks.length > 5;
              const expanded = expandedClusters[cluster.errorCategory] === true;
              const visibleTasks = isLong && !expanded ? cluster.tasks.slice(0, 5) : cluster.tasks;
              return (
                <li key={cluster.errorCategory} class="cc-attention-item cc-tone-failed" style={{ flexDirection: "column", alignItems: "stretch" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                    <strong>{cluster.errorCategoryLabel}</strong>
                    <span class="cc-badge cc-badge-error">{`${cluster.count} task${cluster.count === 1 ? "" : "s"}`}</span>
                    {cluster.boundaryViolationCount > 0 ? <span class="cc-badge cc-badge-warn">{`${cluster.boundaryViolationCount} boundary`}</span> : null}
                  </div>
                  <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "4px" }}>
                    {visibleTasks.map((task) => (
                      <li key={task.taskId} style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "baseline" }}>
                        <button
                          type="button"
                          class="cc-btn cc-btn-small cc-btn-ghost"
                          onClick={() => props.onSelectTask(task.taskId)}
                        >
                          <span class="cc-mono">{task.taskId}</span>
                        </button>
                        <span class="cc-muted">{task.role}</span>
                        <span class="cc-mono cc-muted">{task.modelUsed}</span>
                        <span class="cc-muted cc-time">{formatAgo(task.finishedAt ?? task.startedAt, nowMs)}</span>
                        {task.boundaryViolation ? <span class="cc-badge cc-badge-warn">Boundary violation</span> : null}
                        {task.errorExcerpt !== null ? <span class="cc-cell-sub">{task.errorExcerpt}</span> : null}
                      </li>
                    ))}
                  </ul>
                  {isLong ? (
                    <button
                      type="button"
                      class="cc-btn cc-btn-small cc-btn-ghost"
                      style={{ alignSelf: "flex-start", marginTop: "6px" }}
                      aria-expanded={expanded}
                      onClick={() => setExpandedClusters((prev) => ({ ...prev, [cluster.errorCategory]: !expanded }))}
                    >
                      {expanded ? "Show fewer" : `Show all ${cluster.tasks.length} tasks`}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Write leases</h2>
        {leasesPayload !== null ? <p class="cc-freshness">Lease endpoint reachable — snapshot lease data is authoritative.</p> : null}
        {leasesLoading ? <SkeletonRows rows={3} label="Loading leases" /> : null}
        {leasesError !== null ? (
          <Banner tone="warn">{`Live lease endpoint unavailable (${leasesError}) — showing snapshot leases when available.`}</Banner>
        ) : null}
        {!leasesLoading && vm.leases.length === 0 ? (
          <p class="cc-muted" style={{ margin: 0 }}>No active, reconciling, or stale write leases.</p>
        ) : null}
        {!leasesLoading && vm.leases.length > 0 ? (
          <div>
            {([
              ["Active", vm.activeLeases, "cc-badge-ok"],
              ["Reconciling", vm.reconcilingLeases, "cc-badge-warn"],
              ["Stale", vm.staleLeases, "cc-badge-error"],
            ] as const).map(([label, rows, badge]) => (
              <div key={label} style={{ marginBottom: "12px" }}>
                <h3 style={{ fontSize: "13px", margin: "0 0 6px" }}>
                  <span class={`cc-badge ${badge}`}>{`${label} (${rows.length})`}</span>
                </h3>
                {rows.length === 0 ? <p class="cc-muted" style={{ margin: 0 }}>None.</p> : (
                  <div class="cc-table-wrap cc-table-responsive">
                    <table class="cc-table cc-table-responsive">
                      <thead><tr><th>Task</th><th>Owner</th><th>PID</th><th>Write scope</th></tr></thead>
                      <tbody>
                        {rows.map((lease) => (
                          <tr key={`${lease.taskId}:${lease.ownerInstanceId}`}>
                            <td data-label="Task"><button type="button" class="cc-btn cc-btn-small cc-btn-ghost" onClick={() => props.onSelectTask(lease.taskId)}><span class="cc-mono">{lease.taskId}</span></button></td>
                            <td class="cc-mono" data-label="Owner">{lease.ownerInstanceId}</td>
                            <td data-label="PID">{lease.ownerPidLabel}</td>
                            <td class="cc-mono" data-label="Write scope">{lease.writeScope.length > 0 ? lease.writeScope.join(", ") : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Worktree integration audit</h2>
        {vm.worktreeAudit.length === 0 ? <p class="cc-muted" style={{ margin: 0 }}>No tasks with worktree state in this scope.</p> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Task</th><th>Execution</th><th>Verification</th><th>Integration</th><th>Acceptance</th><th>Read-only hints</th></tr></thead>
              <tbody>
                {vm.worktreeAudit.map((item) => (
                  <tr key={item.taskId}>
                    <td data-label="Task"><button type="button" class="cc-btn cc-btn-small cc-btn-ghost" onClick={() => props.onSelectTask(item.taskId)}><span class="cc-mono">{item.taskId}</span></button></td>
                    <td data-label="Execution"><span class="cc-milestone cc-ms-exec">{item.executionMilestone.detail}</span></td>
                    <td data-label="Verification"><span class="cc-milestone cc-ms-verify">{item.verificationMilestone.detail}</span></td>
                    <td data-label="Integration"><span class="cc-milestone cc-ms-integrate">{item.integrationMilestone.detail}</span></td>
                    <td data-label="Acceptance"><span class="cc-milestone cc-ms-accept">Acceptance: Unobservable — human only</span></td>
                    <td data-label="Read-only hints">
                      {[
                        ...(item.integrationMilestone.state.includes("pending") || item.integrationMilestone.state.includes("unintegrated")
                          ? [`aom_integrate_worktree(${JSON.stringify({ taskId: item.taskId, dryRun: true })})`]
                          : []),
                        ...(item.integrationMilestone.state === "unknown"
                          ? [`aom_task_status(${JSON.stringify({ taskId: item.taskId })})`]
                          : []),
                        ...READONLY_HINTS,
                      ].map((hint) => (
                        <p key={hint} class="cc-hint-row" style={{ margin: "0 0 4px" }}>
                          <code class="cc-mono cc-hint-code">{hint}</code>
                          <button type="button" class="cc-btn cc-btn-small cc-btn-ghost" onClick={() => props.onCopyHint(hint, item.taskId)}>
                            {copied === recoveryCopyKey(item.taskId, hint) ? "Copied" : "Copy"}
                          </button>
                        </p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {vm.worktreeAudit.length > 0 ? (
          <div style={{ marginTop: "12px" }}>
            <MilestoneBadges execLabel="Execution: task status" verifyLabel="Verification: tool evidence" integrateLabel="Integration: worktree state" />
          </div>
        ) : null}
        {typeof copied === "string" && copied.startsWith("Copy unavailable") ? (
          <p class="cc-token-note">{copied}</p>
        ) : null}
      </div>
    </section>
  );
}

export function RecoveryScreen(props: RecoveryScreenProps): JSX.Element {
  const { snapshot, scope } = props;
  const [leasesPayload, setLeasesPayload] = useState<LeasesPayload | null>(null);
  const [leasesError, setLeasesError] = useState<string | null>(null);
  const [leasesLoading, setLeasesLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);

  const snapshotSeq = snapshot?.seq ?? null;
  useEffect(() => {
    const controller = new AbortController();
    setLeasesLoading(true);
    setLeasesError(null);
    setLeasesPayload(null);
    apiFetch<LeasesPayload>("/api/leases", { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setLeasesPayload(payload);
        setLeasesLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLeasesPayload(null);
        setLeasesError(err instanceof ApiError ? err.message : "Lease list is unavailable");
        setLeasesLoading(false);
      });
    return () => controller.abort();
  }, [snapshotSeq]);

  const effectiveSnapshot = useMemo(
    () => applyLeasesFallback(snapshot, snapshot === null ? leasesPayload : null),
    [snapshot, leasesPayload],
  );
  const vm = useMemo(() => buildRecoveryViewModel(effectiveSnapshot, scope), [effectiveSnapshot, scope]);

  const copyHint = (hint: string, taskId: string): void => {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopied("Copy unavailable — select the text manually");
      return;
    }
    navigator.clipboard.writeText(hint).then(
      () => setCopied(recoveryCopyKey(taskId, hint)),
      () => setCopied("Copy unavailable — select the text manually"),
    );
  };

  return (
    <RecoveryContent
      vm={vm}
      snapshot={snapshot}
      leasesLoading={leasesLoading}
      leasesError={leasesError}
      leasesPayload={leasesPayload}
      copied={copied}
      onSelectTask={props.onSelectTask}
      onCopyHint={copyHint}
    />
  );
}
