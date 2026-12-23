import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeBatch } from "../src/batch.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager, scopesConflict, validateWriteScope } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { abortableSleep } from "../src/opencode/events.js";
import { acquireIndexLock, reclaimIfStale, releaseIndexLock, isOwnerProcessAlive } from "../src/run-log-lock.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { isPathInsideDir, resolveSafeCwd, writeFileAtomic } from "../src/security.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("admission control, SSE resilience & filesystem safety", () => {
  it("keeps modelConcurrency waiters out of batch capacity and tracks real wavesExecuted", async () => {
    const dataDir = makeTmp("aom-a01-data-");
    const workDir = makeTmp("aom-a01-work-");

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: {
        maxConcurrency: 5,
        modelConcurrency: { "mock/slow": 1 },
        allowedExternalRoots: [workDir],
      },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/slow", fallbacks: ["mock/fast1", "mock/fast2"] },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "architect",
      mode: "replace",
      patch: { model: "mock/fast1", fallbacks: [] },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "sentinel",
      mode: "replace",
      patch: { model: "mock/fast2", fallbacks: [] },
    });

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    const startedPrompts: string[] = [];
    const sidByPrompt = new Map<string, string>();
    let seq = 0;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/slow", providerID: "mock", modelID: "slow", name: "Slow", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/fast1", providerID: "mock", modelID: "fast1", name: "Fast1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/fast2", providerID: "mock", modelID: "fast2", name: "Fast2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_a01_${++seq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string, body: { text: string }) => {
        startedPrompts.push(body.text);
        sidByPrompt.set(body.text, sid);
        if (body.text.startsWith("FAST")) {
          setTimeout(() => emit({ type: "session.idle", sessionID: sid }), 10);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: new RunLogStore(dataDir) });

    // A01: Batch maxConcurrency=3; A,B,C use mock/slow (cap=1), D,E use mock/fast1 & mock/fast2.
    // D & E MUST run and finish immediately while A holds mock/slow and B & C wait!
    const batchPromise = executeBatch(runner, {
      maxConcurrency: 3,
      tasks: [
        { id: "A", role: "explorer", cwd: workDir, model: "mock/slow", prompt: "SLOW_A" },
        { id: "B", role: "explorer", cwd: workDir, model: "mock/slow", prompt: "SLOW_B" },
        { id: "C", role: "explorer", cwd: workDir, model: "mock/slow", prompt: "SLOW_C" },
        { id: "D", role: "architect", cwd: workDir, model: "mock/fast1", prompt: "FAST_D" },
        { id: "E", role: "sentinel", cwd: workDir, model: "mock/fast2", prompt: "FAST_E" },
      ],
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(startedPrompts).toContain("SLOW_A");
    expect(startedPrompts).toContain("FAST_D");
    expect(startedPrompts).toContain("FAST_E");
    expect(startedPrompts).not.toContain("SLOW_B");

    emit({ type: "session.idle", sessionID: sidByPrompt.get("SLOW_A")! });
    await new Promise((r) => setTimeout(r, 40));
    emit({ type: "session.idle", sessionID: sidByPrompt.get("SLOW_B")! });
    await new Promise((r) => setTimeout(r, 40));
    emit({ type: "session.idle", sessionID: sidByPrompt.get("SLOW_C")! });

    const res = await batchPromise;
    expect(res.status).toBe("completed");
    expect(res.wavesExecuted).toBe(1);
    expect(res.plannedWaves).toBe(1);

    // A05: Fail-fast in wave 1 of a 3-wave DAG reports wavesExecuted=1, plannedWaves=3
    const failBatch = await executeBatch(runner, {
      failFast: true,
      tasks: [
        { id: "w1", role: "explorer", cwd: workDir, model: "mock/nonexistent", prompt: "fail" },
        { id: "w2", role: "explorer", cwd: workDir, dependsOn: ["w1"], prompt: "skip 2" },
        { id: "w3", role: "explorer", cwd: workDir, dependsOn: ["w2"], prompt: "skip 3" },
      ],
    });
    expect(failBatch.wavesExecuted).toBe(1);
    expect(failBatch.plannedWaves).toBe(3);
  });

  it("computes precise glob non-conflicts, canonical literal locks (./, //, symlinks), and non-git workspace root anchoring", async () => {
    // A02: Disjoint extensions and literal-vs-glob do not falsely conflict
    expect(scopesConflict(["src/*.ts"], ["src/*.md"])).toBe(false);
    expect(scopesConflict(["src/*.ts"], ["src/README.md"])).toBe(false);
    expect(scopesConflict(["src/*.ts"], ["src/app.ts"])).toBe(true);

    // A03: Alternative path spellings and symlinks normalize to one canonical lock
    const ws = makeTmp("aom-a03-ws-");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.symlinkSync(path.join(ws, "src", "app.ts"), path.join(ws, "src", "link.ts"));

    expect(validateWriteScope(ws, ["src/./app.ts", "src//app.ts", "src/link.ts"])).toEqual(["src/app.ts"]);

    const locks = new FileOwnershipLockManager();
    const relA = await locks.acquire(ws, ["src//./app.ts"]);
    let bGotLock = false;
    const pB = locks.acquire(ws, ["src/link.ts"]).then((r) => {
      bGotLock = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(bGotLock).toBe(false);
    relA();
    (await pB)();

    // A04: Non-git nested subdirectories share one lock namespace via authorized workspaceRoots
    const subDir = path.join(ws, "src");
    const relRoot = await locks.acquire(ws, ["src/app.ts"], undefined, [ws]);
    let subGotLock = false;
    const pSub = locks.acquire(subDir, ["app.ts"], undefined, [ws]).then((r) => {
      subGotLock = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(subGotLock).toBe(false);
    relRoot();
    (await pSub)();
  });

  it("enforces cooldown fail-fast, pre-dispatch cooldown recheck, candidate dedupe, bounded cache, and tool-support checks", async () => {
    const dataDir = makeTmp("aom-a06-data-");
    const workDir = makeTmp("aom-a06-work-");

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: {
        model: "mock/no-tools",
        fallbacks: ["mock/m1#bad1", "mock/m1#bad2", "mock/m2"],
        allowedExternalRoots: [workDir],
      },
    });
    const cfg = loadEffectiveConfig({ dataDir });

    let fetchCount = 0;
    const mockClient = {
      listAgents: async () => [],
      listModels: async (): Promise<ModelInfo[]> => {
        fetchCount++;
        return [
          { id: "mock/no-tools", providerID: "mock", modelID: "no-tools", name: "NoTools", isFree: true, supportsTools: false, variants: [] },
          { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
          { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
        ];
      },
      getDefaultModel: async () => null,
    };

    const cooldowns = new ProviderCooldownTracker();
    // A09: Small bounded maxEntries=2
    const catalog = new ModelCatalogService({ client: mockClient, cooldowns, maxEntries: 2 });

    // A10 + A08: no-tools skipped with warning; m1#bad1 and m1#bad2 both collapse to mock/m1 and deduplicate!
    const resolved = await catalog.resolveModelChain({ directory: "/d1", role: "explorer", config: cfg });
    expect(resolved.candidates.map((c) => `${c.providerID}/${c.modelID}`)).toEqual(["mock/m1", "mock/m2"]);
    expect(resolved.warnings.some((w) => /supportsTools=false/i.test(w))).toBe(true);

    // A09: Evicts oldest entry past maxEntries=2
    await catalog.listModels("/d2");
    await catalog.listModels("/d3");
    const beforeRefetch = fetchCount;
    await catalog.listModels("/d1"); // /d1 was evicted, must refetch
    expect(fetchCount).toBe(beforeRefetch + 1);

    // A06: When ALL configured candidates are cooling down, fail cleanly with retry time instead of hammering
    cooldowns.markModelCooldown("mock", "m1", 20_000);
    cooldowns.markModelCooldown("mock", "m2", 15_000);
    await expect(catalog.resolveModelChain({ directory: "/d1", role: "explorer", config: cfg })).rejects.toThrow(
      /rate-limit cooldown.*retry in/i,
    );

    // A07: Cooldown applied while task is queued advances directly to fallback without calling cooled model
    cooldowns.clear("mock");
    const createdModels: string[] = [];
    const runnerClient = {
      ...mockClient,
      listSkills: async () => [],
      listActiveSessions: async () => [],
      createSession: async (req: { model: { providerID: string; modelID: string } }) => {
        createdModels.push(`${req.model.providerID}/${req.model.modelID}`);
        return { id: `ses_a07_${createdModels.length}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async () => undefined,
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    // Mark m1 cooling down right after resolveModelChain starts via a hook on listSkills
    (runnerClient as unknown as { listSkills: () => Promise<[]> }).listSkills = async () => {
      cooldowns.markModelCooldown("mock", "m1", 30_000);
      return [];
    };
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => runnerClient,
      models: new ModelCatalogService({ client: runnerClient, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });
    const res = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "check a07", skills: ["nonexistent"] });
    expect(res.status).toBe("completed");
    expect(createdModels).toEqual(["mock/m2"]);
  });

  it("validates active/diff schemas, wait empty active list, slash modelIDs, SSE EOF backoff, listener cleanup, and frame cap", async () => {
    // A14: abortableSleep removes abort listener on normal timer completion
    let added = 0;
    let removed = 0;
    const fakeSignal = {
      aborted: false,
      addEventListener: () => {
        added++;
      },
      removeEventListener: () => {
        removed++;
      },
    } as unknown as AbortSignal;
    await abortableSleep(10, fakeSignal);
    expect(added).toBe(1);
    expect(removed).toBe(1);

    let sseHits = 0;
    let sseMode: "eof" | "oversized" | "large" = "eof";
    let activeMode: "bad" | "empty" | "map_empty" | "map_running" = "bad";
    let diffMode: "bad" | "ok" = "bad";

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                providerID: "openrouter",
                modelID: "anthropic/claude-sonnet-4",
                name: "Claude Sonnet via OpenRouter",
                capabilities: { tools: true },
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/api/session/active") {
        res.writeHead(200, { "content-type": "application/json" });
        const body =
          activeMode === "bad"
            ? { data: { error: "malformed" } }
            : activeMode === "map_empty"
              ? { data: {} }
              : activeMode === "map_running"
                ? { data: { ses_live: { type: "running" } } }
                : { data: [] };
        res.end(JSON.stringify(body));
        return;
      }
      if (url.pathname.endsWith("/diff")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(diffMode === "bad" ? { data: "not-an-array" } : { data: [] }));
        return;
      }
      if (url.pathname.endsWith("/wait")) {
        // Hold open so refreshIntervalMs triggers active session check (A16)
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, 5000);
        return;
      }
      if (url.pathname === "/api/event") {
        sseHits++;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (sseMode === "eof") {
          res.end(); // immediate clean EOF (A13)
        } else if (sseMode === "large") {
          // S4: ~1.2 MiB tools.shell output frame (OpenCode v2.6.7) fits within the 4 MiB cap.
          const frame = {
            type: "session.tool.completed",
            sessionID: "ses_large",
            properties: { id: "call_large", tool: "shell", output: "z".repeat(1_200_000) },
          };
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
          res.end();
        } else {
          res.write(`data: ${"x".repeat(4_300_000)}`); // > 4 MiB without delimiter (S4)
          res.end();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const client = new OpenCodeClient({ baseUrl: `http://127.0.0.1:${port}` });

    try {
      // A17: Model ID containing "/" keeps providerID prefix cleanly
      const models = await client.listModels();
      expect(models[0]?.id).toBe("openrouter/anthropic/claude-sonnet-4");
      expect(models[0]?.providerID).toBe("openrouter");
      expect(models[0]?.modelID).toBe("anthropic/claude-sonnet-4");

      // A11 & A12: Malformed active / diff payloads throw instead of returning []
      await expect(client.listActiveSessions()).rejects.toThrow(/malformed|unexpected/i);
      await expect(client.getSessionDiff("ses_1")).rejects.toThrow(/non-array/i);

      // OpenCode v2.4+ native map format: {} -> [], { ses_live: { type: "running" } } -> ["ses_live"]
      activeMode = "map_empty";
      expect(await client.listActiveSessions()).toEqual([]);
      activeMode = "map_running";
      expect(await client.listActiveSessions()).toEqual(["ses_live"]);

      // A16: Valid empty active sessions array ends waitSession on refresh
      activeMode = "empty";
      const tWait = Date.now();
      await client.waitSession("ses_done", { refreshIntervalMs: 40 });
      expect(Date.now() - tWait).toBeLessThan(1500);

      // A13: Immediate EOF applies backoff instead of spinning hundreds of reconnects in 250ms
      sseMode = "eof";
      const unsub = client.subscribeEvents(() => undefined);
      await new Promise((r) => setTimeout(r, 280));
      unsub();
      expect(sseHits).toBeLessThanOrEqual(3);

      // S4: ~1.2 MiB session.tool.completed frame is accepted and delivered cleanly
      sseMode = "large";
      const largeEvents: OpenCodeEvent[] = [];
      const unsubLarge = client.subscribeEvents((ev) => largeEvents.push(ev));
      await vi.waitFor(() => expect(largeEvents).toHaveLength(1), { timeout: 3000 });
      unsubLarge();
      expect(largeEvents[0]?.type).toBe("session.tool.completed");
      expect((largeEvents[0]?.properties as { output?: string } | undefined)?.output).toHaveLength(1_200_000);

      // A15 + D054 + S4: Oversized SSE frame (>4 MiB without delimiter) is safely rejected/reconnected without delivering garbage
      const oversizedEvents: unknown[] = [];
      sseMode = "oversized";
      const hitsBeforeOversized = sseHits;
      const unsubBig = client.subscribeEvents((ev) => oversizedEvents.push(ev));
      await vi.waitFor(() => expect(sseHits).toBeGreaterThanOrEqual(hitsBeforeOversized + 2), { timeout: 6000 });
      unsubBig();
      expect(oversizedEvents).toEqual([]);
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails closed when no trusted root exists, preserves workspace dir perms, allows ..cache, and cleans failed temp files", () => {
    const dir = makeTmp("aom-a18-ws-");
    const pluginDir = makeTmp("aom-a18-plugin-");

    // A18: When fallbackCwd is invalid ("/") and no mcpRoots/externalRoots exist, explicitCwd MUST be rejected
    expect(() => resolveSafeCwd({ explicitCwd: dir, fallbackCwd: "/" })).toThrow(/no trusted MCP workspace root/i);
    // A19: Explicit cwd pointing to pluginRoot is rejected
    expect(() => resolveSafeCwd({ explicitCwd: pluginDir, pluginRoot: pluginDir })).toThrow(/forbidden/i);

    // A21: Valid filename starting with ".." inside workspace is allowed
    const dotDotFile = path.join(dir, "..cache");
    fs.writeFileSync(dotDotFile, "ok", "utf8");
    expect(isPathInsideDir(dotDotFile, dir)).toBe(true);
    expect(isPathInsideDir(path.join(dir, "..", "escape"), dir)).toBe(false);

    // A20: Workspace config write preserves project directory permissions (does not chmod 0700)
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o755);
      const dataDir = makeTmp("aom-a20-data-");
      applyRoleConfigPatch({
        dataDir,
        cwd: dir,
        scope: "workspace",
        role: "explorer",
        mode: "replace",
        patch: { variant: "low" },
      });
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    }

    // A22: Failed atomic rename cleans up temporary .tmp file
    const targetAsDir = path.join(dir, "existing-dir");
    fs.mkdirSync(targetAsDir);
    expect(() => writeFileAtomic(targetAsDir, "data", { privateDir: false })).toThrow();
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});
