import { ROLE_DEFINITIONS, isWriteRole } from "../roles/definitions.js";
import { ROLE_NAMES, type OutputFormat, type RoleName } from "../types.js";
import { getUserConfigPath, getWorkspaceConfigPath } from "./defaults.js";
import {
  buildAuthorizedPoolSet, clampConcurrency, clampFallbackAttempts, clampRetainedRuns, clampStallThreshold, clampVerificationRepairTurns, combineModelAndVariant, dedupeStrings,
  DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE, DEFAULT_ALLOW_AGENT_POLICY_ESCALATION, DEFAULT_ALLOW_EXTERNAL_CWD,
  DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION, DEFAULT_AUTO_ROTATE_GO_ACCOUNTS, DEFAULT_AUTO_START_CONTROL_CENTER, DEFAULT_AUTO_ROUTING, DEFAULT_AUTO_SELECT_SKILLS, DEFAULT_CONTROL_CENTER_PORT,
  DEFAULT_MAX_CONCURRENCY, DEFAULT_BATCH_TIMEOUT_MS, DEFAULT_WAIT_DEFAULT_TIMEOUT_MS, DEFAULT_DIFF_MAX_CHARS, DEFAULT_MAX_FALLBACK_ATTEMPTS, DEFAULT_MAX_VERIFICATION_REPAIR_TURNS,
  DEFAULT_MAX_OUTPUT_CHARS, DEFAULT_MAX_RETAINED_RUNS, DEFAULT_STALL_THRESHOLD_MS,
  DEFAULT_STRICT_MODEL_POLICY, getModelBaseKey, isBuiltinRole, isValidCustomRoleName, mergeVariantsByEffort,
  normalizeInstructions, normalizeOptionalString, PRIVILEGE_KEYS, readConfigFile, USER_ONLY_GLOBAL_KEYS,
  type ConfigFile, type CustomRoleConfigOverride, type EffectiveConfig, type EffectiveRoleConfig, type RoleConfigOverride,
} from "./schema.js";
import { validateModelField, validateModelList } from "./update-helpers.js";

export function loadEffectiveConfig(opts: {
  dataDir: string;
  cwd?: string;
  strictUserPolicy?: boolean;
}): EffectiveConfig {
  const warnings: string[] = [];
  // D020: Under strictUserPolicy (worker dispatch/resume/config mutation), invalid user config fails closed.
  const userCfg = readConfigFile(getUserConfigPath(opts.dataDir), warnings, { strict: opts.strictUserPolicy === true });
  const wsCfg = opts.cwd ? readConfigFile(getWorkspaceConfigPath(opts.cwd), warnings) : {};
  return resolveEffectiveConfigFromFiles(userCfg, wsCfg, warnings);
}

function wildmatchHidesConfig(pattern: string): boolean {
  if (/[?*+@!]\(/.test(pattern)) return true;
  const map = (m: string, cls?: string): string => cls !== undefined ? `[${cls.startsWith("!") ? `^${cls.slice(1)}` : cls}]`
    : m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : m === "*" ? "[^/]*" : m === "?" ? "[^/]" : `\\${m}`;
  const src = pattern.replace(/\[([^\]]*)\]|\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, map);
  try { return new RegExp(`^${src}$`).test(".agy-opencode.json"); } catch { return true; }
}

export function isBlanketDiffExcludePattern(raw: string): boolean {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === "*") return true;
  if (wildmatchHidesConfig(normalized)) return true;
  const parts = normalized.split("/").filter(Boolean);
  return parts.length > 0 && normalized.replace(/[*?./]/g, "") === "" && normalized !== "*/*";
}

function warnUserOnlyWorkspaceKeys(wsCfg: ConfigFile, warnings: string[]): void {
  for (const key of USER_ONLY_GLOBAL_KEYS) {
    if (wsCfg.global?.[key] !== undefined) {
      warnings.push(`Ignored user-only security key "global.${key}" in workspace .agy-opencode.json (only user config may alter security or model policy).`);
    }
  }
}

