import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { apiFetch, ApiError } from "../api.js";
import { buildHash } from "../router.js";
import { normalizeTaskDetail } from "../detail.js";
import { scopeHref, TasksLink } from "../components/Links.js";
import { formatAgo, formatDateTimeSeconds, formatDuration, shortId, summaryLine } from "../format.js";
import { buildReadOnlyCommandHints } from "../viewmodel/tasks.js";
import { buildIntegrationMilestone, buildVerificationMilestone } from "../viewmodel/milestones.js";
import {
  Banner,
  CostBadge,
  ErrorBox,
  MilestoneBadges,
  SkeletonRows,
  ValueMissing,
} from "../components/States.js";
import {
  CollabPanel,
  LogsPanel,
  NativePanel,
  SummaryPanel,
  TimelinePanel,
  WorktreePanel,
} from "./TaskDetailTabs.js";
import type { DetailTask } from "./TaskDetailTabs.js";

interface TaskDetailScreenProps {
  taskId: string;
  tab?: string;
  snapshot: ControlCenterSnapshot | null;
  scope: ScopeParams;
  onChangeTab: (tab: string) => void;
  onSelectTask: (taskId: string) => void;
  onBack: () => void;
  onOpenCollab?: (groupId: string) => void;
}

const TABS = ["summary", "timeline", "logs", "native", "worktree", "collab"] as const;
export type TabId = (typeof TABS)[number];

function normalizeTab(tab: string | undefined): TabId {
  return (TABS as readonly string[]).includes(tab ?? "") ? (tab as TabId) : "summary";
}

const TAB_TITLES: Record<TabId, string> = {
  summary: "Summary", timeline: "Timeline", logs: "Logs", native: "Native", worktree: "Worktree", collab: "Collab",
};

export function tabTitle(tab: TabId, detail: DetailTask | null): string {
  if (tab === "timeline" && detail) {
    const count = (detail.attempts ?? []).length;
    if (count > 0) return `Timeline (${count})`;
  }
  return TAB_TITLES[tab];
}

export function tabLabel(tab: TabId, detail: DetailTask | null): string {
  if (detail && typeof (detail as { taskId?: unknown }).taskId === "string") return tabTitle(tab, detail);
  if (tab === "timeline" && detail) {
    const count = (detail.attempts ?? []).length;
    if (count > 0) return `timeline (${count})`;
  }
  return tab;
}

export function tabIsEmpty(tab: TabId, detail: DetailTask | null): boolean {
  if (!detail) return false;
  if (tab === "worktree") return !detail.integrationState && detail.hasWorktree !== true;
  if (tab === "collab") return !detail.collaborationGroupId;
  return false;
}

function StatusBadge(props: { status: string }): JSX.Element {
  const s = props.status;
  const cls = s === "completed" ? "cc-badge cc-badge-ok"
    : s === "failed" || s === "timed_out" ? "cc-badge cc-badge-error"
    : s === "needs_input" ? "cc-badge cc-badge-info"
    : s === "running" ? "cc-badge cc-badge-ok"
    : s === "queued" ? "cc-badge cc-badge-warn"
    : "cc-badge cc-badge-neutral";
  return <span class={cls}>{s}</span>;
}

/**
 * Deterministic compact signature of ONLY the selected task in a snapshot.
 * Combines its persisted summary + live entry; unrelated task updates leave
 * it byte-identical so they never trigger a detail refetch.
 */
