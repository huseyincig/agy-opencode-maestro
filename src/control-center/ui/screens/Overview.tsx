import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { buildOverviewViewModel } from "../viewmodel/overview.js";
import type { OverviewWorkspaceRow } from "../viewmodel/overview.js";
import { scopeHref, TasksLink } from "../components/Links.js";
import { QuotaStrip } from "../components/QuotaStrip.js";
import { apiFetch } from "../api.js";
import { createThrottledRefresh } from "../live-refresh.js";
import {
  formatAgo,
  formatClock,
  formatDateTime,
  formatDuration,
  formatToolMix,
  formatTokens,
} from "../format.js";
import {
  Banner,
  CostBadge,
  EmptyState,
  MilestoneBadges,
  Notice,
  SkeletonRows,
  ValueMissing,
  ZeroValue,
} from "../components/States.js";

interface OverviewScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
  onOpenCollab?: (groupId: string) => void;
}

function toneClass(tone: string): string {
  if (tone === "needs-input") return "cc-attention-item cc-tone-needs-input";
  if (tone === "failed") return "cc-attention-item cc-tone-failed";
  if (tone === "unintegrated") return "cc-attention-item cc-tone-unintegrated";
  return "cc-attention-item cc-tone-stale";
}

function fmtElapsed(startedAt: number, nowMs: number): string {
  return formatDuration(Math.max(0, nowMs - startedAt));
}

function Kpi(props: { label: string; href: string | null; children: JSX.Element; hint?: string }): JSX.Element {
  const inner = (
    <>
      <div class="cc-muted">{props.label}</div>
      <div>{props.children}</div>
    </>
  );
  return props.href === null ? <div>{inner}</div> : (
    <div><a class="cc-kpi-link" href={props.href} title={props.hint}>{inner}</a></div>
  );
}

const WRITE_ROLES = new Set(["writer", "coder", "designer"]);

function completionIntegrateLabel(c: {
  baseRole: string;
  integrationState: string | null;
  worktreeTracked: boolean;
  integrationMilestone: { label: string };
}): string | null {
  if (!WRITE_ROLES.has(c.baseRole)) return null;
  const state = (c.integrationState ?? "").toLowerCase();
  if ((state === "" || state === "unknown") && !c.worktreeTracked) return null;
  return c.integrationMilestone.label;
}

function WorkspaceStrip(props: { workspaces: OverviewWorkspaceRow[]; scope: ScopeParams }): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  if (props.workspaces.length <= 1) return null;
  const sorted = [...props.workspaces].sort((a, b) => b.taskCount - a.taskCount || a.label.localeCompare(b.label));
  const visible = expanded ? sorted : sorted.slice(0, 5);
  const hidden = sorted.length - visible.length;
  return (
    <nav class="cc-ws-strip" aria-label="Workspace quick filters">
      {visible.map((ws) => {
        const isActive = props.scope.ws === ws.workspaceId;
        return (
          <a
            key={ws.workspaceId}
            class={isActive ? "cc-ws-chip cc-is-active" : "cc-ws-chip"}
            href={scopeHref("overview", props.scope, { ws: isActive ? "" : ws.workspaceId })}
            aria-current={isActive ? "true" : undefined}
            title={`Show ${ws.label} overview (${ws.taskCount} task${ws.taskCount === 1 ? "" : "s"})`}
          >
            {`${ws.label} · ${ws.taskCount}`}
          </a>
        );
      })}
      {sorted.length > 5 ? (
        <button type="button" class="cc-ws-chip cc-btn cc-btn-ghost cc-btn-small" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Show fewer" : `+${hidden} more`}
        </button>
      ) : null}
    </nav>
  );
}

function commandLabel(count: number): string {
  return `${count} cmd${count === 1 ? "" : "s"}`;
}

