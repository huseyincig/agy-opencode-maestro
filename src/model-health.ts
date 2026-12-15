import type { EffectiveRoleConfig } from "./config.js";
import type { GoAccountStatusSummary, GoAccountUsage } from "./opencode/go-quota.js";
import { selectBestHealthyAccount } from "./opencode/go-quota-helpers.js";
import { parseModelString } from "./security.js";
import type { ModelInfo, ModelRef } from "./types.js";

export interface RoleModelHealthSummary {
  status: "ok" | "fallback_only" | "cooling_down" | "unavailable";
  primaryAvailable: boolean;
  availableFallbacks: string[];
  coolingDownModels?: string[];
  toolIncapableModels?: string[];
  modalityWarnings?: string[];
}

export class ProviderCooldownTracker {
  private readonly providerUntil = new Map<string, number>();
  private readonly modelUntil = new Map<string, number>();

  markCooldown(providerID: string, durationMs = 45_000): void {
    this.providerUntil.set(providerID, Date.now() + Math.max(1000, durationMs));
  }

  markModelCooldown(providerID: string, modelID: string, durationMs = 45_000): void {
    this.modelUntil.set(`${providerID}/${modelID}`, Date.now() + Math.max(1000, durationMs));
  }

  isCoolingDown(providerID: string): boolean {
    const exp = this.providerUntil.get(providerID);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.providerUntil.delete(providerID);
      return false;
    }
    return true;
  }

  isModelCoolingDown(providerID: string, modelID: string): boolean {
    if (this.isCoolingDown(providerID)) return true;
    const key = `${providerID}/${modelID}`;
    const exp = this.modelUntil.get(key);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.modelUntil.delete(key);
      return false;
    }
    return true;
  }

  remainingMs(providerID: string, modelID?: string): number {
    const now = Date.now();
    let best = 0;
    const pExp = this.providerUntil.get(providerID);
    if (pExp) {
      if (now >= pExp) this.providerUntil.delete(providerID);
      else best = Math.max(best, pExp - now);
    }
    if (modelID) {
      const key = `${providerID}/${modelID}`;
      const mExp = this.modelUntil.get(key);
      if (mExp) {
        if (now >= mExp) this.modelUntil.delete(key);
        else best = Math.max(best, mExp - now);
      }
    }
    return best;
  }

  /** Clear one model scoped cooldown, or ALL cooldowns (provider-wide + every model) for the provider. */
  clear(providerID: string, modelID?: string): void {
    if (modelID) {
      this.modelUntil.delete(`${providerID}/${modelID}`);
    } else {
      this.providerUntil.delete(providerID);
      const prefix = `${providerID}/`;
      for (const k of Array.from(this.modelUntil.keys())) {
        if (k.startsWith(prefix)) this.modelUntil.delete(k);
      }
    }
  }

  /**
   * F57: Clear ONLY the provider-wide cooldown key, preserving unrelated model-scoped cooldowns.
   * Go account rotation proves the provider is reachable again, not that a specific model recovered.
   */
  clearProviderOnly(providerID: string): void {
    this.providerUntil.delete(providerID);
  }

  /** Bounded G06 snapshot of active cooldowns (expired entries purged, earliest first, cap 20). */
  snapshot(nowMs: number = Date.now(), maxEntries = 20): Array<{ scope: "provider" | "model"; key: string; untilMs: number }> {
    const entries: Array<{ scope: "provider" | "model"; key: string; untilMs: number }> = [];
    for (const [key, untilMs] of Array.from(this.providerUntil.entries())) {
      if (nowMs >= untilMs) this.providerUntil.delete(key);
      else entries.push({ scope: "provider", key, untilMs });
    }
    for (const [key, untilMs] of Array.from(this.modelUntil.entries())) {
      if (nowMs >= untilMs) this.modelUntil.delete(key);
      else entries.push({ scope: "model", key, untilMs });
    }
    entries.sort((a, b) => a.untilMs - b.untilMs);
    return entries.slice(0, Math.max(0, Math.trunc(maxEntries)));
  }
}

/**
 * D041: Pure shared role-model eligibility evaluator used by aom_doctor and aligned with resolveModelChain.
 * Accounts for model catalog presence, supportsTools=true, and active rate-limit cooldowns.
 */
export function evaluateRoleModelHealth(
  rc: EffectiveRoleConfig,
  catalogMap: ReadonlyMap<string, ModelInfo>,
  cooldowns: ProviderCooldownTracker,
): RoleModelHealthSummary {
  const coolingDownModels: string[] = [];
  const toolIncapableModels: string[] = [];
  const modalityWarnings: string[] = [];

  const checkModel = (raw: string, isPrimary: boolean): "ready" | "cooling" | "no_tools" | "missing" => {
    try {
      const ref = parseModelString(raw);
      const key = `${ref.providerID}/${ref.modelID}`;
      const info = catalogMap.get(key);
      if (!info) return "missing";
      if (!info.supportsTools) {
        if (!toolIncapableModels.includes(key)) toolIncapableModels.push(key);
        return "no_tools";
      }
      if (isPrimary && rc.baseRole === "vision" && info.inputModalities && !info.inputModalities.includes("image")) {
        modalityWarnings.push(
          `Vision primary model "${key}" declares inputModalities=[${info.inputModalities.join(", ")}] without "image" support; multimodal image attachments will be rejected.`,
        );
      }
      if (cooldowns.isModelCoolingDown(ref.providerID, ref.modelID)) {
        if (!coolingDownModels.includes(key)) coolingDownModels.push(key);
        return "cooling";
      }
      return "ready";
    } catch {
      return "missing";
    }
  };

  const primaryState = checkModel(rc.model, true);
  const availableFallbacks: string[] = [];
  for (const fb of rc.fallbacks) {
    if (checkModel(fb, false) === "ready") availableFallbacks.push(fb);
  }
  const primaryAvailable = primaryState === "ready";
  const status: RoleModelHealthSummary["status"] = primaryAvailable
    ? "ok"
    : availableFallbacks.length > 0
      ? "fallback_only"
      : coolingDownModels.length > 0
        ? "cooling_down"
        : "unavailable";
  return {
    status,
    primaryAvailable,
    availableFallbacks,
    ...(coolingDownModels.length > 0 ? { coolingDownModels } : {}),
    ...(toolIncapableModels.length > 0 ? { toolIncapableModels } : {}),
    ...(modalityWarnings.length > 0 ? { modalityWarnings } : {}),
  };
}

