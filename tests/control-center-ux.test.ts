import { describe, expect, it } from "vitest";
import {
  dayKey,
  dayLabel,
  formatAgo,
  formatClock,
  formatClockShort,
  formatDateTime,
  formatDuration,
  shortId,
  summaryLine,
} from "../src/control-center/ui/format.js";
import { buildHash, parseHash, scopeToParams, withScope } from "../src/control-center/ui/router.js";
import { focusGanttItems, groupTaskRows } from "../src/control-center/ui/viewmodel/tasks.js";
import type { TaskRow } from "../src/control-center/ui/viewmodel/tasks.js";
import { taskHref, taskMatchesScope } from "../src/control-center/ui/viewmodel/overview.js";
import type { SnapshotTaskSummary } from "../src/control-center/snapshot/types.js";

const MIN = 60_000;
const HOUR = 3_600_000;

function task(over: Partial<SnapshotTaskSummary> = {}): SnapshotTaskSummary {
  return {
    taskId: "tsk_a", workspaceId: "ws_1", instanceId: "inst_1", role: "coder", baseRole: "coder",
    status: "completed", modelUsed: "opencode-go/m#high", startedAt: 1_000, executionStartedAt: null,
    updatedAt: null, finishedAt: 2_000, durationMs: 1_000, queueMs: null, executionMs: null,
    dependencyWaitMs: null, toolCount: 1,
    tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
    costUsd: 0, turnGenerationLegacy: false, storageTier: "hot", verification: null,
    acceptance: "unobservable", filesChangedCount: 0, source: "persisted", ...over,
  } as SnapshotTaskSummary;
}

function row(over: Partial<TaskRow> = {}): TaskRow {
  return { taskId: "tsk_a", startedAt: 1_000, finishedAt: 2_000, updatedAt: null, instanceId: "inst_1", batchId: null, ...over } as TaskRow;
}

describe("local-time and duration formatting", () => {
  it("renders local clocks consistently with the Date local getters (never UTC)", () => {
    const ms = new Date(2026, 11, 13, 19, 5, 9).getTime(); // local 2026-12-13 19:05:09
    expect(formatClock(ms)).toBe("19:05:09");
    expect(formatClockShort(ms)).toBe("19:05");
    expect(dayKey(ms)).toBe("2026-12-13");
    expect(formatDateTime(ms)).toBe("2026-12-13 19:05");
  });

  it("labels today and yesterday relative to now", () => {
    const now = new Date(2026, 11, 13, 12, 0, 0).getTime();
    expect(dayLabel(new Date(2026, 11, 13, 1, 0, 0).getTime(), now)).toBe("Today · 2026-12-13");
    expect(dayLabel(new Date(2026, 11, 12, 23, 0, 0).getTime(), now)).toBe("Yesterday · 2026-12-12");
    expect(dayLabel(new Date(2026, 11, 1, 9, 0, 0).getTime(), now)).toBe("2026-12-01");
  });

  it("formats durations humanly and refuses to invent values", () => {
    expect(formatDuration(850)).toBe("850 ms");
    expect(formatDuration(12_000)).toBe("12s");
    expect(formatDuration(296_842)).toBe("4m 57s");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(-1)).toBe("—");
  });

  it("formats relative age, short ids and one-line summaries", () => {
    expect(formatAgo(1000, 1000 + 10_000)).toBe("just now");
    expect(formatAgo(0, 5 * MIN)).toBe("5m ago");
    expect(formatAgo(0, 3 * HOUR)).toBe("3h ago");
    expect(shortId("inst_abcdefghijklmnop")).toBe("inst…klmnop");
    expect(shortId("inst-a")).toBe("inst-a");
    expect(summaryLine("## Outcome\n\nImplemented the thing.")).toBe("Implemented the thing.");
    expect(summaryLine("## Only a heading")).toBe("Only a heading");
    expect(summaryLine("   \n\n")).toBeNull();
    expect(summaryLine("x".repeat(300), 20)?.length).toBe(20);
  });
});

describe("scope filters and cross-link routing", () => {
  it("round-trips every scope key through the hash", () => {
    const hash = buildHash({
      section: "tasks",
      scope: { ws: "w", instance: "i", range: "1h", q: "x y", role: "coder", model: "p/m", status: "failed", batch: "bat_1", skill: "s" },
    });
    const parsed = parseHash(hash);
    expect(parsed.scope).toEqual({ ws: "w", instance: "i", range: "1h", q: "x y", role: "coder", model: "p/m", status: "failed", batch: "bat_1", skill: "s" });
  });

  it("withScope drops empty values and scopeToParams is stable", () => {
    expect(withScope({ role: "coder", status: "failed" }, { status: "", model: "m" })).toEqual({ role: "coder", model: "m" });
    expect(scopeToParams({ status: "a", ws: "w" }).toString()).toBe("ws=w&status=a");
  });

  it("task links keep the filters so Back returns to the filtered list", () => {
    expect(taskHref("tsk_1", { role: "coder" })).toBe("#/tasks/tsk_1?role=coder");
  });

  it("filters by role, model (variant-insensitive), status groups, batch and skill", () => {
    const t = task({ batchId: "bat_1", skillsUsed: ["tdd"] });
    expect(taskMatchesScope(t, { role: "coder" }, null)).toBe(true);
    expect(taskMatchesScope(t, { role: "writer" }, null)).toBe(false);
    expect(taskMatchesScope(t, { model: "opencode-go/m" }, null)).toBe(true);
    expect(taskMatchesScope(t, { model: "opencode-go/m#high" }, null)).toBe(true);
    expect(taskMatchesScope(t, { model: "opencode-go/m#max" }, null)).toBe(false);
    expect(taskMatchesScope(t, { status: "completed" }, null)).toBe(true);
    expect(taskMatchesScope(task({ status: "timed_out" }), { status: "failed" }, null)).toBe(true);
    expect(taskMatchesScope(task({ status: "queued" }), { status: "active" }, null)).toBe(true);
    expect(taskMatchesScope(task({ status: "completed" }), { status: "active" }, null)).toBe(false);
    expect(taskMatchesScope(t, { batch: "bat_1" }, null)).toBe(true);
    expect(taskMatchesScope(t, { batch: "bat_2" }, null)).toBe(false);
    expect(taskMatchesScope(t, { skill: "tdd" }, null)).toBe(true);
    expect(taskMatchesScope(t, { skill: "other" }, null)).toBe(false);
  });
});

