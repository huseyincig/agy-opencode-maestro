import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureUserConfigFile } from "../src/config.js";
import { FileOwnershipLockManager, scopesConflict } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { getProcessStartIdentity, isPidRunning, verifyOpencodeServeProcess } from "../src/opencode/process.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createAsyncBatchLauncher } from "../src/runner/async-batch-manifest.js";
import type { ModelInfo, TaskInput, TaskResult, TaskStatus } from "../src/types.js";

const POSIX = process.platform !== "win32";
const dirs: string[] = [];
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

function killChild(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try { child.kill("SIGKILL"); } catch { /* already gone */ }
  if (POSIX) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

afterEach(() => {
  for (const child of children.splice(0)) killChild(child);
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function readManifest(dataDir: string, batchId: string): any {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "runs", "batches", `${batchId}.json`), "utf8"));
}

function spawnStaysAlive(argv0?: string): ChildProcess {
  const child = argv0
    ? spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "serve"], { argv0, detached: true, stdio: "ignore" })
    : spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  children.push(child);
  return child;
}

async function waitForServe(child: ChildProcess): Promise<number> {
  const pid = child.pid;
  if (!pid) throw new Error("child spawn failed");
  await waitFor(() => isPidRunning(pid) && verifyOpencodeServeProcess(pid));
  return pid;
}

function writeState(filePath: string, state: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state));
}

function ownerStatePath(dataDir: string, ownerPid: number): string {
  return path.join(dataDir, "daemons", `daemon-${ownerPid}.json`);
}

