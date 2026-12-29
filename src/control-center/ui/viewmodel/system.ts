// Pure System view-model (zero DOM, Node-safe). Doctor health, model
// catalog readiness, Go accounts, safe role summaries (presence/length
// badge only — raw instructions are never copied), instances, retention,
// and the native tier label. Unknown values stay "Not reported".
import type { ControlCenterSnapshot } from "../../snapshot/types.js";
import { formatDuration, formatTokens } from "../format.js";
import { toGoAccountRows } from "./performance.js";
import type { GoAccountRow } from "./performance.js";

export interface SystemDoctorView {
  available: boolean;
  ok: boolean | null;
  okLabel: string;
  serviceHealthy: boolean | null;
  serviceHealthyLabel: string;
  rolesReady: boolean | null;
  rolesReadyLabel: string;
  version: string | null;
  versionLabel: string;
  opencodeVersion: string | null;
  opencodeVersionLabel: string;
  v2Compatible: boolean | null;
  v2CompatibleLabel: string;
  modelCount: number | null;
  modelCountLabel: string;
  modelCatalogStale: boolean;
  warmingUp: boolean;
  warnings: string[];
}

export interface SystemModelRow {
  id: string;
  providerID: string | null;
  modelID: string | null;
  name: string | null;
  supportsTools: boolean | null;
  supportsToolsLabel: string;
}

export interface SystemRoleRow {
  role: string;
  baseRole: string;
  isCustom: boolean;
  model: string;
  variant: string | null;
  variantExplicitNull: boolean;
  fallbacks: string[];
  defaultSkills: string[];
  hasInstructions: boolean;
  instructionsChars: number;
  instructionsBadge: string;
}

export interface SystemInstanceRow {
  instanceId: string;
  pid: number | null;
  pidLabel: string;
  pidReuse: string;
  liveness: string;
  alive: boolean | null;
  aliveLabel: string;
  stale: boolean;
  updatedAt: number;
  ageMs: number | null;
  ageLabel: string;
  taskCount: number;
  runtimeLabel: string;
}

export interface SystemRuntimePolicy {
  available: boolean;
  maxConcurrency: number | null;
  stallThresholdMs: number | null;
  batchDefaultTimeoutMs: number | null;
  waitDefaultTimeoutMs: number | null;
  maxVerificationRepairTurns: number | null;
  diffMaxChars: number | null;
  maxRetainedRuns: number | null;
  maxConcurrencyLabel: string;
  stallThresholdLabel: string;
  batchDefaultTimeoutLabel: string;
  waitDefaultTimeoutLabel: string;
  maxVerificationRepairTurnsLabel: string;
  diffMaxCharsLabel: string;
  maxRetainedRunsLabel: string;
}

