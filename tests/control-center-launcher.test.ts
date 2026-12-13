import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ControlCenterLauncher, checkControlCenterCmdline, cmdlineConfirmsControlCenter, controlCenterLauncher } from "../src/control-center-launcher.js";
import { readProcessStartTime } from "../src/run-log-lock.js";
import { ControlCenterAlreadyRunningError, checkControlCenterCmdline as mainCheckControlCenterCmdline, startControlCenter } from "../src/control-center/main.js";
import { ControlCenterAuth } from "../src/control-center/auth.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { buildGlobalSettings } from "../src/config/display.js";
import { createMaestroServer } from "../src/server.js";

const pluginRoot = path.resolve(import.meta.dirname, "..");
const bundlePath = path.join(pluginRoot, "dist", "control-center.mjs");

beforeAll(() => {
  if (!fs.existsSync(bundlePath)) {
    const res = spawnSync(process.execPath, ["scripts/build.mjs"], { cwd: pluginRoot, stdio: "inherit", timeout: 120_000 });
    expect(res.status).toBe(0);
  }
  expect(fs.existsSync(bundlePath)).toBe(true);
}, 130_000);

function parseTool(res: unknown): Record<string, any> {
  const content = (res as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, any>;
}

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
  const res = await httpReq(port, { path: "/api/snapshot", headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } });
  return res.status;
}

