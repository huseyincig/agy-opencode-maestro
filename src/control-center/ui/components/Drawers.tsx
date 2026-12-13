// Slide-over drawers: Collaboration, Feedback Draft, and Export. Drawers
// preserve the underlying list URL/filter state, close on backdrop click or
// Escape, and never mutate server state.
import { useEffect, useRef, useState } from "preact/hooks";
import { formatDateTimeSeconds } from "../format.js";
import type { ComponentChildren, JSX } from "preact";
import { ApiError, apiFetch } from "../api.js";
import { SCOPE_KEYS } from "../router.js";
import type { ScopeParams } from "../router.js";
import { EmptyState, ErrorBox, SkeletonRows } from "./States.js";

function DrawerShell(props: {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
}): JSX.Element {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);
  return (
    <div>
      <div class="cc-drawer-backdrop" onClick={props.onClose} aria-hidden="true" />
      <div class="cc-drawer" role="dialog" aria-modal="true" aria-label={props.title}>
        <div class="cc-drawer-head">
          <h2 style={{ margin: 0, fontSize: "15px" }}>{props.title}</h2>
          <button ref={closeRef} type="button" class="cc-btn cc-btn-small" onClick={props.onClose} style={{ marginLeft: "auto" }}>
            Close
          </button>
        </div>
        <div class="cc-drawer-body">{props.children}</div>
      </div>
    </div>
  );
}

interface CollabEntry {
  taskId?: string;
  author?: string;
  at?: number;
  text?: string;
  redacted?: boolean;
  question?: string | null;
  blocker?: string | null;
}

interface CollabPayload {
  groupId?: string;
  historical?: boolean;
  entries?: CollabEntry[];
  unresolvedQuestions?: string[];
  blockers?: string[];
}

