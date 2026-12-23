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
  const drawerRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  useEffect(() => {
    const previousFocus = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        const root = drawerRef.current;
        if (root === null) return;
        const focusable = Array.from(root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )).filter((el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true");
        if (focusable.length === 0) {
          e.preventDefault();
          root.focus();
          return;
        }
        const first = focusable[0] as HTMLElement;
        const last = focusable[focusable.length - 1] as HTMLElement;
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !root.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !root.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previousFocus !== null && typeof previousFocus.focus === "function") previousFocus.focus();
    };
  }, []);
  return (
    <div>
      <div class="cc-drawer-backdrop" onClick={() => onCloseRef.current()} aria-hidden="true" />
      <div ref={drawerRef} class="cc-drawer" role="dialog" aria-modal="true" aria-label={props.title} tabIndex={-1}>
        <div class="cc-drawer-head">
          <h2 style={{ margin: 0, fontSize: "15px" }}>{props.title}</h2>
          <button ref={closeRef} type="button" class="cc-btn cc-btn-small" onClick={() => onCloseRef.current()} style={{ marginLeft: "auto" }}>
            Close
          </button>
        </div>
        <div class="cc-drawer-body">{props.children}</div>
      </div>
    </div>
  );
}

interface CollabParty {
  taskId?: string;
  role?: string;
  turn?: number;
}

export interface CollabEntry {
  id?: string;
  taskId?: string;
  from?: CollabParty;
  to?: string;
  kind?: string;
  topic?: string;
  text?: string;
  createdAt?: number;
  author?: string;
  at?: number;
  redacted?: boolean;
  question?: string | null;
  blocker?: string | null;
}

type CollabEntryLike = CollabEntry | string | null | undefined;

export interface CollabPayload {
  groupId?: string;
  historical?: boolean;
  entries?: CollabEntry[];
  unresolvedQuestions?: CollabEntryLike[];
  unresolvedBlockers?: CollabEntryLike[];
  questions?: CollabEntryLike[];
  blockers?: CollabEntryLike[];
}

function asCollabEntry(value: CollabEntryLike): CollabEntry | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return { text: value };
  if (typeof value !== "object") return null;
  return value;
}

function collabRole(entry: CollabEntry): string {
  return typeof entry.from?.role === "string" && entry.from.role.length > 0
    ? entry.from.role
    : typeof entry.author === "string" && entry.author.length > 0 ? entry.author : "Contributor";
}

