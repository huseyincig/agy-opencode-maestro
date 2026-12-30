import { ApiError } from "../security/project.js";
import {
  OpenCodeGoQuotaRotator,
  type GoAccountStatusSummary,
  type GoUsageFetcher,
  type GoUsageWindow,
  type OpenCodeCredentialEntry,
} from "../../opencode/go-quota.js";
import { isSupportedV2Major, parseMajorVersion } from "../../opencode/process-helpers.js";
import {
  fetchServiceJson,
  probeVerifiedService,
  readVerifiedServiceRegistration,
  toSafeServiceRegistration,
  type ServiceFetch,
  type VerifiedServiceRegistration,
} from "./service.js";
import {
  StandaloneRunner,
  assertSafeSessionId,
  buildSessionDiffRoute,
  buildSessionMessageRoute,
  buildSessionRoute,
  buildSessionUsageRoute,
  type StandaloneRunnerOptions,
} from "./standalone.js";

export type NativeSource = "service" | "standalone" | "disk";

export interface NativeResult<T = unknown> {
  source: NativeSource;
  tier: 1 | 2 | 3;
  sessionId: string;
  data: T | null;
  degraded?: boolean;
  reason?: string;
}

export function safeRatio(numerator: unknown, denominator: unknown): number | null {
  if (typeof numerator !== "number" || typeof denominator !== "number") return null;
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
  if (denominator <= 0) return null;
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}

export interface ContextUsageProjection {
  sessionId: string;
  source: NativeSource;
  tier: 1 | 2 | 3;
  windowLimit: number | null;
  windowUsed: number | null;
  usageRatio: number | null;
  tokens: {
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
  };
  degraded?: boolean;
  reason?: string;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function unwrapNativePayload(payload: unknown): unknown {
  const rec = asRecord(payload);
  if (rec && "data" in rec && Object.keys(rec).every((k) => k === "data" || k === "location" || k === "meta")) {
    return rec.data;
  }
  return payload;
}

export function normalizeContextUsage(rawInput: unknown, sessionId: string, source: NativeSource, tier: 1 | 2 | 3): ContextUsageProjection {
  const raw = asRecord(unwrapNativePayload(rawInput)) ?? {};
  const windowRec = asRecord(raw.window) ?? {};
  const tokensRec = asRecord(raw.tokens) ?? {};
  const limit =
    finiteNumber(windowRec.limit) ?? finiteNumber(raw.limit) ?? finiteNumber(raw.contextLimit) ?? finiteNumber(windowRec.contextLimit);
  const input = finiteNumber(tokensRec.input) ?? finiteNumber(windowRec.input);
  const cacheRead = finiteNumber(tokensRec.cacheRead) ?? finiteNumber(windowRec.cacheRead);
  let used =
    finiteNumber(windowRec.used) ??
    finiteNumber(windowRec.tokens) ??
    finiteNumber(raw.used) ??
    finiteNumber(windowRec.total);
  if (used === null && input !== null && cacheRead !== null) used = input + cacheRead;
  if (used === null && input !== null) used = input;
  return {
    sessionId,
    source,
    tier,
    windowLimit: limit,
    windowUsed: used,
    usageRatio: safeRatio(used, limit),
    tokens: {
      input,
      output: finiteNumber(tokensRec.output) ?? finiteNumber(windowRec.output),
      cacheRead,
      cacheWrite: finiteNumber(tokensRec.cacheWrite) ?? finiteNumber(windowRec.cacheWrite),
    },
  };
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

interface Tier1Access {
  registration: VerifiedServiceRegistration;
  sendCredentials: boolean;
  usable: boolean;
}

export type GoUsageFetchFn = GoUsageFetcher;

export interface NativeResolverOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  homedir?: string;
  fetchFn?: ServiceFetch;
  verifyProcess?: (pid: number, startId?: string) => boolean;
  standalone?: StandaloneRunner;
  standaloneOptions?: Omit<StandaloneRunnerOptions, "dataDir">;
  goUsageFetch?: GoUsageFetchFn;
  tier1Enabled?: boolean;
  tier2Enabled?: boolean;
  cacheMaxEntries?: number;
  cacheTtlMs?: number;
  tier1ProbeTtlMs?: number;
  now?: () => number;
}

export interface NativeCapabilities {
  readOnly: true;
  resolvedTier: 1 | 2 | 3;
  source: NativeSource;
  tiers: {
    tier1: { available: boolean; status: string; registration: ReturnType<typeof toSafeServiceRegistration> };
    tier2: { available: boolean; binaryPresent: boolean; breaker: string };
    tier3: { available: true };
  };
  experimental: { contextUsage: boolean };
}

export class NativeSessionResolver {
  readonly #dataDir: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform?: string;
  readonly #homedir?: string;
  readonly #fetchFn?: ServiceFetch;
  readonly #verifyProcess?: (pid: number, startId?: string) => boolean;
  readonly #standalone: StandaloneRunner | null;
  readonly #goUsageFetch?: GoUsageFetchFn;
  readonly #tier1Enabled: boolean;
  readonly #tier2Enabled: boolean;
  readonly #cacheMax: number;
  readonly #cacheTtlMs: number;
  readonly #probeTtlMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheEntry>();
  #tier1Cache: { access: Tier1Access | null; probedAt: number } | null = null;

