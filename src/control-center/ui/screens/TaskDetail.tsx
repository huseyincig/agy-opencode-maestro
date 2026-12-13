import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { ScopeParams } from "../router.js";
import { apiFetch, ApiError } from "../api.js";
import { buildReadOnlyCommandHints } from "../viewmodel/tasks.js";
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
type TabId = (typeof TABS)[number];

function normalizeTab(tab: string | undefined): TabId {
  return (TABS as readonly string[]).includes(tab ?? "") ? (tab as TabId) : "summary";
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

export function TaskDetailScreen(props: TaskDetailScreenProps): JSX.Element {
  const activeTab = normalizeTab(props.tab);
  const [detail, setDetail] = useState<DetailTask | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ status: number; message: string; code?: string } | null>(null);
  const [copied, setCopied] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    setDetail(null);
    (async () => {
      try {
        const data = await apiFetch<DetailTask>(`/api/tasks/${encodeURIComponent(props.taskId)}`);
        if (!cancelled) setDetail(data);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError) {
          setFailure({ status: e.status, message: e.message, code: e.code });
        } else {
          setFailure({ status: 0, message: e instanceof Error ? e.message : "Unknown error" });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [props.taskId]);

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
    const v = detail.verification;
    const verifyLabel = v == null ? "Verification: No tool verification evidence" : v.ok === true ? `Verification: Verified${(v.commands ?? []).length > 0 ? `: ${(v.commands ?? []).length} cmds exit 0` : ""}` : "Verification: failed";
    return {
      execLabel: `Execution: ${detail.status}`,
      verifyLabel,
      integrateLabel: `Integration: ${detail.integrationState ?? "unknown"}`,
    };
  }, [detail]);

  return (
    <div>
      <div class="cc-section-head">
        <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={props.onBack}>Back</button>
        <h1 class="cc-page-title cc-mono cc-truncate">{props.taskId}</h1>
        {detail ? <StatusBadge status={detail.status} /> : null}
      </div>

      <div class="cc-tabs" role="tablist" aria-label="Task detail tabs">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={activeTab === t}
            class={activeTab === t ? "cc-tab cc-is-active" : "cc-tab"}
            onClick={() => props.onChangeTab(t)}
          >
            {t}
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
            <ErrorBox title="Task detail unavailable" detail={failure?.message ?? "Unknown error"} />
          )}
        </div>
      ) : (
        <div class="cc-tab-panel">
          {detail.storageTier === "cold" ? <Banner tone="info">Cold — ledger only. Full log pruned.</Banner> : null}
          {detail.needsReconciliation ? <Banner tone="warn">Restart recovery: this run needs reconciliation — interrupted state is never labeled clean.</Banner> : null}
          {detail.pendingQuestion ? <Banner tone="info">{`Needs input: ${detail.pendingQuestion}`}</Banner> : null}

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
              {detail.costProvenance !== "measured" ? <span class="cc-cost-unknown"> Subscription / Unknown</span> : null}
            </p>
            <p style={{ margin: "8px 0 0" }}>
              <span class="cc-muted">Session: </span>
              {detail.sessionId ? <span class="cc-mono">{detail.sessionId}</span> : <ValueMissing label="Not recorded" />}
              {detail.sessionReused ? <span class="cc-muted"> · reused (continuity only, not cache proof)</span> : null}
            </p>
          </div>

          <div class="cc-card">
            <h2 class="cc-card-title">Read-only command hints</h2>
            <p class="cc-muted" style={{ margin: "0 0 8px" }}>Copy into your MCP client — Control Center never executes them.</p>
            {hints.map((h, i) => (
              <div key={`${h.tool}-${i}`} style={{ marginBottom: "8px" }}>
                <div><strong>{h.label}</strong> <span class="cc-muted">{h.description}</span></div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "4px" }}>
                  <code class="cc-mono cc-truncate" style={{ flex: 1 }}>{h.command}</code>
                  <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => void copyHint(h.command, i)}>
                    {copied === i ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            ))}
          </div>

          {activeTab === "summary" ? <SummaryPanel task={detail} onSelectTask={props.onSelectTask} /> : null}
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