async function waitForFilesGone(dataDir: string): Promise<void> {
  const lock = path.join(dataDir, "control-center.lock");
  const discovery = path.join(dataDir, "control-center.json");
  for (let i = 0; i < 40 && (fs.existsSync(lock) || fs.existsSync(discovery)); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(fs.existsSync(lock)).toBe(false);
  expect(fs.existsSync(discovery)).toBe(false);
}

describe("ControlCenterLauncher lifecycle (real dist/control-center.mjs)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let launcher: ControlCenterLauncher;
  let firstPid = 0;
  let firstCode = "";

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-launcher-"));
    dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    launcher = new ControlCenterLauncher();
  });

  afterAll(async () => {
    try { await launcher.stop(dataDir); } catch { /* best effort */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("config defaults expose auto-start on ephemeral port and can be patched (user scope)", () => {
    const dir = path.join(tmpRoot, "cfg-data");
    fs.mkdirSync(dir, { recursive: true });
    const fresh = loadEffectiveConfig({ dataDir: dir });
    expect(fresh.autoStartControlCenter).toBe(true);
    expect(fresh.controlCenterPort).toBe(0);
    expect(buildGlobalSettings(fresh, false)).toMatchObject({ autoStartControlCenter: true, controlCenterPort: 0 });
    const patched = applyRoleConfigPatch({
      dataDir: dir, scope: "user", mode: "replace",
      patch: { autoStartControlCenter: false, controlCenterPort: 8383 },
    });
    expect(patched.effective.autoStartControlCenter).toBe(false);
    expect(patched.effective.controlCenterPort).toBe(8383);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as any;
    expect(raw.global.autoStartControlCenter).toBe(false);
    expect(raw.global.controlCenterPort).toBe(8383);
  });

  it("auth default bootstrap TTL is 300s (configurable override still works)", () => {
    let now = 1_000_000_000;
    const auth = new ControlCenterAuth({ now: () => now });
    const code = auth.issueBootstrapCode();
    now += 299_000;
    expect(() => auth.exchangeBootstrapCode(code)).not.toThrow();
    let now2 = 2_000_000_000;
    const auth2 = new ControlCenterAuth({ now: () => now2 });
    const code2 = auth2.issueBootstrapCode();
    now2 += 300_001;
    expect(() => auth2.exchangeBootstrapCode(code2)).toThrow();
  });

  it("ensureStarted spawns detached once and deduplicates a second call", async () => {
    const s1 = await launcher.ensureStarted({ dataDir, pluginRoot });
    expect(s1.running).toBe(true);
    expect(s1.pid).toBeGreaterThan(0);
    expect(s1.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(s1.port).toBeGreaterThan(0);
    firstPid = s1.pid as number;
    if (process.platform === "linux") {
      // Regression: the child must not inherit the (possibly deleted) cwd of the MCP server.
      expect(fs.realpathSync(`/proc/${firstPid}/cwd`)).toBe(fs.realpathSync(dataDir));
    }
    const s2 = await launcher.ensureStarted({ dataDir, pluginRoot });
    expect(s2.running).toBe(true);
    expect(s2.pid).toBe(firstPid);
    expect(s2.url).toBe(s1.url);
    expect(s2.port).toBe(s1.port);
    expect(JSON.stringify(s2)).not.toContain("bootstrapCode");
  }, 30_000);

  it("first open reuses the fresh auto-start code without restarting and status hides it", async () => {
    const opened = await launcher.open({ dataDir, pluginRoot });
    expect(opened.running).toBe(true);
    expect(opened.pid).toBe(firstPid);
    expect(opened.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
    firstCode = opened.bootstrapCode as string;
    expect(opened.bootstrapUrl).toBe(`${opened.url}#bootstrap=${firstCode}`);
    expect(opened.expiresInSec).toBeGreaterThan(240);
    expect(opened.expiresInSec).toBeLessThanOrEqual(300);
    expect(opened.sshForwardHint).toContain(`ssh -L ${opened.port}:127.0.0.1:${opened.port}`);
    const status = launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 });
    expect(status.running).toBe(true);
    expect(status.pid).toBe(firstPid);
    expect(JSON.stringify(status)).not.toContain(firstCode);
    expect(JSON.stringify(status)).not.toContain("bootstrap");
  }, 30_000);

  it("F01 second open preserves PID/port and issues a fresh code via reissue (no restart)", async () => {
    const reopened = await launcher.open({ dataDir, pluginRoot });
    expect(reopened.running).toBe(true);
    expect(reopened.pid).toBe(firstPid);
    expect(reopened.port).toBeGreaterThan(0);
    expect(reopened.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
    expect(reopened.bootstrapCode).not.toBe(firstCode);
    expect(reopened.expiresInSec).toBeGreaterThan(240);
    expect(reopened.expiresInSec).toBeLessThanOrEqual(300);
    expect(fs.existsSync(path.join(dataDir, "control-center.reissue-key"))).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dataDir, "control-center.reissue-key")).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(dataDir, "control-center.json"), "utf8")).not.toContain("reissue");
  }, 30_000);

  it("F01 independent launcher preserves PID/port and existing browser session across consumed codes", async () => {
    const other = new ControlCenterLauncher();
    const port = other.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).port as number;
    const opened = await other.open({ dataDir, pluginRoot });
    expect(opened.pid).toBe(firstPid);
    expect(opened.port).toBe(port);
    const cookieA = await exchangeCode(port, opened.bootstrapCode as string);
    expect(await authedSnapshotStatus(port, cookieA)).toBe(200);
    // consumed + returned-once code: reopen must reissue in place, session A intact
    const reopened = await other.open({ dataDir, pluginRoot });
    expect(reopened.pid).toBe(firstPid);
    expect(reopened.bootstrapCode).not.toBe(opened.bootstrapCode);
    expect(await authedSnapshotStatus(port, cookieA)).toBe(200);
    const cookieB = await exchangeCode(port, reopened.bootstrapCode as string);
    expect(await authedSnapshotStatus(port, cookieB)).toBe(200);
    expect(await authedSnapshotStatus(port, cookieA)).toBe(200);
    // original launcher also still sees the same singleton
    expect(launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).pid).toBe(firstPid);
  }, 30_000);

  it("F01 concurrent independent opens/starts converge on one PID and both codes work (pool)", async () => {
    const a = new ControlCenterLauncher(); const b = new ControlCenterLauncher();
    const [oa, ob] = await Promise.all([a.open({ dataDir, pluginRoot }), b.open({ dataDir, pluginRoot })]);
    expect(oa.pid).toBe(firstPid); expect(ob.pid).toBe(firstPid);
    expect(oa.port).toBe(ob.port);
    expect(oa.bootstrapCode).not.toBe(ob.bootstrapCode);
    const port = oa.port as number;
    expect(await authedSnapshotStatus(port, await exchangeCode(port, oa.bootstrapCode as string))).toBe(200);
    expect(await authedSnapshotStatus(port, await exchangeCode(port, ob.bootstrapCode as string))).toBe(200);
    const [sa, sb] = await Promise.all([a.ensureStarted({ dataDir, pluginRoot }), b.ensureStarted({ dataDir, pluginRoot })]);
    expect(sa.pid).toBe(firstPid); expect(sb.pid).toBe(firstPid);
  }, 30_000);

  it("F02 incoherent lock/discovery is not trusted as a running owner", async () => {
    const discoveryPath = path.join(dataDir, "control-center.json");
    const original = fs.readFileSync(discoveryPath, "utf8");
    const parsed = JSON.parse(original) as Record<string, unknown>;
    try {
      fs.writeFileSync(discoveryPath, JSON.stringify({ ...parsed, pidStartTime: "bogus-start" }));
      expect(launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).running).toBe(false);
      fs.writeFileSync(discoveryPath, JSON.stringify({ ...parsed, pid: 999999 }));
      expect(launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).running).toBe(false);
    } finally {
      fs.writeFileSync(discoveryPath, original);
    }
    expect(launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).running).toBe(true);
  }, 30_000);

  it("deliberate stop() still terminates the singleton and removes lock/discovery/reissue-key", async () => {
    const stopped = await launcher.stop(dataDir);
    expect(stopped).toEqual({ running: false, stopped: true });
    await waitForFilesGone(dataDir);
    expect(fs.existsSync(path.join(dataDir, "control-center.reissue-key"))).toBe(false);
    expect(launcher.getStatus({ dataDir, autoStart: true, configuredPort: 0 }).running).toBe(false);
  }, 30_000);
});