describe("grouping and Gantt focus", () => {
  const day1 = new Date(2026, 11, 12, 10, 0, 0).getTime();
  const day2 = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const rows = [
    row({ taskId: "n3", startedAt: day2 + 20 * MIN, finishedAt: day2 + 25 * MIN, instanceId: "inst_B", batchId: "bat_x" }),
    row({ taskId: "n2", startedAt: day2 + 10 * MIN, finishedAt: day2 + 15 * MIN, instanceId: "inst_B", batchId: null }),
    row({ taskId: "n1", startedAt: day1, finishedAt: day1 + 5 * MIN, instanceId: null, batchId: null }),
  ];

  it("groups by local day newest-first with a time span", () => {
    const groups = groupTaskRows(rows, "day", day2 + HOUR);
    expect(groups.map((g) => g.rows.map((r) => r.taskId))).toEqual([["n3", "n2"], ["n1"]]);
    expect(groups[0]?.label).toBe("Today · 2026-12-13");
    expect(groups[0]?.span).toBe("10:10–10:25");
  });

  it("groups by session and batch, sinking unknown buckets and exposing a filter patch", () => {
    const sessions = groupTaskRows(rows, "session", day2);
    expect(sessions.map((g) => g.key)).toEqual(["inst_B", ""]);
    expect(sessions[0]?.scopePatch).toEqual({ instance: "inst_B" });
    expect(sessions[1]?.scopePatch).toBeNull();
    const batches = groupTaskRows(rows, "batch", day2);
    expect(batches.map((g) => g.key)).toEqual(["bat_x", ""]);
    expect(batches[0]?.scopePatch).toEqual({ batch: "bat_x" });
  });

  const g = (taskId: string, startedAt: number, finishedAt?: number) =>
    ({ taskId, label: taskId, role: "coder", status: "completed", startedAt, ...(finishedAt ? { finishedAt } : {}), isLegacyPreG02: false });

  it("auto focus keeps only the latest work burst (30 min gap rule)", () => {
    const now = day2 + 5 * HOUR;
    const items = [
      g("old1", day1, day1 + 5 * MIN),
      g("old2", day1 + 10 * MIN, day1 + 20 * MIN),
      g("b1", day2, day2 + 10 * MIN),
      g("b2", day2 + 20 * MIN, day2 + 40 * MIN),
    ];
    expect(focusGanttItems(items, "auto", now).map((i) => i.taskId)).toEqual(["b1", "b2"]);
    expect(focusGanttItems(items, "all", now)).toHaveLength(4);
    expect(focusGanttItems(items, "1h", day2 + 45 * MIN).map((i) => i.taskId)).toEqual(["b1", "b2"]);
    expect(focusGanttItems(items, "1h", day2 + 5 * HOUR)).toEqual([]);
  });
});

describe("task detail payload normalization", () => {
  it("flattens the real nested /api/tasks/:id shape and merges lineage", async () => {
    const { normalizeTaskDetail } = await import("../src/control-center/ui/detail.js");
    const summary = { taskId: "tsk_1", role: "coder", baseRole: "coder", status: "completed", modelUsed: "p/m#high", startedAt: 5, batchId: null, summaryExcerpt: "Did the work." };
    const d = normalizeTaskDetail({
      taskId: "tsk_1", workspaceId: "ws_1", task: summary, summary, persisted: summary,
      lineage: { batchId: "bat_9", dependsOnTaskIds: ["tsk_0"], handoffFromTaskIds: [], previousSessionIds: [], rotationReason: null },
      attempts: [{ seq: 0, model: "p/m", status: "completed", durationMs: 5 }],
      tokens: { input: 1 }, tokenPresence: { reported: ["input"], omitted: [] }, verification: { ok: true }, sessionId: "ses_1",
    });
    expect(d.role).toBe("coder");
    expect(d.modelUsed).toBe("p/m#high");
    expect(d.batchId).toBe("bat_9");
    expect(d.dependsOnTaskIds).toEqual(["tsk_0"]);
    expect(d.attempts).toHaveLength(1);
    expect(d.sessionId).toBe("ses_1");
    expect(d.workspaceId).toBe("ws_1");
    expect(d.summaryExcerpt).toBe("Did the work.");
  });

  it("accepts a flat payload and tolerates garbage", async () => {
    const { normalizeTaskDetail } = await import("../src/control-center/ui/detail.js");
    expect(normalizeTaskDetail({ taskId: "t", role: "r", status: "failed" }).role).toBe("r");
    expect(normalizeTaskDetail(null).taskId).toBeUndefined();
  });
});
