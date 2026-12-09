import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureUserConfigFile, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import {
  isExplicitGoQuotaError,
  OpenCodeGoQuotaRotator,
  parseGoUsagePayload,
  type GoAccountUsage,
  type OpenCodeCredentialEntry,
} from "../src/opencode/go-quota.js";
import type { ModelInfo } from "../src/types.js";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeUsage(
  rollingPct: number,
  weeklyPct: number,
  monthlyPct: number,
  resetIso: string | null = "2026-12-20T00:00:00.000Z",
): GoAccountUsage {
  const win = (pct: number) => ({
    status: pct >= 100 ? "rate-limited" : "ok",
    percent: pct,
    resetsAt: resetIso,
  });
  return { rolling: win(rollingPct), weekly: win(weeklyPct), monthly: win(monthlyPct) };
}

function makeCreds(): OpenCodeCredentialEntry[] {
  return [
    { id: "c1", integrationID: "opencode", label: "OpenCode", active: true, value: { type: "api", key: "oc_key_1" } },
    { id: "c2", integrationID: "opencode", label: "OpenCode 2", active: false, value: { type: "api", key: "oc_key_2" } },
    { id: "c3", integrationID: "opencode", label: "OpenCode 3", active: false, value: { type: "api", key: "oc_key_3" } },
  ];
}

function makeClient(creds: OpenCodeCredentialEntry[], activations: string[] = []) {
  return {
    listCredentials: async () => creds.map((c) => ({ ...c })),
    activateCredential: async (id: string) => {
      activations.push(id);
      for (const c of creds) c.active = c.id === id;
    },
  };
}

const generic429 = new Error("HTTP 429 too many requests");
const explicitLimit = new Error(JSON.stringify({ type: "provider.go-limit", status: 429, retryAfterMs: 60_000 }));

