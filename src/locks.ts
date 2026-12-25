import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readonlyGitEnv } from "./git-env.js";
import { globPatternsOverlap, hasConservativeGlobSyntax } from "./lock-glob-overlap.js";
import { matchesGlobPattern } from "./roles.js";
import { isPathInsideDir, resolveCanonicalPath } from "./security.js";

function normalizeScopePattern(raw: string): string {
  // F40: Never trim — leading/trailing spaces are significant filename characters.
  const replaced = raw.replace(/\\/g, "/");
  if (!replaced) return "";
  // A03: Collapse redundant "." and "//" segments without losing relative glob semantics
  const collapsed = path.posix.normalize(replaced).replace(/^\.\//, "").replace(/\/+$/, "");
  return collapsed === "." ? "." : collapsed;
}

function normalizeLockCompareKey(pattern: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? pattern.toLowerCase() : pattern;
}

function validateScopePattern(raw: string): string | null {
  // F40: Preserve significant leading/trailing whitespace instead of trimming it away.
  const rawNormalized = raw.replace(/\\/g, "/");
  if (!rawNormalized) return null;
  if (rawNormalized.includes("\0") || rawNormalized.startsWith("/") || /^[A-Za-z]:\//.test(rawNormalized)) {
    throw new Error(`Invalid writeScope pattern "${raw}": must be a relative workspace path or glob.`);
  }
  if (rawNormalized.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid writeScope pattern "${raw}": parent traversal ("..") is forbidden.`);
  }
  const clean = normalizeScopePattern(rawNormalized);
  if (!clean) return null;
  if (clean === ".." || clean.startsWith("../")) {
    throw new Error(`Invalid writeScope pattern "${raw}": parent traversal ("..") is forbidden.`);
  }
  return clean;
}

const GLOB_WILDCARD_RE = /[*?{}\[\]()]/;

function hasWildcard(pattern: string): boolean {
  return GLOB_WILDCARD_RE.test(pattern);
}

function canonicalizeWildcardPrefix(clean: string, baseDir: string, raw?: string): string {
  // F28 + N25: Canonicalize the safe fixed directory prefix of a wildcard scope so a
  // symlinked alias (`alias-dir/**`) collides with its physical target (`real-dir/**`),
  // and reject any prefix that resolves outside workspace cwd.
  const prefix = literalPrefixDir(clean);
  if (!prefix) return clean;
  const prefixDir = prefix.replace(/\/+$/, "");
  if (!prefixDir) return clean;
  const canonicalBase = resolveCanonicalPath(baseDir);
  const prefixAbs = path.resolve(canonicalBase, prefixDir);
  const canonicalAbs = resolveCanonicalPath(prefixAbs);
  if (!isPathInsideDir(canonicalAbs, canonicalBase)) {
    throw new Error(`writeScope pattern "${raw ?? clean}" resolves outside workspace cwd (symlink escape).`);
  }
  const rel = path.relative(canonicalBase, canonicalAbs).split(path.sep).join("/");
  const suffix = clean.slice(prefix.length);
  return rel ? `${rel}/${suffix}` : suffix;
}

function resolveScopePattern(clean: string, realCwd: string, raw: string): string {
  if (hasWildcard(clean)) return canonicalizeWildcardPrefix(clean, realCwd, raw);
  const abs = path.resolve(realCwd, clean);
  if (!isPathInsideDir(abs, realCwd)) {
    throw new Error(`writeScope path "${raw}" escapes workspace cwd.`);
  }
  // A03: Canonicalize literal file paths (resolving symlinks, ./, //) to one physical workspace-relative path
  const canonicalAbs = resolveCanonicalPath(abs);
  if (!isPathInsideDir(canonicalAbs, realCwd)) {
    throw new Error(`writeScope path "${raw}" resolves outside workspace cwd (symlink escape).`);
  }
  const rel = path.relative(realCwd, canonicalAbs).split(path.sep).join("/");
  return rel || ".";
}

export function validateWriteScope(cwd: string, scopes: string[]): string[] {
  const realCwd = resolveCanonicalPath(cwd);
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    const clean = validateScopePattern(raw);
    if (!clean) continue;
    const finalPattern = resolveScopePattern(clean, realCwd, raw);
    if (!seen.has(finalPattern)) {
      seen.add(finalPattern);
      normalized.push(finalPattern);
    }
  }
  return normalized;
}

function isWholeDirScope(scopes: string[]): boolean {
  if (scopes.length === 0) return true;
  return scopes.some((s) => s === "." || s === "*" || s === "**" || s === "**/*");
}

function literalPrefixDir(pattern: string): string {
  const idx = pattern.search(GLOB_WILDCARD_RE);
  if (idx === -1) return pattern;
  const before = pattern.slice(0, idx);
  const slash = before.lastIndexOf("/");
  return slash === -1 ? "" : before.slice(0, slash + 1);
}

function extractFixedExtension(pattern: string): string | null {
  const lastSeg = pattern.split("/").pop() ?? "";
  const dotIdx = lastSeg.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === lastSeg.length - 1) return null;
  const ext = lastSeg.slice(dotIdx);
  if (ext.includes("*") || ext.includes("?")) return null;
  return ext.toLowerCase();
}

function literalVsGlobConflict(literal: string, glob: string): boolean {
  // Conflict if the literal matches the glob or is an ancestor directory containing a match.
  return globPatternsOverlap(literal, glob) || globPatternsOverlap(`${literal}/**`, glob);
}

function bothGlobsConflict(a: string, b: string): boolean {
  if (!hasConservativeGlobSyntax(a) && !hasConservativeGlobSyntax(b)) {
    // A02: Disjoint fixed extensions (e.g. src/*.ts vs src/*.md) cannot match the same file
    const extA = extractFixedExtension(a);
    const extB = extractFixedExtension(b);
    if (extA && extB && extA !== extB) {
      return false;
    }
  }
  return globPatternsOverlap(a, b);
}

function singlePatternsConflict(rawA: string, rawB: string): boolean {
  const a = normalizeLockCompareKey(normalizeScopePattern(rawA));
  const b = normalizeLockCompareKey(normalizeScopePattern(rawB));
  if (a === b) return true;
  const aHasWild = hasWildcard(a);
  const bHasWild = hasWildcard(b);

  if (!aHasWild && !bHasWild) {
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }
  // A02: Exact glob matching for literal-vs-glob (e.g. src/README.md does NOT conflict with src/*.ts)
  if (!aHasWild && bHasWild) {
    return literalVsGlobConflict(a, b);
  }
  if (aHasWild && !bHasWild) {
    return literalVsGlobConflict(b, a);
  }
  return bothGlobsConflict(a, b);
}

export function scopesConflict(scopesA: string[], scopesB: string[]): boolean {
  if (isWholeDirScope(scopesA) || isWholeDirScope(scopesB)) return true;
  for (const a of scopesA) {
    for (const b of scopesB) {
      if (singlePatternsConflict(a, b)) return true;
    }
  }
  return false;
}

interface LockNamespace {
  lockRoot: string;
  relPrefix: string;
}

function resolveGitRoot(canonicalDir: string): LockNamespace | null {
  // M01: Anchor locks at canonical git repo root so different CWDs in the same repo share one lock namespace
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: canonicalDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
      env: readonlyGitEnv(),
    }).trim();
    if (!top || !fs.existsSync(top)) return null;
    const realTop = fs.realpathSync(top);
    const rel = path.relative(realTop, canonicalDir).replace(/\\/g, "/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return null;
    return { lockRoot: realTop, relPrefix: rel === "." ? "" : rel };
  } catch {
    // Non-git directory: check authorized workspace roots below (A04)
    return null;
  }
}

