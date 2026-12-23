import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import { navigate, scopeToParams, withScope } from "../router.js";
import type { ScopeParams } from "../router.js";
import {
  buildTasksViewModel,
  focusGanttItems,
  GANTT_WINDOWS,
  groupTaskRows,
} from "../viewmodel/tasks.js";
import type { GanttWindowKey, TaskGroupMode, TaskRow } from "../viewmodel/tasks.js";
import {
  filterBatchManifests,
  mergeManifestDagNodes,
  resolveManifestDagSelection,
} from "../viewmodel/batches.js";
import type { BatchHistoryCardView, BatchManifestItemView } from "../viewmodel/batches.js";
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
import { dayKey, formatAgo, formatClock, formatDateTime, formatDuration, formatTokens, shortId } from "../format.js";

interface TasksScreenProps {
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}

type Mode = "list" | "gantt" | "dag";

export const PAGE_SIZE = 30;

/** Hide task groups already rendered as Batch Manifest cards at the top of the list. */
export function dedupeManifestGroups<T extends { key?: string }>(groups: T[], manifestIds: readonly string[]): T[] {
  const seen = new Set(manifestIds);
  return groups.filter((g) => !g.key || !seen.has(g.key));
}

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

function manifestStatusTone(status: string): string {
  if (status === "completed" || status === "running") return "cc-badge cc-badge-ok";
  if (status === "failed") return "cc-badge cc-badge-error";
  if (status === "partial_failure") return "cc-badge cc-badge-warn";
  return "cc-badge cc-badge-neutral";
}

