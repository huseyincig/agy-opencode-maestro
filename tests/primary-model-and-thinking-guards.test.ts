import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { createMaestroServer } from "../src/server.js";
import type { ModelInfo } from "../src/types.js";

const LIVE_MODELS: ModelInfo[] = [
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
    id: "opencode-go/muse-ember-1.1",
    providerID: "opencode-go",
    modelID: "muse-ember-1.1",
    name: "Muse Ember",
    isFree: false,
    supportsTools: true,
    variants: ["medium", "high", "max"],
  },
];

function makeMockClient(models: ModelInfo[] = LIVE_MODELS) {
  return {
    async listAgents() {
      return [];
    },
    async listModels() {
      return models;
    },
    async getDefaultModel() {
      return null;
    },
  };
}

describe("deterministic primary-model protection & active-thinking cancel guard", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-primary-guard-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks manually overriding a healthy primary model with a configured fallback while allowAdHocModelOverride is false", async () => {
    const cooldowns = new ProviderCooldownTracker();
    const svc = new ModelCatalogService({ client: makeMockClient(), cooldowns });
    const cfg = loadEffectiveConfig({ dataDir });
    expect(cfg.allowAdHocModelOverride).toBe(false);
    // coder primary is opencode-go/deepseek-v4.1-flash, fallback is opencode-go/muse-ember-1.1#max
    await expect(
      svc.resolveModelChain({
        directory: workDir,
        role: "coder",
        config: cfg,
        explicitModel: "opencode-go/muse-ember-1.1#max",
      }),
    ).rejects.toThrow(/fallback model.*cannot manually override healthy primary/i);

    // Explicit variant override on the PRIMARY model itself remains allowed
    const primaryVariant = await svc.resolveModelChain({
      directory: workDir,
      role: "coder",
      config: cfg,
      explicitModel: "opencode-go/deepseek-v4.1-flash#max",
    });
    expect(primaryVariant.selected).toEqual({
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      variant: "max",
    });
  });

  it("permits selecting a configured fallback when the primary model is in cooldown, missing, or when allowAdHocModelOverride is true", async () => {
    const cooldowns = new ProviderCooldownTracker();
    const svc = new ModelCatalogService({ client: makeMockClient(), cooldowns });
    const cfg = loadEffectiveConfig({ dataDir });

    // Primary cooling down -> explicit fallback allowed
    cooldowns.markModelCooldown("opencode-go", "deepseek-v4.1-flash", 60_000);
    const duringCooldown = await svc.resolveModelChain({
      directory: workDir,
      role: "coder",
      config: cfg,
      explicitModel: "opencode-go/muse-ember-1.1#max",
    });
    expect(duringCooldown.selected.modelID).toBe("muse-ember-1.1");

    // Primary missing from catalog -> explicit fallback allowed
    const missingSvc = new ModelCatalogService({
      client: makeMockClient([LIVE_MODELS[1]!]),
      cooldowns: new ProviderCooldownTracker(),
    });
    const whenMissing = await missingSvc.resolveModelChain({
      directory: workDir,
      role: "coder",
      config: cfg,
      explicitModel: "opencode-go/muse-ember-1.1#max",
    });
    expect(whenMissing.selected.modelID).toBe("muse-ember-1.1");

    // allowAdHocModelOverride=true -> manual switch allowed even while primary is healthy
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: { allowAdHocModelOverride: true },
    });
    const permissiveCfg = loadEffectiveConfig({ dataDir });
    const adHocSvc = new ModelCatalogService({
      client: makeMockClient(),
      cooldowns: new ProviderCooldownTracker(),
    });
    const allowed = await adHocSvc.resolveModelChain({
      directory: workDir,
      role: "coder",
      config: permissiveCfg,
      explicitModel: "opencode-go/muse-ember-1.1#max",
    });
    expect(allowed.selected.modelID).toBe("muse-ember-1.1");
  });

  it("refuses accidental aom_cancel_task on a live actively-thinking task unless confirmActiveCancel is true, while still allowing stale/queued/tool-phase cancels", async () => {
    let cancelCalls = 0;
    const snapshots: Record<string, Record<string, unknown>> = {
      tsk_thinking: {
        taskId: "tsk_thinking",
        role: "coder",
        baseRole: "coder",
        status: "running",
        phase: "receiving_reasoning",
        modelUsed: "opencode-go/deepseek-v4.1-flash#max",
        elapsedMs: 240_000,
        queueMs: 50,
        executionMs: 239_950,
        lastEventAgeMs: 60,
        stale: false,
        toolCount: 44,
        reasoningChars: 150_000,
        recentBreadcrumbs: [],
      },
      tsk_stale: {
        taskId: "tsk_stale",
        role: "coder",
        baseRole: "coder",
        status: "running",
        phase: "receiving_reasoning",
        modelUsed: "opencode-go/deepseek-v4.1-flash#max",
        elapsedMs: 400_000,
        queueMs: 50,
        executionMs: 399_950,
        lastEventAgeMs: 370_000,
        stale: true,
        toolCount: 44,
        reasoningChars: 150_000,
        recentBreadcrumbs: [],
      },
      tsk_queued: {
        taskId: "tsk_queued",
        role: "coder",
        baseRole: "coder",
        status: "queued",
        phase: "queued",
        elapsedMs: 5_000,
        queueMs: 5_000,
        executionMs: 0,
        lastEventAgeMs: 100,
        stale: false,
        toolCount: 0,
        recentBreadcrumbs: [],
      },
    };

    const { server, shutdown } = createMaestroServer({
      dataDir,
      client: makeMockClient() as never,
    });
    // Patch runner methods on the registered internal tool handler via live transport test
    // Replace getStatus & cancelTask on the runner instance inside server via a dedicated fake runner?
    // Verify using the exported guard helper directly AND full MCP tool round-trip on live fake runner.
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      // Inspect tool schema to verify confirmActiveCancel is exposed on aom_cancel_task
      const toolsRes = await mcpClient.listTools();
      const cancelTool = toolsRes.tools.find((t) => t.name === "aom_cancel_task");
      expect(cancelTool).toBeDefined();
      const props = (cancelTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect(props).toHaveProperty("confirmActiveCancel");

      // Test deterministic guard helper AND real handleCancelTask handler end-to-end
      const { assertActiveCancelAllowed } = await import("../src/mcp/schemas.js");
      const { handleCancelTask } = await import("../src/mcp/task-tools.js");
      expect(() =>
        assertActiveCancelAllowed(snapshots.tsk_thinking as never, false),
      ).toThrow(/actively thinking\/streaming|confirmActiveCancel/i);
      expect(() =>
        assertActiveCancelAllowed(snapshots.tsk_thinking as never, true),
      ).not.toThrow();
      expect(() =>
        assertActiveCancelAllowed(snapshots.tsk_stale as never, false),
      ).not.toThrow();
      expect(() =>
        assertActiveCancelAllowed(snapshots.tsk_queued as never, false),
      ).not.toThrow();

      const fakeCtx = {
        runner: {
          getStatus: (id: string) => snapshots[id],
          cancelTask: async (id: string) => {
            cancelCalls++;
            return { taskId: id, cancelled: true };
          },
        },
        runLogs: {} as never,
        getMcpRoots: () => [],
        resolveToolCwd: () => workDir,
      };
      await expect(
        handleCancelTask(fakeCtx as never, { taskId: "tsk_thinking" }),
      ).rejects.toThrow(/actively thinking\/streaming|confirmActiveCancel/i);
      expect(cancelCalls).toBe(0);

      const confirmed = await handleCancelTask(fakeCtx as never, {
        taskId: "tsk_thinking",
        confirmActiveCancel: true,
      });
      expect(confirmed.isError).toBeUndefined();
      expect(cancelCalls).toBe(1);

      await handleCancelTask(fakeCtx as never, { taskId: "tsk_stale" });
      expect(cancelCalls).toBe(2);
    } finally {
      await mcpClient.close();
      await shutdown();
    }
  });

  it("aligns AGENTS.md, SKILL.md, and MCP server instructions against cancelling or manually falling back during healthy deep reasoning", () => {
    const agents = fs.readFileSync(path.resolve("rules/AGENTS.md"), "utf8");
    const skill = fs.readFileSync(path.resolve("skills/agy-opencode-maestro/SKILL.md"), "utf8");
    const serverSrc = fs.readFileSync(path.resolve("src/mcp/server.ts"), "utf8");

    expect(agents).not.toMatch(/0`? writes during read-only\/investigation work/i);
    expect(agents).toMatch(/receiving_reasoning/i);
    expect(agents).toMatch(/fallback/i);
    expect(skill).toMatch(/receiving_reasoning/i);
    expect(skill).toMatch(/confirmActiveCancel/);
    expect(serverSrc).toMatch(/receiving_reasoning|primary model/i);
  });
});