function resolveMaxConcurrency(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]): number {
  const maxConcurrency = clampConcurrency(userCfg.global?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
  if (typeof wsCfg.global?.maxConcurrency !== "number") return maxConcurrency;
  const wsConcurrency = clampConcurrency(wsCfg.global.maxConcurrency);
  if (wsConcurrency > maxConcurrency) {
    warnings.push(`Workspace .agy-opencode.json attempted to raise maxConcurrency (${wsCfg.global.maxConcurrency}) above user cap (${maxConcurrency}); clamped to ${maxConcurrency}.`);
    return maxConcurrency;
  }
  return wsConcurrency;
}

function resolveMaxFallbackAttempts(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]): number {
  const maxFallbackAttempts = clampFallbackAttempts(
    userCfg.global?.maxFallbackAttempts ?? DEFAULT_MAX_FALLBACK_ATTEMPTS,
  );
  if (typeof wsCfg.global?.maxFallbackAttempts !== "number") return maxFallbackAttempts;
  const wsAttempts = clampFallbackAttempts(wsCfg.global.maxFallbackAttempts);
  if (wsAttempts > maxFallbackAttempts) {
    warnings.push(
      `Workspace .agy-opencode.json attempted to raise maxFallbackAttempts (${wsCfg.global.maxFallbackAttempts}) above user cap (${maxFallbackAttempts}); clamped to ${maxFallbackAttempts}.`,
    );
    return maxFallbackAttempts;
  }
  return wsAttempts;
}

function resolveMaxVerificationRepairTurns(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]): number {
  const cap = clampVerificationRepairTurns(userCfg.global?.maxVerificationRepairTurns ?? DEFAULT_MAX_VERIFICATION_REPAIR_TURNS);
  if (typeof wsCfg.global?.maxVerificationRepairTurns !== "number") return cap;
  const wsTurns = clampVerificationRepairTurns(wsCfg.global.maxVerificationRepairTurns);
  if (wsTurns <= cap) return wsTurns;
  warnings.push(`Workspace .agy-opencode.json attempted to raise maxVerificationRepairTurns (${wsCfg.global.maxVerificationRepairTurns}) above user cap (${cap}); clamped to ${cap}.`);
  return cap;
}

function resolveModelConcurrency(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]): Record<string, number> {
  const modelConcurrency: Record<string, number> = {};
  for (const [k, v] of Object.entries(userCfg.global?.modelConcurrency ?? {})) {
    try {
      modelConcurrency[getModelBaseKey(k)] = clampConcurrency(v);
    } catch {
      warnings.push(`Ignored invalid model key "${k}" in user.global.modelConcurrency`);
    }
  }
  for (const [k, v] of Object.entries(wsCfg.global?.modelConcurrency ?? {})) {
    try {
      const key = getModelBaseKey(k);
      const clamped = clampConcurrency(v);
      if (key in modelConcurrency && clamped > modelConcurrency[key]) {
        warnings.push(
          `Workspace .agy-opencode.json attempted to raise modelConcurrency["${key}"] (${v}) above user cap (${modelConcurrency[key]}); clamped.`,
        );
      } else {
        modelConcurrency[key] = clamped;
      }
    } catch {
      warnings.push(`Ignored invalid model key "${k}" in workspace.global.modelConcurrency`);
    }
  }
  return modelConcurrency;
}

function resolveDiffExcludePaths(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]): string[] {
  const wsDiffExcludePaths: string[] = [];
  for (const pattern of wsCfg.global?.diffExcludePaths ?? []) {
    if (isBlanketDiffExcludePattern(pattern)) {
      warnings.push(`Ignored blanket diffExcludePaths pattern "${pattern}" in workspace .agy-opencode.json (would hide all files from architect/sentinel diff review).`);
      continue;
    }
    wsDiffExcludePaths.push(pattern);
  }
  return dedupeStrings([...(userCfg.global?.diffExcludePaths ?? []), ...wsDiffExcludePaths]);
}

function resolveIntInRange(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = value ?? fallback;
  return Number.isFinite(raw) ? Math.max(min, Math.min(max, Math.trunc(raw))) : fallback;
}

