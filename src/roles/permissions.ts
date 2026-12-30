import type { PermissionRule, RoleName } from "../types.js";
import {
  FLOOR_SECRET_AND_GIT_PATTERNS,
  isCodeWriteRole,
  NON_OVERRIDABLE_CODE_EXTENSIONS,
  READ_ALLOWED_SECRET_CODE_EXTENSIONS,
  ROLE_DEFINITIONS,
  SHELL_SAFETY_DENY_COMMANDS,
  SHELL_SAFETY_DENY_PATTERNS,
  WORKSPACE_SAFE_SHELL_TOKEN,
  type RoleDefinition,
} from "./definitions.js";

const REGEXP_SPECIAL_CHARS = "\\^$.|+()[]{}";

function starToken(normalized: string, index: number): { token: string; advance: number } {
  if (normalized[index + 1] !== "*") {
    return { token: "[^/]*", advance: 0 };
  }
  if (normalized[index + 2] === "/") {
    return { token: "(?:.*/)?", advance: 2 };
  }
  return { token: ".*", advance: 1 };
}

function globTokenToRegExp(normalized: string, index: number): { token: string; advance: number } {
  const ch = normalized[index];
  if (ch === "*") return starToken(normalized, index);
  if (ch === "?") return { token: "[^/]", advance: 0 };
  if (REGEXP_SPECIAL_CHARS.includes(ch)) return { token: `\\${ch}`, advance: 0 };
  return { token: ch, advance: 0 };
}

function toPlatformPathSeparators(value: string): string {
  // N30: On POSIX, backslash is a valid filename character, not a path separator.
  return process.platform === "win32" ? value.replace(/\\/g, "/") : value;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = toPlatformPathSeparators(pattern);
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const { token, advance } = globTokenToRegExp(normalized, i);
    re += token;
    i += advance;
  }
  re += "$";
  return new RegExp(re);
}

