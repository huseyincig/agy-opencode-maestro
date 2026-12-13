// Recovery screen: failure triage clustered by error category (one entry
// per task), active/reconciling/stale write leases, and the worktree
// integration audit with all four milestones kept strictly separate.
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import type { ScopeParams } from "../router.js";
import { buildRecoveryViewModel } from "../viewmodel/recovery.js";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import { Banner, EmptyState, ErrorBox, MilestoneBadges, SkeletonRows } from "../components/States.js";

interface RecoveryScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

interface LeasesPayload {
  leases?: unknown;
  activeLeases?: unknown;
  reconcilingLeases?: unknown;
}

const READONLY_HINTS = ["git status --short --branch", "git log --oneline -5"];

export function RecoveryScreen(props: RecoveryScreenProps): JSX.Element {
  const { snapshot, scope } = props;
  const [leasesPayload, setLeasesPayload] = useState<LeasesPayload | null>(null);
  const [leasesError, setLeasesError] = useState<string | null>(null);
  const [leasesLoading, setLeasesLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLeasesLoading(true);
    setLeasesError(null);
    apiFetch<LeasesPayload>("/api/leases", { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setLeasesPayload(payload);
        setLeasesLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLeasesError(err instanceof ApiError ? err.message : "Lease list is unavailable");
        setLeasesLoading(false);
      });
    return () => controller.abort();
  }, []);

  const vm = useMemo(() => buildRecoveryViewModel(snapshot, scope), [snapshot, scope]);

  const copyHint = (hint: string): void => {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopied("Copy unavailable — select the text manually");
      return;
    }
    navigator.clipboard.writeText(hint).then(
      () => setCopied(hint),
      () => setCopied("Copy unavailable — select the text manually"),
    );
  };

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
            {vm.failureClusters.map((cluster) => (
              <li key={cluster.errorCategory} class="cc-attention-item cc-tone-failed">
                <strong>{cluster.errorCategoryLabel}</strong>
                <span class="cc-badge cc-badge-error">{`${cluster.count} task${cluster.count === 1 ? "" : "s"}`}</span>
                {cluster.boundaryViolationCount > 0 ? <span class="cc-badge cc-badge-warn">{`${cluster.boundaryViolationCount} boundary`}</span> : null}
                <span style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {cluster.tasks.map((task) => (
                    <button
                      key={task.taskId}
                      type="button"
                      class="cc-btn cc-btn-small cc-btn-ghost"
                      onClick={() => props.onSelectTask(task.taskId)}
                    >
                      <span class="cc-mono">{task.taskId}</span>
                    </button>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Write leases</h2>
        {leasesPayload !== null ? <p class="cc-freshness">Lease endpoint reachable — groups below merge live data.</p> : null}
        {leasesLoading ? <SkeletonRows rows={3} label="Loading leases" /> : null}
        {leasesError !== null ? <ErrorBox title="Leases unavailable" detail={leasesError} /> : null}
        {!leasesLoading && leasesError === null && vm.leases.length === 0 ? (
          <EmptyState title="No leases" body="No active, reconciling, or stale write leases." />
        ) : null}
        {!leasesLoading && leasesError === null && vm.leases.length > 0 ? (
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
        {vm.worktreeAudit.length === 0 ? <EmptyState title="Nothing to audit" body="No tasks with worktree integration state in this scope." /> : (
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
                      {READONLY_HINTS.map((hint) => (
                        <p key={hint} class="cc-hint-row" style={{ margin: "0 0 4px" }}>
                          <code class="cc-mono cc-hint-code">{hint}</code>
                          <button type="button" class="cc-btn cc-btn-small cc-btn-ghost" onClick={() => copyHint(hint)}>
                            {copied === hint ? "Copied" : "Copy"}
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
        <div style={{ marginTop: "12px" }}>
          <MilestoneBadges execLabel="Execution: task status" verifyLabel="Verification: tool evidence" integrateLabel="Integration: worktree state" />
        </div>
        {typeof copied === "string" && copied.startsWith("Copy unavailable") ? (
          <p class="cc-token-note">{copied}</p>
        ) : null}
      </div>
    </section>
  );
}