function manifestCountsLine(card: BatchHistoryCardView): string {
  const parts: string[] = [];
  const { completed, failed, skipped, running, planned, cancelled = 0, needs_input = 0 } = card.counts;
  if (completed > 0) parts.push(`${completed} completed`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (running > 0) parts.push(`${running} running`);
  if (planned > 0) parts.push(`${planned} planned`);
  if (cancelled > 0) parts.push(`${cancelled} cancelled`);
  if (needs_input > 0) parts.push(`${needs_input} needs input`);
  return parts.length > 0 ? parts.join(" · ") : "No recorded items";
}

function BatchManifestItemRow(props: {
  item: BatchManifestItemView;
  onSelectTask: (taskId: string) => void;
}): JSX.Element {
  const item = props.item;
  return (
    <tr>
      <td data-label="Wave"><span class="cc-mono">{String(item.wave)}</span></td>
      <td data-label="Item"><span class="cc-mono">{item.itemId}</span></td>
      <td data-label="Role">{item.role}</td>
      <td data-label="Depends on">
        {item.dependsOn.length > 0
          ? <span class="cc-mono">{item.dependsOn.join(", ")}</span>
          : <span class="cc-muted">—</span>}
      </td>
      <td data-label="Status"><span class={statusTone(item.status)}>{item.status}</span></td>
      <td data-label="Task">
        {item.taskAvailable && item.taskId ? (
          <button
            type="button"
            class="cc-btn cc-btn-ghost cc-btn-small cc-mono"
            onClick={() => props.onSelectTask(item.taskId as string)}
          >
            {item.taskId}
          </button>
        ) : item.taskId ? (
          <>
            <span class="cc-badge cc-badge-neutral">Pruned</span>
            {" "}
            <span class="cc-muted cc-mono">{item.taskId}</span>
          </>
        ) : (
          <span class="cc-badge cc-badge-neutral">Not launched</span>
        )}
      </td>
      <td data-label="Model" class="cc-mono cc-truncate">
        {item.modelUsed ?? <span class="cc-muted">—</span>}
      </td>
      <td data-label="Duration">
        {item.durationMs === null ? <span class="cc-muted">—</span> : formatDuration(item.durationMs)}
      </td>
      <td data-label="Error">
        {item.errorCategory ? <span class="cc-badge cc-badge-error">{item.errorCategory}</span> : null}
        {item.errorExcerpt ? <span class="cc-cell-sub">{item.errorExcerpt}</span> : null}
        {!item.errorCategory && !item.errorExcerpt ? <span class="cc-muted">—</span> : null}
      </td>
    </tr>
  );
}

function BatchManifestCard(props: {
  card: BatchHistoryCardView;
  scope: ScopeParams;
  onSelectTask: (taskId: string) => void;
}): JSX.Element {
  const card = props.card;
  const waves = card.plannedWaves.length;
  const items = card.items.length;
  return (
    <div class="cc-card">
      <h2 class="cc-card-title cc-group-head">
        <span>{"Batch Manifest "}<span class="cc-mono">{card.batchId}</span></span>
        <span class={manifestStatusTone(card.status)}>{card.status}</span>
        <span class="cc-group-span">
          {`${waves} wave${waves === 1 ? "" : "s"} · ${items} item${items === 1 ? "" : "s"} · ${manifestCountsLine(card)}`}
        </span>
        <a class="cc-link" href={scopeHref("tasks", props.scope, { batch: card.batchId })}>Show only this</a>
      </h2>
      <p class="cc-muted" style={{ margin: "0 0 8px" }}>
        {`Created ${formatDateTime(card.createdAt)}${card.finishedAt !== null ? ` · finished ${formatDateTime(card.finishedAt)}` : ""} · persisted batch history (read-only)`}
      </p>
      {card.items.length === 0 ? (
        <p class="cc-muted" style={{ margin: 0 }}>No planned items recorded in this manifest.</p>
      ) : (
        <div class="cc-scroll-x">
          <div class="cc-table-wrap cc-table-responsive">
            <table class="cc-table cc-table-responsive">
              <thead>
                <tr>
                  <th>Wave</th><th>Item</th><th>Role</th><th>Depends on</th><th>Status</th>
                  <th>Task</th><th>Model</th><th>Duration</th><th>Error</th>
                </tr>
              </thead>
              <tbody>
                {card.items.map((item) => (
                  <BatchManifestItemRow
                    key={`${card.batchId}:${item.itemId}`}
                    item={item}
                    onSelectTask={props.onSelectTask}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function localTick(ms: number, durationMs: number): string {
  return durationMs >= 86_400_000 ? dayKey(ms) : formatClock(ms);
}

function TaskRowView(props: {
  row: TaskRow;
  scope: ScopeParams;
  nowMs: number;
  showCost: boolean;
  onSelectTask: (taskId: string) => void;
}): JSX.Element {
  const r = props.row;
  const cacheLabel = r.cacheHitPct === null ? "cache —" : `${r.cacheHitPct}% cache`;
  const filesLabel = r.filesChangedCount > 0 ? ` · ${r.filesChangedCount} ${r.filesChangedCount === 1 ? "file" : "files"}` : "";
  return (
    <tr>
      <td class="cc-time" data-label="Started" title={`${formatDateTime(r.startedAt)} (${r.startedAt})`}>
        {formatDateTime(r.startedAt)}
        <span class="cc-cell-sub">{formatAgo(r.startedAt, props.nowMs)}</span>
      </td>
      <td data-label="Task">
        <button type="button" class="cc-task-title-link" onClick={() => props.onSelectTask(r.taskId)}>
          {r.summary ?? r.taskId}
        </button>
        <div class="cc-cell-sub">
          <button type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(r.taskId)}>
            {r.taskId}
          </button>
          {r.storageTier === "cold" ? <span class="cc-badge cc-badge-cold">Cold — ledger only</span> : null}
        </div>
      </td>
      <td data-label="Role"><TasksLink scope={props.scope} patch={{ role: r.baseRole }} class="cc-link cc-role" title={`Show all ${r.baseRole} tasks`}>{r.role}</TasksLink></td>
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
      {props.showCost ? (
        <td data-label="Cost"><CostBadge costUsd={r.costUsd} provenance={r.costProvenance} /></td>
      ) : (
        <td data-label="Tokens / Cache">
          <span class="cc-mono">{formatTokens(r.tokensTotal)}</span>
          <span class="cc-cell-sub">{`${cacheLabel}${filesLabel}`}</span>
        </td>
      )}
    </tr>
  );
}

export function TasksScreen(props: TasksScreenProps): JSX.Element {
  const { scope } = props;
  const [mode, setMode] = useState<Mode>("list");
  const [groupMode, setGroupMode] = useState<TaskGroupMode>("day");
  const [windowKey, setWindowKey] = useState<GanttWindowKey>("auto");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const filterKey = scopeToParams(scope).toString();
  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [filterKey, groupMode]);

  const vm = useMemo(() => buildTasksViewModel(props.snapshot, scope), [props.snapshot, scope]);
  // Option lists come from the scope *without* attribute filters so options never disappear.
  const optionVm = useMemo(
    () => buildTasksViewModel(props.snapshot, withScope(scope, CLEARED)),
    [props.snapshot, scope],
  );
  const roles = useMemo(() => [...new Set(optionVm.rows.map((r) => r.baseRole))].sort(), [optionVm]);
  const nowMs = props.snapshot?.asOf ?? Date.now();
  const pagedRows = useMemo(() => vm.rows.slice(0, visibleCount), [vm.rows, visibleCount]);
  const groups = useMemo(() => groupTaskRows(pagedRows, groupMode, nowMs), [pagedRows, groupMode, nowMs]);

  const focused = useMemo(() => focusGanttItems(vm.ganttItems, windowKey, nowMs), [vm, windowKey, nowMs]);
  const focusedIds = useMemo(() => new Set(focused.map((g) => g.taskId)), [focused]);
  const focusedDag = useMemo(() => vm.dagNodes.filter((n) => focusedIds.has(n.taskId)), [vm, focusedIds]);
  const scopedManifests = useMemo(
    () => filterBatchManifests(props.snapshot?.batches, props.snapshot, scope),
    [props.snapshot, scope],
  );
  const mergedDag = useMemo(
    () => mergeManifestDagNodes(focusedDag, scopedManifests, scope),
    [focusedDag, scopedManifests, scope],
  );
  const onSelectDagNode = (nodeTaskId: string): void => {
    const resolved = resolveManifestDagSelection(nodeTaskId, scopedManifests);
    if (resolved !== null) props.onSelectTask(resolved);
  };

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
  const hasManifestHistory = vm.batchManifests.length > 0;
  const showBatchManifests =
    hasManifestHistory && (groupMode === "batch" || Boolean(scope.batch) || vm.rows.length === 0);
  const displayGroups = groupMode === "batch" && showBatchManifests && mode === "list"
    ? dedupeManifestGroups(groups, vm.batchManifests.map((c) => c.batchId))
    : groups;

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

      {showBatchManifests && mode !== "dag" ? (
        <div class="cc-tab-panel">
          {vm.batchManifests.map((card) => (
            <BatchManifestCard key={card.batchId} card={card} scope={scope} onSelectTask={props.onSelectTask} />
          ))}
        </div>
      ) : null}

      {mode === "dag" ? (
        <div class="cc-tab-panel">
          <p class="cc-muted" style={{ margin: "0 0 8px" }}>
            {`Showing ${mergedDag.length} DAG node${mergedDag.length === 1 ? "" : "s"}${scopedManifests.length > 0 ? ` · ${scopedManifests.length} batch manifest${scopedManifests.length === 1 ? "" : "s"}` : ""}`}
          </p>
          {mergedDag.length === 0
            ? <Notice>No tasks in this window — widen the time window above.</Notice>
            : <DagView nodes={mergedDag} onSelect={onSelectDagNode} />}
        </div>
      ) : mode === "gantt" ? (
        vm.rows.length === 0 ? (
          <div class="cc-notice">
            <p style={{ margin: "0 0 8px" }}>No tasks match this filter combination.</p>
            <a class="cc-btn cc-btn-small" href={scopeHref("tasks", scope, CLEARED)}>Clear all filters</a>
          </div>
        ) : (
          <div class="cc-tab-panel">
            <p class="cc-muted" style={{ margin: "0 0 8px" }}>
              {`Showing ${focused.length} of ${vm.ganttItems.length} tasks · times in your local time zone`}
            </p>
            {focused.length === 0
              ? <Notice>No tasks in this window — widen the time window above.</Notice>
              : <GanttView items={focused} onSelect={props.onSelectTask} formatTick={localTick} />}
          </div>
        )
      ) : vm.rows.length === 0 ? (
        hasManifestHistory ? null : (
          <div class="cc-notice">
            <p style={{ margin: "0 0 8px" }}>No tasks match this filter combination.</p>
            <a class="cc-btn cc-btn-small" href={scopeHref("tasks", scope, CLEARED)}>Clear all filters</a>
          </div>
        )
      ) : (
        <div class="cc-tab-panel">
          {displayGroups.map((g) => (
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
                      <tr><th>Started</th><th>Task</th><th>Role</th><th>Status</th><th>Model</th><th>Duration</th><th>Session</th><th>{vm.hasMeasuredCost ? "Cost" : "Tokens / Cache"}</th></tr>
                    </thead>
                    <tbody>
                      {g.rows.map((row) => (
                        <TaskRowView key={row.taskId} row={row} scope={scope} nowMs={nowMs} showCost={vm.hasMeasuredCost} onSelectTask={props.onSelectTask} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ))}
          <div class="cc-completion-meta" aria-label="Task pagination">
            <span class="cc-muted">{`Showing ${pagedRows.length} of ${vm.total} tasks`}</span>
            {pagedRows.length < vm.total ? (
              <>
                <button type="button" class="cc-btn cc-btn-small" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                  {`Show ${PAGE_SIZE} more`}
                </button>
                <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => setVisibleCount(vm.total)}>
                  Show all
                </button>
              </>
            ) : null}
          </div>
          {!vm.hasMeasuredCost ? <p class="cc-token-note">{"Subscription / unbilled usage — cost is not measured in this scope."}</p> : null}
        </div>
      )}
    </div>
  );
}
