import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { apiFetch } from "../api.js";
import { computeCacheHitRate } from "../../metrics/stats.js";
import { formatDuration, formatTokens, formatToolMix } from "../format.js";
import {
  Banner,
  CostBadge,
  EmptyState,
  Notice,
  ValueMissing,
  ZeroValue,
} from "../components/States.js";

import { ContractSummary } from "../components/ContractSummary.js";
import { TasksLink } from "../components/Links.js";
import type { ScopeParams } from "../router.js";
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import type { DetailAttempt, DetailTask } from "../detail-types.js";
export type { DetailAttempt, DetailTask };
export {
  LOG_TYPE_OPTIONS,
  LogsPanel,
  NativePanel,
  NativeUsageSummary,
  WorktreePanel,
  buildLogsQuery,
  formatLogEntry,
  nativeContextUsageDisplay,
} from "./TaskDetailLiveTabs.js";
export type { LogEntry, NativeContextUsageDisplay } from "./TaskDetailLiveTabs.js";

function LinkIds(props: { ids: string[]; onSelectTask: (id: string) => void }): JSX.Element | null {
  if (props.ids.length === 0) return null;
  return (
    <span>
      {props.ids.map((id) => (
        <button key={id} type="button" class="cc-btn cc-btn-ghost cc-btn-small cc-mono" onClick={() => props.onSelectTask(id)}>{id}</button>
      ))}
    </span>
  );
}

const MAX_FILES = 20;

export function resolveWorkspaceLabel(
  workspaces: ReadonlyArray<{ workspaceId: string; label?: string }> | null | undefined,
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId === null || workspaceId === undefined || workspaceId === "") return null;
  const label = workspaces?.find((ws) => ws.workspaceId === workspaceId)?.label?.trim();
  return label && label.length > 0 ? label : workspaceId;
}

