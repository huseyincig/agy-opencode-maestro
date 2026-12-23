import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getLiveStatusPath, LiveStatusWriter, type LiveTaskLike } from "../src/live-status.js";
import { syncLiveStatus } from "../src/runner/task-store.js";
import { readLiveSnapshots } from "../src/control-center/readers/live-files.js";
import { buildSnapshot } from "../src/control-center/snapshot/build.js";
import { createConfigAndDoctorReader } from "../src/control-center/readers/config.js";
import { NativeSessionResolver } from "../src/control-center/native/resolve.js";
import { normalizeTaskDetail } from "../src/control-center/ui/detail.js";
import { formatShortDate, formatTokens, formatToolMix } from "../src/control-center/ui/format.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeServiceEnv(): NodeJS.ProcessEnv {
  const root = makeTmp("cc-go-svc-");
  const stateDir = path.join(root, "state");
  const svcDir = path.join(stateDir, "opencode");
  fs.mkdirSync(svcDir, { recursive: true });
  const filePath = path.join(svcDir, "service.json");
  fs.writeFileSync(filePath, JSON.stringify({ url: "http://127.0.0.1:4096/", pid: 4242, version: "2.5.1" }), { mode: 0o600 });
  fs.chmodSync(svcDir, 0o700); fs.chmodSync(filePath, 0o600);
  return { XDG_STATE_HOME: stateDir, HOME: root } as NodeJS.ProcessEnv;
}

const SECRET = "sk-live-" + "a".repeat(24);

function baseLiveTask(over: Partial<LiveTaskLike> = {}): LiveTaskLike {
  const now = Date.now();
  return {
    taskId: "tsk_live",
    role: "coder",
    baseRole: "coder",
    modelUsed: "mock/m1",
    status: "running",
    phase: "running",
    startedAt: now - 1000,
    lastEventAt: now,
    toolCount: 4,
    cwd: "/ws",
    ...over,
  };
}

