import { useCallback, useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { apiFetch, ApiError } from "../api.js";
import {
  Banner,
  CostBadge,
  EmptyState,
  ErrorBox,
  LogCapped,
  Notice,
  SkeletonRows,
  Tombstone,
  UnavailablePanel,
  ValueMissing,
  ZeroValue,
} from "../components/States.js";

export interface DetailAttempt {
  seq: number;
  model: string;
  credentialLabel?: string;
  status: string;
  errorCategory?: string;
  durationMs: number | null;
  retryOfSeq?: number;
}

export interface DetailTask {
  taskId: string;
  role: string;
  baseRole: string;
  status: string;
  modelUsed: string;
  actualModelUsed?: string | null;
  workspaceId: string | null;
  instanceId?: string | null;
  startedAt: number;
  executionStartedAt?: number | null;
  finishedAt?: number | null;
  updatedAt?: number | null;
  durationMs?: number | null;
  queueMs?: number | null;
  executionMs?: number | null;
  dependencyWaitMs?: number | null;
  toolCount?: number | null;
  tokens?: { input?: number | null; output?: number | null; reasoning?: number | null; cacheRead?: number | null; cacheWrite?: number | null } | null;
  tokenPresence?: { reported: string[]; omitted: string[] } | null;
  costUsd?: number | null;
  costProvenance?: string;
  errorCategory?: string | null;
  error?: string | null;
  boundaryViolation?: boolean;
  needsReconciliation?: boolean;
  pendingQuestion?: string | null;
  turnGeneration?: number | null;
  turnGenerationLegacy?: boolean;
  sessionReused?: boolean;
  sessionId?: string | null;
  storageTier?: string | null;
  batchId?: string | null;
  batchWave?: number | null;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  previousSessionIds?: string[];
  rotationReason?: string | null;
  attempts?: DetailAttempt[];
  verification?: { ok: boolean | null; commands?: string[] } | null;
  integrationState?: string | null;
  warnings?: string[];
  summaryExcerpt?: string | null;
  fallbackUsed?: boolean;
  fallbackReason?: string | null;
  collaborationGroupId?: string | null;
  requestedSkills?: string[];
  skillsInjected?: string[];
  skillsRecommended?: string[];
  skillsUsed?: string[];
}

function errMsg(e: unknown): { title: string; detail: string; code?: string } {
  if (e instanceof ApiError) return { title: `Request failed (${e.status})`, detail: e.message, code: e.code };
  return { title: "Request failed", detail: e instanceof Error ? e.message : "Unknown error" };
}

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

export function SummaryPanel(props: { task: DetailTask; onSelectTask: (id: string) => void }): JSX.Element {
  const t = props.task;
  const omitted = t.tokenPresence?.omitted ?? [];
  const reported = t.tokenPresence?.reported ?? [];
  const stages: Array<[string, string[] | undefined]> = [
    ["Requested", t.requestedSkills],
    ["Injected", t.skillsInjected],
    ["Recommended", t.skillsRecommended],
    ["Used", t.skillsUsed],
  ];
  return (
    <div>
      <div class="cc-card">
        <h3 class="cc-card-title">Metadata</h3>
        <div class="cc-grid">
          <div><div class="cc-muted">Role</div><div>{t.role} ({t.baseRole})</div></div>
          <div><div class="cc-muted">Model</div><div class="cc-mono">{t.actualModelUsed ?? t.modelUsed}</div></div>
          <div><div class="cc-muted">Workspace</div><div>{t.workspaceId ?? <ValueMissing label="Not recorded" />}</div></div>
          <div><div class="cc-muted">Cost</div><div><CostBadge costUsd={t.costUsd ?? null} provenance={t.costProvenance} /></div></div>
          <div><div class="cc-muted">Queue</div><div>{t.queueMs == null ? <ValueMissing /> : <ZeroValue value={`${t.queueMs} ms`} />}</div></div>
          <div><div class="cc-muted">Execution</div><div>{t.executionMs == null ? <ValueMissing /> : <ZeroValue value={`${t.executionMs} ms`} />}</div></div>
        </div>
      </div>
      <div class="cc-card">
        <h3 class="cc-card-title">G02 lineage</h3>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Batch: </span>{t.batchId ? <span class="cc-mono">{t.batchId}</span> : <ValueMissing />}{typeof t.batchWave === "number" ? <span class="cc-muted">{` · wave ${t.batchWave}`}</span> : null}</p>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Depends on: </span>{(t.dependsOnTaskIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <LinkIds ids={t.dependsOnTaskIds ?? []} onSelectTask={props.onSelectTask} />}</p>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Handoff from: </span>{(t.handoffFromTaskIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <LinkIds ids={t.handoffFromTaskIds ?? []} onSelectTask={props.onSelectTask} />}</p>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Previous sessions: </span>{(t.previousSessionIds ?? []).length === 0 ? <ValueMissing label="None recorded" /> : <span class="cc-mono">{(t.previousSessionIds ?? []).join(", ")}</span>}</p>
        <p style={{ margin: 0 }}><span class="cc-muted">Rotation reason: </span>{t.rotationReason ?? <ValueMissing />}</p>
      </div>
      <div class="cc-card">
        <h3 class="cc-card-title">G08 tokens &amp; cost provenance</h3>
        <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Tokens: </span>
          {t.tokens == null ? <ValueMissing label="Not reported by provider" /> : (
            <span>
              {`in ${t.tokens.input ?? "?"} · out ${t.tokens.output ?? "?"} · reasoning ${t.tokens.reasoning ?? "?"} · cacheRead ${t.tokens.cacheRead ?? "?"}`}
              {t.tokens.reasoning === 0 ? <span class="cc-token-note"> 0 reported (provider accounting unknown — may be folded into output or omitted)</span> : null}
            </span>
          )}
        </p>
        <p style={{ margin: 0 }}><span class="cc-muted">Presence: </span>{reported.length === 0 && omitted.length === 0 ? <ValueMissing /> : <span class="cc-muted">{`reported [${reported.join(", ")}] · omitted [${omitted.join(", ")}]`}</span>}</p>
      </div>
      <div class="cc-card">
        <h3 class="cc-card-title">Skills (4 stages)</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          {stages.map(([stage, skills]) => (
            <span key={stage} class="cc-badge cc-badge-neutral">{`${stage}: ${(skills ?? []).length > 0 ? (skills ?? []).join(", ") : "none"}`}</span>
          ))}
        </div>
      </div>
      {(t.warnings ?? []).length > 0 ? <Banner tone="warn">{(t.warnings ?? []).join(" · ")}</Banner> : null}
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
        <div class="cc-table-wrap">
          <table class="cc-table">
            <thead><tr><th>Seq</th><th>Model</th><th>Credential</th><th>Status</th><th>Error</th><th>Duration</th><th>Retry of</th></tr></thead>
            <tbody>
              {attempts.map((a) => (
                <tr key={a.seq}>
                  <td><ZeroValue value={a.seq} /></td>
                  <td class="cc-mono">{a.model}</td>
                  <td>{a.credentialLabel ? <span class="cc-mono">{a.credentialLabel}</span> : <ValueMissing label="Not recorded" />}</td>
                  <td>{a.status}</td>
                  <td>{a.errorCategory ?? <ValueMissing label="Not reported" />}</td>
                  <td>{a.durationMs === null ? <ValueMissing /> : <ZeroValue value={`${a.durationMs} ms`} />}</td>
                  <td>{typeof a.retryOfSeq === "number" ? <ZeroValue value={a.retryOfSeq} /> : <ValueMissing label="—" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface LogEntry { seq?: number; line?: string; text?: string; type?: string; at?: number }

export function LogsPanel(props: { taskId: string; storageTier?: string | null }): JSX.Element {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [typeFilter, setTypeFilter] = useState("all");
  const [failure, setFailure] = useState<{ title: string; detail: string; code?: string } | null>(null);
  const [capped, setCapped] = useState(false);

  const load = useCallback(async (next: string | null, kind: string) => {
    setLoading(true);
    setFailure(null);
    try {
      const q = `?tail=200${next ? `&cursor=${encodeURIComponent(next)}` : ""}${kind !== "all" ? `&types=${encodeURIComponent(kind)}` : ""}`;
      const data = await apiFetch<{ entries?: LogEntry[]; nextCursor?: string | null; truncated?: boolean }>(`/api/tasks/${encodeURIComponent(props.taskId)}/logs${q}`);
      setEntries((prev) => next ? [...prev, ...(data.entries ?? [])] : (data.entries ?? []));
      setCursor(data.nextCursor ?? null);
      setCapped(data.truncated === true);
    } catch (e) {
      setFailure(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [props.taskId]);

  useEffect(() => { void load(null, typeFilter); }, [load, typeFilter]);

  if (loading && entries.length === 0) return <SkeletonRows rows={5} label="Loading logs" />;
  if (failure?.code === "log_too_large") {
    return (
      <div>
        <ErrorBox title="Log too large to display" detail={failure.detail} />
        <LogCapped note="Full log pruned — refine the type filter or tail window" />
      </div>
    );
  }
  if (failure) return <ErrorBox title={failure.title} detail={failure.detail} />;

  return (
    <div>
      {props.storageTier === "cold" ? <Banner tone="info">Cold — ledger only. Full log pruned.</Banner> : null}
      {capped ? <LogCapped note="Output truncated — use tail/cursor to page" /> : null}
      <div class="cc-filter-bar">
        <label class="cc-visually-hidden" htmlFor="cc-log-type">Log type</label>
        <select id="cc-log-type" class="cc-select" value={typeFilter} onChange={(e) => setTypeFilter((e.target as HTMLSelectElement).value)}>
          <option value="all">All types</option>
          <option value="assistant">assistant</option>
          <option value="tool">tool</option>
          <option value="system">system</option>
        </select>
        {cursor ? <button type="button" class="cc-btn cc-btn-small" onClick={() => void load(cursor, typeFilter)}>Load more</button> : null}
      </div>
      {entries.length === 0 ? (
        <Notice>No log entries in this window.</Notice>
      ) : (
        <pre class="cc-log-capped">{entries.map((e) => e.text ?? e.line ?? "").join("\n")}</pre>
      )}
    </div>
  );
}

export function NativePanel(props: { taskId: string; sessionId: string | null }): JSX.Element {
  const [session, setSession] = useState<Record<string, unknown> | null>(null);
  const [usage, setUsage] = useState<{ limit?: number | null; used?: number | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ title: string; detail: string; code?: string } | null>(null);
  const [optIn, setOptIn] = useState(false);
  const [priv, setPriv] = useState<string | null>(null);
  const [privLoading, setPrivLoading] = useState(false);

  useEffect(() => {
    if (!props.sessionId) { setLoading(false); return; }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const s = await apiFetch<Record<string, unknown>>(`/api/native/sessions/${encodeURIComponent(props.sessionId as string)}`);
        const u = await apiFetch<{ window?: { limit?: number | null; used?: number | null } | null }>(`/api/native/sessions/${encodeURIComponent(props.sessionId as string)}/usage`);
        if (!cancelled) {
          setSession(s);
          const w = u.window;
          setUsage(w && typeof w.limit === "number" && w.limit > 0 ? { limit: w.limit, used: typeof w.used === "number" ? w.used : null } : null);
        }
      } catch (e) { if (!cancelled) setFailure(errMsg(e)); } finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [props.sessionId]);

  const loadPriv = async (kind: "messages" | "diff"): Promise<void> => {
    if (!props.sessionId || !optIn) return;
    setPrivLoading(true);
    try {
      const data = await apiFetch<unknown>(`/api/native/sessions/${encodeURIComponent(props.sessionId)}/${kind}?optInT3=1`);
      setPriv(typeof data === "string" ? data : JSON.stringify(data).slice(0, 4000));
    } catch (e) {
      const f = errMsg(e);
      setPriv(`${f.title}: ${f.detail}`);
    } finally {
      setPrivLoading(false);
    }
  };

  if (!props.sessionId) return <EmptyState title="No native session" body="This task has no linked OpenCode session id." />;
  if (loading) return <SkeletonRows rows={4} label="Loading native session" />;
  if (failure?.code === "native_unavailable" || failure?.code === "source_unavailable") {
    return <Tombstone title="Native session unavailable" cause={failure.detail} />;
  }
  if (failure) return <UnavailablePanel title="Experimental native API unavailable" detail={failure.detail} />;

  return (
    <div>
      <Banner tone="info">Disk-backed session metadata (Tier 1). Message contents require explicit opt-in.</Banner>
      <div class="cc-card">
        <h3 class="cc-card-title">Session</h3>
        <p class="cc-mono cc-truncate" style={{ margin: "0 0 8px" }}>{JSON.stringify(session)?.slice(0, 500) ?? "Not recorded"}</p>
        <p style={{ margin: 0 }}><span class="cc-muted">Context window: </span>{usage?.limit == null ? <ValueMissing label="Not reported" /> : <ZeroValue value={`${usage.used ?? "?"} / ${usage.limit}`} />}</p>
      </div>
      <div class="cc-card">
        <h3 class="cc-card-title">Privileged reads (explicit opt-in)</h3>
        <label style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "8px" }}>
          <input type="checkbox" checked={optIn} onChange={(e) => setOptIn((e.target as HTMLInputElement).checked)} />
          <span>I understand message/diff reads leave the read-only tier and I opt in (optInT3=1).</span>
        </label>
        <div class="cc-actions" style={{ marginLeft: 0 }}>
          <button type="button" class="cc-btn cc-btn-small" disabled={!optIn || privLoading} onClick={() => void loadPriv("messages")}>Load messages</button>
          <button type="button" class="cc-btn cc-btn-small" disabled={!optIn || privLoading} onClick={() => void loadPriv("diff")}>Load diff</button>
        </div>
        {privLoading ? <SkeletonRows rows={3} label="Loading privileged content" /> : null}
        {priv ? <pre class="cc-log-capped">{priv}</pre> : null}
      </div>
    </div>
  );
}

export function WorktreePanel(props: { taskId: string }): JSX.Element {
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ title: string; detail: string } | null>(null);
  const [lastRefresh, setLastRefresh] = useState(0);
  const [fresh, setFresh] = useState<string | null>(null);

  const load = useCallback(async (refresh: boolean) => {
    if (refresh) {
      const now = Date.now();
      if (now - lastRefresh < 5000) return;
      setLastRefresh(now);
    }
    setLoading(true);
    setFailure(null);
    try {
      const data = await apiFetch<Record<string, unknown>>(`/api/tasks/${encodeURIComponent(props.taskId)}/worktree${refresh ? "?refresh=1" : ""}`);
      setStatus(data);
    } catch (e) {
      const f = errMsg(e);
      setFailure({ title: f.title, detail: f.detail });
    } finally {
      setLoading(false);
    }
  }, [props.taskId, lastRefresh]);

  useEffect(() => { void load(false); }, [load]);

  const checkFreshness = async (): Promise<void> => {
    try {
      const data = await apiFetch<unknown>(`/api/tasks/${encodeURIComponent(props.taskId)}/evidence/freshness`);
      setFresh(typeof data === "string" ? data : JSON.stringify(data).slice(0, 2000));
    } catch (e) {
      const f = errMsg(e);
      setFresh(`${f.title}: ${f.detail}`);
    }
  };

  const cooling = Date.now() - lastRefresh < 5000;
  if (loading && status === null) return <SkeletonRows rows={4} label="Loading worktree" />;
  if (failure) return <ErrorBox title={failure.title} detail={failure.detail} />;

  return (
    <div>
      <div class="cc-card">
        <h3 class="cc-card-title">Worktree status</h3>
        <p class="cc-mono" style={{ margin: "0 0 8px" }}>{JSON.stringify(status)?.slice(0, 800) ?? "Not recorded"}</p>
        <div class="cc-actions" style={{ marginLeft: 0 }}>
          <button type="button" class="cc-btn cc-btn-small" disabled={cooling} onClick={() => void load(true)}>
            {cooling ? "Refresh cooling down" : "Refresh"}
          </button>
          <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={() => void checkFreshness()}>Check evidence freshness</button>
        </div>
        {fresh ? <pre class="cc-log-capped">{fresh}</pre> : null}
      </div>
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