function fileLabel(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

export function OverviewScreen(props: OverviewScreenProps): JSX.Element {
  const vm = useMemo(
    () => buildOverviewViewModel(props.snapshot, props.scope),
    [props.snapshot, props.scope],
  );
  const [doctor, setDoctor] = useState<unknown>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  const fetchDoctor = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestSeq = ++requestSeqRef.current;
    try {
      const doc = await apiFetch<unknown>("/api/doctor", { signal: controller.signal });
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setDoctor(doc ?? null);
    } catch {
      // Optional status endpoint: keep the last known doctor projection.
    }
  }, []);

  const schedulerRef = useRef<ReturnType<typeof createThrottledRefresh> | null>(null);
  useEffect(() => {
    const scheduler = createThrottledRefresh({ minIntervalMs: 5000, run: fetchDoctor });
    schedulerRef.current = scheduler;
    scheduler.trigger();
    return () => {
      scheduler.dispose();
      schedulerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current++;
    };
  }, [fetchDoctor]);

  const snapshotSeq = props.snapshot?.seq ?? 0;
  const lastSeqRef = useRef(snapshotSeq);
  useEffect(() => {
    if (lastSeqRef.current === snapshotSeq) return;
    lastSeqRef.current = snapshotSeq;
    schedulerRef.current?.trigger();
  }, [snapshotSeq]);

  const runtime = useMemo(() => {
    let active = 0;
    let limit = 0;
    let waiting = 0;
    let cooldowns = 0;
    const cooldownKeys: string[] = [];
    for (const inst of props.snapshot?.instances ?? []) {
      const r = inst.runtime;
      if (!r) continue;
      active += r.globalSlots.active;
      limit += r.globalSlots.limit;
      waiting += r.globalSlots.waiting;
      cooldowns += r.activeCooldowns.length;
      for (const c of r.activeCooldowns.slice(0, 4)) cooldownKeys.push(c.key);
    }
    return { active, limit, waiting, cooldowns, cooldownKeys, hasRuntime: (props.snapshot?.instances ?? []).some((i) => i.runtime) };
  }, [props.snapshot]);

  if (props.snapshot === null) {
    return (
      <div>
        <div class="cc-section-head"><h1 class="cc-page-title">Overview</h1></div>
        <SkeletonRows rows={6} label="Loading overview" />
      </div>
    );
  }

  if (vm.isEmpty) {
    return (
      <div>
        <div class="cc-section-head"><h1 class="cc-page-title">Overview</h1></div>
        <WorkspaceStrip workspaces={vm.workspaces} scope={props.scope} />
        <QuotaStrip doctor={doctor} />
        <EmptyState
          title="No tasks yet"
          body="No runs have been recorded in this scope. Check System health for daemon status."
          href="#/system"
          linkLabel="Open System health"
        />
      </div>
    );
  }

  const liveById = new Map((props.snapshot.liveTasks ?? []).map((l) => [l.taskId, l]));
  const taskById = new Map((props.snapshot.tasks ?? props.snapshot.taskSummaries ?? []).map((t) => [t.taskId, t]));

  const tokenSummary = vm.tokenSummary;
  const tokenParts: string[] = [];
  if (tokenSummary.totalTokens !== null) tokenParts.push(formatTokens(tokenSummary.totalTokens));
  if (tokenSummary.cacheHitRate !== null) tokenParts.push(`${tokenSummary.cacheHitRate}% cache`);
  const tokenLabel = tokenParts.join(" · ");
  const showCost = tokenSummary.hasMeasuredCost;

  return (
    <div>
      <div class="cc-section-head">
        <h1 class="cc-page-title">Overview</h1>
        <span class="cc-freshness">{`as of ${formatClock(vm.asOf)} (local)`}</span>
      </div>

      <WorkspaceStrip workspaces={vm.workspaces} scope={props.scope} />
      <QuotaStrip doctor={doctor} />

      <div class="cc-card" aria-label="Health and capacity">
        <h2 class="cc-card-title">Health / Capacity</h2>
        <div class="cc-kpi-grid">
          <Kpi label="Active" href={scopeHref("tasks", props.scope, { status: "active" })} hint="Show running and queued tasks"><ZeroValue value={vm.health.active} /></Kpi>
          <Kpi label="Queued" href={scopeHref("tasks", props.scope, { status: "queued" })} hint="Show queued tasks"><ZeroValue value={vm.health.queued} /></Kpi>
          <Kpi label="Attention" href={scopeHref("recovery", props.scope, {})} hint="Open Recovery"><ZeroValue value={vm.health.attention} /></Kpi>
          <Kpi label="Tasks" href={scopeHref("tasks", props.scope, {})} hint="Open scoped tasks"><ZeroValue value={vm.health.totalTasks} /></Kpi>
          <Kpi label="Tokens / Cache" href={scopeHref("performance", props.scope, {})} hint="Open Performance token and cache breakdown">
            {tokenLabel.length > 0 ? <span class="cc-value-zero">{tokenLabel}</span> : <ValueMissing label="Not reported" />}
          </Kpi>
          {tokenSummary.hasMeasuredCost ? (
            <Kpi label="Measured cost" href={scopeHref("performance", props.scope, {})} hint="Measured provider cost">
              <CostBadge costUsd={tokenSummary.measuredCostUsd} provenance="measured" />
            </Kpi>
          ) : null}
          {runtime.hasRuntime ? (
            <div><div class="cc-muted">Live slots</div><div><span class="cc-value-zero">{`${runtime.active}/${runtime.limit} active, ${runtime.waiting} waiting`}</span></div></div>
          ) : null}
          {runtime.hasRuntime && runtime.cooldowns > 0 ? (
            <div><div class="cc-muted">Active cooldowns</div><div><span class="cc-value-zero">{`${runtime.cooldowns}${runtime.cooldownKeys.length > 0 ? ` (${runtime.cooldownKeys.join(", ")})` : ""}`}</span></div></div>
          ) : null}
        </div>
      </div>

      <h2 class="cc-card-title">Attention</h2>
      {vm.attentionStack.length === 0 ? (
        vm.historicalFailureCount > 0 ? (
          <EmptyState
            title="No active attention items"
            body={`${vm.historicalFailureCount} historical failed or timed-out run${vm.historicalFailureCount === 1 ? "" : "s"} in scope. Review them in Recovery when triaging.`}
            href={scopeHref("recovery", props.scope, {})}
            linkLabel="Open Recovery"
          />
        ) : <Notice>Nothing needs attention right now.</Notice>
      ) : (
        <ul class="cc-attention-list">
          {vm.attentionStack.map((item) => (
            <li key={item.taskId} class={toneClass(item.tone)}>
              <strong>{item.label}</strong>
              <span class="cc-mono cc-truncate">{item.taskId}</span>
              {item.at !== null ? (
                <span class="cc-muted cc-time" title={formatDateTime(item.at)}>{formatAgo(item.at, vm.asOf)}</span>
              ) : null}
              {item.message ? <span class="cc-muted">{item.message}</span> : null}
              <button type="button" class="cc-btn cc-btn-small" onClick={() => props.onSelectTask(item.taskId)}>
                Open task
              </button>
            </li>
          ))}
        </ul>
      )}

      <div class="cc-card">
        <h2 class="cc-card-title">Active Workers</h2>
        {vm.activeWorkers.length === 0 ? (
          <Notice>Idle — no active workers</Notice>
        ) : (
          <div class="cc-scroll-x">
            <div class="cc-table-wrap cc-table-responsive">
              <table class="cc-table cc-table-responsive">
                <thead><tr><th>Started</th><th>Task</th><th>Role</th><th>Model</th><th>Phase</th><th>Tools</th><th>Reasoning</th><th>Elapsed</th><th>Liveness</th></tr></thead>
                <tbody>
                  {vm.activeWorkers.map((w) => {
                    const live = liveById.get(w.taskId);
                    const reasoning = live?.reasoningChars ?? null;
                    const crumb = w.lastBreadcrumb ?? w.lastTool;
                    const mix = formatToolMix(w.toolCounts);
                    const touched = w.touchedCount !== null && w.touchedCount > 0 ? fileLabel(w.touchedCount) : null;
                    return (
                      <tr key={w.taskId}>
                        <td class="cc-time" data-label="Started">{formatDateTime(w.startedAt)}</td>
                        <td data-label="Task">
                          <button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(w.taskId)}>{w.taskId}</button>
                          {w.summary !== null ? <span class="cc-cell-sub" title={w.summary}>{w.summary}</span> : null}
                        </td>
                        <td data-label="Role"><TasksLink scope={props.scope} patch={{ role: w.baseRole }} class="cc-link cc-role">{w.role}</TasksLink></td>
                        <td class="cc-mono cc-truncate" data-label="Model"><TasksLink scope={props.scope} patch={{ model: w.modelUsed.split("#")[0] ?? w.modelUsed }}>{w.modelUsed}</TasksLink></td>
                        <td data-label="Phase">
                          <span class="cc-badge cc-badge-info">{w.phase}</span>
                          {crumb ? <span class="cc-live-crumb" title={crumb}>{crumb}</span> : null}
                        </td>
                        <td data-label="Tools">
                          {mix !== null
                            ? <span class="cc-tool-mix" title="Tool breakdown">{mix}</span>
                            : w.toolCount === null ? <ValueMissing label="Not reported" /> : <ZeroValue value={w.toolCount} />}
                          {touched !== null ? <span class="cc-cell-sub">{touched}</span> : null}
                        </td>
                        <td data-label="Reasoning">{reasoning === null ? <ValueMissing label="Not reported" /> : <ZeroValue value={reasoning} />}</td>
                        <td data-label="Elapsed"><span class="cc-value-zero">{fmtElapsed(w.startedAt, vm.asOf)}</span></td>
                        <td data-label="Liveness">{w.stale ? <span class="cc-badge cc-badge-warn">Stale</span> : <span class="cc-badge cc-badge-ok">Live</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      <div class="cc-card">
        <h2 class="cc-card-title">Recent Completions</h2>
        {vm.recentCompletions.length === 0 ? (
          <p class="cc-muted" style={{ margin: 0 }}>No completed runs in scope yet.</p>
        ) : (
          <div class="cc-scroll-x">
            <div class="cc-table-wrap cc-table-responsive">
              <table class="cc-table cc-table-responsive">
                <thead><tr><th>Finished</th><th>Task</th><th>Role</th><th>Model</th><th>Duration</th><th>{showCost ? "Cost" : "Tokens / Cache"}</th><th>Milestones</th></tr></thead>
                <tbody>
                  {vm.recentCompletions.slice(0, 10).map((c) => {
                    const full = taskById.get(c.taskId);
                    return (
                      <tr key={c.taskId}>
                        <td class="cc-time" data-label="Finished">
                          {c.finishedAt === null ? <ValueMissing label="Not recorded" /> : formatDateTime(c.finishedAt)}
                          {c.finishedAt !== null ? <span class="cc-cell-sub">{formatAgo(c.finishedAt, vm.asOf)}</span> : null}
                        </td>
                        <td data-label="Task">
                          <button
                            type="button"
                            class="cc-task-primary"
                            onClick={() => props.onSelectTask(c.taskId)}
                            title={c.summary ?? c.taskId}
                          >
                            {c.summary ?? c.taskId}
                          </button>
                          <span class="cc-task-id-sub" title={c.taskId}>{c.taskId}</span>
                        </td>
                        <td data-label="Role"><TasksLink scope={props.scope} patch={{ role: c.baseRole }} class="cc-link cc-role">{c.role}</TasksLink></td>
                        <td class="cc-mono cc-truncate" data-label="Model"><TasksLink scope={props.scope} patch={{ model: c.modelUsed.split("#")[0] ?? c.modelUsed }}>{c.modelUsed}</TasksLink></td>
                        <td class="cc-time" data-label="Duration">{c.durationMs === null ? <ValueMissing label="Not recorded" /> : formatDuration(c.durationMs)}</td>
                        {showCost ? (
                          <td data-label="Cost"><CostBadge costUsd={full?.costUsd ?? null} provenance={full?.costProvenance} /></td>
                        ) : (
                          <td data-label="Tokens / Cache">
                            {c.tokensTotal === null ? <ValueMissing label="Not reported" /> : <span class="cc-value-zero">{formatTokens(c.tokensTotal)}</span>}
                            {c.cacheHitPct !== null ? <span class="cc-cell-sub">{`${c.cacheHitPct}% cache`}</span> : null}
                          </td>
                        )}
                        <td data-label="Milestones">
                          <MilestoneBadges
                            execLabel={c.executionMilestone.label}
                            verifyLabel={c.verificationMilestone.label}
                            integrateLabel={completionIntegrateLabel(c)}
                            showAcceptance={false}
                          />
                          <div class="cc-completion-meta">
                            {c.verifiedOk === true ? (
                              <span class="cc-badge cc-badge-ok">
                                {c.verifiedCommandsCount > 0 ? `Verified · ${commandLabel(c.verifiedCommandsCount)}` : "Verified"}
                              </span>
                            ) : c.verifiedOk === false ? (
                              <span class="cc-badge cc-badge-error">
                                {c.verifiedCommandsCount > 0 ? `Failed · ${commandLabel(c.verifiedCommandsCount)}` : "Verification failed"}
                              </span>
                            ) : c.verifiedCommandsCount > 0 ? (
                              <span class="cc-badge cc-badge-neutral">{commandLabel(c.verifiedCommandsCount)}</span>
                            ) : null}
                            {c.filesChangedCount > 0 ? <span class="cc-muted">{fileLabel(c.filesChangedCount)}</span> : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {vm.recentCompletions.length > 0 ? (
          <>
            {!showCost ? <p class="cc-token-note">{"Subscription / unbilled usage — cost is not measured in this scope."}</p> : null}
            <p class="cc-token-note" title="Acceptance: Unobservable">Acceptance is unobservable by automation — human verification required</p>
          </>
        ) : null}
      </div>

      {props.snapshot.degraded ? <Banner tone="warn">Snapshot degraded — some sources unavailable. Values shown are last-known.</Banner> : null}
    </div>
  );
}
