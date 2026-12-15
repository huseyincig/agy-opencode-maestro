import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadEffectiveConfig } from "../src/config.js";
import {
  evaluateGoAccountOrderWarnings,
  formatUnavailableRoleWarning,
  ModelCatalogService,
  ProviderCooldownTracker,
} from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import type { GoAccountStatusSummary } from "../src/opencode/go-quota.js";
import { createMaestroServer } from "../src/server.js";
import type { ModelInfo } from "../src/types.js";

const PARTIAL_MODELS: ModelInfo[] = [
  { id: "opencode/deepseek-v4.1-flash-free", providerID: "opencode", modelID: "deepseek-v4.1-flash-free", name: "DeepSeek Free", isFree: true, supportsTools: true, variants: [] },
  { id: "opencode/muse-ember-1.1-free", providerID: "opencode", modelID: "muse-ember-1.1-free", name: "Ember Free", isFree: true, supportsTools: true, variants: [] },
];

const HYDRATED_MODELS: ModelInfo[] = [
  ...PARTIAL_MODELS,
  { id: "opencode-go/muse-ember-1.1-free", providerID: "opencode-go", modelID: "muse-ember-1.1-free", name: "Go Ember", isFree: true, supportsTools: true, variants: ["high", "max"] },
  { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "Go DeepSeek", isFree: false, supportsTools: true, variants: ["high", "max"] },
  { id: "opencode-go/mimo-v2.6-flash", providerID: "opencode-go", modelID: "mimo-v2.6-flash", name: "Go MiMo", isFree: false, supportsTools: true, variants: [] },
];

