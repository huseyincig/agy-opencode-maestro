// Shared renderers for the 15 operational states (S01-S15) plus G08
// truthful-value helpers. All visuals use the P04 .cc-* class contract;
// worker text renders as Preact text nodes (never innerHTML).
import { formatClock } from "../format.js";
import type { ComponentChildren, JSX } from "preact";

export function SkeletonRows({ rows = 3, label = "Loading" }: { rows?: number; label?: string }): JSX.Element {
  const items = Array.from({ length: Math.max(1, Math.min(rows, 12)) }, (_, i) => i);
  return (
    <div role="status" aria-label={label} aria-busy="true">
      {items.map((i) => (
        <span key={i} class="cc-skeleton" style={{ marginBottom: "8px", height: "14px" }} />
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  body,
  href,
  linkLabel,
}: {
  title: string;
  body: string;
  href?: string;
  linkLabel?: string;
}): JSX.Element {
  return (
    <div class="cc-empty">
      <p style={{ margin: "0 0 8px", fontWeight: 700, color: "inherit" }}>{title}</p>
      <p style={{ margin: "0" }}>{body}</p>
      {href && linkLabel ? (
        <p style={{ margin: "8px 0 0" }}>
          <a href={href}>{linkLabel}</a>
        </p>
      ) : null}
    </div>
  );
}

export function Notice({ children }: { children: ComponentChildren }): JSX.Element {
  return <div class="cc-notice">{children}</div>;
}

export function Banner({
  tone,
  children,
}: {
  tone: "warn" | "error" | "info";
  children: ComponentChildren;
}): JSX.Element {
  const cls = tone === "warn" ? "cc-banner cc-banner-warn" : tone === "error" ? "cc-banner cc-banner-error" : "cc-banner cc-banner-info";
  const label = tone === "warn" ? "Warning" : tone === "error" ? "Error" : "Note";
  return (
    <div class={cls} role={tone === "error" ? "alert" : "status"}>
      <span class="cc-visually-hidden">{label}: </span>
      {children}
    </div>
  );
}

export function ErrorBox({ title, detail, onRetry }: { title: string; detail?: string; onRetry?: () => void }): JSX.Element {
  return (
    <div class="cc-error-box" role="alert">
      <p style={{ margin: "0 0 4px", fontWeight: 700 }}>{title}</p>
      {detail ? <p style={{ margin: 0 }}>{detail}</p> : null}
      {onRetry !== undefined ? (
        <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" style={{ marginTop: "8px" }} onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function Tombstone({ title, cause }: { title: string; cause: string }): JSX.Element {
  return (
    <div class="cc-tombstone">
      <p style={{ margin: "0 0 4px", fontWeight: 700 }}>{title}</p>
      <p style={{ margin: 0 }}>{cause}</p>
    </div>
  );
}

export function Freshness({ atMs, stale }: { atMs: number | null; stale: boolean }): JSX.Element {
  if (atMs === null) {
    return <span class="cc-freshness">Freshness unknown</span>;
  }
  const label = `as of ${formatClock(atMs)} (local)`;
  return <span class={stale ? "cc-freshness cc-is-stale" : "cc-freshness"}>{stale ? `Stale — ${label}` : label}</span>;
}

export function ValueMissing({ label = "Not recorded" }: { label?: string }): JSX.Element {
  return <span class="cc-value-missing">{label}</span>;
}

export function ZeroValue({ value }: { value: number | string }): JSX.Element {
  return <span class="cc-value-zero">{String(value)}</span>;
}

export function CostBadge({
  costUsd,
  provenance,
}: {
  costUsd: number | null;
  provenance: string | undefined;
}): JSX.Element {
  if (provenance === "measured" && typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) {
    return <span class="cc-badge cc-badge-cost-measured">{`Measured $${costUsd.toFixed(2)}`}</span>;
  }
  return <span class="cc-badge cc-badge-cost-unknown">Subscription / Unknown</span>;
}

function milestoneValue(label: string): string {
  const index = label.indexOf(":");
  return (index >= 0 ? label.slice(index + 1) : label).trim().toLowerCase();
}

function verifyTone(label: string): string {
  const value = milestoneValue(label);
  if (value.includes("fail")) return "cc-ms-err";
  if (/^(verified|passed|pass)\b/.test(value)) return "cc-ms-ok";
  return "cc-ms-muted";
}

function execTone(label: string): string {
  const value = milestoneValue(label).replace(/[\s-]+/g, "_");
  if (value === "failed" || value === "timed_out" || value.includes("failed")) return "cc-ms-err";
  if (value === "needs_input" || value === "cancelled" || value === "canceled") return "cc-ms-warn";
  if (value === "completed" || value.startsWith("completed")) return "cc-ms-ok";
  if (value === "running" || value === "queued") return "cc-ms-exec";
  return "cc-ms-muted";
}

function integrateTone(label: string): string {
  const value = milestoneValue(label).replace(/[\s_-]+/g, " ");
  if (value.includes("unintegrated") || value.includes("not integrated") || value.includes("pending")) return "cc-ms-warn";
  if (value === "integrated" || value.startsWith("integrated")) return "cc-ms-ok";
  return "cc-ms-muted";
}

export function MilestoneBadges({
  execLabel,
  verifyLabel,
  integrateLabel,
  showAcceptance = true,
}: {
  execLabel: string;
  verifyLabel?: string | null;
  integrateLabel?: string | null;
  showAcceptance?: boolean;
}): JSX.Element {
  const hasVerify = typeof verifyLabel === "string" && verifyLabel.trim().length > 0;
  const hasIntegrate = typeof integrateLabel === "string" && integrateLabel.trim().length > 0;
  return (
    <div class="cc-milestones">
      <span class={`cc-milestone ${execTone(execLabel)}`}>{execLabel}</span>
      {hasVerify ? <span class={`cc-milestone ${verifyTone(verifyLabel)}`}>{verifyLabel}</span> : null}
      {hasIntegrate ? <span class={`cc-milestone ${integrateTone(integrateLabel)}`}>{integrateLabel}</span> : null}
      {showAcceptance ? <span class="cc-milestone cc-ms-accept">Acceptance: Unobservable — human only</span> : null}
    </div>
  );
}

export type AttentionTone = "needs-input" | "failed" | "stale" | "unintegrated";

export interface AttentionEntry {
  id: string;
  title: string;
  detail?: string;
}

export function AttentionList({
  items,
  tone,
}: {
  items: AttentionEntry[];
  tone: AttentionTone;
}): JSX.Element {
  if (items.length === 0) return <div class="cc-notice">Idle — no active workers</div>;
  return (
    <ul class="cc-attention-list">
      {items.map((item) => (
        <li key={item.id} class={`cc-attention-item cc-tone-${tone}`}>
          <strong>{item.title}</strong>
          {item.detail ? <span class="cc-muted">{item.detail}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function NoResults({
  filters,
  onClear,
}: {
  filters: string[];
  onClear: () => void;
}): JSX.Element {
  return (
    <div class="cc-notice">
      <p style={{ margin: "0 0 8px" }}>No tasks match this filter combination.</p>
      <div class="cc-filter-bar" style={{ marginBottom: "8px" }}>
        {filters.map((f) => (
          <span key={f} class="cc-chip cc-is-active">{f}</span>
        ))}
      </div>
      <button type="button" class="cc-btn cc-btn-small" onClick={onClear}>
        Clear all filters
      </button>
    </div>
  );
}

export function UnavailablePanel({ title, detail, onRetry }: { title: string; detail: string; onRetry?: () => void }): JSX.Element {
  return (
    <div class="cc-banner cc-banner-info">
      <p style={{ margin: "0 0 4px", fontWeight: 700 }}>{title}</p>
      <p style={{ margin: "0 0 8px" }}>{detail}</p>
      <button type="button" class="cc-btn cc-btn-ghost cc-btn-small" onClick={onRetry} disabled={onRetry === undefined}>
        Retry
      </button>
    </div>
  );
}

export function LogCapped({ note = "Full log pruned" }: { note?: string }): JSX.Element {
  return <pre class="cc-log-capped">{note}</pre>;
}
