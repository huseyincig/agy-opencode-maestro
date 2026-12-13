import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import { navigate, withScope } from "../router.js";
import type { ScopeParams } from "../router.js";
import {
  buildTasksViewModel,
  focusGanttItems,
  GANTT_WINDOWS,
  groupTaskRows,
} from "../viewmodel/tasks.js";
import type { GanttWindowKey, TaskGroupMode, TaskRow } from "../viewmodel/tasks.js";
import { DagView } from "../components/DagView.js";
import { GanttView } from "../components/GanttView.js";
import { scopeHref, TasksLink } from "../components/Links.js";
import {
  Banner,
  CostBadge,
  EmptyState,
  Notice,
  SkeletonRows,
  ValueMissing,
} from "../components/States.js";
import { dayKey, formatAgo, formatClock, formatDateTime, formatDuration, shortId } from "../format.js";

interface TasksScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

type Mode = "list" | "gantt" | "dag";

const STATUS_OPTIONS: Array<[string, string]> = [
  ["active", "Active (running + queued)"],
  ["running", "running"],
  ["queued", "queued"],
  ["needs_input", "needs_input"],
  ["completed", "completed"],
  ["failed", "failed / timed_out"],
  ["cancelled", "cancelled"],
];

const FILTER_KEYS = ["role", "model", "status", "batch", "skill", "instance", "attemptModel", "attemptStatus"] as const;
const CLEARED: Partial<ScopeParams> = { role: "", model: "", status: "", batch: "", skill: "", instance: "", attemptModel: "", attemptStatus: "" };
const ATTEMPT_CLEARED: Partial<ScopeParams> = { attemptModel: "", attemptStatus: "" };

function statusTone(status: string): string {
  if (status === "completed") return "cc-badge cc-badge-ok";
  if (status === "failed" || status === "timed_out") return "cc-badge cc-badge-error";
  if (status === "needs_input") return "cc-badge cc-badge-info";
  if (status === "running") return "cc-badge cc-badge-ok";
  if (status === "queued") return "cc-badge cc-badge-warn";
  return "cc-badge cc-badge-neutral";
}

function localTick(ms: number, durationMs: number): string {
  return durationMs >= 86_400_000 ? dayKey(ms) : formatClock(ms);
}

function TaskRowView(props: {
  row: TaskRow;
  scope: ScopeParams;
  nowMs: number;
  onSelectTask: (taskId: string) => void;
}): JSX.Element {
  const r = props.row;
  return (
    <tr>
      <td class="cc-time" data-label="Started" title={`${formatDateTime(r.startedAt)} (${r.startedAt})`}>
        {formatDateTime(r.startedAt)}
        <span class="cc-cell-sub">{formatAgo(r.startedAt, props.nowMs)}</span>
      </td>
      <td data-label="Task">
        <button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(r.taskId)}>
          {r.taskId}
        </button>
        {r.storageTier === "cold" ? <span class="cc-badge cc-badge-cold">Cold — ledger only</span> : null}
        {r.summary !== null ? <span class="cc-cell-sub" title={r.summary}>{r.summary}</span> : null}
      </td>
      <td data-label="Role"><TasksLink scope={props.scope} patch={{ role: r.baseRole }} title={`Show all ${r.baseRole} tasks`}>{r.role}</TasksLink></td>
      <td data-label="Status"><span class={statusTone(r.status)}>{r.status}</span></td>
      <td class="cc-mono cc-truncate" data-label="Model">
        <TasksLink scope={props.scope} patch={{ model: r.modelUsed.split("#")[0] ?? r.modelUsed }} title={`Show all tasks on ${r.modelUsed}`}>
          {r.modelUsed}
        </TasksLink>
      </td>
      <td class="cc-time" data-label="Duration">{r.durationMs === null ? <ValueMissing label="Not recorded" /> : formatDuration(r.durationMs)}</td>
      <td data-label="Session">
        {r.instanceId ? (
          <TasksLink scope={props.scope} patch={{ instance: r.instanceId }} title={`Antigravity session ${r.instanceId}`}>
            <span class="cc-mono">{shortId(r.instanceId)}</span>
          </TasksLink>
        ) : <ValueMissing label="Unknown" />}
      </td>
      <td data-label="Cost"><CostBadge costUsd={r.costUsd} provenance={r.costProvenance} /></td>
    </tr>
  );
}

