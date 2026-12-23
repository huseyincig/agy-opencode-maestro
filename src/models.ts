import { getEffectiveRoleConfig, type EffectiveConfig } from "./config.js";
import { evaluateRoleModelHealth, hasMissingConfiguredProvider, ProviderCooldownTracker, type RoleModelHealthSummary } from "./model-health.js";
import type { OpenCodeClient } from "./opencode/client.js";
import { formatModelRef, parseModelString } from "./security.js";
import type { ModelInfo, ModelRef, RoleId } from "./types.js";

export {
  collectRoleModelRefs,
  evaluateGoAccountOrderWarnings,
  evaluateRoleModelHealth,
  formatUnavailableRoleWarning,
  hasMissingConfiguredProvider,
  ProviderCooldownTracker,
  type RoleModelHealthSummary,
} from "./model-health.js";

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

interface CatalogCacheEntry { fetchedAt: number; models: ModelInfo[]; defaultModel: ModelRef | null; }
interface ResolveModelChainOptions { directory: string; role: RoleId; config: EffectiveConfig; explicitModel?: string; strictExplicitModel?: boolean; preferredVariant?: string; userConfigPath?: string; signal?: AbortSignal; }
interface ResolveModelChainResult { selected: ModelRef; candidates: ModelRef[]; fallbackUsed: boolean; fallbackReason?: string; warnings: string[]; }
interface ResolveContext { configHint: string; warnings: string[]; explicitRef?: ModelRef; rolePrimaryRef: ModelRef; models: ModelInfo[]; catalogMap: Map<string, ModelInfo>; primaryRef: ModelRef; requestedRefs: ModelRef[]; routerPreferredVariant: string | undefined; }
interface ConfiguredRefs { refs: ModelRef[]; primary: ModelRef; allowedBaseKeys: Set<string>; }
interface Candidate { ref: ModelRef; info: ModelInfo; isPrimary: boolean; }
interface RequestedRefsParams { explicitRef?: ModelRef; rolePrimaryRef: ModelRef; configuredRefs: ModelRef[]; defaultModel: ModelRef | null; models: ModelInfo[]; strictModelPolicy: boolean; strictExplicitModel?: boolean; cooldowns: ProviderCooldownTracker; }

const MAX_CATALOG_CACHE_ENTRIES = 32;

function baseKey(ref: Pick<ModelRef, "providerID" | "modelID">): string {
  return `${ref.providerID}/${ref.modelID}`;
}

function buildConfiguredRefs(roleCfg: { model: string; fallbacks: string[] }): ConfiguredRefs {
  const refs: ModelRef[] = [];
  const seen = new Set<string>();
  const allowedBaseKeys = new Set<string>();

  const primary = parseModelString(roleCfg.model);
  refs.push(primary);
  seen.add(formatModelRef(primary));
  allowedBaseKeys.add(baseKey(primary));

  for (const raw of roleCfg.fallbacks) {
    try {
      const ref = parseModelString(raw);
      const key = formatModelRef(ref);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(ref);
      }
      allowedBaseKeys.add(baseKey(ref));
    } catch {
      // ignore malformed fallback entries
    }
  }
  return { refs, primary, allowedBaseKeys };
}

function assertExplicitModelAllowed(params: { explicitRef?: ModelRef; explicitTrimmed?: string; allowedBaseKeys: Set<string>; configuredRefs: ModelRef[]; role: RoleId; configHint: string; allowAdHoc: boolean; }): void {
  if (!params.explicitRef || params.allowAdHoc) return;
  if (params.allowedBaseKeys.has(baseKey(params.explicitRef))) return;
  const allowedSummary = params.configuredRefs.map(formatModelRef).join(", ");
  throw new Error(
    `Model "${params.explicitTrimmed}" is blocked by strict model policy for role "${params.role}". Allowed configured main/fallbacks: [${allowedSummary}]. Edit ${params.configHint} or call aom_configure_role to add it.`,
  );
}