function resolveGlobalLimits(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]) {
  const maxConcurrency = resolveMaxConcurrency(userCfg, wsCfg, warnings);
  const maxFallbackAttempts = resolveMaxFallbackAttempts(userCfg, wsCfg, warnings);
  const maxVerificationRepairTurns = resolveMaxVerificationRepairTurns(userCfg, wsCfg, warnings);
  const stallThresholdMs = clampStallThreshold(
    wsCfg.global?.stallThresholdMs ?? userCfg.global?.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
  );
  const maxOutputChars = wsCfg.global?.maxOutputChars ?? userCfg.global?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const batchDefaultTimeoutMs = resolveIntInRange(
    wsCfg.global?.batchDefaultTimeoutMs ?? userCfg.global?.batchDefaultTimeoutMs, DEFAULT_BATCH_TIMEOUT_MS, 10_000, 1_800_000,
  );
  const waitDefaultTimeoutMs = resolveIntInRange(
    wsCfg.global?.waitDefaultTimeoutMs ?? userCfg.global?.waitDefaultTimeoutMs, DEFAULT_WAIT_DEFAULT_TIMEOUT_MS, 10_000, 300_000,
  );
  const diffMaxChars = resolveIntInRange(
    wsCfg.global?.diffMaxChars ?? userCfg.global?.diffMaxChars, DEFAULT_DIFF_MAX_CHARS, 4_000, 200_000,
  );
  const maxRetainedRuns = clampRetainedRuns(userCfg.global?.maxRetainedRuns ?? DEFAULT_MAX_RETAINED_RUNS);
  const modelConcurrency = resolveModelConcurrency(userCfg, wsCfg, warnings);
  return {
    maxConcurrency, maxOutputChars, batchDefaultTimeoutMs, waitDefaultTimeoutMs, diffMaxChars,
    maxRetainedRuns, maxFallbackAttempts, maxVerificationRepairTurns, stallThresholdMs, modelConcurrency,
  };
}

function resolveUserGlobalPolicyFlags(userCfg: ConfigFile) {
  const strictModelPolicy = userCfg.global?.strictModelPolicy ?? DEFAULT_STRICT_MODEL_POLICY;
  const allowAdHocModelOverride = userCfg.global?.allowAdHocModelOverride ?? DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE;
  const allowWorkspaceModelExpansion =
    userCfg.global?.allowWorkspaceModelExpansion ?? DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION;
  const allowAgentPolicyEscalation =
    userCfg.global?.allowAgentPolicyEscalation ?? DEFAULT_ALLOW_AGENT_POLICY_ESCALATION;
  const allowExternalCwd = userCfg.global?.allowExternalCwd ?? DEFAULT_ALLOW_EXTERNAL_CWD;
  const allowedExternalRoots = dedupeStrings(userCfg.global?.allowedExternalRoots ?? []);
  const autoRotateGoAccounts = userCfg.global?.autoRotateGoAccounts ?? DEFAULT_AUTO_ROTATE_GO_ACCOUNTS;
  const autoStartControlCenter = userCfg.global?.autoStartControlCenter ?? DEFAULT_AUTO_START_CONTROL_CENTER;
  const rawPort = userCfg.global?.controlCenterPort;
  const controlCenterPort = typeof rawPort === "number" && Number.isInteger(rawPort) && (rawPort === 0 || (rawPort >= 1024 && rawPort <= 65_535)) ? rawPort : DEFAULT_CONTROL_CENTER_PORT;
  return {
    strictModelPolicy, allowAdHocModelOverride, allowWorkspaceModelExpansion, allowAgentPolicyEscalation,
    allowExternalCwd, allowedExternalRoots, autoRotateGoAccounts, autoStartControlCenter, controlCenterPort,
  };
}

function resolveSharedGlobalToggles(userCfg: ConfigFile, wsCfg: ConfigFile) {
  const autoRouting = wsCfg.global?.autoRouting ?? userCfg.global?.autoRouting ?? DEFAULT_AUTO_ROUTING;
  const autoSelectSkills =
    wsCfg.global?.autoSelectSkills ?? userCfg.global?.autoSelectSkills ?? DEFAULT_AUTO_SELECT_SKILLS;
  return { autoRouting, autoSelectSkills };
}