describe("Bug #1 segment-wise wildcard lock overlap", () => {
  it("does not conflict disjoint literal segments after a wildcard or disjoint wildcard filenames", async () => {
    const { globPatternsOverlap } = await import("../src/lock-glob-overlap.js");
    expect(globPatternsOverlap("mcps/*/skills/**/*.md", "mcps/oc-krita/src/**")).toBe(false);
    expect(scopesConflict(["mcps/*/skills/**/*.md"], ["mcps/oc-krita/src/**"])).toBe(false);
    expect(globPatternsOverlap("src/gui-*.test.ts", "src/doctor.test.ts")).toBe(false);
    expect(scopesConflict(["src/gui-*.test.ts"], ["src/doctor.test.ts"])).toBe(false);
    expect(globPatternsOverlap("a/*/left/**", "a/*/right/**")).toBe(false);
    expect(globPatternsOverlap("src/a?.ts", "src/abc.ts")).toBe(false);
  });

  it("preserves genuine wildcard, segment and ** overlaps", async () => {
    const { globPatternsOverlap } = await import("../src/lock-glob-overlap.js");
    expect(scopesConflict(["mcps/*/skills/**/*.md"], ["mcps/oc-krita/skills/**"])).toBe(true);
    expect(scopesConflict(["mcps/*/skills/**/*.md"], ["mcps/oc-krita/**"])).toBe(true);
    expect(scopesConflict(["src/gui-*.test.ts"], ["src/gui-modular.test.ts"])).toBe(true);
    expect(globPatternsOverlap("a/**/b.ts", "a/b.ts")).toBe(true);
    expect(globPatternsOverlap("src/a?.ts", "src/ab.ts")).toBe(true);
    expect(globPatternsOverlap("mcps/*/skills/**/*.md", "mcps/oc-krita/skills/guide.md")).toBe(true);
  });

  it("keeps conservative root, empty, and disjoint-extension semantics", () => {
    expect(scopesConflict([], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["."], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["**/*"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["src/*.ts"], ["src/*.md"])).toBe(false);
    expect(scopesConflict(["src/*.ts"], ["src/README.md"])).toBe(false);
  });

  it("treats brace, character-class and extglob patterns as conservative conflicts", async () => {
    const { globPatternsOverlap } = await import("../src/lock-glob-overlap.js");
    expect(scopesConflict(["src/*.{ts,tsx}"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["src/[ab].ts"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["src/@(a|b).ts"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["src/*.{ts,tsx}"], ["src/*.md"])).toBe(true);
    expect(globPatternsOverlap("src/[ab].ts", "src/a.ts")).toBe(true);
    expect(globPatternsOverlap("src/!(x).ts", "src/y.ts")).toBe(true);
  });

  it("short-circuits adversarial long or quadratic patterns to conservative overlap", async () => {
    const { globPatternsOverlap } = await import("../src/lock-glob-overlap.js");
    expect(globPatternsOverlap("a".repeat(1025), "b".repeat(1025))).toBe(true);
    expect(globPatternsOverlap(`src/${"a".repeat(513)}`, `src/${"b".repeat(513)}`)).toBe(true);
    const longA = ["a".repeat(400), "a".repeat(400), "a".repeat(400)].join("/");
    const longB = ["b".repeat(400), "b".repeat(400), "b".repeat(400)].join("/");
    expect(globPatternsOverlap(longA, longB)).toBe(true);
    expect(globPatternsOverlap("a".repeat(256), "b".repeat(256))).toBe(false);
    expect(globPatternsOverlap("a".repeat(257), "b".repeat(257))).toBe(true);
  });

  it("lock admission allows disjoint wildcard-prefix scopes and still blocks genuine overlaps", async () => {
    const ws = makeTmp("aom-lock-bug1-");
    const locks = new FileOwnershipLockManager();
    const releaseWriter = await locks.acquire(ws, ["mcps/*/skills/**/*.md"]);
    let releaseDisjoint: (() => void) | undefined;
    let releaseOverlap: (() => void) | undefined;
    try {
      const disjoint = await Promise.race([
        locks.acquire(ws, ["mcps/oc-krita/src/**"]).then((release) => {
          releaseDisjoint = release;
          return true;
        }),
        sleep(250).then(() => false),
      ]);
      expect(disjoint).toBe(true);
      let overlapAcquired = false;
      const pendingOverlap = locks.acquire(ws, ["mcps/oc-krita/skills/guide.md"]).then((release) => {
        overlapAcquired = true;
        releaseOverlap = release;
        return release;
      });
      await sleep(40);
      expect(overlapAcquired).toBe(false);
      releaseWriter();
      await pendingOverlap;
      expect(overlapAcquired).toBe(true);
    } finally {
      releaseWriter();
      releaseDisjoint?.();
      releaseOverlap?.();
    }
  });
});

function createManifestRunner(dataDir: string) {
  const progress = new Set<(id: string) => void>();
  const settled = new Map<string, Set<(result: TaskResult) => void>>();
  const statuses = new Map<string, TaskStatus>();
  const runner = {
    state: { dataDir, instanceId: "inst_bug5a" },
    onTaskSettled(taskId: string, fn: (result: TaskResult) => void) {
      let set = settled.get(taskId);
      if (!set) { set = new Set(); settled.set(taskId, set); }
      set.add(fn);
      return () => { set!.delete(fn); };
    },
    subscribeProgress(fn: (id: string) => void) {
      progress.add(fn);
      return () => { progress.delete(fn); };
    },
    getStatus(taskId: string) {
      return { taskId, status: statuses.get(taskId) ?? "queued" };
    },
  };
  return {
    runner: runner as unknown as TaskRunner,
    setStatus: (taskId: string, status: TaskStatus) => { statuses.set(taskId, status); },
    emitProgress: (taskId: string) => { for (const fn of [...progress]) fn(taskId); },
    settle: (taskId: string, result: TaskResult) => {
      for (const fn of [...(settled.get(taskId) ?? [])]) fn(result);
    },
  };
}

function fakeResult(taskId: string, status: TaskStatus): TaskResult {
  return {
    taskId, role: "explorer", baseRole: "explorer", status, modelUsed: "mock/m1",
    fallbackUsed: false, durationMs: 12, skillsInjected: [], summary: "ok", truncated: false,
    logPath: "", toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [],
  };
}

function setupRealHarness(dataDir: string) {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  raw.global.maxConcurrency = 3;
  for (const role of Object.keys(raw.roles)) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const sessions: Array<{ sid: string; key: string }> = [];
  const prompted: string[] = [];
  let seq = 0;
  const emit = (ev: OpenCodeEvent) => { for (const l of listeners) l(ev); };
  const keyFor = (title: string) => /TASK_[A-Z0-9_]+/.exec(title)?.[0] ?? title;
  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listActiveSessions: async () => [],
    listModels: async (): Promise<ModelInfo[]> => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    createSession: async (o: { title?: string }) => {
      const sid = `ses_bug5a_${++seq}`;
      sessions.push({ sid, key: keyFor(String(o.title ?? "")) });
      return { id: sid };
    },
    putSessionInstruction: async () => undefined,
    promptSession: async (sid: string) => { prompted.push(sid); },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async () => [{
      info: { id: "msg_1", role: "assistant" },
      parts: [{ type: "text", text: "done" }],
    }],
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    replyPermission: async () => undefined,
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const runner = new TaskRunner({
    dataDir,
    getClient: async () => client,
    models: new ModelCatalogService({ client: async () => client, cooldowns }),
    cooldowns,
    runLogs: new RunLogStore(dataDir),
  });
  return {
    runner,
    sessions,
    prompted,
    release: (key: string) => {
      const sid = sessions.filter((s) => s.key === key).at(-1)?.sid;
      if (!sid) throw new Error(`No session for ${key}`);
      emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
    },
  };
}

describe("Bug #5a async batch manifest queued/running truthfulness", () => {
  it("commits queued and waiting items as planned without startedAt, and running items with startedAt", () => {
    const dataDir = makeTmp("aom-b5a-commit-");
    const h = createManifestRunner(dataDir);
    const tasks: TaskInput[] = [
      { role: "explorer", prompt: "A", cwd: dataDir },
      { role: "explorer", prompt: "B", cwd: dataDir },
      { role: "explorer", prompt: "C", cwd: dataDir, dependsOnTaskIds: ["x"] },
    ];
    const launcher = createAsyncBatchLauncher(h.runner, tasks, { cwds: [dataDir, dataDir, dataDir] });
    launcher.commit([
      { taskId: "tsk_a", role: "explorer", model: "mock/m1", status: "queued" },
      { taskId: "tsk_b", role: "explorer", model: "mock/m1", status: "running" },
      { taskId: "tsk_c", role: "explorer", model: "mock/m1", status: "running", waitingForTaskIds: ["tsk_a"] },
    ]);
    const manifest = readManifest(dataDir, launcher.batchId);
    const [a, b, c] = manifest.items;
    expect(a.status).toBe("planned");
    expect(a.startedAt).toBeUndefined();
    expect(b.status).toBe("running");
    expect(typeof b.startedAt).toBe("number");
    expect(c.status).toBe("planned");
    expect(c.startedAt).toBeUndefined();
  });

  it("transitions planned->running only on running progress and still finalizes settlement", () => {
    const dataDir = makeTmp("aom-b5a-progress-");
    const h = createManifestRunner(dataDir);
    const tasks: TaskInput[] = [{ role: "explorer", prompt: "A", cwd: dataDir }];
    const launcher = createAsyncBatchLauncher(h.runner, tasks, { cwds: [dataDir] });
    launcher.commit([{ taskId: "tsk_a", status: "queued" }]);
    expect(readManifest(dataDir, launcher.batchId).items[0]).toMatchObject({ status: "planned" });
    expect(readManifest(dataDir, launcher.batchId).items[0].startedAt).toBeUndefined();

    h.setStatus("tsk_a", "queued");
    h.emitProgress("tsk_a");
    expect(readManifest(dataDir, launcher.batchId).items[0].status).toBe("planned");
    expect(readManifest(dataDir, launcher.batchId).items[0].startedAt).toBeUndefined();

    h.setStatus("tsk_a", "running");
    h.emitProgress("tsk_a");
    const running = readManifest(dataDir, launcher.batchId);
    expect(running.items[0].status).toBe("running");
    expect(typeof running.items[0].startedAt).toBe("number");

    h.setStatus("tsk_a", "completed");
    h.emitProgress("tsk_a");
    expect(readManifest(dataDir, launcher.batchId).items[0].status).toBe("running");
    h.settle("tsk_a", fakeResult("tsk_a", "completed"));
    const final = readManifest(dataDir, launcher.batchId);
    expect(final.status).toBe("completed");
    expect(final.items[0].status).toBe("completed");
  });

  it("reconciles queued->running changes during the launch window at commit", () => {
    const dataDir = makeTmp("aom-b5a-stale-");
    const h = createManifestRunner(dataDir);
    const tasks: TaskInput[] = [
      { role: "explorer", prompt: "A", cwd: dataDir },
      { role: "explorer", prompt: "B", cwd: dataDir },
    ];
    h.setStatus("tsk_a", "running");
    const launcher = createAsyncBatchLauncher(h.runner, tasks, { cwds: [dataDir, dataDir] });
    launcher.commit([{ taskId: "tsk_a", status: "queued" }, { taskId: "tsk_b", status: "queued" }]);
    const manifest = readManifest(dataDir, launcher.batchId);
    expect(manifest.items[0].status).toBe("running");
    expect(typeof manifest.items[0].startedAt).toBe("number");
    expect(manifest.items[1].status).toBe("planned");
    expect(manifest.items[1].startedAt).toBeUndefined();
  });

  it("real runner lock-blocked coder task manifests planned then transitions to running", async () => {
    const dataDir = makeTmp("aom-b5a-real-data-");
    const workDir = makeTmp("aom-b5a-real-work-");
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "blocked.ts"), "export const blocked = 1;\n");
    const h = setupRealHarness(dataDir);
    const state = (h.runner as unknown as { state: { fileLocks: FileOwnershipLockManager } }).state;
    const hold = await state.fileLocks.acquire(workDir, ["src/blocked.ts"]);
    try {
      const tasks: TaskInput[] = [{
        role: "coder", prompt: "TASK_LOCKED", cwd: workDir, writeScope: ["src/blocked.ts"],
      }];
      const launcher = createAsyncBatchLauncher(h.runner, tasks, { cwds: [workDir] });
      const started = await h.runner.startAsync(
        { ...tasks[0]!, ...launcher.metaAt(0) },
        { mcpRoots: [workDir], allowCwdFallback: false },
      );
      expect(started.status).toBe("queued");
      launcher.commit([started]);
      const initial = readManifest(dataDir, launcher.batchId);
      expect(initial.items[0].status).toBe("planned");
      expect(initial.items[0].startedAt).toBeUndefined();
      hold();
      await waitFor(() => readManifest(dataDir, launcher.batchId).items[0].status === "running");
      expect(typeof readManifest(dataDir, launcher.batchId).items[0].startedAt).toBe("number");
      await waitFor(() => h.prompted.length > 0);
      h.release("TASK_LOCKED");
      await waitFor(() => readManifest(dataDir, launcher.batchId).status === "completed");
    } finally {
      hold();
      await h.runner.cancelAll();
    }
  }, 15000);
});

describe("Bug #4 multi-owner daemon registry sweep", () => {
  it("treats own-PID owner records with mismatched start identity as dead and stays fail-safe unreadable", async () => {
    const { isDaemonOwnerProcessAlive } = await import("../src/opencode/daemon-state.js");
    const base = { pid: 12345, ownerPid: process.pid };
    expect(isDaemonOwnerProcessAlive({ ...base, ownerStartId: "stale" }, () => "current")).toBe(false);
    expect(isDaemonOwnerProcessAlive({ ...base, ownerStartId: "current" }, () => "current")).toBe(true);
    expect(isDaemonOwnerProcessAlive({ ...base, ownerStartId: "stale" }, () => null)).toBe(true);
    expect(isDaemonOwnerProcessAlive(base, () => "current")).toBe(true);
  });

  it.skipIf(!POSIX)("writes private per-owner state alongside daemon.json and removes only owned state on shutdown", async () => {
    const dataDir = makeTmp("aom-b4-state-data-");
    const binDir = makeTmp("aom-b4-state-bin-");
    const binary = path.join(binDir, "opencode");
    fs.writeFileSync(
      binary,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi\nsleep 30\n',
      { mode: 0o755 },
    );
    fs.chmodSync(binary, 0o755);
    const manager = new OpenCodeDaemonManager({
      dataDir,
      env: { ...process.env, HOME: dataDir, OPENCODE_BIN: binary },
    });
    let pending: Promise<unknown> | undefined;
    try {
      await manager.orphanReapPromise;
      const foreign = ownerStatePath(dataDir, 999994);
      writeState(foreign, { pid: 999993, ownerPid: 999994, startId: "foreign" });
      pending = manager.ensureEndpoint().catch((err) => err);
      const ownPath = ownerStatePath(dataDir, process.pid);
      await waitFor(() => fs.existsSync(ownPath), 4000);
      const legacyPath = path.join(dataDir, "daemon.json");
      const state = JSON.parse(fs.readFileSync(ownPath, "utf8"));
      expect(JSON.parse(fs.readFileSync(legacyPath, "utf8"))).toEqual(state);
      expect(state.ownerPid).toBe(process.pid);
      expect(typeof state.pid).toBe("number");
      if (process.platform === "linux") expect(typeof state.startId).toBe("string");
      if (POSIX) expect(fs.statSync(ownPath).mode & 0o777).toBe(0o600);
      await manager.shutdown();
      await pending?.catch(() => undefined);
      expect(fs.existsSync(ownPath)).toBe(false);
      expect(fs.existsSync(legacyPath)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(true);
    } finally {
      await manager.shutdown();
      await pending?.catch(() => undefined);
    }
  }, 12000);

  it.skipIf(!POSIX)("reaps dead-owner orphans from daemon.json and every per-owner registry file", async () => {
    const dataDir = makeTmp("aom-b4-reap-");
    const first = spawnStaysAlive("opencode");
    const second = spawnStaysAlive("opencode");
    const pid1 = await waitForServe(first);
    const pid2 = await waitForServe(second);
    const start1 = getProcessStartIdentity(pid1);
    const start2 = getProcessStartIdentity(pid2);
    writeState(path.join(dataDir, "daemon.json"), { pid: pid1, ownerPid: 999999, startId: start1 });
    const secondFile = ownerStatePath(dataDir, 999998);
    writeState(secondFile, { pid: pid2, ownerPid: 999998, startId: start2 });
    const staleFile = ownerStatePath(dataDir, 999997);
    writeState(staleFile, { pid: 999996, ownerPid: 999997, startId: "gone" });
    const manager = new OpenCodeDaemonManager({ dataDir, env: { ...process.env, HOME: dataDir } });
    try {
      await manager.orphanReapPromise;
      expect(isPidRunning(pid1)).toBe(false);
      expect(isPidRunning(pid2)).toBe(false);
      expect(fs.existsSync(path.join(dataDir, "daemon.json"))).toBe(false);
      expect(fs.existsSync(secondFile)).toBe(false);
      expect(fs.existsSync(staleFile)).toBe(false);
      expect(manager.orphanWarnings).toEqual([]);
    } finally {
      await manager.shutdown();
    }
  }, 12000);

  it.skipIf(!POSIX)("never reaps live owners and fails closed on missing or mismatched daemon identity", async () => {
    const dataDir = makeTmp("aom-b4-safe-");
    const daemon = spawnStaysAlive("opencode");
    const liveOwner = spawnStaysAlive();
    const daemonPid = await waitForServe(daemon);
    const ownerPid = liveOwner.pid!;
    await waitFor(() => isPidRunning(ownerPid) && Boolean(getProcessStartIdentity(ownerPid)));
    const daemonStart = getProcessStartIdentity(daemonPid);
    const ownerStart = getProcessStartIdentity(ownerPid);
    const liveOwnerFile = ownerStatePath(dataDir, ownerPid);
    const missingStartFile = ownerStatePath(dataDir, 999996);
    const wrongCmdFile = ownerStatePath(dataDir, 999995);
    const corruptFile = path.join(dataDir, "daemons", "daemon-corrupt.json");
    writeState(liveOwnerFile, { pid: daemonPid, ownerPid, ownerStartId: ownerStart, startId: daemonStart });
    writeState(missingStartFile, { pid: daemonPid, ownerPid: 999996 });
    writeState(wrongCmdFile, { pid: ownerPid, ownerPid: 999995, startId: ownerStart });
    writeState(corruptFile, { pid: "invalid", ownerPid: 999995 });
    const manager = new OpenCodeDaemonManager({ dataDir, env: { ...process.env, HOME: dataDir } });
    try {
      await manager.orphanReapPromise;
      expect(isPidRunning(daemonPid)).toBe(true);
      expect(isPidRunning(ownerPid)).toBe(true);
      for (const file of [liveOwnerFile, missingStartFile, wrongCmdFile, corruptFile]) {
        expect(fs.existsSync(file)).toBe(true);
      }
      const warnings = manager.orphanWarnings.join(" ");
      expect(warnings).toMatch(/start identity/i);
      expect(warnings).toMatch(/command line and start identity/i);
    } finally {
      await manager.shutdown();
    }
  }, 12000);
});
