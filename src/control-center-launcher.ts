import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isOwnerProcessAlive } from "./run-log-lock.js";

// Detached Control Center lifecycle for the MCP server: only spawns the
// standalone bundle as a child process and reads its lock/discovery files.
// Bootstrap codes live only in memory here and are never persisted to disk.
export interface ControlCenterStatus {
  running: boolean; url?: string; port?: number; pid?: number; version?: string;
  autoStart: boolean; configuredPort: number; sshForwardHint?: string; reason?: string;
}
export interface ControlCenterOpenResult extends ControlCenterStatus {
  bootstrapUrl?: string; bootstrapCode?: string; expiresInSec?: number;
}
export interface ControlCenterStopResult { running: false; stopped: boolean }
interface CachedBootstrap {
  pid: number; url: string | null; port: number | null; bootstrapCode: string;
  bootstrapUrl: string | null; issuedAtMs: number; ttlMs: number; returnedOnce: boolean;
}
export interface ControlCenterLauncherOptions { now?: () => number }
export function controlCenterSshForwardHint(port: number | null | undefined): string | undefined {
  return typeof port === "number" && port > 0 ? `ssh -L ${port}:127.0.0.1:${port} <host>` : undefined;
}
function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function cmdlineConfirmsControlCenter(pid: number): boolean {
  if (process.platform === "win32") return true;
  if (process.platform === "linux") {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").includes("control-center.mjs"); }
    catch { /* fall through to ps */ }
  }
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1000 });
    return res.status === 0 && (res.stdout ?? "").includes("control-center.mjs");
  } catch { return false; }
}
type StatusOpts = { autoStart: boolean; configuredPort: number };
type SpawnOpts = { dataDir: string; port?: number; idleTimeoutSec?: number; autoStart?: boolean; configuredPort?: number };

