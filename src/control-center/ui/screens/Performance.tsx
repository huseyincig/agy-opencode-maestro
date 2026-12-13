// Performance screen: Models, Roles, 4-stage Skills funnel, Tokens & Cache,
// and OpenCode Go account quota bars. G08: K/N denominators everywhere,
// "Subscription / Unknown" vs "Measured $X.XX", reasoning-0 caveat,
// cache hits only from reported tokens, and no composite score, ever.
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import type { ScopeParams } from "../router.js";
import { buildPerformanceViewModel } from "../viewmodel/performance.js";
import type {
  ControlCenterSnapshot,
  PerformanceReport,
} from "../../snapshot/types.js";
import { Banner, EmptyState, ErrorBox, SkeletonRows } from "../components/States.js";
import { TasksLink } from "../components/Links.js";
import { formatClock } from "../format.js";

interface PerformanceScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

function perfQuery(scope: ScopeParams): string {
  const params = new URLSearchParams();
  if (scope.ws) params.set("ws", scope.ws);
  if (scope.instance) params.set("instance", scope.instance);
  if (scope.range) params.set("range", scope.range);
  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}

function firstFailedTask(snapshot: ControlCenterSnapshot | null, model: string): string | null {
  if (snapshot === null) return null;
  const found = (snapshot.tasks ?? snapshot.taskSummaries ?? []).find(
    (t) => t.modelUsed === model && (t.status === "failed" || t.status === "timed_out"),
  );
  return found ? found.taskId : null;
}

