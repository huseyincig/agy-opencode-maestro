import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { executeBatch, isBatchTaskSuccess } from "../src/batch.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { FileOwnershipLockManager, scopesConflict, validateWriteScope } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { auditCoderDiff, compileRolePermissions, DEFAULT_SHELL_PATTERNS } from "../src/roles.js";
import { classifyRole } from "../src/router.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { createMaestroServer } from "../src/server.js";
import { discoverSkills, findSkills, loadSkillsForInjection } from "../src/skills.js";
import { extractNeedsInputQuestion, extractStructuredOutput } from "../src/structured.js";
import { PLUGIN_VERSION } from "../src/version.js";
import type { ModelInfo } from "../src/types.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("batch DAG scheduling, coder scoping, logs & doctor checks", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-v04-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports coder role with scoped writes, native skill tool on all roles, tightened verifier shell, and single version source", () => {
    // F02: Native skill tool allowed across all built-in roles
    for (const role of ["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"] as const) {
      const rules = compileRolePermissions(role, {});
      expect(rules.some((r) => r.action === "skill" && r.effect === "allow")).toBe(true);
      expect(rules.some((r) => r.action === "subagent" && r.effect === "deny")).toBe(true);
      expect(rules.some((r) => r.resource === "**/.git/**" && r.effect === "deny")).toBe(true);
    }

    // F01: coder allows scoped source writes and verification shell, audits writeScope + secret floor
    const coderRules = compileRolePermissions("coder", { writeScope: ["src/a.ts"] });
    expect(coderRules.some((r) => r.action === "write" && r.resource === "src/a.ts" && r.effect === "allow")).toBe(true);
    expect(coderRules.some((r) => r.action === "edit" && r.resource === "src/a.ts" && r.effect === "allow")).toBe(true);
    expect(coderRules.some((r) => r.action === "lsp" && r.effect === "allow")).toBe(true);

    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "a.ts"), "export const a = 1;");
    fs.writeFileSync(path.join(workDir, "src", "b.ts"), "export const b = 2;");
    fs.writeFileSync(path.join(workDir, ".env"), "SECRET=1");
    const audit = auditCoderDiff(workDir, ["src/a.ts", "src/b.ts", ".env"], ["src/a.ts"]);
    expect(audit.allowed).toEqual(["src/a.ts"]);
    expect(audit.violations.map((v) => v.path)).toEqual(["src/b.ts", ".env"]);

    // F01 router classification for coder
    expect(classifyRole({ prompt: "Refactor src/a.ts and add feature X", writeScope: ["src/a.ts"] }).role).toBe("coder");

    // F08: overly broad "pnpm run *" removed from verifier defaults
    expect(DEFAULT_SHELL_PATTERNS).not.toContain("pnpm run *");
    expect(DEFAULT_SHELL_PATTERNS).toContain("pnpm run test*");

    // F17: single version source matches plugin.json and package.json
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
    const manifest = JSON.parse(fs.readFileSync(path.resolve("plugin.json"), "utf8"));
    expect(PLUGIN_VERSION).toBe(pkg.version);
    expect(PLUGIN_VERSION).toBe(manifest.version);
  });

  it("separates loaded local skills from OpenCode API recommendations and matches Turkish Unicode queries", () => {
    const skillDir = path.join(workDir, ".agents", "skills", "security-audit");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: security-audit\ndescription: Security audit for permissions and injection\n---\nReal local body.",
    );

    const disc = discoverSkills({
      cwd: workDir,
      globalDirs: [],
      opencodeSkills: [{ id: "remote-only-skill", description: "Only exposed via OpenCode API" }],
    });

    // F04: Turkish characters + synonym expansion match English skill
    const trMatches = findSkills(disc.skills, { query: "Güvenlik denetimi ve açık kontrolü" });
    expect(trMatches[0]?.name).toBe("security-audit");

    // F03: API-only skill MUST NOT be falsely listed in injected — goes to recommended instead
    const loaded = loadSkillsForInjection(disc.skills, ["security-audit", "remote-only-skill", "missing-skill"]);
    expect(loaded.injected.map((s) => s.name)).toEqual(["security-audit"]);
    expect(loaded.recommended.map((s) => s.name)).toEqual(["remote-only-skill"]);
    expect(loaded.missing).toEqual(["missing-skill"]);
  });

  it("blocks workspace from expanding user model pool and applies model-scoped cooldowns without penalizing sibling models", async () => {
    // F07: Workspace tries to inject expensive external model under strictModelPolicy
    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({
        global: { allowWorkspaceModelExpansion: true, maxFallbackAttempts: 10 },
        roles: {
          explorer: {
            model: "anthropic/claude-opus-5",
            fallbacks: ["anthropic/claude-opus-5", "opencode-go/deepseek-v4.1-flash#high"],
          },
        },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(eff.allowWorkspaceModelExpansion).toBe(false);
    expect(eff.maxFallbackAttempts).toBe(3); // clamped to user default cap
    expect(eff.roles.explorer.model).toBe("opencode-go/beam-contributor#xhigh"); // external model rejected!
    expect(eff.roles.explorer.fallbacks).toEqual(["opencode-go/deepseek-v4.1-flash#high"]); // allowed pool member kept!
    expect(eff.warnings.some((w) => w.includes("anthropic/claude-opus-5"))).toBe(true);

    // F15: Model-scoped cooldown on opencode-go/beam-contributor leaves opencode-go/deepseek-v4.1-flash ready on the SAME provider
    const models: ModelInfo[] = [
      { id: "opencode-go/beam-contributor", providerID: "opencode-go", modelID: "beam-contributor", name: "Beam", isFree: false, supportsTools: true, variants: ["high", "xhigh", "max"] },
      { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "DeepSeek", isFree: false, supportsTools: true, variants: ["low", "high", "max"] },
    ];
    const cooldowns = new ProviderCooldownTracker();
    cooldowns.markModelCooldown("opencode-go", "beam-contributor", 30_000);
    expect(cooldowns.isCoolingDown("opencode-go")).toBe(false);
    expect(cooldowns.isModelCoolingDown("opencode-go", "beam-contributor")).toBe(true);
    expect(cooldowns.isModelCoolingDown("opencode-go", "deepseek-v4.1-flash")).toBe(false);

    const svc = new ModelCatalogService({
      client: {
        listAgents: async () => [],
        listModels: async () => models,
        getDefaultModel: async () => null,
      },
      cooldowns,
    });
    const res = await svc.resolveModelChain({ directory: workDir, role: "explorer", config: eff });
    expect(res.selected.modelID).toBe("deepseek-v4.1-flash");
    expect(res.fallbackReason).toContain('Model "opencode-go/beam-contributor"');
  });

  it("streams paginated logs in bounded memory and protects active tasks during unified retention", () => {
    const store = new RunLogStore(dataDir, 2);
    const activeSet = new Set(["tsk_active"]);
    store.setActiveTaskIdsProvider(() => activeSet);

    const makeRec = (taskId: string, updatedAt: number) => ({
      taskId,
      role: "explorer",
      baseRole: "explorer" as const,
      cwd: workDir,
      modelUsed: "opencode-go/hy4-flash#high",
      status: taskId === "tsk_active" ? ("running" as const) : ("completed" as const),
      startedAt: updatedAt,
      updatedAt,
      durationMs: 10,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "ok",
      logPath: store.getLogPath(taskId),
    });

    store.append("tsk_active", { ts: "2026-12-08T00:00:00Z", type: "start" });
    store.saveTaskRecord(makeRec("tsk_active", 1000));
    store.append("tsk_old", { ts: "2026-12-08T00:00:01Z", type: "start" });
    store.saveTaskRecord(makeRec("tsk_old", 2000));
    store.append("tsk_new1", { ts: "2026-12-08T00:00:02Z", type: "start" });
    store.saveTaskRecord(makeRec("tsk_new1", 3000));
    store.append("tsk_new2", { ts: "2026-12-08T00:00:03Z", type: "start" });
    store.saveTaskRecord(makeRec("tsk_new2", 4000));

    // Active task is NEVER pruned; tsk_old is evicted from both index AND jsonl in lockstep
    const indexIds = store.loadIndex().map((r) => r.taskId);
    expect(indexIds).toContain("tsk_active");
    expect(indexIds).not.toContain("tsk_old");
    expect(fs.existsSync(store.getLogPath("tsk_active"))).toBe(true);
    expect(fs.existsSync(store.getLogPath("tsk_old"))).toBe(false);

    // F12: Streaming chunked pagination over >128KB JSONL log
    const bigTask = "tsk_big";
    for (let i = 0; i < 400; i++) {
      store.append(bigTask, { ts: `2026-12-08T00:00:00Z`, type: "tool", summary: `entry-${i}-${"x".repeat(400)}` });
    }
    const page = store.readLogs(bigTask, { cursor: 150, limit: 10 });
    expect(page.totalLines).toBe(400);
    expect(page.entries).toHaveLength(10);
    expect(page.entries[0].line).toBe(150);
    expect(page.entries[0].summary).toContain("entry-150-");
    expect(page.nextCursor).toBe(160);

    const tail = store.readLogs(bigTask, { tail: 5 });
    expect(tail.totalLines).toBe(400);
    expect(tail.entries).toHaveLength(5);
    expect(tail.entries[0].line).toBe(395);
    expect(tail.entries[4].summary).toContain("entry-399-");
  });

  it("allows parallel non-overlapping writeScopes while serializing conflicts, and extracts structured findings & needs_input", async () => {
    expect(scopesConflict(["src/a.ts"], ["src/b.ts"])).toBe(false);
    expect(scopesConflict(["src/auth/**"], ["src/ui/**"])).toBe(false);
    expect(scopesConflict(["src/a.ts"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict(["src/**"], ["src/a.ts"])).toBe(true);
    expect(scopesConflict([], ["src/a.ts"])).toBe(true);
    expect(() => validateWriteScope(workDir, ["../escape.ts"])).toThrow(/traversal/i);

    const mgr = new FileOwnershipLockManager();
    const events: string[] = [];
    const relA = await mgr.acquire(workDir, ["src/a.ts"]);
    events.push("A-acquired");
    // B touches a DIFFERENT file -> acquires immediately in parallel!
    const relB = await mgr.acquire(workDir, ["src/b.ts"]);
    events.push("B-acquired");
    // C touches src/a.ts -> waits until A releases!
    const pC = mgr.acquire(workDir, ["src/a.ts"]).then((relC) => {
      events.push("C-acquired");
      relC();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["A-acquired", "B-acquired"]);
    relA();
    await pC;
    relB();
    expect(events).toEqual(["A-acquired", "B-acquired", "C-acquired"]);

    // F21 & F23: structured extraction
    expect(extractNeedsInputQuestion("Some context\n[NEEDS_INPUT]: Should we keep v1 fallback?")).toBe(
      "Should we keep v1 fallback?",
    );
    const revStruct = extractStructuredOutput(
      "architect",
      "### Critical\n- `src/auth.ts:42` Missing signature validation\n- **Minor**: `src/util.ts:10` Unused variable",
    );
    expect(revStruct?.findings).toHaveLength(2);
    expect(revStruct?.findings?.[0]).toMatchObject({ severity: "critical", file: "src/auth.ts", line: 42 });

    const verStruct = extractStructuredOutput(
      "coder",
      "Test Files 1 failed | 10 passed\nTests 2 failed | 40 passed | 1 skipped\nFAIL tests/auth.test.ts",
    );
    expect(verStruct?.verification).toMatchObject({ ok: false, passed: 40, failed: 2, skipped: 1 });
    expect(verStruct?.verification?.failingTests).toContain("tests/auth.test.ts");
  });

  it("executes ready-queue DAG, reports consistent empty status, enforces HTTP timeout, doctor health, agents, worktree, stall, Q&A & policy-rotated resume", async () => {
    // Init real git repo for worktree test
    git(workDir, ["init", "-q"]);
    git(workDir, ["config", "user.email", "test@example.com"]);
    git(workDir, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(workDir, "index.ts"), "export const x = 1;\n");
    git(workDir, ["add", "."]);
    git(workDir, ["commit", "-q", "-m", "init"]);

    const sseStreams: http.ServerResponse[] = [];
    const createdSessions: Array<{ id: string; agent?: string; directory?: string }> = [];
    let sessionSeq = 0;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.6" }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/agent") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "build", name: "Build Agent", description: "Native build agent" }] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/skill") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "beam-contributor", providerID: "opencode-go", name: "Beam", capabilities: { tools: true }, variants: { high: {}, xhigh: {}, max: {} } },
              { id: "hy4-flash", providerID: "opencode-go", name: "HY4", capabilities: { tools: true }, variants: { none: {}, high: {} } },
              { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek", capabilities: { tools: true }, variants: { low: {}, high: {}, max: {} } },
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
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sseStreams.push(res);
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const id = `ses_v04_${++sessionSeq}`;
        createdSessions.push({ id, agent: body.agent, directory: body.location?.directory });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/prompt")) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const sid = url.pathname.split("/")[3];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "m1" } }));
        // If prompt asks for worktree edit, write a file inside the session's worktree
        if (String(body.text ?? "").includes("WORKTREE_EDIT")) {
          const sess = createdSessions.find((s) => s.id === sid);
          if (sess?.directory) {
            fs.writeFileSync(path.join(sess.directory, "index.ts"), "export const x = 42;\n");
          }
        }
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { status: "idle" } }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/context")) {
        const sid = url.pathname.split("/")[3];
        const text = sid === "ses_v04_1"
          ? "Need clarification\n[NEEDS_INPUT]: Which output format?"
          : "### Critical\n- `index.ts:1` Checked cleanly";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ info: { role: "assistant" }, parts: [{ type: "text", text }] }] }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/diff")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ path: "index.ts" }] }));
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // F09: Centralized HTTP timeout aborts hung OpenCode endpoints cleanly
    const hangServer = http.createServer(() => {
      // intentionally never responds
    });
    await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", resolve));
    const hangClient = new OpenCodeClient({
      baseUrl: `http://127.0.0.1:${(hangServer.address() as { port: number }).port}`,
      defaultTimeoutMs: 500,
    });
    await expect(hangClient.listSkills()).rejects.toThrow(/timed out|abort/i);
    hangClient.close();
    hangServer.closeAllConnections();
    await new Promise<void>((r) => hangServer.close(() => r()));

    // F05 & F06: Ready-queue launches C right after fast A without waiting for slow B; empty status is consistent
    const eventsOrder: string[] = [];
    const fakeRunner = {
      runSync: async (input: { id?: string; prompt: string }) => {
        if (input.prompt === "FAST_A") {
          eventsOrder.push("A-start");
          await new Promise((r) => setTimeout(r, 15));
          eventsOrder.push("A-done");
          return { taskId: "tA", role: "explorer", status: "completed", modelUsed: "m", fallbackUsed: false, durationMs: 15, skillsInjected: [], summary: "A ok", truncated: false, logPath: "", toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, filesChanged: [], warnings: [] };
        }
        if (input.prompt === "SLOW_B") {
          eventsOrder.push("B-start");
          await new Promise((r) => setTimeout(r, 180));
          eventsOrder.push("B-done");
          return { taskId: "tB", role: "explorer", status: "completed", modelUsed: "m", fallbackUsed: false, durationMs: 180, skillsInjected: [], summary: "B ok", truncated: false, logPath: "", toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, filesChanged: [], warnings: [] };
        }
        if (input.prompt === "DEP_C") {
          eventsOrder.push("C-start");
          return { taskId: "tC", role: "explorer", status: "completed", modelUsed: "m", fallbackUsed: false, durationMs: 5, skillsInjected: [], summary: "C ok", truncated: false, logPath: "", toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, filesChanged: [], warnings: [] };
        }
        return { taskId: "tE", role: "explorer", status: "empty", modelUsed: "m", fallbackUsed: false, durationMs: 5, skillsInjected: [], summary: "", truncated: false, logPath: "", toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, filesChanged: [], warnings: [] };
      },
    } as unknown as TaskRunner;

    const readyRes = await executeBatch(fakeRunner, {
      tasks: [
        { id: "A", role: "explorer", prompt: "FAST_A" },
        { id: "B", role: "explorer", prompt: "SLOW_B" },
        { id: "C", role: "explorer", prompt: "DEP_C", dependsOn: ["A"] },
      ],
      maxConcurrency: 3,
    });
    expect(readyRes.status).toBe("completed");
    expect(eventsOrder.indexOf("C-start")).toBeLessThan(eventsOrder.indexOf("B-done"));

    // F06: Consistent empty semantics across dependency skip and final batch status
    expect(isBatchTaskSuccess("empty")).toBe(false);
    const emptyBatch = await executeBatch(fakeRunner, {
      tasks: [
        { id: "E1", role: "explorer", prompt: "EMPTY" },
        { id: "E2", role: "explorer", prompt: "DEP_C", dependsOn: ["E1"] },
      ],
    });
    expect(emptyBatch.status).toBe("failed");
    expect(emptyBatch.results[1].status).toBe("failed");
    expect(emptyBatch.results[1].error).toContain("E1");

    // End-to-end MCP check: F14 doctor health, F18 nativeAgents + agent binding, F21 needs_input + F10 rotated resume, F22 worktree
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
    const mcpClient = new Client({ name: "v04-mcp", version: "1.0.0" });
    await Promise.all([mcpSrv.connect(st), mcpClient.connect(ct)]);

    try {
      // F14 + F18: doctor checks roleModelHealth (writer has no live model in our mock catalog!) & lists nativeAgents
      const docRes = await mcpClient.callTool({ name: "aom_doctor", arguments: { cwd: workDir } });
      const doc = JSON.parse((docRes.content as Array<{ text: string }>)[0].text);
      expect(doc.version).toBe(PLUGIN_VERSION);
      expect(doc.nativeAgents).toEqual([{ id: "build", name: "Build Agent", description: "Native build agent" }]);
      expect(doc.roleModelHealth.explorer.status).toBe("ok");
      expect(doc.roleModelHealth.vision.status).toBe("fallback_only"); // deepseek-v4.1-flash fallback is live!

      // F21 + F18: needs_input detection + native agent forwarding
      const qRes = await mcpClient.callTool({
        name: "aom_delegate_task",
        arguments: { role: "explorer", prompt: "Inspect", cwd: workDir, agent: "build" },
      });
      const qBody = JSON.parse((qRes.content as Array<{ text: string }>)[0].text);
      expect(qBody.status).toBe("needs_input");
      expect(qBody.pendingQuestion).toBe("Which output format?");
      expect(createdSessions[0].agent).toBe("build");

      // F10: Change config (policy drift) then answer via aom_steer_task -> rotates to a fresh session!
      await mcpClient.callTool({
        name: "aom_configure_role",
        arguments: { scope: "user", role: "explorer", fallbacks: ["opencode-go/deepseek-v4.1-flash#high"] },
      });
      const steerRes = await mcpClient.callTool({
        name: "aom_steer_task",
        arguments: { taskId: qBody.taskId, message: "Use structured format", timeoutMs: 5000 },
      });
      const steerBody = JSON.parse((steerRes.content as Array<{ text: string }>)[0].text);
      expect(steerBody.rotatedSession).toBe(true);
      expect(steerBody.sessionId).not.toBe(qBody.sessionId);

      // F22: Coder task with useWorktree: true creates isolated worktree and preserves modified files
      const wtRes = await mcpClient.callTool({
        name: "aom_delegate_task",
        arguments: { role: "coder", prompt: "WORKTREE_EDIT update index.ts", cwd: workDir, useWorktree: true },
      });
      const wtBody = JSON.parse((wtRes.content as Array<{ text: string }>)[0].text);
      expect(wtBody.status).toBe("completed");
      expect(wtBody.worktreePath).toBeTruthy();
      expect(fs.existsSync(wtBody.worktreePath)).toBe(true);
      expect(fs.readFileSync(path.join(wtBody.worktreePath, "index.ts"), "utf8")).toContain("42");
      // Main workDir stays untouched!
      expect(fs.readFileSync(path.join(workDir, "index.ts"), "utf8")).toContain("export const x = 1;");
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
