import fs from "node:fs";
import { z } from "zod";
import { formatModelRef, parseModelString } from "../security.js";
import {
  ROLE_NAMES,
  type EffortLevel,
  type EffortVariantMap,
  type OutputFormat,
  type RoleId,
  type RoleName,
} from "../types.js";
import { getModelBaseKey, MAX_ALLOWED_CONCURRENCY } from "./update-helpers.js";

export {
  clampConcurrency,
  dedupeStrings,
  getModelBaseKey,
  MAX_ALLOWED_CONCURRENCY,
  validateModelField,
  validateModelList,
} from "./update-helpers.js";

export interface RoleConfigOverride {
  model?: string;
  variant?: string | null;
  variantsByEffort?: EffortVariantMap;
  fallbacks?: string[];
  agent?: string | null;
  defaultSkills?: string[];
  instructions?: string | null;
  routingKeywords?: string[];
  allowedWriteGlobs?: string[];
  allowedShellPatterns?: string[];
  extraMcpAllows?: string[];
  outputFormat?: OutputFormat;
}

export interface CustomRoleConfigOverride extends RoleConfigOverride {
  extends?: RoleName;
  description?: string;
}

export interface GlobalConfigOverride {
  maxConcurrency?: number;
  maxOutputChars?: number; batchDefaultTimeoutMs?: number; waitDefaultTimeoutMs?: number; diffMaxChars?: number;
  maxRetainedRuns?: number;
  maxFallbackAttempts?: number; maxVerificationRepairTurns?: number;
  stallThresholdMs?: number;
  modelConcurrency?: Record<string, number>;
  strictModelPolicy?: boolean;
  allowAdHocModelOverride?: boolean;
  allowWorkspaceModelExpansion?: boolean;
  allowAgentPolicyEscalation?: boolean;
  allowExternalCwd?: boolean;
  allowedExternalRoots?: string[];
  autoRouting?: boolean;
  autoSelectSkills?: boolean;
  autoRotateGoAccounts?: boolean;
  autoStartControlCenter?: boolean;
  controlCenterPort?: number;
  diffExcludePaths?: string[];
}

export interface ConfigFile {
  global?: GlobalConfigOverride;
  roles?: Partial<Record<RoleName, RoleConfigOverride>>;
  customRoles?: Record<string, CustomRoleConfigOverride>;
}

export interface EffectiveRoleConfig {
  role: RoleId;
  baseRole: RoleName;
  isCustom: boolean;
  description: string;
  model: string;
  variant: string | null;
  variantsByEffort: Record<EffortLevel, string | null>;
  fallbacks: string[];
  agent: string | null;
  defaultSkills: string[];
  instructions: string | null;
  routingKeywords: string[];
  allowedWriteGlobs: string[];
  allowedShellPatterns: string[];
  extraMcpAllows: string[];
  outputFormat: OutputFormat;
}

export interface EffectiveConfig {
  maxConcurrency: number;
  maxOutputChars: number; batchDefaultTimeoutMs: number; waitDefaultTimeoutMs: number; diffMaxChars: number;
  maxRetainedRuns: number;
  maxFallbackAttempts: number; maxVerificationRepairTurns: number;
  stallThresholdMs: number;
  modelConcurrency: Record<string, number>;
  strictModelPolicy: boolean;
  allowAdHocModelOverride: boolean;
  allowWorkspaceModelExpansion: boolean;
  allowAgentPolicyEscalation: boolean;
  allowExternalCwd: boolean;
  allowedExternalRoots: string[];
  autoRouting: boolean;
  autoSelectSkills: boolean;
  autoRotateGoAccounts: boolean;
  autoStartControlCenter: boolean;
  controlCenterPort: number;
  diffExcludePaths: string[];
  roles: Record<RoleName, EffectiveRoleConfig>;
  customRoles: Record<string, EffectiveRoleConfig>;
  warnings: string[];
}

