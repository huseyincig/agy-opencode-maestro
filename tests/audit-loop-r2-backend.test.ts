import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeBatch } from "../src/batch.js";
import { isBlanketDiffExcludePattern } from "../src/config/resolve.js";
import { createBatchManifestTracker } from "../src/runner/batch-manifest.js";
import { createSnapshotWatcher } from "../src/control-center/snapshot/watcher.js";
import { readTaskLogPage } from "../src/control-center/readers/logs.js";
import { buildRedactedExportSnapshot } from "../src/control-center/export/json.js";
import { sanitizeApiMessage } from "../src/control-center/security/project.js";
import { sanitizeFeedbackText } from "../src/feedback.js";
import { OpenCodeGoQuotaRotator, type GoAccountUsage, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

class FakeRes extends EventEmitter {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  chunks: string[] = [];
  headers: Record<string, string> = {};
  setHeader(k: string, v: string): this { this.headers[k.toLowerCase()] = v; return this; }
  write(t: string): boolean { this.chunks.push(String(t)); this.headersSent = true; return true; }
  end(t?: string): this {
    if (t !== undefined) this.chunks.push(String(t));
    this.headersSent = true; this.writableEnded = true; return this;
  }
  text(): string { return this.chunks.join(""); }
  destroy(): this { this.writableEnded = true; return this; }
}

function minimalSnapshot(seq: number): any {
  return {
    seq, asOf: 1000, workspaces: [], instances: [], tasks: [], taskSummaries: [],
    batches: [], liveTasks: [], leases: [], attention: [], attentionItems: [],
    retentionStats: { hotCount: 0, coldCount: 0, totalRetained: 0, indexBytes: 0 },
    counts: { totalTasks: 0, liveTasks: 0, instances: 0, leases: 0, workspaces: 0, attention: 0, hotCount: 0, coldCount: 0 },
    sources: { indexAsOf: 1000, liveAsOf: null, leasesAsOf: 1000 },
  };
}

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
function makeUsage(): GoAccountUsage {
  const win = (percent: number) => ({ status: "ok", percent, resetsAt: "2026-12-30T00:00:00.000Z" });
  return { rolling: win(0), weekly: win(10), monthly: win(20) };
}
function makeCred(id: string, label: string, active: boolean, key: string): OpenCodeCredentialEntry {
  return { id, integrationID: "opencode", label, active, value: { type: "api", key } };
}

describe("Loop 2 R2A backend regressions", () => {
  it("R2A-1: fresh SSE connection without Last-Event-ID marks the initial snapshot resync", async () => {
    const dataDir = makeTmp("aom-r2a-sse-");
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "locks"), { recursive: true });
    const before = createSnapshotWatcher({ dataDir, buildFn: () => minimalSnapshot(500) });
    const beforeRes = new FakeRes();
    expect(await before.handleConnection(beforeRes as never)).toBe(true);
    await before.close();

    const after = createSnapshotWatcher({ dataDir, buildFn: () => minimalSnapshot(1) });
    const res = new FakeRes();
    try {
      expect(await after.handleConnection(res as never)).toBe(true);
      const match = res.text().match(/event: snapshot\nid: (\d+)\ndata: ([^\n]+)/);
      expect(match).toBeTruthy();
      expect(Number(match![1])).toBe(1);
      expect(JSON.parse(match![2]).resync).toBe(true);
    } finally {
      await after.close();
    }
  });

  it("R2A-2: batch deadline preserves the real launched taskId in result and manifest", async () => {
    const dataDir = makeTmp("aom-r2a-batch-data-");
    const workDir = makeTmp("aom-r2a-batch-work-");
    const hung = new Promise<TaskResult>(() => undefined);
    const fakeRunner = {
      state: { dataDir, instanceId: "inst_r2a" },
      runSync: async (_input: unknown, opts?: { onTaskLaunched?: (taskId: string) => void }) => {
        opts?.onTaskLaunched?.("tsk_real_hang");
        return hung;
      },
    };
    const batch = await executeBatch(fakeRunner as never, {
      tasks: [{ id: "hang", role: "explorer", prompt: "HANG", cwd: workDir }],
      timeoutMs: 80,
      failFast: false,
    });
    const result = batch.results.find((r) => r.batchItemId === "hang");
    expect(result?.status).toBe("timed_out");
    expect(result?.taskId).toBe("tsk_real_hang");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dataDir, "runs", "batches", `${batch.batchId}.json`), "utf8"),
    );
    expect(manifest.items.find((i: { itemId: string }) => i.itemId === "hang").taskId).toBe("tsk_real_hang");
  });

  it("R2A-2b: manifest tracker preserves a launched taskId on synthetic abort finish", async () => {
    const dataDir = makeTmp("aom-r2a-manifest-");
    const workDir = makeTmp("aom-r2a-manifest-work-");
    const tracker = createBatchManifestTracker({
      runner: { state: { dataDir, instanceId: "inst_r2a" } },
      batchId: "bat_r2a_launched",
      workspaceRoot: workDir,
      waves: [[{ batchItemId: "a", role: "explorer" }]],
      startedAt: Date.now(),
    });
    expect(tracker).not.toBeNull();
    tracker!.markStarted("a");
    (tracker as unknown as { markLaunched(itemId: string, taskId: string): void })
      .markLaunched("a", "tsk_real_a");
    tracker!.finish({ status: "cancelled", results: [] });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dataDir, "runs", "batches", "bat_r2a_launched.json"), "utf8"),
    );
    expect(manifest.items[0].taskId).toBe("tsk_real_a");
    expect(manifest.items[0].status).toBe("cancelled");
  });

  it("R2A-3: caller abort never aborts the shared usage fetch for another live caller", async () => {
    const cred = makeCred("c1", "A", true, "k1");
    const client = {
      listCredentials: async () => [cred],
      activateCredential: async () => undefined,
    };
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const startedP = new Promise<void>((r) => (started = r));
    let fetches = 0;
    let fetchSignal: AbortSignal | undefined;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async (_key, signal) => {
        fetches++;
        fetchSignal = signal;
        started();
        await gate;
        if (signal?.aborted) throw signal.reason ?? new Error("shared fetch aborted");
        return makeUsage();
      },
    });
    const ac = new AbortController();
    const pA = rotator.getAccountsSummary(client, ac.signal);
    await startedP;
    const pB = rotator.getAccountsSummary(client);
    ac.abort(new Error("caller A disconnected"));
    release();
    const [a, b] = await Promise.all([pA, pB]);
    expect(a[0]?.healthy).toBe(false);
    expect(b[0]?.healthy).toBe(true);
    expect(fetches).toBe(1);
    expect(fetchSignal?.aborted).toBe(false);
  });

  it("R2A-4: path/UNC redaction handles delimiter-prefixed paths while preserving URLs", () => {
    const inputs = [
      "Failed at **/home/alice/secret-project/notes",
      "error;/home/alice/secret-project/notes",
      "note,/home/alice/secret-project/notes",
      "home **~/secret-project and ~/other-secret",
      "share \\\\fileserver\\secret-share\\notes.txt",
    ];
    for (const input of inputs) {
      const cleaned = sanitizeFeedbackText(input);
      for (const leak of ["secret-project", "other-secret", "fileserver", "secret-share", "notes"]) {
        expect(cleaned, `${input} -> ${cleaned}`).not.toContain(leak);
      }
    }
    expect(sanitizeFeedbackText("see https://github.com/huseyincig/agy-opencode-maestro/issues/42")).toBe(
      "see https://github.com/huseyincig/agy-opencode-maestro/issues/42",
    );

    const exported = JSON.stringify(buildRedactedExportSnapshot({
      detail: "**/home/alice/secret-project/notes",
      other: "error;/home/alice/secret-project/notes",
      unc: "\\\\fileserver\\secret-share\\notes.txt",
      url: "https://example.com/docs/guide?q=1",
    }));
    for (const leak of ["secret-project", "fileserver", "secret-share", "notes.txt"]) {
      expect(exported).not.toContain(leak);
    }
    expect(exported).toContain("https://example.com/docs/guide?q=1");

    for (const input of [
      "**/home/alice/secret-project/notes",
      "error;/home/alice/secret-project/notes",
      "\\\\fileserver\\secret-share\\notes.txt",
    ]) {
      const msg = sanitizeApiMessage(input);
      for (const leak of ["secret-project", "fileserver", "secret-share", "notes.txt"]) {
        expect(msg, `${input} -> ${msg}`).not.toContain(leak);
      }
    }
    expect(sanitizeApiMessage("see https://example.com/docs/guide?q=1")).toBe("see https://example.com/docs/guide?q=1");
  });

  it("R2A-5: blanket diffExcludePaths wildcard-only patterns are rejected while specific ones remain allowed", () => {
    for (const pattern of ["**/*.*", "*.*", "**/*.??*", "./**/*.*", "**/*", "**/**", "**/*/**"]) {
      expect(isBlanketDiffExcludePattern(pattern), pattern).toBe(true);
    }
    for (const pattern of ["**/*.lock", "dist/**", "*.min.js", "vendor/**", "*/*"]) {
      expect(isBlanketDiffExcludePattern(pattern), pattern).toBe(false);
    }
  });

  it("R3-1: tail log pagination does not dead-end on an empty sparse-filter window (>256 KiB file)", () => {
    const dir = makeTmp("aom-r3-logs-");
    const runsDir = path.join(dir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const logPath = path.join(runsDir, "tsk_sparse_1.jsonl");
    const lines: string[] = [
      JSON.stringify({ ts: "2026-12-23T00:00:00Z", type: "tool_error", summary: "early error needle" }),
    ];
    // Pad > 300 KiB of non-matching progress lines after the early tool_error.
    const pad = "x".repeat(500);
    for (let i = 0; i < 650; i++) {
      lines.push(JSON.stringify({ ts: "2026-12-23T00:01:00Z", type: "progress", summary: `${i}:${pad}` }));
    }
    fs.writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");

    const page1 = readTaskLogPage(runsDir, "tsk_sparse_1", { tail: true, types: ["tool_error"], limit: 50 });
    expect(page1.entries).toEqual([]);
    expect(page1.prevCursor).not.toBeNull();
    expect(page1.truncated).toBe(true);

    // Walk backward using prevCursor until we find the early tool_error entry.
    let cursor = page1.prevCursor;
    let found = false;
    for (let step = 0; step < 5 && cursor; step++) {
      const next = readTaskLogPage(runsDir, "tsk_sparse_1", { tail: true, cursor, types: ["tool_error"], limit: 50 });
      if (next.entries.some((e) => e.summary === "early error needle")) {
        found = true;
        break;
      }
      cursor = next.prevCursor;
    }
    expect(found).toBe(true);
  });

  it("R3-2: watcher coalesced refresh drains a third refresh queued during the second build", async () => {
    const dir = makeTmp("aom-r3-watch-");
    let buildCount = 0;
    let release1!: () => void;
    let release2!: () => void;
    const p1 = new Promise<void>((r) => { release1 = r; });
    const p2 = new Promise<void>((r) => { release2 = r; });
    let start2!: () => void;
    const build2Started = new Promise<void>((r) => { start2 = r; });

    const watcher = createSnapshotWatcher({
      dataDir: dir,
      debounceMs: 1000,
      sweepMs: 60_000,
      heartbeatMs: 60_000,
      buildFn: async () => {
        const n = ++buildCount;
        if (n === 1) await p1;
        if (n === 2) { start2(); await p2; }
        return {
          seq: n,
          asOf: n * 1000,
          tasks: [{ taskId: `tsk_${n}`, status: "running" }],
          taskSummaries: [],
          liveTasks: [],
          leases: [],
          instances: [],
          workspaces: [],
          attention: [],
          counts: { total: 1, running: 1, queued: 0, waiting: 0, needsInput: 0, completed: 0, failed: 0, cancelled: 0, timedOut: 0 },
          retention: { hotCount: 1, coldCount: 0, maxRetainedRuns: 200, hotLimit: 50, prunedHistorical: false },
          degraded: { indexCorrupt: false, liveSkipped: 0, leasesSkipped: 0, warnings: [] },
          sources: { indexAsOf: 0, leasesAsOf: 0 },
        } as any;
      },
    });
    try {
      const r1 = watcher.refresh();
      // Queue refresh #2 during build #1
      const r2 = watcher.refresh();
      release1();
      await build2Started;
      // Queue refresh #3 during build #2 — must NOT be dropped!
      const r3 = watcher.refresh();
      release2();
      await Promise.all([r1, r2, r3]);
      expect(buildCount).toBe(3);
      expect(watcher.currentSnapshot()?.tasks).toEqual([{ taskId: "tsk_3", status: "running" }]);
    } finally {
      watcher.close();
    }
  });
});
