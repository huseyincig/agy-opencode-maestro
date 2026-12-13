// Pure SVG Gantt layout calculator (zero DOM dependency, Node-safe).
// Distinct dependencyWait / queue / execution segments per row, a normalized
// time axis with ticks, and explicit pre-G02 wall-clock-overlap detection so
// the UI can show the "Lineage not persisted" disclaimer instead of implying
// a causal dependency.

export interface GanttInputItem {
  taskId: string;
  label: string;
  role: string;
  status: string;
  startedAt: number;
  executionStartedAt?: number;
  finishedAt?: number;
  dependencyWaitMs?: number;
  queueMs?: number;
  batchId?: string;
  batchWave?: number;
  isLegacyPreG02?: boolean;
}

export type GanttSegmentKind = "dependencyWait" | "queue" | "execution";

export interface GanttSegment {
  kind: GanttSegmentKind;
  x: number;
  width: number;
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface GanttRow {
  taskId: string;
  label: string;
  role: string;
  status: string;
  batchId?: string;
  batchWave?: number;
  isLegacyPreG02: boolean;
  y: number;
  height: number;
  x: number;
  width: number;
  startMs: number;
  endMs: number;
  dependencyWaitMs: number | null;
  queueMs: number | null;
  executionMs: number | null;
  segments: GanttSegment[];
}

export interface GanttTick {
  ms: number;
  x: number;
  label: string;
}

export interface GanttLayout {
  width: number;
  height: number;
  rowHeight: number;
  minMs: number | null;
  maxMs: number | null;
  durationMs: number;
  ticks: GanttTick[];
  rows: GanttRow[];
  hasLegacyOverlapOnly: boolean;
  isEmpty: boolean;
}

export interface GanttLayoutOptions {
  width?: number;
  rowHeight?: number;
  nowMs?: number;
  /** Optional tick formatter (the UI passes a local-time one; default is UTC). */
  formatTick?: (ms: number, durationMs: number) => string;
}

const DEFAULT_WIDTH = 800;
const DEFAULT_ROW_HEIGHT = 24;

function finiteOr(value: number | undefined, fallback: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function cleanPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Nice tick step from the 1/2/5 × 10^k ladder (in ms). */
function niceStep(rawStep: number): number {
  if (!(rawStep > 0) || !Number.isFinite(rawStep)) return 1000;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return factor * magnitude;
}

function formatTickLabel(ms: number, durationMs: number, custom?: GanttLayoutOptions["formatTick"]): string {
  if (custom) return custom(ms, durationMs);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const iso = date.toISOString();
  return durationMs >= 86_400_000 ? iso.slice(0, 10) : iso.slice(11, 19);
}

interface ResolvedItem {
  item: GanttInputItem;
  startMs: number;
  endMs: number;
  executionStartMs: number | null;
}

function resolveItem(item: GanttInputItem, nowMs: number | null): ResolvedItem {
  const startedAt = finiteOr(item.startedAt, null);
  const executionStartedAt = finiteOr(item.executionStartedAt, null);
  const finishedAt = finiteOr(item.finishedAt, null);
  const startMs = startedAt ?? executionStartedAt ?? nowMs ?? 0;
  const endMs = Math.max(
    startMs,
    finishedAt ?? executionStartedAt ?? startMs,
    finishedAt === null && nowMs !== null ? nowMs : Number.NEGATIVE_INFINITY,
  );
  return {
    item,
    startMs,
    endMs: Math.max(startMs, endMs),
    executionStartMs: executionStartedAt,
  };
}

function buildSegments(
  resolved: ResolvedItem,
  scale: (ms: number) => number,
): { segments: GanttSegment[]; dependencyWaitMs: number | null; queueMs: number | null; executionMs: number | null } {
  const { item, startMs, endMs, executionStartMs } = resolved;
  const segments: GanttSegment[] = [];
  const push = (kind: GanttSegmentKind, fromMs: number, toMs: number): void => {
    const start = Math.max(fromMs, startMs);
    const end = Math.min(Math.max(toMs, start), endMs === start ? start : endMs);
    const durationMs = Math.max(0, end - start);
    const x = round2(scale(start));
    const width = round2(Math.max(0, scale(start + durationMs) - scale(start)));
    segments.push({ kind, x, width, startMs: start, endMs: start + durationMs, durationMs });
  };

  const dependencyWaitMs = finiteOr(item.dependencyWaitMs, null);
  const queueMsInput = finiteOr(item.queueMs, null);

  let cursor = startMs;
  // 1) Dependency-wait segment (only when a positive duration was recorded).
  if (dependencyWaitMs !== null && dependencyWaitMs > 0) {
    const limit = executionStartMs ?? endMs;
    const segEnd = Math.min(cursor + dependencyWaitMs, limit, endMs);
    if (segEnd > cursor) push("dependencyWait", cursor, segEnd);
    cursor = Math.max(cursor, segEnd);
  }
  // 2) Queue segment: up to execution start when known, else recorded queueMs.
  let queueMs: number | null = queueMsInput !== null && queueMsInput >= 0 ? queueMsInput : null;
  if (executionStartMs !== null && executionStartMs > cursor) {
    push("queue", cursor, executionStartMs);
    if (queueMs === null) queueMs = executionStartMs - cursor;
    cursor = executionStartMs;
  } else if (queueMs !== null && queueMs > 0 && cursor < endMs) {
    const segEnd = Math.min(cursor + queueMs, endMs);
    push("queue", cursor, segEnd);
    cursor = segEnd;
  }
  // 3) Execution segment fills the remainder (a lone execution segment is the
  //    legacy single-bar case: no split recorded).
  const executionMs = Math.max(0, endMs - cursor);
  push("execution", cursor, endMs);

  return { segments, dependencyWaitMs, queueMs, executionMs };
}

function intervalsOverlap(a: ResolvedItem, b: ResolvedItem): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * True when at least two tasks' wall-clock intervals overlap and no recorded
 * batch lineage explains the concurrency (or a task is explicitly flagged
 * pre-G02). The UI must label this as observed overlap only, not causation.
 */
function detectLegacyOverlapOnly(resolved: ResolvedItem[]): boolean {
  if (resolved.length < 2) return false;
  let hasOverlap = false;
  for (let i = 0; i < resolved.length && !hasOverlap; i += 1) {
    for (let j = i + 1; j < resolved.length; j += 1) {
      const a = resolved[i];
      const b = resolved[j];
      if (a && b && intervalsOverlap(a, b)) {
        hasOverlap = true;
        break;
      }
    }
  }
  if (!hasOverlap) return false;
  const explicitlyLegacy = resolved.some((entry) => entry.item.isLegacyPreG02 === true);
  const lacksBatchLineage = resolved.every(
    (entry) => typeof entry.item.batchId !== "string" || entry.item.batchId.length === 0,
  );
  return explicitlyLegacy || lacksBatchLineage;
}

/** Pure Gantt layout: rows preserve input order; geometry is in SVG units. */
export function computeGanttLayout(
  items: GanttInputItem[],
  options?: GanttLayoutOptions,
): GanttLayout {
  const width = cleanPositive(options?.width, DEFAULT_WIDTH);
  const rowHeight = cleanPositive(options?.rowHeight, DEFAULT_ROW_HEIGHT);
  const nowMs = finiteOr(options?.nowMs, null);

  if (items.length === 0) {
    return {
      width,
      height: 0,
      rowHeight,
      minMs: null,
      maxMs: null,
      durationMs: 0,
      ticks: [],
      rows: [],
      hasLegacyOverlapOnly: false,
      isEmpty: true,
    };
  }

  const resolved = items.map((item) => resolveItem(item, nowMs));
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const entry of resolved) {
    minMs = Math.min(minMs, entry.startMs);
    maxMs = Math.max(maxMs, entry.endMs);
    if (entry.executionStartMs !== null) maxMs = Math.max(maxMs, entry.executionStartMs);
    if (entry.item.finishedAt === undefined && nowMs !== null) maxMs = Math.max(maxMs, nowMs);
  }
  if (maxMs <= minMs) maxMs = minMs + 1;
  const durationMs = maxMs - minMs;
  const scale = (ms: number): number => ((ms - minMs) / durationMs) * width;

  const step = niceStep(durationMs / 4);
  const ticks: GanttTick[] = [];
  const firstTick = Math.ceil(minMs / step) * step;
  for (let ms = firstTick; ms <= maxMs; ms += step) {
    ticks.push({ ms, x: round2(scale(ms)), label: formatTickLabel(ms, durationMs, options?.formatTick) });
  }
  // Always anchor the axis ends so labels bound the chart.
  if (ticks.length === 0 || ticks[0]?.ms !== minMs) {
    ticks.unshift({ ms: minMs, x: 0, label: formatTickLabel(minMs, durationMs, options?.formatTick) });
  }
  if (ticks[ticks.length - 1]?.ms !== maxMs) {
    ticks.push({ ms: maxMs, x: round2(width), label: formatTickLabel(maxMs, durationMs, options?.formatTick) });
  }

  const rows: GanttRow[] = resolved.map((entry, index) => {
    const built = buildSegments(entry, scale);
    const x = round2(scale(entry.startMs));
    const rowWidth = round2(Math.max(0, scale(entry.endMs) - scale(entry.startMs)));
    const row: GanttRow = {
      taskId: entry.item.taskId,
      label: entry.item.label,
      role: entry.item.role,
      status: entry.item.status,
      ...(typeof entry.item.batchId === "string" ? { batchId: entry.item.batchId } : {}),
      ...(typeof entry.item.batchWave === "number" ? { batchWave: entry.item.batchWave } : {}),
      isLegacyPreG02: entry.item.isLegacyPreG02 === true,
      y: index * rowHeight,
      height: rowHeight,
      x,
      width: rowWidth,
      startMs: entry.startMs,
      endMs: entry.endMs,
      dependencyWaitMs: built.dependencyWaitMs,
      queueMs: built.queueMs,
      executionMs: built.executionMs,
      segments: built.segments,
    };
    return row;
  });

  return {
    width,
    height: rows.length * rowHeight,
    rowHeight,
    minMs,
    maxMs,
    durationMs,
    ticks,
    rows,
    hasLegacyOverlapOnly: detectLegacyOverlapOnly(resolved),
    isEmpty: false,
  };
}
