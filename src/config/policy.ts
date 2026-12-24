import { WORKSPACE_SAFE_SHELL_TOKEN } from "../roles/definitions.js";
import { compileRolePermissions, isPatternAllowedByGlobs } from "../roles/permissions.js";
import { parseModelString } from "../security.js";
import { getUserConfigPath } from "./defaults.js";
import { isBlanketDiffExcludePattern, loadEffectiveConfig } from "./resolve.js";
import {
  buildAuthorizedPoolSet,
  clampVerificationRepairTurns,
  listAllEffectiveRoles,
  PRIVILEGE_KEYS,
  readConfigFile,
  USER_ONLY_GLOBAL_KEYS,
  type CustomRoleConfigOverride,
  type EffectiveConfig,
  type EffectiveRoleConfig,
  type GlobalConfigOverride,
} from "./schema.js";

interface PatchPolicyOptions {
  dataDir: string;
  scope: "user" | "workspace";
  mode: "replace" | "add" | "remove" | "reset" | "init";
  patch: CustomRoleConfigOverride & GlobalConfigOverride;
  caller?: "mcp" | "direct";
}

function collectAuthorizedModelPool(cfg: EffectiveConfig): Set<string> {
  const pool = new Set<string>();
  for (const rc of listAllEffectiveRoles(cfg)) {
    for (const baseKey of buildAuthorizedPoolSet(rc.model, rc.fallbacks)) {
      pool.add(baseKey);
    }
  }
  return pool;
}

function collectModelPolicyFlagViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  if (before.strictModelPolicy && !after.strictModelPolicy) violations.push("strictModelPolicy=false");
  if (!before.allowAdHocModelOverride && after.allowAdHocModelOverride) violations.push("allowAdHocModelOverride=true");
  if (!before.allowWorkspaceModelExpansion && after.allowWorkspaceModelExpansion) {
    violations.push("allowWorkspaceModelExpansion=true");
  }
  // F37: reset must not re-enable user-disabled Go account rotation (a non-escalatable user control).
  if (!before.autoRotateGoAccounts && after.autoRotateGoAccounts) violations.push("autoRotateGoAccounts=true");
}

function collectAccessPolicyFlagViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  if (!before.allowAgentPolicyEscalation && after.allowAgentPolicyEscalation) {
    violations.push("allowAgentPolicyEscalation=true");
  }
  if (!before.allowExternalCwd && after.allowExternalCwd) violations.push("allowExternalCwd=true");
}

function collectExternalRootViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  const beforeRoots = new Set(before.allowedExternalRoots);
  for (const root of after.allowedExternalRoots) {
    if (!beforeRoots.has(root)) violations.push(`allowedExternalRoots+=${root}`);
  }
}

function collectModelPoolViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  const beforePool = collectAuthorizedModelPool(before);
  for (const modelKey of collectAuthorizedModelPool(after)) {
    if (!beforePool.has(modelKey)) {
      violations.push(`modelPool+=${modelKey} (outside authorized model pool)`);
    }
  }
}

function collectModelConcurrencyViolations(
  before: EffectiveConfig,
  after: EffectiveConfig,
  violations: string[],
): void {
  for (const [modelKey, beforeCap] of Object.entries(before.modelConcurrency)) {
    const afterCap = after.modelConcurrency[modelKey];
    if (afterCap === undefined || afterCap > beforeCap) {
      violations.push(`modelConcurrency["${modelKey}"]=${afterCap ?? "unlimited"} (> ${beforeCap})`);
    }
  }
}

function collectCapacityViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  // D021: Enforce user hard capacity/retry caps so MCP mutations cannot raise user-set limits.
  if (after.maxConcurrency > before.maxConcurrency) {
    violations.push(`maxConcurrency=${after.maxConcurrency} (> ${before.maxConcurrency})`);
  }
  if (after.maxFallbackAttempts > before.maxFallbackAttempts) {
    violations.push(`maxFallbackAttempts=${after.maxFallbackAttempts} (> ${before.maxFallbackAttempts})`);
  }
  if (after.maxVerificationRepairTurns > before.maxVerificationRepairTurns) {
    violations.push(`maxVerificationRepairTurns=${after.maxVerificationRepairTurns} (> ${before.maxVerificationRepairTurns})`);
  }
  if (after.maxRetainedRuns !== before.maxRetainedRuns) {
    violations.push(`maxRetainedRuns=${after.maxRetainedRuns} (!= ${before.maxRetainedRuns})`);
  }
  collectModelConcurrencyViolations(before, after, violations);
}

function collectBaseRoleChangeViolation(
  existingBaseline: EffectiveRoleConfig,
  afterRole: EffectiveRoleConfig,
  violations: string[],
): void {
  // D021: If an existing custom role changed its baseRole, verify compiled allow actions did not widen!
  const beforeActions = new Set(
    compileRolePermissions(existingBaseline.baseRole, {
      allowedWriteGlobs: existingBaseline.allowedWriteGlobs,
      allowedShellPatterns: existingBaseline.allowedShellPatterns,
      extraMcpAllows: existingBaseline.extraMcpAllows,
    })
      .filter((r) => r.effect === "allow")
      .map((r) => r.action),
  );
  const afterActions = compileRolePermissions(afterRole.baseRole, {
    allowedWriteGlobs: afterRole.allowedWriteGlobs,
    allowedShellPatterns: afterRole.allowedShellPatterns,
    extraMcpAllows: afterRole.extraMcpAllows,
  })
    .filter((r) => r.effect === "allow")
    .map((r) => r.action);
  for (const act of afterActions) {
    if (!beforeActions.has(act)) {
      violations.push(`${afterRole.role}.extends=${afterRole.baseRole} (adds capability "${act}")`);
    }
  }
}

function collectWriteGlobViolations(
  afterRole: EffectiveRoleConfig,
  baseline: EffectiveRoleConfig,
  violations: string[],
): void {
  for (const glob of afterRole.allowedWriteGlobs) {
    if (!isPatternAllowedByGlobs(glob, baseline.allowedWriteGlobs)) {
      violations.push(`${afterRole.role}.allowedWriteGlobs+=${glob}`);
    }
  }
}

function collectListAdditions(
  role: string,
  label: string,
  after: string[],
  baseline: string[],
  violations: string[],
): void {
  const base = new Set(baseline);
  for (const item of after) {
    if (!base.has(item)) violations.push(`${role}.${label}+=${item}`);
  }
}

function collectShellPatternViolations(
  afterRole: EffectiveRoleConfig,
  baseline: EffectiveRoleConfig,
  violations: string[],
): void {
  const baseHasWorkspaceSafe = baseline.allowedShellPatterns.some((p) => p.trim() === WORKSPACE_SAFE_SHELL_TOKEN);
  if (baseHasWorkspaceSafe) {
    // Narrowing from workspace-safe to specific non-wildcard patterns is allowed; bare "*" is always widening.
    for (const item of afterRole.allowedShellPatterns) {
      if (item.trim() === "*") violations.push(`${afterRole.role}.allowedShellPatterns+=${item}`);
    }
    return;
  }
  collectListAdditions(
    afterRole.role,
    "allowedShellPatterns",
    afterRole.allowedShellPatterns,
    baseline.allowedShellPatterns,
    violations,
  );
}

function collectRoleViolation(
  afterRole: EffectiveRoleConfig,
  baseline: EffectiveRoleConfig,
  existingBaseline: EffectiveRoleConfig | undefined,
  violations: string[],
): void {
  if (existingBaseline && existingBaseline.baseRole !== afterRole.baseRole) {
    collectBaseRoleChangeViolation(existingBaseline, afterRole, violations);
  }
  collectWriteGlobViolations(afterRole, baseline, violations);
  collectShellPatternViolations(afterRole, baseline, violations);
  collectListAdditions(afterRole.role, "extraMcpAllows", afterRole.extraMcpAllows, baseline.extraMcpAllows, violations);
}

