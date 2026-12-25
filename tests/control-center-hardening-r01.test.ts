import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ControlCenterLauncher, checkControlCenterCmdline, cmdlineConfirmsControlCenter } from "../src/control-center-launcher.js";
import { acquireIndexLock, isOwnerProcessAlive, reclaimIfStale, releaseIndexLock } from "../src/run-log-lock.js";
import { ControlCenterAlreadyRunningError, checkControlCenterCmdline as mainCheckControlCenterCmdline, startControlCenter } from "../src/control-center/main.js";

const pluginRoot = path.resolve(import.meta.dirname, "..");
const bundlePath = path.join(pluginRoot, "dist", "control-center.mjs");
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

beforeAll(() => {
  if (!fs.existsSync(bundlePath)) {
    const res = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: pluginRoot, stdio: "inherit", timeout: 120_000 });
    expect(res.status).toBe(0);
  }
  expect(fs.existsSync(bundlePath)).toBe(true);
}, 130_000);

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function httpReq(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function exchangeCode(port: number, code: string): Promise<string> {
  const origin = `http://127.0.0.1:${port}`;
  const res = await httpReq(port, {
    method: "POST", path: "/api/auth/session",
    headers: { Host: `127.0.0.1:${port}`, Origin: origin, "X-Maestro-CSRF": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  expect(res.status).toBe(200);
  return String(res.headers["set-cookie"] ?? "").split(";")[0] as string;
}

async function authedSnapshotStatus(port: number, cookie: string): Promise<number> {
  return (await httpReq(port, { path: "/api/snapshot", headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } })).status;
}

function spawnDummy(scriptName?: string): number {
  let args = ["-e", "setInterval(()=>{},1000)"];
  if (scriptName) {
    const dir = makeTmp("aom-r01-dummy-");
    const scriptPath = path.join(dir, scriptName);
    fs.writeFileSync(scriptPath, "setInterval(()=>{},1000);\n");
    args = [scriptPath];
  }
  const child = spawn(process.execPath, args, { stdio: "ignore" });
  if (!child.pid) throw new Error("dummy spawn failed");
  return child.pid;
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

function writeLock(dir: string, name: string, value: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
}

describe("R01 lock primitive: exact-snapshot reclamation & fail-closed live PIDs", () => {
  it("R01 lock primitive reclaims a genuinely dead owner and release is ownership-scoped", () => {
    const dir = makeTmp("aom-r01-dead-");
    const lockPath = path.join(dir, "index.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ token: "dead-token", pid: 99999999, ts: Date.now() }));
    const handle = acquireIndexLock(lockPath);
    const owned = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
    expect(owned.token).not.toBe("dead-token");
    expect(owned.pid).toBe(process.pid);
    const foreignPath = path.join(dir, "foreign.lock");
    fs.writeFileSync(foreignPath, JSON.stringify({ token: "foreign-token", pid: 99999998, ts: Date.now() }));
    fs.renameSync(foreignPath, lockPath);
    releaseIndexLock(handle);
    expect((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string }).token).toBe("foreign-token");
  });

  it("R01 replacement race: live lock swapped in after stale snapshot is restored, never unlinked", () => {
    const dummyPid = spawnDummy();
    const dir = makeTmp("aom-r01-race-");
    const lockPath = path.join(dir, "control-center.lock");
    const replPath = path.join(dir, "replacement.lock");
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ token: "stale-token", pid: 99999999, ts: Date.now() }));
      expect(() => acquireIndexLock(lockPath, {
        timeoutMs: 400,
        isStaleLock: (info) => info.token === "stale-token",
        onLockSnapshot: () => {
          fs.writeFileSync(replPath, JSON.stringify({ token: "live-token", pid: dummyPid, ts: Date.now() }));
          fs.renameSync(replPath, lockPath);
        },
      })).toThrow(/timed out/i);
      const surviving = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
      expect(surviving).toMatchObject({ token: "live-token", pid: dummyPid });
      expect(alive(dummyPid)).toBe(true);
    } finally {
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("R01 replacement race: in-place rewrite after rename (same inode, new token/raw) is restored, never unlinked", () => {
    const dummyPid = spawnDummy();
    const dir = makeTmp("aom-r01-inplace-");
    const lockPath = path.join(dir, "control-center.lock");
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ token: "stale-token", pid: 99999999, ts: Date.now() }));
      expect(() => acquireIndexLock(lockPath, {
        timeoutMs: 400,
        isStaleLock: (info) => info.token === "stale-token",
        onLockRenamed: ({ reclaimPath }) => {
          fs.writeFileSync(reclaimPath, JSON.stringify({ token: "live-inplace", pid: dummyPid, ts: Date.now() }));
        },
      })).toThrow(/timed out/i);
      const surviving = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
      expect(surviving).toMatchObject({ token: "live-inplace", pid: dummyPid });
      expect(alive(dummyPid)).toBe(true);
    } finally {
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("R01 live PID without provable start-time is fail-closed: never dead, never reclaimed", () => {
    const dummyPid = spawnDummy();
    const dir = makeTmp("aom-r01-live-");
    const lockPath = path.join(dir, "control-center.lock");
    try {
      expect(isOwnerProcessAlive(dummyPid, {})).toBe(true);
      expect(isOwnerProcessAlive(dummyPid, { expectedStartTime: undefined })).toBe(true);
      if (process.platform === "linux") {
        expect(isOwnerProcessAlive(dummyPid, { expectedStartTime: "1" })).toBe(false);
      }
      fs.writeFileSync(lockPath, JSON.stringify({ token: "live-token", pid: dummyPid, ts: Date.now() }));
      expect(reclaimIfStale(lockPath)).toBe(false);
      expect(() => acquireIndexLock(lockPath, { timeoutMs: 300 })).toThrow(/timed out/i);
      expect((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string }).token).toBe("live-token");
      expect(alive(dummyPid)).toBe(true);
    } finally {
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("R01 three-contender race (replacement): contender C cannot claim vacant path during A's reclaim after B replaces stale lock", () => {
    const bPid = spawnDummy();
    const dir = makeTmp("aom-r01-3way-repl-");
    const lockPath = path.join(dir, "control-center.lock");
    const replPath = path.join(dir, "replacement.lock");
    let sawVacantDuringRename = false;
    let cBlockedDuringRename = false;
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ token: "stale-token", pid: 99999999, ts: Date.now() }));
      expect(() => acquireIndexLock(lockPath, {
        timeoutMs: 400,
        isStaleLock: (info) => info.token === "stale-token",
        onLockSnapshot: () => {
          // Process B replaces the stale lock with B's live lock before A renames.
          fs.writeFileSync(replPath, JSON.stringify({ token: "b-live-token", pid: bPid, ts: Date.now() }));
          fs.renameSync(replPath, lockPath);
        },
        onLockRenamed: () => {
          // Canonical lock path is temporarily vacant while A has moved B's lock aside.
          sawVacantDuringRename = !fs.existsSync(lockPath);
          // Process C attempts to acquire during the incomplete reclamation window.
          try {
            const cHandle = acquireIndexLock(lockPath, { timeoutMs: 80 });
            releaseIndexLock(cHandle);
          } catch (err) {
            cBlockedDuringRename = /timed out/i.test(String(err));
          }
        },
      })).toThrow(/timed out/i);
      expect(sawVacantDuringRename).toBe(true);
      expect(cBlockedDuringRename).toBe(true);
      // After A restores B's lock and releases the gate, C still cannot acquire ownership.
      expect(() => acquireIndexLock(lockPath, { timeoutMs: 80 })).toThrow(/timed out/i);
      const surviving = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
      expect(surviving).toMatchObject({ token: "b-live-token", pid: bPid });
      expect(fs.existsSync(`${lockPath}.gate`)).toBe(false);
    } finally {
      try { process.kill(bPid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("R01 three-contender race (genuine recovery): contender C cannot steal vacant path while A finishes reclaiming stale lock", () => {
    const dir = makeTmp("aom-r01-3way-rec-");
    const lockPath = path.join(dir, "index.lock");
    let cBlockedDuringRecovery = false;
    fs.writeFileSync(lockPath, JSON.stringify({ token: "dead-token", pid: 99999999, ts: Date.now() }));
    const handleA = acquireIndexLock(lockPath, {
      timeoutMs: 500,
      onLockRenamed: () => {
        expect(fs.existsSync(lockPath)).toBe(false);
        try {
          const cHandle = acquireIndexLock(lockPath, { timeoutMs: 80 });
          releaseIndexLock(cHandle);
        } catch (err) {
          cBlockedDuringRecovery = /timed out/i.test(String(err));
        }
      },
    });
    try {
      expect(cBlockedDuringRecovery).toBe(true);
      const ownedByA = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
      expect(ownedByA).toMatchObject({ token: handleA.token, pid: process.pid });
      // Contender C still cannot acquire while A holds ownership.
      expect(() => acquireIndexLock(lockPath, { timeoutMs: 80 })).toThrow(/timed out/i);
    } finally {
      releaseIndexLock(handleA);
    }
    // Only after A releases can C acquire ownership.
    const handleC = acquireIndexLock(lockPath, { timeoutMs: 300 });
    try {
      expect((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string }).token).toBe(handleC.token);
    } finally {
      releaseIndexLock(handleC);
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(`${lockPath}.gate`)).toBe(false);
  });

  it("R01 crashed gate recovery: dead .gate and dead lock are recovered cleanly with no leftover files", () => {
    const dir = makeTmp("aom-r01-dead-gate-");
    const lockPath = path.join(dir, "index.lock");
    fs.writeFileSync(`${lockPath}.gate`, JSON.stringify({ token: "dead-gate", pid: 99999999, ts: Date.now() }));
    fs.writeFileSync(lockPath, JSON.stringify({ token: "dead-lock", pid: 99999999, ts: Date.now() }));
    const handle = acquireIndexLock(lockPath, { timeoutMs: 500 });
    try {
      expect((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string }).token).toBe(handle.token);
      expect(fs.existsSync(`${lockPath}.gate`)).toBe(false);
    } finally {
      releaseIndexLock(handle);
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(`${lockPath}.gate`)).toBe(false);
  });

  it("R01 real OS child process C cannot acquire control-center.lock while A is mid-reclaim after B replaces stale lock", async () => {
    const root = makeTmp("aom-r01-3proc-");
    const dir = path.join(root, "data");
    const winnerPid = spawnDummy("control-center.mjs");
    const holder: { proc: ReturnType<typeof spawn> | null; stdout: string } = { proc: null, stdout: "" };
    try {
      writeLock(dir, "control-center.lock", { token: "stale-token", pid: 99999999, ts: Date.now() });
      writeLock(dir, "control-center.json", { pid: 99999999, port: 43131, url: "http://127.0.0.1:43131/" });
      const lockPath = path.join(dir, "control-center.lock");
      const replPath = path.join(dir, "replacement.lock");
      await expect(startControlCenter({
        dataDir: dir, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0,
        lockOptions: {
          timeoutMs: 500,
          onLockSnapshot: () => {
            fs.writeFileSync(replPath, JSON.stringify({ token: "b-live-token", pid: winnerPid, ts: Date.now() }));
            fs.renameSync(replPath, lockPath);
          },
          onLockRenamed: () => {
            // Spawn a real separate OS process C racing the vacant canonical lock path.
            const proc = spawn(process.execPath, [bundlePath, "--data-dir", dir, "--port", "0", "--no-open"], { stdio: ["ignore", "pipe", "pipe"] });
            proc.stdout?.on("data", (chunk: Buffer) => { holder.stdout += chunk.toString("utf8"); });
            holder.proc = proc;
            // Hold the rename gap briefly so Process C hits the gate while lockPath is vacant.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
          },
        },
      })).rejects.toBeInstanceOf(ControlCenterAlreadyRunningError);
      expect(holder.proc).not.toBeNull();
      const cExit = await new Promise<number | null>((resolve) => {
        const proc = holder.proc!;
        if (proc.exitCode !== null) return resolve(proc.exitCode);
        const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } resolve(null); }, 10_000);
        proc.once("exit", (code) => { clearTimeout(timer); resolve(code); });
      });
      expect(cExit).toBe(0);
      expect(holder.stdout).toMatch(/already running/i);
      expect(holder.stdout).not.toMatch(/listening on/i);
      const surviving = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string; pid: number };
      expect(surviving).toMatchObject({ token: "b-live-token", pid: winnerPid });
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(false);
    } finally {
      try { holder.proc?.kill("SIGKILL"); } catch { /* gone */ }
      try { process.kill(winnerPid, "SIGKILL"); } catch { /* gone */ }
    }
  }, 30_000);
});