  constructor(opts: NativeResolverOptions) {
    if (!opts.dataDir) throw new ApiError("validation", "dataDir is required");
    this.#dataDir = opts.dataDir;
    this.#env = opts.env ?? process.env;
    this.#platform = opts.platform;
    this.#homedir = opts.homedir;
    this.#fetchFn = opts.fetchFn;
    this.#verifyProcess = opts.verifyProcess;
    this.#goUsageFetch = opts.goUsageFetch;
    this.#tier1Enabled = opts.tier1Enabled ?? true;
    this.#tier2Enabled = opts.tier2Enabled ?? true;
    this.#cacheMax = Math.max(1, opts.cacheMaxEntries ?? 200);
    this.#cacheTtlMs = Math.max(1, opts.cacheTtlMs ?? 15_000);
    this.#probeTtlMs = Math.max(1, opts.tier1ProbeTtlMs ?? 30_000);
    this.#now = opts.now ?? (() => Date.now());
    this.#standalone = !this.#tier2Enabled
      ? null
      : (opts.standalone ?? new StandaloneRunner({ dataDir: opts.dataDir, env: this.#env, ...(opts.standaloneOptions ?? {}) }));
  }

  clearCache(): void {
    this.#cache.clear();
    this.#tier1Cache = null;
  }

  #cacheGet(key: string): unknown | undefined {
    const entry = this.#cache.get(key);
    if (!entry) return undefined;
    if (this.#now() > entry.expiresAt) {
      this.#cache.delete(key);
      return undefined;
    }
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    return entry.value;
  }

  #cacheSet(key: string, value: unknown, ttlMs = this.#cacheTtlMs): void {
    this.#cache.delete(key);
    this.#cache.set(key, { value, expiresAt: this.#now() + ttlMs });
    while (this.#cache.size > this.#cacheMax) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  async #tier1Access(force = false): Promise<Tier1Access | null> {
    if (!this.#tier1Enabled) return null;
    if (!force && this.#tier1Cache && this.#now() - this.#tier1Cache.probedAt <= this.#probeTtlMs) {
      return this.#tier1Cache.access;
    }
    const read = readVerifiedServiceRegistration({
      env: this.#env,
      platform: this.#platform,
      homedir: this.#homedir,
    });
    let access: Tier1Access | null = null;
    if (read.status === "verified" && read.registration) {
      const probe = await probeVerifiedService(read.registration, {
        fetchFn: this.#fetchFn,
        verifyProcess: this.#verifyProcess,
        platform: this.#platform,
      });
      if (probe.usable) {
        access = { registration: read.registration, sendCredentials: probe.sendCredentials, usable: true };
      }
    }
    this.#tier1Cache = { access, probedAt: this.#now() };
    return access;
  }

  async #tryTier1(route: string): Promise<{ ok: true; data: unknown } | { ok: false }> {
    try {
      const access = await this.#tier1Access();
      if (!access) return { ok: false };
      const payload = await fetchServiceJson(access.registration, route, {
        fetchFn: this.#fetchFn,
        sendCredentials: access.sendCredentials,
      });
      return { ok: true, data: unwrapNativePayload(payload) };
    } catch {
      this.#tier1Cache = null;
      return { ok: false };
    }
  }

  async #tryTier2(route: string): Promise<{ ok: true; data: unknown } | { ok: false }> {
    if (!this.#standalone) return { ok: false };
    try {
      const payload = await this.#standalone.run(route);
      return { ok: true, data: unwrapNativePayload(payload) };
    } catch {
      return { ok: false };
    }
  }

  async #resolve(sessionId: string, route: string, cacheKey: string): Promise<NativeResult> {
    const cached = this.#cacheGet(cacheKey);
    if (cached !== undefined) return cached as NativeResult;
    const tier1 = await this.#tryTier1(route);
    if (tier1.ok) {
      const result: NativeResult = { source: "service", tier: 1, sessionId, data: tier1.data };
      this.#cacheSet(cacheKey, result);
      return result;
    }
    const tier2 = await this.#tryTier2(route);
    if (tier2.ok) {
      const result: NativeResult = { source: "standalone", tier: 2, sessionId, data: tier2.data };
      this.#cacheSet(cacheKey, result);
      return result;
    }
    return { source: "disk", tier: 3, sessionId, data: null, degraded: true, reason: "native_unavailable" };
  }

  async getCapabilities(): Promise<NativeCapabilities> {
    const access = this.#tier1Enabled ? await this.#tier1Access() : null;
    const read = this.#tier1Enabled
      ? readVerifiedServiceRegistration({ env: this.#env, platform: this.#platform, homedir: this.#homedir })
      : null;
    const binaryPresent = this.#standalone ? this.#standalone.hasBinary() : false;
    const tier2Available = binaryPresent && this.#standalone !== null && this.#standalone.getBreakerState().state !== "open";
    const tier1Available = access !== null;
    const resolvedTier: 1 | 2 | 3 = tier1Available ? 1 : tier2Available ? 2 : 3;
    return {
      readOnly: true,
      resolvedTier,
      source: resolvedTier === 1 ? "service" : resolvedTier === 2 ? "standalone" : "disk",
      tiers: {
        tier1: {
          available: tier1Available,
          status: read?.status ?? "unavailable",
          registration: toSafeServiceRegistration(read?.registration ?? null),
        },
        tier2: {
          available: tier2Available,
          binaryPresent,
          breaker: this.#standalone ? this.#standalone.getBreakerState().state : "closed",
        },
        tier3: { available: true },
      },
      experimental: { contextUsage: resolvedTier !== 3 },
    };
  }

  async getSessionInfo(sessionId: string): Promise<NativeResult> {
    const id = assertSafeSessionId(sessionId);
    return this.#resolve(id, buildSessionRoute(id), `info:${id}`);
  }

  async getSessionMessages(
    sessionId: string,
    opts: { limit?: number; order?: "asc" | "desc"; cursor?: string } = {},
  ): Promise<NativeResult> {
    const id = assertSafeSessionId(sessionId);
    const route = buildSessionMessageRoute(id, opts);
    const key = `messages:${id}:${opts.limit ?? ""}:${opts.order ?? ""}:${opts.cursor ?? ""}`;
    return this.#resolve(id, route, key);
  }

  async getSessionDiff(sessionId: string): Promise<NativeResult> {
    const id = assertSafeSessionId(sessionId);
    return this.#resolve(id, buildSessionDiffRoute(id), `diff:${id}`);
  }

  async getSessionContextUsage(sessionId: string): Promise<ContextUsageProjection> {
    const id = assertSafeSessionId(sessionId);
    const result = await this.#resolve(id, buildSessionUsageRoute(id), `usage:${id}`);
    if (result.data === null) {
      return {
        sessionId: id,
        source: result.source,
        tier: result.tier,
        windowLimit: null,
        windowUsed: null,
        usageRatio: null,
        tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
        degraded: true,
        reason: result.reason ?? "native_unavailable",
      };
    }
    return normalizeContextUsage(result.data, id, result.source, result.tier);
  }

  async probeHealth(): Promise<{ version: string | null; v2Compatible: boolean | null; source: NativeSource }> {
    const t1 = await this.#tryTier1("/api/info");
    const t2 = t1.ok ? null : await this.#tryTier2("/api/info");
    const raw = t1.ok ? t1.data : t2?.ok ? t2.data : null;
    const source: NativeSource = t1.ok ? "service" : t2?.ok ? "standalone" : "disk";
    const rec = asRecord(raw);
    const version = typeof rec?.version === "string" && rec.version.trim().length > 0 ? rec.version.trim() : null;
    const v2Compatible = version !== null ? isSupportedV2Major(parseMajorVersion(version).major) : null;
    return { version, v2Compatible, source };
  }

  async listModels(): Promise<unknown[]> {
    const t1 = await this.#tryTier1("/api/model");
    if (t1.ok && Array.isArray(t1.data)) {
      if (t1.data.length > 0) return t1.data;
      // Cold OpenCode services return [] from /api/model until /api/provider hydrates the catalog.
      await this.#tryTier1("/api/provider");
      const hydrated = await this.#tryTier1("/api/model");
      if (hydrated.ok && Array.isArray(hydrated.data) && hydrated.data.length > 0) return hydrated.data;
    }
    const t2 = await this.#tryTier2("/api/model");
    return t2.ok && Array.isArray(t2.data) ? t2.data : [];
  }

  async listAgents(): Promise<unknown[]> {
    const t1 = await this.#tryTier1("/api/agent");
    if (t1.ok && Array.isArray(t1.data)) return t1.data;
    const t2 = await this.#tryTier2("/api/agent");
    return t2.ok && Array.isArray(t2.data) ? t2.data : [];
  }

  async getGoAccountsSummary(): Promise<GoAccountStatusSummary[]> {
    const cacheKey = "go-accounts-summary";
    const cached = this.#cacheGet(cacheKey);
    if (cached !== undefined) return cached as GoAccountStatusSummary[];
    const tier1 = await this.#tryTier1("/api/credential");
    // No Tier-2 fallback: the standalone runner bans /api/credential.
    const raw = tier1.ok ? tier1.data : null;
    if (!Array.isArray(raw) || raw.length === 0) {
      this.#cacheSet(cacheKey, [], 60_000);
      return [];
    }
    try {
      const rotator = new OpenCodeGoQuotaRotator({ fetchUsage: this.#goUsageFetch });
      const summary = await rotator.getAccountsSummary({
        listCredentials: async () => raw as OpenCodeCredentialEntry[],
      });
      const safe = summary.map(toSafeGoSummary);
      this.#cacheSet(cacheKey, safe, 60_000);
      return safe;
    } catch {
      return [];
    }
  }
}

function safeWindow(raw: unknown): GoUsageWindow | undefined {
  const rec = asRecord(raw);
  if (!rec || typeof rec.status !== "string") return undefined;
  if (typeof rec.percent !== "number" || !Number.isFinite(rec.percent)) return undefined;
  return {
    status: rec.status.slice(0, 32),
    percent: rec.percent,
    resetsAt: typeof rec.resetsAt === "string" && rec.resetsAt ? rec.resetsAt.slice(0, 64) : null,
  };
}

/** Projects the rotator summary onto strictly display-safe metadata (never credential material). */
function toSafeGoSummary(raw: GoAccountStatusSummary): GoAccountStatusSummary {
  const rolling = safeWindow(raw.rolling);
  const weekly = safeWindow(raw.weekly);
  const monthly = safeWindow(raw.monthly);
  return {
    id: String(raw.id ?? ""),
    label: String(raw.label ?? "").slice(0, 64),
    active: raw.active === true,
    healthy: raw.healthy === true,
    bottleneckPercent: finiteNumber(raw.bottleneckPercent),
    ...(rolling ? { rolling } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(typeof raw.rateLimitedUntil === "string" && raw.rateLimitedUntil
      ? { rateLimitedUntil: raw.rateLimitedUntil.slice(0, 64) }
      : {}),
  };
}

export function createNativeSessionResolver(opts: NativeResolverOptions): NativeSessionResolver {
  return new NativeSessionResolver(opts);
}