function collectRolePolicyViolations(before: EffectiveConfig, after: EffectiveConfig, violations: string[]): void {
  const beforeRolesByName = new Map<string, EffectiveRoleConfig>(
    listAllEffectiveRoles(before).map((r) => [r.role, r]),
  );
  for (const afterRole of listAllEffectiveRoles(after)) {
    const existingBaseline = beforeRolesByName.get(afterRole.role);
    const baseline = existingBaseline ?? before.roles[afterRole.baseRole];
    if (!baseline) continue;
    collectRoleViolation(afterRole, baseline, existingBaseline, violations);
  }
}

/**
 * B03: Effective-config non-expansion check applied to EVERY MCP config mutation
 * (replace, add, remove, reset, init) before persisting to disk.
 */
export function assertEffectivePolicyNotWidened(opts: {
  before: EffectiveConfig;
  after: EffectiveConfig;
  userConfigPath: string;
  caller?: "mcp" | "direct";
  allowAgentPolicyEscalation?: boolean;
}): void {
  if (opts.caller !== "mcp" || opts.allowAgentPolicyEscalation === true) return;
  const { before, after, userConfigPath } = opts;
  const violations: string[] = [];
  collectModelPolicyFlagViolations(before, after, violations);
  collectAccessPolicyFlagViolations(before, after, violations);
  collectExternalRootViolations(before, after, violations);
  collectModelPoolViolations(before, after, violations);
  collectCapacityViolations(before, after, violations);
  collectRolePolicyViolations(before, after, violations);
  if (violations.length > 0) {
    throw new Error(
      `Security policy field(s) [${violations.join(", ")}] cannot be widened or relaxed via aom_configure_role while global.allowAgentPolicyEscalation is false. Edit ${userConfigPath} directly (or set global.allowAgentPolicyEscalation=true in that file).`,
    );
  }
}

function assertWorkspaceScopePatchAllowed(opts: PatchPolicyOptions): void {
  if (opts.mode === "init") {
    throw new Error('Cannot use mode="init" in workspace scope. Use scope="user" to initialize config.json.');
  }
  if (opts.patch.maxVerificationRepairTurns !== undefined) {
    const cap = loadEffectiveConfig({ dataDir: opts.dataDir }).maxVerificationRepairTurns;
    const clamped = clampVerificationRepairTurns(opts.patch.maxVerificationRepairTurns);
    if (clamped > cap) {
      throw new Error(
        `Workspace scope cannot raise maxVerificationRepairTurns (${opts.patch.maxVerificationRepairTurns}) above user cap (${cap}); workspace .agy-opencode.json may only lower it.`,
      );
    }
  }
  for (const privKey of PRIVILEGE_KEYS) {
    if (opts.patch[privKey] !== undefined) {
      throw new Error(
        `Cannot modify privilege-widening field "${privKey}" in workspace scope (.agy-opencode.json). Use scope="user" instead.`,
      );
    }
  }
  for (const secKey of USER_ONLY_GLOBAL_KEYS) {
    if (opts.patch[secKey] !== undefined) {
      throw new Error(
        `Cannot modify security/model policy field "${secKey}" in workspace scope (.agy-opencode.json). Use scope="user" instead.`,
      );
    }
  }
}

function assertEscalationFieldNotPatched(opts: PatchPolicyOptions, userConfigPath: string): void {
  if (opts.patch.allowAgentPolicyEscalation !== undefined) {
    throw new Error(
      `Field "allowAgentPolicyEscalation" cannot be modified via aom_configure_role. Edit ${userConfigPath} directly.`,
    );
  }
}

