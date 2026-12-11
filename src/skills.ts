import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInsideDir, resolveCanonicalPath } from "./security.js";

export interface SkillRecord {
  name: string;
  description: string;
  source: "project" | "global" | "builtin" | "opencode";
  path?: string;
  rootBoundary?: string;
  /** Canonical SKILL.md path captured at discovery; re-checked before lazy injection. */
  discoveredRealPath?: string;
  availableInOpenCode?: boolean;
  excerpt: string;
  content?: string;
}

export interface SkippedSkill { path: string; reason: string; }
export interface SkillDiscoveryResult { skills: SkillRecord[]; skippedDefinitions: SkippedSkill[]; }

const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const PROJECT_SKILL_SUBDIRS = [path.join(".agents", "skills"), path.join(".opencode", "skills"), path.join(".claude", "skills")];

/** Reject SKILL.md files that resolve into well-known secret/system/git locations. */
function isSensitiveSecretPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  if (normalized === "/etc" || normalized.startsWith("/etc/")) return true;
  if (/(^|\/)(?:\.ssh|secrets|\.git)(\/|$)/.test(normalized)) return true;
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.startsWith(".env") || base.endsWith(".key") || base.endsWith(".pem");
}

function assertSafeCanonical(canonical: string, expected: string): void {
  if (canonical !== expected) throw new Error("canonical path changed since discovery");
  if (isSensitiveSecretPath(canonical)) throw new Error("resolves to a sensitive system or secret path");
}

/** Bind checks to the opened descriptor where /proc exists; a missing /proc entry (ENOENT) simply skips it. */
function readVerifiedFd(fd: number, expected: string): string {
  // F52: Validate the descriptor (regular file + size) before reading so a FIFO/device never blocks.
  const st = fs.fstatSync(fd);
  if (!st.isFile()) throw new Error("SKILL.md is not a regular file");
  if (st.size > MAX_SKILL_FILE_BYTES) throw new Error(`SKILL.md exceeds ${MAX_SKILL_FILE_BYTES} byte limit`);
  try { assertSafeCanonical(fs.realpathSync(`/proc/self/fd/${fd}`), expected); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  return fs.readFileSync(fd, "utf8");
}

/** Re-read a discovered SKILL.md, re-verifying it is the same regular file and not a sensitive path. */
function readSkillFileSafely(filePath: string, discoveredRealPath?: string): string {
  const canonical = fs.realpathSync(filePath);
  assertSafeCanonical(canonical, discoveredRealPath ?? canonical);
  // F52: O_NONBLOCK opens a swapped-in FIFO without blocking; the fd is then validated.
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try { return readVerifiedFd(fd, discoveredRealPath ?? canonical); }
  finally { fs.closeSync(fd); }
}

export function defaultGlobalSkillDirs(homeDir = os.homedir()): string[] {
  const dirs = [path.join(homeDir, ".gemini", "config", "skills"), path.join(homeDir, ".config", "opencode", "skills")];
  const pluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
  try {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name === "agy-opencode-maestro") continue;
      const skillDir = path.join(pluginsDir, entry.name, "skills");
      if (fs.existsSync(skillDir)) dirs.push(skillDir);
    }
  } catch { /* no Antigravity plugins dir */ }
  return dirs;
}

export function defaultBuiltinSkillDir(pluginRoot?: string): string {
  if (pluginRoot) return path.join(pluginRoot, "worker-skills");
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "worker-skills");
}

function isBlockScalar(val: string): boolean {
  return val === ">" || val === ">-" || val === "|" || val === "|-";
}

function readBlockScalar(lines: string[], start: number): { value: string; next: number } {
  const block: string[] = [];
  let i = start;
  while (i + 1 < lines.length) {
    const next = lines[i + 1];
    if (/^\s+/.test(next)) { block.push(next.trim()); i++; continue; }
    if (next.trim() === "") {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j < lines.length && /^\s+/.test(lines[j])) { i = j - 1; continue; }
    }
    break;
  }
  return { value: block.join(" "), next: i };
}