export function SummaryPanel(props: {
  task: DetailTask;
  onSelectTask: (id: string) => void;
  scope?: ScopeParams;
  snapshot?: ControlCenterSnapshot | null;
  workspaceLabel?: string | null;
}): JSX.Element {
  const t = props.task;
  const omitted = t.tokenPresence?.omitted ?? [];
  const reported = t.tokenPresence?.reported ?? [];
  const warnings = t.warnings ?? [];
  const files = t.filesChanged ?? [];
  const fileCount = t.filesChangedCount ?? files.length;
  const verification = t.verification ?? null;
  const hasOutcome = files.length > 0 || fileCount > 0 || verification !== null || t.contract != null;
  const shownFiles = files.slice(0, MAX_FILES);
  const moreFiles = Math.max(0, Math.max(fileCount, files.length) - shownFiles.length);
  const stages: Array<[string, string[] | undefined, string?]> = [
    ["Requested", t.requestedSkills],
    ["Injected (active)", t.skillsInjected],
    ["Recommended", t.skillsRecommended],
    ["Native tool calls", t.skillsUsed, "Used"],
  ];
  const filledStages = stages.filter(([, skills]) => (skills ?? []).length > 0);
  const hasLineage = Boolean(t.batchId) || (t.dependsOnTaskIds ?? []).length > 0 ||
    (t.handoffFromTaskIds ?? []).length > 0 || (t.previousSessionIds ?? []).length > 0 || Boolean(t.rotationReason);
  const tokenCachePct = computeCacheHitRate(t.tokens?.input, t.tokens?.cacheRead, omitted);
  const toolMix = formatToolMix(t.toolCounts);
  const workspaceLabel = props.workspaceLabel
    ?? resolveWorkspaceLabel(props.snapshot?.workspaces ?? null, t.workspaceId)
    ?? "Not recorded";
  const skillScope = props.scope ?? {};
  return (
    <div>
      {t.error ? (
        <Banner tone="error">
          {t.errorCategory ? <strong>{`${t.errorCategory}: `}</strong> : null}
          {t.error}
        </Banner>
      ) : null}
      {warnings.length > 0 ? <Banner tone="warn">{warnings.join(" · ")}</Banner> : null}
      {t.pendingQuestion ? <Banner tone="info">{`Needs input: ${t.pendingQuestion}`}</Banner> : null}

      {hasOutcome ? (
        <div class="cc-card">
          <h3 class="cc-card-title">Outcome, Changed Files &amp; Verification</h3>
          {shownFiles.length > 0 ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
              {shownFiles.map((file) => (
                <span key={file} class="cc-badge cc-badge-neutral cc-mono">{file}</span>
              ))}
              {moreFiles > 0 ? <span class="cc-muted">{`+${moreFiles} more`}</span> : null}
            </div>
          ) : fileCount > 0 ? (
            <p style={{ margin: "0 0 8px" }}>{`${fileCount} ${fileCount === 1 ? "file" : "files"} changed`}</p>
          ) : null}
          {verification !== null ? (
            <div>
              <p style={{ margin: "0 0 6px" }}>
                <span class="cc-muted">Verification: </span>
                {verification.ok === true ? <span class="cc-badge cc-badge-ok">Verified</span>
                  : verification.ok === false ? <span class="cc-badge cc-badge-error">Failed</span>
                  : <ValueMissing label="Not recorded" />}
              </p>
              {(verification.commands ?? []).length > 0 ? (
                <div style={{ margin: "0 0 6px" }}>
                  <span class="cc-muted">Commands:</span>
                  <ul class="cc-cmd-list">
                    {(verification.commands ?? []).map((cmd, i) => (
                      <li key={i} class="cc-cmd-item"><code class="cc-mono">{cmd}</code></li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {(verification.failedTests ?? []).length > 0 ? (
                <div>
                  <span class="cc-muted">Failed tests:</span>
                  <ul class="cc-cmd-list">
                    {(verification.failedTests ?? []).map((test, i) => (
                      <li key={i} class="cc-cmd-item"><code class="cc-mono">{test}</code></li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
          <ContractSummary contract={t.contract} />
        </div>
      ) : null}

      <div class="cc-card">
        <h3 class="cc-card-title">Metadata &amp; Live Activity</h3>
        <div class="cc-kpi-grid">
          <div><div class="cc-muted">Role</div><div>{t.role} ({t.baseRole})</div></div>
          <div><div class="cc-muted">Model</div><div class="cc-mono">{t.actualModelUsed ?? t.modelUsed}</div></div>
          <div><div class="cc-muted">Workspace</div><div title={t.workspaceId ?? undefined}>{t.workspaceId === null || t.workspaceId === undefined ? <ValueMissing label="Not recorded" /> : workspaceLabel}</div></div>
          <div><div class="cc-muted">Cost</div><div><CostBadge costUsd={t.costUsd ?? null} provenance={t.costProvenance} /></div></div>
          <div><div class="cc-muted">Queue</div><div>{t.queueMs == null ? <ValueMissing /> : formatDuration(t.queueMs)}</div></div>
          <div><div class="cc-muted">Execution</div><div>{t.executionMs == null ? <ValueMissing /> : formatDuration(t.executionMs)}</div></div>
        </div>
        {t.lastTool || toolMix || t.lastBreadcrumb ? (
          <p class="cc-muted" style={{ margin: "8px 0 0" }}>
            {t.lastTool ? <span>{`Last tool: ${t.lastTool}`}</span> : null}
            {t.lastTool && toolMix ? " · " : null}
            {toolMix ? <span>{`Tools: ${toolMix}`}</span> : null}
            {(t.lastTool || toolMix) && t.lastBreadcrumb ? " · " : null}
            {t.lastBreadcrumb ? <span>{`Latest: ${t.lastBreadcrumb}`}</span> : null}
          </p>
        ) : null}
      </div>

      <div class="cc-card">
        <h3 class="cc-card-title">Tokens &amp; Cost</h3>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Tokens: </span>
          {t.tokens == null ? <ValueMissing label="Not reported by provider" /> : (
            <span>
              {`in ${formatTokens(t.tokens.input)} · out ${formatTokens(t.tokens.output)} · reasoning ${formatTokens(t.tokens.reasoning)} · cacheRead ${formatTokens(t.tokens.cacheRead)}`}
              {t.tokens.reasoning === 0 && !omitted.includes("reasoning") ? <span class="cc-token-note"> 0 reported (provider accounting unknown — may be folded into output or omitted)</span> : null}
            </span>
          )}
        </p>
        <p style={{ margin: "0 0 8px" }}>
          <span class="cc-muted">Cache hit: </span>
          {tokenCachePct === null
            ? <ValueMissing label="Not reported" />
            : <span>{`${tokenCachePct}% cache (strictly from reported cacheRead and input, never session reuse)`}</span>}
        </p>
        <p
          style={{ margin: 0 }}
          title={reported.length > 0 || omitted.length > 0 ? `reported [${reported.join(", ")}] · omitted [${omitted.join(", ")}]` : undefined}
        >
          <span class="cc-muted">Token fields: </span>
          {reported.length === 0 && omitted.length === 0
            ? <ValueMissing />
            : omitted.length > 0
              ? <span>{`Omitted by provider: ${omitted.join(", ")}`}</span>
              : <span>All reported fields present</span>}
        </p>
      </div>

      <div class="cc-card">
        <h3 class="cc-card-title">Skills</h3>
        {filledStages.length === 0 ? (
          <p class="cc-muted" style={{ margin: 0 }}>No skills recorded</p>
        ) : (
          <div style={{ display: "grid", gap: "6px" }}>
            {filledStages.map(([stage, skills, legacyLabel]) => (
              <div key={stage} class="cc-completion-meta">
                <span class="cc-muted">{`${stage}:`}</span>
                {(skills ?? []).map((skill) => (
                  <TasksLink
                    key={`${stage}:${skill}`}
                    scope={skillScope}
                    patch={{ skill }}
                    class="cc-chip cc-skill-chip"
                    title={`${stage}: ${skill} — show matching tasks${legacyLabel ? ` (formerly ${legacyLabel}: ${skill})` : ""}`}
                  >
                    {skill}
                  </TasksLink>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {hasLineage ? (
        <div class="cc-card">
          <h3 class="cc-card-title">Execution &amp; Lineage</h3>
          <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Batch: </span>{t.batchId ? <span class="cc-mono">{t.batchId}</span> : <ValueMissing />}{typeof t.batchWave === "number" ? <span class="cc-muted">{` · wave ${t.batchWave}`}</span> : null}</p>
          <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Depends on: </span>{(t.dependsOnTaskIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <LinkIds ids={t.dependsOnTaskIds ?? []} onSelectTask={props.onSelectTask} />}</p>
          <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Handoff from: </span>{(t.handoffFromTaskIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <LinkIds ids={t.handoffFromTaskIds ?? []} onSelectTask={props.onSelectTask} />}</p>
          <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Previous sessions: </span>{(t.previousSessionIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <span class="cc-mono">{(t.previousSessionIds ?? []).join(", ")}</span>}</p>
          <p style={{ margin: 0 }}><span class="cc-muted">Rotation reason: </span>{t.rotationReason ?? <ValueMissing />}</p>
        </div>
      ) : (
        <p class="cc-muted" style={{ margin: "8px 0 0" }}>Standalone run — no batch, dependency, or rotation lineage</p>
      )}
    </div>
  );
}

export function TimelinePanel(props: { task: DetailTask }): JSX.Element {
  const attempts = props.task.attempts ?? [];
  return (
    <div>
      {props.task.turnGenerationLegacy || (props.task.turnGeneration ?? 0) >= 1000 ? (
        <Banner tone="info">Legacy turn counter: generation shown as recorded, not as literal turn count.</Banner>
      ) : null}
      {attempts.length === 0 ? (
        <Notice>No attempt ledger recorded for this task.</Notice>
      ) : (
        <div class="cc-table-wrap cc-table-responsive">
          <table class="cc-table cc-table-responsive">
            <thead><tr><th>Seq</th><th>Model</th><th>Credential</th><th>Status</th><th>Error</th><th>Duration</th><th>Retry of</th></tr></thead>
            <tbody>
              {attempts.map((a) => (
                <tr key={a.seq}>
                  <td data-label="Seq"><ZeroValue value={a.seq} /></td>
                  <td class="cc-mono" data-label="Model">{a.model}</td>
                  <td data-label="Credential">{a.credentialLabel ? <span class="cc-mono">{a.credentialLabel}</span> : <ValueMissing label="Not recorded" />}</td>
                  <td data-label="Status">{a.status}</td>
                  <td data-label="Error">{a.errorCategory ?? <span class="cc-muted">—</span>}</td>
                  <td data-label="Duration">{a.durationMs === null ? <ValueMissing /> : <ZeroValue value={formatDuration(a.durationMs)} />}</td>
                  <td data-label="Retry of">{typeof a.retryOfSeq === "number" ? <ZeroValue value={a.retryOfSeq} /> : <ValueMissing label="—" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function CollabPanel(props: { groupId: string | null; onOpenCollab?: (groupId: string) => void }): JSX.Element {
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!props.groupId) return;
    let cancelled = false;
    (async () => {
      try {
        const data = await apiFetch<unknown>(`/api/collab/${encodeURIComponent(props.groupId as string)}`);
        if (!cancelled) setPreview(typeof data === "string" ? data : JSON.stringify(data).slice(0, 2000));
      } catch {
        if (!cancelled) setPreview(null);
      }
    })();
    return () => { cancelled = true; };
  }, [props.groupId]);

  if (!props.groupId) {
    return <EmptyState title="No collaboration group" body="This task is not part of a collaboration group." />;
  }
  return (
    <div class="cc-card">
      <h3 class="cc-card-title">Collaboration</h3>
      <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Group: </span><span class="cc-mono">{props.groupId}</span></p>
      {preview ? <pre class="cc-log-capped">{preview}</pre> : <p class="cc-muted">Preview unavailable — open the group for full history.</p>}
      {props.onOpenCollab ? (
        <button type="button" class="cc-btn cc-btn-small" onClick={() => props.onOpenCollab?.(props.groupId as string)}>Open collaboration</button>
      ) : null}
    </div>
  );
}
