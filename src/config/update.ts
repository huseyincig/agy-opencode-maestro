import { ROLE_DEFINITIONS } from "../roles/definitions.js";
import { parseModelString, writeFileAtomic, writeFileAtomicPrivate } from "../security.js";
import { ROLE_NAMES, type RoleId, type RoleName } from "../types.js";
import { buildDefaultConfigFile, getUserConfigPath, getWorkspaceConfigPath } from "./defaults.js";
import { assertEffectivePolicyNotWidened, assertPatchAllowedByPolicy } from "./policy.js";
import { loadEffectiveConfig, resolveEffectiveConfigFromFiles } from "./resolve.js";
import {
  assertValidVariantValue,
  clampConcurrency,
  clampFallbackAttempts,
  clampVerificationRepairTurns,
  clampRetainedRuns,
  clampStallThreshold,
  getModelBaseKey,
  isBuiltinRole,
  isValidCustomRoleName,
  mergeVariantsByEffort,
  normalizeInstructions,
  normalizeOptionalString,
  readConfigFile,
  type ConfigFile,
  type CustomRoleConfigOverride,
  type EffectiveConfig,
  type EffectiveRoleConfig,
  type GlobalConfigOverride,
  type RoleConfigOverride,
} from "./schema.js";
import {
  applyArrayMutation,
  canonicalizeModelConcurrencyKeys,
  type RolePatchMode,
} from "./update-helpers.js";

interface ApplyRoleConfigPatchOptions {
  dataDir: string;
  cwd?: string;
  scope: "user" | "workspace";
  role?: RoleId;
  mode: "replace" | "add" | "remove" | "reset" | "init";
  patch: CustomRoleConfigOverride & GlobalConfigOverride;
  caller?: "mcp" | "direct";
}

type NonInitMode = "replace" | "add" | "remove" | "reset";
type RoleDefinition = (typeof ROLE_DEFINITIONS)[RoleName];

const GLOBAL_PATCH_KEYS = [
  "maxConcurrency",
  "maxOutputChars",
  "batchDefaultTimeoutMs", "waitDefaultTimeoutMs",
  "diffMaxChars",
  "maxRetainedRuns",
  "maxFallbackAttempts", "maxVerificationRepairTurns",
  "stallThresholdMs",
  "modelConcurrency",
  "strictModelPolicy",
  "allowAdHocModelOverride",
  "allowWorkspaceModelExpansion",
  "allowAgentPolicyEscalation",
  "allowExternalCwd",
  "allowedExternalRoots",
  "autoRouting",
  "autoSelectSkills",
  "autoRotateGoAccounts",
  "autoStartControlCenter",
  "controlCenterPort",
  "diffExcludePaths",
] as const;

function hasGlobalPatch(patch: GlobalConfigOverride): boolean {
  return GLOBAL_PATCH_KEYS.some((key) => patch[key] !== undefined);
}

function applyGlobalNumericFields(global: GlobalConfigOverride, opts: ApplyRoleConfigPatchOptions): void {
  const patch = opts.patch;
  if (patch.maxConcurrency !== undefined) global.maxConcurrency = clampConcurrency(patch.maxConcurrency);
  if (patch.maxOutputChars !== undefined) {
    global.maxOutputChars = Math.max(500, Math.min(200_000, Math.trunc(patch.maxOutputChars)));
  }
  if (patch.batchDefaultTimeoutMs !== undefined) {
    global.batchDefaultTimeoutMs = Math.max(10_000, Math.min(1_800_000, Math.trunc(patch.batchDefaultTimeoutMs)));
  }
  if (patch.waitDefaultTimeoutMs !== undefined) global.waitDefaultTimeoutMs = Math.max(10_000, Math.min(300_000, Math.trunc(patch.waitDefaultTimeoutMs)));
  if (patch.diffMaxChars !== undefined) {
    global.diffMaxChars = Math.max(4_000, Math.min(200_000, Math.trunc(patch.diffMaxChars)));
  }
  if (opts.scope === "user" && patch.maxRetainedRuns !== undefined) {
    global.maxRetainedRuns = clampRetainedRuns(patch.maxRetainedRuns);
  }
  if (patch.maxFallbackAttempts !== undefined) {
    global.maxFallbackAttempts = clampFallbackAttempts(patch.maxFallbackAttempts);
  }
  if (patch.maxVerificationRepairTurns !== undefined) {
    global.maxVerificationRepairTurns = clampVerificationRepairTurns(patch.maxVerificationRepairTurns);
  }
  if (patch.stallThresholdMs !== undefined) {
    global.stallThresholdMs = clampStallThreshold(patch.stallThresholdMs);
  }
}

