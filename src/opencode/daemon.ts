import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { redactText, writeFileAtomicPrivate } from "../security.js";
import { buildAuthHeaders, isSupportedV2Major, parseMajorVersion, readServiceRegistration, resolveOpencodeBinary } from "./process-helpers.js";
import { getProcessStartIdentity, isPidRunning, terminateOwnedPid, terminateOwnedProcess, verifyOpencodeServeProcess } from "./process.js";

export { isSupportedV2Major, parseMajorVersion, readServiceRegistration, resolveOpencodeBinary, type ServiceRegistration } from "./process-helpers.js";
export { verifyOpencodeServeProcess } from "./process.js";

export interface DaemonEndpoint {
  url: string;
  headers: Record<string, string>;
  source: "env" | "service" | "managed";
  pid?: number;
}

export interface DaemonHealthProbe {
  binary: string | null;
  version: string | null;
  v2Compatible: boolean;
  endpoint: DaemonEndpoint | null;
  error?: string;
}

interface ManagedSpawn {
  child: ChildProcess;
  spawnState: { error: Error | null };
  getStderrTail: () => string;
}

export interface DaemonState { pid: number; ownerPid: number; startId?: string; ownerStartId?: string; url?: string; startedAt?: string }

interface EndpointHealth { ok: boolean; version?: string; timedOut?: boolean }

interface EndpointEvaluation {
  endpoint: DaemonEndpoint | null;
  failure: "version" | "timeout" | "error" | null;
}

const RESERVED_PORTS = new Set([4096, 4097, 44098, 44099]);

function isTimeoutError(err: unknown): boolean { return (err as { name?: string } | null)?.name === "TimeoutError"; }