function toExistingDir(raw: string): string | null {
  try {
    const candidate = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    if (!candidate || !fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) return null;
    return fs.realpathSync(candidate);
  } catch {
    // ignore invalid workspace root
    return null;
  }
}

function bestWorkspaceRoot(canonicalDir: string, workspaceRoots: string[]): string | null {
  // A04: For non-git workspaces, anchor nested subdirectories at the outermost authorized MCP/workspace root
  let bestRoot: string | null = null;
  for (const raw of workspaceRoots) {
    const realRoot = toExistingDir(raw);
    if (!realRoot) continue;
    if (isPathInsideDir(canonicalDir, realRoot) && (!bestRoot || realRoot.length < bestRoot.length)) {
      bestRoot = realRoot;
    }
  }
  return bestRoot;
}

function resolveCommonLockRoot(canonicalDir: string, workspaceRoots: string[] = []): LockNamespace {
  const gitRoot = resolveGitRoot(canonicalDir);
  if (gitRoot) return gitRoot;

  const bestRoot = bestWorkspaceRoot(canonicalDir, workspaceRoots);
  if (bestRoot) {
    const rel = path.relative(bestRoot, canonicalDir).replace(/\\/g, "/");
    return { lockRoot: bestRoot, relPrefix: rel === "." ? "" : rel };
  }

  return { lockRoot: canonicalDir, relPrefix: "" };
}

