import fs from "node:fs";
import path from "node:path";
import { ROLE_DEFINITIONS } from "../roles/definitions.js";
import { parseModelString, writeFileAtomicPrivate } from "../security.js";
import { ROLE_NAMES, type RoleName } from "../types.js";
import {
  DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE,
  DEFAULT_ALLOW_AGENT_POLICY_ESCALATION,
  DEFAULT_ALLOW_EXTERNAL_CWD,
  DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION,
  DEFAULT_AUTO_ROTATE_GO_ACCOUNTS,
  DEFAULT_AUTO_START_CONTROL_CENTER,
  DEFAULT_AUTO_ROUTING,
  DEFAULT_AUTO_SELECT_SKILLS,
  DEFAULT_CONTROL_CENTER_PORT,
  DEFAULT_BATCH_TIMEOUT_MS,
  DEFAULT_WAIT_DEFAULT_TIMEOUT_MS,
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_FALLBACK_ATTEMPTS,
  DEFAULT_MAX_VERIFICATION_REPAIR_TURNS,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_MAX_RETAINED_RUNS,
  DEFAULT_STALL_THRESHOLD_MS,
  DEFAULT_STRICT_MODEL_POLICY,
  type ConfigFile,
  type RoleConfigOverride,
} from "./schema.js";

export function getUserConfigPath(dataDir: string): string {
  return path.join(dataDir, "config.json");
}

export function getWorkspaceConfigPath(cwd: string): string {
  return path.join(cwd, ".agy-opencode.json");
}

export function buildDefaultConfigFile(): ConfigFile {
  const roles: Partial<Record<RoleName, RoleConfigOverride>> = {};
  for (const role of ROLE_NAMES) {
    const def = ROLE_DEFINITIONS[role];
    const parsed = parseModelString(def.defaultModel);
    const entry: RoleConfigOverride = {
      model: `${parsed.providerID}/${parsed.modelID}`,
      variant: parsed.variant ?? null,
      variantsByEffort: { ...def.defaultVariantsByEffort },
      fallbacks: [...def.defaultFallbacks],
      agent: null,
      defaultSkills: [...def.defaultSkills],
      instructions: null,
      routingKeywords: [],
      outputFormat: "structured",
    };
    if (def.defaultWriteGlobs.length > 0) entry.allowedWriteGlobs = [...def.defaultWriteGlobs];
    if (def.defaultShellPatterns.length > 0) entry.allowedShellPatterns = [...def.defaultShellPatterns];
    if (def.defaultMcpAllows.length > 0) entry.extraMcpAllows = [...def.defaultMcpAllows];
    roles[role] = entry;
  }
  return {
    global: {
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
      batchDefaultTimeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
      waitDefaultTimeoutMs: DEFAULT_WAIT_DEFAULT_TIMEOUT_MS,
      diffMaxChars: DEFAULT_DIFF_MAX_CHARS,
      maxRetainedRuns: DEFAULT_MAX_RETAINED_RUNS,
      maxFallbackAttempts: DEFAULT_MAX_FALLBACK_ATTEMPTS,
      maxVerificationRepairTurns: DEFAULT_MAX_VERIFICATION_REPAIR_TURNS,
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
      modelConcurrency: {},
      strictModelPolicy: DEFAULT_STRICT_MODEL_POLICY,
      allowAdHocModelOverride: DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE,
      allowWorkspaceModelExpansion: DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION,
      allowAgentPolicyEscalation: DEFAULT_ALLOW_AGENT_POLICY_ESCALATION,
      allowExternalCwd: DEFAULT_ALLOW_EXTERNAL_CWD,
      allowedExternalRoots: [],
      autoRouting: DEFAULT_AUTO_ROUTING,
      autoSelectSkills: DEFAULT_AUTO_SELECT_SKILLS,
      autoRotateGoAccounts: DEFAULT_AUTO_ROTATE_GO_ACCOUNTS,
      autoStartControlCenter: DEFAULT_AUTO_START_CONTROL_CENTER,
      controlCenterPort: DEFAULT_CONTROL_CENTER_PORT,
      diffExcludePaths: [],
    },
    roles,
    customRoles: {},
  };
}

export function ensureUserConfigFile(dataDir: string): { configPath: string; created: boolean } {
  const configPath = getUserConfigPath(dataDir);
  if (fs.existsSync(configPath)) {
    return { configPath, created: false };
  }
  const defaults = buildDefaultConfigFile();
  writeFileAtomicPrivate(configPath, `${JSON.stringify(defaults, null, 2)}\n`);
  return { configPath, created: true };
}