afterEach(() => {
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("audit wave 6: Go quota rotation and model catalog/cooldown", () => {
  it("F21 rejects malformed usage windows and never classifies an empty payload as healthy", async () => {
    expect(parseGoUsagePayload({ rolling: {}, weekly: {}, monthly: {} })).toBeNull();
    expect(
      parseGoUsagePayload({
        rolling: { status: "ok", percent: 10 },
        weekly: { status: "", percent: 20 },
        monthly: { status: "ok", percent: 30 },
      }),
    ).toBeNull();
    expect(
      parseGoUsagePayload({
        rolling: { status: "ok", percent: 10 },
        weekly: { status: "bogus", percent: 20 },
        monthly: { status: "ok", percent: 30 },
      }),
    ).toBeNull();
    for (const percent of [-1, 101, Number.NaN, "10", undefined]) {
      expect(
        parseGoUsagePayload({
          rolling: { status: "ok", percent: 10 },
          weekly: { status: "ok", percent },
          monthly: { status: "ok", percent: 30 },
        }),
      ).toBeNull();
    }
    expect(
      parseGoUsagePayload({
        usage: {
          rolling: { status: "ok", percent: 0 },
          weekly: { status: "rate-limited", percent: 100 },
          monthly: { status: "OK", percent: 50 },
        },
      }),
    ).toEqual({
      rolling: { status: "ok", percent: 0, resetsAt: null },
      weekly: { status: "rate-limited", percent: 100, resetsAt: null },
      monthly: { status: "ok", percent: 50, resetsAt: null },
    });

    // defaultFetchGoUsage must throw on the malformed schema and flow through the failed-probe path.
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      json: async () => ({ rolling: {}, weekly: {}, monthly: {} }),
    }));
    const creds = makeCreds().slice(0, 2);
    const activations: string[] = [];
    const rotator = new OpenCodeGoQuotaRotator({ now: () => NOW });
    const dec = await rotator.handleRateLimitError(makeClient(creds, activations), generic429);
    expect(dec.action).toBe("model_fallback");
    expect(dec.rotated).toBe(false);
    expect(dec.reason).toContain("unreachable");
    expect(activations).toEqual([]);
  });

  it("F07 distinguishes confirmed all-exhausted from unverifiable candidate usage", async () => {
    const creds = makeCreds();
    const activations: string[] = [];
    const client = makeClient(creds, activations);
    const fetchUsage = async (key: string): Promise<GoAccountUsage> => {
      if (key === "oc_key_1") return makeUsage(0, 0, 100, "2026-12-11T09:00:00.000Z");
      if (key === "oc_key_2") throw new Error("candidate usage probe failed");
      return makeUsage(100, 0, 0, "2026-12-09T22:00:00.000Z");
    };
    const rotator = new OpenCodeGoQuotaRotator({ now: () => NOW, fetchUsage });
    const dec = await rotator.handleRateLimitError(client, explicitLimit);
    expect(dec.action).toBe("model_fallback");
    expect(dec.rotated).toBe(false);
    expect(dec.unverifiedCandidates).toBe(true);
    expect(dec.reason).toContain("could not be verified");
    expect(dec.reason).not.toContain("accounts are quota-exhausted");
    expect(activations).toEqual([]);

    const confirmedCreds = makeCreds();
    const confirmedActivations: string[] = [];
    const confirmedRotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async (key) =>
        key === "oc_key_1"
          ? makeUsage(0, 0, 100, "2026-12-11T09:00:00.000Z")
          : key === "oc_key_2"
            ? makeUsage(0, 0, 100, "2026-12-10T09:00:00.000Z")
            : makeUsage(100, 0, 0, "2026-12-09T22:00:00.000Z"),
    });
    const all = await confirmedRotator.handleRateLimitError(makeClient(confirmedCreds, confirmedActivations), explicitLimit);
    expect(all.action).toBe("all_exhausted");
    expect(all.unverifiedCandidates).toBeUndefined();
    expect(all.earliestResetAt).toBe("2026-12-09T22:00:00.000Z");
    expect(confirmedActivations).toEqual([]);
  });

  it("F23 re-evaluates an explicit provider.go-limit joiner when the shared generic-429 probe returns model_fallback", async () => {
    const creds = makeCreds().slice(0, 2);
    const activations: string[] = [];
    const client = makeClient(creds, activations);
    let releaseActive!: () => void;
    let activeStarted!: () => void;
    const activeGate = new Promise<void>((r) => (releaseActive = r));
    const activeStartedP = new Promise<void>((r) => (activeStarted = r));
    let activeCalls = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async (key) => {
        if (key === "oc_key_1") {
          activeCalls++;
          if (activeCalls === 1) {
            activeStarted();
            await activeGate;
          }
          return makeUsage(10, 20, 30);
        }
        return makeUsage(0, 5, 5);
      },
    });

    const pGeneric = rotator.handleRateLimitError(client, generic429);
    await activeStartedP;
    const pExplicit = rotator.handleRateLimitError(client, explicitLimit);
    releaseActive();
    const generic = await pGeneric;
    const explicit = await pExplicit;
    expect(generic.action).toBe("model_fallback");
    expect(generic.reason).toContain("quota is healthy");
    expect(explicit.action).toBe("retry_same_model");
    expect(explicit.rotated).toBe(true);
    expect(explicit.toLabel).toBe("OpenCode 2");
    expect(activations).toEqual(["c2"]);
  });

  it("F23 caller cancellation does not abort the shared probe for other live callers", async () => {
    const creds = makeCreds().slice(0, 2);
    const client = makeClient(creds);
    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const gate = new Promise<void>((r) => (releaseProbe = r));
    const started = new Promise<void>((r) => (probeStarted = r));
    let sharedSignal: AbortSignal | undefined;
    let fetches = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => NOW,
      fetchUsage: async (_key, signal) => {
        fetches++;
        sharedSignal = signal;
        probeStarted();
        await gate;
        if (signal?.aborted) throw signal.reason ?? new Error("shared probe aborted");
        return makeUsage(10, 20, 30);
      },
    });

    const ac = new AbortController();
    const pCancelled = rotator.handleRateLimitError(client, generic429, ac.signal);
    await started;
    const pLive = rotator.handleRateLimitError(client, generic429);
    ac.abort(new Error("caller cancelled"));
    await expect(pCancelled).rejects.toThrow(/caller cancelled/);
    releaseProbe();
    const live = await pLive;
    expect(live.action).toBe("model_fallback");
    expect(fetches).toBe(1);
    expect(sharedSignal?.aborted).toBe(false);
  });

  it("F24 reports an active future lock as unhealthy while preserving observed usage, then recovers after refresh", async () => {
    let nowMs = NOW;
    const creds = makeCreds().slice(0, 2);
    const client = makeClient(creds);
    let c1Calls = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => nowMs,
      healthyTtlMs: 1_000,
      fetchUsage: async (key) => {
        if (key === "oc_key_1") {
          c1Calls++;
          return c1Calls === 1 ? makeUsage(10, 20, 30) : makeUsage(0, 25, 50);
        }
        return makeUsage(0, 5, 5);
      },
    });

    const rotated = await rotator.handleRateLimitError(client, explicitLimit);
    expect(rotated.action).toBe("retry_same_model");
    const lockedSummary = (await rotator.getAccountsSummary(client)).find((a) => a.id === "c1")!;
    expect(lockedSummary.healthy).toBe(false);
    expect(lockedSummary.rateLimitedUntil).toBe(new Date(NOW + 60_000).toISOString());
    expect(lockedSummary.rolling?.percent).toBe(10);
    expect(lockedSummary.weekly?.percent).toBe(20);
    expect(lockedSummary.monthly?.percent).toBe(30);
    expect(lockedSummary.bottleneckPercent).toBe(30);

    nowMs += 61_000;
    const recovered = (await rotator.getAccountsSummary(client)).find((a) => a.id === "c1")!;
    expect(recovered.healthy).toBe(true);
    expect(recovered.rateLimitedUntil).toBeUndefined();
    expect(recovered.rolling?.percent).toBe(0);
    expect(recovered.bottleneckPercent).toBe(50);
  });

  it("F24 does not fabricate usage windows for a lock created without observed usage", async () => {
    let nowMs = NOW;
    const creds = makeCreds().slice(0, 2);
    const client = makeClient(creds);
    let c1Calls = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      now: () => nowMs,
      fetchUsage: async (key) => {
        if (key === "oc_key_1") {
          c1Calls++;
          if (c1Calls === 1) throw new Error("usage API down");
          return makeUsage(0, 10, 20);
        }
        return makeUsage(0, 5, 5);
      },
    });

    const rotated = await rotator.handleRateLimitError(client, explicitLimit);
    expect(rotated.action).toBe("retry_same_model");
    const synthetic = (await rotator.getAccountsSummary(client)).find((a) => a.id === "c1")!;
    expect(synthetic.healthy).toBe(false);
    expect(synthetic.bottleneckPercent).toBeNull();
    expect(synthetic.rolling).toBeUndefined();
    expect(synthetic.weekly).toBeUndefined();
    expect(synthetic.monthly).toBeUndefined();
    expect(synthetic.rateLimitedUntil).toBe(new Date(NOW + 60_000).toISOString());

    nowMs += 61_000;
    const recovered = (await rotator.getAccountsSummary(client)).find((a) => a.id === "c1")!;
    expect(recovered.healthy).toBe(true);
    expect(recovered.bottleneckPercent).toBe(20);
    expect(recovered.rateLimitedUntil).toBeUndefined();
  });

  it("F26 generation guard prevents an invalidated warm-up from marking the directory warmed", async () => {
    let agentCalls = 0;
    let releaseAgents!: () => void;
    let agentsStarted!: () => void;
    const gate = new Promise<void>((r) => (releaseAgents = r));
    const started = new Promise<void>((r) => (agentsStarted = r));
    const models: ModelInfo[] = [
      { id: "mock/ok", providerID: "mock", modelID: "ok", name: "Ok", isFree: true, supportsTools: true, variants: [] },
    ];
    const catalog = new ModelCatalogService({
      client: {
        listAgents: async () => {
          agentCalls++;
          if (agentCalls === 1) {
            agentsStarted();
            await gate;
          }
          return [];
        },
        listModels: async () => models,
        getDefaultModel: async () => null,
      },
      cooldowns: new ProviderCooldownTracker(),
    });

    const pending = catalog.listModels("/ws");
    await started;
    catalog.invalidate();
    releaseAgents();
    const result = await pending;
    expect(result.map((m) => m.id)).toEqual(["mock/ok"]);
    expect(agentCalls).toBe(2);

    // F39 helper also drops warm-up state so the next lookup re-warms.
    catalog.invalidateForEndpoint("/ws");
    await catalog.listModels("/ws");
    expect(agentCalls).toBe(3);
  });

  it("F53 strictPolicy=false skips cooling catalog fallbacks and selects an eligible candidate", async () => {
    const dataDir = makeTmp("aom-w6-f53-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.global.strictModelPolicy = false;
    raw.roles.explorer.model = "cool/primary";
    raw.roles.explorer.fallbacks = [];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
    const cfg = loadEffectiveConfig({ dataDir });
    expect(cfg.strictModelPolicy).toBe(false);

    const models: ModelInfo[] = [
      { id: "cool/primary", providerID: "cool", modelID: "primary", name: "Cooling", isFree: false, supportsTools: true, variants: [] },
      { id: "fresh/alt", providerID: "fresh", modelID: "alt", name: "Eligible", isFree: false, supportsTools: true, variants: [] },
    ];
    const cooldowns = new ProviderCooldownTracker();
    cooldowns.markCooldown("cool", 60_000);
    const catalog = new ModelCatalogService({
      client: { listAgents: async () => [], listModels: async () => models, getDefaultModel: async () => ({ providerID: "cool", modelID: "primary" }) },
      cooldowns,
    });

    const res = await catalog.resolveModelChain({ directory: dataDir, role: "explorer", config: cfg });
    expect(res.selected).toEqual({ providerID: "fresh", modelID: "alt" });
    expect(res.fallbackUsed).toBe(true);
    expect(res.fallbackReason).toContain("cooldown");
  });

  it("F57 clearProviderOnly keeps model-scoped cooldowns while clear() remains the full reset", () => {
    const tracker = new ProviderCooldownTracker();
    tracker.markCooldown("opencode-go", 60_000);
    tracker.markModelCooldown("opencode-go", "model-a", 60_000);
    tracker.markModelCooldown("other", "model-b", 60_000);

    tracker.clearProviderOnly("opencode-go");
    expect(tracker.isCoolingDown("opencode-go")).toBe(false);
    expect(tracker.isModelCoolingDown("opencode-go", "model-a")).toBe(true);
    expect(tracker.isModelCoolingDown("other", "model-b")).toBe(true);

    tracker.clear("opencode-go");
    expect(tracker.isModelCoolingDown("opencode-go", "model-a")).toBe(false);
    expect(tracker.isModelCoolingDown("other", "model-b")).toBe(true);
  });

  it("F44 + N44 recognizes structured quota metadata and explicit Go quota codes without treating bare delay hints as account exhaustion", () => {
    expect(
      isExplicitGoQuotaError(Object.assign(new Error("quota exceeded"), { quotaMeta: { type: "provider.go-limit", retryAfterMs: 1234 } })),
    ).toEqual({ explicit: true, retryAfterMs: 1234 });
    expect(isExplicitGoQuotaError(Object.assign(new Error("limited"), { quotaMeta: { retryAfterMs: 5000 } }))).toEqual({
      explicit: true,
      retryAfterMs: 5000,
    });
    expect(isExplicitGoQuotaError(new Error("provider.go-limit; retryAfterMs: 9000"))).toEqual({
      explicit: true,
      retryAfterMs: 9000,
    });
    expect(isExplicitGoQuotaError(new Error("HTTP 429 upstream saturation; retryAfterMs: 9000"))).toEqual({
      explicit: false,
    });
    expect(isExplicitGoQuotaError(generic429)).toEqual({ explicit: false });
  });
});
