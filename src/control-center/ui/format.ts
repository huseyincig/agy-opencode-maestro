// Pure, DOM-free display helpers: local-time clocks, human durations, day
// labels. Everything renders in the viewer's own time zone (never UTC).

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function valid(ms: number | null | undefined): ms is number {
  return typeof ms === "number" && Number.isFinite(ms);
}

/** Local `HH:MM:SS`. */
export function formatClock(ms: number | null | undefined): string {
  if (!valid(ms)) return "—";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Local `HH:MM`. */
export function formatClockShort(ms: number | null | undefined): string {
  if (!valid(ms)) return "—";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local calendar day key `YYYY-MM-DD`. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local `YYYY-MM-DD HH:MM`. */
export function formatDateTime(ms: number | null | undefined): string {
  if (!valid(ms)) return "—";
  return `${dayKey(ms)} ${formatClockShort(ms)}`;
}

/** Local `YYYY-MM-DD HH:MM:SS`. */
export function formatDateTimeSeconds(ms: number | null | undefined): string {
  if (!valid(ms)) return "—";
  return `${dayKey(ms)} ${formatClock(ms)}`;
}

/** "Today", "Yesterday" or the plain date, relative to `nowMs`. */
export function dayLabel(ms: number, nowMs: number): string {
  const key = dayKey(ms);
  if (key === dayKey(nowMs)) return `Today · ${key}`;
  if (key === dayKey(nowMs - 86_400_000)) return `Yesterday · ${key}`;
  return key;
}

/** Human duration: 850 ms · 12s · 4m 57s · 1h 05m. */
export function formatDuration(ms: number | null | undefined): string {
  if (!valid(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m ${pad(totalSec % 60)}s`;
  const hours = Math.floor(totalMin / 60);
  return `${hours}h ${pad(totalMin % 60)}m`;
}

/** "just now" · "5m ago" · "3h ago" · "2d ago". */
export function formatAgo(ms: number | null | undefined, nowMs: number): string {
  if (!valid(ms)) return "—";
  const diff = Math.max(0, nowMs - ms);
  if (diff < 45_000) return "just now";
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  return `${Math.round(diff / 86_400_000)}d ago`;
}

/** Compact id for display; the full id stays available as a tooltip. */
export function shortId(id: string | null | undefined, keep = 6): string {
  if (!id) return "—";
  return id.length <= keep + 6 ? id : `${id.slice(0, 4)}…${id.slice(-keep)}`;
}

/**
 * First meaningful line of a summary, clipped for table cells. Markdown
 * headings ("## Outcome") are skipped in favour of the first real sentence;
 * a heading is used only when nothing else exists.
 */
export function summaryLine(text: string | null | undefined, max = 120): string | null {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const clean = (l: string): string => l.replace(/^[#>*\-\s`]+/, "").trim();
  const body = lines.find((l) => !l.startsWith("#") && clean(l).length > 0);
  const picked = clean(body ?? lines[0] ?? "");
  if (!picked) return null;
  return picked.length > max ? `${picked.slice(0, max - 1)}…` : picked;
}
