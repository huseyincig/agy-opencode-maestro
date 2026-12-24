import { compileRolePermissions } from "../roles.js";
import { parseModelString } from "../security.js";
import type { EffectiveConfig, EffectiveRoleConfig } from "./schema.js";

export interface SafeRoleSummary {
  role: string;
  baseRole: string;
  isCustom: boolean;
  description: string;
  model: string;
  variant?: string | null;
  variantsByEffort: EffectiveRoleConfig["variantsByEffort"];
  fallbacks: string[];
  agent?: string | null;
  defaultSkills: string[];
  hasInstructions: boolean;
  instructionsChars: number;
  routingKeywords: string[];
  outputFormat: EffectiveRoleConfig["outputFormat"];
  allowedWriteGlobs: string[];
  allowedShellPatterns: string[];
  extraMcpAllows: string[];
}

/**
 * T4-safe role projection: omits raw user-authored `instructions` (which may
 * contain pasted secrets) and exposes only presence/length metadata.
 */
export function toSafeRoleSummary(role: EffectiveRoleConfig): SafeRoleSummary {
  const instructions = typeof role.instructions === "string" ? role.instructions : "";
  return {
    role: role.role,
    baseRole: role.baseRole,
    isCustom: role.isCustom === true,
    description: role.description ?? "",
    model: role.model,
    variant: role.variant ?? null,
    variantsByEffort: role.variantsByEffort,
    fallbacks: [...(role.fallbacks ?? [])],
    agent: role.agent ?? null,
    defaultSkills: [...(role.defaultSkills ?? [])],
    hasInstructions: instructions.length > 0,
    instructionsChars: instructions.length,
    routingKeywords: [...(role.routingKeywords ?? [])],
    outputFormat: role.outputFormat,
    allowedWriteGlobs: [...(role.allowedWriteGlobs ?? [])],
    allowedShellPatterns: [...(role.allowedShellPatterns ?? [])],
    extraMcpAllows: [...(role.extraMcpAllows ?? [])],
  };
}

export function buildGlobalSettings(cfg: EffectiveConfig, includeMaxOutputChars: boolean) {
  return {
    maxConcurrency: cfg.maxConcurrency, ...(includeMaxOutputChars ? { maxOutputChars: cfg.maxOutputChars } : {}),
    maxRetainedRuns: cfg.maxRetainedRuns, maxFallbackAttempts: cfg.maxFallbackAttempts, maxVerificationRepairTurns: cfg.maxVerificationRepairTurns, stallThresholdMs: cfg.stallThresholdMs,
    waitDefaultTimeoutMs: cfg.waitDefaultTimeoutMs,
    modelConcurrency: cfg.modelConcurrency, strictModelPolicy: cfg.strictModelPolicy,
    allowAdHocModelOverride: cfg.allowAdHocModelOverride, allowWorkspaceModelExpansion: cfg.allowWorkspaceModelExpansion,
    allowAgentPolicyEscalation: cfg.allowAgentPolicyEscalation, allowExternalCwd: cfg.allowExternalCwd,
    allowedExternalRoots: cfg.allowedExternalRoots, autoRouting: cfg.autoRouting,
    autoSelectSkills: cfg.autoSelectSkills, autoRotateGoAccounts: cfg.autoRotateGoAccounts,
    autoStartControlCenter: cfg.autoStartControlCenter, controlCenterPort: cfg.controlCenterPort, diffExcludePaths: cfg.diffExcludePaths,
  };
}

/**
 * MCP-facing role summary (backward-compatible: includes raw `instructions` for the
 * operator's own MCP session). Control Center must use `toSafeRoleSummary()` instead.
 */
export function formatRoleSummary(rc: EffectiveRoleConfig, catalogMap: Map<string, string[]>) {
  let parsedVariant: string | null = null;
  let availableVariants: string[] = [];
  try {
    const ref = parseModelString(rc.model);
    parsedVariant = ref.variant ?? null;
    availableVariants = catalogMap.get(`${ref.providerID}/${ref.modelID}`) ?? [];
  } catch { /* ignore */ }
  const safe = toSafeRoleSummary(rc);
  return {
    ...(rc.isCustom ? { extends: rc.baseRole } : {}),
    description: safe.description, model: safe.model, variant: rc.variant ?? parsedVariant,
    variantsByEffort: safe.variantsByEffort, availableVariants, fallbacks: safe.fallbacks, agent: safe.agent,
    defaultSkills: safe.defaultSkills, instructions: rc.instructions, routingKeywords: safe.routingKeywords,
    outputFormat: safe.outputFormat, allowedWriteGlobs: safe.allowedWriteGlobs,
    allowedShellPatterns: safe.allowedShellPatterns, extraMcpAllows: safe.extraMcpAllows,
    permissionRuleCount: compileRolePermissions(rc.baseRole, {
      allowedWriteGlobs: rc.allowedWriteGlobs,
      allowedShellPatterns: rc.allowedShellPatterns,
      extraMcpAllows: rc.extraMcpAllows,
    }).length,
  };
}