function applyGlobalModelConcurrency(
  global: GlobalConfigOverride,
  opts: ApplyRoleConfigPatchOptions,
  mode: NonInitMode,
): void {
  const modelConcurrency = opts.patch.modelConcurrency;
  if (modelConcurrency === undefined) return;
  if (mode === "reset") return;
  const normalized: Record<string, number> =
    mode === "replace" ? {} : canonicalizeModelConcurrencyKeys(global.modelConcurrency);
  for (const [k, v] of Object.entries(modelConcurrency)) {
    const key = getModelBaseKey(k);
    if (mode === "remove") delete normalized[key];
    else normalized[key] = clampConcurrency(v);
  }
  global.modelConcurrency = normalized;
}

function applyUserGlobalSecurityFields(global: GlobalConfigOverride, opts: ApplyRoleConfigPatchOptions): void {
  if (opts.scope !== "user") return;
  const { patch, caller } = opts;
  if (patch.strictModelPolicy !== undefined) global.strictModelPolicy = patch.strictModelPolicy;
  if (patch.allowAdHocModelOverride !== undefined) global.allowAdHocModelOverride = patch.allowAdHocModelOverride;
  if (patch.allowWorkspaceModelExpansion !== undefined) {
    global.allowWorkspaceModelExpansion = patch.allowWorkspaceModelExpansion;
  }
  if (caller !== "mcp" && patch.allowAgentPolicyEscalation !== undefined) {
    global.allowAgentPolicyEscalation = patch.allowAgentPolicyEscalation;
  }
  if (patch.allowExternalCwd !== undefined) global.allowExternalCwd = patch.allowExternalCwd;
}

function applyUserGlobalAllowedExternalRoots(
  global: GlobalConfigOverride,
  opts: ApplyRoleConfigPatchOptions,
  mode: NonInitMode,
): void {
  if (mode === "reset") return;
  if (opts.scope !== "user") return;
  const roots = opts.patch.allowedExternalRoots;
  if (roots === undefined) return;
  global.allowedExternalRoots = applyArrayMutation(global.allowedExternalRoots, roots, mode, []);
}

function applyGlobalToggles(global: GlobalConfigOverride, opts: ApplyRoleConfigPatchOptions): void {
  if (opts.patch.autoRouting !== undefined) global.autoRouting = opts.patch.autoRouting;
  if (opts.patch.autoSelectSkills !== undefined) global.autoSelectSkills = opts.patch.autoSelectSkills;
}

function applyUserGlobalAutoRotate(global: GlobalConfigOverride, opts: ApplyRoleConfigPatchOptions): void {
  if (opts.scope !== "user") return;
  if (opts.patch.autoRotateGoAccounts !== undefined) global.autoRotateGoAccounts = opts.patch.autoRotateGoAccounts;
  if (opts.patch.autoStartControlCenter !== undefined) global.autoStartControlCenter = opts.patch.autoStartControlCenter;
  if (opts.patch.controlCenterPort !== undefined) {
    const p = Math.trunc(opts.patch.controlCenterPort);
    global.controlCenterPort = p === 0 || (p >= 1024 && p <= 65_535) ? p : 0;
  }
}

