import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { RunLogStore, truncateSummary } from "../src/run-log.js";
import type { ModelInfo, ModelRef } from "../src/types.js";

function makeFakeClient(models: ModelInfo[], defaultModel: ModelRef | null = null) {
  let modelFetches = 0;
  return {
    get modelFetches() {
      return modelFetches;
    },
    async listAgents() {
      return [];
    },
    async listModels() {
      modelFetches++;
      return models;
    },
    async getDefaultModel() {
      return defaultModel;
    },
  };
}

describe("model resolver, cooldowns & run log store", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-ml-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("caches catalog, falls back strictly within configured main+fallbacks, and skips cooling-down providers", async () => {
    const models: ModelInfo[] = [
      {
        id: "opencode-go/deepseek-v4.1-flash",
        providerID: "opencode-go",
        modelID: "deepseek-v4.1-flash",
        name: "DeepSeek Flash",
        isFree: false,
        supportsTools: true,
        variants: ["low", "high", "max"],
      },
      {
        id: "opencode-go/muse-spark-1.3-contributor",
        providerID: "opencode-go",
        modelID: "muse-spark-1.3-contributor",
        name: "Muse Spark",
        isFree: false,
        supportsTools: true,
        variants: ["minimal", "low", "medium", "high", "xhigh"],
      },
      {
        id: "anthropic/claude-haiku-5-5",
        providerID: "anthropic",
        modelID: "claude-haiku-5-5",
        name: "Claude Haiku",
        isFree: false,
        supportsTools: true,
        variants: ["low", "high"],
      },
    ];
    const fake = makeFakeClient(models, { providerID: "anthropic", modelID: "claude-haiku-5-5" });
    const cooldowns = new ProviderCooldownTracker();
    const svc = new ModelCatalogService({ client: fake as never, cooldowns, ttlMs: 30_000 });
    const cfg = loadEffectiveConfig({ dataDir: tmpDir });

    const r1 = await svc.resolveModelChain({ directory: tmpDir, role: "explorer", config: cfg });
    expect(r1.selected).toEqual({ providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "high" });
    expect(r1.fallbackUsed).toBe(true);
    expect(fake.modelFetches).toBe(1);

    // Cached second call
    await svc.listModels(tmpDir, { freeOnly: true });
    expect(fake.modelFetches).toBe(1);

    // Put primary fallback model in cooldown -> shifts to next CONFIGURED fallback (opencode-go/muse-spark-1.3-contributor#xhigh), NEVER to unconfigured anthropic default
    cooldowns.markModelCooldown("opencode-go", "deepseek-v4.1-flash", 30_000);
    const r2 = await svc.resolveModelChain({ directory: tmpDir, role: "explorer", config: cfg });
    expect(r2.selected).toEqual({ providerID: "opencode-go", modelID: "muse-spark-1.3-contributor", variant: "xhigh" });
    expect(r2.fallbackUsed).toBe(true);
    expect(r2.candidates.some((c) => c.providerID === "anthropic")).toBe(false);

    svc.invalidate();
    await svc.listModels(tmpDir);
    expect(fake.modelFetches).toBe(2);
  });

  it("writes redacted 0600 JSONL logs, paginates by cursor/tail, prunes old runs, and truncates summary cleanly", () => {
    const store = new RunLogStore(tmpDir, 3);
    store.append("tsk_1", { ts: "2026-12-08T00:00:00Z", type: "start", summary: "Authorization: Bearer super_secret_token" });
    store.append("tsk_1", { ts: "2026-12-08T00:00:01Z", type: "tool", summary: "-> [read] src/a.ts" });
    store.append("tsk_1", { ts: "2026-12-08T00:00:02Z", type: "done", summary: "ok" });

    const logPath = store.getLogPath("tsk_1");
    expect(fs.readFileSync(logPath, "utf8")).not.toContain("super_secret_token");
    if (process.platform !== "win32") {
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    }

    const page1 = store.readLogs("tsk_1", { cursor: 0, limit: 2 });
    expect(page1.entries).toHaveLength(2);
    expect(page1.nextCursor).toBe(2);
    expect(page1.totalLines).toBe(3);

    const tail = store.readLogs("tsk_1", { tail: 1 });
    expect(tail.entries).toHaveLength(1);
    expect(tail.entries[0].type).toBe("done");

    // Pruning beyond maxRetainedRuns (3)
    store.append("tsk_2", { ts: "2026-12-08T00:00:03Z", type: "start" });
    store.append("tsk_3", { ts: "2026-12-08T00:00:04Z", type: "start" });
    store.append("tsk_4", { ts: "2026-12-08T00:00:05Z", type: "start" });
    const files = fs.readdirSync(path.join(tmpDir, "runs")).filter((f) => f.endsWith(".jsonl"));
    expect(files.length).toBeLessThanOrEqual(3);

    const trunc = truncateSummary("X".repeat(500), 100, logPath);
    expect(trunc.truncated).toBe(true);
    expect(trunc.summary).toContain(logPath);
  });
});
