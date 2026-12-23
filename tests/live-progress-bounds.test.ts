import { describe, expect, it, vi } from "vitest";
import { SseEventHub, type OpenCodeEvent } from "../src/opencode/events.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { redactExcerpt } from "../src/security.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { extractShellOutput, recordToolCount } from "../src/runner/turn-helpers.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";

function makeSseStream(payload: string, keepOpen: boolean, onCancel?: () => void): Response {
  const bytes = new TextEncoder().encode(payload);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        if (!keepOpen) controller.close();
      },
      cancel() {
        onCancel?.();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("S4 live progress bounds and redaction", () => {
  it("redacts and clips a 1.5 MiB string without scanning the full payload", () => {
    const secret = `Authorization: Bearer ${"tok".repeat(20)}`;
    const huge = `${secret} ${"x".repeat(1_500_000)}`;
    const started = performance.now();
    let out = "";
    for (let i = 0; i < 20; i++) out = redactExcerpt(huge, 300);
    const elapsedMs = performance.now() - started;

    expect(out.length).toBeLessThanOrEqual(300);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("toktok");
    expect(elapsedMs).toBeLessThan(250);
  });

  it("redactExcerpt scans at least maxOut + 256 so a secret crossing maxOut/scan is fully redacted", () => {
    const secret = `sk-proj-${"a".repeat(40)}`;
    const prefix = `${"x".repeat(19)} `;
    const text = `${prefix}${secret}`;
    const out = redactExcerpt(text, 30, 10);
    expect(out).toBe(`${prefix}[REDACTED]`);
    expect(out).not.toContain("sk-proj");
  });

  it("counts duplicate tool starts once and does not inflate toolCounts for nameless starts", () => {
    const listeners: Array<(event: OpenCodeEvent) => void> = [];
    const client = {
      subscribeEvents: (fn: (event: OpenCodeEvent) => void) => {
        listeners.push(fn);
        return () => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    } as unknown as OpenCodeClient;
    const managed = {
      taskId: "tsk_dup_start",
      sessionId: "ses_dup_start",
      role: "coder",
      baseRole: "coder",
      cwd: "/tmp",
      status: "running",
      phase: "running",
      turnGeneration: 1,
      confirmedTouchedPaths: new Set<string>(),
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      toolCount: 0,
      recentBreadcrumbs: [],
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
    } as unknown as ManagedTask;
    const state = {
      runLogs: { append: () => undefined },
      liveStatus: { sync: () => undefined },
      tasks: new Map([[managed.taskId, managed]]),
    } as unknown as RunnerState;
    const tracker = subscribeTurnEvents(state, {
      client,
      managed,
      sessionId: "ses_dup_start",
      baseRole: "coder",
      execDir: "/tmp",
      waitAbort: new AbortController(),
      warnings: [],
    });
    const emit = (event: OpenCodeEvent) => {
      for (const listener of listeners) listener(event);
    };
    try {
      emit({ type: "session.tool.started", data: { sessionID: "ses_dup_start", id: "c1", tool: "read", input: {} } });
      emit({ type: "session.tool.called", data: { sessionID: "ses_dup_start", id: "c1", tool: "read", input: {} } });
      emit({ type: "session.tool.started", data: { sessionID: "ses_dup_start", id: "c2", tool: "shell", input: {} } });
      emit({ type: "session.tool.started", data: { sessionID: "ses_dup_start", input: {} } });
      expect(managed.toolCounts).toEqual({ read: 1, write: 0, shell: 1, other: 0 });
    } finally {
      tracker.cleanup();
    }
  });

  it("accepts a ~1.2 MiB session.tool.completed SSE frame cleanly", async () => {
    const output = "x".repeat(1_200_000);
    const frame = `data: ${JSON.stringify({
      type: "session.tool.completed",
      sessionID: "ses_s4",
      properties: { id: "call_1", tool: "shell", output },
    })}\n\n`;
    let fetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCount++;
        return makeSseStream(frame, false);
      }),
    );
    const hub = new SseEventHub({ getUrl: () => "http://fixture.invalid/api/event", getHeaders: () => ({}) });
    const events: OpenCodeEvent[] = [];
    const unsub = hub.subscribe((ev) => events.push(ev));
    try {
      await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 2500 });
      expect(fetchCount).toBeGreaterThanOrEqual(1);
      expect(events[0]?.type).toBe("session.tool.completed");
      const props = events[0]?.properties as { output?: string } | undefined;
      expect(props?.output).toHaveLength(1_200_000);
    } finally {
      unsub();
      hub.close();
      vi.unstubAllGlobals();
    }
  });

  it("still rejects SSE frames exceeding 4 MiB without delivering them", async () => {
    const oversized = `data: ${"x".repeat(4_300_000)}`;
    let fetchCount = 0;
    let cancels = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCount++;
        return makeSseStream(oversized, true, () => {
          cancels++;
        });
      }),
    );
    const hub = new SseEventHub({ getUrl: () => "http://fixture.invalid/api/event", getHeaders: () => ({}) });
    const events: OpenCodeEvent[] = [];
    const unsub = hub.subscribe((ev) => events.push(ev));
    try {
      await vi.waitFor(() => expect(fetchCount).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      expect(events).toEqual([]);
      expect(cancels).toBeGreaterThanOrEqual(1);
    } finally {
      unsub();
      hub.close();
      vi.unstubAllGlobals();
    }
  });

  it("recordToolCount lazily initializes and classifies tool names by bucket", () => {
    const task = {} as ManagedTask;
    for (const tool of ["read", "grep", "glob", "webfetch"]) recordToolCount(task, tool);
    for (const tool of ["edit", "write", "patch"]) recordToolCount(task, tool);
    for (const tool of ["shell", "bash"]) recordToolCount(task, tool);
    recordToolCount(task, "mcp__custom__action");

    expect(task.toolCounts).toEqual({ read: 4, write: 3, shell: 2, other: 1 });
    recordToolCount(task, "Read");
    expect(task.toolCounts).toEqual({ read: 5, write: 3, shell: 2, other: 1 });
  });

  it("extractShellOutput bounds huge multi-part and single outputs", () => {
    const parts = Array.from({ length: 40 }, () => ({ text: "y".repeat(50_000) }));
    const joined = extractShellOutput({ content: parts });
    expect(joined).toBeDefined();
    expect(joined!.length).toBeLessThanOrEqual(65_536);
    expect(joined!.startsWith("y".repeat(1000))).toBe(true);

    const single = extractShellOutput({ output: "z".repeat(1_500_000) });
    expect(single).toBeDefined();
    expect(single!.length).toBeLessThanOrEqual(65_536);

    expect(extractShellOutput({ content: [{ nope: 1 }] })).toBeUndefined();
  });
});
