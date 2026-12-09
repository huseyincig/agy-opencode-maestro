import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureUserConfigFile, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import {
  computeBottleneckPercent,
  isExplicitGoQuotaError,
  OpenCodeGoQuotaRotator,
  selectBestHealthyAccount,
  type GoAccountUsage,
  type OpenCodeCredentialEntry,
} from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeUsage(rollingPct: number, weeklyPct: number, monthlyPct: number, resetIso: string | null = "2026-12-20T00:00:00.000Z"): GoAccountUsage {
  return {
    rolling: { status: rollingPct >= 100 ? "rate-limited" : "ok", percent: rollingPct, resetsAt: resetIso },
    weekly: { status: weeklyPct >= 100 ? "rate-limited" : "ok", percent: weeklyPct, resetsAt: resetIso },
    monthly: { status: monthlyPct >= 100 ? "rate-limited" : "ok", percent: monthlyPct, resetsAt: resetIso },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OpenCode Go multi-account quota rotation (zero false-positive + earliest-reset sticky selection)", () => {
  it("picks earliest monthly/weekly resetsAt first to exhaust expiring quota, breaking ties by lowest bottleneck", () => {
    // Earlier monthly reset (Dec 27, 75%) beats later monthly reset (Jan 5, 42%) so expiring quota is drained first
    const expiring = selectBestHealthyAccount([
      { id: "later_low", usage: makeUsage(0, 38, 42, "2027-01-05T10:14:00.000Z") },
      { id: "sooner_high", usage: makeUsage(0, 0, 75, "2026-12-27T05:15:12.000Z") },
      { id: "unknown_reset", usage: makeUsage(0, 0, 10, null) },
      { id: "depleted", usage: makeUsage(0, 0, 100, "2026-12-11T09:09:19.000Z") },
    ]);
    expect(expiring?.id).toBe("sooner_high");

    // When both monthly resetsAt are null/equal, falls through cleanly to weekly reset then lowest bottleneck
    const bothNull = selectBestHealthyAccount([
      { id: "null_high", usage: makeUsage(0, 10, 80, null) },
      { id: "null_low", usage: makeUsage(0, 10, 20, null) },
    ]);
    expect(bothNull?.id).toBe("null_low");

    // Weekly resetsAt breaks ties when monthly resetsAt matches
    const weeklyTie = selectBestHealthyAccount([
      {
        id: "later_weekly",
        usage: {
          rolling: { status: "ok", percent: 0, resetsAt: "2026-12-09T08:00:00.000Z" },
          weekly: { status: "ok", percent: 10, resetsAt: "2026-12-16T00:00:00.000Z" },
          monthly: { status: "ok", percent: 20, resetsAt: "2026-12-27T05:00:00.000Z" },
        },
      },
      {
        id: "sooner_weekly",
        usage: {
          rolling: { status: "ok", percent: 0, resetsAt: "2026-12-09T08:00:00.000Z" },
          weekly: { status: "ok", percent: 50, resetsAt: "2026-12-14T00:00:00.000Z" },
          monthly: { status: "ok", percent: 60, resetsAt: "2026-12-27T05:00:00.000Z" },
        },
      },
    ]);
    expect(weeklyTie?.id).toBe("sooner_weekly");

    // Equal reset timestamps break ties by lowest bottleneck, then monthly/weekly/rolling percent
    const picked1 = selectBestHealthyAccount([
      { id: "a", usage: makeUsage(92, 10, 15) }, // bottleneck 92%
      { id: "b", usage: makeUsage(5, 20, 40) },  // bottleneck 40% -> best!
      { id: "c", usage: makeUsage(0, 0, 75) },   // bottleneck 75%
      { id: "d", usage: makeUsage(0, 0, 100) },  // depleted
    ]);
    expect(picked1?.id).toBe("b");
    expect(computeBottleneckPercent(picked1!.usage)).toBe(40);

    const picked2 = selectBestHealthyAccount([
      { id: "tie_high_monthly", usage: makeUsage(40, 10, 40) },
      { id: "tie_low_monthly", usage: makeUsage(40, 20, 25) },
    ]);
    expect(picked2?.id).toBe("tie_low_monthly");
  });

  it("does NOT rotate account on upstream DeepSeek 429 when active Go account quota is healthy, and preserves active account when usage API is unreachable", async () => {
    const creds: OpenCodeCredentialEntry[] = [
      { id: "c1", integrationID: "opencode", label: "OpenCode 1", active: true, value: { type: "api", key: "oc_key_1" } },
      { id: "c2", integrationID: "opencode", label: "OpenCode 2", active: false, value: { type: "api", key: "oc_key_2" } },
    ];
    const activations: string[] = [];
    const client = {
      listCredentials: async () => creds,
      activateCredential: async (id: string) => {
        activations.push(id);
      },
    };

    let fetchCalls = 0;
    const rotator = new OpenCodeGoQuotaRotator({
      fetchUsage: async () => {
        fetchCalls++;
        return makeUsage(0, 32, 39);
      },
    });

    // Generic 429 from DeepSeek saturation -> active account is healthy -> model_fallback, ZERO rotation!
    const dec = await rotator.handleRateLimitError(client, new Error("HTTP 429 rate limit exceeded by deepseek upstream"));
    expect(dec.action).toBe("model_fallback");
    expect(dec.rotated).toBe(false);
    expect(activations).toEqual([]);
    expect(fetchCalls).toBe(1);

    // Usage API unreachable during generic 429 -> preserve active account, ZERO rotation!
    const offlineRotator = new OpenCodeGoQuotaRotator({
      fetchUsage: async () => {
        throw new Error("network timeout");
      },
    });
    const decOffline = await offlineRotator.handleRateLimitError(client, new Error("HTTP 429 too many requests"));
    expect(decOffline.action).toBe("model_fallback");
    expect(decOffline.rotated).toBe(false);
    expect(activations).toEqual([]);
  });

  it("rotates once under parallel 429s, locks depleted account until resetsAt, and reports all_exhausted with earliest reset", async () => {
    let nowMs = Date.parse("2026-12-08T17:00:00.000Z");
    const creds: OpenCodeCredentialEntry[] = [
      { id: "c1", integrationID: "opencode", label: "OpenCode", active: true, value: { type: "api", key: "oc_key_1" } },
      { id: "c2", integrationID: "opencode", label: "OpenCode 2", active: false, value: { type: "api", key: "oc_key_2" } },
      { id: "c3", integrationID: "opencode", label: "OpenCode 3", active: false, value: { type: "api", key: "oc_key_3" } },
    ];
    const activations: string[] = [];
    const client = {
      listCredentials: async () => creds.map((c) => ({ ...c })),
      activateCredential: async (id: string) => {
        activations.push(id);
        for (const c of creds) c.active = c.id === id;
      },
    };

    const usageByKey: Record<string, GoAccountUsage> = {
      oc_key_1: makeUsage(0, 0, 100, "2026-12-11T09:00:00.000Z"),
      oc_key_2: makeUsage(0, 0, 75, "2026-12-27T05:00:00.000Z"),
      oc_key_3: makeUsage(0, 32, 39, "2027-01-05T10:00:00.000Z"),
    };
    const usageHits: Record<string, number> = { oc_key_1: 0, oc_key_2: 0, oc_key_3: 0 };

    const rotator = new OpenCodeGoQuotaRotator({
      now: () => nowMs,
      fetchUsage: async (key) => {
        usageHits[key] = (usageHits[key] ?? 0) + 1;
        await new Promise((r) => setTimeout(r, 15));
        return usageByKey[key];
      },
    });

    const goLimitErr = new Error(
      JSON.stringify({
        type: "provider.go-limit",
        status: 429,
        message: "OpenCode Go monthly usage limit reached.",
        retryAfterMs: 230635000,
      }),
    );
    expect(isExplicitGoQuotaError(goLimitErr)).toEqual({ explicit: true, retryAfterMs: 230635000 });

    // 3 concurrent workers hit provider.go-limit simultaneously -> single serialized rotation to earliest-expiring c2 (Dec 27, 75%)!
    const [d1, d2, d3] = await Promise.all([
      rotator.handleRateLimitError(client, goLimitErr),
      rotator.handleRateLimitError(client, goLimitErr),
      rotator.handleRateLimitError(client, goLimitErr),
    ]);
    expect(d1.action).toBe("retry_same_model");
    expect(d1.toLabel).toBe("OpenCode 2");
    expect(d1.reason).toContain("2026-12-27T05:00:00.000Z");
    expect(d2.action).toBe("retry_same_model");
    expect(d3.action).toBe("retry_same_model");
    expect(activations).toEqual(["c2"]);

    // Subsequent worker hitting stale 429 1s later reuses c2 without double-rotating!
    nowMs += 1_000;
    const dStale = await rotator.handleRateLimitError(client, goLimitErr);
    expect(dStale.action).toBe("retry_same_model");
    expect(dStale.alreadyRotated).toBe(true);
    expect(activations).toEqual(["c2"]);

    // Advance 10 min, deplete c3 AND c2 -> c1 must remain locked until 2026-12-11 (not re-probed!) -> all_exhausted with earliest reset!
    nowMs += 10 * 60_000;
    const c1HitsBefore = usageHits.oc_key_1;
    usageByKey.oc_key_3 = makeUsage(100, 32, 39, "2026-12-08T22:00:00.000Z");
    usageByKey.oc_key_2 = makeUsage(100, 10, 75, "2026-12-08T21:00:00.000Z");
    const dAll = await rotator.handleRateLimitError(client, goLimitErr);
    expect(dAll.action).toBe("all_exhausted");
    expect(dAll.earliestResetAt).toBe("2026-12-08T21:00:00.000Z");
    expect(usageHits.oc_key_1).toBe(c1HitsBefore); // Locked depleted c1 was NOT re-queried before resetsAt!
  });

  it("retries SAME primary opencode-go model on freshly activated account when assistant returns provider.go-limit", async () => {
    const dataDir = makeTmp("aom-gorot-data-");
    const workDir = makeTmp("aom-gorot-ws-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.roles.explorer.model = "opencode-go/hy4-flash";
    raw.roles.explorer.fallbacks = ["opencode-go/mimo-v2.6-flash"];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

    const creds: OpenCodeCredentialEntry[] = [
      { id: "c1", integrationID: "opencode", label: "OpenCode", active: true, value: { type: "api", key: "oc_key_1" } },
      { id: "c3", integrationID: "opencode", label: "OpenCode 3", active: false, value: { type: "api", key: "oc_key_3" } },
    ];
    const createdModels: string[] = [];
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    let seq = 0;

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => [
        { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", name: "HY4", isFree: false, supportsTools: true, variants: ["none", "high"] },
        { id: "opencode-go/mimo-v2.6-flash", providerID: "opencode-go", modelID: "mimo-v2.6-flash", name: "MiMo", isFree: false, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      listActiveSessions: async () => [],
      listCredentials: async () => creds.map((c) => ({ ...c })),
      activateCredential: async (id: string) => {
        for (const c of creds) c.active = c.id === id;
      },
      createSession: async (payload: { model: { providerID: string; modelID: string } }) => {
        createdModels.push(`${payload.model.providerID}/${payload.model.modelID}`);
        return { id: `ses_go_${++seq}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        setTimeout(() => {
          for (const fn of listeners) fn({ type: "session.idle", sessionID: sid });
        }, 10);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => {
        // First session runs on depleted c1 -> returns real OpenCode v2.4.6 provider.go-limit in assistant.error!
        if (creds.find((c) => c.active)?.id === "c1") {
          return [
            {
              type: "assistant",
              finish: "error",
              error: {
                type: "provider.go-limit",
                status: 429,
                message: "OpenCode Go monthly usage limit reached.",
                retryAfterMs: 230635000,
              },
              content: [],
            },
          ];
        }
        return [{ info: { role: "assistant" }, parts: [{ type: "text", text: "Succeeded on healthy OpenCode 3!" }] }];
      },
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const goQuotaRotator = new OpenCodeGoQuotaRotator({
      fetchUsage: async (key) =>
        key === "oc_key_1"
          ? makeUsage(0, 0, 100, "2026-12-11T09:00:00.000Z")
          : makeUsage(0, 32, 39, "2027-01-05T10:00:00.000Z"),
    });
    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      goQuotaRotator,
      runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({ role: "explorer", prompt: "scan", cwd: workDir }, { mcpRoots: [workDir] });
    expect(res.status).toBe("completed");
    expect(res.summary).toContain("Succeeded on healthy OpenCode 3!");
    // Retried the SAME primary model (hy4-flash) on c3 without falling back to mimo!
    expect(createdModels).toEqual(["opencode-go/hy4-flash", "opencode-go/hy4-flash"]);
    expect(creds.find((c) => c.active)?.id).toBe("c3");
    expect(res.warnings.some((w) => w.includes('Rotated OpenCode Go account "OpenCode" -> "OpenCode 3"'))).toBe(true);

    // Doctor summary exposes usage WITHOUT leaking any API key!
    const summary = await runner.getGoAccountsSummary();
    expect(summary).toHaveLength(2);
    expect(JSON.stringify(summary)).not.toContain("oc_key_");
    expect(summary.find((a) => a.id === "c3")?.bottleneckPercent).toBe(39);

    // global.autoRotateGoAccounts=false disables rotation completely (and workspace .agy-opencode.json cannot override it!)
    raw.global.autoRotateGoAccounts = false;
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
    fs.writeFileSync(path.join(workDir, ".agy-opencode.json"), JSON.stringify({ global: { autoRotateGoAccounts: true } }));
    const eff = loadEffectiveConfig({ dataDir, cwd: workDir, strictUserPolicy: true });
    expect(eff.autoRotateGoAccounts).toBe(false);
    expect(eff.warnings.some((w) => w.includes("global.autoRotateGoAccounts"))).toBe(true);

    creds[0].active = true;
    creds[1].active = false;
    const disabledRes = await runner.runSync({ role: "explorer", prompt: "scan disabled", cwd: workDir }, { mcpRoots: [workDir] });
    expect(disabledRes.status).toBe("failed");
    expect(creds.find((c) => c.active)?.id).toBe("c1"); // Active credential was NOT switched!
  });
});
