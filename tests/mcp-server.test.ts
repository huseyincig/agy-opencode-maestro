import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { createMaestroServer } from "../src/server.js";

const EXPECTED_TOOLS = [
  "aom_delegate_task",
  "aom_delegate_batch",
  "aom_start_task",
  "aom_wait_tasks",
  "aom_task_status",
  "aom_task_logs",
  "aom_steer_task",
  "aom_cancel_task",
  "aom_integrate_worktree",
  "aom_doctor",
  "aom_list_roles",
  "aom_list_models",
  "aom_find_skills",
  "aom_configure_role",
  "aom_collab_publish",
  "aom_collab_read",
  "aom_team",
  "aom_feedback",
].sort();

function assert32BitSchemaBounds(obj: unknown): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach(assert32BitSchemaBounds);
    return;
  }
  const rec = obj as Record<string, unknown>;
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "maxLength", "maxItems"]) {
    if (typeof rec[key] === "number") {
      expect(rec[key]).toBeLessThanOrEqual(2_147_483_647);
      expect(rec[key]).toBeGreaterThanOrEqual(-2_147_483_648);
    }
  }
  for (const v of Object.values(rec)) assert32BitSchemaBounds(v);
}

describe("MCP server (all 18 aom_* tools)", () => {
  let httpServer: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;
  let sseStreams: http.ServerResponse[];
  let sesCounter = 0;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-mcp-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
    fs.mkdirSync(path.join(workDir, ".agents/skills/demo-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".agents/skills/demo-skill/SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo analysis skill\n---\nAlways check edge cases.",
    );
    sseStreams = [];
    sesCounter = 0;

    httpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.6", pid: 999 }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/agent") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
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
              { id: "muse-ember-1.1", providerID: "opencode-go", name: "Muse Ember", capabilities: { tools: true }, variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] },
              { id: "hy4-flash", providerID: "opencode-go", name: "HY4 Flash", capabilities: { tools: true }, variants: [{ id: "none" }, { id: "high" }] },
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
        const id = `ses_mcp_${++sesCounter}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }
      if (req.method === "PUT" && url.pathname.includes("/instructions/entries/")) {
        res.writeHead(204);
        res.end();
        return;
      }
      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        const sid = decodeURIComponent(promptMatch[1]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "msg_1" } }));
        setTimeout(() => {
          for (const s of sseStreams) {
            if (!s.writableEnded) {
              s.write(`data: ${JSON.stringify({ type: "session.execution.succeeded", sessionID: sid })}\n\n`);
            }
          }
        }, 15);
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, 25);
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/context")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ role: "assistant", text: "MCP end-to-end summary", tokens: { input: 10, output: 5 } }],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/diff")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === "PATCH" || req.method === "POST") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    for (const s of sseStreams) {
      if (!s.writableEnded) s.end();
    }
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exposes exactly the 13 aom_* tools with 32-bit schema bounds and executes end-to-end", async () => {
    const ocClient = new OpenCodeClient({ baseUrl, headers: {} });
    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: baseUrl, headers: {}, source: "env" as const }),
      probeHealth: async () => ({
        binary: "/usr/bin/opencode",
        version: "2.4.6",
        v2Compatible: true,
        endpoint: { url: baseUrl, headers: {}, source: "env" as const },
      }),
      shutdown: async () => {},
    };

    const { server, shutdown } = createMaestroServer({
      dataDir,
      daemon: fakeDaemon as never,
      client: ocClient,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const listed = await mcpClient.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual(EXPECTED_TOOLS);
      for (const tool of listed.tools) {
        expect(tool.name.startsWith("aom_")).toBe(true);
        assert32BitSchemaBounds(tool.inputSchema);
      }

      const callJson = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await mcpClient.callTool({ name, arguments: args });
        const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "{}";
        return JSON.parse(text);
      };

      const doc = await callJson("aom_doctor", { cwd: workDir });
      expect(doc.v2Compatible).toBe(true);
      expect(doc.modelCount).toBe(2);

      const roles = await callJson("aom_list_roles", { cwd: workDir });
      expect(Object.keys(roles.roles).sort()).toEqual(["architect", "coder", "designer", "explorer", "sentinel", "vision", "writer"]);
      expect(roles.roles.explorer.variant).toBe("high");
      expect(roles.roles.explorer.availableVariants).toEqual(["low", "medium", "high", "max"]);
      expect(roles.roles.architect.variant).toBe("max");
      expect(roles.roles.designer.variant).toBe("high");

      const models = await callJson("aom_list_models", { cwd: workDir, query: "hy4" });
      expect(models.models[0].id).toBe("opencode-go/hy4-flash");

      const skills = await callJson("aom_find_skills", { cwd: workDir, query: "demo" });
      expect(skills.skills[0].name).toBe("demo-skill");

      const cfgVariant = await callJson("aom_configure_role", {
        scope: "user",
        role: "explorer",
        variant: "low",
      });
      expect(cfgVariant.effective.roles.explorer.model).toBe("opencode-go/muse-ember-1.1#low");

      const cfg = await callJson("aom_configure_role", {
        scope: "user",
        role: "explorer",
        mode: "replace",
        model: "opencode-go/hy4-flash",
      });
      expect(cfg.effective.roles.explorer.model).toBe("opencode-go/hy4-flash");

      const single = await callJson("aom_delegate_task", {
        role: "explorer",
        prompt: "Scan repo",
        cwd: workDir,
        skills: ["demo-skill"],
      });
      expect(single.status).toBe("completed");
      expect(single.summary).toBe("MCP end-to-end summary");

      const batch = await callJson("aom_delegate_batch", {
        tasks: [
          { id: "s1", role: "explorer", prompt: "Part 1", cwd: workDir },
          { id: "w1", role: "writer", prompt: "Write", cwd: workDir, dependsOn: ["s1"] },
        ],
      });
      expect(batch.status).toBe("completed");
      expect(batch.wavesExecuted).toBe(2);

      const started = await callJson("aom_start_task", {
        role: "explorer",
        prompt: "Async scan",
        cwd: workDir,
      });
      expect(started.taskId).toMatch(/^tsk_/);

      const waited = await callJson("aom_wait_tasks", { taskIds: [started.taskId], timeoutMs: 2000 });
      expect(waited.completed).toHaveLength(1);

      const status = await callJson("aom_task_status", { taskId: started.taskId });
      expect(status.status).toBe("completed");

      const logs = await callJson("aom_task_logs", { taskId: started.taskId, limit: 10 });
      expect(logs.totalLines).toBeGreaterThan(0);

      const steered = await callJson("aom_steer_task", {
        taskId: started.taskId,
        message: "Follow up",
        delivery: "steer",
      });
      expect(steered.sessionId).toBeTruthy();

      const cancelled = await callJson("aom_cancel_task", { taskId: started.taskId });
      expect(cancelled.taskId).toBe(started.taskId);
    } finally {
      await mcpClient.close();
      await shutdown();
    }
  });
});
