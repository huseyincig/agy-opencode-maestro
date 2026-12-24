// Performance screen: Models, Roles, 4-stage Skills funnel, Tokens & Cache,
// and OpenCode Go account quota bars. G08: K/N denominators everywhere,
// "Subscription / Unknown" vs "Measured $X.XX", reasoning-0 caveat,
// cache hits only from reported tokens, and no composite score, ever.
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import type { ScopeParams } from "../router.js";
import { buildPerformanceViewModel } from "../viewmodel/performance.js";
import { scopeCutoffMs, taskMatchesScope } from "../viewmodel/overview.js";
import { createThrottledRefresh } from "../live-refresh.js";
import type { GoAccountRow, GoUsageWindowRow, PerformanceViewModel } from "../viewmodel/performance.js";
import type {
  ControlCenterSnapshot,
  PerformanceReport,
} from "../../snapshot/types.js";
import { Banner, EmptyState, ErrorBox, SkeletonRows } from "../components/States.js";
import { TasksLink } from "../components/Links.js";
import { formatClock, formatTokens } from "../format.js";

interface PerformanceScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

export interface PerformanceReportViewProps {
  vm: PerformanceViewModel;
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

export function firstFailedTask(
  snapshot: ControlCenterSnapshot | null,
  model: string,
  scope: ScopeParams,
): string | null {
  if (snapshot === null) return null;
  const cutoff = scopeCutoffMs(snapshot, scope);
  const found = (snapshot.tasks ?? snapshot.taskSummaries ?? []).find(
    (t) =>
      (t.actualModelUsed ?? t.modelUsed) === model &&
      (t.status === "failed" || t.status === "timed_out") &&
      taskMatchesScope(t, scope, cutoff),
  );
  return found ? found.taskId : null;
}

function costCell(row: { costKind: string; costLabel: string }): JSX.Element {
  return row.costKind === "measured" || row.costKind === "measured_zero"
    ? <span class="cc-badge cc-badge-cost-measured">{row.costLabel}</span>
    : <span class="cc-badge cc-badge-cost-unknown">Subscription / Unknown</span>;
}

const SKILL_PREVIEW_LIMIT = 12;

function formatTokenTotal(total: number): string {
  const raw = total.toLocaleString("en-US");
  const compact = formatTokens(total);
  return compact === raw ? raw : `${raw} (${compact})`;
}

function accountRateLimited(account: GoAccountRow): boolean {
  if (account.bottleneckPercent !== null && account.bottleneckPercent >= 100) return true;
  return [account.rolling, account.weekly, account.monthly].some(
    (win) => win !== null && (win.status === "rate-limited" || win.percent >= 100),
  );
}

function QuotaWindow(props: { label: string; win: GoUsageWindowRow }): JSX.Element {
  const { label, win } = props;
  const percent = Math.max(0, Math.min(100, win.percent));
  const reset = win.resetsAt !== null ? ` resets ${win.resetLabel}` : "";
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", fontSize: "12.5px" }}>
        <span class="cc-muted">{label}</span>
        <span class="cc-value-zero">{`${percent}%`}</span>
        {win.resetsAt !== null ? <span class="cc-muted">{`resets ${win.resetLabel}`}</span> : null}
      </div>
      <div
        style={{ background: "var(--cc-surface-2)", borderRadius: "4px", height: "6px", width: "100%" }}
        role="img"
        aria-label={`${label} ${percent}%${reset}`}
      >
        <div
          style={{
            width: `${percent}%`,
            background: win.status === "rate-limited" ? "var(--cc-danger)" : "var(--cc-accent)",
            borderRadius: "4px",
            height: "6px",
          }}
        />
      </div>
    </div>
  );
}

