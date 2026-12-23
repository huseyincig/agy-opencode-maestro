import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyRoleConfigPatch, ensureUserConfigFile, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager, validateWriteScope } from "../src/locks.js";
import {
  acquireCrossProcessWriteLease,
  acquireSharedWriteOwnership,
  readActiveWriteLeases,
} from "../src/lock-leases.js";
import { LiveStatusWriter } from "../src/live-status.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { OpenCodeGoQuotaRotator, type GoAccountUsage, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import { verifyAndActivateGoCredential, withGoRotationLock } from "../src/opencode/go-quota-helpers.js";
import { normalizeModel } from "../src/opencode/process-helpers.js";
import { getProcessStartIdentity, isPidRunning } from "../src/opencode/process.js";
import { analyzeTaskRouting } from "../src/router.js";
import { enforceIndexByteBudget } from "../src/run-log-compact.js";
import { acquireIndexLock, CURRENT_PROCESS_START_TIME } from "../src/run-log-lock.js";
import { releaseIndexLock, type PersistedTaskRecord } from "../src/run-log-lock.js";
import { ControlCenterLauncher } from "../src/control-center-launcher.js";
import type { ModelInfo } from "../src/types.js";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const POSIX = process.platform !== "win32";
const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}
function makeUsage(rollingPct: number, weeklyPct: number, monthlyPct: number, resetIso: string | null = "2026-12-20T00:00:00.000Z"): GoAccountUsage {
  const win = (pct: number) => ({ status: pct >= 100 ? "rate-limited" : "ok", percent: pct, resetsAt: resetIso });
  return { rolling: win(rollingPct), weekly: win(weeklyPct), monthly: win(monthlyPct) };
}
function makeCred(id: string, label: string, active: boolean, key: string): OpenCodeCredentialEntry {
  return { id, integrationID: "opencode", label, active, value: { type: "api", key } };
}
function makeRecord(id: string, status: PersistedTaskRecord["status"] = "completed"): PersistedTaskRecord {
  return {
    taskId: id, role: "explorer", baseRole: "explorer", cwd: "/tmp", modelUsed: "mock/m", status,
    startedAt: 1, durationMs: 1, toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], summaryExcerpt: "y".repeat(160), logPath: `/tmp/${id}.jsonl`,
    attempts: Array.from({ length: 10 }, (_, i) => ({ seq: i, model: "mock/m", status: "completed" as const, durationMs: 1 })),
    fileFingerprints: { "a.ts": "hash" }, warnings: ["w1", "w2", "w3", "w4", "w5"],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("W2 opencode integration, quota, locks, persistence & launcher", () => {
  it("E2-02/E2-04 rotation lock is non-blocking, honors deadline/abort/stale window, and re-verifies candidates", async () => {
    const dataDir = makeTmp("aom-w2-lock-");
    const locksDir = path.join(dataDir, "locks");
    fs.mkdirSync(locksDir, { recursive: true });
    const lockPath = path.join(locksDir, "go-rotation.lock");
    const held = acquireIndexLock(lockPath);
    try {
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 5);
      const res = await withGoRotationLock(dataDir, async () => "never", { timeoutMs: 120 });
      clearInterval(timer);
      expect(res.locked).toBe(false);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      releaseIndexLock(held);
    }

    const held2 = acquireIndexLock(lockPath);
    try {
      const ac = new AbortController();
      const started = Date.now();
      const pending = withGoRotationLock(dataDir, async () => "aborted", { timeoutMs: 5000, signal: ac.signal });
      setTimeout(() => ac.abort(new Error("stop")), 20);
      const res = await pending;
      expect(res.locked).toBe(false);
      expect(Date.now() - started).toBeLessThan(800);
    } finally {
      releaseIndexLock(held2);
    }

    fs.writeFileSync(lockPath, JSON.stringify({ token: "legacy-fresh", ts: Date.now() }));
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, old, old);
    let ran = false;
    const legacy = await withGoRotationLock(dataDir, async () => { ran = true; return "ran"; }, { timeoutMs: 100 });
    expect(legacy.locked).toBe(false);
    expect(ran).toBe(false);
    fs.rmSync(lockPath, { force: true });

    const creds = [
      makeCred("c1", "A", true, "k1"),
      makeCred("c2", "B", false, "k2"),
      makeCred("c3", "C", false, "k3"),
    ];
    const activated: string[] = [];
    const outcome = await verifyAndActivateGoCredential({
      dataDir,
      listGoCredentials: async () => creds,
      activateCredential: async (id) => { activated.push(id); },
      expectedActiveId: "c1",
      bestId: "c2",
      candidateIds: ["c2", "c3"],
      verifyCandidateHealthy: async (cred) => cred.id !== "c2",
    });
    expect(outcome).toMatchObject({ status: "activated", activatedId: "c3" });
    expect(activated).toEqual(["c3"]);
  });

  it("E2-04 rotator re-verifies candidate under rotation lock and skips stale-depleted account", async () => {
    const creds = [
      makeCred("c1", "A", true, "k1"),
      makeCred("c2", "B", false, "k2"),
      makeCred("c3", "C", false, "k3"),
    ];
    const activations: string[] = [];
    const client = {
      listCredentials: async () => creds.map((c) => ({ ...c })),
      activateCredential: async (id: string) => {
        activations.push(id);
        for (const c of creds) c.active = c.id === id;
      },
    };
    let c2Probes = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async (key: string) => {
        if (key === "k1") return makeUsage(0, 0, 100, "2026-12-11T09:00:00.000Z");
        if (key === "k2") {
          c2Probes++;
          return c2Probes === 1
            ? makeUsage(0, 10, 20, "2026-12-27T00:00:00.000Z")
            : makeUsage(0, 0, 100, "2026-12-28T00:00:00.000Z");
        }
        return makeUsage(0, 10, 20, "2027-01-05T00:00:00.000Z");
      },
    });
    const explicitLimit = new Error(JSON.stringify({ type: "provider.go-limit", status: 429, retryAfterMs: 60_000 }));
    const decision = await rotator.handleRateLimitError(client, explicitLimit);
    expect(decision.rotated).toBe(true);
    expect(decision.toLabel).toBe("C");
    expect(activations).toEqual(["c3"]);
    expect(c2Probes).toBe(2);
  });

  it("E2-03 deduplicates concurrent usage probes and stamps fetchedAt post-fetch", async () => {
    const client = {
      listCredentials: async () => [makeCred("c1", "A", true, "k1")],
      activateCredential: async () => undefined,
    };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let fetches = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async () => { fetches++; await gate; return makeUsage(0, 10, 20); },
    });
    const p1 = rotator.getAccountsSummary(client);
    const p2 = rotator.getAccountsSummary(client);
    await sleep(10);
    release();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1[0]?.healthy).toBe(true);
    expect(s2[0]?.healthy).toBe(true);
    expect(fetches).toBe(1);

    let nowMs = NOW;
    let calls = 0;
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const rotator2 = new OpenCodeGoQuotaRotator({
      now: () => nowMs,
      healthyTtlMs: 1_000,
      probeCooldownMs: 0,
      fetchUsage: async () => { calls++; started(); await gate2; return makeUsage(0, 10, 20); },
    });
    const firstP = rotator2.getAccountsSummary(client);
    await startedP;
    nowMs += 5_000;
    release2();
    await firstP;
    await rotator2.getAccountsSummary(client);
    expect(calls).toBe(1);
  });

  it("E2-13 supportsModelTools falls back to tool_call when capabilities lacks a boolean tools flag", () => {
    expect(normalizeModel({ providerID: "p", modelID: "m", capabilities: {}, tool_call: true })?.supportsTools).toBe(true);
    expect(normalizeModel({ providerID: "p", modelID: "m", capabilities: { tools: false }, tool_call: true })?.supportsTools).toBe(false);
    expect(normalizeModel({ providerID: "p", modelID: "m", capabilities: { tools: true }, tool_call: false })?.supportsTools).toBe(true);
  });

  it("E2-06/E2-07 applies preferred variant after filtering and suppresses explicit null effort variant", async () => {
    const dataDir = makeTmp("aom-w2-models-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.roles.explorer.model = "mock/no-tools";
    raw.roles.explorer.fallbacks = ["mock/missing", "mock/m1"];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
    const cfg = loadEffectiveConfig({ dataDir });
    const models: ModelInfo[] = [
      { id: "mock/no-tools", providerID: "mock", modelID: "no-tools", name: "NoTools", isFree: false, supportsTools: false, variants: [] },
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: false, supportsTools: true, variants: ["low", "high"] },
    ];
    const catalog = new ModelCatalogService({
      client: { listAgents: async () => [], listModels: async () => models, getDefaultModel: async () => null },
      cooldowns: new ProviderCooldownTracker(),
    });
    const res = await catalog.resolveModelChain({ directory: dataDir, role: "explorer", config: cfg, preferredVariant: "high" });
    expect(res.selected).toEqual({ providerID: "mock", modelID: "m1", variant: "high" });

    const routerData = makeTmp("aom-w2-router-");
    applyRoleConfigPatch({
      dataDir: routerData, scope: "user", role: "explorer", mode: "replace",
      patch: { model: "opencode-go/muse-ember-1.1", variant: "high", variantsByEffort: { fast: null, balanced: null, deep: null } },
    });
    const routerCfg = loadEffectiveConfig({ dataDir: routerData });
    expect(routerCfg.roles.explorer.variant).toBe("high");
    const decision = analyzeTaskRouting({ prompt: "Derin güvenlik ve mimari analiz yap", requestedRole: "explorer", config: routerCfg });
    expect(decision.resolvedEffort).toBe("deep");
    expect(decision.preferredVariant).toBeUndefined();
  });

  it.skipIf(!POSIX)("E2-01 rejects literal symlink escape and E2-08 prevents queued-waiter starvation", async () => {
    const ws = makeTmp("aom-w2-symlink-");
    const outside = makeTmp("aom-w2-outside-");
    const secret = path.join(outside, "secret.ts");
    fs.writeFileSync(secret, "export const secret = 1;\n");
    fs.symlinkSync(secret, path.join(ws, "escape.ts"));
    expect(() => validateWriteScope(ws, ["escape.ts"])).toThrow(/outside|escape/i);

    const locks = new FileOwnershipLockManager();
    const relA = await locks.acquire(ws, ["a.txt"]);
    let relW: (() => void) | undefined;
    let relI: (() => void) | undefined;
    const ac = new AbortController();
    let waiterGot = false;
    let incomingGot = false;
    try {
      const waiterP = locks.acquire(ws, ["a.txt", "b.txt"]).then((release) => { waiterGot = true; relW = release; });
      await Promise.resolve();
      const incomingP = locks.acquire(ws, ["b.txt"], ac.signal).then(
        (release) => { incomingGot = true; relI = release; },
        () => undefined,
      );
      await sleep(20);
      expect(waiterGot).toBe(false);
      expect(incomingGot).toBe(false);
      relA();
      await waiterP;
      expect(waiterGot).toBe(true);
      await sleep(10);
      expect(incomingGot).toBe(false);
      relW?.();
      await incomingP;
      expect(incomingGot).toBe(true);
    } finally {
      ac.abort();
      relI?.();
      relW?.();
      relA();
    }
  });

  it("E2-09 enforceIndexByteBudget uses a running total with one final array stringify", () => {
    const records = [
      makeRecord("tsk_pro", "needs_input"),
      ...Array.from({ length: 24 }, (_, i) => makeRecord(`tsk_cold_${i}`)),
    ];
    const orig = JSON.stringify;
    let arrayCalls = 0;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value: unknown, replacer?: unknown, space?: unknown) => {
      if (Array.isArray(value) && space === 2) arrayCalls++;
      return orig(value, replacer as never, space as never);
    });
    let result: PersistedTaskRecord[];
    try {
      result = enforceIndexByteBudget(records, 3_000);
    } finally {
      spy.mockRestore();
    }
    expect(arrayCalls).toBeLessThanOrEqual(2);
    expect(result.some((r) => r.taskId === "tsk_pro")).toBe(true);
    expect(Buffer.byteLength(`${orig(result, null, 2)}\n`, "utf8")).toBeLessThanOrEqual(3_000);
  });

  it("E2-10 failed lease removal stays tracked for retry and suppresses onLeaseReleased", async () => {
    const dataDir = makeTmp("aom-w2-lease-");
    const cwd = makeTmp("aom-w2-lease-cwd-");
    const lockRoot = fs.realpathSync(cwd);
    const handle = await acquireCrossProcessWriteLease({
      dataDir, instanceId: "inst_direct", taskId: "tsk_direct", lockRoot, canonicalDir: lockRoot,
      canonicalScopes: [path.join(lockRoot, "src/a.ts")],
      verifyDeadOwnerSession: async () => ({ canEvict: true }),
    });
    const hash = crypto.createHash("sha256").update(lockRoot).digest("hex").slice(0, 24);
    const leasePath = path.join(dataDir, "locks", `${hash}.json`);
    const original = fs.readFileSync(leasePath, "utf8");
    fs.writeFileSync(leasePath, "{corrupt", { mode: 0o600 });
    expect(handle.release()).toBe(false);
    expect(fs.existsSync(leasePath)).toBe(true);
    fs.writeFileSync(leasePath, original, { mode: 0o600 });
    expect(handle.release()).toBe(true);
    expect(readActiveWriteLeases(dataDir, lockRoot)).toHaveLength(0);

    let fired = 0;
    const locks = new FileOwnershipLockManager();
    const owned = await acquireSharedWriteOwnership(
      {
        instanceId: "inst_wrapper", dataDir, fileLocks: locks,
        getClient: async () => ({ listActiveSessions: async () => [] }) as never,
      } as never,
      {
        taskId: "tsk_wrapper", dir: cwd, writeScope: ["src/b.ts"], workspaceRoots: [cwd],
        isSessionUnconfirmed: () => false, onLeaseReleased: () => { fired++; },
      },
    );
    fs.writeFileSync(leasePath, "{corrupt", { mode: 0o600 });
    owned.release();
    expect(fired).toBe(0);
    expect(fs.readFileSync(leasePath, "utf8")).toBe("{corrupt");
  });

  it("E2-14 sweepSiblingFile verifies dev/ino before removing an atomically replaced sibling", () => {
    const dataDir = makeTmp("aom-w2-live-");
    const runs = path.join(dataDir, "runs");
    fs.mkdirSync(runs, { recursive: true });
    const deadPath = path.join(runs, "live-dead.json");
    fs.writeFileSync(deadPath, JSON.stringify({ version: 1, instanceId: "dead", pid: 99999999, updatedAt: Date.now() - 120_000, tasks: [] }));
    let replaced = false;
    const origRead = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((p: unknown, enc: unknown) => {
      const data = origRead(p as never, enc as never);
      if (!replaced && (typeof p === "number" || (typeof p === "string" && path.resolve(p) === path.resolve(deadPath)))) {
        replaced = true;
        const tmp = `${deadPath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, instanceId: "fresh", pid: process.pid, updatedAt: Date.now(), tasks: [] }));
        fs.renameSync(tmp, deadPath);
      }
      return data;
    }) as never);
    const writer = new LiveStatusWriter(dataDir, "sweeper");
    try {
      writer.sync([
        {
          taskId: "tsk_live", role: "explorer", baseRole: "explorer", modelUsed: "mock/m",
          status: "running", phase: "running", startedAt: Date.now(), lastEventAt: Date.now(),
          toolCount: 0, cwd: process.cwd(),
        },
      ], { immediate: true });
    } finally {
      spy.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(fs.existsSync(deadPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(deadPath, "utf8")).instanceId).toBe("fresh");
  });

  it("E2-16 requestReissue rejects a malformed owner URL instead of throwing", async () => {
    if (!CURRENT_PROCESS_START_TIME) return;
    const dataDir = makeTmp("aom-w2-launcher-");
    fs.writeFileSync(path.join(dataDir, "control-center.lock"), JSON.stringify({
      pid: process.pid, url: "http://[bad", pidStartTime: CURRENT_PROCESS_START_TIME,
    }));
    fs.writeFileSync(path.join(dataDir, "control-center.json"), JSON.stringify({
      pid: process.pid, url: "http://[bad", pidStartTime: CURRENT_PROCESS_START_TIME,
    }));
    fs.writeFileSync(path.join(dataDir, "control-center.reissue-key"), "a".repeat(64), { mode: 0o600 });
    const launcher = new ControlCenterLauncher();
    const res = await launcher.open({
      dataDir, pluginRoot: path.resolve(import.meta.dirname, ".."), autoStart: false, configuredPort: 0,
    });
    expect(res.reason).toBe("reissue_failed");
    expect(res.running).toBe(true);
  });

  it.skipIf(!POSIX)("E2-05/E2-12/E2-15 daemon preserves replaced orphan state, aborts shutdown races, and probes provider once", async () => {
    const orphanData = makeTmp("aom-w2-reap-");
    const statePath = path.join(orphanData, "daemon.json");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "serve"], {
      argv0: "opencode", detached: true, stdio: "ignore",
    });
    try {
      await waitFor(() => Boolean(child.pid && fs.existsSync(`/proc/${child.pid}/cmdline`)
        && fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes("serve")));
      const startId = getProcessStartIdentity(child.pid!);
      fs.writeFileSync(statePath, JSON.stringify({ pid: child.pid, ownerPid: 999999, startId }));
      const manager = new OpenCodeDaemonManager({ dataDir: orphanData, env: { ...process.env, HOME: orphanData } });
      fs.writeFileSync(statePath, JSON.stringify({ pid: child.pid, ownerPid: 999999, startId: "foreign-start-id" }));
      await manager.orphanReapPromise;
      expect(isPidRunning(child.pid!)).toBe(false);
      expect(fs.existsSync(statePath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).startId).toBe("foreign-start-id");
    } finally {
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }

    const shutdownData = makeTmp("aom-w2-shutdown-");
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => (releaseFetch = r));
    let startedFetch!: () => void;
    const startedP = new Promise<void>((r) => (startedFetch = r));
    vi.stubGlobal("fetch", async () => {
      startedFetch();
      await fetchGate;
      return new Response(JSON.stringify({ version: "2.4.6" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const shutdownManager = new OpenCodeDaemonManager({
      dataDir: shutdownData,
      env: { ...process.env, HOME: shutdownData, OPENCODE_SERVER_URL: "http://127.0.0.1:45999" },
    });
    const endpointP = shutdownManager.ensureEndpoint();
    await startedP;
    const shutdownP = shutdownManager.shutdown();
    releaseFetch();
    await expect(endpointP).rejects.toThrow(/shutting down/i);
    await shutdownP;
    vi.unstubAllGlobals();

    const hydrateData = makeTmp("aom-w2-hydrate-");
    let hydrated = false;
    const paths: string[] = [];
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      paths.push(pathname);
      if (pathname === "/api/provider") {
        hydrated = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: hydrated ? [{ id: "p/m" }] : [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const hydrateManager = new OpenCodeDaemonManager({ dataDir: hydrateData, env: { ...process.env, HOME: hydrateData } });
    try {
      const started = Date.now();
      await (hydrateManager as unknown as {
        hydrateModelCatalog: (url: string, headers: Record<string, string>) => Promise<void>;
      }).hydrateModelCatalog(baseUrl, {});
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(paths).toEqual(["/api/model", "/api/provider", "/api/model"]);
    } finally {
      await hydrateManager.shutdown();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