export const DEFAULT_MAX_CONCURRENCY = 5;
export const DEFAULT_MAX_OUTPUT_CHARS = 24_000;
export const DEFAULT_MAX_RETAINED_RUNS = 200;
export const DEFAULT_MAX_FALLBACK_ATTEMPTS = 3; export const DEFAULT_MAX_VERIFICATION_REPAIR_TURNS = 1;
export const DEFAULT_STALL_THRESHOLD_MS = 120_000;
export const DEFAULT_BATCH_TIMEOUT_MS = 1_800_000; export const DEFAULT_WAIT_DEFAULT_TIMEOUT_MS = 180_000; export const DEFAULT_DIFF_MAX_CHARS = 128_000;
export const DEFAULT_STRICT_MODEL_POLICY = true;
export const DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE = false;
export const DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION = false;
export const DEFAULT_ALLOW_AGENT_POLICY_ESCALATION = false;
export const DEFAULT_ALLOW_EXTERNAL_CWD = false;
export const DEFAULT_AUTO_ROUTING = true;
export const DEFAULT_AUTO_SELECT_SKILLS = true;
export const DEFAULT_AUTO_ROTATE_GO_ACCOUNTS = true;
export const DEFAULT_AUTO_START_CONTROL_CENTER = true;
export const DEFAULT_CONTROL_CENTER_PORT = 0;
export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 2_000;

export const PRIVILEGE_KEYS = [
  "allowedWriteGlobs",
  "allowedShellPatterns",
  "extraMcpAllows",
] as const;

export const USER_ONLY_GLOBAL_KEYS = [
  "maxRetainedRuns",
  "strictModelPolicy",
  "allowAdHocModelOverride",
  "allowWorkspaceModelExpansion",
  "allowAgentPolicyEscalation",
  "allowExternalCwd",
  "allowedExternalRoots",
  "autoRotateGoAccounts",
  "autoStartControlCenter",
  "controlCenterPort",
] as const;

const CUSTOM_ROLE_NAME_RE = /^[a-z][a-z0-9_-]{1,39}$/;
const RESERVED_PROTO_NAMES = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
]);

export function isBuiltinRole(name: string): name is RoleName {
  return (ROLE_NAMES as readonly string[]).includes(name);
}

export function isValidCustomRoleName(name: string): boolean {
  return (
    CUSTOM_ROLE_NAME_RE.test(name) &&
    name !== "auto" &&
    !isBuiltinRole(name) &&
    !RESERVED_PROTO_NAMES.has(name.toLowerCase()) &&
    !(name in Object.prototype)
  );
}

export function getEffectiveRoleConfig(config: EffectiveConfig, roleId: string): EffectiveRoleConfig {
  if (isBuiltinRole(roleId)) {
    return config.roles[roleId];
  }
  if (Object.prototype.hasOwnProperty.call(config.customRoles, roleId)) {
    return config.customRoles[roleId];
  }
  const available = [...ROLE_NAMES, ...Object.keys(config.customRoles)];
  throw new Error(`Unknown role "${roleId}". Available roles: [${available.join(", ")}] (or "auto").`);
}

export function listAllEffectiveRoles(config: EffectiveConfig): EffectiveRoleConfig[] {
  return [...ROLE_NAMES.map((r) => config.roles[r]), ...Object.values(config.customRoles)];
}

const KNOWN_TOP_KEYS = new Set(["global", "roles", "customRoles"]);
const KNOWN_GLOBAL_KEYS = new Set([
  "maxConcurrency",
  "maxOutputChars",
  "maxRetainedRuns",
  "maxFallbackAttempts", "maxVerificationRepairTurns",
  "stallThresholdMs",
  "batchDefaultTimeoutMs", "waitDefaultTimeoutMs", "diffMaxChars",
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
]);
const KNOWN_ROLE_KEYS = new Set([
  "model",
  "variant",
  "variantsByEffort",
  "fallbacks",
  "agent",
  "defaultSkills",
  "instructions",
  "routingKeywords",
  "allowedWriteGlobs",
  "allowedShellPatterns",
  "extraMcpAllows",
  "outputFormat",
]);
const KNOWN_CUSTOM_ROLE_KEYS = new Set([...KNOWN_ROLE_KEYS, "extends", "description"]);

