import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { executeBatch } from "../src/batch.js";
import { applyRoleConfigPatch, getUserConfigPath, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { verifyOpencodeServeProcess } from "../src/opencode/daemon.js";
import { auditCoderDiff, compileRolePermissions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { resolveSafeCwd } from "../src/security.js";
import { createMaestroServer } from "../src/server.js";
import { classifyErrorCategory, extractStructuredOutput } from "../src/structured.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "other.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("policy boundaries, worktree config & runtime observability", () => {
  it("loads uncommitted .agy-opencode.json from original cwd in worktrees and supports worktree listing & cleanup", async () => {
    const dataDir = makeTmp("aom-m07-data-");
    const workDir = makeTmp("aom-m07-repo-");
    initGitRepo(workDir);

    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({ roles: { coder: { instructions: "UNCOMMITTED-WORKSPACE-MARKER" } } }),
      "utf8",
    );

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    let capturedInstruction = "";
    let createdInDir = "";
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async (req: { directory: string }) => {
        createdInDir = req.directory;
        return { id: "ses_wt" };
      },
      putSessionInstruction: async (_sid: string, key: string, value: string) => {
        if (key === "agy-role") capturedInstruction = value;
      },
      promptSession: async () => {
        fs.writeFileSync(path.join(createdInDir, "src", "app.ts"), "export const a = 42;\n", "utf8");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "updated" }] }],
      getSessionDiff: async () => [{ path: "src/app.ts" }],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    const res = await runner.runSync({ role: "coder", cwd: workDir, useWorktree: true, prompt: "refactor in worktree" });
    expect(res.status).toBe("completed");
    expect(res.worktreePath).toBeTruthy();
    expect(createdInDir).toBe(res.worktreePath);
    expect(capturedInstruction).toContain("UNCOMMITTED-WORKSPACE-MARKER");

    const wts = runner.listWorktrees();
    expect(wts.some((w) => w.taskId === res.taskId && w.dirty)).toBe(true);
    expect(() => runner.cleanupWorktree(res.taskId)).toThrow(/uncommitted changes/i);
    const cleaned = runner.cleanupWorktree(res.taskId, { force: true });
    expect(cleaned.removed).toBe(true);
    expect(runner.listWorktrees().some((w) => w.taskId === res.taskId)).toBe(false);
  });

  it("fails and blocks DAG on boundary violation, intersects writeScope, maps interrupted to cancelled, and aggregates observability & fallback tokens", async () => {
    const dataDir = makeTmp("aom-m11-data-");
    const workDir = makeTmp("aom-m11-work-");
    initGitRepo(workDir);

    expect(() =>
      compileRolePermissions("coder", {
        allowedWriteGlobs: ["src/**"],
        writeScope: ["docs/readme.md"],
      }),
    ).toThrow(/exceeds user allowedWriteGlobs/i);
    expect(auditCoderDiff(workDir, ["docs/readme.md"], ["src/**"], ["src/**"]).violations.length).toBeGreaterThan(0);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/p1", fallbacks: ["mock/p2"], allowedExternalRoots: [workDir] },
    });
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/p1", fallbacks: ["mock/p2"] },
    });

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let mode: "boundary" | "interrupted" | "retry-sum" = "boundary";
    let sessionCount = 0;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/p1", providerID: "mock", modelID: "p1", name: "P1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/p2", providerID: "mock", modelID: "p2", name: "P2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_${++sessionCount}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (mode === "interrupted") {
          setTimeout(() => emit({ type: "session.execution.interrupted", sessionID: sid }), 10);
        } else if (mode === "retry-sum" && sid === "ses_3") {
          throw new OpenCodeHttpError(429, "rate limit");
        } else {
          setTimeout(() => emit({ type: "session.execution.succeeded", sessionID: sid }), 10);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => {
        if (mode === "retry-sum" && sid === "ses_3") {
          return [{ info: { role: "assistant", tokens: { input: 100, output: 20 }, cost: 0.01 }, parts: [] }];
        }
        return [
          {
            info: {
              role: "assistant",
              providerID: "mock",
              modelID: "p2",
              tokens: { input: 200, output: 50 },
              cost: 0.02,
            },
            parts: [
              { type: "tool", tool: "skill", input: { name: "ae-test" } },
              { type: "tool", tool: "bash", input: { command: "npm test" }, state: { metadata: { exit: 0 }, output: "Tests 5 passed" } },
              { type: "text", text: "Tests 5 passed" },
            ],
          },
        ];
      },
      getSessionDiff: async () => (mode === "boundary" ? [{ path: "src/other.ts" }] : []),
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
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    mode = "boundary";
    const batch = await executeBatch(runner, {
      tasks: [
        { id: "a", role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "edit a" },
        { id: "b", role: "explorer", cwd: workDir, dependsOn: ["a"], prompt: "verify after a" },
      ],
    });
    expect(batch.results[0].status).toBe("failed");
    expect(batch.results[0].boundaryViolation).toBe(true);
    expect(batch.results[0].errorCategory).toBe("boundary_violation");
    expect(batch.results[0].filesChanged).toEqual(["src/other.ts"]);
    expect(batch.results[1].status).toBe("failed");
    expect(batch.results[1].error).toMatch(/Skipped/i);

    mode = "interrupted";
    const intRes = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "scan" });
    expect(intRes.status).toBe("cancelled");
    expect(intRes.errorCategory).toBe("cancelled");

    mode = "retry-sum";
    const retryRes = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/app.ts"], prompt: "run tests" });
    expect(retryRes.status).toBe("completed");
    expect(retryRes.fallbackUsed).toBe(true);
    expect(retryRes.tokens.input).toBe(300);
    expect(retryRes.tokens.output).toBe(70);
    expect(retryRes.costUsd).toBeCloseTo(0.03, 5);
    expect(retryRes.actualModelUsed).toBe("mock/p2");
    expect(retryRes.skillsUsed).toEqual(["ae-test"]);
    expect(typeof retryRes.queueMs).toBe("number");
    expect(typeof retryRes.executionMs).toBe("number");
    expect(retryRes.structured?.verification?.verifiedByToolEvents).toBe(true);
    expect(retryRes.structured?.verification?.verifiedCommands?.[0]?.exitCode).toBe(0);
  });

  it("validates explicit invalid variant, isolates fallback variants, and keeps fallback chain on explicit allowlisted model", async () => {
    const dataDir = makeTmp("aom-m15-data-");
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/primary", fallbacks: ["mock/fb#medium"] },
    });
    const cfg = loadEffectiveConfig({ dataDir });

    const mockClient = {
      listAgents: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/primary", providerID: "mock", modelID: "primary", name: "Primary", isFree: true, supportsTools: true, variants: ["low", "high"] },
        { id: "mock/fb", providerID: "mock", modelID: "fb", name: "FB", isFree: true, supportsTools: true, variants: ["medium", "high"] },
      ],
      getDefaultModel: async () => null,
    };
    const svc = new ModelCatalogService({ client: mockClient, cooldowns: new ProviderCooldownTracker() });

    await expect(
      svc.resolveModelChain({ directory: "", role: "explorer", config: cfg, explicitModel: "mock/primary#bogus" }),
    ).rejects.toThrow(/does not support requested variant "bogus"/i);

    const chain = await svc.resolveModelChain({
      directory: "",
      role: "explorer",
      config: cfg,
      preferredVariant: "high",
    });
    expect(chain.candidates[0]).toEqual({ providerID: "mock", modelID: "primary", variant: "high" });
    expect(chain.candidates[1]).toEqual({ providerID: "mock", modelID: "fb", variant: "medium" });

    const explicitWithFb = await svc.resolveModelChain({
      directory: "",
      role: "explorer",
      config: cfg,
      explicitModel: "mock/primary#low",
    });
    expect(explicitWithFb.candidates.map((c) => `${c.providerID}/${c.modelID}`)).toEqual(["mock/primary", "mock/fb"]);

    const explicitStrict = await svc.resolveModelChain({
      directory: "",
      role: "explorer",
      config: cfg,
      explicitModel: "mock/primary#low",
      strictExplicitModel: true,
    });
    expect(explicitStrict.candidates.map((c) => `${c.providerID}/${c.modelID}`)).toEqual(["mock/primary"]);
  });

  it("enforces PID check, tool-verified exitCode, external cwd guard, single-owner retention, and MCP policy separation", async () => {
    expect(verifyOpencodeServeProcess(process.pid)).toBe(false);

    const ver = extractStructuredOutput("coder", "Tests 10 passed", [{ command: "npm test", exitCode: 1 }]);
    expect(ver?.verification?.verifiedByToolEvents).toBe(true);
    expect(ver?.verification?.ok).toBe(false);
    const textOnly = extractStructuredOutput("coder", "Tests 10 passed");
    expect(textOnly?.verification?.verifiedByToolEvents).toBe(false);
    expect(classifyErrorCategory({ status: "timed_out" })).toBe("timeout");
    expect(classifyErrorCategory({ status: "failed", boundaryViolation: true })).toBe("boundary_violation");

    const rootDir = makeTmp("aom-m19-root-");
    const outsideDir = makeTmp("aom-m19-out-");
    const rootUri = pathToFileURL(rootDir).href;
    expect(() => resolveSafeCwd({ explicitCwd: outsideDir, mcpRoots: [rootUri] })).toThrow(
      /outside the active MCP workspace roots/i,
    );
    expect(resolveSafeCwd({ explicitCwd: outsideDir, mcpRoots: [rootUri], allowedExternalRoots: [outsideDir] })).toBe(
      fs.realpathSync(outsideDir),
    );
    expect(resolveSafeCwd({ explicitCwd: outsideDir, mcpRoots: [rootUri], allowExternalCwd: true })).toBe(
      fs.realpathSync(outsideDir),
    );

    const logDataDir = makeTmp("aom-m20-logs-");
    const store = new RunLogStore(logDataDir, 2);
    for (const id of ["tsk_idx_1", "tsk_idx_2"]) {
      store.append(id, { ts: new Date().toISOString(), type: "start" });
      store.saveTaskRecord({
        taskId: id,
        role: "explorer",
        baseRole: "explorer",
        cwd: rootDir,
        modelUsed: "mock/m",
        status: "completed",
        startedAt: Date.now(),
        durationMs: 10,
        toolCount: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        costUsd: 0,
        filesChanged: [],
        summaryExcerpt: "ok",
        logPath: store.getLogPath(id),
      });
    }
    store.append("tsk_unindexed_a", { ts: new Date().toISOString(), type: "start" });
    store.append("tsk_unindexed_b", { ts: new Date().toISOString(), type: "start" });
    expect(fs.existsSync(store.getLogPath("tsk_idx_1"))).toBe(true);
    expect(fs.existsSync(store.getLogPath("tsk_idx_2"))).toBe(true);

    const mcpDataDir = makeTmp("aom-m22-mcp-");
    const { server, shutdown } = createMaestroServer({
      dataDir: mcpDataDir,
      daemon: {
        probeHealth: async () => ({
          binary: "opencode",
          version: "2.4.6",
          v2Compatible: true,
          endpoint: { url: "http://127.0.0.1:49999", headers: {}, source: "env" as const },
        }),
        ensureEndpoint: async () => ({ url: "http://127.0.0.1:49999", headers: {}, source: "env" as const }),
        shutdown: async () => undefined,
        orphanWarnings: [],
      } as unknown as never,
      client: {
        listAgents: async () => [],
        listModels: async () => [],
        listSkills: async () => [],
        listActiveSessions: async () => [],
        getDefaultModel: async () => null,
      } as unknown as OpenCodeClient,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const mcpClient = new Client({ name: "test-m22", version: "1.0.0" });
    await mcpClient.connect(clientTransport);

    try {
      const okRes = await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", role: "explorer", model: "opencode-go/mimo-v2.6-flash" },
      });
      expect(okRes.isError).not.toBe(true);

      const blockedModel = await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", role: "explorer", model: "mock/unapproved-model" },
      });
      expect(blockedModel.isError).toBe(true);
      expect((blockedModel.content as Array<{ text: string }>)[0].text).toMatch(/outside authorized model pool/i);

      const blockedPolicy = await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", strictModelPolicy: false },
      });
      expect(blockedPolicy.isError).toBe(true);
      expect((blockedPolicy.content as Array<{ text: string }>)[0].text).toMatch(/allowAgentPolicyEscalation/);

      const blockedPriv = await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", role: "writer", allowedWriteGlobs: ["**/*.ts"] },
      });
      expect(blockedPriv.isError).toBe(true);

      const userCfgPath = getUserConfigPath(mcpDataDir);
      const rawCfg = JSON.parse(fs.readFileSync(userCfgPath, "utf8")) as Record<string, Record<string, unknown>>;
      rawCfg.global = { ...(rawCfg.global ?? {}), allowAgentPolicyEscalation: true };
      fs.writeFileSync(userCfgPath, JSON.stringify(rawCfg, null, 2), "utf8");

      const allowedNow = await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", allowExternalCwd: true },
      });
      expect(allowedNow.isError).not.toBe(true);
    } finally {
      await mcpClient.close();
      await shutdown();
    }
  });
});
