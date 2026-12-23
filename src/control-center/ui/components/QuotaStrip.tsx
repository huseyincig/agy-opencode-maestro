// Adaptive OpenCode Go quota strip. Pure + DOM-free projection of the parsed
// /api/doctor payload: hidden for non-Go users, compact usage bars when the
// API key exposes rolling/weekly/monthly windows, and an honest one-line
// unavailable status for restricted/model-only keys (never fake 0% bars).
import type { JSX } from "preact";
import { formatShortDate } from "../format.js";

export type QuotaTone = "ok" | "warn" | "danger";
export type QuotaWindowKey = "rolling" | "weekly" | "monthly" | "bottleneck";

export interface QuotaWindowView {
  key: QuotaWindowKey;
  label: string;
  status: string;
  percent: number;
  percentLabel: string;
  resetsAt: string | null;
  resetsAtLabel: string;
  tone: QuotaTone;
}

export interface QuotaAccountView {
  id: string;
  label: string;
  active: boolean;
  healthy: boolean;
  bottleneckPercent: number | null;
  windows: QuotaWindowView[];
  detailUnavailable: boolean;
  usageAvailable: boolean;
  rateLimitedUntil: string | null;
}

export interface GoQuotaSummary {
  available: boolean;
  active: QuotaAccountView | null;
  backups: QuotaAccountView[];
  backupSummary: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstNonEmptyArray(...candidates: unknown[]): unknown[] {
  for (const candidate of candidates) {
    const items = asArray(candidate);
    if (items.length > 0) return items;
  }
  return [];
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MAX_ACCOUNT_TEXT = 64;

function cappedText(value: unknown): string | null {
  const plain = text(value);
  return plain === null ? null : plain.slice(0, MAX_ACCOUNT_TEXT);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function percentLabel(value: number): string {
  return `${Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10)}%`;
}

function toneFor(status: string, percent: number): QuotaTone {
  if (status === "rate-limited" || status === "depleted" || percent >= 90) return "danger";
  if (percent >= 70) return "warn";
  return "ok";
}

const WINDOW_DEFS: ReadonlyArray<[Exclude<QuotaWindowKey, "bottleneck">, string]> = [
  ["rolling", "Rolling"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
];

function parseWindow(raw: unknown, key: QuotaWindowKey, label: string): QuotaWindowView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const rawPercent = finite(rec.percent);
  if (rawPercent === null) return null;
  const percent = clampPercent(rawPercent);
  const status = text(rec.status)?.toLowerCase() ?? "ok";
  const resetsAt = text(rec.resetsAt);
  return {
    key,
    label,
    status,
    percent,
    percentLabel: percentLabel(percent),
    resetsAt,
    resetsAtLabel: resetsAt === null ? "—" : formatShortDate(resetsAt),
    tone: toneFor(status, percent),
  };
}

function parseAccount(raw: unknown, index: number): QuotaAccountView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const id = cappedText(rec.id) ?? cappedText(rec.label) ?? `account_${index}`;
  const label = cappedText(rec.label) ?? id;
  const usage = asRecord(rec.usage);
  const windows: QuotaWindowView[] = [];
  for (const [key, windowLabel] of WINDOW_DEFS) {
    const parsed = parseWindow(rec[key] ?? usage?.[key], key, windowLabel);
    if (parsed !== null) windows.push(parsed);
  }
  const rawBottleneck = finite(rec.bottleneckPercent);
  const bottleneckPercent = rawBottleneck === null ? null : clampPercent(rawBottleneck);
  if (windows.length === 0 && bottleneckPercent !== null) {
    const status = rec.healthy === false ? "rate-limited" : "ok";
    windows.push({
      key: "bottleneck",
      label: "Quota usage",
      status,
      percent: bottleneckPercent,
      percentLabel: percentLabel(bottleneckPercent),
      resetsAt: null,
      resetsAtLabel: "—",
      tone: toneFor(status, bottleneckPercent),
    });
  }
  return {
    id,
    label,
    active: rec.active === true,
    healthy: rec.healthy === true,
    bottleneckPercent,
    windows,
    detailUnavailable: windows.length === 0 && bottleneckPercent === null,
    usageAvailable: windows.length > 0,
    rateLimitedUntil: text(rec.rateLimitedUntil),
  };
}

/** Pure projection of `/api/doctor` Go account summaries (never copies key material). */
export function parseGoQuotaSummary(doctor: unknown): GoQuotaSummary {
  const rec = asRecord(doctor);
  const raw = rec === null
    ? []
    : firstNonEmptyArray(rec.opencodeGoAccounts, rec.goAccounts, rec.accounts);
  const accounts: QuotaAccountView[] = [];
  raw.forEach((entry, index) => {
    const account = parseAccount(entry, index);
    if (account !== null) accounts.push(account);
  });
  if (accounts.length === 0) {
    return { available: false, active: null, backups: [], backupSummary: null };
  }
  const active = accounts.find((account) => account.active) ?? accounts[0] ?? null;
  const backups = accounts.filter((account) => account !== active);
  const healthyBackups = backups.filter((account) => account.usageAvailable && account.healthy).length;
  const limitedBackups = backups.filter((account) => account.usageAvailable && !account.healthy).length;
  const unknownBackups = backups.filter((account) => !account.usageAvailable).length;
  const parts: string[] = [];
  if (healthyBackups > 0) parts.push(`${healthyBackups} healthy backup${healthyBackups === 1 ? "" : "s"}`);
  if (limitedBackups > 0) parts.push(`${limitedBackups} limited`);
  if (unknownBackups > 0) parts.push(`${unknownBackups} quota unavailable`);
  return {
    available: true,
    active,
    backups,
    backupSummary: parts.length > 0 ? parts.join(" · ") : null,
  };
}

export function QuotaStrip(props: { doctor: unknown }): JSX.Element | null {
  const summary = parseGoQuotaSummary(props.doctor);
  if (!summary.available || summary.active === null) return null;
  const active = summary.active;

  if (active.detailUnavailable) {
    return (
      <section class="cc-card cc-quota-card" aria-label="OpenCode Go quota">
        <div class="cc-compact-row">
          <strong class="cc-quota-account">{active.label}</strong>
          {summary.backupSummary !== null ? (
            <span class="cc-muted cc-quota-backups">{summary.backupSummary}</span>
          ) : null}
          <span class="cc-muted">Quota details unavailable for this API key scope</span>
        </div>
      </section>
    );
  }

  return (
    <section class="cc-card cc-quota-card" aria-label="OpenCode Go quota">
      <div class="cc-quota-head">
        <strong class="cc-quota-account">{active.label}</strong>
        <span class={active.healthy ? "cc-badge cc-badge-ok" : "cc-badge cc-badge-warn"}>
          {active.healthy ? "Healthy" : "Rate-limited"}
        </span>
        {summary.backupSummary !== null ? (
          <span class="cc-muted cc-quota-backups">{summary.backupSummary}</span>
        ) : null}
      </div>
      {active.windows.length > 0 ? (
        <div class="cc-quota-windows">
          {active.windows.map((win) => (
            <div key={win.key} class="cc-quota-window">
              <div class="cc-quota-window-head">
                <span class="cc-quota-window-label">{win.label}</span>
                <span class="cc-quota-window-pct">{win.percentLabel}</span>
              </div>
              <div
                class="cc-quota-bar"
                role="progressbar"
                aria-label={`${win.label} quota usage`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={win.percent}
              >
                <div class={`cc-quota-fill cc-quota-fill-${win.tone}`} style={{ width: `${win.percent}%` }} />
              </div>
              {win.resetsAt !== null ? (
                <div class="cc-quota-reset cc-muted">{`resets ${win.resetsAtLabel}`}</div>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p class="cc-muted" style={{ margin: 0 }}>Quota details unavailable for this API key scope</p>
      )}
    </section>
  );
}