function collectWildcardSymlinkTargets(canonicalDir: string, scope: string, out: Set<string>): void {
  // N27: Expand existing symlinks reachable under a wildcard's fixed prefix so a wildcard
  // scope (`a/*.txt`) serializes against a literal scope (`b/same.txt`) via nested symlinks.
  const prefix = literalPrefixDir(scope);
  const prefixDir = prefix.replace(/\/+$/, "");
  const scanRoot = prefixDir ? resolveCanonicalPath(path.resolve(canonicalDir, prefixDir)) : canonicalDir;
  const recursive = scope.slice(prefix.length).includes("**") || scope.slice(prefix.length).includes("/");
  const maxDepth = recursive ? 4 : 0;
  let visited = 0;
  const walk = (dir: string, relBase: string, depth: number): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++visited > 500) return;
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const target = resolveCanonicalPath(full);
        let isDir = false;
        try { isDir = fs.statSync(target).isDirectory(); } catch { isDir = false; }
        if (isDir) {
          if (recursive || matchesGlobPattern(rel, scope)) out.add(`${target}/**`);
        } else if (matchesGlobPattern(rel, scope)) {
          out.add(target);
        }
      } else if (entry.isDirectory() && depth < maxDepth && entry.name !== ".git" && entry.name !== "node_modules") {
        walk(full, rel, depth + 1);
      }
    }
  };
  walk(scanRoot, prefixDir, 0);
}

function toAbsoluteScope(canonicalDir: string, scope: string): string {
  if (!hasWildcard(scope)) return resolveCanonicalPath(path.resolve(canonicalDir, scope));
  const prefix = literalPrefixDir(scope);
  const prefixDir = prefix.replace(/\/+$/, "");
  if (!prefixDir) return `${canonicalDir}/${scope}`;
  const canonicalPrefix = resolveCanonicalPath(path.resolve(canonicalDir, prefixDir));
  return `${canonicalPrefix}/${scope.slice(prefix.length)}`;
}

export function toAbsoluteScopes(canonicalDir: string, scopes: string[]): string[] {
  // F42: Compare lock overlap in canonical physical absolute path space so a
  // changed MCP/workspace root set cannot split one physical file across namespaces.
  const clean = scopes.map(normalizeScopePattern).filter(Boolean);
  if (isWholeDirScope(clean)) return [`${canonicalDir}/**`];
  const resolved = new Set<string>();
  for (const scope of clean) {
    resolved.add(toAbsoluteScope(canonicalDir, scope));
    if (hasWildcard(scope)) collectWildcardSymlinkTargets(canonicalDir, scope, resolved);
  }
  return Array.from(resolved);
}

interface ActiveLock {
  id: number;
  canonicalScopes: string[];
}

interface Waiter {
  canonicalScopes: string[];
  grant: () => void;
}

export class FileOwnershipLockManager {
  private nextId = 1;
  private readonly activeByRoot = new Map<string, ActiveLock[]>();
  private readonly waitersByRoot = new Map<string, Waiter[]>();
  private readonly quarantinedRoots = new Set<string>();

  canonicalDir(dir: string): string {
    return fs.existsSync(dir) ? fs.realpathSync(path.resolve(dir)) : path.resolve(dir);
  }

  private resolveNamespace(dir: string, workspaceRoots?: string[]): LockNamespace {
    return resolveCommonLockRoot(this.canonicalDir(dir), workspaceRoots);
  }

  resolveLockRoot(dir: string, workspaceRoots?: string[]): string {
    return this.resolveNamespace(dir, workspaceRoots).lockRoot;
  }

  quarantine(dir: string, workspaceRoots?: string[]): void {
    const { lockRoot } = this.resolveNamespace(dir, workspaceRoots);
    this.quarantinedRoots.add(lockRoot);
  }

  unquarantine(dir: string, workspaceRoots?: string[]): boolean {
    const { lockRoot } = this.resolveNamespace(dir, workspaceRoots);
    return this.quarantinedRoots.delete(lockRoot);
  }

  private findQuarantinedOverlap(canonicalDir: string, lockRoot: string): string | undefined {
    // N28: Physical containment overlap ensures narrowing MCP/workspace roots cannot bypass quarantine.
    for (const qRoot of this.quarantinedRoots) {
      if (
        qRoot === lockRoot ||
        isPathInsideDir(canonicalDir, qRoot) ||
        isPathInsideDir(lockRoot, qRoot) ||
        isPathInsideDir(qRoot, lockRoot) ||
        isPathInsideDir(qRoot, canonicalDir)
      ) {
        return qRoot;
      }
    }
    return undefined;
  }

