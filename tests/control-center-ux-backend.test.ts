import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createMaestroServer } from "../src/mcp/server.js";
import { LiveStatusWriter } from "../src/live-status.js";
import { clearLiveCache, readLiveSnapshots } from "../src/control-center/readers/live-files.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { createControlCenterRouter } from "../src/control-center/router.js";
import { parseVerifierSummary, extractStructuredOutput } from "../src/structured.js";
import { summaryLine } from "../src/control-center/ui/format.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  clearLiveCache();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const fakeDaemon = {
  ensureEndpoint: async () => ({ url: "http://127.0.0.1:1", headers: {}, source: "env" as const }),
  probeHealth: async () => ({
    binary: null,
    version: "2.6.7",
    v2Compatible: true,
    endpoint: { url: "http://127.0.0.1:1", headers: {}, source: "env" as const },
  }),
  shutdown: async () => undefined,
};

class FakeRes {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  setHeader(k: string, v: string): this {
    this.headers[k.toLowerCase()] = v;
    return this;
  }
  write(text: string): boolean {
    this.chunks.push(String(text));
    this.headersSent = true;
    return true;
  }
  end(text?: string): this {
    if (text !== undefined) this.chunks.push(String(text));
    this.headersSent = true;
    this.writableEnded = true;
    return this;
  }
  text(): string {
    return this.chunks.join("");
  }
}

async function requestFeedbackDraft(deps: Record<string, unknown>): Promise<Record<string, any>> {
  const router = createControlCenterRouter(deps as never);
  const res = new FakeRes();
  await router(
    { method: "GET", url: "/api/feedback/draft", headers: {} } as never,
    res as never,
    { url: new URL("http://localhost/api/feedback/draft"), pathname: "/api/feedback/draft" } as never,
  );
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.text()) as Record<string, any>;
}

