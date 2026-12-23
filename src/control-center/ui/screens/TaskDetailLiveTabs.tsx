// Fetch-driven task detail tabs: logs, native session, and worktree status.
// Every request is abortable and generation-guarded so stale replies never
// overwrite a newer task/session/filter selection.
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { apiFetch, ApiError } from "../api.js";
import { formatDateTimeSeconds, formatTokens } from "../format.js";
import {
  Banner, EmptyState, ErrorBox, LogCapped, Notice, SkeletonRows, Tombstone, UnavailablePanel, ValueMissing, ZeroValue,
} from "../components/States.js";
function errMsg(e: unknown): { title: string; detail: string; code?: string } {
  return e instanceof ApiError
    ? { title: `Request failed (${e.status})`, detail: e.message, code: e.code }
    : { title: "Request failed", detail: e instanceof Error ? e.message : "Unknown error" };
}
export const LOG_TYPE_OPTIONS = [
  "all", "start", "progress", "tool", "tool_error", "needs_input", "steer", "result", "cancelled", "permission.rejected",
] as const;
export interface LogEntry {
  seq?: number; line?: string; text?: string; type?: string; at?: number; ts?: string; summary?: string;
}
export function buildLogsQuery(cursor: string | null, kind: string): string {
  const params = new URLSearchParams();
  params.set("tail", "1");
  params.set("limit", "200");
  if (cursor) params.set("cursor", cursor);
  if (kind !== "all") params.set("types", kind);
  return `?${params.toString()}`;
}
function logEntryTime(entry: LogEntry): number | null {
  if (typeof entry.at === "number" && Number.isFinite(entry.at)) return entry.at;
  if (typeof entry.ts === "string" && entry.ts.length > 0) {
    const parsed = Date.parse(entry.ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}
/**
 * Prepend an older tail page to current entries, removing exact boundary
 * duplicates and keeping chronological order when timestamps are present.
 */
export function mergeLogEntries(older: readonly LogEntry[], current: readonly LogEntry[]): LogEntry[] {
  const seen = new Set<string>();
  const merged: LogEntry[] = [];
  for (const entry of [...older, ...current]) {
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  const times = merged.map(logEntryTime);
  if (merged.length > 1 && times.every((time): time is number => time !== null)) {
    return merged
      .map((entry, index) => ({ entry, index, time: times[index] as number }))
      .sort((a, b) => a.time - b.time || a.index - b.index)
      .map((item) => item.entry);
  }
  return merged;
}
export function formatLogEntry(entry: LogEntry): string {
  const ts = typeof entry.ts === "string" && entry.ts.length > 0
    ? entry.ts
    : typeof entry.at === "number" && Number.isFinite(entry.at) ? String(entry.at) : "";
  const type = typeof entry.type === "string" && entry.type.length > 0 ? `[${entry.type}]` : "";
  const summary = [entry.summary, entry.text, entry.line].find(
    (value): value is string => typeof value === "string" && value.length > 0,
  ) ?? "";
  return [ts, type, summary].filter((part) => part.length > 0).join(" ");
}
/** Viewer-local timestamp label with the raw UTC ISO timestamp for the title tooltip. */
export function formatLogTimestamp(entry: LogEntry): { label: string; title: string } {
  const ms = logEntryTime(entry);
  const title = typeof entry.ts === "string" && entry.ts.length > 0
    ? entry.ts
    : ms !== null ? new Date(ms).toISOString() : "";
  return { label: ms !== null ? formatDateTimeSeconds(ms) : "", title };
}
export function LogsPanel(props: { taskId: string; storageTier?: string | null }): JSX.Element {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [prevCursor, setPrevCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [typeFilter, setTypeFilter] = useState("all");
  const [failure, setFailure] = useState<{ title: string; detail: string; code?: string } | null>(null);
  const [capped, setCapped] = useState(false);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const load = useCallback(async (cursor: string | null, kind: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestSeq = ++requestSeqRef.current;
    const loadingOlder = cursor !== null;
    setLoading(true);
    setFailure(null);
    if (!loadingOlder) {
      setEntries([]);
      setPrevCursor(null);
      setCapped(false);
    }
    try {
      const data = await apiFetch<{
        entries?: LogEntry[];
        prevCursor?: string | null;
        nextCursor?: string | null;
        truncated?: boolean;
      }>(
        `/api/tasks/${encodeURIComponent(props.taskId)}/logs${buildLogsQuery(cursor, kind)}`,
        { signal: controller.signal },
      );
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setEntries((prev) =>
        loadingOlder ? mergeLogEntries(data.entries ?? [], prev) : (data.entries ?? []),
      );
      setPrevCursor(data.prevCursor ?? null);
      setCapped(data.truncated === true);
    } catch (e) {
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setFailure(errMsg(e));
    } finally {
      if (requestSeq === requestSeqRef.current) setLoading(false);
    }
  }, [props.taskId]);
  useEffect(() => {
    void load(null, typeFilter);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current++;
    };
  }, [load, typeFilter]);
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
          {LOG_TYPE_OPTIONS.map((value) => <option key={value} value={value}>{value === "all" ? "All types" : value}</option>)}
        </select>
        {prevCursor !== null ? (
          <button type="button" class="cc-btn cc-btn-small" disabled={loading}
            aria-label="Load more older log entries" onClick={() => void load(prevCursor, typeFilter)}>
            {loading ? "Loading…" : "Load older"}
          </button>
        ) : null}
      </div>
      {entries.length === 0 ? <Notice>No log entries in this window.</Notice> : (
        <div class="cc-log-capped" role="log" aria-label="Task log entries">
          {entries.map((entry, i) => {
            const stamp = formatLogTimestamp(entry);
            const type = entry.type ? `[${entry.type}]` : "";
            const summary = [entry.summary, entry.text, entry.line].find(
              (value): value is string => typeof value === "string" && value.length > 0,
            ) ?? "";
            return (
              <div key={i} class="cc-log-line">
                {stamp.label ? <span class="cc-time" title={stamp.title}>{stamp.label}</span> : null}
                {type ? <span class="cc-mono cc-muted">{type}</span> : null}
                {summary ? <span>{summary}</span> : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
export interface NativeContextUsageDisplay {
  windowLimit: number | null; windowUsed: number | null; usageRatio: number | null;
  percentLabel: string; usedLabel: string; limitLabel: string; windowLabel: string;
  degraded: boolean; reason: string | null; source: string | null; tier: number | null;
}
function usageRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function finiteUsageNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
/** Pure display projection of ContextUsageProjection (native/resolve.ts), with nested window.* only as fallback. */
export function nativeContextUsageDisplay(raw: unknown): NativeContextUsageDisplay {
  const outer = usageRecord(raw) ?? {};
  const dataRec = usageRecord(outer.data);
  const src = dataRec !== null && finiteUsageNum(outer.windowLimit) === null && usageRecord(outer.window) === null ? dataRec : outer;
  const win = usageRecord(src.window) ?? {};
  const windowLimit = finiteUsageNum(src.windowLimit) ?? finiteUsageNum(win.limit) ?? finiteUsageNum(src.limit) ?? finiteUsageNum(src.contextLimit) ?? finiteUsageNum(win.contextLimit);
  const windowUsed = finiteUsageNum(src.windowUsed) ?? finiteUsageNum(win.used) ?? finiteUsageNum(src.used) ?? finiteUsageNum(win.tokens) ?? finiteUsageNum(win.total);
  const rawRatio = finiteUsageNum(src.usageRatio);
  const usageRatio = rawRatio !== null && windowLimit !== null && windowLimit > 0 ? rawRatio : null;
  const percentLabel = usageRatio === null ? "Not reported" : `${Math.round(usageRatio * 1000) / 10}%`;
  const usedLabel = windowUsed === null ? "Not reported" : String(windowUsed);
  const limitLabel = windowLimit !== null && windowLimit > 0 ? String(windowLimit) : "Limit unknown";
  const windowLabel = `${usedLabel} / ${limitLabel}${usageRatio !== null ? ` (${percentLabel})` : ""}`;
  return {
    windowLimit, windowUsed, usageRatio, percentLabel, usedLabel, limitLabel, windowLabel,
    degraded: src.degraded === true,
    reason: typeof src.reason === "string" && src.reason.length > 0 ? src.reason : null,
    source: typeof src.source === "string" && src.source.length > 0 ? src.source : null,
    tier: finiteUsageNum(src.tier),
  };
}
export function formatNativeContextWindow(usage: unknown): string {
  const d = nativeContextUsageDisplay(usage);
  const used = d.windowUsed === null ? "Not reported" : formatTokens(d.windowUsed);
  const limit = d.windowLimit !== null && d.windowLimit > 0 ? formatTokens(d.windowLimit) : "Limit unknown";
  return `${used} / ${limit}`;
}
export function NativeUsageSummary(props: { usage: unknown }): JSX.Element {
  const d = nativeContextUsageDisplay(props.usage);
  return (
    <div>
      {d.degraded || d.reason !== null ? (
        <Banner tone="warn">{`Native context usage unavailable/degraded${d.reason !== null ? `: ${d.reason}` : ""}`}</Banner>
      ) : null}
      <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Context window: </span><ZeroValue value={d.windowLabel} /></p>
      {d.usageRatio === null ? <p style={{ margin: "0 0 8px" }}><span class="cc-muted">Usage percentage: </span><ValueMissing label="Not reported" /></p> : null}
      {d.source !== null || d.tier !== null ? (
        <p class="cc-muted" style={{ margin: 0 }}>{`Source: ${d.source ?? "Not reported"}${d.tier !== null ? ` · Tier ${d.tier}` : ""}`}</p>
      ) : null}
    </div>
  );
}
function Kv(props: { label: string; children: JSX.Element | string; mono?: boolean }): JSX.Element {
  return (
    <div><div class="cc-muted">{props.label}</div><div class={props.mono ? "cc-mono" : undefined}>{props.children}</div></div>
  );
}
export function NativePanel(props: { taskId: string; sessionId: string | null }): JSX.Element {
  const [session, setSession] = useState<Record<string, unknown> | null>(null);
  const [usage, setUsage] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ title: string; detail: string; code?: string } | null>(null);
  const [optIn, setOptIn] = useState(false);
  const [priv, setPriv] = useState<string | null>(null);
  const [privLoading, setPrivLoading] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const privSeqRef = useRef(0);
  useEffect(() => {
    const sessionId = props.sessionId;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestSeq = ++requestSeqRef.current;
    privSeqRef.current++;
    setSession(null); setUsage(null); setFailure(null); setPriv(null); setPrivLoading(false); setOptIn(false);
    if (!sessionId) {
      setLoading(false);
      return () => {
        controller.abort();
        if (abortRef.current === controller) abortRef.current = null;
        requestSeqRef.current++;
        privSeqRef.current++;
      };
    }
    setLoading(true);
    (async () => {
      try {
        const s = await apiFetch<Record<string, unknown>>(
          `/api/native/sessions/${encodeURIComponent(sessionId)}`,
          { signal: controller.signal },
        );
        const u = await apiFetch<unknown>(
          `/api/native/sessions/${encodeURIComponent(sessionId)}/usage`,
          { signal: controller.signal },
        );
        if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
        setSession(s);
        setUsage(u);
        setFailure(null);
      } catch (e) {
        if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
        setFailure(errMsg(e));
      } finally {
        if (requestSeq === requestSeqRef.current) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
      requestSeqRef.current++;
      privSeqRef.current++;
    };
  }, [props.taskId, props.sessionId, reloadNonce]);
  const loadPriv = async (kind: "messages" | "diff"): Promise<void> => {
    const sessionId = props.sessionId;
    if (!sessionId || !optIn) return;
    const seq = ++privSeqRef.current;
    setPrivLoading(true);
    try {
      const data = await apiFetch<unknown>(`/api/native/sessions/${encodeURIComponent(sessionId)}/${kind}?optInT3=1`);
      if (seq !== privSeqRef.current) return;
      setPriv(typeof data === "string" ? data : JSON.stringify(data).slice(0, 4000));
    } catch (e) {
      if (seq !== privSeqRef.current) return;
      const f = errMsg(e);
      setPriv(`${f.title}: ${f.detail}`);
    } finally {
      if (seq === privSeqRef.current) setPrivLoading(false);
    }
  };
  if (!props.sessionId) return <EmptyState title="No native session" body="This task has no linked OpenCode session id." />;
  if (loading) return <SkeletonRows rows={4} label="Loading native session" />;
  if (failure?.code === "native_unavailable" || failure?.code === "source_unavailable") {
    return <Tombstone title="Native session unavailable" cause={failure.detail} />;
  }
  if (failure) {
    return (
      <UnavailablePanel title="Experimental native API unavailable" detail={failure.detail}
        onRetry={() => setReloadNonce((n) => n + 1)} />
    );
  }
  const d = nativeContextUsageDisplay(usage);
  const dataRec = usageRecord(session?.data);
  const sessionId = text(session?.sessionId) ?? props.sessionId;
  const source = text(session?.source) ?? d.source;
  const tier = finiteUsageNum(session?.tier) ?? d.tier;
  const status = text(session?.status) ?? text(dataRec?.status);
  const title = text(session?.title) ?? text(dataRec?.title) ?? text(dataRec?.name);
  return (
    <div>
      <Banner tone="info">Disk-backed session metadata (Tier 1). Message contents require explicit opt-in.</Banner>
      <div class="cc-card">
        <h3 class="cc-card-title">Session</h3>
        {d.degraded || d.reason !== null ? (
          <Banner tone="warn">{`Native context usage unavailable/degraded${d.reason !== null ? `: ${d.reason}` : ""}`}</Banner>
        ) : null}
        <div class="cc-kv-grid">
          <Kv label="Session ID"><span class="cc-mono">{sessionId ?? "Not reported"}</span></Kv>
          <Kv label="Source / Tier">{`${source ?? "Not reported"}${tier !== null ? ` · Tier ${tier}` : ""}`}</Kv>
          {status ? <Kv label="Status">{status}</Kv> : null}
          {title ? <Kv label="Title">{title}</Kv> : null}
          <Kv label="Context window">{formatNativeContextWindow(usage)}</Kv>
          <Kv label="Usage percentage">{d.percentLabel}</Kv>
        </div>
        <details class="cc-details" style={{ marginTop: "8px" }}>
          <summary class="cc-details-summary">Raw session JSON</summary>
          <pre class="cc-log-capped">{JSON.stringify(session, null, 2).slice(0, 4000) ?? "Not recorded"}</pre>
        </details>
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
  const [fresh, setFresh] = useState<string | null>(null);
  const [cooling, setCooling] = useState(false);
  const lastRefreshRef = useRef(0);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const freshSeqRef = useRef(0);
  const startCooldown = useCallback(() => {
    setCooling(true);
    if (cooldownTimerRef.current !== null) clearTimeout(cooldownTimerRef.current);
    cooldownTimerRef.current = setTimeout(() => {
      cooldownTimerRef.current = null;
      setCooling(false);
    }, 5000);
  }, []);
  const load = useCallback(async (refresh: boolean) => {
    if (refresh) {
      const now = Date.now();
      if (now - lastRefreshRef.current < 5000) return;
      lastRefreshRef.current = now;
      startCooldown();
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestSeq = ++requestSeqRef.current;
    setLoading(true);
    setFailure(null);
    try {
      const data = await apiFetch<Record<string, unknown>>(
        `/api/tasks/${encodeURIComponent(props.taskId)}/worktree${refresh ? "?refresh=1" : ""}`,
        { signal: controller.signal },
      );
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      setStatus(data);
    } catch (e) {
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted) return;
      const f = errMsg(e);
      setFailure({ title: f.title, detail: f.detail });
    } finally {
      if (requestSeq === requestSeqRef.current) setLoading(false);
    }
  }, [props.taskId, startCooldown]);
  useEffect(() => {
    lastRefreshRef.current = 0;
    freshSeqRef.current++;
    setStatus(null);
    setFailure(null);
    setFresh(null);
    setCooling(false);
    if (cooldownTimerRef.current !== null) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = null;
    }
    void load(false);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current++;
      freshSeqRef.current++;
      if (cooldownTimerRef.current !== null) {
        clearTimeout(cooldownTimerRef.current);
        cooldownTimerRef.current = null;
      }
    };
  }, [load]);
  const checkFreshness = async (): Promise<void> => {
    const seq = ++freshSeqRef.current;
    const taskId = props.taskId;
    try {
      const data = await apiFetch<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/evidence/freshness`);
      if (seq !== freshSeqRef.current || taskId !== props.taskId) return;
      setFresh(typeof data === "string" ? data : JSON.stringify(data).slice(0, 2000));
    } catch (e) {
      if (seq !== freshSeqRef.current || taskId !== props.taskId) return;
      const f = errMsg(e);
      setFresh(`${f.title}: ${f.detail}`);
    }
  };
  if (loading && status === null) return <SkeletonRows rows={4} label="Loading worktree" />;
  if (failure) return <ErrorBox title={failure.title} detail={failure.detail} />;
  const path = text(status?.worktreePath);
  const nested = usageRecord(status?.worktreeStatus);
  const integration = text(status?.integrationState) ?? text(nested?.integrationState);
  const dirty = typeof status?.dirty === "boolean" ? status.dirty : typeof nested?.dirty === "boolean" ? nested.dirty : null;
  const rawChanged = status?.changedFiles ?? nested?.changedFiles;
  const changed = Array.isArray(rawChanged)
    ? rawChanged.length
    : typeof status?.changedFilesCount === "number" ? status.changedFilesCount
      : typeof status?.changedFiles === "number" ? status.changedFiles : null;
  return (
    <div>
      <div class="cc-card">
        <h3 class="cc-card-title">Worktree status</h3>
        {path === null ? <p class="cc-muted" style={{ margin: "0 0 8px" }}>Shared workspace — no isolated worktree used</p> : null}
        <div class="cc-kv-grid">
          {path !== null ? <Kv label="Worktree path" mono>{path}</Kv> : null}
          <Kv label="Integration state">{integration ?? "Not reported"}</Kv>
          <Kv label="Dirty">{dirty === null ? "Not reported" : dirty ? "Yes" : "No"}</Kv>
          {changed !== null ? <Kv label="Changed files">{`${changed} file${changed === 1 ? "" : "s"}`}</Kv> : null}
        </div>
        <details class="cc-details" style={{ marginTop: "8px" }}>
          <summary class="cc-details-summary">Raw worktree JSON</summary>
          <pre class="cc-log-capped">{JSON.stringify(status, null, 2).slice(0, 4000) ?? "Not recorded"}</pre>
        </details>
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
