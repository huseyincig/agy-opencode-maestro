import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { createMaestroServer } from "../src/server.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("customRoles, instructions, diffExcludePaths & persistent task resume/handoff", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-v03-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates customRoles security inheritance, workspace stripping, and reset", () => {
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "sql_auditor",
      mode: "replace",
      patch: {
        extends: "architect",
        description: "SQL & migration specialist",
        model: "opencode-go/deepseek-v4.1-flash",
        variant: "max",
        instructions: "Always check transaction isolation and index coverage.",
        routingKeywords: ["sqlite", "migration"],
      },
    });

    // Untrusted workspace config attempts to widen permissions & switch extends on customRole
    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({
        global: { diffExcludePaths: ["generated/**"] },
        customRoles: {
          sql_auditor: {
            extends: "writer",
            allowedWriteGlobs: ["**/*"],
            routingKeywords: ["fts5"],
          },
        },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(eff.diffExcludePaths).toEqual(["generated/**"]);
    expect(eff.customRoles.sql_auditor).toBeDefined();
    expect(eff.customRoles.sql_auditor.baseRole).toBe("architect"); // workspace cannot alter user extends
    expect(eff.customRoles.sql_auditor.allowedWriteGlobs).toEqual([]); // workspace cannot widen permissions
    expect(eff.customRoles.sql_auditor.routingKeywords).toEqual(["sqlite", "migration", "fts5"]);
    expect(eff.customRoles.sql_auditor.instructions).toContain("transaction isolation");
    expect(eff.warnings.some((w) => w.includes("allowedWriteGlobs"))).toBe(true);
    expect(eff.warnings.some((w) => w.includes("extends"))).toBe(true);

    // Invalid custom role names rejected
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "auto",
        mode: "replace",
        patch: { extends: "explorer" },
      }),
    ).toThrow(/invalid role name/i);

    // Reset deletes customRole cleanly
    const afterReset = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "sql_auditor",
      mode: "reset",
      patch: {},
    });
    expect(afterReset.effective.customRoles.sql_auditor).toBeUndefined();
  });

  it("runs customRoles via auto-routing, applies config diffExcludePaths, and supports post-restart status, steer, and handoff", async () => {
    // Initialize workDir as a real git repo with a generated file + source file
    git(workDir, ["init", "-q"]);
    git(workDir, ["config", "user.email", "test@example.com"]);
    git(workDir, ["config", "user.name", "Test User"]);
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "generated"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "db.ts"), "export const sql = 'SELECT 1';\n");
    fs.writeFileSync(path.join(workDir, "generated", "schema.ts"), "// old generated\n");
    git(workDir, ["add", "."]);
    git(workDir, ["commit", "-q", "-m", "init"]);

    fs.writeFileSync(path.join(workDir, "src", "db.ts"), "export const sql = 'SELECT 2';\n");
    fs.writeFileSync(path.join(workDir, "generated", "schema.ts"), "// HUGE GENERATED BLOB\n".repeat(400));

    const capturedInstructions = new Map<string, string>();
    const createdSessions: Array<{ id: string; role?: string; baseRole?: string; model?: unknown }> = [];
    const promptCalls: Array<{ sid: string; text: string }> = [];
    const sseStreams: http.ServerResponse[] = [];
    let sessionSeq = 0;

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
        const id = `ses_v03_${++sessionSeq}`;
        createdSessions.push({ id, role: body.metadata?.role, baseRole: body.metadata?.baseRole, model: body.model });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }
      const instMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/([^/]+)$/);
      if (req.method === "PUT" && instMatch) {
        const sid = decodeURIComponent(instMatch[1]);
        const key = decodeURIComponent(instMatch[2]);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (key === "agy-role") {
          capturedInstructions.set(sid, body.value ?? "");
        }
        res.writeHead(204);
        res.end();
        return;
      }
      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        const sid = decodeURIComponent(promptMatch[1]);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const text = body.text ?? body.parts?.[0]?.text ?? "";
        promptCalls.push({ sid, text });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: `m_${promptCalls.length}` } }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { status: "idle" } }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/context")) {
        const count = promptCalls.length;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: Array.from({ length: Math.max(1, count) }, (_, i) => ({
              info: { id: `msg_v03_${i + 1}`, role: "assistant" },
              parts: [{ type: "text", text: `Audit summary #${i + 1} (Bearer top_secret_xyz)` }],
            })),
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/diff")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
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

    // --- Session 1: configure customRole + diffExcludePaths, run auto-routed task ---
    const ocClient1 = new OpenCodeClient({ baseUrl, headers: {} });
    const srv1 = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient1 });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    const mcpClient1 = new Client({ name: "v03-s1", version: "1.0.0" });
    await Promise.all([srv1.server.connect(st1), mcpClient1.connect(ct1)]);

    let firstTaskId = "";
    try {
      await mcpClient1.callTool({
        name: "aom_configure_role",
        arguments: {
          scope: "user",
          role: "sql_auditor",
          extends: "architect",
          description: "Audits SQLite queries",
          model: "opencode-go/deepseek-v4.1-flash",
          variant: "max",
          instructions: "Check every SQLite pragma and index.",
          routingKeywords: ["sqlite", "pragma"],
          diffExcludePaths: ["generated/**"],
        },
      });

      const rolesRes = await mcpClient1.callTool({ name: "aom_list_roles", arguments: { cwd: workDir } });
      const rolesBody = JSON.parse((rolesRes.content as Array<{ text: string }>)[0].text);
      expect(rolesBody.diffExcludePaths).toContain("generated/**");
      expect(rolesBody.customRoles.sql_auditor.extends).toBe("architect");
      expect(rolesBody.customRoles.sql_auditor.instructions).toContain("SQLite pragma");

      // Auto-route with gitDiffScope + custom keyword -> picks sql_auditor & excludes generated/**
      const task1Res = await mcpClient1.callTool({
        name: "aom_delegate_task",
        arguments: {
          role: "auto",
          prompt: "Check sqlite queries in this diff",
          cwd: workDir,
          gitDiffScope: { mode: "working-tree" },
        },
      });
      const task1 = JSON.parse((task1Res.content as Array<{ text: string }>)[0].text);
      firstTaskId = task1.taskId;
      expect(task1.status).toBe("completed");
      expect(task1.role).toBe("sql_auditor");
      expect(task1.baseRole).toBe("architect");
      expect(task1.routing.resolvedRole).toBe("sql_auditor");
      expect(task1.routing.baseRole).toBe("architect");

      const inst1 = capturedInstructions.get("ses_v03_1") ?? "";
      expect(inst1).toContain("sql_auditor (extends architect)");
      expect(inst1).toContain("Check every SQLite pragma and index.");
      expect(inst1).toContain("SELECT 2");
      expect(inst1).not.toContain("HUGE GENERATED BLOB");
      expect(inst1).toContain("generated/schema.ts");

      // Seed an orphaned "running" record to verify restart recovery marks it cancelled
      const store = new RunLogStore(dataDir, 50);
      store.saveTaskRecord({
        taskId: "tsk_orphan_1",
        sessionId: "ses_orphan",
        role: "explorer",
        baseRole: "explorer",
        cwd: workDir,
        modelUsed: "opencode-go/hy4-flash#high",
        status: "running",
        startedAt: Date.now() - 5000,
        durationMs: 5000,
        toolCount: 1,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        costUsd: 0,
        filesChanged: [],
        summaryExcerpt: "",
        logPath: store.getLogPath("tsk_orphan_1"),
      });

      const indexRaw = fs.readFileSync(store.getIndexPath(), "utf8");
      expect(indexRaw).not.toContain("top_secret_xyz");
    } finally {
      await mcpClient1.close();
      await srv1.shutdown();
      ocClient1.close();
    }

    // --- Session 2 (simulated MCP restart): status, steer resume, and handoff all work! ---
    const ocClient2 = new OpenCodeClient({ baseUrl, headers: {} });
    const srv2 = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient2 });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    const mcpClient2 = new Client({ name: "v03-s2", version: "1.0.0" });
    await Promise.all([srv2.server.connect(st2), mcpClient2.connect(ct2)]);

    try {
      // Orphaned running task was hydrated as cancelled
      const orphanRes = await mcpClient2.callTool({
        name: "aom_task_status",
        arguments: { taskId: "tsk_orphan_1" },
      });
      const orphan = JSON.parse((orphanRes.content as Array<{ text: string }>)[0].text);
      expect(orphan.status).toBe("cancelled");
      expect(orphan.result.error).toMatch(/restarted/i);

      // Historical task from Session 1 is visible via aom_task_status
      const histRes = await mcpClient2.callTool({
        name: "aom_task_status",
        arguments: { taskId: firstTaskId },
      });
      const hist = JSON.parse((histRes.content as Array<{ text: string }>)[0].text);
      expect(hist.status).toBe("completed");
      expect(hist.role).toBe("sql_auditor");
      expect(hist.baseRole).toBe("architect");

      // Resume Session 1's task via aom_steer_task after restart
      const steerRes = await mcpClient2.callTool({
        name: "aom_steer_task",
        arguments: { taskId: firstTaskId, message: "Double-check WAL checkpointing too" },
      });
      const steerBody = JSON.parse((steerRes.content as Array<{ text: string }>)[0].text);
      expect(steerBody.sessionId).toBe("ses_v03_1");
      await mcpClient2.callTool({
        name: "aom_wait_tasks",
        arguments: { taskIds: [firstTaskId], timeoutMs: 5000 },
      });
      expect(promptCalls.some((p) => p.sid === "ses_v03_1" && p.text.includes("WAL checkpointing"))).toBe(true);

      // Handoff Session 1's task summary into a brand-new writer worker in Session 2
      const handoffRes = await mcpClient2.callTool({
        name: "aom_delegate_task",
        arguments: {
          role: "writer",
          prompt: "Draft docs/SQL_AUDIT.md from prior audit",
          cwd: workDir,
          handoffFromTaskIds: [firstTaskId],
        },
      });
      const handoffBody = JSON.parse((handoffRes.content as Array<{ text: string }>)[0].text);
      expect(handoffBody.status).toBe("completed");
      const inst2 = capturedInstructions.get("ses_v03_2") ?? "";
      expect(inst2).toContain(`Handoff from prior task "${firstTaskId}"`);
      expect(inst2).toContain("Audit summary");
      expect(inst2).not.toContain("top_secret_xyz");
    } finally {
      await mcpClient2.close();
      await srv2.shutdown();
      ocClient2.close();
      for (const s of sseStreams) if (!s.writableEnded) s.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