export function selectedTaskSignature(
  snapshot: ControlCenterSnapshot | null | undefined,
  taskId: string,
): string | null {
  if (!snapshot || !taskId) return null;
  const summaries = [...(snapshot.tasks ?? []), ...(snapshot.taskSummaries ?? [])];
  const summary = summaries.find((t) => t.taskId === taskId) ?? null;
  const live = (snapshot.liveTasks ?? []).find((t) => t.taskId === taskId) ?? null;
  if (summary === null && live === null) return null;
  const status = summary?.status ?? live?.status ?? null;
  const livePhase = summary?.livePhase ?? live?.phase ?? null;
  const updatedAt = summary?.updatedAt ?? live?.lastEventAt ?? null;
  const finishedAt = summary?.finishedAt ?? null;
  const toolCount = summary?.toolCount ?? live?.toolCount ?? null;
  const attemptsLength = Array.isArray(summary?.attempts) ? summary.attempts.length : 0;
  const sessionId = summary?.sessionId ?? null;
  const pendingQuestion = summary?.pendingQuestion ?? live?.pendingQuestion ?? null;
  const error = summary?.error ?? null;
  const costUsd = summary?.costUsd ?? null;
  const verificationOk = summary?.verification?.ok ?? null;
  const integrationState = summary?.integrationState ?? summary?.worktreeStatus?.integrationState ?? null;
  return JSON.stringify([
    status, livePhase, updatedAt, finishedAt, toolCount, attemptsLength,
    sessionId, pendingQuestion, error, costUsd, verificationOk, integrationState,
    // Live counterparts, kept separate so a live-only change is never masked
    // by a stale summary value for the same field.
    live?.status ?? null, live?.phase ?? null, live?.lastEventAt ?? null,
    live?.toolCount ?? null, live?.pendingQuestion ?? null,
    summary?.toolCount ?? null, summary?.pendingQuestion ?? null,
    live?.lastTool ?? null, live?.touchedCount ?? null, live?.lastBreadcrumb ?? null,
  ]);
}

export function verificationMilestoneLabel(
  verification: DetailTask["verification"],
  baseRole?: string,
): string {
  const milestone = buildVerificationMilestone(verification, baseRole);
  if (milestone.state === "verified") {
    const count = (verification?.commands ?? []).length;
    return `Verification: Verified${count > 0 ? `: ${count} cmds exit 0` : ""}`;
  }
  return milestone.label;
}

export interface DetailMilestoneLabels {
  execLabel: string;
  verifyLabel: string;
  integrateLabel: string;
}

export function buildDetailMilestoneLabels(detail: DetailTask): DetailMilestoneLabels {
  const integration = buildIntegrationMilestone({
    integrationState: detail.integrationState ?? null,
    hasWorktree: detail.hasWorktree === true,
    baseRole: detail.baseRole,
    filesChangedCount: detail.filesChangedCount ?? detail.filesChanged?.length ?? 0,
  });
  return {
    execLabel: `Execution: ${detail.status}`,
    verifyLabel: verificationMilestoneLabel(detail.verification, detail.baseRole),
    integrateLabel: integration.label,
  };
}