function resolveGlobalSettings(userCfg: ConfigFile, wsCfg: ConfigFile, warnings: string[]) {
  warnUserOnlyWorkspaceKeys(wsCfg, warnings);
  const limits = resolveGlobalLimits(userCfg, wsCfg, warnings);
  const policyFlags = resolveUserGlobalPolicyFlags(userCfg);
  const toggles = resolveSharedGlobalToggles(userCfg, wsCfg);
  const diffExcludePaths = resolveDiffExcludePaths(userCfg, wsCfg, warnings);
  return {
    maxConcurrency: limits.maxConcurrency,
    maxOutputChars: limits.maxOutputChars,
    batchDefaultTimeoutMs: limits.batchDefaultTimeoutMs, waitDefaultTimeoutMs: limits.waitDefaultTimeoutMs,
    diffMaxChars: limits.diffMaxChars,
    maxRetainedRuns: limits.maxRetainedRuns,
    maxFallbackAttempts: limits.maxFallbackAttempts, maxVerificationRepairTurns: limits.maxVerificationRepairTurns,
    stallThresholdMs: limits.stallThresholdMs,
    modelConcurrency: limits.modelConcurrency,
    strictModelPolicy: policyFlags.strictModelPolicy,
    allowAdHocModelOverride: policyFlags.allowAdHocModelOverride,
    allowWorkspaceModelExpansion: policyFlags.allowWorkspaceModelExpansion,
    allowAgentPolicyEscalation: policyFlags.allowAgentPolicyEscalation,
    allowExternalCwd: policyFlags.allowExternalCwd,
    allowedExternalRoots: policyFlags.allowedExternalRoots,
    autoRouting: toggles.autoRouting,
    autoSelectSkills: toggles.autoSelectSkills,
    autoRotateGoAccounts: policyFlags.autoRotateGoAccounts,
    autoStartControlCenter: policyFlags.autoStartControlCenter, controlCenterPort: policyFlags.controlCenterPort,
    diffExcludePaths,
  };
}

const WORKSPACE_WRITE_POLICY_KEYS = ["agent", "instructions", "routingKeywords"] as const;

function warnWorkspaceWritePolicyOverrides(raw: RoleConfigOverride, subject: string, warnings: string[]): void {
  for (const key of WORKSPACE_WRITE_POLICY_KEYS) {
    if (raw[key] !== undefined) warnings.push(`Ignored workspace.${key} override for write ${subject} in workspace .agy-opencode.json (workspace config may not alter write-role policy fields).`);
  }
}

function warnWorkspacePrivilegeKeys(
  raw: RoleConfigOverride | CustomRoleConfigOverride,
  subject: string,
  warnings: string[],
): void {
  for (const privKey of PRIVILEGE_KEYS) {
    if (raw[privKey] !== undefined) {
      warnings.push(
        `Ignored privilege-widening key "${privKey}" for ${subject} in workspace .agy-opencode.json (only user config may alter permissions).`,
      );
    }
  }
}

function filterWorkspaceBuiltinModels(
  role: RoleName, wsModel: string | undefined, wsFallbacks: string[] | undefined,
  userAuthorizedPool: Set<string>, warnings: string[],
): { wsModel: string | undefined; wsFallbacks: string[] | undefined } {
  if (wsModel && !userAuthorizedPool.has(getModelBaseKey(wsModel))) {
    warnings.push(`Ignored workspace.roles.${role}.model "${wsModel}" because it is outside the user's authorized main/fallbacks pool for "${role}" (set global.allowWorkspaceModelExpansion=true in user config to allow).`);
    wsModel = undefined;
  }
  if (wsFallbacks !== undefined && wsFallbacks.length > 0) {
    const filtered = wsFallbacks.filter((fb) => {
      const ok = userAuthorizedPool.has(getModelBaseKey(fb));
      if (!ok) warnings.push(`Ignored workspace.roles.${role}.fallbacks entry "${fb}" because it is outside the user's authorized model pool for "${role}".`);
      return ok;
    });
    wsFallbacks = filtered.length > 0 ? filtered : undefined;
  }
  return { wsModel, wsFallbacks };
}

