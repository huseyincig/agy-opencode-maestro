import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { buildTasksViewModel } from "../viewmodel/tasks.js";
import type { TaskRow } from "../viewmodel/tasks.js";
import { DagView } from "../components/DagView.js";
import { GanttView } from "../components/GanttView.js";
import {
  Banner,
  CostBadge,
  EmptyState,
  Notice,
  SkeletonRows,
  ValueMissing,
  ZeroValue,
} from "../components/States.js";

interface TasksScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

type Mode = "list" | "gantt" | "dag";

function statusTone(status: string): string {
  if (status === "completed") return "cc-badge cc-badge-ok";
  if (status === "failed" || status === "timed_out") return "cc-badge cc-badge-error";
  if (status === "needs_input") return "cc-badge cc-badge-info";
  if (status === "running") return "cc-badge cc-badge-ok";
  if (status === "queued") return "cc-badge cc-badge-warn";
  return "cc-badge cc-badge-neutral";
}

function TaskCells(props: { row: TaskRow; onSelectTask: (taskId: string) => void }): JSX.Element {
  const r = props.row;
  return (
    <>
      <td><button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(r.taskId)}>{r.taskId}</button></td>
      <td>{r.role}</td>
      <td><span class={statusTone(r.status)}>{r.status}</span></td>
      <td class="cc-mono cc-truncate">{r.modelUsed}</td>
      <td>
        {r.storageTier === "cold"
          ? <span class="cc-badge cc-badge-cold">Cold — ledger only</span>
          : <span class="cc-badge cc-badge-hot">Hot</span>}
      </td>
      <td>{r.durationMs === null ? <ValueMissing label="Not recorded" /> : <ZeroValue value={`${r.durationMs} ms`} />}</td>
      <td><CostBadge costUsd={r.costUsd} provenance={r.costProvenance} /></td>
    </>
  );
}

export function TasksScreen(props: TasksScreenProps): JSX.Element {
  const [mode, setMode] = useState<Mode>("list");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [roleFilter, setRoleFilter] = useState<string>("all");

  const vm = useMemo(
    () => buildTasksViewModel(props.snapshot, props.scope),
    [props.snapshot, props.scope],
  );

  const statuses = useMemo(() => [...new Set(vm.rows.map((r) => r.status))].sort(), [vm]);
  const roles = useMemo(() => [...new Set(vm.rows.map((r) => r.role))].sort(), [vm]);

  const filtered = useMemo(
    () => vm.rows.filter((r) =>
      (statusFilter === "all" || r.status === statusFilter) &&
      (roleFilter === "all" || r.role === roleFilter),
    ),
    [vm, statusFilter, roleFilter],
  );

  const groups = useMemo(() => {
    const map = new Map<string | null, TaskRow[]>();
    for (const row of filtered) {
      const list = map.get(row.batchId) ?? [];
      list.push(row);
      map.set(row.batchId, list);
    }
    return [...map.entries()]
      .map(([batchId, rows]) => ({ batchId, rows }))
      .sort((a, b) => {
        if (a.batchId === null) return 1;
        if (b.batchId === null) return -1;
        return a.batchId.localeCompare(b.batchId);
      });
  }, [filtered]);

  const activeFilters: string[] = [];
  if (statusFilter !== "all") activeFilters.push(`status=${statusFilter}`);
  if (roleFilter !== "all") activeFilters.push(`role=${roleFilter}`);

  const clearFilters = (): void => {
    setStatusFilter("all");
    setRoleFilter("all");
  };

  if (props.snapshot === null) {
    return (
      <div>
        <div class="cc-section-head"><h1 class="cc-page-title">Tasks</h1></div>
        <SkeletonRows rows={6} label="Loading tasks" />
      </div>
    );
  }

  if (vm.isEmpty) {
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

  const filteredGantt = filtered.map((r) => vm.ganttItems.find((g) => g.taskId === r.taskId)).filter((g) => g !== undefined);
  const filteredDag = filtered.map((r) => vm.dagNodes.find((d) => d.taskId === r.taskId)).filter((d) => d !== undefined);

  return (
    <div>
      <div class="cc-section-head">
        <h1 class="cc-page-title">Tasks</h1>
        <span class="cc-muted">{`${filtered.length}/${vm.total} shown`}</span>
      </div>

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
        <select id="cc-status-filter" class="cc-select" value={statusFilter} onChange={(e) => setStatusFilter((e.target as HTMLSelectElement).value)}>
          <option value="all">All statuses</option>
          {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <label class="cc-visually-hidden" htmlFor="cc-role-filter">Role</label>
        <select id="cc-role-filter" class="cc-select" value={roleFilter} onChange={(e) => setRoleFilter((e.target as HTMLSelectElement).value)}>
          <option value="all">All roles</option>
          {roles.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        {activeFilters.map((f) => <span key={f} class="cc-chip cc-is-active">{f}</span>)}
        {activeFilters.length > 0 ? (
          <button type="button" class="cc-btn cc-btn-small" onClick={clearFilters}>Clear all filters</button>
        ) : null}
      </div>

      {vm.hasLegacyPreG02 ? (
        <Banner tone="info">Legacy rows present: queue/exec split not recorded. Observed wall-clock overlap only — not causal dependency.</Banner>
      ) : null}

      {filtered.length === 0 ? (
        <div class="cc-notice">
          <p style={{ margin: "0 0 8px" }}>No tasks match this filter combination.</p>
          <div class="cc-filter-bar" style={{ marginBottom: "8px" }}>
            {activeFilters.map((f) => <span key={f} class="cc-chip cc-is-active">{f}</span>)}
          </div>
          <button type="button" class="cc-btn cc-btn-small" onClick={clearFilters}>Clear all filters</button>
        </div>
      ) : mode === "gantt" ? (
        <div class="cc-tab-panel">
          <GanttView items={filteredGantt} onSelect={props.onSelectTask} />
        </div>
      ) : mode === "dag" ? (
        <div class="cc-tab-panel">
          <DagView nodes={filteredDag} onSelect={props.onSelectTask} />
        </div>
      ) : (
        <div class="cc-tab-panel">
          {groups.map((g) => (
            <div key={g.batchId ?? "no-batch"} class="cc-card">
              <h2 class="cc-card-title">{g.batchId === null ? `No batch (${g.rows.length})` : `${g.batchId} (${g.rows.length})`}</h2>
              <div class="cc-scroll-x">
                <div class="cc-table-wrap">
                  <table class="cc-table">
                    <thead><tr><th>Task</th><th>Role</th><th>Status</th><th>Model</th><th>Tier</th><th>Duration</th><th>Cost</th></tr></thead>
                    <tbody>
                      {g.rows.map((row) => (
                        <tr key={row.taskId}>
                          <TaskCells row={row} onSelectTask={props.onSelectTask} />
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {filtered.length > 0 && !vm.rows.some((r) => r.status === "running" || r.status === "queued") ? (
        <Notice>Idle — no active workers</Notice>
      ) : null}
    </div>
  );
}
