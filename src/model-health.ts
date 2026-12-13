import type { EffectiveRoleConfig } from "./config.js";
import { parseModelString } from "./security.js";
import type { ModelInfo } from "./types.js";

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