function applyGlobalDiffExcludePaths(
  global: GlobalConfigOverride,
  opts: ApplyRoleConfigPatchOptions,
  mode: NonInitMode,
): void {
  if (mode === "reset") return;
  const patterns = opts.patch.diffExcludePaths;
  if (patterns === undefined) return;
  global.diffExcludePaths = applyArrayMutation(global.diffExcludePaths, patterns, mode, []);
}

function applyGlobalPatchFields(
  cfg: ConfigFile,
  opts: ApplyRoleConfigPatchOptions,
  mode: NonInitMode,
): void {
  if (!hasGlobalPatch(opts.patch)) return;
  const global = (cfg.global = cfg.global ?? {});
  applyGlobalNumericFields(global, opts);
  applyGlobalModelConcurrency(global, opts, mode);
  applyUserGlobalSecurityFields(global, opts);
  applyUserGlobalAllowedExternalRoots(global, opts, mode);
  applyGlobalToggles(global, opts);
  applyUserGlobalAutoRotate(global, opts);
  applyGlobalDiffExcludePaths(global, opts, mode);
}

function applyRoleModelField(cur: RoleConfigOverride, patch: RoleConfigOverride, mode: RolePatchMode): void {
  if (patch.model === undefined) return;
  if (mode === "remove") {
    throw new Error('Cannot modify scalar field "model" in mode="remove"; use mode="replace" or remove entries from "fallbacks".');
  }
  const parsed = parseModelString(patch.model);
  cur.model = `${parsed.providerID}/${parsed.modelID}`;
  if (patch.variant === undefined && parsed.variant !== undefined) {
    cur.variant = assertValidVariantValue(parsed.variant) ?? null;
  } else if (patch.variant === undefined && parsed.variant === undefined) {
    delete cur.variant;
  }
}

function applyRoleScalarFields(cur: RoleConfigOverride, patch: RoleConfigOverride): void {
  // N39: Validate variant tokens syntactically before mutating persisted config.
  if (patch.variant !== undefined) cur.variant = assertValidVariantValue(patch.variant) ?? null;
  if (patch.agent !== undefined) cur.agent = normalizeOptionalString(patch.agent) ?? null;
  // N37: Merge variantsByEffort sparsely into the current layer so partial workspace patches
  // never materialize unrelated built-in defaults over inherited user variants.
  if (patch.variantsByEffort !== undefined) {
    const next: NonNullable<RoleConfigOverride["variantsByEffort"]> = { ...(cur.variantsByEffort ?? {}) };
    for (const effort of ["fast", "balanced", "deep"] as const) {
      if (patch.variantsByEffort[effort] !== undefined) {
        next[effort] = assertValidVariantValue(patch.variantsByEffort[effort]) ?? null;
      }
    }
    cur.variantsByEffort = next;
  }
  if (patch.instructions !== undefined) cur.instructions = normalizeInstructions(patch.instructions) ?? null;
  if (patch.outputFormat !== undefined) cur.outputFormat = patch.outputFormat;
}

type ArrayRoleKey =
  | "fallbacks"
  | "defaultSkills"
  | "routingKeywords"
  | "allowedWriteGlobs"
  | "allowedShellPatterns"
  | "extraMcpAllows";

function applyArrayField(
  cur: RoleConfigOverride,
  key: ArrayRoleKey,
  inherited: string[],
  mode: RolePatchMode,
  incoming: string[] | undefined,
): void {
  const updated = applyArrayMutation(cur[key], incoming, mode, inherited);
  if (updated !== undefined) cur[key] = updated;
}

