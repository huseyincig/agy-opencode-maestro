import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRef } from "./types.js";

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{1,128}$/;

const SECRET_TEXT_PATTERNS: RegExp[] = [
  /(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"',;]+/gi,
  /\b(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}/g,
  /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{12,}/g,
  /\bsk-(?:ant-api\d+-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /([?&](?:api_?key|access_?token|client_?secret|token|password|secret)=)[^&\s]+/gi,
];

const SECRET_KEY_RE =
  /(?:^|[_-]|(?=[A-Z]))(password|passwd|secret(?:[_-]?(?:key|value))?|token|(?:api|private|access|signing|encryption)[_-]?key|authorization|auth|cookie|credential)$|^x-opencode-[a-z-]+$/i;

export function parseModelString(raw: string): ModelRef {
  const trimmed = raw.trim();
  if (!trimmed || !MODEL_ID_RE.test(trimmed)) {
    throw new Error(`Invalid model identifier: "${raw}"`);
  }
  const hashIdx = trimmed.indexOf("#");
  let base = trimmed;
  let variant: string | undefined;
  if (hashIdx !== -1) {
    base = trimmed.slice(0, hashIdx);
    variant = trimmed.slice(hashIdx + 1);
    if (!variant || variant.includes("#") || variant.includes("/")) {
      throw new Error(`Invalid model variant in: "${raw}"`);
    }
  }
  const slashIdx = base.indexOf("/");
  if (slashIdx <= 0 || slashIdx === base.length - 1) {
    throw new Error(`Model must use "provider/model[#variant]" format: "${raw}"`);
  }
  const providerID = base.slice(0, slashIdx);
  const modelID = base.slice(slashIdx + 1);
  if (!providerID || !modelID) {
    throw new Error(`Model must use "provider/model[#variant]" format: "${raw}"`);
  }
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}

export function formatModelRef(ref: ModelRef): string {
  return ref.variant ? `${ref.providerID}/${ref.modelID}#${ref.variant}` : `${ref.providerID}/${ref.modelID}`;
}

export function redactText(text: string): string {
  let out = text;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === "string" && prefix.length > 0 && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function redactExcerpt(text: string, maxOut = 300, scan = 2048): string {
  if (!text) return "";
  const cappedScan = Math.max(scan, maxOut + 256);
  const redacted = redactText(text.slice(0, cappedScan));
  return redacted.slice(0, maxOut);
}

export function redactValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") {
    return redactText(value) as T;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value as object)) {
    return "[Circular]" as T;
  }
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen)) as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, seen);
      }
    }
    return out as T;
  } finally {
    seen.delete(value as object);
  }
}

function canonicalIfExists(abs: string): string | null {
  try {
    return fs.realpathSync(abs);
  } catch {
    return null;
  }
}

function lstatOrNull(cursor: string): fs.Stats | null {
  try {
    return fs.lstatSync(cursor);
  } catch {
    return null;
  }
}

function resolveSymlinkTarget(cursor: string, missingParts: string[], depth: number): string {
  const linkTarget = fs.readlinkSync(cursor);
  const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget);
  const canonicalTarget = resolveCanonicalPath(resolvedTarget, depth + 1);
  return path.join(canonicalTarget, ...missingParts);
}

/**
 * Walks upward from a non-existent path until it finds an existing ancestor, then
 * reconstructs the canonical form by resolving symlinks along the way.
 */