function assertExplicitFallbackNotBypassingPrimary(params: {
  explicitRef?: ModelRef; rolePrimaryRef: ModelRef; catalogMap: Map<string, ModelInfo>;
  cooldowns: ProviderCooldownTracker; role: RoleId; allowAdHoc: boolean;
}): void {
  if (!params.explicitRef || params.allowAdHoc) return;
  const primaryBase = baseKey(params.rolePrimaryRef);
  if (baseKey(params.explicitRef) === primaryBase) return;
  const primaryInfo = params.catalogMap.get(primaryBase);
  const primaryHealthy =
    Boolean(primaryInfo?.supportsTools) &&
    !params.cooldowns.isModelCoolingDown(params.rolePrimaryRef.providerID, params.rolePrimaryRef.modelID);
  if (!primaryHealthy) return;
  throw new Error(
    `Fallback model "${formatModelRef(params.explicitRef)}" cannot manually override healthy primary model "${formatModelRef(params.rolePrimaryRef)}" for role "${params.role}" while allowAdHocModelOverride is false. Configured fallbacks are reserved for automatic runtime error, outage, or quota recovery — omit \`model\` to run on the configured primary model, or enable allowAdHocModelOverride if manual model switching is intentionally desired.`,
  );
}

function indexCatalog(models: ModelInfo[]): Map<string, ModelInfo> {
  const catalogMap = new Map<string, ModelInfo>();
  for (const m of models) catalogMap.set(baseKey(m), m);
  return catalogMap;
}

function createRefPusher(refs: ModelRef[], seenKeys: Set<string>, seenBaseKeys: Set<string>): (ref: ModelRef | null | undefined, dedupeByBase?: boolean) => void {
  return (ref, dedupeByBase = false) => {
    if (!ref) return;
    const key = formatModelRef(ref);
    const base = baseKey(ref);
    if (seenKeys.has(key)) return;
    if (dedupeByBase && seenBaseKeys.has(base)) return;
    seenKeys.add(key);
    seenBaseKeys.add(base);
    refs.push(ref);
  };
}

function appendCatalogFallbacks(
  pushRef: (ref: ModelRef | null | undefined, dedupeByBase?: boolean) => void,
  seenBaseKeys: ReadonlySet<string>,
  models: ModelInfo[],
  defaultModel: ModelRef | null,
  cooldowns: ProviderCooldownTracker,
): void {
  // F53 + N46: skip cooling models and already-selected base keys so non-strict fallback reaches the next distinct eligible model.
  const isCandidate = (m: ModelInfo) => !cooldowns.isModelCoolingDown(m.providerID, m.modelID) && !seenBaseKeys.has(baseKey(m));
  if (defaultModel && !cooldowns.isModelCoolingDown(defaultModel.providerID, defaultModel.modelID)) pushRef(defaultModel, true);
  const freeTool = models.find((m) => isCandidate(m) && m.isFree && m.supportsTools);
  if (freeTool) pushRef({ providerID: freeTool.providerID, modelID: freeTool.modelID }, true);
  const anyTool = models.find((m) => isCandidate(m) && m.supportsTools) ?? models.find(isCandidate);
  if (anyTool) pushRef({ providerID: anyTool.providerID, modelID: anyTool.modelID }, true);
}

function buildRequestedRefs(params: RequestedRefsParams): ModelRef[] {
  const requestedRefs: ModelRef[] = [];
  const seenBaseKeys = new Set<string>();
  const pushRef = createRefPusher(requestedRefs, new Set<string>(), seenBaseKeys);

  pushRef(params.explicitRef ?? params.rolePrimaryRef);

  // M16: Keep configured fallbacks available behind an explicit allowlisted model unless strictExplicitModel=true.
  if (!params.explicitRef) {
    for (const ref of params.configuredRefs.slice(1)) pushRef(ref);
  } else if (!params.strictExplicitModel) {
    for (const ref of params.configuredRefs) pushRef(ref, true);
  }

  // Only append unconfigured catalog models if user explicitly disabled strictModelPolicy
  if (!params.strictModelPolicy && !(params.explicitRef && params.strictExplicitModel)) {
    appendCatalogFallbacks(pushRef, seenBaseKeys, params.models, params.defaultModel, params.cooldowns);
  }
  return requestedRefs;
}

function assertCatalogUsable(models: ModelInfo[], directory: string, explicitRef: ModelRef | undefined, catalogMap: Map<string, ModelInfo>): void {
  // B13: Never silently dispatch with unverified models/variants/tool capabilities when OpenCode reports 0 models.
  if (models.length === 0) {
    throw new Error(
      `OpenCode returned an empty model catalog (0 models) for "${directory || "default"}"; cannot verify model availability, variants, or tool support. Configure at least one provider in OpenCode and check aom_doctor.`,
    );
  }
  if (!explicitRef?.variant) return;
  // M15: Explicitly requested #variant on explicitModel must be supported by the live model.
  const key = baseKey(explicitRef);
  const info = catalogMap.get(key);
  if (info && !info.variants.includes(explicitRef.variant)) {
    throw new Error(
      `Model "${key}" does not support requested variant "${explicitRef.variant}". Supported variants: [${info.variants.join(", ") || "none"}].`,
    );
  }
}