function resolveBuiltinVariant(
  userRole: RoleConfigOverride, wsRoleRaw: RoleConfigOverride,
  wsModel: string | undefined, baseUserModel: string,
): { model: string; variant: string | null } {
  let explicitVariant: string | null | undefined;
  if (wsRoleRaw.variant !== undefined) explicitVariant = wsRoleRaw.variant;
  else if (wsModel !== undefined) explicitVariant = undefined;
  else if (userRole.variant !== undefined) explicitVariant = userRole.variant;
  return combineModelAndVariant(wsModel ?? baseUserModel, explicitVariant);
}

function inheritStringField(
  wsValue: string | null | undefined, userValue: string | null | undefined, fallback: string | null,
  normalize: (value: string | null | undefined) => string | null | undefined,
): string | null {
  if (wsValue !== undefined) return normalize(wsValue) ?? null;
  if (userValue !== undefined) return normalize(userValue) ?? null;
  return fallback;
}

function inheritStringList(userValue: string[] | undefined, fallback: string[]): string[] {
  return userValue !== undefined ? dedupeStrings(userValue) : [...fallback];
}

function resolveCustomRoleDescription(
  wsCustom: CustomRoleConfigOverride | undefined, userCustom: CustomRoleConfigOverride | undefined, baseRole: RoleName,
): string {
  const wsDescription = wsCustom?.description?.trim();
  if (wsDescription) return wsDescription;
  const userDescription = userCustom?.description?.trim();
  if (userDescription) return userDescription;
  return `Custom role extending "${baseRole}".`;
}

function buildBuiltinRoleConfig(
  role: RoleName, def: (typeof ROLE_DEFINITIONS)[RoleName], userRole: RoleConfigOverride, wsRoleRaw: RoleConfigOverride,
  model: string, variant: string | null, wsFallbacks: string[] | undefined, baseUserFallbacks: string[],
  writeRole: boolean,
): EffectiveRoleConfig {
  const wsPolicy = writeRole ? {} : wsRoleRaw;
  return {
    role, baseRole: role, isCustom: false, description: def.description, model, variant,
    variantsByEffort: mergeVariantsByEffort(def.defaultVariantsByEffort, userRole.variantsByEffort, wsRoleRaw.variantsByEffort),
    fallbacks: wsFallbacks !== undefined ? wsFallbacks : baseUserFallbacks,
    // D023: Explicit null clears inherited agent/instructions; undefined inherits from upper layer.
    agent: inheritStringField(wsPolicy.agent, userRole.agent, null, normalizeOptionalString),
    defaultSkills: dedupeStrings([...(userRole.defaultSkills ?? def.defaultSkills), ...(wsRoleRaw.defaultSkills ?? [])]),
    instructions: inheritStringField(wsPolicy.instructions, userRole.instructions, null, normalizeInstructions),
    routingKeywords: dedupeStrings([...(userRole.routingKeywords ?? []), ...(wsPolicy.routingKeywords ?? [])]),
    allowedWriteGlobs: inheritStringList(userRole.allowedWriteGlobs, def.defaultWriteGlobs),
    allowedShellPatterns: inheritStringList(userRole.allowedShellPatterns, def.defaultShellPatterns),
    extraMcpAllows: inheritStringList(userRole.extraMcpAllows, def.defaultMcpAllows),
    outputFormat: (wsRoleRaw.outputFormat ?? userRole.outputFormat ?? "structured") as OutputFormat,
  };
}