describe("live activity telemetry bridge", () => {
  it("writes bounded, redacted activity fields through LiveStatusWriter", () => {
    const dataDir = makeTmp("cc-cockpit-live-");
    const writer = new LiveStatusWriter(dataDir, "inst-activity");
    const touched = [
      "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts",
      "src/f.ts", "src/g.ts", "src/h.ts", "src/i.ts",
      `/etc/${SECRET}.ts`, "../escape.ts", `src/${SECRET}.ts`,
    ];
    writer.sync([
      baseLiveTask({
        lastTool: "edit",
        toolCounts: { read: 12, write: 2, shell: 1, other: 3 },
        touchedFiles: touched,
        lastBreadcrumb: `${SECRET} ${"x".repeat(200)}`,
      }),
    ], { immediate: true });

    const persisted = JSON.parse(fs.readFileSync(writer.getPath(), "utf8"));
    const task = persisted.tasks[0];
    expect(task.lastTool).toBe("edit");
    expect(task.toolCounts).toEqual({ read: 12, write: 2, shell: 1, other: 3 });
    expect(task.touchedFiles).toHaveLength(8);
    expect(task.touchedFiles).toEqual(touched.slice(0, 8));
    expect(task.touchedCount).toBe(10);
    expect(task.lastBreadcrumb.length).toBeLessThanOrEqual(120);
    expect(task.lastBreadcrumb).not.toContain(SECRET);
    expect(task.lastBreadcrumb).toContain("[REDACTED]");
  });

  it("derives lastBreadcrumb from recentBreadcrumbs and omits empty telemetry", () => {
    const dataDir = makeTmp("cc-cockpit-crumb-");
    const writer = new LiveStatusWriter(dataDir, "inst-crumb");
    writer.sync([
      baseLiveTask({
        taskId: "tsk_a",
        recentBreadcrumbs: ["read src/a.ts", `edit ${SECRET}.ts`],
      }),
      baseLiveTask({
        taskId: "tsk_b",
        toolCounts: { read: 0, write: 0, shell: 0, other: 0 },
        touchedFiles: ["/abs.ts", "../escape.ts"],
        lastBreadcrumb: "   ",
      }),
    ], { immediate: true });
    const tasks = JSON.parse(fs.readFileSync(writer.getPath(), "utf8")).tasks;
    const a = tasks.find((t: { taskId: string }) => t.taskId === "tsk_a");
    const b = tasks.find((t: { taskId: string }) => t.taskId === "tsk_b");
    expect(a.lastBreadcrumb).toContain("[REDACTED]");
    expect(a.lastBreadcrumb).not.toContain(SECRET);
    expect(a.lastBreadcrumb.length).toBeLessThanOrEqual(120);
    expect(b.toolCounts).toBeUndefined();
    expect(b.touchedFiles).toBeUndefined();
    expect(b.touchedCount).toBeUndefined();
    expect(b.lastBreadcrumb).toBeUndefined();
  });

  it("syncLiveStatus projects ManagedTask activity into the writer", () => {
    const dataDir = makeTmp("cc-cockpit-sync-");
    const writer = new LiveStatusWriter(dataDir, "inst-sync");
    const now = Date.now();
    const touched = new Set([
      "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts",
      "src/e.ts", "src/f.ts", "src/g.ts", "src/h.ts", "src/i.ts",
    ]);
    const state = {
      liveStatus: writer,
      tasks: new Map([
        ["tsk_run", {
          taskId: "tsk_run", role: "coder", baseRole: "coder", modelUsed: "mock/m1",
          status: "running", phase: "running", startedAt: now - 1000, execStartedAt: now - 900,
          lastEventAt: now, toolCount: 5, lastTool: "write",
          toolCounts: { read: 2, write: 3, shell: 0, other: 0 },
          confirmedTouchedPaths: touched,
          recentBreadcrumbs: ["read src/a.ts", `write src/${SECRET}.ts`],
          cwd: "/ws",
        }],
        ["tsk_done", {
          taskId: "tsk_done", role: "coder", baseRole: "coder", modelUsed: "mock/m1",
          status: "completed", phase: "completed", startedAt: now - 3000, lastEventAt: now,
          toolCount: 1, confirmedTouchedPaths: new Set(["src/z.ts"]), recentBreadcrumbs: [],
          cwd: "/ws",
        }],
      ]),
    };
    syncLiveStatus(state as never, { immediate: true });
    const tasks = JSON.parse(fs.readFileSync(writer.getPath(), "utf8")).tasks;
    expect(tasks).toHaveLength(1);
    const t = tasks[0];
    expect(t.lastTool).toBe("write");
    expect(t.toolCounts).toEqual({ read: 2, write: 3, shell: 0, other: 0 });
    expect(t.touchedFiles).toHaveLength(8);
    expect(t.touchedCount).toBe(9);
    expect(t.lastBreadcrumb).toContain("[REDACTED]");
    expect(t.lastBreadcrumb).not.toContain(SECRET);
    expect(t.lastBreadcrumb.length).toBeLessThanOrEqual(120);
  });
});