export function TasksScreen(props: TasksScreenProps): JSX.Element {
  const { scope } = props;
  const [mode, setMode] = useState<Mode>("list");
  const [groupMode, setGroupMode] = useState<TaskGroupMode>("day");
  const [windowKey, setWindowKey] = useState<GanttWindowKey>("auto");

  const vm = useMemo(() => buildTasksViewModel(props.snapshot, scope), [props.snapshot, scope]);
  // Option lists come from the scope *without* attribute filters so options never disappear.
  const optionVm = useMemo(
    () => buildTasksViewModel(props.snapshot, withScope(scope, CLEARED)),
    [props.snapshot, scope],
  );
  const roles = useMemo(() => [...new Set(optionVm.rows.map((r) => r.baseRole))].sort(), [optionVm]);
  const nowMs = props.snapshot?.asOf ?? Date.now();
  const groups = useMemo(() => groupTaskRows(vm.rows, groupMode, nowMs), [vm, groupMode, nowMs]);

  const focused = useMemo(() => focusGanttItems(vm.ganttItems, windowKey, nowMs), [vm, windowKey, nowMs]);
  const focusedIds = useMemo(() => new Set(focused.map((g) => g.taskId)), [focused]);
  const focusedDag = useMemo(() => vm.dagNodes.filter((n) => focusedIds.has(n.taskId)), [vm, focusedIds]);

  const setFilter = (patch: Partial<ScopeParams>): void =>
    navigate({ section: "tasks", scope: withScope(scope, patch) });

  if (props.snapshot === null) {
    return (
      <div>
        <div class="cc-section-head"><h1 class="cc-page-title">Tasks</h1></div>
        <SkeletonRows rows={6} label="Loading tasks" />
      </div>
    );
  }

  const activeFilters = FILTER_KEYS.filter((k) => scope[k] !== undefined);
  const hasFilters = activeFilters.length > 0;

  if (vm.isEmpty && !hasFilters) {
    return (
      <div>
        <div class="cc-section-head"><h1 class="cc-page-title">Tasks</h1></div>
        <EmptyState
          title="No tasks yet"
          body="No runs have been recorded in this scope. Adjust the scope or check System health."
          href="#/system"
          linkLabel="Open System health"
        />
      </div>
    );
  }

  return (
    <div>
      <div class="cc-section-head">
        <h1 class="cc-page-title">Tasks</h1>
        <span class="cc-muted">{vm.hasAttemptFilter ? `${vm.distinctTaskCount} distinct tasks shown` : `${vm.total} shown`}</span>
      </div>

      {vm.hasAttemptFilter ? (
        <Banner tone="info">
          <span>{vm.attemptFilterLabel ?? "Attempt filter"}</span>
          {` — ${vm.distinctTaskCount} distinct task(s) shown (a task appears once even with multiple matching attempts; this is not the final task model/status filter). `}
          <a class="cc-btn cc-btn-small" href={scopeHref("tasks", scope, ATTEMPT_CLEARED)}>Clear attempt filter</a>
        </Banner>
      ) : null}

      <div class="cc-tabs" role="tablist" aria-label="Task view mode">
        {(["list", "gantt", "dag"] as Mode[]).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            class={mode === m ? "cc-tab cc-is-active" : "cc-tab"}
            onClick={() => setMode(m)}
          >
            {m === "list" ? "List" : m === "gantt" ? "Gantt" : "DAG"}
          </button>
        ))}
      </div>

      <div class="cc-filter-bar" aria-label="Quick filters">
        <label class="cc-visually-hidden" htmlFor="cc-status-filter">Status</label>
        <select id="cc-status-filter" class="cc-select" value={scope.status ?? ""} onChange={(e) => setFilter({ status: (e.target as HTMLSelectElement).value })}>
          <option value="">All statuses</option>
          {STATUS_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <label class="cc-visually-hidden" htmlFor="cc-role-filter">Role</label>
        <select id="cc-role-filter" class="cc-select" value={scope.role ?? ""} onChange={(e) => setFilter({ role: (e.target as HTMLSelectElement).value })}>
          <option value="">All roles</option>
          {roles.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        {mode === "list" ? (
          <>
            <label class="cc-visually-hidden" htmlFor="cc-group-mode">Group by</label>
            <select id="cc-group-mode" class="cc-select" value={groupMode} onChange={(e) => setGroupMode((e.target as HTMLSelectElement).value as TaskGroupMode)}>
              <option value="day">Group by day</option>
              <option value="session">Group by Antigravity session</option>
              <option value="batch">Group by batch</option>
            </select>
          </>
        ) : (
          <>
            <label class="cc-visually-hidden" htmlFor="cc-window">Time window</label>
            <select id="cc-window" class="cc-select" value={windowKey} onChange={(e) => setWindowKey((e.target as HTMLSelectElement).value as GanttWindowKey)}>
              {GANTT_WINDOWS.map((w) => <option key={w.key} value={w.key}>{w.label}</option>)}
            </select>
          </>
        )}
        {activeFilters.map((k) => (
          <a
            key={k}
            class="cc-chip cc-is-active"
            href={scopeHref("tasks", scope, { [k]: "" })}
            title="Remove this filter"
          >
            {`${k}=${k === "instance" || k === "batch" ? shortId(scope[k]) : scope[k]} ✕`}
          </a>
        ))}
        {hasFilters ? <a class="cc-btn cc-btn-small" href={scopeHref("tasks", scope, CLEARED)}>Clear all filters</a> : null}
      </div>

      {vm.hasLegacyPreG02 ? (
        <Banner tone="info">Legacy rows present: queue/exec split not recorded. Observed wall-clock overlap only — not causal dependency.</Banner>
      ) : null}

      {vm.rows.length === 0 ? (
        <div class="cc-notice">
          <p style={{ margin: "0 0 8px" }}>No tasks match this filter combination.</p>
          <a class="cc-btn cc-btn-small" href={scopeHref("tasks", scope, CLEARED)}>Clear all filters</a>
        </div>
      ) : mode === "gantt" ? (
        <div class="cc-tab-panel">
          <p class="cc-muted" style={{ margin: "0 0 8px" }}>
            {`Showing ${focused.length} of ${vm.ganttItems.length} tasks · times in your local time zone`}
          </p>
          {focused.length === 0
            ? <Notice>No tasks in this window — widen the time window above.</Notice>
            : <GanttView items={focused} onSelect={props.onSelectTask} formatTick={localTick} />}
        </div>
      ) : mode === "dag" ? (
        <div class="cc-tab-panel">
          <p class="cc-muted" style={{ margin: "0 0 8px" }}>{`Showing ${focusedDag.length} of ${vm.dagNodes.length} tasks`}</p>
          {focusedDag.length === 0
            ? <Notice>No tasks in this window — widen the time window above.</Notice>
            : <DagView nodes={focusedDag} onSelect={props.onSelectTask} />}
        </div>
      ) : (
        <div class="cc-tab-panel">
          {groups.map((g) => (
            <div key={g.key || "none"} class="cc-card">
              <h2 class="cc-card-title cc-group-head">
                <span>{g.label}</span>
                <span class="cc-group-span">{`${g.rows.length} task${g.rows.length === 1 ? "" : "s"}${g.span ? ` · ${g.span} (local)` : ""}`}</span>
                {g.scopePatch !== null ? (
                  <a class="cc-link" href={scopeHref("tasks", scope, g.scopePatch)}>Show only this</a>
                ) : null}
              </h2>
              <div class="cc-scroll-x">
                <div class="cc-table-wrap cc-table-responsive">
                  <table class="cc-table cc-table-responsive">
                    <thead>
                      <tr><th>Started</th><th>Task</th><th>Role</th><th>Status</th><th>Model</th><th>Duration</th><th>Session</th><th>Cost</th></tr>
                    </thead>
                    <tbody>
                      {g.rows.map((row) => (
                        <TaskRowView key={row.taskId} row={row} scope={scope} nowMs={nowMs} onSelectTask={props.onSelectTask} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {vm.rows.length > 0 && !vm.rows.some((r) => r.status === "running" || r.status === "queued") ? (
        <Notice>Idle — no active workers</Notice>
      ) : null}
    </div>
  );
}