const BuiltinRoleEnumSchema = z.enum(["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]);

const VariantsByEffortSchema = z
  .object({
    fast: z.string().nullable().optional(),
    balanced: z.string().nullable().optional(),
    deep: z.string().nullable().optional(),
  })
  .optional();

const RoleOverrideSchema = z.object({
  model: z.string().min(1).optional(),
  variant: z.string().nullable().optional(),
  variantsByEffort: VariantsByEffortSchema,
  fallbacks: z.array(z.string().min(1)).optional(),
  agent: z.string().nullable().optional(),
  defaultSkills: z.array(z.string().min(1)).optional(),
  instructions: z.string().nullable().optional(),
  routingKeywords: z.array(z.string().min(1)).optional(),
  allowedWriteGlobs: z.array(z.string().min(1)).optional(),
  allowedShellPatterns: z.array(z.string().min(1)).optional(),
  extraMcpAllows: z.array(z.string().min(1)).optional(),
  outputFormat: z.enum(["summary", "structured", "bullets"]).optional(),
});

const CustomRoleOverrideSchema = RoleOverrideSchema.extend({
  extends: BuiltinRoleEnumSchema.optional(),
  description: z.string().optional(),
});

const ConfigFileSchema = z.object({
  global: z
    .object({
      maxConcurrency: z.number().int().min(1).optional(),
      maxOutputChars: z.number().int().min(500).max(200_000).optional(),
      maxRetainedRuns: z.number().int().min(10).max(1_000).optional(),
      maxFallbackAttempts: z.number().int().min(1).max(10).optional(), maxVerificationRepairTurns: z.number().int().min(0).max(3).optional(),
      stallThresholdMs: z.number().int().min(10_000).max(600_000).optional(),
      batchDefaultTimeoutMs: z.number().int().min(10_000).max(1_800_000).optional(), waitDefaultTimeoutMs: z.number().int().min(10_000).max(300_000).optional(), diffMaxChars: z.number().int().min(4_000).max(200_000).optional(),
      modelConcurrency: z.record(z.string(), z.number().int().min(1).max(MAX_ALLOWED_CONCURRENCY)).optional(),
      strictModelPolicy: z.boolean().optional(),
      allowAdHocModelOverride: z.boolean().optional(),
      allowWorkspaceModelExpansion: z.boolean().optional(),
      allowAgentPolicyEscalation: z.boolean().optional(),
      allowExternalCwd: z.boolean().optional(),
      allowedExternalRoots: z.array(z.string().min(1)).optional(),
      autoRouting: z.boolean().optional(),
      autoSelectSkills: z.boolean().optional(),
      autoRotateGoAccounts: z.boolean().optional(),
      autoStartControlCenter: z.boolean().optional(),
      controlCenterPort: z.number().int().min(0).max(65_535)
        .refine((v) => v === 0 || v >= 1024, { message: "controlCenterPort must be 0 or 1024..65535" }).optional(),
      diffExcludePaths: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  roles: z
    .object({
      explorer: RoleOverrideSchema.optional(),
      architect: RoleOverrideSchema.optional(),
      sentinel: RoleOverrideSchema.optional(),
      coder: RoleOverrideSchema.optional(),
      designer: RoleOverrideSchema.optional(),
      writer: RoleOverrideSchema.optional(),
      vision: RoleOverrideSchema.optional(),
    })
    .optional(),
  customRoles: z.record(z.string(), CustomRoleOverrideSchema).optional(),
});

const VALID_VARIANT_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function normalizeVariantValue(val: string | null | undefined): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** N39: Validate variant tokens before persisting so config writes never poison parseModelString. */
export function assertValidVariantValue(val: string | null | undefined): string | null | undefined {
  const norm = normalizeVariantValue(val);
  if (norm === undefined || norm === null) return norm;
  if (!VALID_VARIANT_RE.test(norm)) {
    throw new Error(`Invalid model variant "${val}": must match ${VALID_VARIANT_RE.source} with no whitespace or slashes.`);
  }
  return norm;
}

export function normalizeOptionalString(val: string | null | undefined): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeInstructions(val: string | null | undefined): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS);
}

export function combineModelAndVariant(modelStr: string, explicitVariant: string | null | undefined): {
  model: string;
  variant: string | null;
} {
  const ref = parseModelString(modelStr);
  const normVar = normalizeVariantValue(explicitVariant);
  const finalVariant = normVar !== undefined ? normVar : (ref.variant ?? null);
  const formatted = formatModelRef(
    finalVariant
      ? { providerID: ref.providerID, modelID: ref.modelID, variant: finalVariant }
      : { providerID: ref.providerID, modelID: ref.modelID },
  );
  return { model: formatted, variant: finalVariant };
}

export function buildAuthorizedPoolSet(primary: string, fallbacks: string[]): Set<string> {
  const set = new Set<string>();
  try {
    set.add(getModelBaseKey(primary));
  } catch {
    // ignore
  }
  for (const fb of fallbacks) {
    try {
      set.add(getModelBaseKey(fb));
    } catch {
      // ignore
    }
  }
  return set;
}

export function mergeVariantsByEffort(
  base: Record<EffortLevel, string | null>,
  ...layers: Array<EffortVariantMap | undefined>
): Record<EffortLevel, string | null> {
  const out: Record<EffortLevel, string | null> = { ...base };
  for (const layer of layers) {
    if (!layer) continue;
    for (const effort of ["fast", "balanced", "deep"] as const) {
      if (layer[effort] !== undefined) {
        out[effort] = normalizeVariantValue(layer[effort]) ?? null;
      }
    }
  }
  return out;
}

export function clampFallbackAttempts(value: number): number {
  return Math.max(1, Math.min(10, Math.trunc(value)));
}
export function clampVerificationRepairTurns(value: number): number { return Math.max(0, Math.min(3, Math.trunc(value))); }

export function clampRetainedRuns(value: number): number {
  return Math.max(10, Math.min(1_000, Math.trunc(value)));
}

export function clampStallThreshold(value: number): number {
  return Math.max(10_000, Math.min(600_000, Math.trunc(value)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readConfigText(filePath: string, warnings: string[], strict: boolean): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    const msg = `Failed to read config file ${filePath}: ${(err as Error).message}`;
    if (strict) throw new Error(msg);
    warnings.push(msg);
    return undefined;
  }
}

function parseConfigRoot(
  rawText: string,
  filePath: string,
  warnings: string[],
  strict: boolean,
): Record<string, unknown> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    if (strict) throw err;
    warnings.push(`Failed to parse config file ${filePath}: ${(err as Error).message}`);
    return undefined;
  }
  if (!isPlainObject(raw)) {
    const msg = `Invalid config file ${filePath}: root must be a JSON object`;
    if (strict) throw new Error(msg);
    warnings.push(`Ignored ${msg}`);
    return undefined;
  }
  return raw;
}

function warnUnknownBuiltinRoles(roles: Record<string, unknown>, filePath: string, warnings: string[]): void {
  for (const [rName, rVal] of Object.entries(roles)) {
    if (!isBuiltinRole(rName)) {
      warnings.push(`Ignored unknown role "${rName}" in ${filePath}`);
      continue;
    }
    if (!isPlainObject(rVal)) continue;
    for (const k of Object.keys(rVal)) {
      if (!KNOWN_ROLE_KEYS.has(k)) warnings.push(`Ignored unknown key "roles.${rName}.${k}" in ${filePath}`);
    }
  }
}

function warnUnknownCustomRoles(customRoles: Record<string, unknown>, filePath: string, warnings: string[]): void {
  for (const [cName, cVal] of Object.entries(customRoles)) {
    if (!isValidCustomRoleName(cName)) {
      warnings.push(
        `Ignored invalid customRole name "${cName}" in ${filePath} (must match ^[a-z][a-z0-9_-]{1,39}$ and not collide with built-in or reserved names)`,
      );
      continue;
    }
    if (!isPlainObject(cVal)) continue;
    for (const k of Object.keys(cVal)) {
      if (!KNOWN_CUSTOM_ROLE_KEYS.has(k)) warnings.push(`Ignored unknown key "customRoles.${cName}.${k}" in ${filePath}`);
    }
  }
}

function collectConfigWarnings(rec: Record<string, unknown>, filePath: string, warnings: string[]): void {
  for (const k of Object.keys(rec)) {
    if (!KNOWN_TOP_KEYS.has(k)) warnings.push(`Ignored unknown top-level config key "${k}" in ${filePath}`);
  }
  if (isPlainObject(rec.global)) {
    for (const k of Object.keys(rec.global)) {
      if (!KNOWN_GLOBAL_KEYS.has(k)) warnings.push(`Ignored unknown global config key "${k}" in ${filePath}`);
    }
  }
  if (isPlainObject(rec.roles)) warnUnknownBuiltinRoles(rec.roles, filePath, warnings);
  if (isPlainObject(rec.customRoles)) warnUnknownCustomRoles(rec.customRoles, filePath, warnings);
}

function validateConfigRoot(
  rec: Record<string, unknown>,
  filePath: string,
  warnings: string[],
  strict: boolean,
): ConfigFile {
  const parsed = ConfigFileSchema.safeParse(rec);
  if (parsed.success) return parsed.data;
  const msg = `Invalid config file ${filePath}: ${parsed.error.issues[0]?.message ?? "schema error"}`;
  if (strict) throw new Error(msg);
  warnings.push(`Ignored ${msg}`);
  return {};
}

export function readConfigFile(
  filePath: string,
  warnings: string[],
  opts: { strict?: boolean } = {},
): ConfigFile {
  const strict = opts.strict === true;
  const rawText = readConfigText(filePath, warnings, strict);
  if (rawText === undefined) return {};
  const rec = parseConfigRoot(rawText, filePath, warnings, strict);
  if (rec === undefined) return {};
  collectConfigWarnings(rec, filePath, warnings);
  return validateConfigRoot(rec, filePath, warnings, strict);
}
