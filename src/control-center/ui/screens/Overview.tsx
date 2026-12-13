import { useMemo } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { buildOverviewViewModel } from "../viewmodel/overview.js";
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
  const ms = Math.max(0, nowMs - startedAt);
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h`;
}

function fmtClock(ms: number | null): JSX.Element {
  if (ms === null || !Number.isFinite(ms)) return <ValueMissing label="Not recorded" />;
  return <span>{new Date(ms).toISOString().slice(11, 19)}</span>;
}

export function OverviewScreen(props: OverviewScreenProps): JSX.Element {
  const vm = useMemo(
    () => buildOverviewViewModel(props.snapshot, props.scope),
    [props.snapshot, props.scope],
  );

  const runtime = useMemo(() => {
    let active = 0;
    let limit = 0;
    let waiting = 0;
    let cooldowns = 0;
    let cooldownKeys: string[] = [];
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

  return (
    <div>
      <div class="cc-section-head">
        <h1 class="cc-page-title">Overview</h1>
        <span class="cc-freshness">{`as of ${new Date(vm.asOf).toISOString().slice(11, 19)}`}</span>
      </div>

      <div class="cc-card" aria-label="Health and capacity">
        <h2 class="cc-card-title">Health / Capacity</h2>
        <div class="cc-grid">
          <div><div class="cc-muted">Active</div><div><ZeroValue value={vm.health.active} /></div></div>
          <div><div class="cc-muted">Queued</div><div><ZeroValue value={vm.health.queued} /></div></div>
          <div><div class="cc-muted">Attention</div><div><ZeroValue value={vm.health.attention} /></div></div>
          <div><div class="cc-muted">Retained</div><div><ZeroValue value={vm.health.totalRetained} /></div></div>
          <div><div class="cc-muted">Hot</div><div><ZeroValue value={vm.health.hot} /></div></div>
          <div><div class="cc-muted">Cold</div><div><ZeroValue value={vm.health.cold} /></div></div>
          {runtime.hasRuntime ? (
            <div><div class="cc-muted">Live slots</div><div><span class="cc-value-zero">{`${runtime.active}/${runtime.limit} active, ${runtime.waiting} waiting`}</span></div></div>
          ) : null}
          {runtime.hasRuntime && runtime.cooldowns > 0 ? (
            <div><div class="cc-muted">Active cooldowns</div><div><span class="cc-value-zero">{`${runtime.cooldowns}${runtime.cooldownKeys.length > 0 ? ` (${runtime.cooldownKeys.join(", ")})` : ""}`}</span></div></div>
          ) : null}
        </div>
        <p class="cc-muted" style={{ margin: "12px 0 0" }}>{`Sample ${vm.health.sampleDenominator} live of retained`}</p>
      </div>

      <h2 class="cc-card-title">Attention</h2>
      {vm.attentionStack.length === 0 ? (
        <Notice>Idle — no active workers</Notice>
      ) : (
        <ul class="cc-attention-list">
          {vm.attentionStack.map((item) => (
            <li key={item.taskId} class={toneClass(item.tone)}>
              <strong>{item.label}</strong>
              <span class="cc-mono cc-truncate">{item.taskId}</span>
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
            <div class="cc-table-wrap">
              <table class="cc-table">
                <thead><tr><th>Task</th><th>Role</th><th>Phase</th><th>Tools</th><th>Reasoning</th><th>Elapsed</th><th>Liveness</th></tr></thead>
                <tbody>
                  {vm.activeWorkers.map((w) => {
                    const live = liveById.get(w.taskId);
                    const reasoning = live?.reasoningChars ?? null;
                    return (
                      <tr key={w.taskId}>
                        <td><button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(w.taskId)}>{w.taskId}</button></td>
                        <td>{w.role}</td>
                        <td><span class="cc-badge cc-badge-info">{w.phase}</span></td>
                        <td>{w.toolCount === null ? <ValueMissing label="Not reported" /> : <ZeroValue value={w.toolCount} />}</td>
                        <td>{reasoning === null ? <ValueMissing label="Not reported" /> : <ZeroValue value={reasoning} />}</td>
                        <td><span class="cc-value-zero">{fmtElapsed(w.startedAt, vm.asOf)}</span></td>
                        <td>{w.stale ? <span class="cc-badge cc-badge-warn">Stale</span> : <span class="cc-badge cc-badge-ok">Live</span>}</td>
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
            <div class="cc-table-wrap">
              <table class="cc-table">
                <thead><tr><th>Task</th><th>Finished</th><th>Cost</th><th>Milestones</th></tr></thead>
                <tbody>
                  {vm.recentCompletions.slice(0, 10).map((c) => {
                    const full = taskById.get(c.taskId);
                    return (
                      <tr key={c.taskId}>
                        <td><button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(c.taskId)}>{c.taskId}</button></td>
                        <td>{c.finishedAt === null ? <ValueMissing label="Not recorded" /> : fmtClock(c.finishedAt)}</td>
                        <td><CostBadge costUsd={full?.costUsd ?? null} provenance={full?.costProvenance} /></td>
                        <td>
                          <MilestoneBadges
                            execLabel={c.executionMilestone.label}
                            verifyLabel={c.verificationMilestone.label}
                            integrateLabel={c.integrationMilestone.label}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {props.snapshot.degraded ? <Banner tone="warn">Snapshot degraded — some sources unavailable. Values shown are last-known.</Banner> : null}
    </div>
  );
}
