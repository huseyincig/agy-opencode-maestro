import type { PermissionRule, RoleName } from "../types.js";
import {
  FLOOR_SECRET_AND_GIT_PATTERNS,
  isCodeWriteRole,
  NON_OVERRIDABLE_CODE_EXTENSIONS,
  READ_ALLOWED_SECRET_CODE_EXTENSIONS,
  ROLE_DEFINITIONS,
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
      `Task writeScope [${rejected.join(", ")}] exceeds user allowedWriteGlobs [${allowedWriteGlobs.join(", ")}]. Task scope may only narrow user permissions.`,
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
  "external_directory",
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

function pushMcpAllowRules(rules: PermissionRule[], mcpAllows: string[]): void {
  for (const rawAction of mcpAllows) {
    const mcpAction = rawAction.trim();
    if (!mcpAction || RESERVED_NON_MCP_ACTIONS.has(mcpAction.toLowerCase())) continue;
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
  for (const pat of patterns) {
    if (!pat || pat === "*") continue;
    rules.push({ action: "shell", resource: pat, effect: "allow" });
    rules.push({ action: "bash", resource: pat, effect: "allow" });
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
  rules.push(
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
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