function applyRoleArrayFields(
  cur: RoleConfigOverride,
  baseDef: RoleDefinition,
  baseline: EffectiveRoleConfig | undefined,
  mode: RolePatchMode,
  opts: ApplyRoleConfigPatchOptions,
): void {
  // F56 + N38: Replace-semantics fields inherit the effective baseline when missing in the target layer;
  // additive workspace fields (defaultSkills, routingKeywords) start empty in the workspace layer so
  // user entries are never pinned into .agy-opencode.json.
  applyArrayField(cur, "fallbacks", baseline?.fallbacks ?? baseDef.defaultFallbacks, mode, opts.patch.fallbacks);
  const skillsBaseline = opts.scope === "workspace" ? [] : (baseline?.defaultSkills ?? baseDef.defaultSkills);
  const keywordsBaseline = opts.scope === "workspace" ? [] : (baseline?.routingKeywords ?? []);
  applyArrayField(cur, "defaultSkills", skillsBaseline, mode, opts.patch.defaultSkills);
  applyArrayField(cur, "routingKeywords", keywordsBaseline, mode, opts.patch.routingKeywords);
  if (opts.scope !== "user") return;
  applyArrayField(cur, "allowedWriteGlobs", baseline?.allowedWriteGlobs ?? baseDef.defaultWriteGlobs, mode, opts.patch.allowedWriteGlobs);
  applyArrayField(cur, "allowedShellPatterns", baseline?.allowedShellPatterns ?? baseDef.defaultShellPatterns, mode, opts.patch.allowedShellPatterns);
  applyArrayField(cur, "extraMcpAllows", baseline?.extraMcpAllows ?? baseDef.defaultMcpAllows, mode, opts.patch.extraMcpAllows);
}

function applyCommonRoleFields(
  cur: RoleConfigOverride,
  baseDef: RoleDefinition,
  baseline: EffectiveRoleConfig | undefined,
  mode: RolePatchMode,
  opts: ApplyRoleConfigPatchOptions,
): void {
  applyRoleModelField(cur, opts.patch, mode);
  applyRoleScalarFields(cur, opts.patch);
  applyRoleArrayFields(cur, baseDef, baseline, mode, opts);
}

function applyBuiltinRolePatch(
  cfg: ConfigFile,
  opts: ApplyRoleConfigPatchOptions,
  role: RoleName,
  mode: NonInitMode,
  beforeEffective: EffectiveConfig,
): void {
  cfg.roles = cfg.roles ?? {};
  if (mode === "reset") {
    delete cfg.roles[role];
    return;
  }
  const cur: RoleConfigOverride = { ...(cfg.roles[role] ?? {}) };
  applyCommonRoleFields(cur, ROLE_DEFINITIONS[role], beforeEffective.roles[role], mode, opts);
  cfg.roles[role] = cur;
}

function resolveCustomRoleBaseRole(
  opts: ApplyRoleConfigPatchOptions,
  existingCur: CustomRoleConfigOverride | undefined,
  userCfgExisting: CustomRoleConfigOverride | undefined,
  role: RoleId,
): RoleName {
  const resolvedBaseRole = opts.patch.extends ?? existingCur?.extends ?? userCfgExisting?.extends;
  if (!resolvedBaseRole || !isBuiltinRole(resolvedBaseRole)) {
    throw new Error(`Custom role "${role}" requires "extends" to be one of [${ROLE_NAMES.join(", ")}].`);
  }
  return resolvedBaseRole;
}

function applyCustomRolePatch(
  cfg: ConfigFile,
  opts: ApplyRoleConfigPatchOptions,
  role: RoleId,
  mode: NonInitMode,
  beforeEffective: EffectiveConfig,
): void {
  cfg.customRoles = cfg.customRoles ?? {};
  if (mode === "reset") {
    delete cfg.customRoles[role];
    return;
  }
  const existingCur = cfg.customRoles[role];
  const userCfgExisting =
    opts.scope === "workspace" ? readConfigFile(getUserConfigPath(opts.dataDir), []).customRoles?.[role] : undefined;
  const resolvedBaseRole = resolveCustomRoleBaseRole(opts, existingCur, userCfgExisting, role);
  const cur: CustomRoleConfigOverride = { ...(existingCur ?? {}) };
  if (opts.scope === "user" || !userCfgExisting?.extends) cur.extends = resolvedBaseRole;
  if (opts.patch.description !== undefined) cur.description = opts.patch.description.trim();
  const baseline = beforeEffective.customRoles[role] ?? beforeEffective.roles[resolvedBaseRole];
  applyCommonRoleFields(cur, ROLE_DEFINITIONS[resolvedBaseRole], baseline, mode, opts);
  cfg.customRoles[role] = cur;
}