function resolveMissingTail(abs: string, depth: number, missingParts: string[]): string {
  let cursor = abs;
  while (true) {
    const stat = lstatOrNull(cursor);
    if (stat) {
      if (stat.isSymbolicLink()) {
        return resolveSymlinkTarget(cursor, missingParts, depth);
      }
      const realBase = fs.realpathSync(cursor);
      return path.join(realBase, ...missingParts);
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.join(cursor, ...missingParts);
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
}

export function resolveCanonicalPath(p: string, depth = 0): string {
  if (depth > 20) {
    throw new Error(`Symlink resolution exceeded max depth for "${p}"`);
  }
  const abs = path.resolve(p);
  const existing = canonicalIfExists(abs);
  if (existing !== null) {
    return existing;
  }
  // Either path doesn't exist or it's a dangling symlink; inspect with lstatSync walking upward.
  return resolveMissingTail(abs, depth, []);
}

export function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  try {
    const realRoot = resolveCanonicalPath(rootDir);
    const realTarget = resolveCanonicalPath(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel === "") return true;
    // A21: Check exact ".." segment / "../" prefix so valid filenames like "..cache" are NOT rejected.
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function normalizeRootUri(raw: string): string | null {
  try {
    if (raw.startsWith("file://")) {
      return fileURLToPath(raw);
    }
    return raw;
  } catch {
    return null;
  }
}

function isDisallowedFallbackDir(candidate: string, pluginRoot?: string): boolean {
  const realCandidate = resolveCanonicalPath(candidate);
  const parsed = path.parse(realCandidate);
  if (realCandidate === parsed.root) {
    return true;
  }
  if (pluginRoot && isPathInsideDir(realCandidate, pluginRoot)) {
    return true;
  }
  return false;
}

interface ResolveSafeCwdOptions {
  explicitCwd?: string;
  mcpRoots?: string[];
  pluginRoot?: string;
  fallbackCwd?: string;
  allowExternalCwd?: boolean;
  allowedExternalRoots?: string[];
  requireAuthorizedRoot?: boolean;
}

function collectValidMcpRoots(mcpRoots: string[] | undefined, pluginRoot?: string): string[] {
  const roots: string[] = [];
  for (const raw of mcpRoots ?? []) {
    const candidate = normalizeRootUri(raw);
    if (
      candidate &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isDirectory() &&
      !isDisallowedFallbackDir(candidate, pluginRoot)
    ) {
      roots.push(fs.realpathSync(candidate));
    }
  }
  return roots;
}

function collectValidExternalRoots(allowedExternalRoots: string[] | undefined, pluginRoot?: string): string[] {
  const roots: string[] = [];
  for (const ext of allowedExternalRoots ?? []) {
    const cleaned = ext.trim();
    if (!cleaned) continue;
    try {
      if (
        fs.existsSync(cleaned) &&
        fs.statSync(cleaned).isDirectory() &&
        !isDisallowedFallbackDir(cleaned, pluginRoot)
      ) {
        roots.push(fs.realpathSync(cleaned));
      }
    } catch {
      // ignore invalid external root entry
    }
  }
  return roots;
}

function resolveExplicitCwdReal(explicitCwd: string): string {
  const resolved = path.resolve(explicitCwd);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Explicit cwd does not exist or is not a directory: ${explicitCwd}`);
  }
  return fs.realpathSync(resolved);
}

function buildAuthorizedRoots(
  opts: ResolveSafeCwdOptions,
  validMcpRoots: string[],
  validExternalRoots: string[],
): { roots: string[]; usedFallbackAsBoundary: boolean } {
  const roots = [...validMcpRoots];
  let usedFallbackAsBoundary = false;
  if (roots.length === 0 && opts.fallbackCwd) {
    const fallback = path.resolve(opts.fallbackCwd);
    if (
      fs.existsSync(fallback) &&
      fs.statSync(fallback).isDirectory() &&
      !isDisallowedFallbackDir(fallback, opts.pluginRoot)
    ) {
      roots.push(fs.realpathSync(fallback));
      usedFallbackAsBoundary = true;
    }
  }
  roots.push(...validExternalRoots);
  return { roots, usedFallbackAsBoundary };
}

function isBoundaryExpected(opts: ResolveSafeCwdOptions): boolean {
  return (
    opts.requireAuthorizedRoot === true ||
    opts.fallbackCwd !== undefined ||
    (opts.mcpRoots !== undefined && opts.mcpRoots.length > 0)
  );
}

function assertExplicitWithinBoundary(
  realExplicit: string,
  explicitCwd: string,
  authorizedRoots: string[],
  usedFallbackAsBoundary: boolean,
  validMcpRoots: string[],
): void {
  const allowed = authorizedRoots.some((root) => isPathInsideDir(realExplicit, root));
  if (allowed) return;
  const scopeLabel = usedFallbackAsBoundary
    ? `the trusted working directory ([${authorizedRoots.join(", ")}])`
    : `the active MCP workspace roots ([${validMcpRoots.join(", ")}])`;
  throw new Error(
    `Explicit cwd "${explicitCwd}" is outside ${scopeLabel}. Add it to global.allowedExternalRoots or set global.allowExternalCwd=true in config.json.`,
  );
}

// M19 + N13 + A18 + A19: Enforce unified canonical trust boundary when allowExternalCwd is false.
function enforceExternalCwdBoundary(
  realExplicit: string,
  explicitCwd: string,
  opts: ResolveSafeCwdOptions,
  validMcpRoots: string[],
  validExternalRoots: string[],
): void {
  if (isDisallowedFallbackDir(realExplicit, opts.pluginRoot)) {
    throw new Error(
      `Explicit cwd "${explicitCwd}" points to the filesystem root or plugin installation directory, which is forbidden unless global.allowExternalCwd=true.`,
    );
  }

  const { roots, usedFallbackAsBoundary } = buildAuthorizedRoots(opts, validMcpRoots, validExternalRoots);

  // A18: Fail closed when a boundary context was expected (or write requested) yet zero trusted roots exist.
  if (roots.length === 0 && isBoundaryExpected(opts)) {
    throw new Error(
      `Explicit cwd "${explicitCwd}" cannot be verified because no trusted MCP workspace root or valid working directory is available. Add it to global.allowedExternalRoots or set global.allowExternalCwd=true in config.json.`,
    );
  }
  if (roots.length > 0) {
    assertExplicitWithinBoundary(realExplicit, explicitCwd, roots, usedFallbackAsBoundary, validMcpRoots);
  }
}

function resolveFallbackCwd(opts: ResolveSafeCwdOptions): string | null {
  if (!opts.fallbackCwd || !fs.existsSync(opts.fallbackCwd) || !fs.statSync(opts.fallbackCwd).isDirectory()) {
    return null;
  }
  if (isDisallowedFallbackDir(opts.fallbackCwd, opts.pluginRoot)) {
    return null;
  }
  return fs.realpathSync(opts.fallbackCwd);
}

export function resolveSafeCwd(opts: {
  explicitCwd?: string;
  mcpRoots?: string[];
  pluginRoot?: string;
  fallbackCwd?: string;
  allowExternalCwd?: boolean;
  allowedExternalRoots?: string[];
  requireAuthorizedRoot?: boolean;
}): string {
  const validMcpRoots = collectValidMcpRoots(opts.mcpRoots, opts.pluginRoot);
  const validExternalRoots = collectValidExternalRoots(opts.allowedExternalRoots, opts.pluginRoot);

  if (opts.explicitCwd && opts.explicitCwd.trim().length > 0) {
    const explicitCwd = opts.explicitCwd;
    const realExplicit = resolveExplicitCwdReal(explicitCwd);
    if (opts.allowExternalCwd !== true) {
      enforceExternalCwdBoundary(realExplicit, explicitCwd, opts, validMcpRoots, validExternalRoots);
    }
    return realExplicit;
  }

  if (validMcpRoots.length > 0) {
    return validMcpRoots[0];
  }

  const fallback = resolveFallbackCwd(opts);
  if (fallback !== null) {
    return fallback;
  }

  throw new Error(
    "Could not resolve a safe workspace cwd (no explicit cwd, no valid MCP workspace root, and fallback cwd is root or inside plugin directory). Please pass an explicit `cwd`.",
  );
}

export function validateContextFiles(cwd: string, files: string[]): string[] {
  const realCwd = fs.realpathSync(path.resolve(cwd));
  const validated: string[] = [];
  for (const raw of files) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const candidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(realCwd, trimmed);
    const canonical = resolveCanonicalPath(candidate);
    if (!isPathInsideDir(canonical, realCwd)) {
      throw new Error(`contextFile escapes workspace cwd: "${raw}"`);
    }
    const rel = path.relative(realCwd, canonical);
    validated.push(rel.split(path.sep).join("/"));
  }
  return validated;
}

export function fenceUntrustedContent(label: string, content: string): { fenced: string; nonce: string } {
  const nonce = crypto.randomBytes(12).toString("hex");
  const safeLabel = label.replace(/[^A-Za-z0-9 _-]/g, "").trim() || "CONTENT";
  const fenced = [
    `===== BEGIN UNTRUSTED ${safeLabel} ${nonce} =====`,
    content,
    `===== END UNTRUSTED ${safeLabel} ${nonce} =====`,
  ].join("\n");
  return { fenced, nonce };
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // Ignore chmod errors on virtual filesystems
    }
  }
}

// A20 + A22: Separate private data-dir writes (0700/0600) from workspace file writes (preserving project dir perms)
// and always clean up temporary files on rename/write failure.
export function writeFileAtomic(
  filePath: string,
  content: string,
  opts: { privateDir?: boolean; fileMode?: number } = {},
): void {
  const dir = path.dirname(filePath);
  if (opts.privateDir) {
    ensurePrivateDir(dir);
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
  // F61: When overwriting an existing file on POSIX without an explicit mode, preserve its
  // current permission bits (e.g. 0600 must not be widened to 0644 by the atomic rename).
  let preservedMode: number | undefined;
  if (opts.fileMode === undefined && opts.privateDir !== true && process.platform !== "win32") {
    try {
      preservedMode = fs.statSync(filePath).mode & 0o777;
    } catch {
      preservedMode = undefined;
    }
  }
  const mode = opts.fileMode ?? preservedMode ?? (opts.privateDir ? 0o600 : 0o644);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (process.platform !== "win32" && (opts.privateDir || preservedMode !== undefined)) {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
        // Ignore chmod errors
      }
    }
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

export function writeFileAtomicPrivate(filePath: string, content: string): void {
  writeFileAtomic(filePath, content, { privateDir: true, fileMode: 0o600 });
}
