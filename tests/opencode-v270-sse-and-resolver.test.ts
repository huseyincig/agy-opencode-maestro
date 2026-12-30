import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { AOM_SSE_EVENT_TYPES, SseEventHub, type OpenCodeEvent } from "../src/opencode/events.js";
import { NativeSessionResolver } from "../src/control-center/native/resolve.js";
import { StandaloneRunner } from "../src/control-center/native/standalone.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";

const BARE_URL = "http://fixture.invalid/api/event";
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-v270-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sseResponse(type: string, keepOpen: boolean): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type })}\n\n`));
        if (!keepOpen) controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("SseEventHub server-side type filtering", () => {
  it("appends one types= param per configured event type and streams events", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return sseResponse("session.tool.durable", true);
    });
    const hub = new SseEventHub({ getUrl: () => BARE_URL, getHeaders: () => ({}), eventTypes: AOM_SSE_EVENT_TYPES });
    const seen: string[] = [];
    hub.subscribe((event) => seen.push(event.type));
    try {
      await vi.waitFor(() => expect(seen).toEqual(["session.tool.durable"]));
      const url = new URL(urls[0]!);
      expect(url.pathname).toBe("/api/event");
      expect(url.searchParams.getAll("types")).toEqual([...AOM_SSE_EVENT_TYPES]);
    } finally {
      hub.close();
    }
  });

  it.each([400, 422])("falls back to the bare URL on HTTP %i without backoff and stays unfiltered", async (status) => {
    const urls: string[] = [];
    let cancels = 0;
    let bareConnects = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (url !== BARE_URL) {
        const body = new ReadableStream<Uint8Array>({ cancel: () => void cancels++ });
        return new Response(body, { status });
      }
      // First bare stream ends so the hub has to reconnect.
      return sseResponse("session.idle", ++bareConnects > 1);
    });
    // Frozen timers prove the fallback does not wait on the reconnect backoff.
    vi.useFakeTimers();
    const hub = new SseEventHub({ getUrl: () => BARE_URL, getHeaders: () => ({}), eventTypes: ["session.idle"] });
    const seen: OpenCodeEvent[] = [];
    hub.subscribe((event) => seen.push(event));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(urls).toEqual([`${BARE_URL}?types=session.idle`, BARE_URL]);
      expect(cancels).toBe(1);
      expect(seen).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(urls.slice(2)).toEqual([BARE_URL]);
      expect(seen).toHaveLength(2);
    } finally {
      hub.close();
    }
  });
});

describe("session.tool.durable progress", () => {
  it("resets lastProgressAt for the stall watchdog", () => {
    let listener: ((event: OpenCodeEvent) => void) | undefined;
    const client = {
      subscribeEvents: (fn: (event: OpenCodeEvent) => void) => {
        listener = fn;
        return () => undefined;
      },
    } as unknown as OpenCodeClient;
    const managed = {
      taskId: "tsk_durable", lastProgressAt: 1, abortController: new AbortController(),
    } as unknown as ManagedTask;
    const tracker = subscribeTurnEvents({} as RunnerState, {
      client, managed, sessionId: "ses_durable", baseRole: "coder", execDir: "/tmp",
      waitAbort: new AbortController(), warnings: [],
    });
    try {
      const before = Date.now();
      listener!({ type: "session.tool.durable", data: { sessionID: "ses_durable", id: "c1" } });
      expect(managed.lastProgressAt).toBeGreaterThanOrEqual(before);
    } finally {
      tracker.cleanup();
    }
  });
});

describe("NativeSessionResolver v2.7.0", () => {
  function makeServiceEnv(): NodeJS.ProcessEnv {
    const home = makeTmpDir();
    const stateDir = path.join(home, "state", "opencode");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(stateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:41234", pid: process.pid, version: "2.7.0" }),
      { mode: 0o600 },
    );
    return { HOME: home, XDG_STATE_HOME: path.join(home, "state") };
  }

  it.each([
    ["v2.7.0", true],
    ["2.7.0", true],
    ["v1.9.0", false],
  ])("probeHealth() reports %s as v2Compatible=%s", async (version, compatible) => {
    const resolver = new NativeSessionResolver({
      dataDir: makeTmpDir(),
      env: makeServiceEnv(),
      platform: "linux",
      tier2Enabled: false,
      fetchFn: async () => ({ status: 200, text: async () => JSON.stringify({ version }) }),
    });
    expect(await resolver.probeHealth()).toEqual({ version, v2Compatible: compatible, source: "service" });
  });

  it("getGoAccountsSummary() never invokes the standalone runner when Tier-1 is unavailable", async () => {
    const standalone = new StandaloneRunner({ dataDir: makeTmpDir(), binary: "/nonexistent/opencode" });
    const run = vi.spyOn(standalone, "run");
    const resolver = new NativeSessionResolver({ dataDir: makeTmpDir(), tier1Enabled: false, standalone });
    expect(await resolver.getGoAccountsSummary()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});
