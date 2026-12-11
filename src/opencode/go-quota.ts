import { redactText } from "../security.js";
import type { OpenCodeClient } from "./client.js";
import {
  awaitWithCallerSignal,
  computeBottleneckPercent,
  defaultFetchGoUsage,
  extractApiKey,
  getDepletedResetTimestamp,
  hashCredentialKey,
  isAccountHealthy,
  isExplicitGoQuotaError,
  selectBestHealthyAccount,
  verifyAndActivateGoCredential,
} from "./go-quota-helpers.js";

export {
  computeBottleneckPercent,
  getDepletedResetTimestamp,
  isAccountHealthy,
  isExplicitGoQuotaError,
  isWindowDepleted,
  OPENCODE_GO_USAGE_URL,
  parseGoUsagePayload,
  selectBestHealthyAccount,
} from "./go-quota-helpers.js";

export interface OpenCodeCredentialEntry {
  id: string;
  integrationID: string;
  label: string;
  active: boolean;
  value?: { type?: string; key?: string; apiKey?: string };
}

export interface GoUsageWindow {
  status: "ok" | "rate-limited" | string;
  percent: number;
  resetsAt: string | null;
}

export interface GoAccountUsage {
  rolling: GoUsageWindow;
  weekly: GoUsageWindow;
  monthly: GoUsageWindow;
}

export interface GoAccountStatusSummary {
  id: string;
  label: string;
  active: boolean;
  healthy: boolean;
  bottleneckPercent: number | null;
  rolling?: GoUsageWindow;
  weekly?: GoUsageWindow;
  monthly?: GoUsageWindow;
  rateLimitedUntil?: string;
  error?: string;
}

export interface GoRotationDecision {
  action: "retry_same_model" | "model_fallback" | "all_exhausted";
  rotated: boolean;
  alreadyRotated?: boolean;
  unverifiedCandidates?: boolean;
  fromLabel?: string;
  toLabel?: string;
  bottleneckPercent?: number;
  earliestResetAt?: string;
  reason: string;
}

interface UsageCacheEntry {
  usage: GoAccountUsage;
  fetchedAt: number;
  keyHash?: string;
  lockedUntilMs?: number;
  synthetic?: boolean;
}

interface RotationCandidate { id: string; label: string; usage: GoAccountUsage }
type QuotaErrorInfo = ReturnType<typeof isExplicitGoQuotaError>;
export type GoUsageFetcher = (apiKey: string, signal?: AbortSignal) => Promise<GoAccountUsage>;

export class OpenCodeGoQuotaRotator {
  private readonly dataDir?: string;
  private readonly fetchUsage: GoUsageFetcher;
  private readonly now: () => number;
  private readonly healthyTtlMs: number;
  private readonly probeCooldownMs: number;
  private readonly rotationTimeoutMs: number;
  private readonly usageCache = new Map<string, UsageCacheEntry>();
  private readonly lastProbeAt = new Map<string, number>();
  private readonly cacheGeneration = new Map<string, number>();
  private inFlightRotation: { promise: Promise<GoRotationDecision>; explicit: boolean } | null = null;
  private lastRotation: { at: number; toId: string; toLabel: string; bottleneckPercent: number } | null = null;

  private bumpGeneration(credId: string): number {
    const next = (this.cacheGeneration.get(credId) ?? 0) + 1;
    this.cacheGeneration.set(credId, next);
    return next;
  }

  constructor(opts: {
    dataDir?: string; fetchUsage?: GoUsageFetcher; now?: () => number;
    healthyTtlMs?: number; probeCooldownMs?: number; rotationTimeoutMs?: number;
  } = {}) {
    this.dataDir = opts.dataDir;
    this.fetchUsage = opts.fetchUsage ?? defaultFetchGoUsage;
    this.now = opts.now ?? (() => Date.now());
    this.healthyTtlMs = opts.healthyTtlMs ?? 5 * 60_000;
    this.probeCooldownMs = opts.probeCooldownMs ?? 30_000;
    this.rotationTimeoutMs = opts.rotationTimeoutMs ?? 30_000;
  }

  private isLocked(credId: string, nowMs: number): number | null {
    const entry = this.usageCache.get(credId);
    if (!entry?.lockedUntilMs) return null;
    if (nowMs >= entry.lockedUntilMs) {
      entry.lockedUntilMs = undefined;
      return null;
    }
    return entry.lockedUntilMs;
  }

