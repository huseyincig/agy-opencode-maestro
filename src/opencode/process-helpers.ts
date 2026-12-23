import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatModelRef } from "../security.js";
import type { ModelInfo, ModelRef } from "../types.js";

// ---------------------------------------------------------------------------
// Process identity (F12/F71): argv-based matching instead of loose substrings.
// ---------------------------------------------------------------------------

export function readProcessArgv(pid: number): string[] | null {
  try {
    if (process.platform === "linux") {
      const cmdlinePath = `/proc/${pid}/cmdline`;
      if (!fs.existsSync(cmdlinePath)) return null;
      const tokens = fs.readFileSync(cmdlinePath, "utf8").split("\0").filter((t) => t.length > 0);
      return tokens.length > 0 ? tokens : null;
    }
    if (process.platform === "darwin" || process.platform === "freebsd") {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      return out ? out.split(/\s+/) : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function getProcessGroupId(pid: number): number | null {
  try {
    if (process.platform === "linux") {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = raw.lastIndexOf(")");
      if (rparen === -1) return null;
      const fields = raw.slice(rparen + 2).trim().split(/\s+/);
      // After comm/state: ppid, pgrp (field 5 overall).
      const pgrp = Number(fields[2]);
      return Number.isInteger(pgrp) ? pgrp : null;
    }
    if (process.platform === "darwin" || process.platform === "freebsd") {
      const out = execFileSync("ps", ["-p", String(pid), "-o", "pgid="], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const pgid = Number(out);
      return Number.isInteger(pgid) ? pgid : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * F71: An OpenCode daemon is `opencode serve ...` — argv[0] must identify the
 * opencode executable and `serve` must be an exact argument token. A Node
 * script that merely mentions "opencode" and "serve" in argv must not match.
 */
export function isOpencodeServeArgv(argv: string[]): boolean {
  if (argv.length < 2) return false;
  const exe = argv[0].replace(/\\/g, "/");
  const base = exe.slice(exe.lastIndexOf("/") + 1);
  if (!/^opencode(?:\.exe)?$/i.test(base)) return false;
  const args = argv.slice(1);
  if (!args.includes("serve")) return false;
  const portIdx = args.indexOf("--port");
  if (portIdx !== -1 && !/^\d+$/.test(args[portIdx + 1] ?? "")) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Binary discovery (F35) and version gating (D040).
// ---------------------------------------------------------------------------

const SHIM_EXTENSIONS = new Set([".cmd", ".bat", ".ps1"]);

function isWindowsShim(filePath: string): boolean {
  return process.platform === "win32" && SHIM_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function windowsOpencodeCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [
    path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
    path.join(localAppData, "Programs", "@opencodedesktop", "resources", "opencode-cli.exe"),
    path.join(home, ".opencode", "bin", "opencode.exe"),
  ];
}

function defaultOpencodeCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  if (process.platform === "win32") return windowsOpencodeCandidates(env, home);
  return [path.join(home, ".opencode", "bin", "opencode"), "/usr/local/bin/opencode", "/usr/bin/opencode"];
}

function pathOpencodeCandidates(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, process.platform === "win32" ? "opencode.exe" : "opencode"));
}

export function isRunnableOpencodeFile(candidate: string): boolean {
  if (!candidate || isWindowsShim(candidate)) return false;
  try {
    // F35: symlinks are followed; the resolved target must be a regular file
    // and, on POSIX, actually executable so a dead candidate cannot mask a
    // valid later installation.
    if (!fs.statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOpencodeBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.HOME || os.homedir();
  const candidates = [env.OPENCODE_BIN?.trim(), ...defaultOpencodeCandidates(env, home), ...pathOpencodeCandidates(env)];
  for (const candidate of candidates) {
    if (candidate && isRunnableOpencodeFile(candidate)) return candidate;
  }
  return null;
}

export function parseMajorVersion(versionOutput: string): { version: string | null; major: number | null } {
  const match = versionOutput.match(/(\d+)\.(\d+)\.(\d+(?:-[A-Za-z0-9.-]+)?)/);
  if (!match) return { version: null, major: null };
  return { version: match[0], major: Number.parseInt(match[1], 10) };
}

export function isSupportedV2Major(major: number | null): boolean {
  // D040: Require verified OpenCode v2.x (unknown/null and v1/unsupported majors are NOT assumed compatible).
  return major === 2;
}

// ---------------------------------------------------------------------------
// Service registration discovery.
// ---------------------------------------------------------------------------

export interface ServiceRegistration {
  url: string;
  password?: string;
  username?: string;
  pid?: number;
  version?: string;
}

export function sanitizeAuthUsername(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.includes(":") || /[\x00-\x1f\x7f]/.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return trimmed;
}

function resolveServiceHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

function serviceRegistrationCandidates(env: NodeJS.ProcessEnv): string[] {
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    return [path.join(xdg, "opencode", "service.json")];
  }
  return [path.join(resolveServiceHome(env), ".local", "state", "opencode", "service.json")];
}

function parseServiceRegistration(filePath: string): ServiceRegistration | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (typeof parsed.url !== "string" || !parsed.url.startsWith("http")) return null;
    const username = sanitizeAuthUsername(parsed.username);
    return {
      url: parsed.url.replace(/\/+$/, ""),
      password: typeof parsed.password === "string" ? parsed.password : undefined,
      ...(username ? { username } : {}),
      pid: typeof parsed.pid === "number" ? parsed.pid : undefined,
      version: typeof parsed.version === "string" ? parsed.version : undefined,
    };
  } catch {
    return null;
  }
}

export function readServiceRegistration(env: NodeJS.ProcessEnv = process.env): ServiceRegistration | null {
  for (const filePath of Array.from(new Set(serviceRegistrationCandidates(env)))) {
    const registration = parseServiceRegistration(filePath);
    if (registration) return registration;
  }
  return null;
}

export function buildAuthHeaders(password?: string, bearerToken?: string, username = "opencode"): Record<string, string> {
  if (bearerToken) return { authorization: `Bearer ${bearerToken}` };
  if (password) {
    const safeUsername = sanitizeAuthUsername(username) ?? "opencode";
    const encoded = Buffer.from(`${safeUsername}:${password}`, "utf8").toString("base64");
    return { authorization: `Basic ${encoded}` };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Model payload normalization.
// ---------------------------------------------------------------------------

interface NormalizedModelIds { providerID: string; modelID: string; fullId: string }

function isModelMarkedFree(raw: Record<string, unknown>, id: string, name: string): boolean {
  if (raw.isFree === true || raw.free === true) return true;
  if (/(?:^|[-_/.])free$/i.test(id) || /\bfree\b/i.test(name)) return true;
  if (Array.isArray(raw.tags) && raw.tags.some((t) => String(t).toLowerCase() === "free")) return true;
  return false;
}

function extractModelIds(raw: Record<string, unknown>): NormalizedModelIds | null {
  const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : "";
  const rawModelID = typeof raw.modelID === "string" ? raw.modelID.trim() : typeof raw.id === "string" ? raw.id.trim() : "";
  if (!providerID || !rawModelID) return null;

  // A17: Keep providerID and modelID distinct; a slash inside modelID (e.g. openrouter's "anthropic/claude-...")
  // does NOT mean providerID is already prefixed. Only strip an exact leading `${providerID}/` prefix if duplicated.
  const dupPrefix = `${providerID}/`;
  const modelID = rawModelID.startsWith(dupPrefix) ? rawModelID.slice(dupPrefix.length) : rawModelID;
  if (!modelID) return null;
  return { providerID, modelID, fullId: formatModelRef({ providerID, modelID }) };
}

function supportsModelTools(raw: Record<string, unknown>): boolean {
  const modelType = typeof raw.type === "string" ? raw.type.toLowerCase() : "chat";
  const isChat = modelType === "chat" || modelType === "";
  const cap = raw.capabilities as Record<string, unknown> | undefined;
  return isChat && (typeof cap?.tools === "boolean" ? cap.tools : raw.tool_call === true);
}

function variantId(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  const rec = entry as Record<string, unknown> | null;
  return rec && typeof rec === "object" && typeof rec.id === "string" ? rec.id : null;
}

function normalizeVariants(raw: Record<string, unknown>): string[] {
  const rawVariants = raw.variants;
  if (Array.isArray(rawVariants)) return rawVariants.map(variantId).filter((v): v is string => v !== null);
  if (rawVariants && typeof rawVariants === "object") return Object.keys(rawVariants as Record<string, unknown>);
  return [];
}

function stringField(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function readDefaultModelRef(data: Record<string, unknown>): ModelRef | null {
  const providerID = stringField(data.providerID, "");
  const modelID = typeof data.modelID === "string" ? data.modelID : stringField(data.id, "");
  if (!providerID || !modelID) return null;
  const variant = stringField(data.variant, "") || undefined;
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}

function normalizeInputModalities(raw: Record<string, unknown>): string[] | undefined {
  const cap = raw.capabilities as Record<string, unknown> | undefined;
  const rawInput = cap?.input;
  if (!Array.isArray(rawInput)) return undefined;
  const mods = Array.from(
    new Set(
      rawInput
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length > 0),
    ),
  );
  return mods;
}

export function normalizeModel(raw: Record<string, unknown>): ModelInfo | null {
  const ids = extractModelIds(raw);
  if (!ids) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : ids.fullId;
  const limit = raw.limit as Record<string, unknown> | undefined;
  const contextLimit = typeof limit?.context === "number" ? limit.context : undefined;
  const inputModalities = normalizeInputModalities(raw);
  return {
    id: ids.fullId,
    providerID: ids.providerID,
    modelID: ids.modelID,
    name,
    isFree: isModelMarkedFree(raw, ids.modelID, name),
    contextLimit,
    supportsTools: supportsModelTools(raw),
    ...(inputModalities ? { inputModalities } : {}),
    variants: normalizeVariants(raw),
  };
}

// ---------------------------------------------------------------------------
// Session payload validation (F45-client).
// ---------------------------------------------------------------------------

export interface SessionDiffEntry {
  path?: string;
  file?: string;
  additions?: number;
  deletions?: number;
}

export function validateDiffEntry(sessionID: string, item: unknown): SessionDiffEntry {
  if (!item || typeof item !== "object") throw new Error(`OpenCode /api/session/${sessionID}/diff returned malformed diff entry.`);
  const rec = item as Record<string, unknown>;
  const p = typeof rec.path === "string" ? rec.path.trim() : "";
  const f = typeof rec.file === "string" ? rec.file.trim() : "";
  if (!p && !f) throw new Error(`OpenCode /api/session/${sessionID}/diff returned diff entry missing path/file.`);
  // F45: normalize both representations so an entry with only `file` still
  // yields a usable `path` (and vice versa) for downstream consumers.
  const resolved = p || f;
  const out: SessionDiffEntry = { path: resolved, file: f || resolved };
  if (typeof rec.additions === "number") out.additions = rec.additions;
  if (typeof rec.deletions === "number") out.deletions = rec.deletions;
  return out;
}

export function parseActiveSessionEntry(item: unknown): string {
  if (typeof item === "string" && item.trim().length > 0) return item.trim();
  if (item && typeof item === "object") {
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : typeof rec.sessionID === "string" ? rec.sessionID.trim() : "";
    if (id.length > 0) return id;
  }
  throw new Error("OpenCode /api/session/active returned malformed session entry.");
}

export function parseActiveSessionMap(payload: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const [key, val] of Object.entries(payload)) {
    if (!key.trim() || !val || typeof val !== "object" || typeof (val as Record<string, unknown>).type !== "string") {
      throw new Error("OpenCode /api/session/active returned malformed active-session map entry.");
    }
    ids.push(key.trim());
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Structured HTTP error metadata (F44/F68) and abort propagation (F58).
// ---------------------------------------------------------------------------

export interface QuotaErrorMeta {
  type?: string;
  code?: string;
  retryAfterMs?: number;
  message?: string;
}

interface QuotaAccumulator {
  types: string[];
  codes: string[];
  retryAfterMs?: number;
  message?: string;
}

function collectQuotaFields(value: unknown, depth: number, acc: QuotaAccumulator): void {
  if (!value || typeof value !== "object" || depth > 3) return;
  const rec = value as Record<string, unknown>;
  if (typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0) {
    acc.retryAfterMs = rec.retryAfterMs;
  }
  if (typeof rec.type === "string" && rec.type.trim()) acc.types.push(rec.type.trim());
  if (typeof rec.code === "string" && rec.code.trim()) acc.codes.push(rec.code.trim());
  if (typeof rec.message === "string" && !acc.message) acc.message = rec.message;
  for (const key of ["error", "data", "details", "cause", "body"]) {
    collectQuotaFields(rec[key], depth + 1, acc);
  }
}

function pickQuotaLabel(values: string[], preferred: RegExp): string | undefined {
  return values.find((value) => preferred.test(value)) ?? values[0];
}

export function extractQuotaMeta(body: string): QuotaErrorMeta | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const acc: QuotaAccumulator = { types: [], codes: [] };
  collectQuotaFields(parsed, 0, acc);
  const type = pickQuotaLabel(acc.types, /limit|quota/i);
  const code = pickQuotaLabel(acc.codes, /limit|quota|rate/i);
  if (!type && !code && acc.retryAfterMs === undefined) return null;
  return {
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
    ...(acc.retryAfterMs !== undefined ? { retryAfterMs: acc.retryAfterMs } : {}),
    ...(acc.message ? { message: acc.message } : {}),
  };
}

export function formatQuotaMeta(meta: QuotaErrorMeta): string {
  return ` [quota ${JSON.stringify(meta)}]`;
}
