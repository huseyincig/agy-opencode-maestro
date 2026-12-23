import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { createControlCenterStore } from "../src/control-center/ui/store.js";
import type { ControlCenterSnapshot } from "../src/control-center/snapshot/types.js";

const spec = (p: string): string => p;
const load = async (p: string): Promise<any> => import(spec(p));
const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
(globalThis as any).React = { createElement: h, Fragment: "div" };

let mergeLogEntries: any;
let States: any;

beforeAll(async () => {
  const liveTabs = await load("../src/control-center/ui/screens/TaskDetailLiveTabs.js");
  mergeLogEntries = liveTabs.mergeLogEntries;
  States = await load("../src/control-center/ui/components/States.js");
});

function snapshot(seq: number, taskId: string, extra: Record<string, unknown> = {}): ControlCenterSnapshot {
  return {
    seq,
    asOf: seq * 1000,
    tasks: [{ taskId }],
    taskSummaries: [],
    liveTasks: [],
    leases: [],
    instances: [],
    workspaces: [],
    attention: [],
    attentionItems: [],
    ...extra,
  } as unknown as ControlCenterSnapshot;
}

describe("R2B-1 SSE restart seq reset resilience", () => {
  it("accepts authoritative reloads / explicit resync but rejects stale non-authoritative snapshots", () => {
    const restart = createControlCenterStore();
    restart.setSnapshot(snapshot(500, "tsk_old"));
    expect(restart.getState().snapshot?.seq).toBe(500);

    // SSE `snapshot` after a server restart can drop seq (e.g. 500 -> 1).
    restart.setSnapshot(snapshot(1, "tsk_after_restart"), { authoritative: true });
    expect(restart.getState().snapshot?.seq).toBe(1);
    expect(restart.getState().snapshot?.tasks[0]?.taskId).toBe("tsk_after_restart");

    const stale = createControlCenterStore();
    stale.setSnapshot(snapshot(5, "tsk_new"));
    // Ordinary HTTP /api/snapshot out-of-order refetch must not go backwards.
    stale.setSnapshot(snapshot(4, "tsk_old"));
    expect(stale.getState().snapshot?.seq).toBe(5);
    expect(stale.getState().snapshot?.tasks[0]?.taskId).toBe("tsk_new");

    stale.setSnapshot(snapshot(2, "tsk_resync", { resync: true }));
    expect(stale.getState().snapshot?.seq).toBe(2);
  });

  it("marks full SSE snapshot events as authoritative while HTTP refetches stay plain", () => {
    const index = src("control-center/ui/index.tsx");
    expect(index).toMatch(/setSnapshot\(data,\s*\{\s*authoritative:\s*true\s*\}\)/);
    expect(index).toMatch(/apiFetch<ControlCenterSnapshot>\("\/api\/snapshot"\)/);
  });
});

describe("R2B-2 Logs backward pagination via prevCursor", () => {
  it("merges older pages ahead of current entries, deduplicated and chronological", () => {
    expect(typeof mergeLogEntries).toBe("function");
    const older = [
      { ts: "2026-01-01T00:00:02Z", type: "progress", summary: "second" },
      { ts: "2026-01-01T00:00:01Z", type: "start", summary: "first" },
    ];
    const current = [
      { ts: "2026-01-01T00:00:02Z", type: "progress", summary: "second" },
      { ts: "2026-01-01T00:00:03Z", type: "result", summary: "third" },
    ];
    const merged = mergeLogEntries(older, current);
    expect(merged.map((e: any) => e.summary)).toEqual(["first", "second", "third"]);
    expect(merged).toHaveLength(3);
  });

  it("stores prevCursor, requests older pages with it, and prepends instead of appending", () => {
    const live = src("control-center/ui/screens/TaskDetailLiveTabs.tsx");
    expect(live).toContain("prevCursor");
    expect(live).toContain("mergeLogEntries");
    expect(live).toMatch(/setPrevCursor\(data\.prevCursor/);
    expect(live).not.toMatch(/setCursor\(data\.nextCursor/);
    expect(live).not.toMatch(/\[\.\.\.prev,\s*\.\.\.\(data\.entries/);
    expect(live).toMatch(/Load older/);
  });
});

describe("R2B-3 Recovery leases do not resurrect from stale mount payload", () => {
  it("treats snapshot leases as authoritative and refreshes /api/leases per snapshot seq", () => {
    const recovery = src("control-center/ui/screens/Recovery.tsx");
    expect(recovery).not.toContain("applyLeasesFallback(snapshot, leasesPayload)");
    expect(recovery).toMatch(/applyLeasesFallback\(snapshot,\s*snapshot === null \? leasesPayload : null\)/);
    expect(recovery).toContain("setLeasesPayload(null)");
    expect(recovery).toContain("snapshot?.seq");
    expect(recovery).toMatch(/\[snapshotSeq\]/);
    expect(recovery).toContain("controller.abort()");
  });
});

describe("R2B-4 Overview doctor live refresh + TaskDetail failure retry", () => {
  it("Overview refreshes /api/doctor on snapshot.seq changes through the throttled refresher", () => {
    const overview = src("control-center/ui/screens/Overview.tsx");
    expect(overview).toContain("createThrottledRefresh");
    expect(overview).toContain("/api/doctor");
    expect(overview).toContain("snapshotSeq");
    expect(overview).toMatch(/\[snapshotSeq\]/);
    expect(overview).toContain("5000");
    expect(overview).toContain("new AbortController()");
    expect(overview).toContain("signal: controller.signal");
  });

  it("TaskDetail clears handled signature on failure, retries on snapshot seq, and surfaces background refresh retry", () => {
    const detail = src("control-center/ui/screens/TaskDetail.tsx");
    expect(detail).toContain("reloadNonce");
    expect(detail).toContain("setReloadNonce");
    expect(detail).toMatch(/props\.taskId,\s*signature,\s*reloadNonce,\s*props\.snapshot\?\.seq/);
    expect(detail).toContain("refreshWarning");
    expect(detail).toMatch(/onRetry=\{\(\) => setReloadNonce/);
    expect((detail.match(/handledSignatureRef\.current = undefined/g) ?? []).length).toBeGreaterThanOrEqual(2);
    const html = renderToString(h(States.ErrorBox, { title: "Task detail unavailable", detail: "timeout", onRetry: () => undefined }));
    expect(html).toContain("Retry");
  });
});
