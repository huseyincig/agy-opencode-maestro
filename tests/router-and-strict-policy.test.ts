import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  applyRoleConfigPatch,
  ensureUserConfigFile,
  getUserConfigPath,
  loadEffectiveConfig,
} from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { analyzeTaskRouting, autoSelectRelevantSkills, classifyEffort, classifyRole } from "../src/router.js";
import { createMaestroServer } from "../src/server.js";
import type { SkillRecord } from "../src/skills.js";
import type { ModelInfo } from "../src/types.js";

describe("strict main+fallback policy, first-class config & deterministic task router", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-route-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks unconfigured catalog models and ad-hoc overrides under default strictModelPolicy", async () => {
    const models: ModelInfo[] = [
      {
        id: "anthropic/claude-opus-5",
        providerID: "anthropic",
        modelID: "claude-opus-5",
        name: "Expensive Opus",
        isFree: false,
        supportsTools: true,
        variants: ["high"],
      },
      {
        id: "opencode/random-free",
        providerID: "opencode",
        modelID: "random-free",
        name: "Random Free",
        isFree: true,
        supportsTools: true,
        variants: [],
      },
    ];
    const fakeClient = {
      async listAgents() {
        return [];
      },
      async listModels() {
        return models;
      },
      async getDefaultModel() {
        return { providerID: "anthropic", modelID: "claude-opus-5" };
      },
    };
    const svc = new ModelCatalogService({
      client: fakeClient as never,
      cooldowns: new ProviderCooldownTracker(),
    });
    const cfg = loadEffectiveConfig({ dataDir });
    expect(cfg.strictModelPolicy).toBe(true);
    expect(cfg.allowAdHocModelOverride).toBe(false);

    // Must throw instead of falling back to anthropic/claude-opus-5 or opencode/random-free
    await expect(
      svc.resolveModelChain({
        directory: workDir,
        role: "explorer",
        config: cfg,
        userConfigPath: getUserConfigPath(dataDir),
      }),
    ).rejects.toThrow(/strict model policy/i);

    // Ad-hoc model override outside configured main/fallbacks must be rejected immediately
    await expect(
      svc.resolveModelChain({
        directory: workDir,
        role: "explorer",
        config: cfg,
        explicitModel: "anthropic/claude-opus-5",
      }),
    ).rejects.toThrow(/blocked by strict model policy/i);
  });

  it("applies preferredVariant when supported and preserves fallback variant when unsupported", async () => {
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
        variants: ["low", "medium", "high", "xhigh"],
      },
    ];
    const fakeClient = {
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
    const svc = new ModelCatalogService({
      client: fakeClient as never,
      cooldowns: new ProviderCooldownTracker(),
    });
    const cfg = loadEffectiveConfig({ dataDir });

    // Primary supports "max" (architect deep effort) -> uses max
    const deepRes = await svc.resolveModelChain({
      directory: workDir,
      role: "architect",
      config: cfg,
      preferredVariant: "max",
    });
    expect(deepRes.selected).toEqual({
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      variant: "max",
    });
    // Fallback candidate (muse-spark#xhigh) does NOT support "max", so it MUST preserve its own configured "xhigh"
    const fallbackCandidate = deepRes.candidates.find((c) => c.modelID === "muse-spark-1.3-contributor");
    expect(fallbackCandidate).toEqual({
      providerID: "opencode-go",
      modelID: "muse-spark-1.3-contributor",
      variant: "xhigh",
    });

    // Explicit allowlisted model with custom variant is permitted
    const allowlistedOverride = await svc.resolveModelChain({
      directory: workDir,
      role: "architect",
      config: cfg,
      explicitModel: "opencode-go/muse-spark-1.3-contributor#medium",
    });
    expect(allowlistedOverride.selected).toEqual({
      providerID: "opencode-go",
      modelID: "muse-spark-1.3-contributor",
      variant: "medium",
    });
  });

  it("auto-materializes config.json safely, supports explicit variant + variantsByEffort, and blocks workspace policy weakening", () => {
    const first = ensureUserConfigFile(dataDir);
    expect(first.created).toBe(true);
    expect(fs.existsSync(first.configPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(first.configPath).mode & 0o777).toBe(0o600);
    }

    // Second call must not clobber user edits
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { variant: "none", variantsByEffort: { deep: "high" } },
    });
    const second = ensureUserConfigFile(dataDir);
    expect(second.created).toBe(false);

    // Workspace config cannot weaken strictModelPolicy or enable allowAdHocModelOverride
    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({
        global: { strictModelPolicy: false, allowAdHocModelOverride: true, autoRouting: false },
        roles: { explorer: { variant: "high" } },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(eff.strictModelPolicy).toBe(true);
    expect(eff.allowAdHocModelOverride).toBe(false);
    expect(eff.autoRouting).toBe(false);
    expect(eff.roles.explorer.variant).toBe("high");
    expect(eff.roles.explorer.model).toBe("opencode-go/beam-contributor#high");
    expect(eff.warnings.some((w) => w.includes("strictModelPolicy"))).toBe(true);
    expect(eff.warnings.some((w) => w.includes("allowAdHocModelOverride"))).toBe(true);

    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        cwd: workDir,
        scope: "workspace",
        mode: "replace",
        patch: { strictModelPolicy: false },
      }),
    ).toThrow(/workspace/i);

    // mode="init" preserves custom user fields while filling missing defaults
    fs.writeFileSync(
      first.configPath,
      JSON.stringify({ roles: { explorer: { model: "opencode-go/mimo-v2.6-flash" } } }),
    );
    const initialized = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "init",
      patch: {},
    });
    expect(initialized.effective.roles.explorer.model).toBe("opencode-go/mimo-v2.6-flash");
    const rawSaved = JSON.parse(fs.readFileSync(first.configPath, "utf8"));
    expect(rawSaved.global.strictModelPolicy).toBe(true);
    expect(rawSaved.roles.architect.variantsByEffort.deep).toBe("max");
    expect(rawSaved.roles.designer.variantsByEffort.deep).toBe("xhigh");
    expect(rawSaved.roles.sentinel.defaultSkills).toEqual(["security-assessment"]);
  });

  it("classifies English and Turkish task prompts, efforts, and auto-selected skills deterministically", () => {
    expect(classifyRole({ prompt: "Run npm test and summarize failing tests" }).role).toBe("coder");
    expect(classifyRole({ prompt: "Testleri çalıştır ve derleme hatalarını özetle" }).role).toBe("coder");
    expect(classifyRole({ prompt: "Update README.md with the new configuration schema" }).role).toBe("writer");
    expect(classifyRole({ prompt: "docs/OVERVIEW.md dosyasına mimari rapor oluştur" }).role).toBe("writer");
    expect(classifyRole({ prompt: "Do a security audit and threat model for privilege escalation" }).role).toBe("sentinel");
    expect(classifyRole({ prompt: "Bu kodda güvenlik denetimi yap ve açık ara" }).role).toBe("sentinel");
    expect(classifyRole({ prompt: "Perform an architecture review of component boundaries and trade-offs" }).role).toBe("architect");
    expect(classifyRole({ prompt: "Design a responsive dashboard modal with accessible keyboard navigation" }).role).toBe("designer");
    expect(classifyRole({ prompt: "Inspect this screenshot for visual hierarchy and overflow defects" }).role).toBe("vision");
    expect(classifyRole({ prompt: "Research https://opencode.ai/docs/server latest version" }).role).toBe("explorer");
    expect(classifyRole({ prompt: "Kod tabanını tara ve modül bağımlılık haritasını çıkar" }).role).toBe("explorer");
    expect(classifyRole({ prompt: "Check src/index.ts", gitDiffScope: { mode: "working-tree" } }).role).toBe("architect");
    expect(classifyRole({ prompt: "Check auth security vulnerabilities", gitDiffScope: { mode: "working-tree" } }).role).toBe("sentinel");
    expect(classifyRole({ prompt: "Update button styles", writeScope: ["src/ui/Button.tsx"] }).role).toBe("designer");
    // Ambiguous prompt safely falls back to read-only explorer
    expect(classifyRole({ prompt: "hello world" }).role).toBe("explorer");

    expect(classifyEffort({ prompt: "Quick list of exported functions", resolvedRole: "explorer" }).effort).toBe("fast");
    expect(classifyEffort({ prompt: "Derin güvenlik ve mimari analiz yap", resolvedRole: "sentinel" }).effort).toBe("deep");
    expect(
      classifyEffort({
        prompt: "Inspect these files",
        resolvedRole: "explorer",
        contextFiles: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
      }).effort,
    ).toBe("deep");

    const skills: SkillRecord[] = [
      {
        name: "agy-opencode-maestro",
        description: "Orchestrate OpenCode v2 workers and security audit",
        source: "global",
        excerpt: "Maestro delegation playbook",
      },
      {
        name: "sqlite-durability",
        description: "SQLite WAL transactions, migrations, and FTS5 durability",
        source: "project",
        excerpt: "SQLite WAL and FTS5",
      },
    ];
    const picked = autoSelectRelevantSkills("Audit our SQLite WAL transactions and FTS5 migrations", skills);
    expect(picked).toContain("sqlite-durability");
    expect(picked).not.toContain("agy-opencode-maestro");

    const cfg = loadEffectiveConfig({ dataDir });
    const decision = analyzeTaskRouting({
      prompt: "Kapsamlı mimari inceleme yap ve SQLite WAL migrations değerlendir",
      config: cfg,
      discoveredSkills: skills,
    });
    expect(decision.resolvedRole).toBe("architect");
    expect(decision.resolvedEffort).toBe("deep");
    expect(decision.preferredVariant).toBe("max");
    expect(decision.autoSelectedSkills).toContain("sqlite-durability");
  });

  it("wires role='auto', effort='auto', strict policy, and configPaths end-to-end through MCP tools", async () => {
    const createdSessions: Array<{ model?: { providerID: string; id: string; variant?: string }; role?: string }> = [];
    const sseStreams: http.ServerResponse[] = [];

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.6" }));
        return;
      }
      if (req.method === "GET" && (url.pathname === "/api/agent" || url.pathname === "/api/skill")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "beam-contributor",
                providerID: "opencode-go",
                name: "Beam Contributor",
                capabilities: { tools: true },
                variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
              },
              {
                id: "deepseek-v4.1-flash",
                providerID: "opencode-go",
                name: "DeepSeek Flash",
                capabilities: { tools: true },
                variants: { low: {}, high: {}, max: {} },
              },
              {
                id: "hy4-flash",
                providerID: "opencode-go",
                name: "HY4 Flash",
                capabilities: { tools: true },
                variants: { none: {}, high: {} },
              },
              {
                id: "mimo-v2.6-flash",
                providerID: "opencode-go",
                name: "MiMo Flash",
                capabilities: { tools: true },
                variants: {},
              },
              {
                id: "muse-spark-1.3-contributor",
                providerID: "opencode-go",
                name: "Muse Spark",
                capabilities: { tools: true },
                variants: { low: {}, high: {}, xhigh: {} },
              },
              {
                id: "claude-opus-5",
                providerID: "anthropic",
                name: "Opus",
                capabilities: { tools: true },
                variants: { high: {} },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/model/default") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { providerID: "anthropic", id: "claude-opus-5" } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sseStreams.push(res);
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        createdSessions.push({ model: body.model, role: body.metadata?.role });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `ses_r_${createdSessions.length}` } }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/prompt")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "m1" } }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { status: "idle" } }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/context")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ info: { role: "assistant" }, parts: [{ type: "text", text: "Auto-routed result OK." }] }],
          }),
        );
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ocClient = new OpenCodeClient({ baseUrl, headers: {} });
    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: baseUrl, headers: {}, source: "env" as const }),
      probeHealth: async () => ({
        binary: null,
        version: "2.4.6",
        v2Compatible: true,
        endpoint: { url: baseUrl, headers: {}, source: "env" as const },
      }),
      shutdown: async () => {},
    };

    const { server: mcpSrv, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "route-test", version: "1.0.0" });
    await Promise.all([mcpSrv.connect(st), mcpClient.connect(ct)]);

    try {
      // Auto-created config.json exists immediately on server startup
      expect(fs.existsSync(getUserConfigPath(dataDir))).toBe(true);
      // Authorize temp workDir in user config (N13)
      const userCfgPath = getUserConfigPath(dataDir);
      const parsedCfg = JSON.parse(fs.readFileSync(userCfgPath, "utf8")) as Record<string, Record<string, unknown>>;
      parsedCfg.global = { ...(parsedCfg.global ?? {}), allowedExternalRoots: [workDir] };
      fs.writeFileSync(userCfgPath, JSON.stringify(parsedCfg, null, 2));

      // aom_doctor and aom_list_roles expose configPaths and strict policy flags
      const docRes = await mcpClient.callTool({ name: "aom_doctor", arguments: { cwd: workDir } });
      const doc = JSON.parse((docRes.content as Array<{ text: string }>)[0].text);
      expect(doc.strictModelPolicy).toBe(true);
      expect(doc.configPaths.user).toBe(getUserConfigPath(dataDir));

      const rolesRes = await mcpClient.callTool({ name: "aom_list_roles", arguments: { cwd: workDir } });
      const roles = JSON.parse((rolesRes.content as Array<{ text: string }>)[0].text);
      expect(roles.configPaths.user).toBe(getUserConfigPath(dataDir));
      expect(roles.roles.explorer.variantsByEffort).toEqual({ fast: "high", balanced: "xhigh", deep: "max" });

      // Omit role completely -> auto-routes security audit prompt to sentinel (deepseek-v4.1-flash#max) + deep effort
      const autoRes = await mcpClient.callTool({
        name: "aom_delegate_task",
        arguments: { prompt: "Perform a thorough security audit of our auth logic", cwd: workDir },
      });
      const autoBody = JSON.parse((autoRes.content as Array<{ text: string }>)[0].text);
      expect(autoBody.status).toBe("completed");
      expect(autoBody.role).toBe("sentinel");
      expect(autoBody.modelUsed).toBe("opencode-go/deepseek-v4.1-flash#max");
      expect(autoBody.routing.resolvedRole).toBe("sentinel");
      expect(autoBody.routing.resolvedEffort).toBe("deep");
      expect(createdSessions[0]).toEqual({
        model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
        role: "sentinel",
      });

      // Quick scan -> auto-routes to explorer + fast effort (high variant)
      const fastRes = await mcpClient.callTool({
        name: "aom_delegate_task",
        arguments: { role: "auto", prompt: "Quick scan to list exported functions in src/", cwd: workDir },
      });
      const fastBody = JSON.parse((fastRes.content as Array<{ text: string }>)[0].text);
      expect(fastBody.role).toBe("explorer");
      expect(fastBody.modelUsed).toBe("opencode-go/beam-contributor#high");
      expect(fastBody.routing.resolvedEffort).toBe("fast");

      // Ad-hoc unconfigured model is rejected
      const blockedRes = await mcpClient.callTool({
        name: "aom_delegate_task",
        arguments: { role: "explorer", prompt: "Explore repo", cwd: workDir, model: "anthropic/claude-opus-5" },
      });
      expect(blockedRes.isError).toBe(true);
      const blockedBody = JSON.parse((blockedRes.content as Array<{ text: string }>)[0].text);
      expect(blockedBody.error).toMatch(/strict model policy/i);
    } finally {
      await mcpClient.close();
      await shutdown();
      ocClient.close();
      for (const s of sseStreams) if (!s.writableEnded) s.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
