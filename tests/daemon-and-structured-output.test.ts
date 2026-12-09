import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { executeBatch, isBatchTaskSuccess } from "../src/batch.js";
import { ensureUserConfigFile } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { evaluateRoleModelHealth, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { isSupportedV2Major } from "../src/opencode/daemon.js";
import { getProcessStartIdentity, terminateOwnedProcess } from "../src/opencode/process.js";
import { createMaestroServer } from "../src/mcp/server.js";
import { extractStructuredOutput, parseReviewerFindings } from "../src/structured.js";
import { jsonResult } from "../src/mcp/schemas.js";
import { toSnapshot } from "../src/runner/task-store.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { TaskRunner } from "../src/runner.js";
import type { TaskResult } from "../src/types.js";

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

describe("daemon lifecycle, SSE framing, doctor checks & structured output", () => {
  it("rejects malformed context/models, throws waitSession on close, bounds SSE ready & drops stale generation events", async () => {
    let contextPayload: unknown = { data: "not-an-array" };
    let modelsPayload: unknown = { data: "not-an-array" };
    const sseRefs: { res: http.ServerResponse | null } = { res: null };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(modelsPayload));
        return;
      }
      if (url.pathname.endsWith("/context")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(contextPayload));
        return;
      }
      if (url.pathname.endsWith("/wait")) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, 5000);
        return;
      }
      if (url.pathname === "/api/event") {
        sseRefs.res = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const client = new OpenCodeClient({ baseUrl: `http://127.0.0.1:${port}` });

    try {
      // D032 & D034: malformed context & model list throw instead of silently returning []
      await expect(client.getSessionContext("ses_bad")).rejects.toThrow(/non-array/i);
      await expect(client.listModels()).rejects.toThrow(/non-array/i);
      modelsPayload = { data: [{ foo: "missing-id" }] };
      await expect(client.listModels()).rejects.toThrow(/invalid entries/i);
      contextPayload = { data: [] };

      // D035 & D036: SSE waitReady resolves once connected; closing drops subsequent frames
      const seen: string[] = [];
      const unsub = client.subscribeEvents((ev) => seen.push(ev.type));
      const ready = await client.waitEventStreamReady(1500);
      expect(ready).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(seen).toContain("server.connected");

      // D033: waitSession rejects when client is closed instead of resolving as idle!
      const waitP = client.waitSession("ses_w1", { refreshIntervalMs: 100 });
      client.close();
      await expect(waitP).rejects.toThrow(/closed/i);

      // Write frame after close -> must NOT reach listener
      const countAfterClose = seen.length;
      if (sseRefs.res && !sseRefs.res.writableEnded) {
        sseRefs.res.write(`data: ${JSON.stringify({ type: "session.idle", sessionID: "ses_w1" })}\n\n`);
        sseRefs.res.end();
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(seen.length).toBe(countAfterClose);
      unsub();
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("enforces strict v2 major version check, process startId verification, and confirmed process exit", async () => {
    // D040: only major === 2 is v2Compatible
    expect(isSupportedV2Major(2)).toBe(true);
    expect(isSupportedV2Major(1)).toBe(false);
    expect(isSupportedV2Major(3)).toBe(false);
    expect(isSupportedV2Major(null)).toBe(false);

    // D038 + D039: spawn real short-lived node child, read startId, and confirm exit
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    expect(child.pid).toBeGreaterThan(0);
    if (process.platform === "linux") {
      expect(getProcessStartIdentity(child.pid!)).toBeTruthy();
    }
    const res = await terminateOwnedProcess(child, { termTimeoutMs: 500, killTimeoutMs: 500 });
    expect(res.exited).toBe(true);
  });

  it("aligns doctor tool/cooldown eligibility, separates serviceHealthy/rolesReady, and rejects unauthorized explicit cwd", async () => {
    const dataDir = makeTmp("aom-d041-data-");
    const allowedWs = makeTmp("aom-d041-allowed-");
    const outsideWs = makeTmp("aom-d041-outside-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.global.allowedExternalRoots = [allowedWs];
    for (const r of ["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]) {
      raw.roles[r].model = "mock/m1";
      raw.roles[r].fallbacks = ["mock/m2"];
    }
    raw.roles.writer.model = "mock/notools";
    raw.roles.writer.fallbacks = [];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

    const cooldowns = new ProviderCooldownTracker();
    cooldowns.markModelCooldown("mock", "m1", 30_000);
    const catalogMap = new Map([
      ["mock/m1", { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] }],
      ["mock/m2", { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] }],
      ["mock/notools", { id: "mock/notools", providerID: "mock", modelID: "notools", name: "NoTools", isFree: true, supportsTools: false, variants: [] }],
    ]);

    const hFallback = evaluateRoleModelHealth(
      { role: "explorer", baseRole: "explorer", model: "mock/m1", fallbacks: ["mock/m2"] } as never,
      catalogMap,
      cooldowns,
    );
    expect(hFallback.status).toBe("fallback_only");
    expect(hFallback.coolingDownModels).toEqual(["mock/m1"]);

    const hNoTools = evaluateRoleModelHealth(
      { role: "writer", baseRole: "writer", model: "mock/notools", fallbacks: [] } as never,
      catalogMap,
      cooldowns,
    );
    expect(hNoTools.status).toBe("unavailable");
    expect(hNoTools.toolIncapableModels).toEqual(["mock/notools"]);

    // Full MCP server check for D041 + D042
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listModels: async () => Array.from(catalogMap.values()),
      getDefaultModel: async () => null,
      listActiveSessions: async () => [],
    } as unknown as OpenCodeClient;
    const fakeDaemon = {
      orphanWarnings: [],
      ensureEndpoint: async () => ({ url: "http://127.0.0.1:1", headers: {}, source: "env" as const }),
      probeHealth: async () => ({
        binary: null,
        version: "2.4.6",
        v2Compatible: true,
        endpoint: { url: "http://127.0.0.1:1", headers: {}, source: "env" as const },
      }),
      shutdown: async () => {},
    };

    const srv = createMaestroServer({
      dataDir,
      daemon: fakeDaemon as never,
      client: mockClient,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "d041-test", version: "1.0.0" });
    await Promise.all([srv.server.connect(st), mcp.connect(ct)]);

    try {
      const docRes = await mcp.callTool({ name: "aom_doctor", arguments: { cwd: allowedWs } });
      const doc = JSON.parse((docRes.content as Array<{ text: string }>)[0].text);
      expect(doc.serviceHealthy).toBe(true);
      expect(doc.rolesReady).toBe(false); // writer has supportsTools=false!
      expect(doc.ok).toBe(false);
      expect(doc.roleModelHealth.writer.status).toBe("unavailable");

      // D042: Explicit unauthorized cwd MUST return isError=true instead of silently falling back!
      for (const tool of ["aom_doctor", "aom_list_roles", "aom_list_models", "aom_find_skills"]) {
        const res = await mcp.callTool({ name: tool, arguments: { cwd: outsideWs } });
        expect(res.isError).toBe(true);
      }
    } finally {
      await mcp.close();
      await srv.shutdown();
    }
  });

  it("blocks downstream DAG on verifier ok=false, tracks partial exit evidence, resets heading severity & redacts live outputs", async () => {
    // D044: partial exit codes -> verifiedByToolEvents=false, verificationEvidence="partial"
    const partial = extractStructuredOutput("coder", "Tests 2 passed", [
      { command: "npm run lint", exitCode: 0, status: "completed" },
      { command: "npm test", status: "completed" },
    ]);
    expect(partial?.verification?.verifiedByToolEvents).toBe(false);
    expect(partial?.verification?.verificationEvidence).toBe("partial");

    const complete = extractStructuredOutput("coder", "All good", [
      { command: "npm test", exitCode: 0, status: "completed" },
    ]);
    expect(complete?.verification?.verifiedByToolEvents).toBe(true);
    expect(complete?.verification?.verificationEvidence).toBe("complete");

    // D045: non-severity heading resets active sectionSeverity
    const findings = parseReviewerFindings([
      "## Critical",
      "- src/a.ts:10 SQL injection vulnerability",
      "## Summary",
      "- Overall structure is tidy and clean",
    ].join("\n"));
    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe("critical");
    expect(findings[0].message).toContain("SQL injection");

    // D043: verifier completed with verification.ok === false is NOT batch success and blocks downstream tasks!
    expect(isBatchTaskSuccess({ status: "completed", structured: { verification: { ok: false, failingTests: ["t1"] } } })).toBe(false);
    expect(isBatchTaskSuccess({ status: "completed", structured: { verification: { ok: true, failingTests: [] } } })).toBe(true);

    const launched: string[] = [];
    const fakeRunner = {
      runSync: async (input: { prompt: string }): Promise<TaskResult> => {
        launched.push(input.prompt);
        return {
          taskId: `t_${launched.length}`,
          role: "coder",
          status: "completed",
          modelUsed: "mock/m1",
          fallbackUsed: false,
          durationMs: 5,
          skillsInjected: [],
          summary: "1 failed",
          truncated: false,
          logPath: "",
          toolCount: 1,
          tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
          costUsd: 0,
          filesChanged: [],
          structured: { verification: { ok: false, failed: 1, failingTests: ["auth.test.ts"] } },
          warnings: [],
        };
      },
    } as unknown as TaskRunner;

    const batch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "verify", role: "coder", prompt: "run tests" },
        { id: "deploy", role: "coder", prompt: "ship", dependsOn: ["verify"] },
      ],
    });
    expect(launched).toEqual(["run tests"]);
    expect(batch.status).toBe("failed");
    expect(batch.results[1].status).toBe("failed");
    expect(batch.results[1].error).toMatch(/upstream dependency/i);

    // D046: Live snapshot & MCP jsonResult redact secrets while preserving IDs
    const snap = toSnapshot({
      taskId: "tsk_live_1",
      sessionId: "ses_live_1",
      role: "explorer",
      baseRole: "explorer",
      cwd: "/tmp",
      workspaceRoots: ["/tmp"],
      status: "running",
      phase: "running",
      startedAt: Date.now() - 1000,
      lastEventAt: Date.now(),
      stallThresholdMs: 60_000,
      toolCount: 1,
      pendingQuestion: "Use token Bearer super_secret_token_999?",
      recentBreadcrumbs: ["bash: curl -H 'Authorization: Bearer top_secret_xyz123'"],
      confirmedTouchedPaths: new Set(),
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
      modelUsed: "mock/m1",
      logPath: "",
      writeScopeRecorded: true,
      turnGeneration: 1,
    } as ManagedTask);
    expect(snap.pendingQuestion).not.toContain("super_secret_token_999");
    expect(snap.recentBreadcrumbs[0]).not.toContain("top_secret_xyz123");

    const mcpOut = jsonResult({ taskId: "tsk_abc", note: "key sk-ant-api03-verysecretvalue1234" });
    expect(mcpOut.content[0].text).toContain("tsk_abc");
    expect(mcpOut.content[0].text).not.toContain("verysecretvalue1234");
  });

  it("normalizes git-repo-root-relative session diffs for nested subdir coder/worktree execDirs without masking root escapes", async () => {
    const repo = makeTmp("aom-subdir-diff-");
    const subDir = path.join(repo, "packages", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "README.md"), "# root\n");
    fs.writeFileSync(path.join(subDir, "index.ts"), "export const v = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, stdio: "ignore" });

    const state = { tasks: new Map(), fileLocks: new FileOwnershipLockManager() } as unknown as RunnerState;
    const managed = {
      taskId: "tsk_sub",
      role: "coder",
      baseRole: "coder",
      cwd: subDir,
      workspaceRoots: [repo],
      status: "running",
      phase: "running",
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      stallThresholdMs: 60_000,
      toolCount: 0,
      recentBreadcrumbs: [],
      confirmedTouchedPaths: new Set(),
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
      modelUsed: "mock/m1",
      logPath: "",
      writeScopeRecorded: true,
      turnGeneration: 1,
    } as ManagedTask;

    const okClient = { getSessionDiff: async () => [{ path: "packages/sub/index.ts" }] } as unknown as OpenCodeClient;
    const okAudit = await auditSessionFiles(state, {
      client: okClient,
      managed,
      sessionId: "ses_ok",
      baseRole: "coder",
      execDir: subDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["index.ts"],
      sessionTouchedPaths: [],
      warnings: [],
    });
    expect(okAudit.boundaryViolation).toBe(false);
    expect(okAudit.filesChanged).toEqual(["index.ts"]);

    const escapeClient = { getSessionDiff: async () => [{ path: "README.md" }] } as unknown as OpenCodeClient;
    const escapeAudit = await auditSessionFiles(state, {
      client: escapeClient,
      managed,
      sessionId: "ses_esc",
      baseRole: "coder",
      execDir: subDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["index.ts"],
      sessionTouchedPaths: [],
      warnings: [],
    });
    expect(escapeAudit.boundaryViolation).toBe(true);
  });
});