describe("live reader and snapshot projection", () => {
  it("stays backward-compatible with older live JSON files that omit new fields", () => {
    const dataDir = makeTmp("cc-cockpit-old-");
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, "runs", "live-old.json"), JSON.stringify({
      instanceId: "old", pid: process.pid, updatedAt: now,
      tasks: [{
        taskId: "tsk_old", role: "explorer", baseRole: "explorer", modelUsed: "mock/m1",
        status: "running", phase: "running", startedAt: now - 1000, lastEventAt: now,
        toolCount: 2, lastTool: "read", cwd: "/ws",
      }],
    }));
    const snaps = readLiveSnapshots(dataDir, { nowMs: now });
    const task = snaps[0]?.tasks[0];
    expect(task?.taskId).toBe("tsk_old");
    expect(task?.toolCounts).toBeUndefined();
    expect(task?.touchedFiles).toBeUndefined();
    expect(task?.touchedCount).toBeUndefined();
    expect(task?.lastBreadcrumb).toBeUndefined();

    const snap = buildSnapshot({ dataDir, indexReader: [], liveSnapshots: snaps, leases: [], nowMs: now });
    const live = snap.liveTasks[0];
    expect(live?.taskId).toBe("tsk_old");
    expect(live?.toolCounts).toBeUndefined();
    expect(live?.touchedFiles).toBeUndefined();
    expect(live?.touchedCount).toBeUndefined();
    expect(live?.lastBreadcrumb).toBeUndefined();
  });

  it("sanitizes and bounds untrusted live activity in reader and snapshot", () => {
    const dataDir = makeTmp("cc-cockpit-bad-");
    const now = Date.now();
    const touching = [
      "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts",
      "src/e.ts", "src/f.ts", "src/g.ts", "src/h.ts", "src/i.ts",
      "/etc/passwd", "C:\\Windows\\win.ini", "../escape.ts",
      `src/${SECRET}.ts`, "", 42,
    ];
    fs.writeFileSync(path.join(dataDir, "runs", "live-bad.json"), JSON.stringify({
      instanceId: "bad", pid: process.pid, updatedAt: now,
      tasks: [{
        taskId: "tsk_bad", role: "coder", baseRole: "coder", modelUsed: "mock/m1",
        status: "running", phase: "running", startedAt: now - 1000, lastEventAt: now,
        toolCount: 3,
        toolCounts: { read: 7, write: -2, shell: "many", other: 1 },
        touchedFiles: touching,
        touchedCount: -9,
        lastBreadcrumb: `${SECRET} ${"y".repeat(200)}`,
        cwd: "/ws",
      }],
    }));
    const snaps = readLiveSnapshots(dataDir, { nowMs: now });
    const task = snaps[0]?.tasks[0];
    expect(task?.toolCounts).toEqual({ read: 7, write: 0, shell: 0, other: 1 });
    expect(task?.touchedFiles).toHaveLength(8);
    expect(task?.touchedFiles?.every((p) => !p.startsWith("/") && !p.includes(".."))).toBe(true);
    expect(task?.touchedFiles?.some((p) => p.includes(SECRET))).toBe(false);
    expect(task?.touchedCount).toBe(10);
    expect(task?.lastBreadcrumb?.length).toBeLessThanOrEqual(120);
    expect(task?.lastBreadcrumb).not.toContain(SECRET);

    const directSnap = buildSnapshot({
      dataDir, indexReader: [], leases: [], nowMs: now,
      liveSnapshots: [{
        instanceId: "raw", pid: process.pid, pidStartTime: null, pidReuse: "unknown",
        alive: true, liveness: "alive", stale: false, updatedAt: now, ageMs: 0, runtime: null,
        tasks: [{
          taskId: "tsk_raw", role: "coder", baseRole: "coder", modelUsed: "mock/m1",
          status: "running", phase: "running", startedAt: now - 1000, lastEventAt: now,
          toolCount: 1, cwd: "/ws", stale: false,
          toolCounts: { read: 4, write: 1, shell: 0, other: 0 },
          touchedFiles: touching,
          touchedCount: 13,
          lastBreadcrumb: `${SECRET} ${"z".repeat(200)}`,
        }] as never,
      }],
    });
    const live = directSnap.liveTasks[0];
    expect(live?.toolCounts).toEqual({ read: 4, write: 1, shell: 0, other: 0 });
    expect(live?.touchedFiles).toHaveLength(8);
    expect(live?.touchedFiles?.every((p) => !p.startsWith("/") && !p.includes(".."))).toBe(true);
    expect(live?.touchedCount).toBe(13);
    expect(live?.lastBreadcrumb?.length).toBeLessThanOrEqual(120);
    expect(live?.lastBreadcrumb).not.toContain(SECRET);
  });
});

describe("safe config summary parity", () => {
  it("exposes effective global limits without leaking raw role instructions", () => {
    const dataDir = makeTmp("cc-cockpit-config-");
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({
      global: {
        batchDefaultTimeoutMs: 45_000,
        diffMaxChars: 8_000,
        stallThresholdMs: 30_000,
        maxConcurrency: 3,
        maxRetainedRuns: 42,
      },
      roles: { explorer: { instructions: "RAW-ROLE-SECRET-INSTRUCTIONS", model: "mock/m1" } },
      customRoles: {
        secretive: {
          extends: "coder", model: "mock/m1", description: "custom safe summary",
          instructions: "RAW-CUSTOM-SECRET-INSTRUCTIONS",
        },
      },
    }));
    const reader = createConfigAndDoctorReader({ dataDir });
    const cfg = reader.getSafeConfigSnapshot();
    expect(cfg.globalSettings).toMatchObject({
      batchDefaultTimeoutMs: 45_000,
      diffMaxChars: 8_000,
      stallThresholdMs: 30_000,
      maxConcurrency: 3,
      maxRetainedRuns: 42,
    });
    expect(cfg.global).toMatchObject(cfg.globalSettings);
    const serialized = JSON.stringify(cfg);
    expect(serialized).not.toContain("RAW-ROLE-SECRET-INSTRUCTIONS");
    expect(serialized).not.toContain("RAW-CUSTOM-SECRET-INSTRUCTIONS");
    expect(cfg.customRoles.some((r) => r.role === "secretive" && r.hasInstructions)).toBe(true);
  });
});