function collabTaskId(entry: CollabEntry): string | null {
  const id = entry.from?.taskId ?? entry.taskId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function collabText(entry: CollabEntry): string {
  for (const candidate of [entry.text, entry.question, entry.blocker]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return "Entry text withheld";
}

function collabCreatedAt(entry: CollabEntry): number | null {
  if (typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)) return entry.createdAt;
  if (typeof entry.at === "number" && Number.isFinite(entry.at)) return entry.at;
  return null;
}

function collabEntryList(primary: CollabEntryLike[] | undefined, fallback: CollabEntryLike[] | undefined): CollabEntry[] {
  const raw = Array.isArray(primary) ? primary : Array.isArray(fallback) ? fallback : [];
  return raw.map(asCollabEntry).filter((entry): entry is CollabEntry => entry !== null);
}

export function CollaborationGroupView(props: { payload: CollabPayload }): JSX.Element {
  const { payload } = props;
  const entries = Array.isArray(payload.entries) ? payload.entries.map(asCollabEntry).filter((e): e is CollabEntry => e !== null) : [];
  const questions = collabEntryList(payload.unresolvedQuestions, payload.questions);
  const blockers = collabEntryList(payload.unresolvedBlockers, payload.blockers);
  return (
    <div>
      {payload.historical === true ? <p><span class="cc-badge cc-badge-neutral">Historical — group is closed</span></p> : null}
      {(questions.length > 0 || blockers.length > 0) ? (
        <div class="cc-banner cc-banner-warn">
          {questions.map((q, index) => {
            const taskId = collabTaskId(q);
            return (
              <p key={`question:${q.id ?? `${taskId ?? "q"}:${index}`}`} style={{ margin: "0 0 4px" }}>
                {`Open question from ${collabRole(q)}${taskId !== null ? ` (${taskId})` : ""}: ${collabText(q)}`}
              </p>
            );
          })}
          {blockers.map((b, index) => {
            const taskId = collabTaskId(b);
            return (
              <p key={`blocker:${b.id ?? `${taskId ?? "b"}:${index}`}`} style={{ margin: "0 0 4px" }}>
                {`Blocker from ${collabRole(b)}${taskId !== null ? ` (${taskId})` : ""}: ${collabText(b)}`}
              </p>
            );
          })}
        </div>
      ) : null}
      {entries.length === 0 ? <EmptyState title="No entries" body="No redacted collaboration entries in this group." /> : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: "8px" }}>
          {entries.map((entry, index) => {
            const taskId = collabTaskId(entry);
            const createdAt = collabCreatedAt(entry);
            const kind = typeof entry.kind === "string" && entry.kind.length > 0 ? entry.kind : null;
            const topic = typeof entry.topic === "string" && entry.topic.length > 0 ? entry.topic : null;
            const key = entry.id ?? `${taskId ?? "entry"}:${createdAt ?? ""}:${index}`;
            return (
              <li key={key} class="cc-notice">
                <p style={{ margin: "0 0 4px" }}>
                  <strong>{collabRole(entry)}</strong>
                  {taskId !== null ? (
                    <>
                      <span class="cc-muted">{" · "}</span>
                      <a class="cc-link cc-mono" href={`#/tasks/${encodeURIComponent(taskId)}`}>{taskId}</a>
                    </>
                  ) : null}
                  {createdAt !== null ? <span class="cc-muted">{` · ${formatDateTimeSeconds(createdAt)}`}</span> : null}
                  {kind !== null ? <span class="cc-badge cc-badge-neutral" style={{ marginLeft: "6px" }}>{kind}</span> : null}
                  {entry.redacted === true ? <span class="cc-badge cc-badge-neutral">redacted</span> : null}
                </p>
                {topic !== null ? <p class="cc-muted" style={{ margin: "0 0 4px" }}>{`Topic: ${topic}`}</p> : null}
                <p style={{ margin: 0 }}>{collabText(entry)}</p>
                {typeof entry.question === "string" && entry.question.length > 0 && entry.question !== collabText(entry)
                  ? <p class="cc-muted" style={{ margin: "4px 0 0" }}>{`Q: ${entry.question}`}</p> : null}
                {typeof entry.blocker === "string" && entry.blocker.length > 0 && entry.blocker !== collabText(entry)
                  ? <p class="cc-muted" style={{ margin: "4px 0 0" }}>{`Blocked: ${entry.blocker}`}</p> : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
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

  return (
    <DrawerShell title={`Collaboration ${props.groupId}`} onClose={props.onClose}>
      {error !== null ? <ErrorBox title="Collaboration unavailable" detail={error} /> : null}
      {error === null && payload === null ? <SkeletonRows rows={4} label="Loading collaboration group" /> : null}
      {payload !== null ? <CollaborationGroupView payload={payload} /> : null}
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
    { format: "json", includeT2: "0", scopeMode: "filtered", label: "Download JSON — summary & metrics (current view)" },
    { format: "json", includeT2: "1", scopeMode: "filtered", label: "Download JSON — include redacted logs (current view)" },
    { format: "html", includeT2: "0", scopeMode: "filtered", label: "Download HTML report (current view)" },
    { format: "json", includeT2: "0", scopeMode: "all", label: "Download JSON — summary & metrics (all authorized data)" },
    { format: "json", includeT2: "1", scopeMode: "all", label: "Download JSON — include redacted logs (all authorized data)" },
    { format: "html", includeT2: "0", scopeMode: "all", label: "Download HTML report (all authorized data)" },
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
              {option.label}
            </a>
          </li>
        ))}
      </ul>
      <p class="cc-token-note">Current-view downloads honor the active workspace/instance/range/query scope server-side. “All authorized data” ignores view filters but never exceeds your authorized workspaces.</p>
    </DrawerShell>
  );
}