function collectFlagBlockedReasons(opts: PatchPolicyOptions, blockedReasons: string[]): void {
  const patch = opts.patch;
  if (patch.strictModelPolicy === false) blockedReasons.push("strictModelPolicy=false");
  if (patch.allowAdHocModelOverride === true) blockedReasons.push("allowAdHocModelOverride=true");
  if (patch.allowWorkspaceModelExpansion === true) blockedReasons.push("allowWorkspaceModelExpansion=true");
  if (patch.allowExternalCwd === true) blockedReasons.push("allowExternalCwd=true");
  if (patch.autoRotateGoAccounts !== undefined) blockedReasons.push("autoRotateGoAccounts");
  if (patch.maxRetainedRuns !== undefined) blockedReasons.push("maxRetainedRuns");
  if (opts.mode !== "remove" && patch.allowedExternalRoots !== undefined) {
    blockedReasons.push("allowedExternalRoots");
  }
}

function collectModelBlockedReasons(opts: PatchPolicyOptions, blockedReasons: string[]): void {
  if (opts.patch.model === undefined) return;
  const currentUserEffective = loadEffectiveConfig({ dataDir: opts.dataDir });
  const authorizedUserModels = collectAuthorizedModelPool(currentUserEffective);
  const parsedModel = parseModelString(opts.patch.model);
  const baseKey = `${parsedModel.providerID}/${parsedModel.modelID}`;
  if (!authorizedUserModels.has(baseKey)) {
    blockedReasons.push(`model=${baseKey} (outside authorized model pool)`);
  }
}

function collectFallbackBlockedReasons(
  opts: PatchPolicyOptions,
  fallbacks: string[],
  blockedReasons: string[],
): void {
  const currentUserEffective = loadEffectiveConfig({ dataDir: opts.dataDir });
  const authorizedUserModels = collectAuthorizedModelPool(currentUserEffective);
  for (const fb of fallbacks) {
    const parsedFb = parseModelString(fb);
    const baseKey = `${parsedFb.providerID}/${parsedFb.modelID}`;
    if (!authorizedUserModels.has(baseKey)) {
      blockedReasons.push(`fallbacks+=${baseKey} (outside authorized model pool)`);
    }
  }
}

function collectNonRemoveBlockedReasons(opts: PatchPolicyOptions, blockedReasons: string[]): void {
  for (const privKey of PRIVILEGE_KEYS) {
    if (opts.patch[privKey] !== undefined) blockedReasons.push(privKey);
  }
  if (opts.patch.diffExcludePaths?.some((p) => isBlanketDiffExcludePattern(p))) {
    blockedReasons.push("diffExcludePaths (blanket pattern hides all files from diff review)");
  }
  if (opts.patch.fallbacks !== undefined) {
    collectFallbackBlockedReasons(opts, opts.patch.fallbacks, blockedReasons);
  }
}

function collectPatchBlockedReasons(opts: PatchPolicyOptions, blockedReasons: string[]): void {
  collectFlagBlockedReasons(opts, blockedReasons);
  collectModelBlockedReasons(opts, blockedReasons);
  if (opts.mode !== "remove") collectNonRemoveBlockedReasons(opts, blockedReasons);
}

export function assertPatchAllowedByPolicy(opts: PatchPolicyOptions): void {
  if (opts.scope === "workspace") {
    assertWorkspaceScopePatchAllowed(opts);
  }

  // M22 + N12 + B03: Prevent agent-initiated policy escalation or unauthorized model-pool expansion via MCP.
  if (opts.caller !== "mcp" || opts.mode === "init") return;

  const userConfigPath = getUserConfigPath(opts.dataDir);
  assertEscalationFieldNotPatched(opts, userConfigPath);
  const existingUserCfg = readConfigFile(userConfigPath, [], { strict: true });
  if (existingUserCfg.global?.allowAgentPolicyEscalation === true) return;

  const blockedReasons: string[] = [];
  collectPatchBlockedReasons(opts, blockedReasons);
  if (blockedReasons.length > 0) {
    throw new Error(
      `Security policy field(s) [${blockedReasons.join(", ")}] cannot be relaxed via aom_configure_role while global.allowAgentPolicyEscalation is false. Edit ${userConfigPath} directly (or set global.allowAgentPolicyEscalation=true in that file).`,
    );
  }
}
