import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient, OpenCodeHttpError } from "../src/opencode/client.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { auditCoderDiff, compileRolePermissions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { captureReviewerGitDiff, TaskRunner } from "../src/runner.js";
import { createMaestroServer } from "../src/server.js";
import { discoverSkills, findSkills } from "../src/skills.js";
import { extractStructuredOutput } from "../src/structured.js";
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

describe("config escalation guards, runtime limits & reporting", () => {
  it("preserves explicit empty [] permissions and blocks policy widening via MCP reset/remove", () => {
    const dataDir = makeTmp("aom-b03-data-");
    const workDir = makeTmp("aom-b03-work-");
    fs.writeFileSync(path.join(workDir, "a.ts"), "export const a = 1;\n", "utf8");

    // User directly restricts coder to empty write globs, empty shell patterns, and a single custom model
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      caller: "direct",
      patch: {
        model: "custom/only",
        fallbacks: [],
        allowedWriteGlobs: [],
        allowedShellPatterns: [],
      },
    });

    const eff = loadEffectiveConfig({ dataDir });
    expect(eff.roles.coder.allowedWriteGlobs).toEqual([]);
    expect(eff.roles.coder.allowedShellPatterns).toEqual([]);

    // compileRolePermissions must grant ZERO write/edit/shell allows when [] is explicitly set
    const rules = compileRolePermissions("coder", {
      allowedWriteGlobs: eff.roles.coder.allowedWriteGlobs,
      allowedShellPatterns: eff.roles.coder.allowedShellPatterns,
    });
    expect(rules.some((r) => r.effect === "allow" && (r.action === "write" || r.action === "edit" || r.action === "shell"))).toBe(false);

    // auditCoderDiff must reject ANY edit when allowedWriteGlobs is explicitly []
    const audit = auditCoderDiff(workDir, ["a.ts"], undefined, []);
    expect(audit.violations).toHaveLength(1);

    // MCP reset must be blocked because reverting to defaults would widen globs/shell/model pool!
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "coder",
        mode: "reset",
        caller: "mcp",
        patch: {},
      }),
    ).toThrow(/cannot be widened or relaxed/i);

    // MCP mode="remove" cannot overwrite scalar model field
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "coder",
        mode: "remove",
        caller: "mcp",
        patch: { model: "evil/unapproved" },
      }),
    ).toThrow(/outside authorized model pool|Cannot modify scalar field/i);
  });

  it("isolates workspace maxConcurrency limits without clobbering global concurrency for sibling workspaces", async () => {
    const dataDir = makeTmp("aom-b08-data-");
    const wsA = makeTmp("aom-b08-wsA-");
    const wsB = makeTmp("aom-b08-wsB-");

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/s", fallbacks: [], maxConcurrency: 5, allowedExternalRoots: [wsA, wsB] },
    });
    applyRoleConfigPatch({ dataDir, cwd: wsA, scope: "workspace", mode: "replace", patch: { maxConcurrency: 1 } });
    applyRoleConfigPatch({ dataDir, cwd: wsB, scope: "workspace", mode: "replace", patch: { maxConcurrency: 3 } });

    let activeA = 0;
    let maxActiveA = 0;
    let activeB = 0;
    let maxActiveB = 0;
    let seq = 0;
    const dirBySid = new Map<string, string>();
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/s", providerID: "mock", modelID: "s", name: "S", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async (inp: { directory: string }) => {
        const id = `ses_b08_${++seq}`;
        dirBySid.set(id, inp.directory);
        return { id };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        const d = dirBySid.get(sid);
        if (d === fs.realpathSync(wsA)) {
          activeA++;
          maxActiveA = Math.max(maxActiveA, activeA);
        } else {
          activeB++;
          maxActiveB = Math.max(maxActiveB, activeB);
        }
      },
      waitSession: async (sid: string) => {
        await new Promise((r) => setTimeout(r, 80));
        const d = dirBySid.get(sid);
        if (d === fs.realpathSync(wsA)) activeA--;
        else activeB--;
      },
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const results = await Promise.all([
      runner.runSync({ role: "explorer", cwd: wsA, prompt: "a1" }),
      runner.runSync({ role: "explorer", cwd: wsA, prompt: "a2" }),
      runner.runSync({ role: "explorer", cwd: wsB, prompt: "b1" }),
      runner.runSync({ role: "explorer", cwd: wsB, prompt: "b2" }),
      runner.runSync({ role: "explorer", cwd: wsB, prompt: "b3" }),
    ]);
    expect(results.every((r) => r.status === "completed")).toBe(true);
    expect(maxActiveA).toBe(1);
    expect(maxActiveB).toBeGreaterThanOrEqual(2);
  });

  it("enforces strict index persistence, retains needsReconciliation/needs_input during pruning, and decodes split UTF-8 chunks", () => {
    const dataDir = makeTmp("aom-b10-data-");
    const store = new RunLogStore(dataDir, 2);

    // Protect needsReconciliation and needs_input records beyond maxRetainedRuns=2
    const baseRec = {
      role: "coder",
      baseRole: "coder" as const,
      cwd: dataDir,
      modelUsed: "mock/c",
      startedAt: 1000,
      durationMs: 10,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "ok",
    };
    store.saveTaskRecord({
      ...baseRec,
      taskId: "tsk_reconcile",
      status: "cancelled",
      needsReconciliation: true,
      updatedAt: 1000,
      logPath: store.getLogPath("tsk_reconcile"),
    });
    store.saveTaskRecord({
      ...baseRec,
      taskId: "tsk_qa",
      status: "needs_input",
      pendingQuestion: "Proceed?",
      updatedAt: 1001,
      logPath: store.getLogPath("tsk_qa"),
    });
    for (let i = 1; i <= 4; i++) {
      store.saveTaskRecord({
        ...baseRec,
        taskId: `tsk_done_${i}`,
        status: "completed",
        updatedAt: 2000 + i,
        logPath: store.getLogPath(`tsk_done_${i}`),
      });
    }
    const ids = store.loadIndex().map((r) => r.taskId);
    expect(ids).toContain("tsk_reconcile");
    expect(ids).toContain("tsk_qa");

    // Strict persistence must throw when index path is blocked by an unreadable/unwritable directory
    const badDir = makeTmp("aom-b10-bad-");
    const badStore = new RunLogStore(badDir, 5);
    fs.mkdirSync(path.join(badDir, "runs", "index.json"), { recursive: true });
    expect(() =>
      badStore.saveTaskRecord(
        {
          ...baseRec,
          taskId: "tsk_strict",
          status: "running",
          logPath: badStore.getLogPath("tsk_strict"),
        },
        { strict: true },
      ),
    ).toThrow(/Failed to durably persist/i);

    // B15.1: Multi-byte UTF-8 Turkish + emoji text spanning 64 KiB read chunk boundary must not corrupt
    const pad = "a".repeat(65510);
    const utf8Text = `${pad}ğüşiöçİĞÜŞÖÇ🚀🔥end`;
    store.append("tsk_utf8", { ts: "2026-12-08T00:00:00Z", type: "result", summary: utf8Text });
    const read = store.readLogs("tsk_utf8", { cursor: 0, limit: 5 });
    expect(read.entries[0]?.summary).toBe(utf8Text);
    expect(read.entries[0]?.summary).not.toContain("\uFFFD");
  });

  it("rejects malformed active/diff entries, reports empty catalog in doctor, and records final-fallback rate-limit cooldown", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/session/active") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ bad: true }]));
        return;
      }
      if (req.url === "/api/session/s1/diff") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ additions: 1 }]));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "2.4.6" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = new OpenCodeClient({ baseUrl });

    try {
      await expect(client.listActiveSessions()).rejects.toThrow(/malformed session entry/i);
      await expect(client.getSessionDiff("s1")).rejects.toThrow(/missing path\/file/i);

      // B11: Shutdown rejects subsequent ensureEndpoint and never terminates external env server
      const daemon = new OpenCodeDaemonManager({
        dataDir: makeTmp("aom-b11-"),
        env: { OPENCODE_SERVER_URL: baseUrl },
      });
      const ep = await daemon.ensureEndpoint();
      expect(ep.source).toBe("env");
      await daemon.shutdown();
      await expect(daemon.ensureEndpoint()).rejects.toThrow(/shutting down/i);
    } finally {
      client.close();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // B13: Empty catalog -> aom_doctor returns ok=false with modelError
    const docDataDir = makeTmp("aom-b13-doc-");
    const { server: mcpServer, shutdown } = createMaestroServer({
      dataDir: docDataDir,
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
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(st);
    const mcpClient = new Client({ name: "test-b13", version: "1.0.0" });
    await mcpClient.connect(ct);
    try {
      const docRaw = await mcpClient.callTool({ name: "aom_doctor", arguments: {} });
      const doc = JSON.parse((docRaw.content as Array<{ text: string }>)[0].text);
      expect(doc.ok).toBe(false);
      expect(doc.modelError).toMatch(/empty model catalog/i);
    } finally {
      await mcpClient.close();
      await shutdown();
    }

    // B13: Final fallback 429 records cooldown so next task immediately respects cooldown
    const rlDataDir = makeTmp("aom-b13-rl-");
    const rlWorkDir = makeTmp("aom-b13-work-");
    applyRoleConfigPatch({
      dataDir: rlDataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/only", fallbacks: [], allowedExternalRoots: [rlWorkDir] },
    });
    let promptCalls = 0;
    const rlClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/only", providerID: "mock", modelID: "only", name: "Only", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_rl" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        promptCalls++;
        throw new OpenCodeHttpError(429, "Too Many Requests");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;
    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: rlClient, cooldowns });
    const runner = new TaskRunner({
      dataDir: rlDataDir,
      getClient: async () => rlClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(rlDataDir),
    });
    const first = await runner.runSync({ role: "explorer", cwd: rlWorkDir, prompt: "one" });
    expect(first.status).toBe("failed");
    expect(cooldowns.isModelCoolingDown("mock", "only")).toBe(true);
    const second = await runner.runSync({ role: "explorer", cwd: rlWorkDir, prompt: "two" });
    expect(second.status).toBe("failed");
    expect(second.error).toMatch(/cooldown/i);
    expect(promptCalls).toBe(1);
  });

  it("bounds non-git skill discovery, handles prototype query keys, includes untracked diff files, separates exit codes, and freezes elapsedMs", async () => {
    // B14: Non-git child workspace must NOT discover skills placed in parent directory outside boundary
    const parent = makeTmp("aom-b14-parent-");
    const child = path.join(parent, "child-ws");
    fs.mkdirSync(path.join(parent, ".agents", "skills", "parent-leak"), { recursive: true });
    fs.writeFileSync(
      path.join(parent, ".agents", "skills", "parent-leak", "SKILL.md"),
      "---\nname: parent-leak\ndescription: Outside boundary\n---\nLeak",
    );
    fs.mkdirSync(path.join(child, ".agents", "skills", "local-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(child, ".agents", "skills", "local-skill", "SKILL.md"),
      "---\nname: local-skill\ndescription: Class constructor helper\n---\nBody",
    );
    const disc = discoverSkills({ cwd: child, boundaryRoots: [child], globalDirs: [], includeBuiltinSkills: false });
    expect(disc.skills.map((s) => s.name)).toEqual(["local-skill"]);
    expect(disc.skills[0]?.content).toBeUndefined(); // Lazy content loading

    // Prototype-safe synonym lookup: "constructor" and "__proto__" must NEVER crash
    const hits = findSkills(disc.skills, { query: "constructor __proto__ toString", limit: 5 });
    expect(hits[0]?.name).toBe("local-skill");

    // B15.2: Reviewer git diff includes untracked new files in working-tree mode
    const repo = makeTmp("aom-b15-repo-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "init.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "brand-new.ts"), "export const brandNew = 42;\n", "utf8");
    const diff = captureReviewerGitDiff(repo, { mode: "working-tree" });
    expect(diff.fenced).toContain("brand-new.ts");
    expect(diff.fenced).toContain("brandNew = 42");

    // B15.3: Shell event WITHOUT numeric exitCode must NOT mark verifiedByToolEvents=true
    const noExit = extractStructuredOutput("coder", "Tests 5 passed", [{ command: "npm test" }]);
    expect(noExit?.verification?.verifiedByToolEvents).toBe(false);
    expect(noExit?.verification?.verifiedCommands).toHaveLength(1);
    const withExit = extractStructuredOutput("coder", "Tests 5 passed", [{ command: "npm test", exitCode: 0 }]);
    expect(withExit?.verification?.verifiedByToolEvents).toBe(true);

    // B15.4: Completed task elapsedMs stays frozen at finishedAt - startedAt
    const snapDataDir = makeTmp("aom-b15-snap-");
    applyRoleConfigPatch({
      dataDir: snapDataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/s", fallbacks: [], allowedExternalRoots: [repo] },
    });
    const snapClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/s", providerID: "mock", modelID: "s", name: "S", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_snap" }),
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
    const snapCooldowns = new ProviderCooldownTracker();
    const snapRunner = new TaskRunner({
      dataDir: snapDataDir,
      getClient: async () => snapClient,
      models: new ModelCatalogService({ client: snapClient, cooldowns: snapCooldowns }),
      cooldowns: snapCooldowns,
      runLogs: new RunLogStore(snapDataDir),
    });
    const done = await snapRunner.runSync({ role: "explorer", cwd: repo, prompt: "snap" });
    const s1 = snapRunner.getStatus(done.taskId);
    await new Promise((r) => setTimeout(r, 40));
    const s2 = snapRunner.getStatus(done.taskId);
    expect(!Array.isArray(s1) && !Array.isArray(s2) && s1.elapsedMs === s2.elapsedMs).toBe(true);
  });
});
