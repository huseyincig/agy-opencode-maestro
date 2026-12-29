import { loadEffectiveConfig } from "../../config.js";
import { buildGlobalSettings, toSafeRoleSummary, type SafeRoleSummary } from "../../config/display.js";
import { redactText } from "../../security.js";
import { toSafeCredentialSummary, type SafeCredentialSummary } from "../../opencode/go-quota-helpers.js";
import { PLUGIN_VERSION } from "../../version.js";

// Cached doctor / safe-config reader (P03 §5.1): doctor 30 s TTL with a
// >= 2 s manual-refresh rate limit (last-good model catalog preserved on a
// transient 0-model fetch), config 5 s TTL. Only allowlisted projections are
// returned: roles go through toSafeRoleSummary (no raw instructions) and Go
// accounts through toSafeCredentialSummary (no raw credential material).

export const DOCTOR_TTL_MS = 30_000;
export const DOCTOR_WARMING_TTL_MS = 3_000;
export const DOCTOR_REFRESH_MIN_MS = 2_000;
export const CONFIG_TTL_MS = 5_000;

export interface SafeModelSummary {
  id: string;
  providerID?: string;
  modelID?: string;
  name?: string;
  isFree?: boolean;
  supportsTools?: boolean;
}

export interface RoleHealthEntry {
  status: string;
  model?: string;
}

/** Duck-typed doctor data source; every method is optional. */
export interface DoctorResolver {
  getDoctorSnapshot?: (opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  getDoctor?: (opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  fetchDoctor?: (opts?: Record<string, unknown>) => Promise<unknown> | unknown;
  doctor?: () => Promise<unknown> | unknown;
  listModels?: (cwd?: string) => Promise<unknown> | unknown;
  getModels?: (cwd?: string) => Promise<unknown> | unknown;
  getModelCatalog?: (cwd?: string) => Promise<unknown> | unknown;
  listModelCatalog?: (cwd?: string) => Promise<unknown> | unknown;
  getAccountsSummary?: () => Promise<unknown> | unknown;
  getGoAccountsSummary?: () => Promise<unknown> | unknown;
  listGoAccounts?: () => Promise<unknown> | unknown;
  listCredentials?: () => Promise<unknown> | unknown;
  getCapabilities?: () => Promise<unknown> | unknown;
  capabilities?: () => Promise<unknown> | unknown;
  listAgents?: (cwd?: string) => Promise<unknown> | unknown;
  getAgents?: (cwd?: string) => Promise<unknown> | unknown;
  getNativeAgents?: () => Promise<unknown> | unknown;
  probeHealth?: () => Promise<unknown> | unknown;
  getHealth?: () => Promise<unknown> | unknown;
  clearCache?: () => void;
  [key: string]: unknown;
}

export type SafeGlobalSettings = ReturnType<typeof buildGlobalSettings> & {
  batchDefaultTimeoutMs: number;
  waitDefaultTimeoutMs: number;
  diffMaxChars: number;
};

function buildSafeGlobalSettings(
  cfg: Parameters<typeof buildGlobalSettings>[0],
  includeMaxOutputChars: boolean,
): SafeGlobalSettings {
  return {
    ...buildGlobalSettings(cfg, includeMaxOutputChars),
    batchDefaultTimeoutMs: cfg.batchDefaultTimeoutMs, waitDefaultTimeoutMs: cfg.waitDefaultTimeoutMs,
    diffMaxChars: cfg.diffMaxChars,
  };
}

export interface DoctorSnapshot {
  ok: boolean;
  serviceHealthy: boolean;
  rolesReady: boolean;
  version: string;
  opencodeVersion: string | null;
  v2Compatible: boolean | null;
  modelCount: number;
  models: SafeModelSummary[];
  modelCatalogStale: boolean;
  stale: boolean;
  warmingUp: boolean;
  roleModelHealth: Record<string, RoleHealthEntry>;
  suggestedLiveModels: string[];
  nativeAgents: Array<{ id: string; name?: string; mode?: string }>;
  opencodeGoAccounts: SafeCredentialSummary[];
  goAccounts: SafeCredentialSummary[];
  accounts: SafeCredentialSummary[];
  capabilities: unknown;
  globalSettings: SafeGlobalSettings;
  warnings: string[];
  configWarnings: string[];
  configError?: string;
  modelError?: string;
  asOf: number;
  fetchedAt: number;
}

export interface SafeConfigSnapshot {
  globalSettings: SafeGlobalSettings;
  global: SafeGlobalSettings;
  roles: SafeRoleSummary[];
  customRoles: SafeRoleSummary[];
  warnings: string[];
  configWarnings: string[];
  configError?: string;
  asOf: number;
  fetchedAt: number;
}

export interface ConfigDoctorReader {
  getDoctorSnapshot(opts?: { refresh?: boolean; cwd?: string }): Promise<DoctorSnapshot>;
  getDoctor(opts?: { refresh?: boolean; cwd?: string }): Promise<DoctorSnapshot>;
  getSafeConfigSnapshot(workspaceCwd?: string): SafeConfigSnapshot;
  clearCache(): void;
}

export interface ConfigDoctorReaderOptions {
  dataDir: string;
  resolver?: DoctorResolver | null;
  now?: () => number;
}

type AnyRecord = Record<string, unknown>;

function asRecord(v: unknown): AnyRecord | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as AnyRecord) : null;
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const rec = asRecord(v);
  if (rec) {
    for (const key of ["data", "models", "accounts", "credentials", "items", "results"]) {
      if (Array.isArray(rec[key])) return rec[key] as unknown[];
    }
  }
  return [];
}