describe("Control Center backend UX defects", () => {
  it("registers an idle Maestro instance, stays silent in the statusline, and removes it on shutdown", async () => {
    const dataDir = makeTmp("aom-ux-live-");
    const { shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon as never });
    try {
      clearLiveCache();
      const now = Date.now();
      const snaps = readLiveSnapshots(dataDir, { nowMs: now });
      expect(snaps).toHaveLength(1);
      expect(snaps[0]).toMatchObject({ pid: process.pid, stale: false });
      expect(snaps[0]?.liveness).toMatch(/^alive/);
      expect(snaps[0]?.tasks).toEqual([]);

      const runsDir = path.join(dataDir, "runs");
      const files = fs.readdirSync(runsDir).filter((n) => /^live-.*\.json$/.test(n));
      expect(files).toHaveLength(1);
      const raw = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]!), "utf8")) as Record<string, any>;
      expect(raw).toMatchObject({ pid: process.pid, tasks: [], version: 1 });
      expect(typeof raw.updatedAt).toBe("number");
      expect(typeof raw.pidStartTime).toBe("string");

      const snap = buildSnapshot({ dataDir, leases: [], indexReader: [], nowMs: now });
      expect(snap.instances).toHaveLength(1);
      expect(snap.counts.instances).toBe(1);

      const statusOut = spawnSync(
        process.execPath,
        [path.resolve(import.meta.dirname, "..", "scripts", "statusline.mjs"), "--no-color", "--data-dir", dataDir],
        { input: JSON.stringify({ terminal_width: 140, cwd: dataDir }), encoding: "utf8", timeout: 5000 },
      );
      expect(statusOut.status).toBe(0);
      expect(statusOut.stdout).toBe("");
    } finally {
      await shutdown();
    }
    clearLiveCache();
    expect(readLiveSnapshots(dataDir, { nowMs: Date.now() })).toEqual([]);
  });

  it("refreshes presence heartbeat with workspaceRoots and removes the file on clear", async () => {
    const dataDir = makeTmp("aom-ux-heartbeat-");
    const root = makeTmp("aom-ux-root-");
    const writer = new LiveStatusWriter(dataDir, "presence-heartbeat");
    (writer as any).startPresence({ workspaceRoots: [root], intervalMs: 20 });
    try {
      const file = writer.getPath();
      const first = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
      expect(first.tasks).toEqual([]);
      expect(first.pid).toBe(process.pid);
      expect(first.workspaceRoots).toEqual([root]);
      const firstUpdated = first.updatedAt as number;
      await new Promise((r) => setTimeout(r, 60));
      const second = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
      expect(second.updatedAt).toBeGreaterThan(firstUpdated);
      expect(second.tasks).toEqual([]);
    } finally {
      writer.clear();
    }
    expect(fs.existsSync(writer.getPath())).toBe(false);
  });

  it("resolves feedback draft OpenCode version from deps, doctor reader, or native probe with fallback", async () => {
    const dataDir = makeTmp("aom-ux-feedback-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });

    const fromDoctor = await requestFeedbackDraft({
      dataDir,
      configReader: { getDoctorSnapshot: async () => ({ opencodeVersion: "2.6.7", version: "0.5.0" }) },
    });
    expect(fromDoctor.body).toContain("2.6.7");
    expect(fromDoctor.body).not.toContain("unknown");

    const fromDep = await requestFeedbackDraft({ dataDir, opencodeVersion: "2.9.1" });
    expect(fromDep.body).toContain("2.9.1");

    const fromNative = await requestFeedbackDraft({
      dataDir,
      nativeResolver: { probeHealth: async () => ({ version: "2.6.8", v2Compatible: true }) },
    });
    expect(fromNative.body).toContain("2.6.8");

    const unavailable = await requestFeedbackDraft({
      dataDir,
      configReader: { getDoctorSnapshot: async () => { throw new Error("down"); } },
      nativeResolver: { probeHealth: async () => { throw new Error("down"); } },
    });
    expect(unavailable.body).toContain("unknown");

    const started = Date.now();
    const timedOut = await requestFeedbackDraft({
      dataDir,
      configReader: { getDoctorSnapshot: () => new Promise(() => undefined) },
      nativeResolver: { probeHealth: async () => { throw new Error("down"); } },
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(timedOut.body).toContain("unknown");
  });

  it("does not let historical TDD RED prose override passing final verification", () => {
    const tddText = [
      "## Summary",
      "RED first: npx vitest run tests/tdd.test.ts — 7/7 failed before implementation.",
      "Implemented the fix in src/feature.ts.",
      "GREEN: npx vitest run tests/tdd.test.ts — 7/7 passed.",
      "npm run typecheck passed.",
    ].join("\n");
    const parsed = parseVerifierSummary(tddText);
    expect(parsed?.ok).toBe(true);
    expect(parsed?.passed).toBe(7);
    expect(parsed?.failed ?? 0).toBe(0);

    const passingCommands = [
      { command: "npx vitest run tests/tdd.test.ts", exitCode: 1 },
      { command: "npx vitest run tests/tdd.test.ts", exitCode: 0 },
      { command: "npm run typecheck", exitCode: 0 },
    ];
    const verified = extractStructuredOutput("coder", tddText, passingCommands);
    expect(verified?.verification?.ok).toBe(true);
    expect(verified?.verification?.intermediateFailures).toBeGreaterThan(0);

    const redOnly = extractStructuredOutput(
      "coder",
      "RED first: 7/7 failed before implementation.",
      passingCommands,
    );
    expect(redOnly?.verification?.ok).toBe(true);

    // Genuine final failures and non-zero final exits stay false.
    const genuineText = extractStructuredOutput("coder", "Tests 7 failed", [
      { command: "npm test", exitCode: 0 },
    ]);
    expect(genuineText?.verification?.ok).toBe(false);

    const trailingGenuine = extractStructuredOutput(
      "coder",
      "RED first: 7/7 failed before implementation.\nTests 2 failed",
      passingCommands,
    );
    expect(trailingGenuine?.verification?.ok).toBe(false);

    const failingExit = extractStructuredOutput("coder", tddText, [
      { command: "npx vitest run tests/tdd.test.ts", exitCode: 1 },
      { command: "npx vitest run tests/tdd.test.ts", exitCode: 0 },
      { command: "npm run lint", exitCode: 1 },
    ]);
    expect(failingExit?.verification?.ok).toBe(false);
  });

  it("produces clean prose summary titles without fences, markers, or raw emphasis", () => {
    expect(summaryLine("```json\n{\"ok\":true}\n```\nImplemented the fix.")).toBe("Implemented the fix.");
    expect(summaryLine("```ts\nexport const x = 1;\n```")).toBeNull();
    expect(summaryLine("json\n{\"ok\":true}\nImplemented the fix.")).toBe("Implemented the fix.");
    expect(summaryLine("bash\nImplemented the fix.")).toBe("Implemented the fix.");
    expect(summaryLine("ROUND 3 CLEAN — 0 verified security defects.**")).toBe(
      "ROUND 3 CLEAN — 0 verified security defects.",
    );
    expect(summaryLine("Not clean — 7 verified defects remain**")).toBe(
      "Not clean — 7 verified defects remain",
    );
    expect(summaryLine("**Not clean — 7 verified defects remain**")).toBe(
      "Not clean — 7 verified defects remain",
    );
    expect(summaryLine("- **Next step:** run tests")).toBe("Next step: run tests");
    expect(summaryLine("### `tsc --noEmit` passed")).toBe("tsc --noEmit passed");
    expect(summaryLine("## Outcome\n\nImplemented the thing.")).toBe("Implemented the thing.");
    expect(summaryLine("## Only a heading")).toBe("Only a heading");
  });

  it("only includes terminal failures in attention while they are within the last 24 hours", () => {
    const dataDir = makeTmp("aom-ux-attn-");
    const now = 10 * 24 * 60 * 60 * 1000;
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    const rec = (over: Record<string, unknown>) => ({
      role: "coder",
      baseRole: "coder",
      cwd: dataDir,
      lockRoot: dataDir,
      modelUsed: "mock/m1",
      startedAt: now - 1000,
      ...over,
    });
    const records = [
      rec({ taskId: "tsk_old_failed", status: "failed", startedAt: now - 6 * day, finishedAt: now - 6 * day, error: "old" }),
      rec({ taskId: "tsk_old_boundary", status: "failed", boundaryViolation: true, startedAt: now - 3 * day, finishedAt: now - 3 * day, error: "old boundary" }),
      rec({ taskId: "tsk_old_timeout", status: "timed_out", startedAt: now - 2 * day, finishedAt: now - 2 * day, error: "old timeout" }),
      rec({ taskId: "tsk_finished_old_updated_new", status: "failed", boundaryViolation: true, startedAt: now - 3 * day, finishedAt: now - 3 * day, updatedAt: now - 1000 }),
      rec({ taskId: "tsk_recent_failed", status: "failed", startedAt: now - 2 * hour, finishedAt: now - hour, error: "recent" }),
      rec({ taskId: "tsk_recent_boundary", status: "failed", boundaryViolation: true, startedAt: now - hour, finishedAt: now - 30 * minute, error: "recent boundary" }),
      rec({ taskId: "tsk_old_input", status: "needs_input", startedAt: now - 10 * day, updatedAt: now - 10 * day, pendingQuestion: "still waiting?" }),
      rec({ taskId: "tsk_old_recon", status: "failed", needsReconciliation: true, startedAt: now - 10 * day, finishedAt: now - 10 * day }),
    ];
    const snap = buildSnapshot({
      dataDir,
      indexReader: records,
      liveSnapshots: [],
      leases: [],
      nowMs: now,
      seq: 1,
    });
    expect(snap.tasks).toHaveLength(records.length);
    expect(snap.attention.map((a) => a.taskId)).toEqual([
      "tsk_old_input",
      "tsk_recent_boundary",
      "tsk_old_recon",
      "tsk_recent_failed",
    ]);
    expect(snap.attentionItems.map((a) => a.taskId)).toEqual(snap.attention.map((a) => a.taskId));
    const boundary = snap.attention.find((a) => a.taskId === "tsk_recent_boundary");
    expect(boundary?.kind).toBe("boundary_violation");
    expect(boundary?.at).toBe(now - 30 * minute);
    expect(snap.attention.find((a) => a.taskId === "tsk_old_boundary")).toBeUndefined();
    expect(snap.attention.find((a) => a.taskId === "tsk_old_timeout")).toBeUndefined();
    expect(snap.attention.find((a) => a.taskId === "tsk_finished_old_updated_new")).toBeUndefined();
    expect(snap.tasks.some((t) => t.taskId === "tsk_old_failed")).toBe(true);
  });
});
