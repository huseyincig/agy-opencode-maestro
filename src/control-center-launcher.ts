import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CURRENT_PROCESS_START_TIME, isOwnerProcessAlive } from "./run-log-lock.js";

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
export type CmdlineCheckResult = "confirmed" | "different_process" | "unverifiable";

/**
 * R01: three-state identity check. "unverifiable" (Windows, or /proc+ps both
 * unavailable) is NOT proof a PID is dead or foreign — stop() must never signal
 * such a PID, and open()/ensureStarted() must fail closed (contention) rather
 * than delete its lock or start a second server in that case.
 */
const CC_BIN_RE = /^(?:control-center\.mjs|aom-control-center)$/i;
const NODE_VAL_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--max-old-space-size", "--title", "--openssl-config", "--redirect-warnings", "--cpu-prof-dir", "--heap-prof-dir"]);
function isControlCenterArgv(argv: readonly string[]): boolean {
  const tokens = argv.map((t) => t.trim()).filter(Boolean);
  const strip = (s: string): string => path.basename(s).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
  if (tokens.length === 0) return false;
  const exe = strip(tokens[0]!);
  if (CC_BIN_RE.test(exe)) return true;
  if (exe !== "node" && exe !== "nodejs") return false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (/^(?:-[ep]|--eval(?:=|$)|--print(?:=|$))/.test(tok)) return false;
    if (NODE_VAL_FLAGS.has(tok)) { i++; continue; }
    if (!tok.startsWith("-")) return CC_BIN_RE.test(strip(tok));
  }
  return false;
}
export function checkControlCenterCmdline(pid: number): CmdlineCheckResult {
  if (process.platform === "win32") return "unverifiable";
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (raw.trim()) return isControlCenterArgv(raw.split("\0")) ? "confirmed" : "different_process";
    } catch { /* fall through to ps */ }
  }
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1000 });
    const out = res.stdout ?? "";
    if (res.status === 0 && out.trim()) return isControlCenterArgv(out.trim().split(/\s+/)) ? "confirmed" : "different_process";
  } catch { /* unverifiable */ }
  return "unverifiable";
}

/** Backward-compatible boolean: only a positively confirmed cmdline counts. */
export function cmdlineConfirmsControlCenter(pid: number): boolean {
  return checkControlCenterCmdline(pid) === "confirmed";
}
interface VerifiedOwner { pid: number; port?: number; url?: string; version?: string; expectedStartTime?: string }