function cleanWarnings(list: readonly string[]): string[] {
  return list.map((w) => redactText(String(w)).slice(0, 500)).filter(Boolean).slice(0, 100);
}

function toSafeModel(raw: unknown): SafeModelSummary | null {
  const rec = asRecord(raw);
  if (!rec) {
    return typeof raw === "string" && raw ? { id: raw } : null;
  }
  const providerID = typeof rec.providerID === "string" ? rec.providerID : undefined;
  const modelID = typeof rec.modelID === "string" ? rec.modelID : undefined;
  const id = typeof rec.id === "string" && rec.id
    ? rec.id
    : providerID && modelID ? `${providerID}/${modelID}` : "";
  if (!id) return null;
  return {
    id,
    ...(providerID ? { providerID } : {}),
    ...(modelID ? { modelID } : {}),
    ...(typeof rec.name === "string" ? { name: rec.name.slice(0, 200) } : {}),
    ...(typeof rec.isFree === "boolean" ? { isFree: rec.isFree } : {}),
    ...(typeof rec.supportsTools === "boolean" ? { supportsTools: rec.supportsTools } : {}),
  };
}

function toSafeUsageWindow(raw: unknown): SafeCredentialSummary["rolling"] | undefined {
  const rec = asRecord(raw);
  if (!rec || typeof rec.status !== "string") return undefined;
  if (typeof rec.percent !== "number" || !Number.isFinite(rec.percent)) return undefined;
  return {
    status: rec.status.slice(0, 32),
    percent: rec.percent,
    resetsAt: typeof rec.resetsAt === "string" && rec.resetsAt ? rec.resetsAt.slice(0, 64) : null,
  };
}

function toSafeAccount(raw: unknown): SafeCredentialSummary | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.id !== "string" || !rec.id) return null;
  const rolling = toSafeUsageWindow(rec.rolling);
  const weekly = toSafeUsageWindow(rec.weekly);
  const monthly = toSafeUsageWindow(rec.monthly);
  const rateLimitedUntil =
    typeof rec.rateLimitedUntil === "string" && rec.rateLimitedUntil.trim()
      ? rec.rateLimitedUntil.trim().slice(0, 64)
      : undefined;
  let base: SafeCredentialSummary;
  try {
    // Single T4 boundary: raw value/key material is never copied across.
    const projected = toSafeCredentialSummary(rec as never, rec as never);
    const { rolling: _r, weekly: _w, monthly: _m, rateLimitedUntil: _rl, ...rest } = projected;
    base = rest;
  } catch {
    base = {
      id: String(rec.id),
      label: typeof rec.label === "string" ? rec.label.slice(0, 64) : "",
      active: rec.active === true,
      healthy: rec.healthy === true,
      bottleneckPercent:
        typeof rec.bottleneckPercent === "number" && Number.isFinite(rec.bottleneckPercent)
          ? rec.bottleneckPercent
          : null,
      ...(typeof rec.integrationID === "string" && rec.integrationID
        ? { integrationID: rec.integrationID.slice(0, 64) }
        : {}),
    };
  }
  return {
    ...base,
    ...(rolling ? { rolling } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(rateLimitedUntil ? { rateLimitedUntil } : {}),
  };
}

function modelBaseKey(model: string): string {
  const hash = model.indexOf("#");
  return hash === -1 ? model : model.slice(0, hash);
}

