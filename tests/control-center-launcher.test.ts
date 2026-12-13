import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ControlCenterLauncher, controlCenterLauncher } from "../src/control-center-launcher.js";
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

  it("second open cleanly restarts and issues a fresh code, then stop removes lock/discovery", async () => {
    const reopened = await launcher.open({ dataDir, pluginRoot });
    expect(reopened.running).toBe(true);
    expect(reopened.pid).not.toBe(firstPid);
    expect(reopened.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/);
    expect(reopened.bootstrapCode).not.toBe(firstCode);
    expect(reopened.expiresInSec).toBeGreaterThan(240);
    expect(reopened.expiresInSec).toBeLessThanOrEqual(300);
    const stopped = await launcher.stop(dataDir);
    expect(stopped).toEqual({ running: false, stopped: true });
    await waitForFilesGone(dataDir);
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
      expect(reopened.controlCenter.pid).not.toBe(opened.controlCenter.pid);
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