export function PerformanceReportView(props: PerformanceReportViewProps): JSX.Element {
  const { vm, scope } = props;
  const [showAllSkills, setShowAllSkills] = useState(false);
  const showCost = vm.costMeasuredCount > 0;
  const hasMultiModelFallback = vm.models.some((row) => row.multiModelTaskCount > 0);
  const costMeasured = vm.costKind === "measured" || vm.costKind === "measured_zero";
  const sortedSkills = useMemo(
    () => [...vm.skillFunnel].sort((a, b) =>
      b.usedCount - a.usedCount ||
      b.injectedCount - a.injectedCount ||
      b.requestedCount - a.requestedCount ||
      b.recommendedCount - a.recommendedCount ||
      a.skill.localeCompare(b.skill)),
    [vm.skillFunnel],
  );
  const visibleSkills = showAllSkills ? sortedSkills : sortedSkills.slice(0, SKILL_PREVIEW_LIMIT);
  return (
    <>
      <div class="cc-card" aria-label="Performance summary">
        <div class="cc-kpi-grid">
          <div><div class="cc-muted">Tasks</div><div class="cc-value-zero">{vm.totalTasksLabel}</div></div>
          <div><div class="cc-muted">Total tokens</div><div class="cc-value-zero" title="Sum of reported token fields">{vm.totalTokensLabel}</div></div>
          <div><div class="cc-muted">Prompt-cache hit</div><div class="cc-value-zero">{vm.cacheHitLabel}</div><div class="cc-muted">{vm.cacheSampleDenominator}</div></div>
          <div><div class="cc-muted">Cost</div><div>{costMeasured
            ? <span class="cc-badge cc-badge-cost-measured">{vm.costLabel}</span>
            : <span class="cc-badge cc-badge-cost-unknown">Subscription / unbilled usage</span>}</div></div>
        </div>
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Models (by final task model)</h2>
        {vm.models.length === 0 ? <EmptyState title="No models" body="No model rows reported for this scope." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead>
                <tr>
                  <th>Model</th><th>Tasks (K/N)</th><th>Median (p50)</th><th>Fallback %</th><th>Verified</th>
                  <th>Done</th><th>Failed</th>{showCost ? <th>Cost</th> : null}<th>Inspect</th>
                </tr>
              </thead>
              <tbody>
                {vm.models.map((row) => {
                  const failed = firstFailedTask(props.snapshot, row.model, scope);
                  return (
                    <tr key={row.model}>
                      <td class="cc-mono" data-label="Model"><TasksLink scope={scope} patch={{ model: row.model }} title="Show this model's tasks">{row.model}</TasksLink>{row.multiModelTaskCount > 0 ? <span class="cc-badge cc-badge-warn">{row.multiModelCaveatLabel ?? `includes cumulative usage from prior fallback attempts on ${row.multiModelTaskCount} task(s)`}</span> : null}</td>
                      <td data-label="Tasks (K/N)">{row.sampleDenominator}</td>
                      <td data-label="Median (p50)">{row.duration.p50 === null
                        ? <span class="cc-value-missing">Not reported</span>
                        : <span class="cc-value-zero">{row.duration.p50Label}</span>}</td>
                      <td data-label="Fallback %">{row.fallbackRatio === null
                        ? <span class="cc-value-missing">Not reported</span>
                        : <span class="cc-value-zero">{row.fallbackLabel}</span>}</td>
                      <td data-label="Verified">{row.verificationKnown > 0
                        ? <span class="cc-value-zero">{`${row.verificationOkCount}/${row.verificationKnown}`}</span>
                        : <span class="cc-muted">—</span>}</td>
                      <td data-label="Done"><TasksLink scope={scope} patch={{ model: row.model, status: "completed" }}><span class="cc-value-zero">{row.completedCount}</span></TasksLink></td>
                      <td data-label="Failed">{row.failedCount + row.timedOutCount > 0
                        ? <TasksLink scope={scope} patch={{ model: row.model, status: "failed" }} title="Show failed and timed-out tasks"><span class="cc-value-zero">{row.failedCount + row.timedOutCount}</span></TasksLink>
                        : <span class="cc-value-zero">0</span>}</td>
                      {showCost ? <td data-label="Cost">{costCell(row)}</td> : null}
                      <td data-label="Inspect">
                        <TasksLink scope={scope} patch={{ model: row.model }} title="Show this model's tasks">Tasks</TasksLink>
                        {failed !== null ? (
                          <button type="button" class="cc-btn cc-btn-small" onClick={() => props.onSelectTask(failed)} title="Open the first failed task">Failed</button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {vm.attemptModels.length > 0 ? (
        <details class="cc-details" open={hasMultiModelFallback || undefined} title="Model attempts (recorded attempt ledger)">
          <summary class="cc-details-summary">{`Model attempts (recorded attempt ledger · ${vm.attemptModels.length} rows)`}</summary>
          <div class="cc-card">
            <p class="cc-muted">Attempts counts every recorded attempt; Distinct tasks counts each task once, even when a task has multiple attempts on the same model. Drill-down filters match a single recorded attempt (attempt model + attempt status on the same attempt record), not the final task model/status above.</p>
            <div class="cc-table-wrap cc-table-responsive">
              <table class="cc-table cc-table-responsive">
                <caption class="cc-visually-hidden">Recorded attempts by exact model and variant. Attempts is the attempt count; Distinct tasks is the number of distinct tasks with at least one such attempt.</caption>
                <thead><tr><th>Model</th><th>Attempts</th><th>Distinct tasks</th><th>Done</th><th>Failed</th><th>Timed out</th><th>Skipped</th><th>Duration total</th><th>Duration p50</th></tr></thead>
                <tbody>
                  {vm.attemptModels.map((row) => (
                    <tr key={row.model}>
                      <td class="cc-mono" data-label="Model"><TasksLink scope={scope} patch={{ attemptModel: row.model, attemptStatus: undefined, model: undefined, status: undefined }} title="Show tasks with a recorded attempt on this model (attempt ledger, not final task model)">{row.model}</TasksLink></td>
                      <td data-label="Attempts" title="Attempt count (every recorded attempt)">{row.sampleDenominator}</td>
                      <td data-label="Distinct tasks" title="Distinct tasks (each task counted once)"><span class="cc-value-zero">{row.taskCount}</span></td>
                      <td data-label="Done">{row.completedCount > 0 ? <TasksLink scope={scope} patch={{ attemptModel: row.model, attemptStatus: "completed", model: undefined, status: undefined }} title="Show tasks with a completed attempt on this model"><span class="cc-value-zero">{row.completedCount}</span></TasksLink> : <span class="cc-value-zero">0</span>}</td>
                      <td data-label="Failed">{row.failedCount > 0 ? <TasksLink scope={scope} patch={{ attemptModel: row.model, attemptStatus: "failed", model: undefined, status: undefined }} title="Show tasks with a failed attempt on this model"><span class="cc-value-zero">{row.failedCount}</span></TasksLink> : <span class="cc-value-zero">0</span>}</td>
                      <td data-label="Timed out">{row.timedOutCount > 0 ? <TasksLink scope={scope} patch={{ attemptModel: row.model, attemptStatus: "timed_out", model: undefined, status: undefined }} title="Show tasks with a timed-out attempt on this model"><span class="cc-value-zero">{row.timedOutCount}</span></TasksLink> : <span class="cc-value-zero">0</span>}</td>
                      <td data-label="Skipped">{row.skippedCount > 0 ? <TasksLink scope={scope} patch={{ attemptModel: row.model, attemptStatus: "skipped", model: undefined, status: undefined }} title="Show tasks with a skipped attempt on this model"><span class="cc-value-zero">{row.skippedCount}</span></TasksLink> : <span class="cc-value-zero">0</span>}</td>
                      <td data-label="Duration total">{row.durationMsTotal === null ? <span class="cc-value-missing">Not reported</span> : <span class="cc-value-zero">{row.durationMsTotalLabel}</span>}</td>
                      <td data-label="Duration p50">{row.durationP50Ms === null ? <span class="cc-value-missing">Not reported</span> : <span class="cc-value-zero">{row.durationP50Label}</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </details>
      ) : null}

      <div class="cc-card">
        <h2 class="cc-card-title">Roles</h2>
        {vm.roles.length === 0 ? <EmptyState title="No roles" body="No role rows reported for this scope." /> : (
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead><tr><th>Role</th><th>Tasks (K/N)</th><th>Done</th><th>Failed</th>{showCost ? <th>Cost</th> : null}</tr></thead>
              <tbody>
                {vm.roles.map((row) => (
                  <tr key={row.role}>
                    <td data-label="Role"><TasksLink scope={scope} patch={{ role: row.baseRole }} title="Show this role's tasks">{row.role}</TasksLink>{row.baseRole !== row.role ? <span class="cc-muted">{` ← ${row.baseRole}`}</span> : null}</td>
                    <td data-label="Tasks (K/N)">{row.sampleDenominator}</td>
                    <td data-label="Done"><TasksLink scope={scope} patch={{ role: row.baseRole, status: "completed" }}><span class="cc-value-zero">{row.completedCount}</span></TasksLink></td>
                    <td data-label="Failed">{row.failedCount + row.timedOutCount > 0
                      ? <TasksLink scope={scope} patch={{ role: row.baseRole, status: "failed" }} title="Show failed and timed-out tasks"><span class="cc-value-zero">{row.failedCount + row.timedOutCount}</span></TasksLink>
                      : <span class="cc-value-zero">0</span>}</td>
                    {showCost ? <td data-label="Cost">{costCell(row)}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Skills funnel (requested → injected → recommended → native tool calls)</h2>
        <p class="cc-token-note">Local skills injected into session instructions are already active for the worker and do not require calling OpenCode's native skill tool; 'Native tool calls' tracks only on-demand native skill invocations.</p>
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
              <thead><tr><th>Skill</th><th>Requested</th><th title="Local skills injected directly into session instructions and already active for the worker">Injected</th><th>Recommended</th><th title="On-demand invocations of OpenCode's native skill tool (separate from injected local skills)">Native tool calls</th></tr></thead>
              <tbody>
                {visibleSkills.map((row) => (
                  <tr key={row.skill}>
                    <td class="cc-mono" data-label="Skill"><TasksLink scope={scope} patch={{ skill: row.skill }} title="Show tasks that requested, received or used this skill">{row.skill}</TasksLink></td>
                    <td data-label="Requested"><span class="cc-value-zero">{row.requestedCount}</span></td>
                    <td data-label="Injected"><span class="cc-value-zero">{row.injectedCount}</span></td>
                    <td data-label="Recommended"><span class="cc-value-zero">{row.recommendedCount}</span></td>
                    <td data-label="Native tool calls"><span class="cc-value-zero">{row.usedCount}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {sortedSkills.length > SKILL_PREVIEW_LIMIT ? (
              <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => setShowAllSkills((v) => !v)}>
                {showAllSkills ? `Show top ${SKILL_PREVIEW_LIMIT}` : `Show all ${sortedSkills.length} skills`}
              </button>
            ) : null}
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
                    : <span class="cc-value-zero">{formatTokenTotal(row.total)}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p class="cc-token-note">{`Reasoning: ${vm.reasoningLabel}`}</p>
        <p class="cc-token-note">{`Cache hit rate: ${vm.cacheHitLabel} over ${vm.cacheSampleDenominator} eligible tasks. Session reuse is conversation continuity only, never proof of a cache hit.`}</p>
        <p>{costCell({ costKind: vm.costKind, costLabel: vm.costLabel })}
          <span class="cc-muted">{` over ${vm.costSampleDenominator} tasks`}</span></p>
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">OpenCode Go accounts</h2>
        {!vm.accountsAvailable || vm.goAccounts.length === 0 ? (
          <p class="cc-muted" style={{ margin: 0 }}>
            {!vm.accountsAvailable
              ? "OpenCode Go account status unavailable — doctor did not report accounts."
              : "No OpenCode Go accounts configured."}
          </p>
        ) : vm.goAccounts.map((account) => (
          <div key={account.id} style={{ marginBottom: "12px" }}>
            <p style={{ margin: "0 0 4px" }}>
              <strong class="cc-mono">{account.label || account.id}</strong>
              {` · `}
              {!account.usageAvailable ? (
                <span class="cc-badge cc-badge-neutral">Quota unavailable</span>
              ) : accountRateLimited(account) ? (
                <span class="cc-badge cc-badge-warn">Rate-limited</span>
              ) : (
                <span class={account.healthy ? "cc-badge cc-badge-ok" : "cc-badge cc-badge-warn"}>
                  {account.healthy ? "Healthy" : "Degraded"}
                </span>
              )}
              {account.active ? null : <span class="cc-muted"> (inactive)</span>}
            </p>
            {!account.usageAvailable ? (
              <p class="cc-muted" style={{ margin: 0 }}>Quota details unavailable for this API key scope</p>
            ) : (
              <div style={{ display: "grid", gap: "6px", maxWidth: "min(420px, 100%)" }}>
                {account.rolling !== null ? <QuotaWindow label="Rolling" win={account.rolling} /> : null}
                {account.weekly !== null ? <QuotaWindow label="Weekly" win={account.weekly} /> : null}
                {account.monthly !== null ? <QuotaWindow label="Monthly" win={account.monthly} /> : null}
                {account.rolling === null && account.weekly === null && account.monthly === null && account.bottleneckPercent !== null ? (
                  <QuotaWindow
                    label="Quota usage"
                    win={{
                      status: account.healthy ? "ok" : "rate-limited",
                      percent: account.bottleneckPercent,
                      resetsAt: null,
                      resetLabel: "—",
                    }}
                  />
                ) : null}
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

export function PerformanceScreen(props: PerformanceScreenProps): JSX.Element {
  const { scope } = props;
  const [report, setReport] = useState<PerformanceReport | null>(null);
  const [doctor, setDoctor] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const reportRef = useRef<PerformanceReport | null>(report);
  reportRef.current = report;
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const fetchLatest = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestSeq = ++requestSeqRef.current;
    if (reportRef.current === null) setLoading(true);
    setError(null);
    const query = perfQuery(scopeRef.current);
    try {
      const [perf, doc] = await Promise.all([
        apiFetch<PerformanceReport>(`/api/performance${query}`, { signal: controller.signal }),
        apiFetch<unknown>("/api/doctor", { signal: controller.signal }).catch(() => null),
      ]);
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setReport(perf);
      setDoctor(doc);
      setLoading(false);
    } catch (err: unknown) {
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setError(err instanceof ApiError ? err.message : "Performance report is unavailable");
      setLoading(false);
    }
  }, []);

  const schedulerRef = useRef<ReturnType<typeof createThrottledRefresh> | null>(null);
  useEffect(() => {
    const scheduler = createThrottledRefresh({ minIntervalMs: 5000, run: fetchLatest });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      schedulerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current++;
    };
  }, [fetchLatest]);

  const scopeKey = `${scope.ws ?? ""}|${scope.instance ?? ""}|${scope.range ?? ""}`;
  const lastScopeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastScopeKeyRef.current === scopeKey) return;
    lastScopeKeyRef.current = scopeKey;
    const scheduler = schedulerRef.current;
    if (scheduler === null) return;
    scheduler.reset();
    abortRef.current?.abort();
    requestSeqRef.current++;
    scheduler.trigger();
  }, [scopeKey]);

  const snapshotSeq = props.snapshot?.seq ?? 0;
  const lastSeqRef = useRef(snapshotSeq);
  useEffect(() => {
    if (lastSeqRef.current === snapshotSeq) return;
    lastSeqRef.current = snapshotSeq;
    schedulerRef.current?.trigger();
  }, [snapshotSeq]);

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
      <PerformanceReportView vm={vm} snapshot={props.snapshot} scope={scope} onSelectTask={props.onSelectTask} />
    </section>
  );
}