describe("partial/cold model catalog auto-hydration & Go account reset-order diagnostics", () => {
  it("OpenCodeClient.listModels({ hydrate: true }) calls /api/provider before /api/model even when unhydrated /api/model is non-empty", async () => {
    let hydrated = false;
    const seenPaths: string[] = [];
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenPaths.push(url.pathname);
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/api/provider") {
        hydrated = true;
        res.end(JSON.stringify({ data: [{ id: "opencode" }, { id: "opencode-go" }] }));
        return;
      }
      if (url.pathname === "/api/model") {
        const list = hydrated
          ? [
              { id: "opencode/free", providerID: "opencode", modelID: "free", capabilities: { toolcall: true } },
              { id: "opencode-go/muse-ember-1.1-free", providerID: "opencode-go", modelID: "muse-ember-1.1-free", capabilities: { toolcall: true } },
            ]
          : [{ id: "opencode/free", providerID: "opencode", modelID: "free", capabilities: { toolcall: true } }];
        res.end(JSON.stringify({ data: list }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const client = new OpenCodeClient({ baseUrl: `http://127.0.0.1:${port}` });
      // Default fast path returns the partial non-empty list without calling /api/provider.
      const first = await client.listModels("/tmp");
      expect(first.map((m) => m.providerID)).toEqual(["opencode"]);
      expect(seenPaths).toEqual(["/api/model"]);

      // Explicit hydrate: true hits /api/provider BEFORE /api/model and surfaces opencode-go.
      seenPaths.length = 0;
      const second = await client.listModels("/tmp", undefined, { hydrate: true });
      expect(seenPaths).toEqual(["/api/provider", "/api/model"]);
      expect(second.some((m) => m.providerID === "opencode-go")).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("ModelCatalogService.resolveModelChain auto-hydrates a cached partial catalog missing opencode-go without failing strictModelPolicy", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-hydrate-"));
    try {
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
        global: { strictModelPolicy: true },
        roles: { coder: { model: "opencode-go/muse-ember-1.1-free#max", fallbacks: ["opencode-go/deepseek-v4.1-flash#max"] } },
      }));
      const cfg = loadEffectiveConfig({ dataDir: dir });
      const listModels = vi.fn(async (_d?: string, _s?: AbortSignal, opts?: { hydrate?: boolean }) =>
        opts?.hydrate ? HYDRATED_MODELS : PARTIAL_MODELS,
      );
      const service = new ModelCatalogService({
        client: { listAgents: vi.fn(async () => []), listModels, getDefaultModel: vi.fn(async () => null) },
        cooldowns: new ProviderCooldownTracker(),
        coldRetryDelayMs: 0,
      });

      // Prime the 30s cache with the partial 162-style catalog (missing opencode-go).
      const cached = await service.listModels("/repo");
      expect(cached.some((m) => m.providerID === "opencode-go")).toBe(false);

      // resolveModelChain must NOT throw model_policy; it auto-hydrates and selects primary.
      const resolved = await service.resolveModelChain({ directory: "/repo", role: "coder", config: cfg });
      expect(resolved.selected).toEqual({ providerID: "opencode-go", modelID: "muse-ember-1.1-free", variant: "max" });
      expect(resolved.fallbackUsed).toBe(false);
      expect(listModels).toHaveBeenCalledWith("/repo", undefined, { hydrate: true });

      // Subsequent call hits the now-hydrated warm cache without re-fetching.
      const callsAfter = listModels.mock.calls.length;
      const again = await service.resolveModelChain({ directory: "/repo", role: "coder", config: cfg });
      expect(again.selected.modelID).toBe("muse-ember-1.1-free");
      expect(listModels.mock.calls.length).toBe(callsAfter);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aom_doctor auto-hydrates a partial catalog so all roles report ready on the first call, and warns on later-resetting active Go account", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-doc-hydrate-"));
    try {
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
        global: { strictModelPolicy: true, autoStartControlCenter: false },
        roles: {
          explorer: { model: "opencode-go/muse-ember-1.1-free#max", fallbacks: [] },
          architect: { model: "opencode-go/deepseek-v4.1-flash#max", fallbacks: [] },
          sentinel: { model: "opencode-go/deepseek-v4.1-flash#max", fallbacks: [] },
          coder: { model: "opencode-go/muse-ember-1.1-free#max", fallbacks: [] },
          designer: { model: "opencode-go/muse-ember-1.1-free#max", fallbacks: [] },
          writer: { model: "opencode-go/muse-ember-1.1-free#high", fallbacks: [] },
          vision: { model: "opencode-go/mimo-v2.6-flash", fallbacks: [] },
        },
      }));
      const listModels = vi.fn(async (_d?: string, _s?: AbortSignal, opts?: { hydrate?: boolean }) =>
        opts?.hydrate ? HYDRATED_MODELS : PARTIAL_MODELS,
      );
      const fakeClient = {
        listAgents: vi.fn(async () => [{ id: "build", name: "Build", mode: "primary" }]),
        listModels,
        getDefaultModel: vi.fn(async () => null),
        listCredentials: vi.fn(async () => []),
      };
      const fakeDaemon = {
        probeHealth: vi.fn(async () => ({ binary: "/usr/bin/opencode", version: "2.5.1", v2Compatible: true, endpoint: { url: "http://127.0.0.1:49374", source: "service" as const } })),
        ensureEndpoint: vi.fn(async () => ({ url: "http://127.0.0.1:49374", source: "service" as const })),
        orphanWarnings: [],
        shutdown: vi.fn(async () => {}),
      };
      const { server, shutdown } = createMaestroServer({
        dataDir: dir,
        daemon: fakeDaemon as never,
        client: fakeClient as never,
      });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test", version: "1.0.0" });
      await Promise.all([server.connect(sT), mcpClient.connect(cT)]);
      try {
        const res = await mcpClient.callTool({ name: "aom_doctor", arguments: {} });
        const body = JSON.parse(((res.content as Array<{ text: string }>)[0]?.text) ?? "{}") as Record<string, any>;
        expect(body.ok).toBe(true);
        expect(body.rolesReady).toBe(true);
        expect(body.roleModelHealth.coder.primaryAvailable).toBe(true);
        expect(body.roleModelHealth.vision.primaryAvailable).toBe(true);
        expect(listModels).toHaveBeenCalledWith(expect.any(String), undefined, { hydrate: true });
      } finally {
        await mcpClient.close();
        await shutdown();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluateGoAccountOrderWarnings enforces soonest-reset-first and formatUnavailableRoleWarning distinguishes missing providers", () => {
    const accountsWrongOrder: GoAccountStatusSummary[] = [
      {
        id: "cred_2", label: "OpenCode 2", active: false, healthy: false, bottleneckPercent: 100,
        rolling: { status: "ok", percent: 0, resetsAt: "2026-12-15T15:48:00.000Z" },
        weekly: { status: "ok", percent: 22, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-27T05:15:12.000Z" },
      },
      {
        id: "cred_3", label: "OpenCode 3", active: false, healthy: true, bottleneckPercent: 86,
        rolling: { status: "ok", percent: 14, resetsAt: "2026-12-15T12:19:00.000Z" },
        weekly: { status: "ok", percent: 26, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "ok", percent: 86, resetsAt: "2027-01-05T10:14:00.000Z" },
      },
      {
        id: "cred_1", label: "OpenCode", active: true, healthy: true, bottleneckPercent: 0,
        rolling: { status: "ok", percent: 0, resetsAt: "2026-12-15T15:43:55.000Z" },
        weekly: { status: "ok", percent: 0, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "ok", percent: 0, resetsAt: "2027-01-11T09:09:19.000Z" },
      },
    ];
    const warns = evaluateGoAccountOrderWarnings(accountsWrongOrder);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("OpenCode 3");
    expect(warns[0]).toContain("resets later than healthy account");
    expect(warns[0]).toContain("soonest-resetting healthy account");

    // When OpenCode 3 (soonest reset) IS active, zero warnings.
    const accountsRightOrder = accountsWrongOrder.map((a) => ({ ...a, active: a.id === "cred_3" }));
    expect(evaluateGoAccountOrderWarnings(accountsRightOrder)).toEqual([]);

    // When depleted OpenCode 2 is active, warning points to OpenCode 3 (earliest healthy reset), NOT 0% OpenCode.
    const accountsDepletedActive = accountsWrongOrder.map((a) => ({ ...a, active: a.id === "cred_2" }));
    const depWarns = evaluateGoAccountOrderWarnings(accountsDepletedActive);
    expect(depWarns).toHaveLength(1);
    expect(depWarns[0]).toContain("quota-exhausted");
    expect(depWarns[0]).toContain("OpenCode 3");

    // Missing provider warning avoids telling agents to overwrite user models.
    const partialMap = new Map(PARTIAL_MODELS.map((m) => [`${m.providerID}/${m.modelID}`, m]));
    const warnText = formatUnavailableRoleWarning({
      role: "coder", baseRole: "coder", model: "opencode-go/muse-ember-1.1-free#max", fallbacks: [],
    } as never, partialMap);
    expect(warnText).toContain('Provider "opencode-go"');
    expect(warnText).toContain("do not replace user models automatically");
  });
});