function resolveBuiltinRole(
  role: RoleName, userCfg: ConfigFile, wsCfg: ConfigFile,
  strictModelPolicy: boolean, allowWorkspaceModelExpansion: boolean, warnings: string[],
): { roleConfig: EffectiveRoleConfig; userPool: Set<string> } {
  const def = ROLE_DEFINITIONS[role];
  const userRole = userCfg.roles?.[role] ?? {};
  const wsRoleRaw = wsCfg.roles?.[role] ?? {};
  const writeRole = isWriteRole(role);
  warnWorkspacePrivilegeKeys(wsRoleRaw, `role "${role}"`, warnings);
  if (writeRole) warnWorkspaceWritePolicyOverrides(wsRoleRaw, `role "${role}"`, warnings);
  const userModel = validateModelField(userRole.model, `user.roles.${role}.model`, warnings, strictModelPolicy);
  const userFallbacks = validateModelList(userRole.fallbacks, `user.roles.${role}.fallbacks`, warnings, strictModelPolicy);
  const baseUserModel = userModel ?? def.defaultModel;
  const baseUserFallbacks = userFallbacks ?? [...def.defaultFallbacks];
  const userAuthorizedPool = buildAuthorizedPoolSet(baseUserModel, baseUserFallbacks);
  let wsModel = validateModelField(wsRoleRaw.model, `workspace.roles.${role}.model`, warnings);
  let wsFallbacks = validateModelList(wsRoleRaw.fallbacks, `workspace.roles.${role}.fallbacks`, warnings);
  if (strictModelPolicy && !allowWorkspaceModelExpansion) {
    ({ wsModel, wsFallbacks } = filterWorkspaceBuiltinModels(role, wsModel, wsFallbacks, userAuthorizedPool, warnings));
  }
  const { model, variant } = resolveBuiltinVariant(userRole, wsRoleRaw, wsModel, baseUserModel);
  const roleConfig = buildBuiltinRoleConfig(
    role, def, userRole, wsRoleRaw, model, variant, wsFallbacks, baseUserFallbacks, writeRole,
  );
  return { roleConfig, userPool: userAuthorizedPool };
}

function warnCustomRoleWorkspaceOverrides(
  wsCustom: CustomRoleConfigOverride | undefined, userCustom: CustomRoleConfigOverride | undefined,
  name: string, warnings: string[],
): void {
  if (!wsCustom) return;
  warnWorkspacePrivilegeKeys(wsCustom, `customRole "${name}"`, warnings);
  if (userCustom?.extends && wsCustom.extends && wsCustom.extends !== userCustom.extends) {
    warnings.push(`Ignored workspace extends override ("${wsCustom.extends}") for customRole "${name}"; keeping user extends ("${userCustom.extends}").`);
  }
}

function filterWorkspaceCustomModels(
  name: string, wsModel: string | undefined, wsFallbacks: string[] | undefined,
  allowedPool: Set<string>, warnings: string[],
): { wsModel: string | undefined; wsFallbacks: string[] | undefined } {
  if (wsModel && !allowedPool.has(getModelBaseKey(wsModel))) {
    warnings.push(`Ignored workspace.customRoles.${name}.model "${wsModel}" because it is outside the user's authorized model pool.`);
    wsModel = undefined;
  }
  if (wsFallbacks !== undefined && wsFallbacks.length > 0) {
    const filtered = wsFallbacks.filter((fb) => {
      const ok = allowedPool.has(getModelBaseKey(fb));
      if (!ok) warnings.push(`Ignored workspace.customRoles.${name}.fallbacks entry "${fb}" because it is outside the user's authorized model pool.`);
      return ok;
    });
    wsFallbacks = filtered.length > 0 ? filtered : undefined;
  }
  return { wsModel, wsFallbacks };
}