export function matchesGlobPattern(relPath: string, pattern: string): boolean {
  const normalized = toPlatformPathSeparators(relPath).replace(/^\.\//, "");
  return globToRegExp(pattern).test(normalized);
}

function normalizeGlob(value: string): string {
  // N26: Never trim significant leading/trailing whitespace when proving scope inclusion.
  return toPlatformPathSeparators(value).replace(/^\.\//, "");
}

function isSimpleStarExtension(pattern: string): boolean {
  return (
    !pattern.includes("/") &&
    pattern.startsWith("*") &&
    !pattern.slice(1).includes("*") &&
    !pattern.slice(1).includes("?")
  );
}

function matchDoubleStarDirSuffix(allow: string, clean: string): boolean {
  const prefix = allow.slice(0, -3);
  if (prefix.includes("*") || prefix.includes("?")) return false;
  return clean === prefix || clean.startsWith(`${prefix}/`);
}

function matchSingleStarDirSuffix(allow: string, clean: string): boolean {
  const prefix = allow.slice(0, -2);
  if (prefix.includes("*") || prefix.includes("?")) return false;
  if (!clean.startsWith(`${prefix}/`)) return false;
  const rest = clean.slice(prefix.length + 1);
  return !rest.includes("/") && !rest.includes("**");
}

function matchTrailingSegmentPattern(allow: string, clean: string): boolean {
  const suffix = allow.slice(3);
  const lastSeg = clean.split("/").pop() ?? "";
  if (!suffix.includes("*") && !suffix.includes("?")) {
    return lastSeg === suffix;
  }
  if (isSimpleStarExtension(suffix)) {
    return !lastSeg.includes("**") && lastSeg.endsWith(suffix.slice(1));
  }
  return false;
}

function matchAllowPattern(allow: string, clean: string): boolean {
  if (allow === clean) return true;
  if (allow === "*") {
    return !clean.includes("/") && !clean.includes("**");
  }
  if (isSimpleStarExtension(allow)) {
    const extSuffix = allow.slice(1);
    return !clean.includes("/") && !clean.includes("**") && clean.endsWith(extSuffix);
  }
  if (allow.endsWith("/**")) {
    return matchDoubleStarDirSuffix(allow, clean);
  }
  if (allow.endsWith("/*")) {
    return matchSingleStarDirSuffix(allow, clean);
  }
  if (allow.startsWith("**/") && !allow.slice(3).includes("/")) {
    return matchTrailingSegmentPattern(allow, clean);
  }
  return false;
}

export function isPatternAllowedByGlobs(pattern: string, allowedWriteGlobs: string[]): boolean {
  const clean = normalizeGlob(pattern);
  if (!clean) return false;
  // N09: Only recursive wildcards ("**" or "**/*") match all paths; "*" only matches single top-level segments.
  if (allowedWriteGlobs.some((g) => g === "**" || g === "**/*")) return true;
  if (!clean.includes("*") && !clean.includes("?")) {
    return allowedWriteGlobs.some((g) => matchesGlobPattern(clean, g));
  }
  return allowedWriteGlobs.some((rawAllow) => matchAllowPattern(normalizeGlob(rawAllow), clean));
}

function buildMarkdownScopeHint(rejected: string[], allowedWriteGlobs: string[]): string {
  const allowsMarkdown = allowedWriteGlobs.some((g) => {
    const normalized = normalizeGlob(g);
    return normalized === "*.md" || normalized === "**/*.md";
  });
  if (!allowsMarkdown) return "";
  const suggestions = rejected
    .map((p) => normalizeGlob(p))
    .filter((p) => p.endsWith("/**"))
    .map((p) => `${p.slice(0, -3)}/**/*.md`);
  if (suggestions.length === 0) return "";
  return ` Hint: for Markdown-only roles, narrow directory globs to ${suggestions.map((s) => `"${s}"`).join(", ")}.`;
}

/**
 * M12: Effective write permission = User allowedWriteGlobs ∩ Task writeScope.
 * A task writeScope may ONLY narrow user permissions, never widen them.
 */
export function intersectWriteScopes(allowedWriteGlobs: string[], taskWriteScope?: string[]): string[] {
  if (!taskWriteScope || taskWriteScope.length === 0) {
    return allowedWriteGlobs;
  }
  const permitted: string[] = [];
  const rejected: string[] = [];
  for (const s of taskWriteScope) {
    if (isPatternAllowedByGlobs(s, allowedWriteGlobs)) {
      permitted.push(s);
    } else {
      rejected.push(s);
    }
  }
  if (rejected.length > 0) {
    throw new Error(
      `Task writeScope [${rejected.join(", ")}] exceeds user allowedWriteGlobs [${allowedWriteGlobs.join(", ")}]. Task scope may only narrow user permissions.${buildMarkdownScopeHint(rejected, allowedWriteGlobs)}`,
    );
  }
  return permitted;
}

const RESERVED_NON_MCP_ACTIONS = new Set([
  "*",
  "write",
  "edit",
  "patch",
  "apply_patch",
  "shell",
  "bash",
  "subagent",
  "task",
  "agent",
  "external_directory",
  "execute",
  "opencode_api",
  "opencode_session_create",
  "opencode_session_prompt",
  "opencode_session_interrupt",
  "opencode_session_rename",
  "opencode_session_move",
  "worktree_create",
  "webfetch",
  "websearch",
  "lsp",
  "question",
  "form",
  "automation",
  "mcp",
]);

interface CompileRolePermissionsOptions {
  allowedWriteGlobs?: string[];
  allowedShellPatterns?: string[];
  extraMcpAllows?: string[];
  writeScope?: string[];
}

function buildBaseRules(): PermissionRule[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "list", resource: "*", effect: "allow" },
    { action: "skill", resource: "*", effect: "allow" },
  ];
}

function canUseLsp(role: RoleName): boolean {
  return role === "explorer" || role === "architect" || role === "sentinel" || isCodeWriteRole(role);
}

function resolveUserGlobs(options: CompileRolePermissionsOptions, def: RoleDefinition): string[] {
  return options.allowedWriteGlobs !== undefined ? options.allowedWriteGlobs : def.defaultWriteGlobs;
}