export function TaskDetailScreen(props: TaskDetailScreenProps): JSX.Element {
  const activeTab = normalizeTab(props.tab);
  const [detail, setDetail] = useState<DetailTask | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ status: number; message: string; code?: string } | null>(null);
  const [copied, setCopied] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);

  const signature = useMemo(
    () => selectedTaskSignature(props.snapshot, props.taskId),
    [props.snapshot, props.taskId],
  );
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);
  const handledSignatureRef = useRef<string | null | undefined>(undefined);
  const detailRef = useRef<DetailTask | null>(null);

  useEffect(() => {
    const taskId = props.taskId;
    const isTaskChange = activeTaskIdRef.current !== taskId;
    if (!isTaskChange && handledSignatureRef.current === signature) return;
    activeTaskIdRef.current = taskId;
    handledSignatureRef.current = signature;
    const requestSeq = ++requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (isTaskChange) {
      detailRef.current = null;
      setDetail(null);
      setRefreshWarning(null);
    }
    if (isTaskChange || detailRef.current === null) {
      setLoading(true);
      setFailure(null);
    }
    // Same task + signature changed: coalesced background refresh.
    // Detail stays visible (no skeleton, no clearing); abort+sequence guard drops stale replies.
    void (async () => {
      try {
        const data = await apiFetch<unknown>(`/api/tasks/${encodeURIComponent(taskId)}`, { signal: controller.signal });
        if (requestSeqRef.current !== requestSeq || activeTaskIdRef.current !== taskId || controller.signal.aborted) return;
        const next = normalizeTaskDetail(data);
        detailRef.current = next;
        setDetail(next);
        setFailure(null);
        setRefreshWarning(null);
        setLoading(false);
      } catch (e) {
        if (requestSeqRef.current !== requestSeq || activeTaskIdRef.current !== taskId || controller.signal.aborted) return;
        // A transient fetch failure must not latch the signature forever: allow
        // the next snapshot/reload to retry this task.
        handledSignatureRef.current = undefined;
        if (detailRef.current === null) {
          if (e instanceof ApiError) {
            setFailure({ status: e.status, message: e.message, code: e.code });
          } else {
            setFailure({ status: 0, message: e instanceof Error ? e.message : "Unknown error" });
          }
        } else {
          setRefreshWarning(e instanceof Error ? e.message : "Failed to refresh task detail");
        }
        setLoading(false);
      }
    })();
    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
      if (requestSeqRef.current === requestSeq) requestSeqRef.current++;
      handledSignatureRef.current = undefined;
    };
  }, [props.taskId, signature, reloadNonce, props.snapshot?.seq]);

  const copyHint = useCallback(async (command: string, index: number) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(command);
        setCopied(index);
      }
    } catch {
      setCopied(null);
    }
  }, []);

  const hints = useMemo(
    () => (detail ? buildReadOnlyCommandHints({ taskId: detail.taskId, status: detail.status, integrationState: detail.integrationState ?? null }) : []),
    [detail],
  );

  const milestones = useMemo(() => {
    if (!detail) return null;
    return buildDetailMilestoneLabels(detail);
  }, [detail]);

  return (
    <div>
      <div class="cc-section-head">
        <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={props.onBack}>Back</button>
        <h1 class="cc-page-title cc-mono cc-truncate">{props.taskId}</h1>
        {detail ? <StatusBadge status={detail.status} /> : null}
      </div>

      {detail ? (
        <div class="cc-notice cc-compact-row" style={{ marginBottom: "10px" }}>
          <strong>{summaryLine(detail.summaryExcerpt) ?? "No summary recorded"}</strong>
          <span class="cc-muted">{`Started ${formatDateTimeSeconds(detail.startedAt)}`}</span>
          {detail.durationMs != null ? <span class="cc-muted">{`· ${formatDuration(detail.durationMs)}`}</span> : null}
          <TasksLink scope={props.scope} patch={{ role: detail.baseRole }} class="cc-link cc-role">{detail.role}</TasksLink>
          <TasksLink scope={props.scope} patch={{ model: detail.actualModelUsed ?? detail.modelUsed }}>
            <span class="cc-mono">{detail.actualModelUsed ?? detail.modelUsed}</span>
          </TasksLink>
          {detail.sessionId ? (
            <a class="cc-link cc-mono" href={buildHash({ section: "tasks", taskId: detail.taskId, tab: "native", scope: props.scope })} title="Open the Native session tab">
              {detail.sessionId}
            </a>
          ) : <span class="cc-muted">No session</span>}
        </div>
      ) : null}

      <div class="cc-tabs" role="tablist" aria-label="Task detail tabs">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            data-tab={t}
            aria-selected={activeTab === t}
            class={["cc-tab", activeTab === t ? "cc-is-active" : "", tabIsEmpty(t, detail) ? "cc-tab-empty" : ""].filter(Boolean).join(" ")}
            onClick={() => props.onChangeTab(t)}
          >
            {tabTitle(t, detail)}
          </button>
        ))}
      </div>

      {loading ? (
        <div class="cc-tab-panel"><SkeletonRows rows={6} label="Loading task detail" /></div>
      ) : failure || !detail ? (
        <div class="cc-tab-panel">
          {failure && (failure.status === 404 || failure.status === 403) ? (
            <div>
              <ErrorBox
                title={failure.status === 404 ? "Task not found" : "Access denied for this task"}
                detail={failure.message}
              />
              <button type="button" class="cc-btn cc-btn-small" onClick={props.onBack}>Back to tasks</button>
            </div>
          ) : (
            <ErrorBox
              title="Task detail unavailable"
              detail={failure?.message ?? "Unknown error"}
              onRetry={() => setReloadNonce((n) => n + 1)}
            />
          )}
        </div>
      ) : (
        <div class="cc-tab-panel">
          {refreshWarning ? (
            <Banner tone="warn">
              {`Background refresh failed: ${refreshWarning} `}
              <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => setReloadNonce((n) => n + 1)}>Retry</button>
            </Banner>
          ) : null}
          {detail.storageTier === "cold" ? <Banner tone="info">Cold — ledger only. Full log pruned.</Banner> : null}
          {detail.needsReconciliation ? <Banner tone="warn">Restart recovery: this run needs reconciliation — interrupted state is never labeled clean.</Banner> : null}
          {detail.pendingQuestion ? <Banner tone="info">{`Needs input: ${detail.pendingQuestion}`}</Banner> : null}

          {activeTab === "summary" ? (
            <>
              <div class="cc-card">
                <h2 class="cc-card-title">Completion milestones</h2>
                {milestones ? (
                  <MilestoneBadges
                    execLabel={milestones.execLabel}
                    verifyLabel={milestones.verifyLabel}
                    integrateLabel={milestones.integrateLabel}
                  />
                ) : null}
                <p style={{ margin: "8px 0 0" }}>
                  <span class="cc-muted">Cost: </span>
                  <CostBadge costUsd={detail.costUsd ?? null} provenance={detail.costProvenance} />
                </p>
                <p style={{ margin: "8px 0 0" }}>
                  <span class="cc-muted">OpenCode session: </span>
                  {detail.sessionId ? (
                    <a class="cc-link cc-mono" href={buildHash({ section: "tasks", taskId: detail.taskId, tab: "native", scope: props.scope })} title="Open the Native session tab">{detail.sessionId}</a>
                  ) : <ValueMissing label="Not recorded" />}
                  {detail.sessionReused ? <span class="cc-muted"> · reused (continuity only, not cache proof)</span> : null}
                </p>
                <p style={{ margin: "8px 0 0" }}>
                  <span class="cc-muted">Antigravity session: </span>
                  {detail.instanceId
                    ? <TasksLink scope={props.scope} patch={{ instance: detail.instanceId }} title="All tasks from this session"><span class="cc-mono">{shortId(detail.instanceId)}</span></TasksLink>
                    : <ValueMissing label="Not recorded" />}
                  {detail.batchId ? <span class="cc-muted"> · batch </span> : null}
                  {detail.batchId ? <TasksLink scope={props.scope} patch={{ batch: detail.batchId }} title="All tasks in this batch"><span class="cc-mono">{shortId(detail.batchId)}</span></TasksLink> : null}
                </p>
              </div>

              <div class="cc-card">
                <h2 class="cc-card-title">Read-only command hints</h2>
                <p class="cc-muted" style={{ margin: "0 0 8px" }}>Copy into your MCP client — Control Center never executes them.</p>
                {hints.map((h, i) => (
                  <div key={`${h.tool}-${i}`} class="cc-hint">
                    <div><strong>{h.label}</strong> <span class="cc-muted">{h.description}</span></div>
                    <div class="cc-hint-row">
                      <code class="cc-mono cc-hint-code">{h.command}</code>
                      <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => void copyHint(h.command, i)}>
                        {copied === i ? "Copied" : "Copy"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <SummaryPanel task={detail} onSelectTask={props.onSelectTask} scope={props.scope} snapshot={props.snapshot} />
            </>
          ) : null}
          {activeTab === "timeline" ? <TimelinePanel task={detail} /> : null}
          {activeTab === "logs" ? <LogsPanel taskId={detail.taskId} storageTier={detail.storageTier ?? null} /> : null}
          {activeTab === "native" ? <NativePanel taskId={detail.taskId} sessionId={detail.sessionId ?? null} /> : null}
          {activeTab === "worktree" ? <WorktreePanel taskId={detail.taskId} /> : null}
          {activeTab === "collab" ? <CollabPanel groupId={detail.collaborationGroupId ?? null} onOpenCollab={props.onOpenCollab} /> : null}
          {props.scope.ws ? <span class="cc-visually-hidden">{props.scope.ws}</span> : null}
        </div>
      )}
    </div>
  );
}