/** True when any configured model ref belongs to a provider with zero models in the catalog (unhydrated/partial catalog). */
export function hasMissingConfiguredProvider(
  refs: ReadonlyArray<Pick<ModelRef, "providerID">>,
  catalogMap: ReadonlyMap<string, ModelInfo>,
): boolean {
  if (refs.length === 0) return false;
  const presentProviders = new Set<string>();
  for (const info of catalogMap.values()) presentProviders.add(info.providerID.toLowerCase());
  return refs.some((ref) => !presentProviders.has(ref.providerID.toLowerCase()));
}

/** Collect all parsed provider refs from a list of role configs for partial-catalog detection. */
export function collectRoleModelRefs(roles: ReadonlyArray<Pick<EffectiveRoleConfig, "model" | "fallbacks">>): ModelRef[] {
  const refs: ModelRef[] = [];
  for (const rc of roles) {
    for (const raw of [rc.model, ...rc.fallbacks]) {
      try { refs.push(parseModelString(raw)); } catch { /* ignore invalid */ }
    }
  }
  return refs;
}

/** Diagnostic warning for an unavailable role, distinguishing an unhydrated/missing provider from a bad model id. */
export function formatUnavailableRoleWarning(
  rc: EffectiveRoleConfig,
  catalogMap: ReadonlyMap<string, ModelInfo>,
): string {
  try {
    const primary = parseModelString(rc.model);
    if (hasMissingConfiguredProvider([primary], catalogMap)) {
      return `Provider "${primary.providerID}" has no live models in OpenCode's catalog for role "${rc.role}" ("${rc.model}") even after catalog hydration; verify provider/credential state in OpenCode (do not replace user models automatically).`;
    }
  } catch { /* fall through */ }
  return `Role "${rc.role}" has no live tool-capable model in its configured main/fallbacks ("${rc.model}"). Run aom_list_models and update via aom_configure_role.`;
}

function parseResetMs(resetsAt: string | null | undefined): number {
  if (!resetsAt) return Number.POSITIVE_INFINITY;
  const ts = Date.parse(resetsAt);
  return Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY;
}

/** Warn when the active OpenCode Go credential is exhausted or resets strictly later than another healthy credential. */
export function evaluateGoAccountOrderWarnings(accounts: ReadonlyArray<GoAccountStatusSummary>): string[] {
  if (accounts.length < 2) return [];
  const active = accounts.find((a) => a.active);
  if (!active) return [];
  const withUsage: Array<{ id: string; label: string; usage: GoAccountUsage; summary: GoAccountStatusSummary }> = [];
  for (const acc of accounts) {
    if (acc.rolling && acc.weekly && acc.monthly) {
      withUsage.push({ id: acc.id, label: acc.label, usage: { rolling: acc.rolling, weekly: acc.weekly, monthly: acc.monthly }, summary: acc });
    }
  }
  const best = selectBestHealthyAccount(withUsage);
  if (!best || best.id === active.id) return [];
  const bestPct = best.summary.bottleneckPercent ?? 0;
  const bestMonthly = best.usage.monthly.resetsAt ?? "unknown";
  if (!active.healthy) {
    return [
      `Active OpenCode Go account "${active.label}" is quota-exhausted while healthy account "${best.label}" (${bestPct}%, monthly resets ${bestMonthly}) is available; auto-rotation will switch on eligible quota errors.`,
    ];
  }
  const activeMonthlyMs = parseResetMs(active.monthly?.resetsAt);
  const bestMonthlyMs = parseResetMs(best.usage.monthly.resetsAt);
  const activeWeeklyMs = parseResetMs(active.weekly?.resetsAt);
  const bestWeeklyMs = parseResetMs(best.usage.weekly.resetsAt);
  const resetsSooner = bestMonthlyMs < activeMonthlyMs
    || (bestMonthlyMs === activeMonthlyMs && bestWeeklyMs < activeWeeklyMs);
  if (!resetsSooner) return [];
  const activePct = active.bottleneckPercent ?? 0;
  const activeMonthly = active.monthly?.resetsAt ?? "unknown";
  return [
    `Active OpenCode Go account "${active.label}" (${activePct}%, monthly resets ${activeMonthly}) resets later than healthy account "${best.label}" (${bestPct}%, monthly resets ${bestMonthly}); prefer exhausting the soonest-resetting healthy account first.`,
  ];
}