export function createConfigAndDoctorReader(opts: ConfigDoctorReaderOptions): ConfigDoctorReader {
  if (!opts || typeof opts.dataDir !== "string" || !opts.dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const dataDir = opts.dataDir;
  const resolver = (opts.resolver ?? null) as DoctorResolver | null;
  const now = opts.now ?? (() => Date.now());

  let doctorCache: { snapshot: DoctorSnapshot; fetchedAt: number } | null = null;
  let lastRefreshAttemptAt = 0;
  let lastGoodModels: SafeModelSummary[] = [];
  const configCache = new Map<string, { snapshot: SafeConfigSnapshot; fetchedAt: number }>();

  const callResolver = async (names: string[], arg?: unknown): Promise<unknown> => {
    if (!resolver) return undefined;
    for (const name of names) {
      const fn = resolver[name];
      if (typeof fn !== "function") continue;
      try {
        return await (fn as (a?: unknown) => unknown).call(resolver, arg);
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const loadConfig = (cwd?: string) => {
    try {
      return { cfg: loadEffectiveConfig({ dataDir, cwd, strictUserPolicy: true }), configError: undefined as string | undefined };
    } catch (err) {
      try {
        const cfg = loadEffectiveConfig({ dataDir, cwd });
        return { cfg, configError: redactText((err as Error).message).slice(0, 500) };
      } catch (err2) {
        return { cfg: loadEffectiveConfig({ dataDir }), configError: redactText((err2 as Error).message).slice(0, 500) };
      }
    }
  };

  const computeRoleHealth = (
    cfg: ReturnType<typeof loadEffectiveConfig>,
    models: SafeModelSummary[],
  ): Record<string, RoleHealthEntry> => {
    const health: Record<string, RoleHealthEntry> = {};
    if (models.length === 0) return health;
    const catalog = new Set<string>();
    for (const m of models) {
      catalog.add(modelBaseKey(m.id));
      if (m.providerID && m.modelID) catalog.add(`${m.providerID}/${m.modelID}`);
    }
    const roles = [...Object.values(cfg.roles), ...Object.values(cfg.customRoles)];
    for (const rc of roles) {
      const mainOk = catalog.has(modelBaseKey(rc.model));
      const fbOk = (rc.fallbacks ?? []).some((f) => catalog.has(modelBaseKey(f)));
      health[rc.role] = {
        status: mainOk ? "ok" : fbOk ? "fallback_only" : "unavailable",
        model: rc.model,
      };
    }
    return health;
  };

  const fetchDoctor = async (cwd?: string, opts: { refresh?: boolean } = {}): Promise<DoctorSnapshot> => {
    if (opts.refresh && typeof resolver?.clearCache === "function") {
      try { resolver.clearCache(); } catch { /* best-effort refresh */ }
    }
    const fetchedAt = now();
    const doctorRaw = asRecord(await callResolver(["getDoctorSnapshot", "getDoctor", "fetchDoctor", "doctor"], { cwd, refresh: true }));
    const { cfg, configError } = loadConfig(cwd);
    const warnings: string[] = [...cfg.warnings];
    if (configError) warnings.unshift(`User config error: ${configError}`);

    let models = asArray(await callResolver(["listModels", "getModels", "getModelCatalog", "listModelCatalog"], cwd ?? ""))
      .map(toSafeModel)
      .filter((m): m is SafeModelSummary => m !== null);
    if (models.length === 0 && doctorRaw) {
      models = asArray(doctorRaw.models ?? doctorRaw.modelCatalog)
        .map(toSafeModel)
        .filter((m): m is SafeModelSummary => m !== null);
    }
    let modelCatalogStale = false;
    let warmingUp = false;
    let modelError: string | undefined;
    if (models.length > 0) {
      lastGoodModels = models;
    } else if (lastGoodModels.length > 0) {
      // Transient 0-model fetch: preserve the last-good catalog, marked stale.
      models = lastGoodModels;
      modelCatalogStale = true;
    } else {
      warmingUp = true;
      modelError = "OpenCode returned an empty model catalog (0 models); if the service just restarted, retry in a few seconds.";
      warnings.push(modelError);
    }
    const declaredCount = typeof doctorRaw?.modelCount === "number" ? doctorRaw.modelCount : null;
    const modelCount = models.length > 0 ? models.length : (declaredCount ?? 0);

    let accountsRaw = asArray(await callResolver(["getAccountsSummary", "getGoAccountsSummary", "listGoAccounts", "listCredentials", "getCredentials"]));
    if (accountsRaw.length === 0 && doctorRaw) {
      accountsRaw = asArray(doctorRaw.opencodeGoAccounts ?? doctorRaw.goAccounts ?? doctorRaw.accounts);
    }
    const accounts = accountsRaw
      .map(toSafeAccount)
      .filter((a): a is SafeCredentialSummary => a !== null);

    const agents = asArray(await callResolver(["listAgents", "getAgents", "getNativeAgents"]))
      .map((raw) => {
        const rec = asRecord(raw);
        if (!rec) return null;
        const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
        if (!id) return null;
        return {
          id,
          ...(typeof rec.name === "string" ? { name: rec.name.slice(0, 200) } : {}),
          ...(typeof rec.mode === "string" ? { mode: rec.mode.slice(0, 100) } : {}),
        };
      })
      .filter((a): a is { id: string; name?: string; mode?: string } => a !== null);

    const probe = asRecord(await callResolver(["probeHealth", "getHealth", "health"]));
    const capabilitiesRaw = await callResolver(["getCapabilities", "capabilities"]);
    const capRec = asRecord(capabilitiesRaw);
    const capabilities = capRec
      ? {
          readOnly: true as const,
          resolvedTier: typeof capRec.resolvedTier === "number" ? capRec.resolvedTier : null,
          source: typeof capRec.source === "string" ? capRec.source : null,
          experimental: asRecord(capRec.experimental) ?? null,
        }
      : null;

    const roleModelHealth = computeRoleHealth(cfg, models);
    const healthValues = Object.values(roleModelHealth);
    const rolesReady = healthValues.length > 0 && healthValues.every((h) => h.status === "ok" || h.status === "fallback_only");
    if (healthValues.some((h) => h.status === "unavailable")) {
      warnings.push("One or more roles have no live tool-capable model in their configured main/fallbacks.");
    }
    const v2Compatible = typeof probe?.v2Compatible === "boolean" ? probe.v2Compatible : null;
    const opencodeVersion = typeof probe?.version === "string" ? probe.version : typeof doctorRaw?.opencodeVersion === "string" ? (doctorRaw.opencodeVersion as string) : null;
    const serviceHealthy = Boolean(!configError && !modelError && modelCount > 0 && v2Compatible !== false);
    const suggestedLiveModels = healthValues.some((h) => h.status === "unavailable")
      ? models.filter((m) => m.supportsTools !== false).slice(0, 6).map((m) => m.id)
      : [];
    const clean = cleanWarnings(warnings);
    return {
      ok: Boolean(serviceHealthy && rolesReady),
      serviceHealthy,
      rolesReady,
      version: PLUGIN_VERSION,
      opencodeVersion,
      v2Compatible,
      modelCount,
      models,
      modelCatalogStale,
      stale: modelCatalogStale,
      warmingUp,
      roleModelHealth,
      suggestedLiveModels,
      nativeAgents: agents,
      opencodeGoAccounts: accounts,
      goAccounts: accounts,
      accounts,
      capabilities,
      globalSettings: buildSafeGlobalSettings(cfg, false),
      warnings: clean,
      configWarnings: clean,
      ...(configError ? { configError } : {}),
      ...(modelError ? { modelError } : {}),
      asOf: fetchedAt,
      fetchedAt,
    };
  };

  const getDoctorSnapshot = async (o: { refresh?: boolean; cwd?: string } = {}): Promise<DoctorSnapshot> => {
    const t = now();
    const cacheTtl = doctorCache?.snapshot.warmingUp ? DOCTOR_WARMING_TTL_MS : DOCTOR_TTL_MS;
    if (doctorCache && t - doctorCache.fetchedAt < cacheTtl && !o.refresh) {
      return structuredCloneSafe(doctorCache.snapshot);
    }
    if (o.refresh && doctorCache && t - lastRefreshAttemptAt < DOCTOR_REFRESH_MIN_MS) {
      return structuredCloneSafe(doctorCache.snapshot);
    }
    lastRefreshAttemptAt = t;
    const snapshot = await fetchDoctor(o.cwd, { refresh: o.refresh === true });
    doctorCache = { snapshot, fetchedAt: snapshot.fetchedAt };
    return structuredCloneSafe(snapshot);
  };

  const getSafeConfigSnapshot = (workspaceCwd?: string): SafeConfigSnapshot => {
    const key = workspaceCwd ?? "";
    const t = now();
    const hit = configCache.get(key);
    if (hit && t - hit.fetchedAt < CONFIG_TTL_MS) return structuredCloneSafe(hit.snapshot);
    const { cfg, configError } = loadConfig(workspaceCwd);
    const warnings = cleanWarnings([
      ...(configError ? [`User config error: ${configError}`] : []),
      ...cfg.warnings,
    ]);
    const globalSettings = buildSafeGlobalSettings(cfg, true);
    const roles = Object.values(cfg.roles).map(toSafeRoleSummary);
    const customRoles = Object.values(cfg.customRoles).map(toSafeRoleSummary);
    const snapshot: SafeConfigSnapshot = {
      globalSettings,
      global: globalSettings,
      roles: [...roles, ...customRoles],
      customRoles,
      warnings,
      configWarnings: warnings,
      ...(configError ? { configError } : {}),
      asOf: t,
      fetchedAt: t,
    };
    configCache.set(key, { snapshot, fetchedAt: t });
    return structuredCloneSafe(snapshot);
  };

  return {
    getDoctorSnapshot,
    getDoctor: getDoctorSnapshot,
    getSafeConfigSnapshot,
    clearCache: () => {
      doctorCache = null;
      lastRefreshAttemptAt = 0;
      lastGoodModels = [];
      configCache.clear();
    },
  };
}

function structuredCloneSafe<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}