describe("aom_doctor Control Center integration", () => {
  it("default status never leaks the bootstrap code; open/stop drive the lifecycle", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-doctor-"));
    const dataDir = path.join(tmpRoot, "data");
    const workDir = path.join(tmpRoot, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
    await controlCenterLauncher.stop(dataDir).catch(() => undefined);
    const fakeDaemon = {
      probeHealth: async () => ({ binary: null, version: null, v2Compatible: false, endpoint: null }),
      ensureEndpoint: async () => { throw new Error("offline"); },
      shutdown: async () => undefined,
      orphanWarnings: [] as string[],
    };
    const { server: mcpSrv, shutdown } = createMaestroServer({
      dataDir, pluginRoot, daemon: fakeDaemon as never, client: {} as never,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "cc-launcher-doctor", version: "1.0.0" });
    await Promise.all([mcpSrv.connect(st), mcpClient.connect(ct)]);
    try {
      const before = parseTool(await mcpClient.callTool({ name: "aom_doctor", arguments: { cwd: workDir } }));
      expect(before.controlCenter).toMatchObject({ running: false, autoStart: true, configuredPort: 0 });

      const opened = parseTool(await mcpClient.callTool({
        name: "aom_doctor", arguments: { cwd: workDir, controlCenter: "open" },
      }));
      expect(opened.controlCenter.running).toBe(true);
      expect(opened.controlCenter.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
      const code = opened.controlCenter.bootstrapCode as string;
      expect(opened.controlCenter.bootstrapUrl).toContain(`#bootstrap=${code}`);
      expect(opened.controlCenter.expiresInSec).toBeGreaterThan(240);

      const status = parseTool(await mcpClient.callTool({ name: "aom_doctor", arguments: { cwd: workDir } }));
      expect(status.controlCenter.running).toBe(true);
      expect(status.controlCenter.pid).toBe(opened.controlCenter.pid);
      expect(JSON.stringify(status.controlCenter)).not.toContain(code);
      expect(JSON.stringify(status.controlCenter)).not.toContain("bootstrap");

      const reopened = parseTool(await mcpClient.callTool({
        name: "aom_doctor", arguments: { cwd: workDir, controlCenter: "open" },
      }));
      expect(reopened.controlCenter.running).toBe(true);
      expect(reopened.controlCenter.pid).toBe(opened.controlCenter.pid);
      expect(reopened.controlCenter.bootstrapCode).not.toBe(code);

      const stopped = parseTool(await mcpClient.callTool({
        name: "aom_doctor", arguments: { cwd: workDir, controlCenter: "stop" },
      }));
      expect(stopped.controlCenter).toEqual({ running: false, stopped: true });
      await waitForFilesGone(dataDir);
    } finally {
      await controlCenterLauncher.stop(dataDir).catch(() => undefined);
      await mcpClient.close().catch(() => undefined);
      await shutdown().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("F02 process identity validation", () => {
  function spawnDummy(): number {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    if (!child.pid) throw new Error("dummy spawn failed");
    return child.pid;
  }
  function writeOwnerFiles(dir: string, lock: Record<string, unknown>, discovery: Record<string, unknown>): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "control-center.lock"), JSON.stringify(lock));
    fs.writeFileSync(path.join(dir, "control-center.json"), JSON.stringify(discovery));
  }
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("stale/reused PID with non-Control-Center cmdline is not running and stop() never kills it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-f02-"));
    const dir = path.join(root, "data");
    const dummyPid = spawnDummy();
    const l = new ControlCenterLauncher();
    try {
      const start = readProcessStartTime(dummyPid);
      writeOwnerFiles(dir,
        { token: "t", pid: dummyPid, ts: Date.now(), ...(start ? { pidStartTime: start } : {}) },
        { pid: dummyPid, port: 43123, url: "http://127.0.0.1:43123/", ...(start ? { pidStartTime: start } : {}) });
      expect(l.getStatus({ dataDir: dir, autoStart: true, configuredPort: 0 }).running).toBe(false);
      expect(await l.stop(dir)).toEqual({ running: false, stopped: false });
      expect(alive(dummyPid)).toBe(true);
      // mismatched start time
      writeOwnerFiles(dir, { token: "t", pid: dummyPid, pidStartTime: "1" }, { pid: dummyPid, pidStartTime: "1", port: 43123 });
      expect(l.getStatus({ dataDir: dir }).running).toBe(false);
      // lock/discovery pid disagreement
      writeOwnerFiles(dir, { token: "t", pid: dummyPid }, { pid: process.pid, port: 43123 });
      expect(l.getStatus({ dataDir: dir }).running).toBe(false);
      // lock/discovery start-time disagreement
      writeOwnerFiles(dir, { token: "t", pid: dummyPid, pidStartTime: "111" }, { pid: dummyPid, pidStartTime: "222" });
      expect(l.getStatus({ dataDir: dir }).running).toBe(false);
      // legacy files without pidStartTime, dead pid
      writeOwnerFiles(dir, { token: "t", pid: 99999999 }, { pid: 99999999, port: 43123 });
      expect(l.getStatus({ dataDir: dir }).running).toBe(false);
    } finally {
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("Windows cmdline identity fails closed (never true) and stop() does not kill", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-f02win-"));
    const dir = path.join(root, "data");
    const dummyPid = spawnDummy();
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    const l = new ControlCenterLauncher();
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(cmdlineConfirmsControlCenter(dummyPid)).toBe(false);
      expect(cmdlineConfirmsControlCenter(process.pid)).toBe(false);
      const start = readProcessStartTime(dummyPid);
      writeOwnerFiles(dir,
        { token: "t", pid: dummyPid, ...(start ? { pidStartTime: start } : {}) },
        { pid: dummyPid, port: 43124, ...(start ? { pidStartTime: start } : {}) });
      expect(await l.stop(dir)).toEqual({ running: false, stopped: false });
      expect(alive(dummyPid)).toBe(true);
    } finally {
      if (descriptor) Object.defineProperty(process, "platform", descriptor);
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("main singleton recovers from a stale reused PID instead of blocking startup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-f02main-"));
    const dir = path.join(root, "data");
    const dummyPid = spawnDummy();
    try {
      const start = readProcessStartTime(dummyPid);
      writeOwnerFiles(dir,
        { token: "stale", pid: dummyPid, ts: Date.now(), ...(start ? { pidStartTime: start } : {}) },
        { pid: dummyPid, port: 43125, url: "http://127.0.0.1:43125/", ...(start ? { pidStartTime: start } : {}) });
      const handle = await startControlCenter({ dataDir: dir, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0 });
      try {
        expect(alive(dummyPid)).toBe(true);
        expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(true);
        if (process.platform !== "win32") {
          expect(fs.statSync(path.join(dir, "control-center.reissue-key")).mode & 0o777).toBe(0o600);
        }
        expect(fs.readFileSync(path.join(dir, "control-center.json"), "utf8")).not.toContain("reissue-key");
      } finally { await handle.close(); }
      expect(fs.existsSync(path.join(dir, "control-center.reissue-key"))).toBe(false);
    } finally {
      try { process.kill(dummyPid, "SIGKILL"); } catch { /* gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