function toToolCapableCandidate(ref: ModelRef, catalogMap: Map<string, ModelInfo>, role: RoleId, warnings: string[], incompatibleToolModels: string[]): Candidate | null {
  const key = baseKey(ref);
  const info = catalogMap.get(key);
  if (!info) return null;
  if (!info.supportsTools) {
    incompatibleToolModels.push(key);
    warnings.push(`Skipped model "${key}" for role "${role}" because OpenCode reports supportsTools=false.`);
    return null;
  }
  return { ref, info, isPrimary: false };
}

function applyPreferredVariant(ref: ModelRef, info: ModelInfo, key: string, preferred: string, warnings: string[]): ModelRef {
  if (info.variants.includes(preferred)) {
    return { providerID: ref.providerID, modelID: ref.modelID, variant: preferred };
  }
  if (ref.variant && info.variants.includes(ref.variant)) return ref;
  if (info.variants.length > 0) {
    warnings.push(
      `Preferred variant "${preferred}" is not supported by "${key}" (supported: [${info.variants.join(", ")}]); using model default.`,
    );
  }
  return { providerID: ref.providerID, modelID: ref.modelID };
}

function normalizeCandidateVariant(ref: ModelRef, info: ModelInfo, isPrimary: boolean, routerPreferredVariant: string | undefined, warnings: string[]): ModelRef {
  const key = baseKey(ref);
  if (isPrimary && routerPreferredVariant) return applyPreferredVariant(ref, info, key, routerPreferredVariant, warnings);
  if (ref.variant) {
    if (info.variants.includes(ref.variant)) return ref;
    warnings.push(
      `Configured variant "${ref.variant}" is not supported by "${key}" (supported: [${info.variants.join(", ") || "none"}]); using model default.`,
    );
    return { providerID: ref.providerID, modelID: ref.modelID };
  }
  return { providerID: ref.providerID, modelID: ref.modelID };
}