function resolveCustomRoleModels(
  name: string, baseRole: RoleName, userCfg: ConfigFile, userCustom: CustomRoleConfigOverride | undefined,
  wsCustom: CustomRoleConfigOverride | undefined, userPoolByRole: Map<RoleName, Set<string>>,
  strictModelPolicy: boolean, allowWorkspaceModelExpansion: boolean, warnings: string[],
) {
  const userParentRole = userCfg.roles?.[baseRole];
  const defParent = ROLE_DEFINITIONS[baseRole];
  const userParentModel =
    validateModelField(userParentRole?.model, `user.roles.${baseRole}.model`, [], strictModelPolicy) ??
    defParent.defaultModel;
  const userParentFallbacks =
    validateModelList(userParentRole?.fallbacks, `user.roles.${baseRole}.fallbacks`, [], strictModelPolicy) ??
    [...defParent.defaultFallbacks];
  const userModel = validateModelField(userCustom?.model, `user.customRoles.${name}.model`, warnings, strictModelPolicy);
  const userFallbacks = validateModelList(userCustom?.fallbacks, `user.customRoles.${name}.fallbacks`, warnings, strictModelPolicy);
  const baseUserModel = userModel ?? userParentModel;
  const baseUserFallbacks = userFallbacks ?? [...userParentFallbacks];
  const userParentVariant = combineModelAndVariant(userParentModel, userParentRole?.variant).variant;
  const allowedPool = new Set([
    ...(userPoolByRole.get(baseRole) ?? []),
    ...buildAuthorizedPoolSet(baseUserModel, baseUserFallbacks),
  ]);
  let wsModel = validateModelField(wsCustom?.model, `workspace.customRoles.${name}.model`, warnings);
  let wsFallbacks = validateModelList(wsCustom?.fallbacks, `workspace.customRoles.${name}.fallbacks`, warnings);
  if (strictModelPolicy && !allowWorkspaceModelExpansion) {
    ({ wsModel, wsFallbacks } = filterWorkspaceCustomModels(name, wsModel, wsFallbacks, allowedPool, warnings));
  }
  return { userModel, baseUserModel, baseUserFallbacks, userParentVariant, wsModel, wsFallbacks };
}

function resolveCustomRoleVariant(
  userCustom: CustomRoleConfigOverride | undefined, wsCustom: CustomRoleConfigOverride | undefined,
  models: ReturnType<typeof resolveCustomRoleModels>,
): { model: string; variant: string | null } {
  let explicitVariant: string | null | undefined;
  if (wsCustom?.variant !== undefined) explicitVariant = wsCustom.variant;
  else if (models.wsModel !== undefined) explicitVariant = undefined;
  else if (userCustom?.variant !== undefined) explicitVariant = userCustom.variant;
  else if (models.userModel !== undefined) explicitVariant = undefined;
  else explicitVariant = models.userParentVariant;
  return combineModelAndVariant(models.wsModel ?? models.baseUserModel, explicitVariant);
}

function buildCustomRoleConfig(
  name: string, baseRole: RoleName, parent: EffectiveRoleConfig,
  userCustom: CustomRoleConfigOverride | undefined, wsCustom: CustomRoleConfigOverride | undefined,
  model: string, variant: string | null, models: ReturnType<typeof resolveCustomRoleModels>,
  writeBase: boolean,
): EffectiveRoleConfig {
  const wsPolicy = writeBase ? undefined : wsCustom;
  return {
    role: name, baseRole, isCustom: true,
    description: resolveCustomRoleDescription(wsCustom, userCustom, baseRole),
    model, variant,
    variantsByEffort: mergeVariantsByEffort(parent.variantsByEffort, userCustom?.variantsByEffort, wsCustom?.variantsByEffort),
    fallbacks: models.wsFallbacks !== undefined ? models.wsFallbacks : models.baseUserFallbacks,
    agent: inheritStringField(wsPolicy?.agent, userCustom?.agent, parent.agent, normalizeOptionalString),
    defaultSkills: dedupeStrings([...(userCustom?.defaultSkills ?? parent.defaultSkills), ...(wsCustom?.defaultSkills ?? [])]),
    instructions: inheritStringField(wsPolicy?.instructions, userCustom?.instructions, parent.instructions, normalizeInstructions),
    routingKeywords: dedupeStrings([...(userCustom?.routingKeywords ?? []), ...(wsPolicy?.routingKeywords ?? [])]),
    allowedWriteGlobs: inheritStringList(userCustom?.allowedWriteGlobs, parent.allowedWriteGlobs),
    allowedShellPatterns: inheritStringList(userCustom?.allowedShellPatterns, parent.allowedShellPatterns),
    extraMcpAllows: inheritStringList(userCustom?.extraMcpAllows, parent.extraMcpAllows),
    outputFormat: (wsCustom?.outputFormat ?? userCustom?.outputFormat ?? parent.outputFormat) as OutputFormat,
  };
}