  private async getUsageForCredential(
    cred: OpenCodeCredentialEntry,
    opts: { forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<GoAccountUsage | null> {
    const apiKey = extractApiKey(cred);
    if (!apiKey) return null;
    const keyHash = hashCredentialKey(apiKey);
    const nowMs = this.now();
    let cached = this.usageCache.get(cred.id);
    // N41: Invalidate cached usage/lock if the credential's secret material changed under the same ID.
    if (cached && cached.keyHash && cached.keyHash !== keyHash) {
      this.usageCache.delete(cred.id);
      this.lastProbeAt.delete(cred.id);
      this.bumpGeneration(cred.id);
      cached = undefined;
    }
    const lockExpired = Boolean(cached?.lockedUntilMs && nowMs >= cached.lockedUntilMs);
    if (!opts.forceRefresh && cached?.lockedUntilMs && nowMs < cached.lockedUntilMs) {
      return cached.usage;
    }
    // N40: Refresh depleted cached entries immediately once their observed reset/lock expires.
    if (!opts.forceRefresh && cached && !cached.synthetic && !lockExpired) {
      if (nowMs - cached.fetchedAt < this.healthyTtlMs) return cached.usage;
      const lastProbe = this.lastProbeAt.get(cred.id) ?? 0;
      if (nowMs - lastProbe < this.probeCooldownMs) return cached.usage;
    }
    const startGen = this.cacheGeneration.get(cred.id) ?? 0;
    this.lastProbeAt.set(cred.id, nowMs);
    const usage = await this.fetchUsage(apiKey, opts.signal);
    const resetTs = getDepletedResetTimestamp(usage, nowMs);
    // N45: Never let an older in-flight usage probe overwrite a newer explicit quota lock.
    if ((this.cacheGeneration.get(cred.id) ?? 0) === startGen) {
      this.usageCache.set(cred.id, {
        usage,
        fetchedAt: nowMs,
        keyHash,
        ...(resetTs ? { lockedUntilMs: resetTs } : {}),
      });
    }
    return usage;
  }

  private async listGoCredentials(
    client: Pick<OpenCodeClient, "listCredentials">,
    signal?: AbortSignal,
  ): Promise<OpenCodeCredentialEntry[]> {
    if (typeof client.listCredentials !== "function") return [];
    const all = await client.listCredentials(signal);
    return all.filter((c) => c.integrationID === "opencode" && Boolean(extractApiKey(c)));
  }

  async handleRateLimitError(
    client: Pick<OpenCodeClient, "listCredentials" | "activateCredential">,
    err: unknown,
    signal?: AbortSignal,
  ): Promise<GoRotationDecision> {
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
    const explicitInfo = isExplicitGoQuotaError(err);
    for (let attempt = 0; attempt < 4; attempt++) {
      let inflight = this.inFlightRotation;
      if (!inflight) {
        // F23: the shared probe must survive any single caller's cancellation, so it runs on an internal timeout signal.
        const sharedSignal = AbortSignal.timeout(this.rotationTimeoutMs);
        const run = this.performRateLimitCheckAndRotate(client, err, sharedSignal).finally(() => {
          if (this.inFlightRotation?.promise === run) this.inFlightRotation = null;
        });
        inflight = { promise: run, explicit: explicitInfo.explicit };
        this.inFlightRotation = inflight;
      }
      const joinedGenericProbe = !inflight.explicit;
      const decision = await awaitWithCallerSignal(inflight.promise, signal);
      if (explicitInfo.explicit && joinedGenericProbe && decision.action === "model_fallback" && attempt < 3) {
        // F23: a generic 429 probe cannot answer for this caller's explicit provider.go-limit error;
        // retry until an explicit probe runs (bounded so concurrent generic probes cannot spin forever).
        continue;
      }
      return decision;
    }
    return { action: "model_fallback", rotated: false, reason: "Go quota recheck exhausted." };
  }

  private async performRateLimitCheckAndRotate(
    client: Pick<OpenCodeClient, "listCredentials" | "activateCredential">,
    err: unknown,
    signal?: AbortSignal,
  ): Promise<GoRotationDecision> {
    if (typeof client.listCredentials !== "function" || typeof client.activateCredential !== "function") {
      return { action: "model_fallback", rotated: false, reason: "OpenCode client does not expose credential API." };
    }

    const nowMs = this.now();
    let creds: OpenCodeCredentialEntry[];
    try {
      creds = await this.listGoCredentials(client, signal);
    } catch {
      return { action: "model_fallback", rotated: false, reason: "Failed to read OpenCode credentials." };
    }
    if (creds.length < 2) {
      return { action: "model_fallback", rotated: false, reason: "Fewer than 2 OpenCode Go accounts configured." };
    }

    // N42: Require a unique active credential; never guess creds[0] when inventory is ambiguous.
    const activeCreds = creds.filter((c) => c.active);
    if (activeCreds.length !== 1) {
      return {
        action: "model_fallback",
        rotated: false,
        reason: `Ambiguous OpenCode Go active credential inventory (${activeCreds.length} active out of ${creds.length}); preserving credentials.`,
      };
    }
    const active = activeCreds[0];
    const explicitInfo = isExplicitGoQuotaError(err);
    const recent = await this.recentRotationDecision(active, nowMs, explicitInfo, signal);
    if (recent) return recent;

    const usageResult = await this.fetchActiveUsage(active, explicitInfo, signal);
    if (usageResult.decision) return usageResult.decision;

    const healthyDecision = this.healthyQuotaDecision(active, usageResult.usage, explicitInfo);
    if (healthyDecision) return healthyDecision;

    const lockUntil = this.lockDepletedAccount(active, usageResult.usage, explicitInfo, nowMs);
    const resetTimestamps: number[] = [lockUntil];
    const { candidates, unverifiedCount } = await this.collectCandidateAccounts(creds, active, nowMs, signal, resetTimestamps);
    return this.activateBestCandidate(client, active, candidates, resetTimestamps, creds.length, unverifiedCount, signal);
  }

  private async recentRotationDecision(
    active: OpenCodeCredentialEntry,
    nowMs: number,
    explicitInfo: QuotaErrorInfo,
    signal?: AbortSignal,
  ): Promise<GoRotationDecision | null> {
    if (!this.lastRotation || this.lastRotation.toId !== active.id || nowMs - this.lastRotation.at >= 5_000) {
      return null;
    }
    // N43: Revalidate newly activated account on explicit quota errors so fresh depletion rotates
    // while stale concurrent errors from the old account still coalesce onto the healthy new account.
    if (explicitInfo.explicit) {
      try {
        const live = await this.getUsageForCredential(active, { forceRefresh: true, signal });
        if (live && !isAccountHealthy(live)) return null;
      } catch {
        // Unverifiable during coalescing window -> keep recent rotation reuse.
      }
    }
    return {
      action: "retry_same_model",
      rotated: false,
      alreadyRotated: true,
      toLabel: active.label,
      bottleneckPercent: this.lastRotation.bottleneckPercent,
      reason: `Another worker already rotated to "${active.label}".`,
    };
  }

  private async fetchActiveUsage(
    active: OpenCodeCredentialEntry,
    explicitInfo: QuotaErrorInfo,
    signal?: AbortSignal,
  ): Promise<{ usage: GoAccountUsage | null; decision?: GoRotationDecision }> {
    try {
      return { usage: await this.getUsageForCredential(active, { forceRefresh: true, signal }) };
    } catch {
      if (explicitInfo.explicit) return { usage: null };
      return {
        usage: null,
        decision: {
          action: "model_fallback",
          rotated: false,
          reason: "OpenCode Go usage API unreachable during generic 429 verification; preserving active account.",
        },
      };
    }
  }

  private healthyQuotaDecision(
    active: OpenCodeCredentialEntry,
    activeUsage: GoAccountUsage | null,
    explicitInfo: QuotaErrorInfo,
  ): GoRotationDecision | null {
    // Zero false-positive discriminator: generic 429 with healthy active account quota is upstream model saturation (e.g. DeepSeek burst), NOT account quota exhaustion!
    if (explicitInfo.explicit || !activeUsage || !isAccountHealthy(activeUsage)) return null;
    return {
      action: "model_fallback",
      rotated: false,
      reason: `Active account "${active.label}" quota is healthy (bottleneck ${computeBottleneckPercent(activeUsage)}%); treating 429 as model-level saturation.`,
    };
  }

  private lockDepletedAccount(
    active: OpenCodeCredentialEntry,
    activeUsage: GoAccountUsage | null,
    explicitInfo: QuotaErrorInfo,
    nowMs: number,
  ): number {
    // Account quota exhaustion confirmed! Lock depleted account until its reset timestamp so it is not probed again until reset.
    const lockUntil =
      (activeUsage ? getDepletedResetTimestamp(activeUsage, nowMs) : null) ??
      (explicitInfo.retryAfterMs ? nowMs + explicitInfo.retryAfterMs : nowMs + 15 * 60_000);
    const apiKey = extractApiKey(active);
    const keyHash = apiKey ? hashCredentialKey(apiKey) : undefined;
    // N45: Bump per-credential generation before committing the lock so in-flight summary probes cannot erase it.
    this.bumpGeneration(active.id);
    const existingEntry = this.usageCache.get(active.id);
    if (existingEntry && (!keyHash || !existingEntry.keyHash || existingEntry.keyHash === keyHash)) {
      existingEntry.lockedUntilMs = lockUntil;
      if (keyHash) existingEntry.keyHash = keyHash;
    } else if (activeUsage) {
      this.usageCache.set(active.id, { usage: activeUsage, fetchedAt: nowMs, keyHash, lockedUntilMs: lockUntil });
    } else {
      const resetIso = new Date(lockUntil).toISOString();
      this.usageCache.set(active.id, {
        usage: {
          rolling: { status: "rate-limited", percent: 100, resetsAt: resetIso },
          weekly: { status: "ok", percent: 0, resetsAt: null },
          monthly: { status: "ok", percent: 0, resetsAt: null },
        },
        fetchedAt: nowMs,
        keyHash,
        lockedUntilMs: lockUntil,
        synthetic: true,
      });
    }
    return lockUntil;
  }

  private async collectCandidateAccounts(
    creds: OpenCodeCredentialEntry[],
    active: OpenCodeCredentialEntry,
    nowMs: number,
    signal: AbortSignal | undefined,
    resetTimestamps: number[],
  ): Promise<{ candidates: RotationCandidate[]; unverifiedCount: number }> {
    // Evaluate other non-locked credentials using TTL-cached usage and pick earliest monthly/weekly reset first, then lowest bottleneck.
    const candidates: RotationCandidate[] = [];
    let unverifiedCount = 0;
    for (const cred of creds) {
      if (cred.id === active.id) continue;
      const lockedTs = this.isLocked(cred.id, nowMs);
      if (lockedTs) {
        resetTimestamps.push(lockedTs);
        continue;
      }
      const probe = await this.probeCandidate(cred, nowMs, signal);
      if (probe.usage) {
        candidates.push({ id: cred.id, label: cred.label, usage: probe.usage });
      } else {
        if (probe.unverified) unverifiedCount++;
        if (probe.resetTs) resetTimestamps.push(probe.resetTs);
      }
    }
    return { candidates, unverifiedCount };
  }

  private async probeCandidate(
    cred: OpenCodeCredentialEntry,
    nowMs: number,
    signal?: AbortSignal,
  ): Promise<{ usage: GoAccountUsage | null; resetTs: number | null; unverified: boolean }> {
    try {
      const usage = await this.getUsageForCredential(cred, { forceRefresh: false, signal });
      if (!usage) return { usage: null, resetTs: null, unverified: true };
      if (isAccountHealthy(usage)) return { usage, resetTs: null, unverified: false };
      return { usage: null, resetTs: getDepletedResetTimestamp(usage, nowMs), unverified: false };
    } catch {
      // skip unreachable candidate without mutating its state
      return { usage: null, resetTs: null, unverified: true };
    }
  }

  private async activateBestCandidate(
    client: Pick<OpenCodeClient, "listCredentials" | "activateCredential">,
    active: OpenCodeCredentialEntry, candidates: RotationCandidate[], resetTimestamps: number[],
    credentialCount: number, unverifiedCount: number, signal?: AbortSignal,
  ): Promise<GoRotationDecision> {
    const best = selectBestHealthyAccount(candidates);
    if (!best) {
      if (unverifiedCount > 0) {
        return {
          action: "model_fallback", rotated: false, unverifiedCandidates: true, fromLabel: active.label,
          reason: `Active OpenCode Go account "${active.label}" is quota-depleted, but usage for ${unverifiedCount} other account(s) could not be verified; not claiming all accounts are exhausted.`,
        };
      }
      const earliest = resetTimestamps.length > 0 ? new Date(Math.min(...resetTimestamps)).toISOString() : undefined;
      return {
        action: "all_exhausted", rotated: false, fromLabel: active.label, earliestResetAt: earliest,
        reason: earliest
          ? `All ${credentialCount} OpenCode Go accounts are quota-exhausted (earliest reset: ${earliest}).`
          : `All ${credentialCount} OpenCode Go accounts are quota-exhausted.`,
      };
    }
    try {
      const outcome = await verifyAndActivateGoCredential({
        dataDir: this.dataDir,
        listGoCredentials: () => this.listGoCredentials(client, signal),
        activateCredential: (id) => client.activateCredential(id, signal),
        expectedActiveId: active.id, bestId: best.id,
      });
      if (outcome.status === "already_changed") {
        return {
          action: "retry_same_model", rotated: false, alreadyRotated: true, toLabel: outcome.current.label,
          reason: `Active OpenCode Go account already changed to "${outcome.current.label}" during rotation check.`,
        };
      }
      if (outcome.status === "deferred") {
        return {
          action: "model_fallback", rotated: false, fromLabel: active.label,
          reason: outcome.reason,
        };
      }
    } catch (actErr) {
      return {
        action: "model_fallback", rotated: false, fromLabel: active.label,
        reason: `Failed to activate OpenCode Go account "${best.label}" (${redactText((actErr as Error).message)}); falling back to next model.`,
      };
    }
    const bottleneck = computeBottleneckPercent(best.usage);
    const resetNote = best.usage.monthly.resetsAt ? `, monthly resets ${best.usage.monthly.resetsAt}` : "";
    this.lastRotation = { at: this.now(), toId: best.id, toLabel: best.label, bottleneckPercent: bottleneck };
    return {
      action: "retry_same_model", rotated: true, fromLabel: active.label, toLabel: best.label, bottleneckPercent: bottleneck,
      reason: `Rotated OpenCode Go account "${active.label}" -> "${best.label}" (bottleneck ${bottleneck}%${resetNote}).`,
    };
  }

  async getAccountsSummary(
    client: Pick<OpenCodeClient, "listCredentials">,
    signal?: AbortSignal,
  ): Promise<GoAccountStatusSummary[]> {
    const creds = await this.listGoCredentials(client, signal).catch(() => [] as OpenCodeCredentialEntry[]);
    if (creds.length === 0) return [];
    const nowMs = this.now();
    const out: GoAccountStatusSummary[] = [];
    for (const cred of creds) {
      out.push(await this.summarizeAccount(cred, nowMs, signal));
    }
    return out;
  }

  private async summarizeAccount(
    cred: OpenCodeCredentialEntry,
    nowMs: number,
    signal?: AbortSignal,
  ): Promise<GoAccountStatusSummary> {
    try {
      const usage = await this.getUsageForCredential(cred, { forceRefresh: false, signal });
      if (!usage) {
        return { id: cred.id, label: cred.label, active: cred.active, healthy: false, bottleneckPercent: null };
      }
      const observed = !this.usageCache.get(cred.id)?.synthetic;
      const lockTs = this.isLocked(cred.id, nowMs) ?? getDepletedResetTimestamp(usage, nowMs);
      const locked = lockTs != null && lockTs > nowMs;
      return {
        id: cred.id,
        label: cred.label,
        active: cred.active,
        healthy: !locked && isAccountHealthy(usage),
        bottleneckPercent: observed ? computeBottleneckPercent(usage) : null,
        ...(observed ? { rolling: usage.rolling, weekly: usage.weekly, monthly: usage.monthly } : {}),
        ...(locked && lockTs ? { rateLimitedUntil: new Date(lockTs).toISOString() } : {}),
      };
    } catch (err) {
      return { id: cred.id, label: cred.label, active: cred.active, healthy: false, bottleneckPercent: null, error: (err as Error).message };
    }
  }
}