describe("R01 singleton reclaim race & unverifiable fail-closed", () => {
  it("R01 cold simultaneous start: two independent launchers converge on one winning PID/port and an existing session survives", async () => {
    const root = makeTmp("aom-cc-r01-cold-");
    const dir = path.join(root, "data");
    fs.mkdirSync(dir, { recursive: true });
    const l1 = new ControlCenterLauncher();
    const l2 = new ControlCenterLauncher();
    try {
      const [o1, o2] = await Promise.all([l1.open({ dataDir: dir, pluginRoot }), l2.open({ dataDir: dir, pluginRoot })]);
      expect(o1.running).toBe(true);
      expect(o2.running).toBe(true);
      expect(o1.pid).toBeGreaterThan(0);
      expect(o2.pid).toBe(o1.pid);
      expect(o1.port).toBeGreaterThan(0);
      expect(o2.port).toBe(o1.port);
      expect(o1.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
      expect(o2.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
      const lock = JSON.parse(fs.readFileSync(path.join(dir, "control-center.lock"), "utf8")) as { pid: number };
      const discovery = JSON.parse(fs.readFileSync(path.join(dir, "control-center.json"), "utf8")) as { pid: number };
      expect(lock.pid).toBe(o1.pid);
      expect(discovery.pid).toBe(o1.pid);
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(true);
      const port = o1.port as number;
      const cookie = await exchangeCode(port, o1.bootstrapCode as string);
      expect(await authedSnapshotStatus(port, cookie)).toBe(200);
      expect(await authedSnapshotStatus(port, await exchangeCode(port, o2.bootstrapCode as string))).toBe(200);
      const reopened = await l2.open({ dataDir: dir, pluginRoot });
      expect(reopened.running).toBe(true);
      expect(reopened.pid).toBe(o1.pid);
      expect(reopened.port).toBe(port);
      expect(await authedSnapshotStatus(port, cookie)).toBe(200);
    } finally {
      await l1.stop(dir).catch(() => undefined);
    }
  }, 60_000);

  it("R01 replacement race at singleton startup: live replacement swapped in mid-reclaim survives and the loser fails with contention", async () => {
    const root = makeTmp("aom-cc-r01-race-");
    const dir = path.join(root, "data");
    const winnerPid = spawnDummy("control-center.mjs");
    try {
      writeLock(dir, "control-center.lock", { token: "stale-token", pid: 99999999, ts: Date.now() });
      writeLock(dir, "control-center.json", { pid: 99999999, port: 43127, url: "http://127.0.0.1:43127/" });
      const replPath = path.join(dir, "replacement.lock");
      await expect(startControlCenter({
        dataDir: dir, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0,
        lockOptions: {
          timeoutMs: 400,
          onLockSnapshot: () => {
            fs.writeFileSync(replPath, JSON.stringify({ token: "live-token", pid: winnerPid, ts: Date.now() }));
            fs.renameSync(replPath, path.join(dir, "control-center.lock"));
          },
        },
      })).rejects.toBeInstanceOf(ControlCenterAlreadyRunningError);
      const surviving = JSON.parse(fs.readFileSync(path.join(dir, "control-center.lock"), "utf8")) as { token: string; pid: number };
      expect(surviving).toMatchObject({ token: "live-token", pid: winnerPid });
      expect(alive(winnerPid)).toBe(true);
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(false);
    } finally {
      try { process.kill(winnerPid, "SIGKILL"); } catch { /* gone */ }
    }
  }, 30_000);

  it("R01 legitimate recovery: genuinely dead PID lock is reclaimed by startControlCenter and an unrelated live process is untouched", async () => {
    const root = makeTmp("aom-cc-r01-dead-");
    const dir = path.join(root, "data");
    const bystanderPid = spawnDummy();
    try {
      writeLock(dir, "control-center.lock", { token: "stale", pid: 99999999, ts: Date.now() });
      writeLock(dir, "control-center.json", { pid: 99999999, port: 43128, url: "http://127.0.0.1:43128/" });
      const handle = await startControlCenter({ dataDir: dir, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0 });
      try {
        expect(alive(bystanderPid)).toBe(true);
        const lock = JSON.parse(fs.readFileSync(path.join(dir, "control-center.lock"), "utf8")) as { pid: number };
        const discovery = JSON.parse(fs.readFileSync(path.join(dir, "control-center.json"), "utf8")) as { pid: number };
        expect(lock.pid).toBe(process.pid);
        expect(discovery.pid).toBe(process.pid);
        expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(true);
      } finally { await handle.close(); }
      expect(alive(bystanderPid)).toBe(true);
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(false);
    } finally {
      try { process.kill(bystanderPid, "SIGKILL"); } catch { /* gone */ }
    }
  }, 30_000);

  it("R01 unverifiable but healthy winner (simulated win32): launcher converges via health + reissue without restart", async () => {
    const root = makeTmp("aom-cc-r01-healthy-");
    const dir = path.join(root, "data");
    fs.mkdirSync(dir, { recursive: true });
    const launcherA = new ControlCenterLauncher();
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      const first = await launcherA.open({ dataDir: dir, pluginRoot });
      expect(first.running).toBe(true);
      const winnerPid = first.pid as number;
      const port = first.port as number;
      const cookie = await exchangeCode(port, first.bootstrapCode as string);
      expect(await authedSnapshotStatus(port, cookie)).toBe(200);
      try {
        Object.defineProperty(process, "platform", { value: "win32" });
        expect(checkControlCenterCmdline(winnerPid)).toBe("unverifiable");
        const launcherB = new ControlCenterLauncher();
        const converged = await launcherB.open({ dataDir: dir, pluginRoot });
        expect(converged.running).toBe(true);
        expect(converged.pid).toBe(winnerPid);
        expect(converged.port).toBe(port);
        expect(converged.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
        expect(converged.bootstrapCode).not.toBe(first.bootstrapCode);
        expect(await authedSnapshotStatus(port, cookie)).toBe(200);
        expect(alive(winnerPid)).toBe(true);
        const lock = JSON.parse(fs.readFileSync(path.join(dir, "control-center.lock"), "utf8")) as { pid: number };
        expect(lock.pid).toBe(winnerPid);
      } finally {
        if (descriptor) Object.defineProperty(process, "platform", descriptor);
      }
    } finally {
      await launcherA.stop(dir).catch(() => undefined);
    }
  }, 60_000);

  it("R01 simulated unverifiable live PID (win32 platform): no lock deletion, no second server, stop() sends no signal", async () => {
    const root = makeTmp("aom-cc-r01-unver-");
    const dir = path.join(root, "data");
    const dummyPid = spawnDummy();
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    const l = new ControlCenterLauncher();
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(checkControlCenterCmdline(dummyPid)).toBe("unverifiable");
      expect(mainCheckControlCenterCmdline(dummyPid)).toBe("unverifiable");
      expect(cmdlineConfirmsControlCenter(dummyPid)).toBe(false);
      writeLock(dir, "control-center.lock", { token: "t", pid: dummyPid, ts: Date.now() });
      writeLock(dir, "control-center.json", { pid: dummyPid, port: 43129, url: "http://127.0.0.1:43129/" });
      const lockBefore = fs.readFileSync(path.join(dir, "control-center.lock"), "utf8");
      const discBefore = fs.readFileSync(path.join(dir, "control-center.json"), "utf8");
      expect(l.getStatus({ dataDir: dir, autoStart: true, configuredPort: 0 }).running).toBe(false);
      const opened = await l.open({ dataDir: dir, pluginRoot });
      expect(opened.running).toBe(false);
      expect(opened.reason).toBe("startup_contention");
      await expect(startControlCenter({
        dataDir: dir, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0,
      })).rejects.toBeInstanceOf(ControlCenterAlreadyRunningError);
      expect(fs.readFileSync(path.join(dir, "control-center.lock"), "utf8")).toBe(lockBefore);
      expect(fs.readFileSync(path.join(dir, "control-center.json"), "utf8")).toBe(discBefore);
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(false);
      expect(await l.stop(dir)).toEqual({ running: false, stopped: false });
      expect(alive(dummyPid)).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
    }
  }, 30_000);
});