describe("native Go account summaries and doctor refresh", () => {
  it("fetches safe Go usage windows, caches, and refreshes on clearCache", async () => {
    const env = makeServiceEnv();
    const key = "sk-go-" + "k".repeat(20);
    let credentialReads = 0;
    let usageCalls = 0;
    const creds = [{ id: "go_1", integrationID: "opencode", label: "primary", active: true, value: { key } }];
    const fetchFn = async (url: string) => {
      if (url.endsWith("/api/info")) return { status: 200, text: async () => JSON.stringify({ data: { version: "2.5.1" } }) };
      if (url.endsWith("/api/credential")) {
        credentialReads++;
        return { status: 200, text: async () => JSON.stringify({ data: creds }) };
      }
      return { status: 404, text: async () => "{}" };
    };
    let now = 1_000_000;
    const resolver = new NativeSessionResolver({
      dataDir: makeTmp("cc-go-full-"), env, fetchFn, tier2Enabled: false, now: () => now,
      goUsageFetch: async (apiKey) => {
        usageCalls++;
        expect(apiKey).toBe(key);
        return {
          rolling: { status: "ok", percent: 12, resetsAt: "2026-12-23T15:00:00.000Z" },
          weekly: { status: "ok", percent: 34, resetsAt: "2026-12-28T00:00:00.000Z" },
          monthly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
        };
      },
    });
    const first = await resolver.getGoAccountsSummary();
    expect(first).toEqual([{
      id: "go_1", label: "primary", active: true, healthy: false, bottleneckPercent: 100,
      rolling: { status: "ok", percent: 12, resetsAt: "2026-12-23T15:00:00.000Z" },
      weekly: { status: "ok", percent: 34, resetsAt: "2026-12-28T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
      rateLimitedUntil: "2099-01-01T00:00:00.000Z",
    }]);
    expect(JSON.stringify(first)).not.toContain(key);
    for (const field of ["value", "key", "apiKey"]) expect(first[0]).not.toHaveProperty(field);
    await resolver.getGoAccountsSummary();
    expect([credentialReads, usageCalls]).toEqual([1, 1]);
    resolver.clearCache();
    await resolver.getGoAccountsSummary();
    expect(credentialReads).toBe(2);
    expect(usageCalls).toBe(2);
    now += 60_001;
    await resolver.getGoAccountsSummary();
    expect(usageCalls).toBe(3);
  });

  it("returns unavailable windows for restricted keys and [] for non-Go credentials", async () => {
    const env = makeServiceEnv();
    const restrictedKey = "sk-go-" + "r".repeat(20);
    let currentCreds: unknown[] = [];
    const fetchFn = async (url: string) => {
      if (url.endsWith("/api/info")) return { status: 200, text: async () => JSON.stringify({ data: { version: "2.5.1" } }) };
      if (url.endsWith("/api/credential")) return { status: 200, text: async () => JSON.stringify({ data: currentCreds }) };
      return { status: 404, text: async () => "{}" };
    };
    const resolver = new NativeSessionResolver({
      dataDir: makeTmp("cc-go-restricted-"), env, fetchFn, tier2Enabled: false,
      goUsageFetch: async () => { throw new Error("OpenCode Go usage API returned HTTP 403"); },
    });
    currentCreds = [{ id: "go_r", integrationID: "opencode", label: "restricted", active: true, value: { apiKey: restrictedKey } }];
    const restricted = await resolver.getGoAccountsSummary();
    expect(restricted).toEqual([{ id: "go_r", label: "restricted", active: true, healthy: false, bottleneckPercent: null }]);
    expect(JSON.stringify(restricted)).not.toContain(restrictedKey);
    resolver.clearCache();
    currentCreds = [{ id: "other_1", integrationID: "anthropic", label: "non-go", active: true, value: { key: "sk-other" } }];
    expect(await resolver.getGoAccountsSummary()).toEqual([]);
  });

  it("preserves Go usage windows through /api/doctor without leaking secrets and clears cache on refresh", async () => {
    const dataDir = makeTmp("cc-doctor-go-");
    let now = 1_000_000;
    let cleared = 0;
    const secret = "sk-doctor-" + "q".repeat(20);
    const accounts = [{
      id: "go_1", label: "primary", active: true, healthy: true, bottleneckPercent: 27,
      rolling: { status: "ok", percent: 27, resetsAt: "2026-12-23T15:00:00.000Z" },
      weekly: { status: "ok", percent: 12, resetsAt: "2026-12-28T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
      rateLimitedUntil: "2099-01-01T00:00:00.000Z",
      key: secret, apiKey: secret, value: { key: secret }, token: secret, secret,
    }];
    const resolver = {
      listModels: async () => [{ id: "mock/m1" }],
      getGoAccountsSummary: async () => accounts,
      clearCache: () => { cleared++; },
    };
    const reader = createConfigAndDoctorReader({ dataDir, resolver: resolver as never, now: () => now });
    const doc = await reader.getDoctorSnapshot();
    const acct = doc.opencodeGoAccounts[0];
    expect(acct).toMatchObject({
      rolling: { status: "ok", percent: 27, resetsAt: "2026-12-23T15:00:00.000Z" },
      weekly: { status: "ok", percent: 12, resetsAt: "2026-12-28T00:00:00.000Z" },
      monthly: { status: "rate-limited", percent: 100, resetsAt: "2099-01-01T00:00:00.000Z" },
      rateLimitedUntil: "2099-01-01T00:00:00.000Z",
    });
    expect(JSON.stringify(doc)).not.toContain(secret);
    for (const field of ["key", "apiKey", "value", "token", "secret"]) expect(acct).not.toHaveProperty(field);
    now += 31_000;
    await reader.getDoctorSnapshot({ refresh: true });
    expect(cleared).toBe(1);
  });
});

describe("snapshot token presence null-masking", () => {
  it("null-masks tokens.total when tokenPresence is present and all token fields are omitted", () => {
    const dataDir = makeTmp("cc-tokens-");
    const snap = buildSnapshot({
      dataDir, leases: [], liveSnapshots: [], nowMs: 5_000,
      indexReader: [
        {
          taskId: "tsk_omitted", role: "coder", status: "completed", startedAt: 1, updatedAt: 2,
          tokens: { total: 0 },
          tokenPresence: { reported: [], omitted: ["input", "output", "reasoning", "cacheRead", "cacheWrite"] },
        },
        {
          taskId: "tsk_zero", role: "coder", status: "completed", startedAt: 1, updatedAt: 1,
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      ],
    });
    const omitted = snap.tasks.find((t) => t.taskId === "tsk_omitted");
    expect(omitted?.tokens).toEqual({ input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null });
    expect(snap.tasks.find((t) => t.taskId === "tsk_zero")?.tokens?.total).toBe(0);
  });
});

describe("TaskDetail normalization and cockpit formatters", () => {
  it("normalizes persisted summary, verification, tokens, cost and live activity fields", () => {
    const summary = {
      taskId: "tsk_detail", role: "coder", baseRole: "coder", status: "completed",
      modelUsed: "mock/m1", startedAt: 5, error: "boom", errorCategory: "provider_error",
      filesChanged: ["src/a.ts", "src/b.ts"], costUsd: 0, costProvenance: "measured",
      warnings: ["first warning", 42],
    };
    const detail = normalizeTaskDetail({
      taskId: "tsk_detail", workspaceId: "ws_1", task: summary, summary, persisted: summary,
      tokens: { input: 1200, output: 0, reasoning: 0, cacheRead: null, cacheWrite: "bad" },
      tokenPresence: { reported: ["input", "output"], omitted: ["cacheRead"] },
      verification: {
        ok: true, commands: ["npm test"], failedTests: ["suite x"],
        verifiedByToolEvents: true,
      },
      lineage: { batchId: "bat_1", dependsOnTaskIds: ["tsk_0"] },
      liveTask: {
        status: "completed", phase: "completed", lastTool: "write",
        toolCounts: { read: 3, write: 2, shell: 1, other: 0 },
        touchedFiles: ["src/a.ts", "src/b.ts"], touchedCount: 2,
        lastBreadcrumb: "write src/b.ts", reasoningChars: 500, outputChars: 100,
      },
    });
    expect(detail.error).toBe("boom");
    expect(detail.errorCategory).toBe("provider_error");
    expect(detail.filesChanged).toEqual(["src/a.ts", "src/b.ts"]);
    expect(detail.filesChangedCount).toBe(2);
    expect(detail.verification).toEqual({
      ok: true, commands: ["npm test"], failedTests: ["suite x"], verifiedByToolEvents: true,
    });
    expect(detail.warnings).toEqual(["first warning"]);
    expect(detail.tokens).toMatchObject({ input: 1200, output: 0, reasoning: 0, cacheRead: null, cacheWrite: null });
    expect(detail.tokenPresence).toEqual({ reported: ["input", "output"], omitted: ["cacheRead"] });
    expect(detail.costUsd).toBe(0);
    expect(detail.costProvenance).toBe("measured");
    expect(detail.lastTool).toBe("write");
    expect(detail.toolCounts).toEqual({ read: 3, write: 2, shell: 1, other: 0 });
    expect(detail.touchedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(detail.touchedCount).toBe(2);
    expect(detail.lastBreadcrumb).toBe("write src/b.ts");
    expect(detail.liveStatus).toBe("completed");
    expect(detail.livePhase).toBe("completed");
  });

  it("normalizes flat payloads without inventing missing cost or token zeros", () => {
    const detail = normalizeTaskDetail({
      taskId: "t", role: "r", status: "failed",
      filesChanged: ["src/only.ts"], verification: { ok: false },
      tokens: null, costUsd: Number.NaN,
    });
    expect(detail.filesChanged).toEqual(["src/only.ts"]);
    expect(detail.filesChangedCount).toBe(1);
    expect(detail.verification).toEqual({ ok: false });
    expect(detail.tokens).toBeNull();
    expect(detail.costUsd).toBeNull();
    expect(normalizeTaskDetail(null).taskId).toBeUndefined();
  });

  it("formats tokens compactly while preserving honest missing and zero semantics", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(820)).toBe("820");
    expect(formatTokens(42_500)).toBe("42.5k");
    expect(formatTokens(1_400_000)).toBe("1.4M");
    expect(formatTokens(1_000)).toBe("1k");
    expect(formatTokens(999_950)).toBe("1M");
    expect(formatTokens(999_999_999)).toBe("1B");
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(Number.NaN)).toBe("—");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("formats tool mix breakdowns and refuses missing/all-zero inputs", () => {
    expect(formatToolMix({ read: 12, write: 2, shell: 1, other: 0 })).toBe("12r · 2w · 1sh");
    expect(formatToolMix({ read: 0, write: 0, shell: 0, other: 4 })).toBe("4o");
    expect(formatToolMix({ read: 0, write: 0, shell: 0, other: 0 })).toBeNull();
    expect(formatToolMix(null)).toBeNull();
    expect(formatToolMix(undefined)).toBeNull();
  });

  it("formats short local dates from ISO strings and epoch ms", () => {
    expect(formatShortDate("2026-01-08")).toBe("8 Jan");
    expect(formatShortDate(new Date(2026, 11, 23, 14, 54).getTime())).toBe("23 Dec 14:54");
    expect(formatShortDate(new Date(2026, 0, 8, 0, 0).getTime())).toBe("8 Jan");
    expect(formatShortDate(null)).toBe("—");
    expect(formatShortDate(undefined)).toBe("—");
    expect(formatShortDate("")).toBe("—");
    expect(formatShortDate("not-a-date")).toBe("—");
    expect(formatShortDate("2026-13-40")).toBe("—");
    expect(formatShortDate("2026")).toBe("—");
    expect(formatShortDate(String(new Date(2026, 11, 23, 14, 54).getTime()))).toBe("23 Dec 14:54");
  });
});