function parseFrontmatterFields(lines: string[]): { name?: string; description?: string } {
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = line.match(/^name\s*:\s*(.+)$/);
    if (nameMatch) { name = nameMatch[1].trim().replace(/^["']|["']$/g, ""); continue; }
    const descMatch = line.match(/^description\s*:\s*(.*)$/);
    if (!descMatch) continue;
    const val = descMatch[1].trim();
    if (!isBlockScalar(val)) { description = val.replace(/^["']|["']$/g, ""); continue; }
    const block = readBlockScalar(lines, i);
    description = block.value;
    i = block.next;
  }
  return { name, description };
}

function findFrontmatterBounds(normalized: string): { endIdx: number; bodyStart: number } | null {
  if (!normalized.startsWith("---\n")) return null;
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx !== -1) return { endIdx, bodyStart: endIdx + 5 };
  if (!normalized.endsWith("\n---")) return null;
  return { endIdx: normalized.length - 4, bodyStart: normalized.length };
}

function parseFrontmatter(raw: string): { name?: string; description?: string; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const bounds = findFrontmatterBounds(normalized);
  if (!bounds) return { body: normalized };
  const { name, description } = parseFrontmatterFields(normalized.slice(4, bounds.endIdx).split("\n"));
  return { name, description, body: normalized.slice(bounds.bodyStart).trim() };
}

function extractFirstLine(body: string): string {
  for (const line of body.split("\n")) {
    const clean = line.trim();
    if (clean && !clean.startsWith("#")) return clean.slice(0, 160);
  }
  return "";
}

function resolveBoundaryCandidate(raw: string, canonicalCwd: string): string | null {
  try {
    const candidate = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    if (!candidate || !fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) return null;
    const realRoot = fs.realpathSync(candidate);
    return isPathInsideDir(canonicalCwd, realRoot) ? realRoot : null;
  } catch {
    return null; // ignore invalid root
  }
}

function resolveBoundaryRoot(cwd: string, boundaryRoots?: string[]): string {
  const canonicalCwd = resolveCanonicalPath(cwd);
  let best: string | null = null;
  for (const raw of boundaryRoots ?? []) {
    const realRoot = resolveBoundaryCandidate(raw, canonicalCwd);
    if (realRoot && (!best || realRoot.length < best.length)) best = realRoot;
  }
  return best ?? canonicalCwd;
}

function collectProjectRoots(cwd: string, boundaryRoots?: string[]): string[] {
  const canonicalCwd = resolveCanonicalPath(cwd);
  const boundary = resolveBoundaryRoot(canonicalCwd, boundaryRoots);
  const roots: string[] = [];
  let cursor = canonicalCwd;
  let foundGit = false;
  for (let depth = 0; depth < 25; depth++) {
    roots.push(cursor);
    if (fs.existsSync(path.join(cursor, ".git"))) {
      foundGit = true;
      break;
    }
    if (cursor === boundary) break;
    const parent = path.dirname(cursor);
    if (parent === cursor || !isPathInsideDir(parent, boundary)) break;
    cursor = parent;
  }
  // B14: Non-git projects never climb above the authorized boundary (or cwd itself).
  return foundGit ? roots : roots.filter((r) => isPathInsideDir(r, boundary));
}

interface ScanContext {
  seenNames: Set<string>;
  skills: SkillRecord[];
  skipped: SkippedSkill[];
  strictContainment: boolean;
}

type SkillDefinitionRead = { raw: string; discoveredRealPath: string } | { skip: SkippedSkill };

function readSkillDefinition(skillFile: string): SkillDefinitionRead {
  try {
    const st = fs.statSync(skillFile);
    if (!st.isFile()) return { skip: { path: skillFile, reason: "SKILL.md is not a regular file" } };
    if (st.size > MAX_SKILL_FILE_BYTES) {
      return { skip: { path: skillFile, reason: `SKILL.md exceeds ${MAX_SKILL_FILE_BYTES} byte discovery limit` } };
    }
    const discoveredRealPath = fs.realpathSync(skillFile);
    if (isSensitiveSecretPath(skillFile) || isSensitiveSecretPath(discoveredRealPath)) {
      return { skip: { path: skillFile, reason: "SKILL.md resolves to a sensitive system or secret path" } };
    }
    return { raw: fs.readFileSync(discoveredRealPath, "utf8"), discoveredRealPath };
  } catch (err) {
    return { skip: { path: skillFile, reason: `Read error: ${(err as Error).message}` } };
  }
}

function isScannableSkillEntry(entry: fs.Dirent): boolean {
  return entry.isDirectory() || entry.isSymbolicLink();
}

function escapesTrustedRoot(ctx: ScanContext, target: string, rootDir: string, reason: string): boolean {
  if (!ctx.strictContainment || isPathInsideDir(target, rootDir)) return false;
  ctx.skipped.push({ path: target, reason });
  return true;
}

function claimSkillName(ctx: ScanContext, skillFile: string, skillName: string): boolean {
  if (!VALID_SKILL_NAME_RE.test(skillName)) {
    ctx.skipped.push({ path: skillFile, reason: `Invalid skill name "${skillName}"` });
    return false;
  }
  const normKey = skillName.toLowerCase();
  if (ctx.seenNames.has(normKey)) {
    ctx.skipped.push({ path: skillFile, reason: `Shadowed by higher-precedence skill "${skillName}"` });
    return false;
  }
  ctx.seenNames.add(normKey);
  return true;
}

function scanSkillEntry(rootDir: string, entry: fs.Dirent, source: SkillRecord["source"], ctx: ScanContext): void {
  if (!isScannableSkillEntry(entry)) return;
  const entryPath = path.join(rootDir, entry.name);
  if (escapesTrustedRoot(ctx, entryPath, rootDir, "Symlink escapes trusted skill root")) return;

  const skillFile = path.join(entryPath, "SKILL.md");
  if (!fs.existsSync(skillFile)) return;
  if (escapesTrustedRoot(ctx, skillFile, rootDir, "SKILL.md symlink escapes trusted skill root")) return;

  const read = readSkillDefinition(skillFile);
  if ("skip" in read) {
    ctx.skipped.push(read.skip);
    return;
  }

  const parsed = parseFrontmatter(read.raw);
  const skillName = (parsed.name || entry.name).trim();
  if (!claimSkillName(ctx, skillFile, skillName)) return;

  const description = (parsed.description || extractFirstLine(parsed.body) || skillName).trim();
  // B14: Keep discovery memory bounded; load full body lazily from path on injection.
  ctx.skills.push({
    name: skillName,
    description,
    source,
    path: read.discoveredRealPath,
    ...(ctx.strictContainment ? { rootBoundary: fs.realpathSync(rootDir) } : {}),
    discoveredRealPath: read.discoveredRealPath,
    excerpt: parsed.body.slice(0, 800),
  });
}

function scanSkillsDirectory(
  rootDir: string,
  source: SkillRecord["source"],
  seenNames: Set<string>,
  skills: SkillRecord[],
  skipped: SkippedSkill[],
  strictContainment: boolean,
  repoBoundaryDir?: string,
): void {
  if (!fs.existsSync(rootDir)) return;
  if (strictContainment && repoBoundaryDir && !isPathInsideDir(rootDir, repoBoundaryDir)) {
    skipped.push({ path: rootDir, reason: "Symlinked skill root escapes repository boundary" });
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    skipped.push({ path: rootDir, reason: `Cannot read skill directory: ${(err as Error).message}` });
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const ctx: ScanContext = { seenNames, skills, skipped, strictContainment };
  for (const entry of entries) scanSkillEntry(rootDir, entry, source, ctx);
}

interface DiscoverSkillsOptions {
  cwd?: string;
  boundaryRoots?: string[];
  globalDirs?: string[];
  pluginRoot?: string;
  builtinDir?: string;
  includeBuiltinSkills?: boolean;
  opencodeSkills?: Array<{ id: string; name?: string; description?: string }>;
}

function scanProjectSkills(opts: DiscoverSkillsOptions, seenNames: Set<string>, skills: SkillRecord[], skipped: SkippedSkill[]): void {
  if (!opts.cwd || !fs.existsSync(opts.cwd)) return;
  const projectDirs = collectProjectRoots(opts.cwd, opts.boundaryRoots);
  const repoBoundary = projectDirs.at(-1) ?? resolveCanonicalPath(opts.cwd);
  for (const dir of projectDirs) {
    for (const relSub of PROJECT_SKILL_SUBDIRS) {
      scanSkillsDirectory(path.join(dir, relSub), "project", seenNames, skills, skipped, true, repoBoundary);
    }
  }
}

function scanGlobalSkills(opts: DiscoverSkillsOptions, seenNames: Set<string>, skills: SkillRecord[], skipped: SkippedSkill[]): void {
  for (const gdir of opts.globalDirs ?? defaultGlobalSkillDirs()) {
    scanSkillsDirectory(gdir, "global", seenNames, skills, skipped, false);
  }
}

function scanBuiltinSkills(opts: DiscoverSkillsOptions, seenNames: Set<string>, skills: SkillRecord[], skipped: SkippedSkill[]): void {
  if (opts.includeBuiltinSkills === false) return;
  const builtinDir = opts.builtinDir ?? defaultBuiltinSkillDir(opts.pluginRoot);
  scanSkillsDirectory(builtinDir, "builtin", seenNames, skills, skipped, true, builtinDir);
}

function mergeOpenCodeSkill(oc: { id: string; name?: string; description?: string }, seenNames: Set<string>, skills: SkillRecord[], ocSkillKeys: Set<string>): void {
  const key = (oc.id || oc.name || "").trim();
  if (!key || !VALID_SKILL_NAME_RE.test(key)) return;
  const normKey = key.toLowerCase();
  ocSkillKeys.add(normKey);
  if (seenNames.has(normKey)) return;
  seenNames.add(normKey);
  const desc = (oc.description || oc.name || key).trim();
  skills.push({ name: key, description: desc, source: "opencode", availableInOpenCode: true, excerpt: desc.slice(0, 800) });
}

function mergeOpenCodeSkills(
  opencodeSkills: DiscoverSkillsOptions["opencodeSkills"],
  seenNames: Set<string>,
  skills: SkillRecord[],
): void {
  const ocSkillKeys = new Set<string>();
  for (const oc of opencodeSkills ?? []) mergeOpenCodeSkill(oc, seenNames, skills, ocSkillKeys);
  for (const sk of skills) {
    if (ocSkillKeys.has(sk.name.toLowerCase())) sk.availableInOpenCode = true;
  }
}

export function discoverSkills(opts: DiscoverSkillsOptions): SkillDiscoveryResult {
  const skills: SkillRecord[] = [];
  const skippedDefinitions: SkippedSkill[] = [];
  const seenNames = new Set<string>();

  // 1. Project roots (highest priority, bounded by git root or authorized workspace root)
  scanProjectSkills(opts, seenNames, skills, skippedDefinitions);
  // 2. Global user skill roots
  scanGlobalSkills(opts, seenNames, skills, skippedDefinitions);
  // 3. Built-in Maestro worker skills (project & global skills override built-ins of the same name)
  scanBuiltinSkills(opts, seenNames, skills, skippedDefinitions);
  // 4. OpenCode live /api/skill catalog (also mark local skills present in OpenCode's native catalog)
  mergeOpenCodeSkills(opts.opencodeSkills, seenNames, skills);

  return { skills, skippedDefinitions };
}

export { expandSkillQueryTerms, findSkills, foldUnicodeText } from "./skill-search.js";

type SkillContentResolution = { kind: "content"; raw: string } | { kind: "recommend" } | { kind: "skip" };
type SkillReadResult = { kind: "content"; raw: string } | { kind: "failed" };

// D029: Re-verify containment, regular-file status, size, and readability at lazy-load time.
function readDiscoveredSkillContent(rec: SkillRecord, skillPath: string, name: string, missing: string[], warnings: string[]): SkillReadResult {
  if (rec.rootBoundary && !isPathInsideDir(skillPath, rec.rootBoundary)) {
    missing.push(name);
    warnings.push(`Skipped skill "${name}": path escaped trusted skill root since discovery.`);
    return { kind: "failed" };
  }
  try {
    return { kind: "content", raw: readSkillFileSafely(skillPath, rec.discoveredRealPath) };
  } catch (err) {
    missing.push(name);
    warnings.push(`Skipped skill "${name}": failed to read SKILL.md (${(err as Error).message}).`);
    return { kind: "failed" };
  }
}

function resolveSkillContent(rec: SkillRecord, name: string, missing: string[], warnings: string[]): SkillContentResolution {
  let raw = rec.content;
  if (!raw && rec.path) {
    const read = readDiscoveredSkillContent(rec, rec.path, name, missing, warnings);
    if (read.kind === "failed") return { kind: "skip" };
    raw = read.raw;
  }
  // D030: Only recommend for native `skill` tool when the skill actually exists in OpenCode's catalog.
  if (!raw) {
    if (rec.availableInOpenCode || rec.source === "opencode") return { kind: "recommend" };
    missing.push(name);
    warnings.push(`Skipped skill "${name}": no local body available and not registered in OpenCode catalog.`);
    return { kind: "skip" };
  }
  return { kind: "content", raw };
}

type InjectionOutcome =
  | { kind: "recommend" }
  | { kind: "skip" }
  | { kind: "injected"; content: string; truncated: boolean };

// D030 + D051: Enforce exact maxPerSkill and maxTotal budgets INCLUDING any truncation marker!
function buildInjection(
  rec: SkillRecord,
  name: string,
  raw: string,
  remainingTotal: number,
  maxPerSkill: number,
  maxTotal: number,
  warnings: string[],
): InjectionOutcome {
  if (remainingTotal <= 64) {
    if (rec.availableInOpenCode) {
      warnings.push(
        `Skill "${name}" exceeded injection budget (${maxTotal} chars); passed as a native skill recommendation instead.`,
      );
      return { kind: "recommend" };
    }
    warnings.push(
      `Skill "${name}" exceeded injection budget (${maxTotal} chars) and is not in OpenCode's native catalog; skipped.`,
    );
    return { kind: "skip" };
  }

  const cap = Math.min(maxPerSkill, remainingTotal);
  let content = raw;
  let truncated = false;
  if (content.length > cap) {
    const marker = `\n\n[skill truncated at ${cap} chars]`;
    const bodyLimit = Math.max(0, cap - marker.length);
    content = bodyLimit > 0 ? `${content.slice(0, bodyLimit)}${marker}` : marker.slice(0, cap);
    truncated = true;
    warnings.push(`Skill "${name}" was truncated to ${cap} chars.`);
  }
  return { kind: "injected", content, truncated };
}

function resolveInjectionBudget(opts: { maxPerSkillChars?: number; maxTotalChars?: number }): { maxPerSkill: number; maxTotal: number } {
  return { maxPerSkill: opts.maxPerSkillChars ?? 64_000, maxTotal: opts.maxTotalChars ?? 128_000 };
}

function resolveRequestedSkill(rec: SkillRecord, name: string, remainingTotal: number, maxPerSkill: number, maxTotal: number, missing: string[], warnings: string[]): InjectionOutcome {
  const resolved = resolveSkillContent(rec, name, missing, warnings);
  if (resolved.kind !== "content") return resolved;
  return buildInjection(rec, name, resolved.raw, remainingTotal, maxPerSkill, maxTotal, warnings);
}

export function loadSkillsForInjection(
  catalog: SkillRecord[],
  requestedNames: string[],
  opts: { maxPerSkillChars?: number; maxTotalChars?: number } = {},
): {
  injected: Array<{ name: string; content: string; truncated: boolean }>;
  recommended: Array<{ name: string; description: string; source: SkillRecord["source"] }>;
  missing: string[];
  warnings: string[];
} {
  const { maxPerSkill, maxTotal } = resolveInjectionBudget(opts);
  const byName = new Map(catalog.map((s) => [s.name.toLowerCase(), s]));
  const injected: Array<{ name: string; content: string; truncated: boolean }> = [];
  const recommended: Array<{ name: string; description: string; source: SkillRecord["source"] }> = [];
  const missing: string[] = [];
  const warnings: string[] = [];
  const seenRequested = new Set<string>();
  let totalUsed = 0;

  for (const rawName of requestedNames) {
    const name = rawName.trim();
    if (!name) continue;
    const normKey = name.toLowerCase();
    if (seenRequested.has(normKey)) continue;
    seenRequested.add(normKey);
    const rec = byName.get(normKey);
    if (!rec) {
      missing.push(name);
      warnings.push(`Requested skill "${name}" was not found in project, global, or OpenCode skill catalogs.`);
      continue;
    }

    const outcome = resolveRequestedSkill(rec, name, maxTotal - totalUsed, maxPerSkill, maxTotal, missing, warnings);
    if (outcome.kind === "recommend") {
      recommended.push({ name: rec.name, description: rec.description, source: rec.source });
      continue;
    }
    if (outcome.kind === "skip") continue;

    totalUsed += outcome.content.length;
    injected.push({ name: rec.name, content: outcome.content, truncated: outcome.truncated });
  }

  return { injected, recommended, missing, warnings };
}
