import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPathInsideDir, redactValue } from "../src/security.js";
import { discoverSkills } from "../src/skills.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createMaestroServer } from "../src/server.js";
import type { ModelInfo } from "../src/types.js";

describe("runner edge cases, symlinks, caching & cancellation", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-pol-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks dangling symlinks pointing outside cwd and redacts camelCase secret keys", () => {
    const dangling = path.join(workDir, "dangling.md");
    fs.symlinkSync(path.join(tmpDir, "nonexistent-outside-dir", "target.md"), dangling);
    expect(isPathInsideDir(dangling, workDir)).toBe(false);

    const redacted = redactValue({
      accessToken: "tok_abc",
      refreshToken: "ref_xyz",
      clientSecret: "sec_123",
      serverPassword: "pw_999",
      privateKey: "key_456",
      safeField: "visible",
    });
    expect(redacted.accessToken).toBe("[REDACTED]");
    expect(redacted.refreshToken).toBe("[REDACTED]");
    expect(redacted.clientSecret).toBe("[REDACTED]");
    expect(redacted.serverPassword).toBe("[REDACTED]");
    expect(redacted.privateKey).toBe("[REDACTED]");
    expect(redacted.safeField).toBe("visible");
  });

  it("blocks symlinked project skills root escaping repo and parses EOF frontmatter without trailing newline", () => {
    const repo = path.join(tmpDir, "repo");
    const outsideSkills = path.join(tmpDir, "outside-skills");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(outsideSkills, "sneaky"), { recursive: true });
    fs.writeFileSync(
      path.join(outsideSkills, "sneaky", "SKILL.md"),
      "---\nname: sneaky\ndescription: Outside\n---\nBad",
    );
    fs.symlinkSync(outsideSkills, path.join(repo, ".agents", "skills"));

    // Also add a valid skill under .opencode/skills with NO trailing newline after closing ---
    fs.mkdirSync(path.join(repo, ".opencode", "skills", "eof-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".opencode", "skills", "eof-skill", "SKILL.md"),
      "---\nname: eof-skill\ndescription: Works at EOF\n---",
    );

    const res = discoverSkills({ cwd: repo, globalDirs: [] });
    expect(res.skills.find((s) => s.name === "sneaky")).toBeUndefined();
    expect(res.skippedDefinitions.some((s) => s.reason.toLowerCase().includes("symlink"))).toBe(true);
    const eof = res.skills.find((s) => s.name === "eof-skill");
    expect(eof?.description).toBe("Works at EOF");
  });

  it("keys model cache by directory, deduplicates concurrent fetches, and excludes non-chat models from fallback", async () => {
    let fetchCalls = 0;
    const fakeClient = {
      async listAgents() {
        return [];
      },
      async listModels(dir: string): Promise<ModelInfo[]> {
        fetchCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return [
          {
            id: "embed/text-embedding-3",
            providerID: "embed",
            modelID: "text-embedding-3",
            name: "Embedding",
            isFree: true,
            supportsTools: false,
            variants: [],
          },
          {
            id: dir.endsWith("dirB") ? "custom/model-b" : "custom/model-a",
            providerID: "custom",
            modelID: dir.endsWith("dirB") ? "model-b" : "model-a",
            name: "Chat Model",
            isFree: false,
            supportsTools: true,
            variants: [],
          },
        ];
      },
      async getDefaultModel() {
        return null;
      },
    };

    const cooldowns = new ProviderCooldownTracker();
    const svc = new ModelCatalogService({ client: fakeClient as never, cooldowns, ttlMs: 30_000 });
    const dirA = path.join(tmpDir, "dirA");
    const dirB = path.join(tmpDir, "dirB");

    // Concurrent calls for dirA share a single fetch
    const [l1, l2] = await Promise.all([svc.listModels(dirA), svc.listModels(dirA)]);
    expect(fetchCalls).toBe(1);
    expect(l1.some((m) => m.id === "custom/model-a")).toBe(true);
    expect(l2.some((m) => m.id === "custom/model-a")).toBe(true);

    // Different directory fetches its own catalog
    const lB = await svc.listModels(dirB);
    expect(fetchCalls).toBe(2);
    expect(lB.some((m) => m.id === "custom/model-b")).toBe(true);

    // Strict default blocks unconfigured catalog models; opt-in permissive mode skips non-tool/embedding models
    const strictCfg = loadEffectiveConfig({ dataDir });
    await expect(
      svc.resolveModelChain({ directory: dirA, role: "explorer", config: strictCfg }),
    ).rejects.toThrow(/strict model policy/i);

    applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", patch: { strictModelPolicy: false } });
    const permissiveCfg = loadEffectiveConfig({ dataDir });
    const resolved = await svc.resolveModelChain({ directory: dirA, role: "explorer", config: permissiveCfg });
    expect(resolved.selected.modelID).toBe("model-a");
  });

  it("tolerates unknown keys / huge maxConcurrency in .agy-opencode.json and preserves inherited defaults on mode='remove'", () => {
    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({
        unknownTopLevel: true,
        global: { maxConcurrency: 9999 },
        roles: {
          explorer: { model: "opencode-go/deepseek-v4.1-flash", extraFutureField: 123 },
        },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workDir });
    // Valid safe field MUST still apply despite unknown fields and huge maxConcurrency
    expect(eff.roles.explorer.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(eff.maxConcurrency).toBe(5);
    expect(eff.warnings.length).toBeGreaterThan(0);

    // mode="remove" on an unset inherited array removes ONLY that entry instead of wiping to []
    const patched = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "remove",
      patch: { fallbacks: ["opencode/hy4-flash-free#high"] },
    });
    expect(patched.effective.roles.explorer.fallbacks).not.toContain("opencode/hy4-flash-free#high");
    expect(patched.effective.roles.explorer.fallbacks.length).toBeGreaterThan(0);
  });

  it("tracks receiving_reasoning phase, validates aom_start_task(tasks[]) atomically, and honors MCP notifications/cancelled", async () => {
    const sseStreams: http.ServerResponse[] = [];
    let sessionCreates = 0;
    let promptsSent = 0;
    let interruptedCount = 0;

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
            data: [{ id: "muse-ember-1.1", providerID: "opencode-go", name: "Muse Ember", capabilities: { tools: true } }],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/model/default") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: null }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sseStreams.push(res);
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        const id = `ses_p_${++sessionCreates}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }
      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        promptsSent++;
        const sid = decodeURIComponent(promptMatch[1]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "m1" } }));
        // Emit reasoning delta, then hold open until cancelled
        setTimeout(() => {
          for (const s of sseStreams) {
            if (!s.writableEnded) {
              s.write(`data: ${JSON.stringify({ type: "session.reasoning.delta", data: { sessionID: sid, delta: "deep thought" } })}\n\n`);
            }
          }
        }, 15);
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/interrupt")) {
        interruptedCount++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ interrupted: true }));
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
      probeHealth: async () => ({ binary: null, version: "2.4.6", v2Compatible: true, endpoint: { url: baseUrl, headers: {}, source: "env" as const } }),
      shutdown: async () => {},
    };
    const { server: mcpSrv, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "pol-client", version: "1.0.0" });
    await Promise.all([mcpSrv.connect(st), mcpClient.connect(ct)]);

    try {
      // Atomic aom_start_task(tasks[]) pre-validation: bad 2nd item must NOT launch 1st item
      const badStart = await mcpClient.callTool({
        name: "aom_start_task",
        arguments: {
          tasks: [
            { role: "explorer", prompt: "Good 1", cwd: workDir },
            { role: "explorer", prompt: "Bad 2", cwd: workDir, contextFiles: ["../../escape.ts"] },
          ],
        },
      });
      expect(badStart.isError).toBe(true);
      expect(sessionCreates).toBe(0);

      // Start a task and wait deterministically for phase === "receiving_reasoning"
      const startedRes = await mcpClient.callTool({
        name: "aom_start_task",
        arguments: { role: "explorer", prompt: "Think", cwd: workDir, timeoutMs: 5000 },
      });
      const started = JSON.parse((startedRes.content as Array<{ text: string }>)[0].text);
      let snap: { phase?: string } = {};
      const phaseDeadline = Date.now() + 3000;
      while (Date.now() < phaseDeadline) {
        const statusRes = await mcpClient.callTool({
          name: "aom_task_status",
          arguments: { taskId: started.taskId },
        });
        snap = JSON.parse((statusRes.content as Array<{ text: string }>)[0].text);
        if (snap.phase === "receiving_reasoning") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(snap.phase).toBe("receiving_reasoning");

      await mcpClient.callTool({ name: "aom_cancel_task", arguments: { taskId: started.taskId } });

      // MCP notifications/cancelled aborts in-flight aom_delegate_task and interrupts OpenCode session
      const beforeInterrupts = interruptedCount;
      const beforePrompts = promptsSent;
      const ac = new AbortController();
      const delegatePromise = mcpClient.callTool(
        { name: "aom_delegate_task", arguments: { role: "explorer", prompt: "Cancel me", cwd: workDir, timeoutMs: 10000 } },
        undefined,
        { signal: ac.signal },
      );
      const promptDeadline = Date.now() + 3000;
      while (promptsSent === beforePrompts && Date.now() < promptDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      ac.abort("user-cancelled");
      await expect(delegatePromise).rejects.toThrow();
      const interruptDeadline = Date.now() + 3000;
      while (interruptedCount <= beforeInterrupts && Date.now() < interruptDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(interruptedCount).toBeGreaterThan(beforeInterrupts);
    } finally {
      await mcpClient.close();
      await shutdown();
      ocClient.close();
      for (const s of sseStreams) if (!s.writableEnded) s.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    void RunLogStore;
    void TaskRunner;
  });
});