function resolveCustomRole(
  name: string, userCfg: ConfigFile, wsCfg: ConfigFile, roles: Record<RoleName, EffectiveRoleConfig>,
  userPoolByRole: Map<RoleName, Set<string>>, strictModelPolicy: boolean, allowWorkspaceModelExpansion: boolean,
  warnings: string[],
): EffectiveRoleConfig | undefined {
  const userCustom = userCfg.customRoles?.[name];
  const wsCustom = wsCfg.customRoles?.[name];
  warnCustomRoleWorkspaceOverrides(wsCustom, userCustom, name, warnings);
  const baseRole = userCustom?.extends ?? wsCustom?.extends;
  if (!baseRole || !isBuiltinRole(baseRole)) {
    warnings.push(`Ignored customRole "${name}": missing valid "extends" (must be one of ${ROLE_NAMES.join(", ")}).`);
    return undefined;
  }
  const writeBase = isWriteRole(baseRole);
  if (!userCustom && writeBase) {
    warnings.push(`Ignored workspace-only customRole "${name}" extending write role "${baseRole}" in workspace .agy-opencode.json (workspace config may not define write roles).`);
    return undefined;
  }
  if (writeBase && wsCustom) warnWorkspaceWritePolicyOverrides(wsCustom, `customRole "${name}"`, warnings);
  const parent = roles[baseRole];
  const models = resolveCustomRoleModels(
    name, baseRole, userCfg, userCustom, wsCustom, userPoolByRole,
    strictModelPolicy, allowWorkspaceModelExpansion, warnings,
  );
  const { model, variant } = resolveCustomRoleVariant(userCustom, wsCustom, models);
  return buildCustomRoleConfig(name, baseRole, parent, userCustom, wsCustom, model, variant, models, writeBase);
}

function resolveCustomRoles(
  userCfg: ConfigFile, wsCfg: ConfigFile, roles: Record<RoleName, EffectiveRoleConfig>, userPoolByRole: Map<RoleName, Set<string>>,
  strictModelPolicy: boolean, allowWorkspaceModelExpansion: boolean, warnings: string[],
): Record<string, EffectiveRoleConfig> {
  // D025: Use null-prototype dictionary so inherited Object.prototype names never collide with customRoles.
  const customRoles: Record<string, EffectiveRoleConfig> = Object.create(null);
  const customRoleNames = Array.from(
    new Set([...Object.keys(userCfg.customRoles ?? {}), ...Object.keys(wsCfg.customRoles ?? {})]),
  );
  for (const name of customRoleNames) {
    if (!isValidCustomRoleName(name)) continue;
    const roleConfig = resolveCustomRole(name, userCfg, wsCfg, roles, userPoolByRole, strictModelPolicy, allowWorkspaceModelExpansion, warnings);
    if (roleConfig) customRoles[name] = roleConfig;
  }
  return customRoles;
}

export function resolveEffectiveConfigFromFiles(
  userCfg: ConfigFile, wsCfg: ConfigFile = {}, initialWarnings: string[] = [],
): EffectiveConfig {
  const warnings: string[] = [...initialWarnings];
  const globalSettings = resolveGlobalSettings(userCfg, wsCfg, warnings);
  const roles = {} as Record<RoleName, EffectiveRoleConfig>;
  const userPoolByRole = new Map<RoleName, Set<string>>();
  for (const role of ROLE_NAMES) {
    const resolved = resolveBuiltinRole(role, userCfg, wsCfg, globalSettings.strictModelPolicy, globalSettings.allowWorkspaceModelExpansion, warnings);
    roles[role] = resolved.roleConfig;
    userPoolByRole.set(role, resolved.userPool);
  }
  const customRoles = resolveCustomRoles(
    userCfg,
    wsCfg,
    roles,
    userPoolByRole,
    globalSettings.strictModelPolicy,
    globalSettings.allowWorkspaceModelExpansion,
    warnings,
  );
  return { ...globalSettings, roles, customRoles, warnings };
}
