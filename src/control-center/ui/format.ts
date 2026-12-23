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

const SUMMARY_LANGS = new Set([
  "json", "jsonc", "ts", "tsx", "js", "jsx", "mjs", "cjs", "bash", "sh", "shell", "zsh", "fish",
  "python", "py", "go", "rust", "rs", "java", "kotlin", "kt", "swift", "c", "cpp", "cs", "php",
  "ruby", "rb", "html", "xml", "css", "scss", "sql", "yaml", "yml", "toml", "ini", "md", "markdown",
  "text", "txt", "plaintext", "console", "output", "diff", "patch", "dockerfile", "makefile", "env",
]);
const SUMMARY_CODE_LIKE_RE = /^(?:[{[\]}]|(?:import|export)\s|(?:const|let|var)\s+[\w$]+\s*=|(?:function|class|interface)\s+[\w$]+|(?:def|fn)\s+[\w$]+\s*\()/i;

function cleanSummaryLine(raw: string): string {
  let out = raw.trim();
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out
      .replace(/^>\s*/, "")
      .replace(/^#{1,6}(?:\s+|$)/, "")
      .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "")
      .trim()
      .replace(/^(?:\*\*|__|`+)+/, "")
      .replace(/(?:\*\*|__|`+)+$/, "")
      .trim();
  }
  return out.replace(/\*\*|__|`/g, "").trim();
}

/**
 * First meaningful prose line of a summary, clipped for table cells. Fenced
 * code blocks, fence language markers and code-like lines are skipped; raw
 * Markdown emphasis/heading/bullet markers are stripped. Markdown headings
 * ("## Outcome") are skipped in favour of the first real sentence; a heading
 * is used only when nothing else exists.
 */
export function summaryLine(text: string | null | undefined, max = 120): string | null {
  if (typeof text !== "string") return null;
  const candidates: Array<{ heading: boolean; value: string }> = [];
  let inFence = false;
  let fenceChar = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const fence = line.match(/^([`~]{3,})(.*)$/);
    if (fence) {
      const marker = fence[1]!;
      const info = (fence[2] ?? "").trim();
      if (!inFence) { inFence = true; fenceChar = marker[0]!; }
      else if (marker[0] === fenceChar && info.length === 0) inFence = false;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}(?:\s+|$)/.test(line);
    const cleaned = cleanSummaryLine(line);
    if (!cleaned) continue;
    if (SUMMARY_LANGS.has(cleaned.toLowerCase())) continue;
    if (SUMMARY_CODE_LIKE_RE.test(line) || SUMMARY_CODE_LIKE_RE.test(cleaned)) continue;
    candidates.push({ heading, value: cleaned });
  }
  const picked = (candidates.find((c) => !c.heading) ?? candidates[0])?.value ?? "";
  if (!picked) return null;
  return picked.length > max ? `${picked.slice(0, max - 1)}…` : picked;
}

/** Compact token count: 0 · 820 · 42.5k · 1.4M. Missing/non-finite is "—". */
export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 1000) return `${sign}${Math.round(abs)}`;
  const units: ReadonlyArray<readonly [number, string]> = [
    [1000, "k"], [1_000_000, "M"], [1_000_000_000, "B"],
  ];
  let idx = abs >= 1_000_000_000 ? 2 : abs >= 1_000_000 ? 1 : 0;
  const scaled = (n: number, unit: string): string => {
    const amount = abs / n;
    const label = amount >= 100
      ? String(Math.round(amount))
      : amount.toFixed(1).replace(/\.0$/, "");
    return `${sign}${label}${unit}`;
  };
  let out = scaled(units[idx][0], units[idx][1]);
  // Roll over before rendering so e.g. 999_950 renders "1M", not "1000k".
  const amount = abs / units[idx][0];
  const rounded = amount >= 100 ? Math.round(amount) : Number(amount.toFixed(1));
  if (rounded >= 1000 && idx < units.length - 1) {
    idx += 1;
    out = scaled(units[idx][0], units[idx][1]);
  }
  return out;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatDayMonth(day: number, month: number, hours: number, minutes: number): string {
  const date = `${day} ${SHORT_MONTHS[month]}`;
  return hours === 0 && minutes === 0 ? date : `${date} ${pad(hours)}:${pad(minutes)}`;
}

/** Short local date/time: "8 Jan" · "23 Dec 14:54"; invalid/missing is "—". */
export function formatShortDate(value: string | number | null | undefined): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "—";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "—";
    return formatDayMonth(d.getDate(), d.getMonth(), d.getHours(), d.getMinutes());
  }
  if (typeof value !== "string") return "—";
  const trimmed = value.trim();
  if (!trimmed) return "—";
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(year, month - 1, day);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return "—";
    return `${day} ${SHORT_MONTHS[month - 1]}`;
  }
  if (/^-?\d+$/.test(trimmed)) {
    if (!/^-?\d{10,}$/.test(trimmed)) return "—";
    return formatShortDate(Number(trimmed));
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return "—";
  return formatDayMonth(d.getDate(), d.getMonth(), d.getHours(), d.getMinutes());
}

/** Compact non-zero tool breakdown: "12r · 2w · 1sh"; missing/all-zero is null. */
export function formatToolMix(
  counts: { read: number; write: number; shell: number; other: number } | null | undefined,
): string | null {
  if (!counts || typeof counts !== "object") return null;
  const n = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  const parts: string[] = [];
  const read = n(counts.read);
  const write = n(counts.write);
  const shell = n(counts.shell);
  const other = n(counts.other);
  if (read > 0) parts.push(`${read}r`);
  if (write > 0) parts.push(`${write}w`);
  if (shell > 0) parts.push(`${shell}sh`);
  if (other > 0) parts.push(`${other}o`);
  return parts.length > 0 ? parts.join(" · ") : null;
}