/** Coherent lock+discovery files (pid/start-time agreement), without any liveness/identity verdict. */
function parseOwnerFiles(dataDir: string): VerifiedOwner | null {
  const discovery = readJsonFile(path.join(dataDir, "control-center.json"));
  const lock = readJsonFile(path.join(dataDir, "control-center.lock"));
  const lockPid = typeof lock?.pid === "number" ? lock.pid : null;
  const discPid = typeof discovery?.pid === "number" ? discovery.pid : null;
  if (lockPid !== null && discPid !== null && lockPid !== discPid) return null;
  const lockStart = typeof lock?.pidStartTime === "string" ? lock.pidStartTime : undefined;
  const discStart = typeof discovery?.pidStartTime === "string" ? discovery.pidStartTime : undefined;
  if (lockStart && discStart && lockStart !== discStart) return null;
  const pid = lockPid ?? discPid;
  if (pid === null || pid <= 0) return null;
  const expectedStartTime = lockStart ?? discStart;
  const port = typeof discovery?.port === "number" ? discovery.port : undefined;
  return {
    pid, ...(expectedStartTime ? { expectedStartTime } : {}),
    ...(typeof discovery?.url === "string" ? { url: discovery.url } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(typeof discovery?.version === "string" ? { version: discovery.version } : {}),
  };
}

/** Trusted owner: live (proven start-time when recorded), cmdline-confirmed or self-embedded. */
function verifiedOwner(dataDir: string, opts: { forStop?: boolean } = {}): VerifiedOwner | null {
  const base = parseOwnerFiles(dataDir);
  if (!base || !isOwnerProcessAlive(base.pid, { expectedStartTime: base.expectedStartTime })) return null;
  const confirmed = checkControlCenterCmdline(base.pid) === "confirmed";
  // Same-process exception only for reporting an in-process embedded instance
  // whose lock this very process wrote (matching start time); never for stop().
  const selfEmbedded = base.pid === process.pid && base.expectedStartTime !== undefined && base.expectedStartTime === CURRENT_PROCESS_START_TIME;
  if (!confirmed && !selfEmbedded) return null;
  // R01/F02: stop() stays fail-closed — never signal an unverified/self PID.
  if (opts.forStop && (base.pid === process.pid || !confirmed)) return null;
  return base;
}

/**
 * Live coherent owner whose identity is confirmed OR unverifiable (never a
 * proven-different foreign process, and never this PID proven foreign).
 * Used ONLY for bounded cold-start convergence/health polling — never stop().
 */
function rawLiveOwner(dataDir: string): VerifiedOwner | null {
  const base = parseOwnerFiles(dataDir);
  if (!base || !isOwnerProcessAlive(base.pid, { expectedStartTime: base.expectedStartTime })) return null;
  if (base.pid !== process.pid && checkControlCenterCmdline(base.pid) === "different_process") return null;
  return base;
}

function secretBufferFromText(text: string): Buffer {
  const trimmed = text.trim();
  return /^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length >= 32 && trimmed.length % 2 === 0
    ? Buffer.from(trimmed, "hex") : Buffer.from(trimmed, "utf8");
}

/** Read the 0600 reissue key, failing closed on symlink, wrong mode, or foreign owner (POSIX). */
function readReissueSecret(dataDir: string): Buffer | null {
  const keyPath = path.join(dataDir, "control-center.reissue-key");
  try {
    if (process.platform === "win32") {
      // Limitation (honest): Windows has no POSIX mode/uid check here; rely on
      // the data directory ACLs. Still refuse symlinks and non-files.
      const lst = fs.lstatSync(keyPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const text = fs.readFileSync(keyPath, "utf8").trim();
      return text && text.length <= 512 && !/\s/.test(text) ? secretBufferFromText(text) : null;
    }
    const lst = fs.lstatSync(keyPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    if ((lst.mode & 0o777) !== 0o600) return null;
    if (typeof process.getuid === "function" && lst.uid !== process.getuid()) return null;
    const fd = fs.openSync(keyPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || (fst.mode & 0o777) !== 0o600 || fst.size <= 0 || fst.size > 512) return null;
      if (typeof process.getuid === "function" && fst.uid !== process.getuid()) return null;
      const buf = Buffer.alloc(fst.size);
      let off = 0;
      while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, off); if (n <= 0) break; off += n; }
      const text = buf.toString("utf8", 0, off).trim();
      return text && !/\s/.test(text) ? secretBufferFromText(text) : null;
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  } catch { return null; }
}

type ReissueAttempt =
  | { kind: "ok"; bootstrapCode: string; ttlSec: number }
  | { kind: "unreachable" }
  | { kind: "rejected" };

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
    const owner = verifiedOwner(opts.dataDir);
    if (!owner) return { running: false, autoStart, configuredPort };
    return {
      running: true, pid: owner.pid,
      ...(owner.url ? { url: owner.url } : {}),
      ...(owner.port !== undefined ? { port: owner.port, sshForwardHint: controlCenterSshForwardHint(owner.port) } : {}),
      ...(owner.version ? { version: owner.version } : {}),
      autoStart, configuredPort,
    };
  }

  async #requestReissue(owner: VerifiedOwner, dataDir: string): Promise<ReissueAttempt> {
    const secret = readReissueSecret(dataDir);
    if (!secret || secret.length === 0) return { kind: "rejected" };
    let port = owner.port;
    if (port === undefined && owner.url) {
      try {
        port = Number(new URL(owner.url).port);
      } catch {
        return { kind: "rejected" };
      }
    }
    if (!Number.isInteger(port) || (port as number) <= 0) return { kind: "rejected" };
    const ts = String(Math.floor(this.#now() / 1000));
    const nonce = crypto.randomBytes(16).toString("hex");
    const hmac = crypto.createHmac("sha256", secret).update(`${ts}.${nonce}`).digest("hex");
    return new Promise((resolve) => {
      const req = http.request({
        host: "127.0.0.1", port: port as number, method: "POST", path: "/api/auth/reissue", timeout: 2000,
        headers: {
          Host: `127.0.0.1:${port}`, "Content-Length": "0",
          "X-Maestro-Reissue-Ts": ts, "X-Maestro-Reissue-Nonce": nonce, "X-Maestro-Reissue-Hmac": hmac,
        },
      }, (res) => {
        const chunks: Buffer[] = []; let total = 0;
        res.on("data", (c: Buffer) => { total += c.length; if (total <= 8192) chunks.push(c); });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve({ kind: "rejected" });
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            if (parsed.ok === true && typeof parsed.bootstrapCode === "string" && parsed.bootstrapCode) {
              const ttlSec = typeof parsed.ttlSec === "number" && parsed.ttlSec > 0 ? parsed.ttlSec : 300;
              return resolve({ kind: "ok", bootstrapCode: parsed.bootstrapCode, ttlSec });
            }
          } catch { /* fall through */ }
          resolve({ kind: "rejected" });
        });
      });
      req.on("timeout", () => req.destroy(new Error("reissue_timeout")));
      req.on("error", () => resolve({ kind: "unreachable" }));
      req.end();
    });
  }

  #cacheReissue(owner: VerifiedOwner, attempt: Extract<ReissueAttempt, { kind: "ok" }>): void {
    const url = owner.url ?? (owner.port ? `http://127.0.0.1:${owner.port}/` : null);
    const base = url && !url.endsWith("/") ? `${url}/` : url;
    this.#cache = {
      pid: owner.pid, url: base, port: owner.port ?? null,
      bootstrapCode: attempt.bootstrapCode,
      bootstrapUrl: base ? `${base}#bootstrap=${attempt.bootstrapCode}` : null,
      issuedAtMs: this.#now(), ttlMs: attempt.ttlSec * 1000, returnedOnce: false,
    };
  }

  #probeHealth(owner: VerifiedOwner): Promise<boolean> {
    let port = owner.port;
    if (port === undefined && owner.url) { try { port = Number(new URL(owner.url).port); } catch { /* no port */ } }
    if (!Number.isInteger(port) || (port as number) <= 0) return Promise.resolve(false);
    const healthPort = port as number;
    return new Promise((resolve) => {
      const req = http.request({
        host: "127.0.0.1", port: healthPort, method: "GET", path: "/api/health", timeout: 500,
        headers: { Host: `127.0.0.1:${healthPort}` },
      }, (res) => {
        const chunks: Buffer[] = []; let total = 0;
        res.on("data", (c: Buffer) => { total += c.length; if (total <= 4096) chunks.push(c); });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(false);
          try { resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok?: unknown })?.ok === true); }
          catch { resolve(false); }
        });
      });
      req.on("timeout", () => req.destroy(new Error("health_timeout")));
      req.on("error", () => resolve(false));
      req.end();
    });
  }

  /**
   * R01 bounded convergence for cold simultaneous startup: wait (bounded) for a
   * verified owner carrying a port, or a raw live owner whose discovery port
   * answers /api/health once the reissue key has settled. Never restarts the
   * winner and never mints bootstrap codes while polling.
   */
  async #pollSettledOwner(dataDir: string, statusOpts: StatusOpts, timeoutMs: number): Promise<ControlCenterStatus | null> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const verified = this.getStatus({ dataDir, ...statusOpts });
      if (verified.running && (verified.port !== undefined || verified.url !== undefined)) return verified;
      const raw = rawLiveOwner(dataDir);
      if (raw && (raw.port !== undefined || raw.url !== undefined) && readReissueSecret(dataDir) && await this.#probeHealth(raw)) {
        return {
          running: true, pid: raw.pid,
          ...(raw.url ? { url: raw.url } : {}),
          ...(raw.port !== undefined ? { port: raw.port, sshForwardHint: controlCenterSshForwardHint(raw.port) } : {}),
          ...(raw.version ? { version: raw.version } : {}),
          ...statusOpts,
        };
      }
      if (Date.now() >= deadline) break;
      await sleep(50);
    }
    const settled = this.getStatus({ dataDir, ...statusOpts });
    return settled.running ? settled : null;
  }

  async #startInternal(bundlePath: string, opts: SpawnOpts, statusOpts: StatusOpts): Promise<ControlCenterStatus> {
    // A live lock owner already exists (incl. a mid-start winner whose
    // discovery/health have not settled, or an unverifiable live PID):
    // poll boundedly for it to settle instead of racing a second server.
    if (rawLiveOwner(opts.dataDir)) {
      const settled = await this.#pollSettledOwner(opts.dataDir, statusOpts, 3000);
      if (settled) return settled;
      if (rawLiveOwner(opts.dataDir)) return { running: false, reason: "startup_contention", ...statusOpts };
    }
    const started = await this.#spawnFresh(bundlePath, opts, statusOpts);
    if (started.running) return started;
    // Loser of a cold simultaneous start: our child observed contention /
    // already-running and exited without a ready line. Converge on the
    // winner in place (open() then reissues a code via the 0600 key).
    const settled = await this.#pollSettledOwner(opts.dataDir, statusOpts, 5000);
    if (settled) return settled;
    if (rawLiveOwner(opts.dataDir)) return { running: false, reason: "startup_contention", ...statusOpts };
    return started;
  }

  async ensureStarted(opts: SpawnOpts & { pluginRoot: string }): Promise<ControlCenterStatus> {
    const statusOpts: StatusOpts = { autoStart: opts.autoStart ?? true, configuredPort: opts.configuredPort ?? opts.port ?? 0 };
    const existing = this.getStatus({ dataDir: opts.dataDir, ...statusOpts });
    if (existing.running && (existing.port !== undefined || existing.url !== undefined)) return existing;
    if (this.#starting) return this.#starting;
    const bundlePath = path.join(opts.pluginRoot, "dist", "control-center.mjs");
    if (!fs.existsSync(bundlePath)) return { running: false, reason: "bundle_missing", ...statusOpts };
    this.#starting = this.#startInternal(bundlePath, opts, statusOpts).finally(() => { this.#starting = null; });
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
    if (status.running && status.pid && (status.port !== undefined || status.url !== undefined)) {
      // F01: healthy singleton (any launcher) — mint a fresh code in place.
      // Never stop/restart here: PID, port, and browser sessions stay intact.
      const owner: VerifiedOwner = { pid: status.pid, port: status.port, url: status.url };
      const attempt = await this.#requestReissue(owner, opts.dataDir);
      if (attempt.kind === "ok") { this.#cacheReissue(owner, attempt); return this.#credentials(statusOpts); }
      if (attempt.kind === "rejected") return { ...status, reason: "reissue_failed" };
      // unreachable: fall through and try to (re)spawn below.
    }
    const started = await this.ensureStarted({ ...opts, ...statusOpts });
    if (!started.running) return { ...started };
    const fresh = this.#cache;
    if (fresh && fresh.bootstrapCode && started.pid === fresh.pid && !fresh.returnedOnce
      && fresh.issuedAtMs + fresh.ttlMs - this.#now() >= 30_000) return this.#credentials(statusOpts);
    if (started.pid && (started.port !== undefined || started.url !== undefined)) {
      const owner: VerifiedOwner = { pid: started.pid, port: started.port, url: started.url };
      const attempt = await this.#requestReissue(owner, opts.dataDir);
      if (attempt.kind === "ok") { this.#cacheReissue(owner, attempt); return this.#credentials(statusOpts); }
      if (attempt.kind === "rejected") return { ...started, reason: "reissue_failed" };
    }
    return { ...started };
  }

  async stop(dataDir: string): Promise<ControlCenterStopResult> {
    const owner = verifiedOwner(dataDir, { forStop: true });
    if (!owner) {
      const anyPid = readJsonFile(path.join(dataDir, "control-center.lock"))?.pid;
      if (typeof anyPid !== "number" || this.#cache?.pid === anyPid) this.#cache = null;
      return { running: false, stopped: false };
    }
    const { pid, expectedStartTime } = owner;
    try { process.kill(pid, "SIGTERM"); } catch { return { running: false, stopped: !isOwnerProcessAlive(pid, { expectedStartTime }) }; }
    const deadline = Date.now() + 1500;
    while (isOwnerProcessAlive(pid, { expectedStartTime }) && Date.now() < deadline) await sleep(50);
    const stopped = !isOwnerProcessAlive(pid, { expectedStartTime });
    if (stopped) this.#cache = null;
    return { running: false, stopped };
  }
}

/** Shared instance so auto-start and aom_doctor in one MCP process reuse one cache. */
export const controlCenterLauncher = new ControlCenterLauncher();
export function getControlCenterLauncher(): ControlCenterLauncher { return controlCenterLauncher; }