export interface SystemViewModel {
  doctor: SystemDoctorView;
  health: SystemDoctorView;
  modelCatalog: {
    count: number;
    readiness: string;
    readinessState: "ready" | "stale" | "warming" | "unknown";
    models: SystemModelRow[];
    modelCountLabel: string;
  };
  models: SystemModelRow[];
  accounts: GoAccountRow[];
  goAccounts: GoAccountRow[];
  accountsAvailable: boolean;
  roles: SystemRoleRow[];
  roleRows: SystemRoleRow[];
  instances: SystemInstanceRow[];
  instanceRows: SystemInstanceRow[];
  retention: {
    hot: number;
    cold: number;
    totalRetained: number | null;
    totalRetainedLabel: string;
    indexBytes: number | null;
    indexBytesLabel: string;
    indexSizeLabel: string;
    indexSizeHumanLabel: string;
    hotLabel: string;
    coldLabel: string;
  };
  retentionStats: {
    hot: number;
    cold: number;
    totalRetained: number | null;
    totalRetainedLabel: string;
    indexBytes: number | null;
    indexBytesLabel: string;
    indexSizeLabel: string;
    indexSizeHumanLabel: string;
    hotLabel: string;
    coldLabel: string;
  };
  nativeTier: number | null;
  nativeTierLabel: string;
  tierLabel: string;
  capabilities: {
    available: boolean;
    readOnly: boolean | null;
    readOnlyLabel: string;
    resolvedTier: number | null;
    versionLabel: string;
    experimental: Array<{ key: string; available: boolean; label: string }>;
  };
  runtimePolicy: SystemRuntimePolicy;
  warnings: string[];
  acceptance: "unobservable";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function strList(value: unknown): string[] {
  return asArray(value).filter((v): v is string => typeof v === "string");
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
function boolLabel(value: boolean | null): string {
  return value === null ? "Not reported" : value ? "Yes" : "No";
}
function valLabel(value: string | number | null): string {
  return value === null ? "Not reported" : String(value);
}

function tierLabelFor(tier: number | null): string {
  if (tier === 1) return "Tier 1 Verified Service";
  if (tier === 2) return "Tier 2 Standalone Durable";
  if (tier === 3) return "Tier 3 Disk-Only";
  return "Not reported";
}

function resolveTier(capabilities: unknown, doctor: unknown): number | null {
  for (const source of [asRecord(capabilities), asRecord(doctor), asRecord(asRecord(doctor)?.capabilities)]) {
    if (source === null) continue;
    for (const key of ["resolvedTier", "tier", "nativeTier", "resolvedNativeTier"]) {
      const raw = source[key];
      if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
      if (typeof raw === "string") {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return null;
}

function toRuntimePolicy(config: unknown): SystemRuntimePolicy {
  const rec = asRecord(config);
  const sources = [asRecord(rec?.globalSettings), asRecord(rec?.global), rec];
  const pick = (key: string): number | null => {
    for (const source of sources) {
      if (source === null) continue;
      const value = num(source[key]);
      if (value !== null) return Math.trunc(value);
    }
    return null;
  };
  const maxConcurrency = pick("maxConcurrency");
  const stallThresholdMs = pick("stallThresholdMs");
  const batchDefaultTimeoutMs = pick("batchDefaultTimeoutMs");
  const waitDefaultTimeoutMs = pick("waitDefaultTimeoutMs");
  const maxVerificationRepairTurns = pick("maxVerificationRepairTurns");
  const diffMaxChars = pick("diffMaxChars");
  const maxRetainedRuns = pick("maxRetainedRuns");
  const countLabel = (value: number | null): string => (value === null ? "Not reported" : String(value));
  const durationLabel = (value: number | null): string => (value === null ? "Not reported" : formatDuration(value));
  const charsLabel = (value: number | null): string => (value === null ? "Not reported" : `${formatTokens(value)} chars`);
  return {
    available: [maxConcurrency, stallThresholdMs, batchDefaultTimeoutMs, waitDefaultTimeoutMs, maxVerificationRepairTurns, diffMaxChars, maxRetainedRuns].some((v) => v !== null),
    maxConcurrency,
    stallThresholdMs,
    batchDefaultTimeoutMs,
    waitDefaultTimeoutMs,
    maxVerificationRepairTurns,
    diffMaxChars,
    maxRetainedRuns,
    maxConcurrencyLabel: countLabel(maxConcurrency),
    stallThresholdLabel: durationLabel(stallThresholdMs),
    batchDefaultTimeoutLabel: durationLabel(batchDefaultTimeoutMs),
    waitDefaultTimeoutLabel: durationLabel(waitDefaultTimeoutMs),
    maxVerificationRepairTurnsLabel: countLabel(maxVerificationRepairTurns),
    diffMaxCharsLabel: charsLabel(diffMaxChars),
    maxRetainedRunsLabel: countLabel(maxRetainedRuns),
  };
}

export function formatByteSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "Not reported";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"] as const;
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function toRoleRows(config: unknown): SystemRoleRow[] {
  const rec = asRecord(config);
  if (rec === null) return [];
  const rows: SystemRoleRow[] = [];
  const seenRoleNames = new Set<string>();
  for (const entry of [...asArray(rec.roles), ...asArray(rec.customRoles)]) {
    const role = asRecord(entry);
    if (role === null) continue;
    const roleName = str(role.role) ?? str(role.name);
    if (roleName === null) continue;
    if (seenRoleNames.has(roleName)) continue;
    seenRoleNames.add(roleName);
    // Whitelist only: raw `instructions` text is deliberately never copied.
    const hasInstructions = role.hasInstructions === true;
    const instructionsChars = num(role.instructionsChars) ?? 0;
    rows.push({
      role: roleName,
      baseRole: str(role.baseRole) ?? roleName,
      isCustom: role.isCustom === true,
      model: str(role.model) ?? "Not reported",
      variant: typeof role.variant === "string" ? role.variant : null,
      variantExplicitNull: Object.prototype.hasOwnProperty.call(role, "variant") && role.variant === null,
      fallbacks: strList(role.fallbacks),
      defaultSkills: strList(role.defaultSkills),
      hasInstructions,
      instructionsChars,
      instructionsBadge: hasInstructions ? `Instructions set (${instructionsChars} chars)` : "Built-in default",
    });
  }
  return rows;
}

export function buildSystemViewModel(
  snapshot: ControlCenterSnapshot | null,
  doctor: unknown | null,
  config: unknown | null,
  capabilities: unknown | null,
): SystemViewModel {
  const doctorRec = asRecord(doctor);
  const configRec = asRecord(config);
  const warnings = [
    ...new Set([
      ...strList(doctorRec?.warnings),
      ...strList(doctorRec?.configWarnings),
      ...strList(configRec?.warnings),
      ...strList(configRec?.configWarnings),
    ]),
  ];

  const modelRaw = asArray(doctorRec?.models);
  const models: SystemModelRow[] = [];
  for (const entry of modelRaw) {
    if (typeof entry === "string" && entry.length > 0) {
      models.push({ id: entry, providerID: null, modelID: null, name: null, supportsTools: null, supportsToolsLabel: "Not reported" });
      continue;
    }
    const model = asRecord(entry);
    if (model === null) continue;
    const providerID = str(model.providerID);
    const modelID = str(model.modelID);
    const id = str(model.id) ?? (providerID && modelID ? `${providerID}/${modelID}` : null);
    if (id === null) continue;
    const supportsTools = bool(model.supportsTools);
    models.push({
      id,
      providerID,
      modelID,
      name: str(model.name),
      supportsTools,
      supportsToolsLabel: boolLabel(supportsTools),
    });
  }
  const modelCount = num(doctorRec?.modelCount) ?? (doctorRec?.models ? models.length : null);
  const modelCatalogStale = doctorRec?.modelCatalogStale === true || doctorRec?.stale === true;
  const warmingUp = doctorRec?.warmingUp === true;
  const readinessState: SystemViewModel["modelCatalog"]["readinessState"] =
    doctorRec === null ? "unknown" : warmingUp || ((modelCount === null || modelCount === 0) && models.length === 0) ? "warming" : modelCatalogStale ? "stale" : "ready";
  const readiness =
    readinessState === "ready"
      ? "Ready"
      : readinessState === "stale"
        ? "Stale — showing last-good catalog"
        : readinessState === "warming"
          ? "Warming up — no models reported"
          : "Not reported";

  const doctorView: SystemDoctorView = {
    available: doctorRec !== null,
    ok: bool(doctorRec?.ok),
    okLabel: boolLabel(bool(doctorRec?.ok)),
    serviceHealthy: bool(doctorRec?.serviceHealthy),
    serviceHealthyLabel: boolLabel(bool(doctorRec?.serviceHealthy)),
    rolesReady: bool(doctorRec?.rolesReady),
    rolesReadyLabel: boolLabel(bool(doctorRec?.rolesReady)),
    version: str(doctorRec?.version),
    versionLabel: valLabel(str(doctorRec?.version)),
    opencodeVersion: str(doctorRec?.opencodeVersion),
    opencodeVersionLabel: valLabel(str(doctorRec?.opencodeVersion)),
    v2Compatible: bool(doctorRec?.v2Compatible),
    v2CompatibleLabel: boolLabel(bool(doctorRec?.v2Compatible)),
    modelCount,
    modelCountLabel: valLabel(modelCount),
    modelCatalogStale,
    warmingUp,
    warnings: strList(doctorRec?.warnings),
  };

  const rolesFromConfig = toRoleRows(config ?? null);
  const roles = rolesFromConfig.length > 0 ? rolesFromConfig : toRoleRows(doctor ?? null);

  const instances: SystemInstanceRow[] = (snapshot?.instances ?? []).map((instance) => ({
    instanceId: instance.instanceId,
    pid: instance.pid,
    pidLabel: instance.pid === null ? "Not reported" : String(instance.pid),
    pidReuse: instance.pidReuse,
    liveness: instance.liveness,
    alive: instance.alive,
    aliveLabel: boolLabel(instance.alive),
    stale: instance.stale,
    updatedAt: instance.updatedAt,
    ageMs: instance.ageMs,
    ageLabel: instance.ageMs === null ? "Not reported" : `${instance.ageMs} ms`,
    taskCount: instance.taskCount,
    runtimeLabel: instance.runtime
      ? `${instance.runtime.globalSlots.active}/${instance.runtime.globalSlots.limit} slots`
      : "Not reported",
  }));

  const retentionSource = snapshot?.retentionStats;
  const totalRetained = num(retentionSource?.totalRetained);
  const indexBytes = num(retentionSource?.indexBytes);
  const hotCount = num(retentionSource?.hotCount);
  const coldCount = num(retentionSource?.coldCount);
  const retention = {
    hot: hotCount ?? 0,
    cold: coldCount ?? 0,
    totalRetained,
    totalRetainedLabel: totalRetained === null ? "Not reported" : String(totalRetained),
    indexBytes,
    indexBytesLabel: indexBytes === null ? "Not reported" : String(indexBytes),
    indexSizeLabel: indexBytes === null ? "Not reported" : `${indexBytes} bytes`,
    indexSizeHumanLabel: formatByteSize(indexBytes),
    hotLabel: hotCount === null ? "Not reported" : String(hotCount),
    coldLabel: coldCount === null ? "Not reported" : String(coldCount),
  };

  const tier = resolveTier(capabilities, doctor);
  const tierLabel = tierLabelFor(tier);
  const capRec = asRecord(capabilities) ?? asRecord(doctorRec?.capabilities);
  const experimentalRec = asRecord(capRec?.experimental);
  const experimental = experimentalRec
    ? Object.entries(experimentalRec).map(([key, value]) => {
        const available = value === true || (asRecord(value)?.available === true);
        return { key, available, label: available ? "Available" : "Unavailable" };
      })
    : [];
  const accounts = toGoAccountRows(doctor ?? null);

  return {
    doctor: doctorView,
    health: doctorView,
    modelCatalog: {
      count: models.length,
      readiness,
      readinessState,
      models,
      modelCountLabel: valLabel(modelCount),
    },
    models,
    accounts,
    goAccounts: accounts,
    accountsAvailable: doctor !== null && doctor !== undefined,
    roles,
    roleRows: roles,
    instances,
    instanceRows: instances,
    retention,
    retentionStats: retention,
    nativeTier: tier,
    nativeTierLabel: tierLabel,
    tierLabel,
    capabilities: {
      available: capRec !== null,
      readOnly: bool(capRec?.readOnly),
      readOnlyLabel: boolLabel(bool(capRec?.readOnly)),
      resolvedTier: tier,
      versionLabel: valLabel(str(capRec?.version) ?? str(doctorRec?.opencodeVersion)),
      experimental,
    },
    runtimePolicy: toRuntimePolicy(config),
    warnings,
    acceptance: "unobservable",
  };
}