async function isEndpointHealthy(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 2500,
): Promise<EndpointHealth> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/api/info`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    let body: { version?: string };
    try { body = (await res.json()) as { version?: string }; }
    catch { await res.body?.cancel().catch(() => undefined); return { ok: false }; }
    return { ok: true, version: typeof body.version === "string" ? body.version : undefined };
  } catch (err) {
    return { ok: false, timedOut: isTimeoutError(err) };
  }
}

async function findFreeNonReservedPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => { const addr = srv.address(); srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0)); });
    });
    if (port > 1024 && !RESERVED_PORTS.has(port)) return port;
  }
  throw new Error("Could not allocate a free loopback port for OpenCode server.");
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class OpenCodeDaemonManager {
  private readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private activeEndpoint: DaemonEndpoint | null = null;
  private inflightEnsure: Promise<DaemonEndpoint> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private managedChild: ChildProcess | null = null;
  private managedChildStartId: string | undefined;
  readonly orphanWarnings: string[] = [];
  readonly orphanReapPromise: Promise<void>;
  constructor(opts: { dataDir: string; env?: NodeJS.ProcessEnv }) {
    this.dataDir = opts.dataDir;
    this.env = opts.env ?? process.env;
    this.orphanReapPromise = this.reapOrphanDaemon().catch((err) => {
      this.orphanWarnings.push(`Orphan recovery failed: ${(err as Error).message ?? String(err)}`);
    });
  }
  private get daemonStatePath(): string {
    return path.join(this.dataDir, "daemon.json");
  }
  private assertNotShuttingDown(): void { if (this.shuttingDown) throw new Error("OpenCode daemon manager is shutting down."); }
  private readDaemonState(): DaemonState | null {
    if (!fs.existsSync(this.daemonStatePath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.daemonStatePath, "utf8")) as Partial<DaemonState>;
      if (typeof raw.pid !== "number" || typeof raw.ownerPid !== "number") return null;
      return {
        pid: raw.pid, ownerPid: raw.ownerPid, startId: raw.startId, ownerStartId: raw.ownerStartId,
        ...(typeof raw.url === "string" ? { url: raw.url } : {}),
        ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
      };
    } catch {
      return null;
    }
  }
  private isOwnerProcessAlive(state: DaemonState): boolean {
    if (state.ownerPid === process.pid) return true;
    if (!isPidRunning(state.ownerPid)) return false;
    if (state.ownerStartId) {
      const currentStartId = getProcessStartIdentity(state.ownerPid);
      if (currentStartId !== null && currentStartId !== state.ownerStartId) return false;
    }
    return true;
  }
  private removeOwnedDaemonState(childPid: number | undefined, expectedStartId?: string): void {
    // N48 + E2-05: Only unlink daemon.json if it still records this exact owned PID and start identity.
    if (!childPid || !fs.existsSync(this.daemonStatePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.daemonStatePath, "utf8")) as { pid?: unknown; startId?: unknown };
      if (parsed.pid === childPid && parsed.startId === expectedStartId) fs.unlinkSync(this.daemonStatePath);
    } catch { /* preserve unreadable or foreign owner state */ }
  }
  /**
   * F12 + F71: Only signal an orphan PID when the recorded start identity AND the exact
   * `opencode serve` command line both match. Legacy records without a start identity are
   * ambiguous and are never signalled. Ownership state is removed only after termination
   * is confirmed; otherwise the record is retained with a warning.
   */
  private async reapOrphanDaemon(): Promise<void> {
    const state = this.readDaemonState();
    if (!state) return;
    if (this.isOwnerProcessAlive(state)) return;
    if (!isPidRunning(state.pid)) {
      this.removeOwnedDaemonState(state.pid, state.startId);
      return;
    }
    if (!state.startId) {
      this.orphanWarnings.push(`Skipped terminating stale daemon PID ${state.pid}: legacy ownership record has no reliable start identity.`);
      return;
    }
    if (!verifyOpencodeServeProcess(state.pid, state.startId)) {
      this.orphanWarnings.push(`Skipped terminating stale daemon PID ${state.pid} because its command line and start identity no longer match an owned "opencode serve" process.`);
      return;
    }
    const { exited } = await terminateOwnedPid(state.pid, { termTimeoutMs: 1500, killTimeoutMs: 1000 });
    if (exited) {
      this.removeOwnedDaemonState(state.pid, state.startId);
      return;
    }
    this.orphanWarnings.push(`Orphaned OpenCode daemon PID ${state.pid} could not be confirmed terminated; retaining ownership state.`);
  }
  private isManagedChildRunning(): boolean {
    return Boolean(this.managedChild && this.managedChild.exitCode === null && this.managedChild.signalCode === null);
  }
  private isManagedChildAlive(): boolean {
    return this.isManagedChildRunning() && (this.managedChild?.pid ? isPidRunning(this.managedChild.pid) : true);
  }
  private shouldRecoverManagedChild(isManaged: boolean): boolean {
    return isManaged && this.isManagedChildAlive() && !this.shuttingDown;
  }
  private async evaluateEndpointHealth(active: DaemonEndpoint, isManaged: boolean): Promise<EndpointEvaluation> {
    let timedOut = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const check = await isEndpointHealthy(active.url, active.headers, attempt === 0 ? 2500 : 3000);
      if (check.ok) {
        const major = parseMajorVersion(check.version ?? "").major;
        // F33: revalidate live v2 major compatibility even on a cached endpoint.
        return isSupportedV2Major(major) ? { endpoint: active, failure: null } : { endpoint: null, failure: "version" };
      }
      timedOut = check.timedOut === true;
      if (attempt === 0 && this.shouldRecoverManagedChild(isManaged)) {
        // Give a live managed daemon a second chance before treating one probe as fatal.
        await sleep(300);
        continue;
      }
      break;
    }
    return { endpoint: null, failure: timedOut ? "timeout" : "error" };
  }
  /**
   * F33: A single transient timeout must not kill a healthy managed daemon. Retry the live
   * health check for a bounded grace period; return the endpoint only if it actually recovers.
   */
  private async graceRecoverManagedEndpoint(active: DaemonEndpoint): Promise<DaemonEndpoint | null> {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !this.shuttingDown) {
      await sleep(400);
      if (!this.isManagedChildRunning()) return null;
      const check = await isEndpointHealthy(active.url, active.headers, 1500);
      if (check.ok) {
        return isSupportedV2Major(parseMajorVersion(check.version ?? "").major) ? active : null;
      }
      if (!check.timedOut) return null;
    }
    return null;
  }
  private async refreshActiveEndpoint(): Promise<DaemonEndpoint | null> {
    const active = this.activeEndpoint;
    if (!active) return null;
    const isManaged = active.source === "managed";
    const evaluation = await this.evaluateEndpointHealth(active, isManaged);
    this.assertNotShuttingDown();
    if (evaluation.endpoint) return evaluation.endpoint;
    if (evaluation.failure === "version") {
      this.activeEndpoint = null;
      if (isManaged && this.managedChild) await this.terminateManagedChild(this.managedChild);
      this.assertNotShuttingDown();
      throw new Error(`OpenCode endpoint ${active.url} is no longer a supported OpenCode v2.x server; refusing cached endpoint.`);
    }
    if (evaluation.failure === "timeout" && isManaged && this.isManagedChildAlive()) {
      const recovered = await this.graceRecoverManagedEndpoint(active);
      this.assertNotShuttingDown();
      if (recovered) return recovered;
    }
    // F33: never return a cached endpoint after a failed health recheck.
    this.activeEndpoint = null;
    if (isManaged && this.managedChild && evaluation.failure !== "timeout") {
      await this.terminateManagedChild(this.managedChild);
    }
    this.assertNotShuttingDown();
    return null;
  }
  async ensureEndpoint(): Promise<DaemonEndpoint> {
    this.assertNotShuttingDown();
    // Let orphan recovery finish before any new state is written, avoiding stale-state races.
    await this.orphanReapPromise;
    this.assertNotShuttingDown();
    if (this.inflightEnsure) {
      return this.inflightEnsure;
    }
    // B11 + D037: Single-flight check; NEVER kill a healthy managed daemon on a single transient health timeout.
    this.inflightEnsure = this.ensureEndpointOnce().finally(() => { this.inflightEnsure = null; });
    return this.inflightEnsure;
  }
  private async ensureEndpointOnce(): Promise<DaemonEndpoint> {
    const refreshed = await this.refreshActiveEndpoint();
    if (refreshed) return refreshed;
    this.assertNotShuttingDown();
    return this.resolveOrStartEndpoint();
  }
  private assertV2Version(versionStr: string | undefined, contextLabel: string): void {
    const parsed = parseMajorVersion(versionStr ?? "");
    if (!isSupportedV2Major(parsed.major)) {
      throw new Error(
        `OpenCode version "${parsed.version ?? "unknown"}" detected at ${contextLabel}; Antigravity OpenCode Maestro requires verified OpenCode v2.x.`,
      );
    }
  }
  private async resolveOrStartEndpoint(): Promise<DaemonEndpoint> {
    this.assertNotShuttingDown();
    // 1. Explicit env override
    const envEndpoint = await this.resolveEnvEndpoint();
    this.assertNotShuttingDown();
    if (envEndpoint) return envEndpoint;
    // 2. Discover running local OpenCode v2 background service
    const serviceEndpoint = await this.resolveServiceEndpoint();
    this.assertNotShuttingDown();
    if (serviceEndpoint) return serviceEndpoint;
    // 3. Spawn a private authenticated loopback OpenCode v2 server
    return this.startManagedEndpoint();
  }
  private async resolveEnvEndpoint(): Promise<DaemonEndpoint | null> {
    const envUrl = this.env.OPENCODE_SERVER_URL?.trim();
    if (!envUrl) return null;
    const url = envUrl.replace(/\/+$/, "");
    const headers = buildAuthHeaders(
      this.env.OPENCODE_PASSWORD || this.env.OPENCODE_SERVER_PASSWORD,
      this.env.OPENCODE_SERVER_TOKEN,
      this.env.OPENCODE_SERVER_USERNAME || "opencode",
    );
    const check = await isEndpointHealthy(url, headers);
    this.assertNotShuttingDown();
    if (!check.ok) {
      throw new Error(`OPENCODE_SERVER_URL (${url}) is unreachable or failed /api/info health check.`);
    }
    this.assertV2Version(check.version, `OPENCODE_SERVER_URL (${url})`);
    this.activeEndpoint = { url, headers, source: "env" };
    return this.activeEndpoint;
  }
  private async resolveServiceEndpoint(): Promise<DaemonEndpoint | null> {
    const reg = readServiceRegistration(this.env);
    if (!reg) return null;
    const headers = buildAuthHeaders(reg.password, undefined, reg.username);
    const check = await isEndpointHealthy(reg.url, headers);
    this.assertNotShuttingDown();
    if (!check.ok) return null;
    this.assertV2Version(check.version, `OpenCode service (${reg.url})`);
    this.activeEndpoint = { url: reg.url, headers, source: "service", pid: reg.pid };
    return this.activeEndpoint;
  }
  private async startManagedEndpoint(): Promise<DaemonEndpoint> {
    this.assertNotShuttingDown();
    const binary = resolveOpencodeBinary(this.env);
    if (!binary) {
      throw new Error("OpenCode v2 binary not found in PATH or standard locations. Install OpenCode v2 (https://opencode.ai) or set OPENCODE_SERVER_URL.");
    }
    const versionInfo = this.getBinaryVersion(binary);
    if (!isSupportedV2Major(versionInfo.major)) {
      throw new Error(`OpenCode version "${versionInfo.version ?? "unknown"}" detected at ${binary}; Antigravity OpenCode Maestro requires verified OpenCode v2.x.`);
    }
    if (this.managedChild) {
      const { exited } = await this.terminateManagedChild(this.managedChild);
      this.assertNotShuttingDown();
      if (!exited) {
        throw new Error("Previous managed OpenCode daemon could not be confirmed terminated before restart.");
      }
    }
    const port = await findFreeNonReservedPort();
    this.assertNotShuttingDown();
    const password = crypto.randomBytes(24).toString("hex");
    const url = `http://127.0.0.1:${port}`;
    const headers = buildAuthHeaders(password, undefined, "opencode");
    const spawned = this.spawnManagedServer(binary, port, password);
    return this.waitForManagedEndpoint(spawned, binary, url, headers);
  }
  private spawnManagedServer(binary: string, port: number, password: string): ManagedSpawn {
    this.assertNotShuttingDown();
    const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      stdio: ["ignore", "pipe", "pipe"], shell: false, detached: process.platform !== "win32",
      env: { ...this.env, OPENCODE_PASSWORD: password },
    });
    let stderrTail = "";
    const spawnState: { error: Error | null } = { error: null };
    child.on("error", (err) => { spawnState.error = err; });
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => { stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2048); });
    this.managedChild = child;
    // F34: persist PID + start identity immediately after spawn, before HTTP startup/hydration.
    this.writeManagedDaemonState(child);
    return { child, spawnState, getStderrTail: () => stderrTail };
  }
  private async waitForManagedEndpoint(spawned: ManagedSpawn, binary: string, url: string, headers: Record<string, string>): Promise<DaemonEndpoint> {
    const { child, spawnState, getStderrTail } = spawned;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (this.shuttingDown) {
        await this.terminateManagedChild(child);
        throw new Error("OpenCode daemon startup aborted due to shutdown.");
      }
      if (spawnState.error) {
        if (this.managedChild === child) this.managedChild = null;
        throw new Error(`Failed to spawn OpenCode server (${binary}): ${redactText(spawnState.error.message)}`);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        if (this.managedChild === child) this.managedChild = null;
        const exitDesc = child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`;
        throw new Error(`Private OpenCode server exited early (${exitDesc}): ${redactText(getStderrTail().trim())}`);
      }
      if (await this.tryFinishManagedStartup(child, url, headers)) return this.activeEndpoint as DaemonEndpoint;
      await sleep(250);
    }
    await this.terminateManagedChild(child);
    throw new Error(`Timed out waiting for private OpenCode server on ${url}.`);
  }
  private async tryFinishManagedStartup(child: ChildProcess, url: string, headers: Record<string, string>): Promise<boolean> {
    const check = await isEndpointHealthy(url, headers, 1000);
    if (!check.ok) return false;
    if (this.shuttingDown) {
      await this.terminateManagedChild(child);
      throw new Error("OpenCode daemon startup aborted due to shutdown.");
    }
    // N47: Verify the LIVE /api/info server reports a compatible v2.x version before publishing.
    const liveVer = parseMajorVersion(check.version ?? "");
    if (!isSupportedV2Major(liveVer.major)) {
      await this.terminateManagedChild(child);
      throw new Error(`OpenCode live server version "${liveVer.version ?? "unknown"}" at ${url} is not compatible; requires v2.x.`);
    }
    await this.hydrateModelCatalog(url, headers);
    if (this.shuttingDown) {
      await this.terminateManagedChild(child);
      throw new Error("OpenCode daemon startup aborted due to shutdown.");
    }
    this.writeManagedDaemonState(child, url);
    this.activeEndpoint = { url, headers, source: "managed", pid: child.pid };
    return true;
  }
  private async hydrateModelCatalog(url: string, headers: Record<string, string>): Promise<void> {
    const hydrateUntil = Date.now() + 3500;
    let providerProbed = false;
    while (Date.now() < hydrateUntil && !this.shuttingDown) {
      let emptyModels = false;
      try {
        const mRes = await fetch(`${url}/api/model`, { headers, signal: AbortSignal.timeout(1000) });
        if (mRes.ok) {
          const payload = (await mRes.json()) as { data?: unknown } | unknown[];
          const arr = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
          if (arr.length > 0) break;
          emptyModels = true;
        }
      } catch { /* retry until hydrated */ }
      if (emptyModels && !providerProbed) {
        providerProbed = true;
        try {
          const pRes = await fetch(`${url}/api/provider`, { headers, signal: AbortSignal.timeout(1000) });
          await pRes.body?.cancel().catch(() => undefined);
        } catch { /* best-effort provider hydration; re-check model next */ }
        continue;
      }
      await sleep(250);
    }
  }
  private writeManagedDaemonState(child: ChildProcess, url?: string): void {
    const startId = child.pid ? getProcessStartIdentity(child.pid) : null;
    if (startId) this.managedChildStartId = startId;
    const ownerStartId = getProcessStartIdentity(process.pid);
    const state: Record<string, unknown> = {
      pid: child.pid,
      ownerPid: process.pid,
      ...(ownerStartId ? { ownerStartId } : {}),
      ...(startId ? { startId } : {}),
      ...(url ? { url } : {}),
      startedAt: new Date().toISOString(),
    };
    writeFileAtomicPrivate(this.daemonStatePath, JSON.stringify(state, null, 2));
  }
  private getBinaryVersion(binary: string): { version: string | null; major: number | null } {
    try {
      const out = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
      return parseMajorVersion(out);
    } catch {
      return { version: null, major: null };
    }
  }
  async probeHealth(): Promise<DaemonHealthProbe> {
    const binary = resolveOpencodeBinary(this.env);
    const ver = binary ? this.getBinaryVersion(binary) : { version: null, major: null };
    try {
      const endpoint = await this.ensureEndpoint();
      const infoCheck = await isEndpointHealthy(endpoint.url, endpoint.headers, 2500);
      this.assertNotShuttingDown();
      if (!infoCheck.ok) {
        // F33: a failed live recheck must not be reported as a healthy cached endpoint.
        return {
          binary,
          version: ver.version,
          v2Compatible: isSupportedV2Major(ver.major),
          endpoint: null,
          error: `OpenCode endpoint ${endpoint.url} failed live /api/info health recheck.`,
        };
      }
      const liveVer = parseMajorVersion(infoCheck.version ?? "");
      const compatible = isSupportedV2Major(liveVer.major);
      return {
        binary,
        version: liveVer.version ?? ver.version,
        v2Compatible: compatible,
        endpoint: compatible ? endpoint : null,
        ...(compatible ? {} : { error: `OpenCode endpoint ${endpoint.url} is not a supported v2.x server.` }),
      };
    } catch (err) {
      return { binary, version: ver.version, v2Compatible: isSupportedV2Major(ver.major), endpoint: null, error: redactText((err as Error).message) };
    }
  }
  private async terminateManagedChild(child: ChildProcess): Promise<{ exited: boolean }> {
    // D038: Confirm exit BEFORE clearing managedChild ownership or removing daemonStatePath.
    const expectedStartId = this.managedChild === child ? this.managedChildStartId : undefined;
    const { exited } = await terminateOwnedProcess(child);
    if (exited) {
      if (this.managedChild === child) {
        this.managedChild = null;
        this.managedChildStartId = undefined;
      }
      this.removeOwnedDaemonState(child.pid, expectedStartId);
    } else {
      this.orphanWarnings.push(`Managed OpenCode daemon PID ${child.pid ?? "unknown"} could not be confirmed terminated after SIGKILL.`);
    }
    return { exited };
  }
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      await this.orphanReapPromise.catch(() => undefined);
      if (this.inflightEnsure) await this.inflightEnsure.catch(() => undefined);
      if (this.managedChild) await this.terminateManagedChild(this.managedChild);
      this.activeEndpoint = null;
    })();
    return this.shutdownPromise;
  }
}