function applyRolePatchFields(
  cfg: ConfigFile,
  opts: ApplyRoleConfigPatchOptions,
  role: RoleId,
  mode: NonInitMode,
  beforeEffective: EffectiveConfig,
): void {
  if (isBuiltinRole(role)) applyBuiltinRolePatch(cfg, opts, role, mode, beforeEffective);
  else applyCustomRolePatch(cfg, opts, role, mode, beforeEffective);
}

function initializeConfigDefaults(cfg: ConfigFile): void {
  const defaults = buildDefaultConfigFile();
  cfg.global = { ...defaults.global, ...(cfg.global ?? {}) };
  cfg.roles = cfg.roles ?? {};
  for (const r of ROLE_NAMES) {
    const defRole = defaults.roles![r]!;
    const curRole = cfg.roles[r];
    if (!curRole) {
      cfg.roles[r] = { ...defRole };
      continue;
    }
    let baseModel = curRole.model ?? defRole.model!;
    let resolvedVariant = curRole.variant;
    if (curRole.model && curRole.variant === undefined) {
      try {
        const parsed = parseModelString(curRole.model);
        baseModel = `${parsed.providerID}/${parsed.modelID}`;
        resolvedVariant = parsed.variant ?? null;
      } catch {
        // keep raw if invalid
      }
    }
    if (resolvedVariant !== undefined) resolvedVariant = assertValidVariantValue(resolvedVariant) ?? null;
    if (curRole.variantsByEffort) {
      for (const effort of ["fast", "balanced", "deep"] as const) {
        if (curRole.variantsByEffort[effort] !== undefined) assertValidVariantValue(curRole.variantsByEffort[effort]);
      }
    }
    cfg.roles[r] = {
      ...defRole,
      ...curRole,
      model: baseModel,
      variant: resolvedVariant !== undefined ? resolvedVariant : defRole.variant,
      variantsByEffort: mergeVariantsByEffort(
        ROLE_DEFINITIONS[r].defaultVariantsByEffort,
        curRole.variantsByEffort,
      ),
    };
  }
  cfg.customRoles = cfg.customRoles ?? {};
}