export function CollaborationDrawer(props: { groupId: string; onClose: () => void }): JSX.Element {
  const [payload, setPayload] = useState<CollabPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<CollabPayload>(`/api/collab/${encodeURIComponent(props.groupId)}`, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setPayload(data);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof ApiError ? err.message : "Collaboration group is unavailable");
      });
    return () => controller.abort();
  }, [props.groupId]);

  const entries = Array.isArray(payload?.entries) ? (payload?.entries as CollabEntry[]) : [];
  const questions = Array.isArray(payload?.unresolvedQuestions) ? (payload?.unresolvedQuestions as string[]) : [];
  const blockers = Array.isArray(payload?.blockers) ? (payload?.blockers as string[]) : [];

  return (
    <DrawerShell title={`Collaboration ${props.groupId}`} onClose={props.onClose}>
      {error !== null ? <ErrorBox title="Collaboration unavailable" detail={error} /> : null}
      {error === null && payload === null ? <SkeletonRows rows={4} label="Loading collaboration group" /> : null}
      {payload !== null ? (
        <div>
          {payload.historical === true ? <p><span class="cc-badge cc-badge-neutral">Historical — group is closed</span></p> : null}
          {(questions.length > 0 || blockers.length > 0) ? (
            <div class="cc-banner cc-banner-warn">
              {questions.map((q) => <p key={q} style={{ margin: "0 0 4px" }}>{`Open question: ${q}`}</p>)}
              {blockers.map((b) => <p key={b} style={{ margin: "0 0 4px" }}>{`Blocker: ${b}`}</p>)}
            </div>
          ) : null}
          {entries.length === 0 ? <EmptyState title="No entries" body="No redacted collaboration entries in this group." /> : (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "8px" }}>
              {entries.map((entry, index) => (
                <li key={`${entry.taskId ?? "entry"}:${index}`} class="cc-notice">
                  <p style={{ margin: "0 0 4px" }}>
                    {entry.author ? <strong>{entry.author}</strong> : <strong>Contributor</strong>}
                    {entry.at ? <span class="cc-muted">{` · ${formatDateTimeSeconds(entry.at)}`}</span> : null}
                    {entry.redacted === true ? <span class="cc-badge cc-badge-neutral">redacted</span> : null}
                  </p>
                  <p style={{ margin: 0 }}>{entry.text ?? "Entry text withheld"}</p>
                  {entry.question ? <p class="cc-muted" style={{ margin: "4px 0 0" }}>{`Q: ${entry.question}`}</p> : null}
                  {entry.blocker ? <p class="cc-muted" style={{ margin: "4px 0 0" }}>{`Blocked: ${entry.blocker}`}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </DrawerShell>
  );
}

interface FeedbackDraft {
  title?: string;
  body?: string;
  labels?: string[];
  prefilledIssueUrl?: string;
  delivery?: string;
}

export function FeedbackDraftDrawer(props: { onClose: () => void }): JSX.Element {
  const [draft, setDraft] = useState<FeedbackDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<FeedbackDraft>("/api/feedback/draft", { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setDraft(data);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof ApiError ? err.message : "Feedback draft is unavailable");
      });
    return () => controller.abort();
  }, []);

  const copyBody = (): void => {
    if (typeof navigator === "undefined" || !navigator.clipboard || typeof draft?.body !== "string") return;
    navigator.clipboard.writeText(draft.body).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <DrawerShell title="Feedback draft" onClose={props.onClose}>
      {error !== null ? <ErrorBox title="Feedback draft unavailable" detail={error} /> : null}
      {error === null && draft === null ? <SkeletonRows rows={4} label="Loading feedback draft" /> : null}
      {draft !== null ? (
        <div>
          <p class="cc-muted" style={{ marginTop: 0 }}>Read-only preview — nothing is filed from the server. Sanitized Markdown below.</p>
          {draft.title ? <h3 style={{ fontSize: "14px", margin: "0 0 6px" }}>{draft.title}</h3> : null}
          {Array.isArray(draft.labels) && draft.labels.length > 0 ? (
            <p style={{ margin: "0 0 8px" }}>{draft.labels.map((label) => <span key={label} class="cc-badge cc-badge-neutral">{label}</span>)}</p>
          ) : null}
          <pre class="cc-log-capped" style={{ whiteSpace: "pre-wrap" }}>{draft.body ?? "No draft body"}</pre>
          <p style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button type="button" class="cc-btn cc-btn-small" onClick={copyBody} disabled={typeof draft.body !== "string"}>
              {copied ? "Copied" : "Copy Markdown"}
            </button>
            {typeof draft.prefilledIssueUrl === "string" && draft.prefilledIssueUrl.length > 0 ? (
              <a class="cc-btn cc-btn-small cc-btn-primary" href={draft.prefilledIssueUrl} target="_blank" rel="noopener noreferrer">
                Open GitHub issue
              </a>
            ) : null}
          </p>
          <p class="cc-token-note">Delivery is browser-only (`delivery: "url"`); the server never files issues.</p>
        </div>
      ) : null}
    </DrawerShell>
  );
}

export function ExportDrawer(props: { onClose: () => void; scope?: ScopeParams }): JSX.Element {
  // F06: "filtered" downloads carry the active view scope (ws/instance/range/
  // q/role/model/status/batch/skill/attemptModel/attemptStatus) to the server;
  // "all" is an explicit, intentional choice of all authorized data with no
  // view filters applied. attemptModel/attemptStatus are the recorded-attempt
  // drill-down (R02), forwarded explicitly below alongside SCOPE_KEYS.
  const formats = [
    { format: "json", includeT2: "0", scopeMode: "filtered", label: "JSON (T0/T1 only) — current view" },
    { format: "json", includeT2: "1", scopeMode: "filtered", label: "JSON with redacted T2 — current view" },
    { format: "html", includeT2: "0", scopeMode: "filtered", label: "HTML (T0/T1 only) — current view" },
    { format: "json", includeT2: "0", scopeMode: "all", label: "All authorized data — JSON (T0/T1 only)" },
    { format: "json", includeT2: "1", scopeMode: "all", label: "All authorized data — JSON with redacted T2" },
    { format: "html", includeT2: "0", scopeMode: "all", label: "All authorized data — HTML (T0/T1 only)" },
  ] as const;
  const hrefFor = (format: string, includeT2: string, scopeMode: "filtered" | "all"): string => {
    const params = new URLSearchParams({ format, scope: scopeMode, includeT2 });
    if (scopeMode === "filtered" && props.scope) {
      for (const key of SCOPE_KEYS) {
        const value = props.scope[key];
        if (value) params.set(key, value);
      }
      // R02: forwarded explicitly (also covered by SCOPE_KEYS above).
      if (props.scope.attemptModel) params.set("attemptModel", props.scope.attemptModel);
      if (props.scope.attemptStatus) params.set("attemptStatus", props.scope.attemptStatus);
    }
    return `/api/export?${params.toString()}`;
  };
  return (
    <DrawerShell title="Export snapshot" onClose={props.onClose}>
      <p class="cc-muted" style={{ marginTop: 0 }}>
        Static redacted snapshot download. T0 (shell/health) and T1 (task summaries, leases, doctor) are included;
        T2 (logs, worktree detail) only with explicit opt-in. T3 (raw session messages/diffs) and T4
        (credentials, raw instructions) are always excluded and never exportable.
      </p>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "8px" }}>
        {formats.map((option) => (
          <li key={option.label}>
            <a class="cc-btn" href={hrefFor(option.format, option.includeT2, option.scopeMode)} download>
              {`Download ${option.label}`}
            </a>
          </li>
        ))}
      </ul>
      <p class="cc-token-note">Current-view downloads honor the active workspace/instance/range/query scope server-side. “All authorized data” ignores view filters but never exceeds your authorized workspaces.</p>
    </DrawerShell>
  );
}
