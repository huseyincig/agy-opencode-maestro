// Pure-SVG Gantt wrapper. Geometry comes from ui/layout/gantt.ts; this
// file only paints with P04 .cc-gantt-* classes. No chart libraries.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { computeGanttLayout } from "../layout/gantt";
import type { GanttInputItem } from "../layout/gantt";

const LABEL_WIDTH = 160;
const ROW_H = 28;

function kindClass(kind: string): string {
  if (kind === "queue") return "cc-gantt-seg-queue";
  if (kind === "dependencyWait") return "cc-gantt-seg-wait";
  return "cc-gantt-seg-exec";
}

function shortLabel(label: string): string {
  return label.length > 22 ? `${label.slice(0, 21)}…` : label;
}

export function GanttView({
  items,
  selectedTaskId,
  onSelect,
  formatTick,
}: {
  items: GanttInputItem[];
  selectedTaskId?: string;
  onSelect?: (taskId: string) => void;
  formatTick?: (ms: number, durationMs: number) => string;
}): JSX.Element {
  const [zoom, setZoom] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const [baseWidth, setBaseWidth] = useState(760);
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (): void => {
      const w = Math.floor(el.clientWidth);
      if (Number.isFinite(w) && w >= 280) setBaseWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const layout = useMemo(() => {
    const trackWidth = Math.max(240, baseWidth - LABEL_WIDTH - 24);
    return computeGanttLayout(items, { width: Math.round(trackWidth * zoom), rowHeight: ROW_H, ...(formatTick ? { formatTick } : {}) });
  }, [items, zoom, baseWidth, formatTick]);

  if (layout.isEmpty || layout.rows.length === 0) {
    return <div class="cc-empty">No timed tasks to chart yet.</div>;
  }

  const totalWidth = LABEL_WIDTH + layout.width;
  const overlapPad = layout.hasLegacyOverlapOnly ? 18 : 0;
  const totalHeight = layout.height + 22 + overlapPad;
  const tickY = layout.height + 16;
  const zoomOut = (): void => setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100));
  const zoomIn = (): void => setZoom((z) => Math.min(2.5, Math.round((z + 0.25) * 100) / 100));

  return (
    <div ref={containerRef} class="cc-gantt-wrap">
      <div class="cc-filter-bar" role="group" aria-label="Gantt zoom">
        <button type="button" class="cc-btn cc-btn-small" onClick={zoomOut} disabled={zoom <= 0.5}>
          Zoom out
        </button>
        <button type="button" class="cc-btn cc-btn-small" onClick={zoomIn} disabled={zoom >= 2.5}>
          Zoom in
        </button>
        <span class="cc-muted" aria-live="polite">Zoom {Math.round(zoom * 100)}%</span>
      </div>
      <div class="cc-scroll-x">
        <svg
          class="cc-gantt"
          viewBox={`0 0 ${totalWidth} ${totalHeight}`}
          width={totalWidth}
          height={totalHeight}
          style={{ width: `${totalWidth}px`, maxWidth: "none" }}
          role="group"
          aria-label={`Gantt chart, ${layout.rows.length} tasks`}
        >
          {layout.ticks.map((tick) => (
            <text key={tick.ms} x={LABEL_WIDTH + tick.x} y={tickY} fontSize={10} textAnchor="middle" fill="currentColor" opacity={0.7}>
              {tick.label}
            </text>
          ))}
          {layout.rows.map((row) => {
            const isActive = row.taskId === selectedTaskId;
            return (
              <g
                key={row.taskId}
                role={onSelect ? "button" : undefined}
                tabIndex={onSelect ? 0 : undefined}
                aria-label={`${row.label}, ${row.status}`}
                aria-current={isActive ? "true" : undefined}
                style={{ cursor: onSelect ? "pointer" : "default" }}
                onClick={onSelect ? () => onSelect(row.taskId) : undefined}
                onKeyDown={
                  onSelect
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelect(row.taskId);
                        }
                      }
                    : undefined
                }
              >
                <text class="cc-gantt-label" x={0} y={row.y + 18}>
                  {shortLabel(row.label)}
                  <title>{row.label}</title>
                </text>
                <rect class="cc-gantt-track" x={LABEL_WIDTH} y={row.y + 4} width={layout.width} height={ROW_H - 8} rx={3} />
                {row.isLegacyPreG02 ? (
                  <rect class="cc-gantt-seg-legacy" x={LABEL_WIDTH + row.x} y={row.y + 8} width={Math.max(2, row.width)} height={ROW_H - 16} rx={3} />
                ) : (
                  row.segments.map((seg, i) => (
                    <rect
                      key={`${seg.kind}-${i}`}
                      class={kindClass(seg.kind)}
                      x={LABEL_WIDTH + seg.x}
                      y={row.y + 8}
                      width={Math.max(seg.kind === "dependencyWait" ? 3 : 2, seg.width)}
                      height={ROW_H - 16}
                      rx={3}
                    >
                      <title>{`${seg.kind}: ${Math.round(seg.durationMs)} ms`}</title>
                    </rect>
                  ))
                )}
                {isActive ? (
                  <rect x={LABEL_WIDTH - 2} y={row.y + 2} width={layout.width + 4} height={ROW_H - 4} rx={5} fill="none" stroke="currentColor" strokeWidth={1.5} />
                ) : null}
              </g>
            );
          })}
          {layout.hasLegacyOverlapOnly ? (
            <text class="cc-gantt-overlap-note" x={LABEL_WIDTH} y={totalHeight - 4} textAnchor="start">
              Observed wall-clock overlap only — not causal dependency
            </text>
          ) : null}
        </svg>
      </div>
      <div class="cc-gantt-legend" aria-label="Gantt legend">
        <span><i class="cc-gantt-legend-swatch" style={{ background: "var(--cc-surface-2)", border: "1px solid var(--cc-text-muted)" }} />Queue wait</span>
        <span><i class="cc-gantt-legend-swatch" style={{ background: "transparent", border: "2px dashed var(--cc-warn)" }} />Dependency wait</span>
        <span><i class="cc-gantt-legend-swatch" style={{ background: "var(--cc-accent)" }} />Execution</span>
        <span class="cc-muted">queue/exec split not recorded on legacy rows</span>
      </div>
    </div>
  );
}