export function PerformanceScreen(props: PerformanceScreenProps): JSX.Element {
  const { scope } = props;
  const [report, setReport] = useState<PerformanceReport | null>(null);
  const [doctor, setDoctor] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const snapshotSeq = props.snapshot?.seq ?? 0;
  useEffect(() => {
    const controller = new AbortController();
    if (report === null) setLoading(true);
    setError(null);
    const query = perfQuery(scope);
    Promise.all([
      apiFetch<PerformanceReport>(`/api/performance${query}`, { signal: controller.signal }),
      apiFetch<unknown>("/api/doctor", { signal: controller.signal }).catch(() => null),
    ])
      .then(([perf, doc]) => {
        if (controller.signal.aborted) return;
        setReport(perf);
        setDoctor(doc);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof ApiError ? err.message : "Performance report is unavailable");
        setLoading(false);
      });
    return () => controller.abort();
  }, [scope.ws, scope.instance, scope.range, snapshotSeq]);

  const vm = useMemo(() => buildPerformanceViewModel(report, doctor), [report, doctor]);

  if (loading) {
    return (
      <section aria-label="Performance">
        <div class="cc-section-head"><h1 class="cc-page-title">Performance</h1></div>
        <SkeletonRows rows={6} label="Loading performance report" />
      </section>
    );
  }
  if (error !== null) return <ErrorBox title="Performance unavailable" detail={error} />;
  if (!vm.available) {
    return (
      <section aria-label="Performance">
        <div class="cc-section-head"><h1 class="cc-page-title">Performance</h1></div>
        <EmptyState title="No performance data" body="No completed tasks in this scope yet. Aggregates appear after the first finished run." />
      </section>
    );
  }

  return (
    <section aria-label="Performance">
      <div class="cc-section-head">
        <h1 class="cc-page-title">Performance</h1>
        <span class="cc-freshness">{`as of ${vm.asOf !== null ? formatClock(vm.asOf) : "unknown"} (local) · ${vm.totalTasksLabel} tasks`}</span>
      </div>
      {report !== null && props.snapshot === null ? (
        <Banner tone="info">Snapshot not loaded — aggregates below are from the performance endpoint only.</Banner>
      ) : null}

      <div class="cc-card">
        <h2 class="cc-card-title">Models</h2>
        {vm.models.length === 0 ? <EmptyState title="No models" body="No model rows reported for this scope." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Model</th><th>Tasks (K/N)</th><th>Done</th><th>Failed</th><th>Cost</th><th>Inspect</th></tr></thead>
              <tbody>
                {vm.models.map((row) => {
                  const failed = firstFailedTask(props.snapshot, row.model);
                  return (
                    <tr key={row.model}>
                      <td class="cc-mono" data-label="Model"><TasksLink scope={scope} patch={{ model: row.model.split("#")[0] ?? row.model }} title="Show this model's tasks">{row.model}</TasksLink></td>
                      <td data-label="Tasks (K/N)">{row.sampleDenominator}</td>
                      <td data-label="Done"><TasksLink scope={scope} patch={{ model: row.model.split("#")[0] ?? row.model, status: "completed" }}><span class="cc-value-zero">{row.completedCount}</span></TasksLink></td>
                      <td data-label="Failed">{row.failedCount + row.timedOutCount > 0
                        ? <TasksLink scope={scope} patch={{ model: row.model.split("#")[0] ?? row.model, status: "failed" }} title="Show failed and timed-out tasks"><span class="cc-value-zero">{row.failedCount + row.timedOutCount}</span></TasksLink>
                        : <span class="cc-value-zero">0</span>}</td>
                      <td data-label="Cost">{row.costKind === "measured" || row.costKind === "measured_zero"
                        ? <span class="cc-badge cc-badge-cost-measured">{row.costLabel}</span>
                        : <span class="cc-badge cc-badge-cost-unknown">Subscription / Unknown</span>}</td>
                      <td data-label="Inspect">{failed !== null
                        ? <button type="button" class="cc-btn cc-btn-small" onClick={() => props.onSelectTask(failed)}>Failed task</button>
                        : <span class="cc-muted">—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Roles</h2>
        {vm.roles.length === 0 ? <EmptyState title="No roles" body="No role rows reported for this scope." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Role</th><th>Tasks (K/N)</th><th>Done</th><th>Failed</th><th>Cost</th></tr></thead>
              <tbody>
                {vm.roles.map((row) => (
                  <tr key={row.role}>
                    <td data-label="Role"><TasksLink scope={scope} patch={{ role: row.baseRole }} title="Show this role's tasks">{row.role}</TasksLink>{row.baseRole !== row.role ? <span class="cc-muted">{` ← ${row.baseRole}`}</span> : null}</td>
                    <td data-label="Tasks (K/N)">{row.sampleDenominator}</td>
                    <td data-label="Done"><TasksLink scope={scope} patch={{ role: row.baseRole, status: "completed" }}><span class="cc-value-zero">{row.completedCount}</span></TasksLink></td>
                    <td data-label="Failed">{row.failedCount + row.timedOutCount > 0
                      ? <TasksLink scope={scope} patch={{ role: row.baseRole, status: "failed" }} title="Show failed and timed-out tasks"><span class="cc-value-zero">{row.failedCount + row.timedOutCount}</span></TasksLink>
                      : <span class="cc-value-zero">0</span>}</td>
                    <td data-label="Cost">{row.costKind === "measured" || row.costKind === "measured_zero"
                      ? <span class="cc-badge cc-badge-cost-measured">{row.costLabel}</span>
                      : <span class="cc-badge cc-badge-cost-unknown">Subscription / Unknown</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Skills funnel (requested → injected → recommended → used)</h2>
        <div class="cc-table-wrap cc-table-responsive">
          <table class="cc-table cc-table-responsive">
            <thead><tr><th>Stage</th><th>Known (K/N)</th><th>Assignments</th></tr></thead>
            <tbody>
              {vm.skillStages.map((stage) => (
                <tr key={stage.stage}>
                  <td data-label="Stage">{stage.label}</td>
                  <td data-label="Known (K/N)">{stage.sampleDenominator}</td>
                  <td data-label="Assignments">{stage.assignmentCount === null ? <span class="cc-value-missing">Not recorded</span> : <span class="cc-value-zero">{stage.assignmentCount}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {vm.skillFunnel.length > 0 ? (
          <div class="cc-table-wrap cc-table-responsive" style={{ marginTop: "12px" }}>
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Skill</th><th>Requested</th><th>Injected</th><th>Recommended</th><th>Used</th></tr></thead>
              <tbody>
                {vm.skillFunnel.map((row) => (
                  <tr key={row.skill}>
                    <td class="cc-mono" data-label="Skill"><TasksLink scope={scope} patch={{ skill: row.skill }} title="Show tasks that requested, received or used this skill">{row.skill}</TasksLink></td>
                    <td data-label="Requested"><span class="cc-value-zero">{row.requestedCount}</span></td>
                    <td data-label="Injected"><span class="cc-value-zero">{row.injectedCount}</span></td>
                    <td data-label="Recommended"><span class="cc-value-zero">{row.recommendedCount}</span></td>
                    <td data-label="Used"><span class="cc-value-zero">{row.usedCount}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Tokens and cache</h2>
        <div class="cc-table-wrap cc-table-responsive">
          <table class="cc-table cc-table-responsive">
            <thead><tr><th>Field</th><th>Known (K/N)</th><th>Total</th></tr></thead>
            <tbody>
              {vm.tokens.length === 0 ? (
                <tr><td colspan={3} data-label="Field"><span class="cc-value-missing">Not reported by provider</span></td></tr>
              ) : vm.tokens.map((row) => (
                <tr key={row.field}>
                  <td data-label="Field">{row.field}</td>
                  <td data-label="Known (K/N)">{row.sampleDenominator}</td>
                  <td data-label="Total">{row.total === null
                    ? <span class="cc-value-missing">Not reported by provider</span>
                    : <span class="cc-value-zero">{row.total}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="cc-token-note">
          {vm.reasoningKind === "reported_zero"
            ? `${vm.reasoningLabel} (provider accounting unknown — may be folded into output or omitted)`
            : `Reasoning: ${vm.reasoningLabel}`}
        </p>
        <p class="cc-token-note">{`Cache hit rate: ${vm.cacheHitLabel} over ${vm.cacheSampleDenominator} eligible tasks. Session reuse is conversation continuity only, never proof of a cache hit.`}</p>
        <p>{vm.costKind === "measured" || vm.costKind === "measured_zero"
          ? <span class="cc-badge cc-badge-cost-measured">{vm.costLabel}</span>
          : <span class="cc-badge cc-badge-cost-unknown">Subscription / Unknown</span>}
          <span class="cc-muted">{` over ${vm.costSampleDenominator} tasks`}</span></p>
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">OpenCode Go accounts</h2>
        {!vm.accountsAvailable ? <EmptyState title="Go accounts unavailable" body="Doctor did not report Go account status on this host." />
        : vm.goAccounts.length === 0 ? <EmptyState title="No Go accounts" body="No OpenCode Go accounts configured." />
        : vm.goAccounts.map((account) => (
          <div key={account.id} style={{ marginBottom: "12px" }}>
            <p style={{ margin: "0 0 4px" }}>
              <strong class="cc-mono">{account.label || account.id}</strong>
              {` · `}
              <span class={account.healthy ? "cc-badge cc-badge-ok" : "cc-badge cc-badge-warn"}>{account.healthy ? "Healthy" : "Degraded"}</span>
              {account.active ? null : <span class="cc-muted"> (inactive)</span>}
            </p>
            <div style={{ background: "var(--cc-surface-2)", borderRadius: "4px", height: "8px", maxWidth: "min(320px, 100%)", width: "100%" }} role="img" aria-label={account.bottleneckLabel}>
              <div style={{ width: `${account.bottleneckPercent ?? 0}%`, background: "var(--cc-accent)", borderRadius: "4px", height: "8px" }} />
            </div>
            <p class="cc-muted" style={{ margin: "4px 0 0" }}>{account.bottleneckLabel}{account.bottleneckPercent === null ? " (quota window not reported)" : " of quota window used"}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
