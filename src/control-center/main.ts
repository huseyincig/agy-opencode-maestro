import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_VERSION } from "../version.js";
import { isPathInsideDir, resolveCanonicalPath, writeFileAtomic } from "../security.js";
import { acquireIndexLock, releaseIndexLock, isOwnerProcessAlive, CURRENT_PROCESS_START_TIME, type IndexLockHandle, type IndexLockOptions } from "../run-log-lock.js";
import { createControlCenterServer, type ControlCenterServerHandle } from "./server.js";
import type { ControlCenterAuth } from "./auth.js";
import { createControlCenterRouter, type ControlCenterRouterDeps } from "./router.js";
import { loadControlCenterAssets } from "./assets.js";
import { ApiError, WorkspaceAuthorizer, buildWorkspaceId } from "./security/project.js";
import { createSnapshotWatcher, type SnapshotWatcher } from "./snapshot/watcher.js";
import { buildSnapshot } from "./snapshot/build.js";
import { readActiveLeases } from "./readers/locks.js";
import { createIndexReader } from "./readers/index-file.js";
import { createConfigAndDoctorReader } from "./readers/config.js";
import { NativeSessionResolver } from "./native/resolve.js";

// Standalone Control Center CLI (dist/control-center.mjs): 5-step dataDir
// discovery, per-dataDir singleton lock + discovery file, startup banner
// with the one-time bootstrap code, clean idle/signal shutdown. The MCP
// bundle (dist/server.mjs) never imports this module.

export interface ControlCenterCliOptions {
  dataDir?: string; workspaces: string[]; port: number; socketPath?: string;
  host: string; idleTimeoutSec: number; allowHosts: string[]; noOpen: boolean; help: boolean; jsonReady: boolean;
}
export interface StartControlCenterOptions {
  dataDir?: string; argv?: string[]; env?: NodeJS.ProcessEnv; homeDir?: string; cwd?: string;
  workspace?: string | string[]; workspaces?: string[]; workspaceRoots?: string[]; workspacePaths?: string[];
  port?: number; socket?: string; socketPath?: string; host?: string;
  idleTimeoutSec?: number; idleTimeoutMs?: number; idleTimeout?: number;
  allowHost?: string | string[]; allowHosts?: string[]; noOpen?: boolean; open?: boolean;
  version?: string; protocolVersion?: string; instanceId?: string;
  auth?: ControlCenterAuth; authOptions?: any; issueBootstrapOnCreate?: boolean;
  assets?: any; indexHtml?: string; watcher?: SnapshotWatcher | any;
  nativeResolver?: any; nativeSessionResolver?: any; configReader?: any; doctorReader?: any; configDoctorReader?: any;
  doctorResolver?: any; runLogs?: any; buildSnapshot?: any; getSnapshot?: any; snapshot?: any; indexReader?: any;
  opencodeVersion?: string | null; now?: () => number; reissueSecret?: string | Buffer | null;
  stdout?: { write: (text: string) => unknown }; stdoutWrite?: (text: string) => void;
  printStartup?: boolean; quiet?: boolean; jsonReady?: boolean; installSignalHandlers?: boolean; maxSseClients?: number;
  lockOptions?: IndexLockOptions;
  [key: string]: any;
}
export interface ControlCenterHandle {
  serverHandle: ControlCenterServerHandle; server: ControlCenterServerHandle["server"];
  auth: ControlCenterServerHandle["auth"]; bootstrapCode: string | null;
  url: string | null; port: number | null; socketPath: string | null;
  dataDir: string; workspaceRoots: string[]; workspaces: string[];
  version: string; protocolVersion: string; instanceId: string;
  watcher: SnapshotWatcher; router: ReturnType<typeof createControlCenterRouter>;
  lockPath: string; discoveryPath: string; startedAt: string;
  close(): Promise<void>; touchActivity(): void; lastActivityAt(): number;
}
export class ControlCenterAlreadyRunningError extends Error {
  readonly code = "control_center_already_running";
  readonly url: string | null; readonly dataDir: string; readonly pid: number | null;
  constructor(dataDir: string, url: string | null, pid: number | null) {
    super("Control Center is already running for this data directory");
    this.name = "ControlCenterAlreadyRunningError"; this.url = url; this.dataDir = dataDir; this.pid = pid;
  }
}