function handleInitMode(
  opts: ApplyRoleConfigPatchOptions,
  cfg: ConfigFile,
  configPath: string,
  beforeEffective: EffectiveConfig,
  userConfigPath: string,
  allowAgentPolicyEscalation: boolean,
): { configPath: string; effective: EffectiveConfig } {
  initializeConfigDefaults(cfg);
  const afterInitEffective = resolveEffectiveConfigFromFiles(cfg, {});
  assertEffectivePolicyNotWidened({
    before: beforeEffective,
    after: afterInitEffective,
    userConfigPath,
    caller: opts.caller,
    allowAgentPolicyEscalation,
  });
  writeFileAtomicPrivate(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
  return { configPath, effective: loadEffectiveConfig({ dataDir: opts.dataDir, cwd: opts.cwd }) };
}

function finalizePatch(
  opts: ApplyRoleConfigPatchOptions,
  cfg: ConfigFile,
  configPath: string,
  beforeEffective: EffectiveConfig,
  userConfigPath: string,
  existingUserCfg: ConfigFile,
): { configPath: string; effective: EffectiveConfig } {
  // B03 + D024: Compare user-only effective config for scope="user" and user+workspace for scope="workspace".
  const candidateUserCfg = opts.scope === "user" ? cfg : existingUserCfg;
  const candidateWsCfg = opts.scope === "workspace" ? cfg : {};
  const afterEffective = resolveEffectiveConfigFromFiles(candidateUserCfg, candidateWsCfg);
  assertEffectivePolicyNotWidened({
    before: beforeEffective,
    after: afterEffective,
    userConfigPath,
    caller: opts.caller,
    allowAgentPolicyEscalation: existingUserCfg.global?.allowAgentPolicyEscalation === true,
  });

  const serialized = `${JSON.stringify(cfg, null, 2)}\n`;
  if (opts.scope === "user") {
    writeFileAtomicPrivate(configPath, serialized);
  } else {
    // A20 + A22: Atomic workspace write WITHOUT modifying the project directory's permissions
    writeFileAtomic(configPath, serialized, { privateDir: false });
  }
  return {
    configPath,
    effective: loadEffectiveConfig({
      dataDir: opts.dataDir,
      ...(opts.scope === "workspace" ? { cwd: opts.cwd } : {}),
    }),
  };
}

function validateRoleTarget(role: RoleId | undefined): void {
  if (role && !isBuiltinRole(role) && !isValidCustomRoleName(role)) {
    throw new Error(
      `Invalid role name "${role}". Built-in roles are [${ROLE_NAMES.join(", ")}]; custom role names must match ^[a-z][a-z0-9_-]{1,39}$ and cannot be "auto".`,
    );
  }
}

function validatePatchModelValues(patch: CustomRoleConfigOverride & GlobalConfigOverride): void {
  if (patch.model !== undefined) parseModelString(patch.model);
  if (patch.fallbacks !== undefined) {
    for (const fb of patch.fallbacks) parseModelString(fb);
  }
  if (patch.modelConcurrency !== undefined) {
    for (const key of Object.keys(patch.modelConcurrency)) parseModelString(key);
  }
}

export function applyRoleConfigPatch(
  opts: ApplyRoleConfigPatchOptions,
): { configPath: string; effective: EffectiveConfig } {
  if (opts.scope === "workspace" && !opts.cwd) {
    throw new Error("Workspace scope requires a resolved workspace cwd.");
  }

  assertPatchAllowedByPolicy(opts);
  validateRoleTarget(opts.role);
  validatePatchModelValues(opts.patch);

  const userConfigPath = getUserConfigPath(opts.dataDir);
  // D020: Strictly parse user config so corrupt/unreadable user policy is NEVER overwritten.
  const existingUserCfg: ConfigFile = readConfigFile(userConfigPath, [], { strict: true });
  // D024: For scope="user", evaluate policy strictly user-only (never read unvalidated workspace config).
  const existingWsCfg: ConfigFile =
    opts.scope === "workspace" && opts.cwd ? readConfigFile(getWorkspaceConfigPath(opts.cwd), []) : {};
  const beforeEffective = resolveEffectiveConfigFromFiles(existingUserCfg, existingWsCfg);

  const configPath = opts.scope === "user" ? userConfigPath : getWorkspaceConfigPath(opts.cwd!);
  // F14: Mutating an existing workspace file must read it strictly so malformed JSON or
  // schema-invalid content rejects the mutation instead of being replaced by `{}`.
  const cfg: ConfigFile = readConfigFile(configPath, [], { strict: true });

  if (opts.mode === "init") {
    return handleInitMode(
      opts,
      cfg,
      configPath,
      beforeEffective,
      userConfigPath,
      existingUserCfg.global?.allowAgentPolicyEscalation === true,
    );
  }

  const mode = opts.mode;
  applyGlobalPatchFields(cfg, opts, mode);
  if (opts.role) applyRolePatchFields(cfg, opts, opts.role, mode, beforeEffective);
  else if (mode === "reset") delete cfg.global;

  return finalizePatch(opts, cfg, configPath, beforeEffective, userConfigPath, existingUserCfg);
}