export class ControlCenterLauncher {
  readonly #now: () => number;
  #cache: CachedBootstrap | null = null;
  #starting: Promise<ControlCenterStatus> | null = null;
  constructor(opts: ControlCenterLauncherOptions = {}) { this.#now = opts.now ?? (() => Date.now()); }

  /** Lock-free read of lock/discovery files plus PID liveness. Never exposes secrets. */
  getStatus(opts: { dataDir: string; autoStart?: boolean; configuredPort?: number }): ControlCenterStatus {
    const autoStart = opts.autoStart ?? true;
    const configuredPort = opts.configuredPort ?? 0;
    const discovery = readJsonFile(path.join(opts.dataDir, "control-center.json"));
    const lock = readJsonFile(path.join(opts.dataDir, "control-center.lock"));
    const pid = typeof lock?.pid === "number" ? lock.pid : typeof discovery?.pid === "number" ? discovery.pid : null;
    const expectedStartTime = typeof discovery?.pidStartTime === "string" ? discovery.pidStartTime : undefined;
    if (pid === null || pid <= 0 || !isOwnerProcessAlive(pid, { expectedStartTime })) return { running: false, autoStart, configuredPort };
    const port = typeof discovery?.port === "number" ? discovery.port : undefined;
    return {
      running: true, pid,
      ...(typeof discovery?.url === "string" ? { url: discovery.url } : {}),
      ...(port !== undefined ? { port, sshForwardHint: controlCenterSshForwardHint(port) } : {}),
      ...(typeof discovery?.version === "string" ? { version: discovery.version } : {}),
      autoStart, configuredPort,
    };
  }

  async ensureStarted(opts: SpawnOpts & { pluginRoot: string }): Promise<ControlCenterStatus> {
    const statusOpts: StatusOpts = { autoStart: opts.autoStart ?? true, configuredPort: opts.configuredPort ?? opts.port ?? 0 };
    const existing = this.getStatus({ dataDir: opts.dataDir, ...statusOpts });
    if (existing.running) return existing;
    if (this.#starting) return this.#starting;
    const bundlePath = path.join(opts.pluginRoot, "dist", "control-center.mjs");
    if (!fs.existsSync(bundlePath)) return { running: false, reason: "bundle_missing", ...statusOpts };
    this.#starting = this.#spawnFresh(bundlePath, opts, statusOpts).finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #spawnFresh(bundlePath: string, opts: SpawnOpts, statusOpts: StatusOpts): Promise<ControlCenterStatus> {
    const child = spawn(process.execPath, [
      bundlePath, "--data-dir", opts.dataDir, "--port", String(opts.port ?? 0),
      "--idle-timeout", String(opts.idleTimeoutSec ?? 1800), "--no-open", "--json-ready",
    ], {
      detached: true,
      // Never inherit the MCP server's cwd: after a plugin reinstall it can point at a deleted
      // directory, which makes the child crash on startup. dataDir always exists (Maestro owns it).
      cwd: opts.dataDir,
      stdio: ["ignore", "pipe", "ignore"],
    });
    child.on("error", () => undefined);
    let ready: Record<string, unknown>;
    try {
      ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error("ready_timeout")), 5000);
        const fail = (err: Error) => { clearTimeout(timer); reject(err); };
        child.stdout?.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const newline = buffer.indexOf("\n");
          if (newline === -1) return;
          try { const parsed = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>; clearTimeout(timer); resolve(parsed); }
          catch { fail(new Error("ready_invalid_json")); }
        });
        child.stdout?.on("end", () => fail(new Error("ready_eof")));
        child.on("exit", () => fail(new Error("ready_eof")));
      });
    } catch {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.unref(); } catch { /* ignore */ }
      return { running: false, reason: "spawn_failed", ...statusOpts };
    }
    try { child.stdout?.destroy(); } catch { /* ignore */ }
    try { child.unref(); } catch { /* ignore */ }
    const ttlSec = typeof ready.ttlSec === "number" && ready.ttlSec > 0 ? ready.ttlSec : 300;
    this.#cache = {
      pid: typeof ready.pid === "number" ? ready.pid : (child.pid ?? 0),
      url: typeof ready.url === "string" ? ready.url : null,
      port: typeof ready.port === "number" ? ready.port : null,
      bootstrapCode: typeof ready.bootstrapCode === "string" ? ready.bootstrapCode : "",
      bootstrapUrl: typeof ready.bootstrapUrl === "string" ? ready.bootstrapUrl : null,
      issuedAtMs: this.#now(), ttlMs: ttlSec * 1000, returnedOnce: false,
    };
    const status = this.getStatus({ dataDir: opts.dataDir, ...statusOpts });
    if (status.running) return status;
    return {
      running: true,
      ...(this.#cache.url ? { url: this.#cache.url } : {}),
      ...(this.#cache.port !== null ? { port: this.#cache.port, sshForwardHint: controlCenterSshForwardHint(this.#cache.port) } : {}),
      ...(this.#cache.pid > 0 ? { pid: this.#cache.pid } : {}),
      ...statusOpts,
    };
  }

  #credentials(statusOpts: StatusOpts): ControlCenterOpenResult {
    const cache = this.#cache;
    if (!cache || !cache.bootstrapCode) return { running: false, reason: "bundle_missing", ...statusOpts };
    cache.returnedOnce = true;
    return {
      running: true,
      ...(cache.url ? { url: cache.url } : {}),
      ...(cache.port !== null ? { port: cache.port } : {}),
      ...(cache.pid > 0 ? { pid: cache.pid } : {}),
      bootstrapUrl: cache.bootstrapUrl ?? undefined, bootstrapCode: cache.bootstrapCode,
      expiresInSec: Math.max(0, Math.ceil((cache.issuedAtMs + cache.ttlMs - this.#now()) / 1000)),
      sshForwardHint: controlCenterSshForwardHint(cache.port), ...statusOpts,
    };
  }

  async open(opts: SpawnOpts & { pluginRoot: string }): Promise<ControlCenterOpenResult> {
    const statusOpts: StatusOpts = { autoStart: opts.autoStart ?? true, configuredPort: opts.configuredPort ?? opts.port ?? 0 };
    const status = this.getStatus({ dataDir: opts.dataDir, ...statusOpts });
    const cache = this.#cache;
    if (status.running && cache && status.pid === cache.pid && !cache.returnedOnce
      && cache.issuedAtMs + cache.ttlMs - this.#now() >= 30_000) return this.#credentials(statusOpts);
    if (status.running) await this.stop(opts.dataDir);
    const started = await this.ensureStarted({ ...opts, ...statusOpts });
    return started.running ? this.#credentials(statusOpts) : { ...started };
  }

  async stop(dataDir: string): Promise<ControlCenterStopResult> {
    const discovery = readJsonFile(path.join(dataDir, "control-center.json"));
    const lock = readJsonFile(path.join(dataDir, "control-center.lock"));
    const pid = typeof lock?.pid === "number" ? lock.pid : typeof discovery?.pid === "number" ? discovery.pid : null;
    if (pid === null || pid <= 0 || !isOwnerProcessAlive(pid)) {
      if (!pid || this.#cache?.pid === pid) this.#cache = null;
      return { running: false, stopped: false };
    }
    if (!cmdlineConfirmsControlCenter(pid)) return { running: false, stopped: false };
    try { process.kill(pid, "SIGTERM"); } catch { return { running: false, stopped: !isOwnerProcessAlive(pid) }; }
    const deadline = Date.now() + 1500;
    while (isOwnerProcessAlive(pid) && Date.now() < deadline) await sleep(50);
    const stopped = !isOwnerProcessAlive(pid);
    if (stopped) this.#cache = null;
    return { running: false, stopped };
  }
}

/** Shared instance so auto-start and aom_doctor in one MCP process reuse one cache. */
export const controlCenterLauncher = new ControlCenterLauncher();
export function getControlCenterLauncher(): ControlCenterLauncher { return controlCenterLauncher; }