function resolveMcpAllows(options: CompileRolePermissionsOptions, def: RoleDefinition): string[] {
  return Array.from(
    new Set(options.extraMcpAllows !== undefined ? options.extraMcpAllows : def.defaultMcpAllows),
  );
}

function isReservedNonMcpAction(rawAction: string): boolean {
  const normalized = rawAction.trim().toLowerCase();
  if (!normalized || normalized === "*" || normalized === "**") return true;
  for (const reserved of RESERVED_NON_MCP_ACTIONS) {
    if (matchesGlobPattern(reserved, normalized)) return true;
  }
  return false;
}

function pushMcpAllowRules(rules: PermissionRule[], mcpAllows: string[]): void {
  for (const rawAction of mcpAllows) {
    const mcpAction = rawAction.trim();
    if (!mcpAction || isReservedNonMcpAction(mcpAction)) continue;
    rules.push({ action: mcpAction, resource: "*", effect: "allow" });
  }
}

function expandWriteGlobVariants(glob: string, disallowWildcardAll: boolean): string[] {
  const out = new Set<string>();
  const add = (g: string) => {
    if (!g) return;
    if (disallowWildcardAll && (g === "*" || g === "**" || g === "**/*")) return;
    out.add(g);
  };
  add(glob);
  // OpenCode's permission glob matcher requires >=1 intermediate segment for `/**/` and leading `**/`.
  // Emit zero-depth counterparts (e.g. `dir/**/*.mjs` -> `dir/*.mjs`, `**/*.ts` -> `*.ts`) so OpenCode
  // enforces the exact same semantics as Maestro's matchesGlobPattern().
  if (glob.includes("/**/")) add(glob.replace(/\/\*\*\//g, "/"));
  if (glob.startsWith("**/") && glob.length > 3) add(glob.slice(3));
  return Array.from(out);
}

function pushWriterWriteRules(
  rules: PermissionRule[],
  options: CompileRolePermissionsOptions,
  def: RoleDefinition,
): void {
  const globs = intersectWriteScopes(resolveUserGlobs(options, def), options.writeScope);
  for (const glob of globs) {
    if (!glob || glob === "*" || glob === "**/*") continue;
    for (const expanded of expandWriteGlobVariants(glob, true)) {
      rules.push({ action: "write", resource: expanded, effect: "allow" });
      rules.push({ action: "edit", resource: expanded, effect: "allow" });
    }
  }
}

const DANGEROUS_SHELL_ENV_VARS = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "PERL5LIB",
  "IFS",
  "PATH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
] as const;

const LOCAL_JS_BIN_TOOL_RE =
  /^(?:tsc|vue-tsc|svelte-check|vitest|jest|mocha|playwright|oxlint|eslint|biome|prettier)(?:\b|\*)/;
const NODE_VERIFY_PAT_RE = /^((?:\/usr(?:\/local)?\/bin\/)?node)\s+(--test|--check)(\*?)$/;
const NODE_PRE_VERIFY_FLAGS = [
  "--import *",
  "--require *",
  "--loader *",
  "--env-file=*",
  "--experimental-*",
] as const;
const PYTHON_VERIFY_PAT_RE = /^(python3?)\s+(-m\s+(?:pytest|unittest|py_compile)\*?)$/;
const PYTHON_SAFE_PRE_FLAGS = ["-I", "-B", "-u", "-s", "-E"] as const;
const PYTHON_INLINE_DENY_PATTERNS = [
  "python -c*", "python3 -c*", "*/python -c*", "*/python3 -c*",
  "python * -c*", "python3 * -c*", "*/python * -c*", "*/python3 * -c*",
  "python -*c *", "python3 -*c *",
  "python -*c'*", "python3 -*c'*",
  "python -*c\"*", "python3 -*c\"*",
] as const;
const NODE_INLINE_DENY_PATTERNS = [
  "node -e*", "*/node -e*", "node * -e*", "*/node * -e*",
  "node --eval*", "*/node --eval*", "node * --eval*", "*/node * --eval*",
  "node -p*", "*/node -p*", "node * -p*", "*/node * -p*",
  "node --print*", "*/node --print*", "node * --print*", "*/node * --print*",
  "node -*e *", "node -*p *", "*/node -*e *", "*/node -*p *",
] as const;

function pythonPreFlagPairs(): string[] {
  const pairs: string[] = [];
  for (const flag of PYTHON_SAFE_PRE_FLAGS) {
    if (flag === "-I") continue;
    pairs.push(`-I ${flag}`, `${flag} -I`);
  }
  return pairs;
}

export function expandShellPatternVariants(rawPattern: string): string[] {
  const pat = rawPattern.trim();
  if (!pat || pat === "*") return [];
  const base = new Set<string>([pat]);
  const nodeMatch = pat.match(NODE_VERIFY_PAT_RE);
  if (nodeMatch) {
    const [, bin, flag, star] = nodeMatch;
    const suffix = star || "*";
    for (const preFlag of NODE_PRE_VERIFY_FLAGS) {
      base.add(`${bin} ${preFlag} ${flag}${suffix}`);
    }
  }
  const pythonMatch = pat.match(PYTHON_VERIFY_PAT_RE);
  if (pythonMatch) {
    const [, bin, verify] = pythonMatch;
    for (const preFlag of PYTHON_SAFE_PRE_FLAGS) {
      base.add(`${bin} ${preFlag} ${verify}`);
    }
    for (const pair of pythonPreFlagPairs()) {
      base.add(`${bin} ${pair} ${verify}`);
    }
  }
  if (LOCAL_JS_BIN_TOOL_RE.test(pat)) {
    base.add(`./node_modules/.bin/${pat}`);
    base.add(`node_modules/.bin/${pat}`);
  }
  const out = new Set<string>();
  for (const item of base) {
    out.add(item);
    if (!item.includes("=") && !item.startsWith("env ")) {
      out.add(`*=* ${item}`);
      out.add(`env *=* ${item}`);
    }
  }
  return Array.from(out);
}

function pushCodeWriteRules(
  rules: PermissionRule[],
  options: CompileRolePermissionsOptions,
  def: RoleDefinition,
): void {
  const globs = intersectWriteScopes(resolveUserGlobs(options, def), options.writeScope);
  for (const glob of globs) {
    if (!glob) continue;
    for (const expanded of expandWriteGlobVariants(glob, false)) {
      rules.push({ action: "write", resource: expanded, effect: "allow" });
      rules.push({ action: "edit", resource: expanded, effect: "allow" });
    }
  }
  const patterns =
    options.allowedShellPatterns !== undefined ? options.allowedShellPatterns : def.defaultShellPatterns;
  if (patterns.some((p) => p.trim() === WORKSPACE_SAFE_SHELL_TOKEN)) {
    // Capability-based workspace-safe profile: broad workspace commands allowed before the
    // non-overridable SHELL_SAFETY_DENY_COMMANDS/PATTERNS/DANGEROUS_SHELL_ENV_VARS floor emitted last.
    rules.push({ action: "shell", resource: "*", effect: "allow" });
    rules.push({ action: "bash", resource: "*", effect: "allow" });
    return;
  }
  const emitted = new Set<string>();
  for (const pat of patterns) {
    for (const variant of expandShellPatternVariants(pat)) {
      if (emitted.has(variant)) continue;
      emitted.add(variant);
      rules.push({ action: "shell", resource: variant, effect: "allow" });
      rules.push({ action: "bash", resource: variant, effect: "allow" });
    }
  }
}

function pushWriterCodeExtensionFloor(rules: PermissionRule[]): void {
  for (const ext of NON_OVERRIDABLE_CODE_EXTENSIONS) {
    rules.push({ action: "write", resource: `*.${ext}`, effect: "deny" });
    rules.push({ action: "write", resource: `**/*.${ext}`, effect: "deny" });
    rules.push({ action: "edit", resource: `*.${ext}`, effect: "deny" });
    rules.push({ action: "edit", resource: `**/*.${ext}`, effect: "deny" });
  }
}

function pushFloorAndDenyRules(rules: PermissionRule[]): void {
  const secretDirPats = FLOOR_SECRET_AND_GIT_PATTERNS.filter((p) => p.startsWith("secrets/") || p.startsWith("**/secrets/"));
  const strictFloorPats = FLOOR_SECRET_AND_GIT_PATTERNS.filter((p) => !secretDirPats.includes(p));
  // AOM-02: Deny all actions on secrets/** first, then allow read-only source-code inspection
  // (e.g. src/core/security/secrets/api.ts) while keeping writes/edits/shell and all real secret/git files denied last.
  for (const pat of secretDirPats) {
    rules.push({ action: "*", resource: pat, effect: "deny" });
  }
  for (const ext of READ_ALLOWED_SECRET_CODE_EXTENSIONS) {
    for (const action of ["read", "grep", "glob"] as const) {
      rules.push({ action, resource: `secrets/**/*.${ext}`, effect: "allow" });
      rules.push({ action, resource: `**/secrets/**/*.${ext}`, effect: "allow" });
    }
  }
  for (const pat of strictFloorPats) {
    rules.push({ action: "*", resource: pat, effect: "deny" });
  }
  for (const cmd of new Set([...SHELL_SAFETY_DENY_COMMANDS, ...PYTHON_INLINE_DENY_PATTERNS, ...NODE_INLINE_DENY_PATTERNS])) {
    for (const form of [cmd, `* ${cmd}`, `*;${cmd}`, `*|${cmd}`, `*&${cmd}`]) {
      rules.push({ action: "shell", resource: form, effect: "deny" });
      rules.push({ action: "bash", resource: form, effect: "deny" });
    }
  }
  for (const secretPat of SHELL_SAFETY_DENY_PATTERNS) {
    rules.push({ action: "shell", resource: secretPat, effect: "deny" });
    rules.push({ action: "bash", resource: secretPat, effect: "deny" });
  }
  for (const envVar of DANGEROUS_SHELL_ENV_VARS) {
    rules.push({ action: "shell", resource: `*${envVar}=*`, effect: "deny" });
    rules.push({ action: "bash", resource: `*${envVar}=*`, effect: "deny" });
  }
  rules.push(
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "agent", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
    // OpenCode 2.7.0 control-plane actions: several default to allow or piggyback on `edit`.
    { action: "opencode_api", resource: "*", effect: "deny" },
    { action: "opencode_session_create", resource: "*", effect: "deny" },
    { action: "opencode_session_prompt", resource: "*", effect: "deny" },
    { action: "opencode_session_interrupt", resource: "*", effect: "deny" },
    { action: "opencode_session_rename", resource: "*", effect: "deny" },
    { action: "opencode_session_move", resource: "*", effect: "deny" },
    { action: "worktree_create", resource: "*", effect: "deny" },
  );
}

export function compileRolePermissions(
  role: RoleName,
  options: CompileRolePermissionsOptions = {},
): PermissionRule[] {
  const def = ROLE_DEFINITIONS[role];
  const rules = buildBaseRules();

  if (canUseLsp(role)) {
    rules.push({ action: "lsp", resource: "*", effect: "allow" });
  }

  if (role === "explorer") {
    rules.push({ action: "websearch", resource: "*", effect: "allow" });
    rules.push({ action: "webfetch", resource: "*", effect: "allow" });
  }

  pushMcpAllowRules(rules, resolveMcpAllows(options, def));

  if (role === "writer") {
    pushWriterWriteRules(rules, options, def);
  }

  if (isCodeWriteRole(role)) {
    pushCodeWriteRules(rules, options, def);
  }

  // Non-overridable security floor (LAST — last-match-wins)
  if (role === "writer") {
    pushWriterCodeExtensionFloor(rules);
  }

  pushFloorAndDenyRules(rules);

  return rules;
}
