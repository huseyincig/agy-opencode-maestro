import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureUserConfigFile } from "../src/config.js";
import { createMaestroServer } from "../src/mcp/server.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { buildRoleInstructions, compileRolePermissions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createExecutionDeadline } from "../src/runner/helpers.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { appendTurnTelemetryWarnings } from "../src/runner/turn-helpers.js";
import type { ManagedTask } from "../src/runner/types.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.1.1 live-audit regressions (AOM-01..AOM-09)", () => {
  it("AOM-01: clears intermediate Step interrupted error when a later assistant step completes with real output", () => {
    const recovered = extractAssistantOutput([
      {
        info: { id: "m1", role: "assistant", error: { type: "aborted", message: "Step interrupted" }, tokens: { input: 100, output: 10 } },
        parts: [{ type: "tool-call", callID: "c1", tool: "read", state: { status: "completed" } }],
      },
      {
        info: { id: "m2", role: "assistant", tokens: { input: 200, output: 500 } },
        parts: [{ type: "text", text: "# Complete Report\nAll findings verified." }],
      },
    ]);
    expect(recovered.error).toBeUndefined();
    expect(recovered.text).toContain("# Complete Report");
    expect(recovered.recoveredErrors).toHaveLength(1);
    expect(recovered.recoveredErrors?.[0]).toContain("Step interrupted");

    // Still preserves terminal error when the final assistant message itself errored.
    const terminalFail = extractAssistantOutput([
      { info: { id: "m1", role: "assistant" }, parts: [{ type: "text", text: "Partial" }] },
      { info: { id: "m2", role: "assistant", error: { type: "aborted", message: "Step interrupted" } }, parts: [] },
    ]);
    expect(terminalFail.error).toContain("Step interrupted");
  });

  it("AOM-08: deduplicates paired tool-call and tool-result parts by callID without double-counting", () => {
    const extracted = extractAssistantOutput([
      {
        info: { id: "m1", role: "assistant", tokens: { input: 50, output: 50 } },
        parts: [
          { type: "tool-call", callID: "call_1", tool: "read", state: { status: "completed", input: { filePath: "a.ts" } } },
          { type: "tool-result", callID: "call_1", tool: "read", state: { status: "completed", output: "ok" } },
          { type: "tool-call", callID: "call_2", tool: "grep", state: { status: "completed" } },
          { type: "tool-result", callID: "call_2", tool: "grep", state: { status: "completed" } },
          { type: "tool-call", tool: "glob", state: { status: "completed" } },
          { type: "tool-result", tool: "glob", state: { status: "completed" } },
          { type: "text", text: "Done." },
        ],
      },
    ]);
    expect(extracted.toolCallsFromMessages).toBe(3);
    expect(extracted.successfulToolCalls).toBe(3);
  });

  it("AOM-02: allows read-only source-code inspection under secrets/ while keeping writes, .env, keys, and .git strictly denied", () => {
    const sentinelRules = compileRolePermissions("sentinel", {});
    const coderRules = compileRolePermissions("coder", { writeScope: ["**/*"] });

    // Last-match-wins helper matching OpenCode permission semantics
    const evalRule = (rules: typeof sentinelRules, action: string, resource: string) => {
      let effect: "allow" | "ask" | "deny" = "deny";
      for (const r of rules) {
        const actionMatch = r.action === "*" || r.action === action;
        const resMatch =
          r.resource === "*" ||
          r.resource === resource ||
          (r.resource === "**/secrets/**/*.ts" && /(?:^|\/)secrets\/.*\.ts$/.test(resource)) ||
          (r.resource === "**/secrets/**" && /(?:^|\/)secrets\//.test(resource)) ||
          (r.resource === "**/.env" && /(?:^|\/)\.env$/.test(resource)) ||
          (r.resource === "**/*.key" && resource.endsWith(".key")) ||
          (r.resource === "**/.git/**" && /(?:^|\/)\.git\//.test(resource));
        if (actionMatch && resMatch) effect = r.effect;
      }
      return effect;
    };

    expect(evalRule(sentinelRules, "read", "src/core/security/secrets/api.ts")).toBe("allow");
    expect(evalRule(sentinelRules, "read", "src/core/security/secrets/prod.key")).toBe("deny");
    expect(evalRule(sentinelRules, "read", "src/core/security/secrets/.env")).toBe("deny");
    expect(evalRule(sentinelRules, "read", "src/core/security/secrets/credentials.json")).toBe("deny");
    expect(evalRule(sentinelRules, "read", ".git/HEAD")).toBe("deny");
    expect(evalRule(coderRules, "write", "src/core/security/secrets/api.ts")).toBe("deny");
    expect(evalRule(coderRules, "edit", "src/core/security/secrets/api.ts")).toBe("deny");

    // Verified gitHead metadata + direct-read contextFiles hint in buildRoleInstructions
    const instr = buildRoleInstructions("explorer", {
      outputFormat: "structured",
      gitHead: "28c04a1 (main)",
      contextFiles: ["src/core/security/secrets/api.ts"],
    });
    expect(instr).toContain("Workspace git HEAD (verified by Maestro): 28c04a1 (main)");
    expect(instr).toContain("read these directly first before running broad glob/grep scans");
  });

  it("AOM-03: fires pre-deadline onWrapUp and grants streamingGraceMs on explicit timeouts when actively streaming_output", async () => {
    const managed = {
      phase: "receiving_reasoning",
      stallThresholdMs: 1000,
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      abortController: new AbortController(),
    } as ManagedTask;

    let wrapUpCalls = 0;
    let graceExtensions = 0;
    const deadline = createExecutionDeadline({
      managed,
      baseTimeoutMs: 100,
      explicitTimeout: true,
      wrapUpLeadMs: 40,
      streamingGraceMs: 60,
      onWrapUp: () => {
        wrapUpCalls++;
        // Worker heeds wrap-up cue and begins streaming final report!
        managed.phase = "streaming_output";
        managed.lastProgressAt = Date.now();
      },
      onExtend: () => {
        graceExtensions++;
      },
    });
    deadline.startExecution(Date.now());
    await new Promise((r) => setTimeout(r, 120));
    expect(wrapUpCalls).toBe(1);
    expect(graceExtensions).toBe(1);
    expect(managed.abortController.signal.aborted).toBe(false);
    expect(deadline.getEffectiveBudgetMs()).toBe(160);
    await new Promise((r) => setTimeout(r, 70));
    deadline.clear();
    expect(managed.abortController.signal.aborted).toBe(true);
  });

  it("AOM-04: startAsync immediately returns the effort-resolved model#variant instead of stale default variant", async () => {
    const dataDir = makeTmp("aom-aom04-data-");
    const workDir = makeTmp("aom-aom04-work-");
    ensureUserConfigFile(dataDir);

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        {
          id: "opencode-go/deepseek-v4.1-flash",
          providerID: "opencode-go",
          modelID: "deepseek-v4.1-flash",
          name: "DeepSeek",
          isFree: false,
          supportsTools: true,
          variants: ["low", "high", "max"],
        },
      ],
      getDefaultModel: async () => null,
      createSession: async (_opts: unknown, signal?: AbortSignal) =>
        new Promise((_res, rej) => {
          if (signal?.aborted) rej(new Error("aborted"));
          else signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
        }),
      subscribeEvents: () => () => {},
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const started = await runner.startAsync(
      { role: "architect", effort: "deep", prompt: "Analyze architecture", cwd: workDir },
      { mcpRoots: [workDir] },
    );
    expect(started.model).toBe("opencode-go/deepseek-v4.1-flash#max");
    await runner.cancelAll();
  });

  it("AOM-07: appends honest telemetry warnings for recovered errors and provider reasoning=0 omissions", () => {
    const warnings: string[] = [];
    appendTurnTelemetryWarnings(warnings, {
      recoveredErrors: ['{"type":"aborted","message":"Step interrupted"}'],
      reasoningChars: 35_000,
      reasoningTokens: 0,
    });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Recovered from 1 intermediate OpenCode step error");
    expect(warnings[1]).toContain("Provider reported tokens.reasoning=0 while 35000 reasoning chars streamed");
  });

  it("AOM-06 & AOM-09: notes variant-less effort requests and supports summaryMode excerpt/metadata in aom_wait_tasks", async () => {
    const dataDir = makeTmp("aom-aom09-data-");
    const workDir = makeTmp("aom-aom09-work-");
    const bigSummary = "A".repeat(4500);

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.5.0" }));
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
              { id: "mimo-v2.6-flash", providerID: "opencode-go", name: "MiMo", capabilities: { tools: true }, variants: {} },
            ],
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
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "ses_wait_1" } }));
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
            data: [{ info: { role: "assistant", cost: 0, tokens: { input: 10, output: 100 } }, parts: [{ type: "text", text: bigSummary }] }],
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
      probeHealth: async () => ({ binary: null, version: "2.5.0", v2Compatible: true, endpoint: { url: baseUrl, headers: {}, source: "env" as const } }),
      shutdown: async () => {},
    };
    const { server: mcpSrv, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "v011-test", version: "1.0.0" });
    await Promise.all([mcpSrv.connect(st), mcpClient.connect(ct)]);

    try {
      const cfgPath = ensureUserConfigFile(dataDir).configPath;
      const rawCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      rawCfg.global.allowedExternalRoots = [workDir];
      fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

      const started = JSON.parse(
        ((await mcpClient.callTool({
          name: "aom_start_task",
          arguments: { role: "vision", effort: "fast", prompt: "Inspect UI", cwd: workDir },
        })).content as Array<{ text: string }>)[0].text,
      );

      const metaWait = JSON.parse(
        ((await mcpClient.callTool({
          name: "aom_wait_tasks",
          arguments: { taskIds: [started.taskId], summaryMode: "metadata", timeoutMs: 3000 },
        })).content as Array<{ text: string }>)[0].text,
      );
      expect(metaWait.completed[0].summary).toBe("");
      expect(metaWait.completed[0].summaryChars).toBe(4500);
      expect(metaWait.completed[0].summaryTruncatedForWait).toBe(true);
      expect(metaWait.completed[0].costProvenance).toBe("unknown");
      expect(metaWait.completed[0].routing.reason).toContain('no configured variant for effort="fast"');

      const excerptWait = JSON.parse(
        ((await mcpClient.callTool({
          name: "aom_wait_tasks",
          arguments: { taskIds: [started.taskId], summaryMode: "excerpt", timeoutMs: 3000 },
        })).content as Array<{ text: string }>)[0].text,
      );
      expect(excerptWait.completed[0].summary.length).toBeLessThan(2200);
      expect(excerptWait.completed[0].summaryTruncatedForWait).toBe(true);
    } finally {
      await mcpClient.close();
      await shutdown();
      ocClient.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