export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;
export function assertLoopbackHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if ((LOOPBACK_HOSTS as readonly string[]).includes(normalized)) return normalized === "localhost" ? "localhost" : host.trim();
  throw new Error(
    `Invalid --host value: ${host} (only loopback hosts are supported: ${LOOPBACK_HOSTS.join(", ")}; `
    + "use ssh -L forwarding or --socket for remote access)",
  );
}
function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid --port value: ${raw}`);
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port value: ${raw}`);
  return port;
}
export function parseControlCenterArgs(argv: string[]): ControlCenterCliOptions {
  const out: ControlCenterCliOptions = { workspaces: [], port: 0, host: "127.0.0.1", idleTimeoutSec: 1800, allowHosts: [], noOpen: false, help: false, jsonReady: false };
  const take = (flag: string, inline: string | undefined, i: number): [string, number] => {
    if (inline !== undefined) return [inline, i];
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`Flag ${flag} requires a value`);
    return [next, i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    let v: string; let ni: number;
    switch (flag) {
      case "--help": case "-h": out.help = true; break;
      case "--no-open": out.noOpen = true; break;
      case "--json-ready": out.jsonReady = true; break;
      case "--data-dir": [v, ni] = take(flag, inline, i); out.dataDir = v; i = ni; break;
      case "--workspace": [v, ni] = take(flag, inline, i); if (!v.trim()) throw new Error("Flag --workspace requires a non-empty value"); out.workspaces.push(v); i = ni; break;
      case "--port": [v, ni] = take(flag, inline, i); out.port = parsePort(v); i = ni; break;
      case "--socket": [v, ni] = take(flag, inline, i); out.socketPath = v; i = ni; break;
      case "--idle-timeout": {
        [v, ni] = take(flag, inline, i); i = ni;
        const sec = Number(v); if (!Number.isFinite(sec) || sec < 0) throw new Error(`Invalid --idle-timeout value: ${v}`);
        out.idleTimeoutSec = sec; break;
      }
      case "--allow-host": [v, ni] = take(flag, inline, i); out.allowHosts.push(v); i = ni; break;
      case "--host": [v, ni] = take(flag, inline, i); out.host = assertLoopbackHost(v); i = ni; break;
      default: throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return out;
}
export const parseArgs = parseControlCenterArgs;

export function formatControlCenterHelp(version: string = PLUGIN_VERSION): string {
  return [
    `agy-opencode-maestro Control Center v${version}`, "", "Usage: aom-control-center [options]", "", "Options:",
    "  --data-dir <path>       Maestro data directory (runs/, locks/, config.json)",
    "  --workspace <path>      Authorized workspace root (repeatable; default: workspaces found in the data directory)",
    "  --port <num>            Loopback TCP port (default 0 = ephemeral)",
    "  --host <host>           Loopback bind host (127.0.0.1, localhost, or ::1; default 127.0.0.1; use ssh -L or --socket for remote access)",
    "  --socket <path>         Unix socket path instead of TCP (0600)",
    "  --idle-timeout <sec>    Seconds of inactivity before shutdown (default 1800; 0 disables)",
    "  --allow-host <host>     Extra allowed Host header value (repeatable)",
    "  --no-open               Accepted for compatibility; Control Center never opens a browser automatically (open the printed URL)",
    "  --json-ready            Print a single JSON ready line (url/port/pid/bootstrap) instead of the text banner",
    "  --help, -h              Show this help and exit", "",
  ].join("\n");
}
export const controlCenterHelp = formatControlCenterHelp;

export interface ResolveDataDirOptions {
  explicit?: string; dataDir?: string; cliDataDir?: string;
  env?: NodeJS.ProcessEnv; homeDir?: string; home?: string; cwd?: string;
}
function hasMarker(dir: string): boolean {
  try { return fs.existsSync(path.join(dir, "runs", "index.json")) || fs.existsSync(path.join(dir, "config.json")); } catch { return false; }
}
function ensurePrivateDataDir(dir: string): void {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existed && process.platform !== "win32") {
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore chmod errors on virtual filesystems */ }
  }
}
/** 5-step discovery: --data-dir -> env -> ~/.gemini/... -> ~/.config/... (then XDG data) -> cwd with a Maestro marker -> plugin default. */
export function resolveDataDir(opts: ResolveDataDirOptions | string = {}): string {
  const o: ResolveDataDirOptions = typeof opts === "string" ? { explicit: opts } : opts;
  const env = o.env ?? process.env;
  const explicit = o.explicit ?? o.dataDir ?? o.cliDataDir;
  if (explicit?.trim()) return path.resolve(explicit.trim());
  const envDir = env.AOM_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim();
  if (envDir) return path.resolve(envDir);
  const home = o.homeDir ?? o.home ?? (env !== process.env && env.HOME?.trim() ? env.HOME.trim() : os.homedir());
  const geminiDir = path.join(home, ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro");
  if (hasMarker(geminiDir)) return geminiDir;
  const configDir = path.join(home, ".config", "agy-opencode-maestro");
  if (hasMarker(configDir)) return configDir;
  const xdgDir = path.join(env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"), "agy-opencode-maestro");
  if (hasMarker(xdgDir)) return xdgDir;
  const cwd = o.cwd ?? process.cwd();
  if (hasMarker(cwd)) return path.resolve(cwd);
  return geminiDir;
}
export const resolveControlCenterDataDir = resolveDataDir;
export const discoverDataDir = resolveDataDir;

function readJsonFile(p: string): Record<string, unknown> | null {
  try { const v = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>; return v && typeof v === "object" ? v : null; } catch { return null; }
}

export type CmdlineCheckResult = "confirmed" | "different_process" | "unverifiable";

/**
 * R01: three-state identity check. "unverifiable" (Windows, or /proc+ps both
 * unavailable) is NOT proof of death/reuse — callers must fail closed on it
 * and never reclaim or signal the PID on that basis alone.
 */
const CC_BIN_RE = /^(?:control-center\.mjs|aom-control-center)$/i;
const NODE_VAL_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--max-old-space-size", "--title", "--openssl-config", "--redirect-warnings", "--cpu-prof-dir", "--heap-prof-dir"]);
function isControlCenterArgv(argv: readonly string[]): boolean {
  const tokens = argv.map((t) => t.trim()).filter(Boolean); if (tokens.length === 0) return false;
  const strip = (s: string): string => path.basename(s).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
  const exe = strip(tokens[0]!); if (CC_BIN_RE.test(exe)) return true; if (exe !== "node" && exe !== "nodejs") return false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!; if (/^(?:-[ep]|--eval(?:=|$)|--print(?:=|$))/.test(tok)) return false;
    if (NODE_VAL_FLAGS.has(tok)) { i++; continue; } if (!tok.startsWith("-")) return CC_BIN_RE.test(strip(tok));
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

export function cmdlineConfirmsControlCenter(pid: number): boolean {
  return checkControlCenterCmdline(pid) === "confirmed";
}

/**
 * R01 reclaim predicate for the singleton lock, evaluated by acquireIndexLock
 * against the exact lock snapshot it captured. A live foreign PID is reclaimable
 * only when proven dead / start-time-mismatched, or proven to be a different
 * process by cmdline (which subsumes the no-start-time case). "confirmed" and
 * "unverifiable" live owners are NEVER reclaimable.
 */
function isReclaimableControlCenterLock(info: { pid: number; pidStartTime?: string }): boolean {
  if (!info.pid || info.pid <= 0 || info.pid === process.pid) return false;
  if (!isOwnerProcessAlive(info.pid, { expectedStartTime: info.pidStartTime })) return true;
  return checkControlCenterCmdline(info.pid) === "different_process";
}

function writePrivateReissueKey(filePath: string, secret: string): void {
  try { const st = fs.lstatSync(filePath); if (st.isSymbolicLink() || !st.isFile()) fs.unlinkSync(filePath); } catch { /* absent */ }
  try { fs.unlinkSync(filePath); } catch { /* absent */ }
  fs.writeFileSync(filePath, `${secret}\n`, { mode: 0o600 });
  if (process.platform !== "win32") { try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ } }
}
export function createDerivedAuthorizer(getRecords: () => any[]): any {
  const roots = (): string[] => {
    const out: string[] = [];
    for (const rec of getRecords()) {
      const c = typeof rec?.cwd === "string" && rec.cwd ? rec.cwd : typeof rec?.lockRoot === "string" ? rec.lockRoot : null;
      if (c && !out.includes(c)) out.push(c);
    }
    return out;
  };
  const idForPath = (candidate: string): string | null => {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    try {
      const matches = roots().filter((root) => isPathInsideDir(candidate, root)).map((root) => resolveCanonicalPath(root));
      const best = matches.sort((a, b) => b.length - a.length)[0];
      return buildWorkspaceId(best ?? resolveCanonicalPath(candidate));
    } catch { return null; }
  };
  return {
    workspaceIdForPath: idForPath, workspaceIdForCwd: idForPath,
    workspaceIds: () => roots().map((r) => buildWorkspaceId(resolveCanonicalPath(r))),
    listWorkspaces: () => roots().map((r) => ({ workspaceId: buildWorkspaceId(resolveCanonicalPath(r)) })),
    rootForWorkspaceId: (id: string) => roots().map((r) => resolveCanonicalPath(r)).find((r) => buildWorkspaceId(r) === id) ?? null,
    isAuthorized: (c: string) => idForPath(c) !== null,
    verifyRecordCwd: (record: { cwd?: unknown; lockRoot?: unknown }) => {
      const c = typeof record.cwd === "string" && record.cwd ? record.cwd : typeof record.lockRoot === "string" ? record.lockRoot : null;
      if (!c) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
      const workspaceId = idForPath(c);
      if (!workspaceId) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      return { workspaceId, cwd: resolveCanonicalPath(c) };
    },
  };
}

export function formatStartupBanner(info: { url: string | null; socketPath: string | null; port: number | null; bootstrapCode: string | null; version?: string }): string {
  const lines = [`agy-opencode-maestro Control Center v${info.version ?? PLUGIN_VERSION}`];
  if (info.socketPath) {
    lines.push(`Control Center listening on unix socket ${info.socketPath}`, `Remote access: ssh -L 8383:${info.socketPath} <host>`);
  } else if (info.url && info.port !== null) {
    lines.push(`Control Center listening on ${info.url}`, `Remote access: ssh -L ${info.port}:127.0.0.1:${info.port} <host>`);
  }
  if (info.bootstrapCode) {
    lines.push(`One-time bootstrap code: ${info.bootstrapCode}`);
    if (info.url) lines.push(`Open: ${info.url}#bootstrap=${info.bootstrapCode}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function startControlCenter(opts: StartControlCenterOptions = {}): Promise<ControlCenterHandle> {
  const env = opts.env ?? process.env;
  const cli = opts.argv ? parseControlCenterArgs(opts.argv) : null;
  if (cli?.help) throw new Error("help requested");
  const cwd = opts.cwd ?? process.cwd();
  const dataDir = path.resolve(opts.dataDir ?? cli?.dataDir ?? resolveDataDir({ env, homeDir: opts.homeDir, cwd }));
  const explicitRoots = [
    ...(Array.isArray(opts.workspace) ? opts.workspace : opts.workspace ? [opts.workspace] : []),
    ...(opts.workspaces ?? []), ...(opts.workspaceRoots ?? []), ...(opts.workspacePaths ?? []), ...(cli?.workspaces ?? []),
  ].filter((w): w is string => typeof w === "string" && w.trim().length > 0);
  const allowHosts = [
    ...(Array.isArray(opts.allowHost) ? opts.allowHost : opts.allowHost ? [opts.allowHost] : []),
    ...(opts.allowHosts ?? []), ...(cli?.allowHosts ?? []),
  ];
  const port = opts.port ?? cli?.port ?? 0;
  const socketPath = opts.socketPath ?? opts.socket ?? cli?.socketPath;
  const idleTimeoutMs = opts.idleTimeoutMs !== undefined ? Math.max(0, Math.trunc(opts.idleTimeoutMs))
    : opts.idleTimeoutSec !== undefined ? Math.max(0, Math.round(opts.idleTimeoutSec * 1000))
    : opts.idleTimeout !== undefined ? Math.max(0, Math.round(opts.idleTimeout * 1000))
    : Math.max(0, Math.round((cli?.idleTimeoutSec ?? 1800) * 1000));
  const version = opts.version ?? PLUGIN_VERSION;
  const protocolVersion = opts.protocolVersion ?? "1";
  const writeOut: (t: string) => void = opts.stdoutWrite ?? (opts.stdout ? (t: string) => { opts.stdout?.write(t); } : (t: string) => { process.stdout.write(t); });

  const resolvedHost = assertLoopbackHost(opts.host ?? cli?.host ?? "127.0.0.1");
  ensurePrivateDataDir(dataDir);
  const lockPath = path.join(dataDir, "control-center.lock");
  const discoveryPath = path.join(dataDir, "control-center.json");
  const lockRaw = readJsonFile(lockPath); const discRaw = readJsonFile(discoveryPath);
  const lockPid = typeof lockRaw?.pid === "number" && Number.isInteger(lockRaw.pid) ? lockRaw.pid : null;
  const discPid = typeof discRaw?.pid === "number" && Number.isInteger(discRaw.pid) ? discRaw.pid : null;
  const lockStart = typeof lockRaw?.pidStartTime === "string" ? lockRaw.pidStartTime : undefined;
  const discStart = typeof discRaw?.pidStartTime === "string" ? discRaw.pidStartTime : undefined;
  const existingPid = lockPid ?? discPid;
  const expectedStartTime = lockStart ?? discStart;
  const coherent = !(lockPid !== null && discPid !== null && lockPid !== discPid) && !(lockStart && discStart && lockStart !== discStart);
  // R01 fast path ONLY (no mutation): a coherent live owner that is not proven
  // to be a different process — confirmed, self, or unverifiable (Windows) —
  // is a live singleton. Unverifiable identity is never treated as death.
  // Incoherence alone (e.g. discovery not yet written during a cold start)
  // must never authorize deleting a live owner's lock; acquireIndexLock below
  // re-evaluates the exact lock snapshot atomically instead.
  const liveSingleton = existingPid !== null && existingPid > 0 && coherent
    && isOwnerProcessAlive(existingPid, { expectedStartTime })
    && (existingPid === process.pid || checkControlCenterCmdline(existingPid) !== "different_process");
  if (liveSingleton) {
    const url = discRaw?.url;
    throw new ControlCenterAlreadyRunningError(dataDir, typeof url === "string" ? url : null, existingPid);
  }
  let lock: IndexLockHandle;
  try {
    lock = acquireIndexLock(lockPath, {
      ...opts.lockOptions,
      isStaleLock: isReclaimableControlCenterLock,
    });
  }
  catch {
    const disc = readJsonFile(discoveryPath); const pid = readJsonFile(lockPath)?.pid;
    throw new ControlCenterAlreadyRunningError(dataDir, typeof disc?.url === "string" ? disc.url : null, typeof pid === "number" ? pid : null);
  }

  // F01: reissue secret lives only in this 0600 file (never discovery JSON);
  // written after lock acquisition so a losing starter cannot overwrite it.
  const reissueKeyPath = path.join(dataDir, "control-center.reissue-key");
  const requestedSecret = opts.reissueSecret === undefined ? crypto.randomBytes(32).toString("hex") : opts.reissueSecret;
  const reissueSecretText = requestedSecret === null ? null
    : Buffer.isBuffer(requestedSecret) ? requestedSecret.toString("hex") : String(requestedSecret).trim();
  let serverReissueSecret: string | null = reissueSecretText;
  if (reissueSecretText) {
    try { writePrivateReissueKey(reissueKeyPath, reissueSecretText); } catch { serverReissueSecret = null; }
  }

  let watcher!: SnapshotWatcher;
  let router!: ReturnType<typeof createControlCenterRouter>;
  let serverHandle!: ControlCenterServerHandle;
  try {
  const indexReader = opts.indexReader ?? createIndexReader(dataDir);
  const getRecords = (): any[] => {
    try {
      const r = indexReader as any;
      const res = typeof r.readRecords === "function" ? r.readRecords() : typeof r.read === "function" ? r.read() : [];
      return Array.isArray(res) ? res : res && Array.isArray(res.records) ? res.records : [];
    } catch { return []; }
  };
  const providedAuthorizer = (opts as Record<string, any>).authorizer ?? (opts as Record<string, any>).workspaceAuthorizer;
  const snapshotAuthorizer = providedAuthorizer ?? (explicitRoots.length > 0 ? new WorkspaceAuthorizer(explicitRoots) : createDerivedAuthorizer(getRecords));
  // In derived mode the router derives authorization from index records itself;
  // only pass an explicit authorizer when the caller supplied one or roots were given.
  const routerAuthorizer = providedAuthorizer ?? (explicitRoots.length > 0 ? snapshotAuthorizer : undefined);
  const safeLeases = (): any[] => { try { return readActiveLeases(dataDir) as any[]; } catch { return []; } };
  const buildFn = typeof opts.buildSnapshot === "function" ? opts.buildSnapshot
    : typeof opts.getSnapshot === "function" ? opts.getSnapshot
    : () => buildSnapshot({ dataDir, authorizer: snapshotAuthorizer, leases: safeLeases(), explicitWorkspace: explicitRoots.length > 0 || providedAuthorizer != null });
  watcher = opts.watcher ?? createSnapshotWatcher({ dataDir, buildFn, ...(opts.maxSseClients ? { maxClients: opts.maxSseClients } : {}) });
  const nativeResolver = opts.nativeResolver ?? opts.nativeSessionResolver ?? new NativeSessionResolver({ dataDir, env });
  const configReader = opts.configReader ?? opts.doctorReader ?? opts.configDoctorReader
    ?? createConfigAndDoctorReader({ dataDir, resolver: opts.doctorResolver ?? nativeResolver });
  const routerDeps: ControlCenterRouterDeps = {
    ...(opts as Record<string, any>), dataDir, watcher, snapshotWatcher: watcher, authorizer: routerAuthorizer,
    nativeResolver, nativeSessionResolver: nativeResolver, configReader, doctorReader: configReader,
    indexReader, buildSnapshot: buildFn, version, protocolVersion,
  };
  if (explicitRoots.length > 0) routerDeps.workspaceRoots = explicitRoots;
  router = createControlCenterRouter(routerDeps);
  serverHandle = createControlCenterServer({
    ...(opts.auth ? { auth: opts.auth } : { authOptions: { ...opts.authOptions, sessionStorePath: opts.authOptions?.sessionStorePath ?? path.join(dataDir, "control-center.sessions.json") } }),
    issueBootstrapOnCreate: opts.issueBootstrapOnCreate ?? true, handleApi: router,
    assets: opts.assets ?? loadControlCenterAssets({ dir: path.dirname(fileURLToPath(import.meta.url)) }),
    ...(opts.indexHtml ? { indexHtml: opts.indexHtml } : {}), allowHosts,
    host: resolvedHost, port,
    ...(socketPath ? { socketPath: path.resolve(socketPath) } : {}),
    idleTimeoutMs: 0, version, protocolVersion,
    ...(opts.instanceId ? { instanceId: opts.instanceId } : {}), ...(opts.now ? { now: opts.now } : {}),
    reissueSecret: serverReissueSecret,
  });
  } catch (err) {
    if (watcher) { try { await watcher.close(); } catch { /* best effort */ } }
    try { if (reissueSecretText && fs.readFileSync(reissueKeyPath, "utf8").trim() === reissueSecretText) fs.unlinkSync(reissueKeyPath); } catch { /* none */ }
    try { releaseIndexLock(lock); } catch { /* best effort */ }
    throw err;
  }

  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let closePromise: Promise<void> | null = null;
  let signalHandler: (() => void) | null = null;
  const startedAt = new Date((opts.now ?? Date.now)()).toISOString();
  async function doClose(): Promise<void> {
    if (idleTimer) clearInterval(idleTimer); idleTimer = null;
    if (signalHandler) { process.off("SIGINT", signalHandler); process.off("SIGTERM", signalHandler); signalHandler = null; }
    try { await watcher.close(); } catch { /* best effort */ }
    try { await serverHandle.close(); } catch { /* best effort */ }
    try { const d = readJsonFile(discoveryPath); if (!d || d.pid === process.pid) fs.unlinkSync(discoveryPath); } catch { /* gone */ }
    try {
      if (reissueSecretText && fs.readFileSync(reissueKeyPath, "utf8").trim() === reissueSecretText) fs.unlinkSync(reissueKeyPath);
    } catch { /* gone */ }
    try { releaseIndexLock(lock); } catch { /* best effort */ }
  }
  const handle: ControlCenterHandle = {
    serverHandle, server: serverHandle.server, auth: serverHandle.auth, bootstrapCode: serverHandle.bootstrapCode,
    url: null, port: null, socketPath: socketPath ? path.resolve(socketPath) : null,
    dataDir, workspaceRoots: explicitRoots, workspaces: explicitRoots, version, protocolVersion,
    instanceId: serverHandle.instanceId, watcher, router, lockPath, discoveryPath, startedAt,
    close: () => closePromise ?? (closePromise = doClose()),
    touchActivity: () => serverHandle.touchActivity(), lastActivityAt: () => serverHandle.lastActivityAt(),
  };
  try {
    const listened = await serverHandle.listen();
    handle.url = listened.url; handle.port = listened.port; handle.socketPath = listened.socketPath;
    writeFileAtomic(discoveryPath, `${JSON.stringify({
      pid: process.pid, url: listened.url,
      ...(listened.socketPath ? { socketPath: listened.socketPath } : {}),
      ...(listened.port !== null ? { port: listened.port } : {}),
      instanceId: serverHandle.instanceId, startedAt, version, protocolVersion,
      ...(CURRENT_PROCESS_START_TIME ? { pidStartTime: CURRENT_PROCESS_START_TIME } : {}),
    }, null, 2)}\n`, { fileMode: 0o600 });
  } catch (err) { await handle.close().catch(() => undefined); throw err; }

  if (opts.installSignalHandlers === true) {
    signalHandler = () => { void handle.close(); };
    process.on("SIGINT", signalHandler); process.on("SIGTERM", signalHandler);
  }
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      try { if (typeof (watcher as any).clientCount === "function" && (watcher as any).clientCount() > 0) { serverHandle.touchActivity(); return; } } catch { /* elapsed check */ }
      if ((opts.now ?? Date.now)() - serverHandle.lastActivityAt() >= idleTimeoutMs) void handle.close();
    }, Math.min(1000, Math.max(25, Math.trunc(idleTimeoutMs / 4))));
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }
  if (opts.printStartup !== false && opts.quiet !== true) {
    if (opts.jsonReady === true || cli?.jsonReady === true) {
      const sshCommand = handle.socketPath ? `ssh -L 8383:${handle.socketPath} <host>`
        : handle.port !== null ? `ssh -L ${handle.port}:127.0.0.1:${handle.port} <host>` : null;
      writeOut(`${JSON.stringify({
        ready: true, url: handle.url, port: handle.port, pid: process.pid, bootstrapCode: handle.bootstrapCode,
        bootstrapUrl: handle.bootstrapCode && handle.url ? `${handle.url}#bootstrap=${handle.bootstrapCode}` : null,
        ttlSec: 300, sshCommand,
      })}\n`);
    } else {
      writeOut(formatStartupBanner({ url: handle.url, socketPath: handle.socketPath, port: handle.port, bootstrapCode: handle.bootstrapCode, version }));
    }
  }
  return handle;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  runtime: { stdout?: { write: (t: string) => unknown }; stderr?: { write: (t: string) => unknown }; env?: NodeJS.ProcessEnv; homeDir?: string; cwd?: string } = {},
): Promise<number> {
  const writeOut = (t: string) => { (runtime.stdout ?? process.stdout).write(t); };
  const writeErr = (t: string) => { (runtime.stderr ?? process.stderr).write(t); };
  let cli: ControlCenterCliOptions;
  try { cli = parseControlCenterArgs(argv); } catch (err) { writeErr(`${err instanceof Error ? err.message : String(err)}\n`); return 1; }
  if (cli.help) { writeOut(formatControlCenterHelp()); return 0; }
  try {
    await startControlCenter({
      dataDir: cli.dataDir, workspace: cli.workspaces.length > 0 ? cli.workspaces : undefined,
      port: cli.port, socketPath: cli.socketPath, host: cli.host, idleTimeoutSec: cli.idleTimeoutSec,
      allowHosts: cli.allowHosts, noOpen: cli.noOpen, jsonReady: cli.jsonReady,
      env: runtime.env ?? process.env, homeDir: runtime.homeDir, cwd: runtime.cwd ?? process.cwd(),
      stdout: runtime.stdout, installSignalHandlers: true,
    });
    return 0;
  } catch (err) {
    if (err instanceof ControlCenterAlreadyRunningError) {
      writeOut(err.url ? `Control Center already running at ${err.url}\n` : "Control Center is already running for this data directory\n");
      return 0;
    }
    writeErr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

export function isMainEntry(entryPath: string | undefined, modulePath: string): boolean {
  if (!entryPath) return false;
  try { return fs.realpathSync(entryPath) === fs.realpathSync(modulePath); }
  catch { return path.resolve(entryPath) === path.resolve(modulePath); }
}
export const isMain = isMainEntry(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) void (async () => { const code = await main(); if (code !== 0) process.exit(code); })();
export default startControlCenter;