function dedupeRefs(refs: ModelRef[]): ModelRef[] {
  // A08: Re-deduplicate resolved candidates by provider/model#variant after variant normalization
  const seen = new Set<string>();
  const available: ModelRef[] = [];
  for (const candidate of refs) {
    const key = formatModelRef(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    available.push(candidate);
  }
  return available;
}

function resolveCandidates(
  requestedRefs: ModelRef[],
  catalogMap: Map<string, ModelInfo>,
  routerPreferredVariant: string | undefined,
  role: RoleId,
  warnings: string[],
): { available: ModelRef[]; incompatibleToolModels: string[] } {
  // M15 + A10 + E2-06: Apply routerPreferredVariant to the first surviving tool-capable
  // candidate after unavailable/non-tool refs are filtered out.
  const incompatibleToolModels: string[] = [];
  const candidates = requestedRefs
    .map((ref) => toToolCapableCandidate(ref, catalogMap, role, warnings, incompatibleToolModels))
    .filter((c): c is Candidate => c !== null);
  const mapped = candidates.map(({ ref, info }, idx) =>
    normalizeCandidateVariant(ref, info, idx === 0, routerPreferredVariant, warnings),
  );
  return { available: dedupeRefs(mapped), incompatibleToolModels };
}

function assertAvailable(available: ModelRef[], requestedRefs: ModelRef[], incompatibleToolModels: string[], role: RoleId, strictModelPolicy: boolean, configHint: string): void {
  if (available.length > 0) return;
  const checked = requestedRefs.map(formatModelRef).join(", ");
  const toolNote =
    incompatibleToolModels.length > 0
      ? ` Excluded tool-incapable model(s): [${incompatibleToolModels.join(", ")}].`
      : "";
  const policyNote = strictModelPolicy
    ? ` Strict model policy prevents falling back to unconfigured models.`
    : "";
  throw new Error(
    `No configured tool-capable main/fallback model for role "${role}" is available in OpenCode (checked: [${checked}]).${toolNote}${policyNote} Edit ${configHint} or run aom_list_models + aom_configure_role.`,
  );
}

export class ModelCatalogService {
  private readonly getClient: () => Promise<Pick<OpenCodeClient, "listAgents" | "listModels" | "getDefaultModel">>;
  private readonly cooldowns: ProviderCooldownTracker;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly coldRetryDelayMs: number;
  private readonly caches = new Map<string, CatalogCacheEntry>();
  private readonly inflight = new Map<string, Promise<CatalogCacheEntry>>();
  private readonly warmedDirs = new Set<string>();
  private generation = 0;

  constructor(opts: {
    client:
      | Pick<OpenCodeClient, "listAgents" | "listModels" | "getDefaultModel">
      | (() => Promise<Pick<OpenCodeClient, "listAgents" | "listModels" | "getDefaultModel">>);
    cooldowns: ProviderCooldownTracker;
    ttlMs?: number;
    maxEntries?: number;
    coldRetryDelayMs?: number;
  }) {
    this.getClient =
      typeof opts.client === "function"
        ? opts.client
        : async () => opts.client as Pick<OpenCodeClient, "listAgents" | "listModels" | "getDefaultModel">;
    this.cooldowns = opts.cooldowns;
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.maxEntries = Math.max(1, opts.maxEntries ?? MAX_CATALOG_CACHE_ENTRIES);
    this.coldRetryDelayMs = Math.max(0, opts.coldRetryDelayMs ?? 250);
  }

  private pruneBoundedCache(): void {
    const now = Date.now();
    for (const [k, entry] of this.caches) {
      if (now - entry.fetchedAt >= this.ttlMs) this.caches.delete(k);
    }
    while (this.caches.size > this.maxEntries) {
      const oldestKey = this.caches.keys().next().value;
      if (oldestKey === undefined) break;
      this.caches.delete(oldestKey);
    }
    while (this.warmedDirs.size > this.maxEntries) {
      const oldestDir = this.warmedDirs.values().next().value;
      if (oldestDir === undefined) break;
      this.warmedDirs.delete(oldestDir);
    }
  }

  invalidate(directory?: string): void {
    // N14: Bump generation and clear inflight entries so stale concurrent fetches cannot repopulate cache.
    this.generation++;
    if (directory) {
      this.caches.delete(directory);
      this.inflight.delete(directory);
      this.warmedDirs.delete(directory);
    } else {
      this.caches.clear();
      this.inflight.clear();
      this.warmedDirs.clear();
    }
  }

  getCooldownTracker(): ProviderCooldownTracker {
    return this.cooldowns;
  }

  /** F39: Drop catalog state after the OpenCode endpoint changes; pass a cache key to scope the invalidation. */
  invalidateForEndpoint(endpointKey?: string): void {
    this.invalidate(endpointKey);
  }

  private async warmCatalog(client: Pick<OpenCodeClient, "listAgents">, key: string, directory: string, fetchGen: number): Promise<void> {
    if (this.warmedDirs.has(key)) return;
    try {
      await client.listAgents(directory);
      // D028 + F26: Record warm-up ONLY on success and only if this fetch still belongs to the live cache generation.
      if (this.generation !== fetchGen) return;
      this.warmedDirs.add(key);
      this.pruneBoundedCache();
    } catch {
      // non-fatal warm-up; do not mark as warmed so future attempts can retry
    }
  }

  private async fetchModelsWithColdRetry(
    client: Pick<OpenCodeClient, "listModels">, directory: string, wasCold: boolean, forceHydrate = false,
  ): Promise<ModelInfo[]> {
    const first = forceHydrate ? await client.listModels(directory, undefined, { hydrate: true }) : await client.listModels(directory);
    if (first.length > 0 || (!wasCold && !forceHydrate) || this.coldRetryDelayMs === 0) return first;
    await new Promise((r) => setTimeout(r, this.coldRetryDelayMs));
    return forceHydrate ? client.listModels(directory, undefined, { hydrate: true }) : client.listModels(directory);
  }

  private createFetchPromise(key: string, directory: string, fetchGen: number, forceHydrate = false): Promise<CatalogCacheEntry> {
    let req: Promise<CatalogCacheEntry>;
    req = (async (): Promise<CatalogCacheEntry> => {
      const client = await this.getClient();
      const wasCold = !this.warmedDirs.has(key);
      await this.warmCatalog(client, key, directory, fetchGen);
      const [models, defaultModel] = await Promise.all([
        this.fetchModelsWithColdRetry(client, directory, wasCold, forceHydrate),
        client.getDefaultModel(directory).catch(() => null),
      ]);
      const entry: CatalogCacheEntry = { fetchedAt: Date.now(), models, defaultModel };
      if (models.length > 0 && this.generation === fetchGen) {
        this.caches.set(key, entry);
        this.pruneBoundedCache();
      }
      return entry;
    })().finally(() => { if (this.inflight.get(key) === req) this.inflight.delete(key); });
    return req;
  }

  private async ensureCatalog(directory: string, signal?: AbortSignal, forceHydrate = false): Promise<CatalogCacheEntry> {
    const key = directory || "__default__";
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw signal.reason ?? new Error("Aborted while loading model catalog");
      const cached = this.caches.get(key);
      if (!forceHydrate && cached && Date.now() - cached.fetchedAt < this.ttlMs) return cached;
      let req = forceHydrate ? undefined : this.inflight.get(key);
      const startGen = this.generation;
      if (!req) {
        req = this.createFetchPromise(key, directory, this.generation, forceHydrate);
        this.inflight.set(key, req);
      }
      const entry = await awaitWithSignal(req, signal);
      if (this.generation === startGen) return entry;
    }
    throw new Error("Model catalog was invalidated repeatedly during lookup; retry request.");
  }

  async listModels(
    directory: string,
    filter: { provider?: string; query?: string; freeOnly?: boolean; signal?: AbortSignal; forceHydrate?: boolean } = {},
  ): Promise<ModelInfo[]> {
    const { models } = await this.ensureCatalog(directory, filter.signal, Boolean(filter.forceHydrate));
    let out = models;
    if (filter.provider) {
      const p = filter.provider.toLowerCase();
      out = out.filter((m) => m.providerID.toLowerCase() === p);
    }
    if (filter.freeOnly) out = out.filter((m) => m.isFree);
    if (filter.query) {
      const q = filter.query.toLowerCase();
      out = out.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.providerID.toLowerCase().includes(q),
      );
    }
    // Sort free models first, then alphabetically
    return [...out].sort((a, b) => Number(b.isFree) - Number(a.isFree) || a.id.localeCompare(b.id));
  }

  private filterReady(available: ModelRef[], role: RoleId): ModelRef[] {
    // A06: Never immediately hammer rate-limited models when ALL configured candidates are in cooldown.
    const ready = available.filter((ref) => !this.cooldowns.isModelCoolingDown(ref.providerID, ref.modelID));
    if (ready.length > 0) return ready;
    const minWaitMs = Math.min(...available.map((r) => this.cooldowns.remainingMs(r.providerID, r.modelID)));
    const waitSecs = Math.max(1, Math.ceil(minWaitMs / 1000));
    throw new Error(
      `All configured models for role "${role}" are currently in rate-limit cooldown ([${available.map(formatModelRef).join(", ")}]); retry in ~${waitSecs}s.`,
    );
  }

  private describeFallback(primaryRef: ModelRef, selected: ModelRef, catalogMap: Map<string, ModelInfo>, incompatibleToolModels: string[]): string | undefined {
    const primaryKey = baseKey(primaryRef);
    if (primaryKey === baseKey(selected)) return undefined;
    const primaryStr = formatModelRef(primaryRef);
    const selectedStr = formatModelRef(selected);
    if (!catalogMap.has(primaryKey)) {
      return `Primary model "${primaryStr}" is not enabled in your OpenCode catalog; fell back to configured fallback "${selectedStr}".`;
    }
    if (incompatibleToolModels.includes(primaryKey)) {
      return `Primary model "${primaryStr}" does not support tool calls; fell back to configured fallback "${selectedStr}".`;
    }
    if (this.cooldowns.isModelCoolingDown(primaryRef.providerID, primaryRef.modelID)) {
      const scopeLabel = this.cooldowns.isCoolingDown(primaryRef.providerID)
        ? `Provider "${primaryRef.providerID}"`
        : `Model "${primaryKey}"`;
      return `${scopeLabel} is in rate-limit cooldown; fell back to configured fallback "${selectedStr}".`;
    }
    return undefined;
  }

  private async buildResolveContext(opts: ResolveModelChainOptions, forceHydrate = false): Promise<ResolveContext> {
    const roleCfg = getEffectiveRoleConfig(opts.config, opts.role);
    const configHint = opts.userConfigPath ?? "config.json";
    const warnings: string[] = [];
    const { refs: configuredRefs, primary: rolePrimaryRef, allowedBaseKeys } = buildConfiguredRefs(roleCfg);
    const explicitTrimmed = opts.explicitModel?.trim();
    const explicitRef = explicitTrimmed ? parseModelString(explicitTrimmed) : undefined;
    assertExplicitModelAllowed({ explicitRef, explicitTrimmed, allowedBaseKeys, configuredRefs, role: opts.role, configHint, allowAdHoc: opts.config.allowAdHocModelOverride });
    const { models, defaultModel } = await this.ensureCatalog(opts.directory, opts.signal, forceHydrate);
    const catalogMap = indexCatalog(models);
    const requestedRefs = buildRequestedRefs({
      explicitRef, rolePrimaryRef, configuredRefs, defaultModel, models,
      strictModelPolicy: opts.config.strictModelPolicy, strictExplicitModel: opts.strictExplicitModel, cooldowns: this.cooldowns,
    });
    const routerPreferredVariant = !explicitRef?.variant ? opts.preferredVariant?.trim() || undefined : undefined;
    return { configHint, warnings, explicitRef, rolePrimaryRef, models, catalogMap, primaryRef: explicitRef ?? rolePrimaryRef, requestedRefs, routerPreferredVariant };
  }

  async resolveModelChain(opts: ResolveModelChainOptions): Promise<ResolveModelChainResult> {
    let ctx = await this.buildResolveContext(opts, false);
    let resolved = resolveCandidates(ctx.requestedRefs, ctx.catalogMap, ctx.routerPreferredVariant, opts.role, ctx.warnings);
    // Auto-hydrate once when the cached/cold catalog is empty, lacks all candidates, or is missing the primary/role-primary provider.
    const needsHydrate = ctx.models.length === 0 || resolved.available.length === 0
      || (!ctx.catalogMap.has(baseKey(ctx.primaryRef)) && hasMissingConfiguredProvider([ctx.primaryRef], ctx.catalogMap))
      || (!ctx.catalogMap.has(baseKey(ctx.rolePrimaryRef)) && hasMissingConfiguredProvider([ctx.rolePrimaryRef], ctx.catalogMap));
    if (needsHydrate) {
      this.invalidate(opts.directory || undefined);
      ctx = await this.buildResolveContext(opts, true);
      resolved = resolveCandidates(ctx.requestedRefs, ctx.catalogMap, ctx.routerPreferredVariant, opts.role, ctx.warnings);
      const stillMissing = ctx.models.length === 0 || (resolved.available.length === 0 && hasMissingConfiguredProvider(ctx.requestedRefs, ctx.catalogMap));
      if (stillMissing && this.coldRetryDelayMs > 0) {
        await awaitWithSignal(new Promise<void>((r) => setTimeout(r, this.coldRetryDelayMs)), opts.signal);
        this.invalidate(opts.directory || undefined);
        ctx = await this.buildResolveContext(opts, true);
        resolved = resolveCandidates(ctx.requestedRefs, ctx.catalogMap, ctx.routerPreferredVariant, opts.role, ctx.warnings);
      }
    }
    assertCatalogUsable(ctx.models, opts.directory, ctx.explicitRef, ctx.catalogMap);
    assertExplicitFallbackNotBypassingPrimary({
      explicitRef: ctx.explicitRef, rolePrimaryRef: ctx.rolePrimaryRef, catalogMap: ctx.catalogMap,
      cooldowns: this.cooldowns, role: opts.role, allowAdHoc: opts.config.allowAdHocModelOverride,
    });
    assertAvailable(resolved.available, ctx.requestedRefs, resolved.incompatibleToolModels, opts.role, opts.config.strictModelPolicy, ctx.configHint);
    const ordered = this.filterReady(resolved.available, opts.role);
    const selected = ordered[0];
    const fallbackUsed = baseKey(ctx.primaryRef) !== baseKey(selected);
    const fallbackReason = fallbackUsed ? this.describeFallback(ctx.primaryRef, selected, ctx.catalogMap, resolved.incompatibleToolModels) : undefined;
    return { selected, candidates: ordered, fallbackUsed, fallbackReason, warnings: ctx.warnings };
  }
}