  isQuarantined(dir: string, workspaceRoots?: string[]): boolean {
    const canonicalDir = this.canonicalDir(dir);
    const { lockRoot } = resolveCommonLockRoot(canonicalDir, workspaceRoots);
    return this.findQuarantinedOverlap(canonicalDir, lockRoot) !== undefined;
  }

  getQuarantinedRoots(): string[] {
    return Array.from(this.quarantinedRoots);
  }

  private hasConflict(canonicalScopes: string[]): boolean {
    // F42: Conflict is decided on canonical physical path identity across ALL
    // root buckets, not just the bucket the caller happened to resolve.
    for (const active of this.activeByRoot.values()) {
      if (active.some((lock) => scopesConflict(lock.canonicalScopes, canonicalScopes))) return true;
    }
    return false;
  }

  private hasQueuedWaiterConflict(canonicalScopes: string[]): boolean {
    // E2-08: Never let a disjoint newcomer jump ahead of an earlier queued waiter it conflicts with.
    for (const waiters of this.waitersByRoot.values()) {
      for (const waiter of waiters) {
        if (scopesConflict(waiter.canonicalScopes, canonicalScopes)) return true;
      }
    }
    return false;
  }

  private drainAll(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const lockRoot of Array.from(this.waitersByRoot.keys())) {
        const waiters = this.waitersByRoot.get(lockRoot);
        if (!waiters) continue;
        let i = 0;
        while (i < waiters.length) {
          if (!this.hasConflict(waiters[i].canonicalScopes)) {
            const [ready] = waiters.splice(i, 1);
            ready.grant();
            progressed = true;
          } else {
            i++;
          }
        }
        if (waiters.length === 0) this.waitersByRoot.delete(lockRoot);
      }
    }
  }

  private assertAcquirable(canonicalDir: string, lockRoot: string, signal?: AbortSignal): void {
    const quarantined = this.findQuarantinedOverlap(canonicalDir, lockRoot);
    if (quarantined) {
      throw new Error(
        `Write operations in "${quarantined}" are quarantined because a prior write session could not be confirmed interrupted.`,
      );
    }
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Aborted before acquiring file-ownership lock");
    }
  }

  private registerActive(lockRoot: string, canonicalScopes: string[]): () => void {
    const lock: ActiveLock = { id: this.nextId++, canonicalScopes };
    const list = this.activeByRoot.get(lockRoot) ?? [];
    list.push(lock);
    this.activeByRoot.set(lockRoot, list);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.activeByRoot.get(lockRoot);
      if (cur) {
        const idx = cur.findIndex((l) => l.id === lock.id);
        if (idx !== -1) cur.splice(idx, 1);
        if (cur.length === 0) this.activeByRoot.delete(lockRoot);
      }
      this.drainAll();
    };
  }

  private removeWaiter(lockRoot: string, waiter: Waiter): void {
    const list = this.waitersByRoot.get(lockRoot);
    if (!list) return;
    const idx = list.indexOf(waiter);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.waitersByRoot.delete(lockRoot);
  }

  private waitForLock(
    canonicalDir: string,
    lockRoot: string,
    canonicalScopes: string[],
    signal?: AbortSignal,
  ): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      const waiters = this.waitersByRoot.get(lockRoot) ?? [];
      this.waitersByRoot.set(lockRoot, waiters);

      const waiter: Waiter = {
        canonicalScopes,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          const quarantined = this.findQuarantinedOverlap(canonicalDir, lockRoot);
          if (quarantined) {
            reject(
              new Error(
                `Write operations in "${quarantined}" are quarantined because a prior write session could not be confirmed interrupted.`,
              ),
            );
            return;
          }
          resolve(this.registerActive(lockRoot, canonicalScopes));
        },
      };

      const onAbort = () => {
        this.removeWaiter(lockRoot, waiter);
        reject(signal?.reason ?? new Error("Aborted while waiting for file-ownership lock"));
        this.drainAll();
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(waiter);
    });
  }

  async acquire(
    dir: string,
    scopes: string[] = [],
    signal?: AbortSignal,
    workspaceRoots?: string[],
  ): Promise<() => void> {
    const canonicalDir = this.canonicalDir(dir);
    const { lockRoot } = resolveCommonLockRoot(canonicalDir, workspaceRoots);
    this.assertAcquirable(canonicalDir, lockRoot, signal);

    const canonicalScopes = toAbsoluteScopes(canonicalDir, scopes);
    if (!this.hasConflict(canonicalScopes) && !this.hasQueuedWaiterConflict(canonicalScopes)) {
      return this.registerActive(lockRoot, canonicalScopes);
    }
    return this.waitForLock(canonicalDir, lockRoot, canonicalScopes, signal);
  }
}
