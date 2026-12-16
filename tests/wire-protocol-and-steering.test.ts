import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { auditWriterDiff } from "../src/roles.js";
import { OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { executeBatch } from "../src/batch.js";
import { createMaestroServer } from "../src/server.js";

describe("OpenCode v2 wire protocol, writer locks & task steering", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-fix-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
    fs.mkdirSync(path.join(workDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "app.ts"), "export const x = 1;");
    fs.writeFileSync(path.join(workDir, "docs", "ok.md"), "# ok");
    fs.mkdirSync(path.join(workDir, ".agents/skills/MySkill"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".agents/skills/MySkill/SKILL.md"),
      "---\nname: MySkill\ndescription: Mixed case skill\n---\nCheck things.",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("catches intra-repo symlink escape to src/app.ts and handles absolute paths in auditWriterDiff", () => {
    fs.symlinkSync(path.join(workDir, "src", "app.ts"), path.join(workDir, "docs", "evil-link.md"));
    const absOk = path.join(workDir, "docs", "ok.md");

    const res = auditWriterDiff(workDir, ["docs/evil-link.md", absOk], ["*.md", "**/*.md"]);
    expect(res.allowed).toEqual(["docs/ok.md"]);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0].path).toBe("docs/evil-link.md");
  });

  it("enforces strict v2 wire contract, V2Event data envelope, writer lock abort recovery, fail-closed diff, async 429 fallback & steer resume", async () => {
    const sseStreams: http.ServerResponse[] = [];
    let sseConnections = 0;
    let waitAbortedCount = 0;
    let activeChecks = 0;
    let sesCount = 0;
    const instructionKeys: string[] = [];
    const capturedSessionModels: unknown[] = [];
    const capturedPermBodies: unknown[] = [];
    let mode: "v2-events" | "writer-lock" | "diff-fail" | "err-empty" | "sse-429" | "steer-writer" = "v2-events";
    let writer1Prompted = false;

    const emitV2 = (ev: Record<string, unknown>, crlf = false) => {
      const sep = crlf ? "\r\n\r\n" : "\n\n";
      for (const s of sseStreams) {
        if (!s.writableEnded) s.write(`data: ${JSON.stringify(ev)}${sep}`);
      }
    };

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const readBody = async () => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      };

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
              { id: "muse-ember-1.1", providerID: "opencode-go", name: "Muse Ember", capabilities: { tools: true } },
              { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek", capabilities: { tools: true } },
              { id: "hy4-flash", providerID: "opencode-go", name: "HY4", capabilities: { tools: true } },
              { id: "mimo-v2.6-flash", providerID: "opencode-go", name: "MiMo", capabilities: { tools: true } },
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
      if (req.method === "GET" && url.pathname === "/api/session/active") {
        activeChecks++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        sseConnections++;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sseStreams.push(res);
        res.write(`data: ${JSON.stringify({ type: "server.connected" })}\r\n\r\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/session") {
        const body = await readBody();
        capturedSessionModels.push(body.model);
        // Enforce OpenCode v2.4.6 strict Model.Ref schema: { providerID, id, variant? }, NO modelID
        if (!body.model?.id || "modelID" in body.model) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "InvalidRequestError: Model.Ref requires id and forbids modelID" }));
          return;
        }
        const id = `ses_v2_${++sesCount}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }
      const instrMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/(.+)$/);
      if (req.method === "PUT" && instrMatch) {
        const key = decodeURIComponent(instrMatch[2]);
        instructionKeys.push(key);
        // Enforce OpenCode v2.4.6 strict InstructionEntry.Key: ^[a-z0-9][a-z0-9._-]*$
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Invalid InstructionEntry.Key: ${key}` }));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      const permMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/);
      if (req.method === "POST" && permMatch) {
        const body = await readBody();
        capturedPermBodies.push(body);
        // Enforce OpenCode v2.4.6 strict Permission.ReplyBody: { decision, message? }, NO reply
        if (!body.decision || "reply" in body) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "InvalidRequestError: requires decision, forbids reply" }));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        const sid = decodeURIComponent(promptMatch[1]);
        const body = await readBody();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "msg_1" } }));

        if (mode === "v2-events") {
          setTimeout(() => {
            emitV2({ type: "permission.asked", data: { id: "perm_v2", sessionID: sid } }, true);
            emitV2({ type: "session.reasoning.delta", data: { sessionID: sid, delta: "pondering" } }, true);
            emitV2({ type: "session.tool.input.started", data: { sessionID: sid, id: "call_1", name: "read" } }, true);
            emitV2({ type: "session.tool.called", data: { sessionID: sid, id: "call_1", input: { filePath: "docs/ok.md" } } }, true);
            emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } }, true);
          }, 20);
        } else if (mode === "writer-lock") {
          if (!writer1Prompted) {
            writer1Prompted = true;
            setTimeout(() => emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } }), 120);
          } else {
            setTimeout(() => emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } }), 20);
          }
        } else if (mode === "sse-429") {
          const isFirst = sesCount === 1;
          setTimeout(() => {
            if (isFirst) {
              emitV2({ type: "session.execution.failed", data: { sessionID: sid, error: { type: "RateLimitError", message: "429 rate limit exceeded" } } });
            } else {
              emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } });
            }
          }, 20);
        } else if (mode === "steer-writer") {
          setTimeout(() => {
            if (String(body.text).includes("FOLLOWUP")) {
              emitV2({ type: "permission.asked", data: { id: "perm_steer", sessionID: sid } });
            }
            emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } });
          }, 20);
        } else {
          setTimeout(() => emitV2({ type: "session.execution.succeeded", data: { sessionID: sid } }), 20);
        }
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/wait")) {
        // Hold wait open so we can verify SSE completion aborts wait cleanly!
        req.on("close", () => {
          waitAbortedCount++;
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/context")) {
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "err-empty") {
          res.end(JSON.stringify({ data: [{ role: "assistant", text: "", error: { message: "Upstream model failure" } }] }));
        } else {
          res.end(JSON.stringify({ data: [{ role: "assistant", text: "V2 verified output", tokens: { input: 5, output: 5 } }] }));
        }
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/diff")) {
        if (mode === "diff-fail") {
          res.writeHead(500);
          res.end("diff broken");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ path: "docs/ok.md" }] }));
        return;
      }
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new OpenCodeClient({ baseUrl, headers: {} });
    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs });

    try {
      // 1. Critical #1 & #2 + Important #1 & #2: V2 strict schema, CRLF V2Event data, InstructionEntry.Key, wait aborted on SSE finish
      mode = "v2-events";
      const r1 = await runner.runSync({ role: "explorer", prompt: "Inspect", cwd: workDir, skills: ["MySkill"] });
      expect(r1.status).toBe("completed");
      expect(capturedSessionModels[0]).toEqual({ providerID: "opencode-go", id: "muse-ember-1.1" });
      expect(instructionKeys).toContain("agy-skill.myskill");
      expect(capturedPermBodies).toEqual([
        expect.objectContaining({ decision: "reject" }),
      ]);
      expect(r1.toolCount).toBe(1);
      const logs = runLogs.readLogs(r1.taskId);
      expect(logs.entries.some((e) => e.summary?.includes("-> [read] docs/ok.md"))).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(waitAbortedCount).toBeGreaterThanOrEqual(1);

      // Rapid unsubscribe/resubscribe must NOT spawn duplicate SSE streams
      const u1 = client.subscribeEvents(() => {});
      u1();
      const u2 = client.subscribeEvents(() => {});
      const u3 = client.subscribeEvents(() => {});
      await new Promise((r) => setTimeout(r, 30));
      const connsBefore = sseConnections;
      await new Promise((r) => setTimeout(r, 30));
      expect(sseConnections).toBe(connsBefore);
      u2();
      u3();

      // 2. Critical #3: queued writer abort must NOT deadlock subsequent writers
      mode = "writer-lock";
      const w1 = runner.runSync({ role: "writer", prompt: "W1", cwd: workDir });
      const w2 = runner.runSync({ role: "writer", prompt: "W2 abort", cwd: workDir, timeoutMs: 40 });
      const [resW1, resW2] = await Promise.all([w1, w2]);
      expect(resW1.status).toBe("completed");
      expect(resW2.status).toBe("timed_out");
      const w3 = await runner.runSync({ role: "writer", prompt: "W3 after abort", cwd: workDir, timeoutMs: 1000 });
      expect(w3.status).toBe("completed");

      // 3. Critical #4: writer getSessionDiff failure fails closed
      mode = "diff-fail";
      const rDiff = await runner.runSync({ role: "writer", prompt: "Write doc", cwd: workDir });
      expect(rDiff.boundaryViolation).toBe(true);
      expect(rDiff.warnings.some((w) => /diff/i.test(w))).toBe(true);

      // 4. Important #3: errored zero-output turn is "failed", never "empty"; async SSE 429 triggers 1-hop fallback
      mode = "err-empty";
      const rErr = await runner.runSync({ role: "explorer", prompt: "Err", cwd: workDir });
      expect(rErr.status).toBe("failed");

      mode = "sse-429";
      sesCount = 0;
      const r429 = await runner.runSync({ role: "explorer", prompt: "Rate limit", cwd: workDir });
      expect(r429.status).toBe("completed");
      expect(r429.fallbackUsed).toBe(true);
      expect(r429.modelUsed).toBe("opencode-go/deepseek-v4.1-flash");

      // 5. Important #4: pre-execution throw in startAsync & executeBatch(failFast:false) does not strand or abort batch
      const badAsync = await runner.startAsync({
        role: "explorer",
        prompt: "Bad ctx",
        cwd: workDir,
        contextFiles: ["../../etc/passwd"],
      });
      const waitedBad = await runner.waitTasks([badAsync.taskId], { timeoutMs: 500 });
      expect(waitedBad.completed).toHaveLength(1);
      expect(waitedBad.completed[0].status).toBe("failed");

      mode = "v2-events";
      const batch = await executeBatch(runner, {
        tasks: [
          { id: "bad", role: "explorer", prompt: "Bad", cwd: workDir, contextFiles: ["../../escape.ts"] },
          { id: "good", role: "explorer", prompt: "Good", cwd: workDir },
        ],
        failFast: false,
      });
      expect(batch.status).toBe("partial");
      expect(batch.results.find((r) => r.batchItemId === "bad")?.status).toBe("failed");
      expect(batch.results.find((r) => r.batchItemId === "good")?.status).toBe("completed");

      // 6. Important #6: steerTask resuming finished writer enforces SSE permission auto-reject + auditWriterDiff + runLogs
      mode = "steer-writer";
      const wStart = await runner.runSync({ role: "writer", prompt: "Initial", cwd: workDir });
      expect(wStart.status).toBe("completed");
      const permBeforeSteer = capturedPermBodies.length;
      await runner.steerTask(wStart.taskId, "FOLLOWUP update", "steer");
      const waitedSteer = await runner.waitTasks([wStart.taskId], { timeoutMs: 1000 });
      expect(waitedSteer.completed[0].status).toBe("completed");
      expect(waitedSteer.completed[0].filesChanged).toEqual(["docs/ok.md"]);
      expect(capturedPermBodies.length).toBeGreaterThan(permBeforeSteer);
    } finally {
      client.close();
      for (const s of sseStreams) if (!s.writableEnded) s.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    void activeChecks;
  });

  it("rejects OpenCode v1 on OPENCODE_SERVER_URL and rotates cached client headers on credential change", async () => {
    let expectedAuth = "Basic dXNlcjpwMQ==";
    const server = http.createServer((req, res) => {
      if (req.url === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "1.18.0" }));
        return;
      }
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      const dm = new OpenCodeDaemonManager({
        dataDir,
        env: { ...process.env, OPENCODE_SERVER_URL: url },
      });
      await expect(dm.ensureEndpoint()).rejects.toThrow(/v2/i);

      // Credential rotation on same URL
      let currentAuth = "Basic dXNlcjpwMQ==";
      const fakeDaemon = {
        ensureEndpoint: async () => ({ url, headers: { authorization: currentAuth }, source: "service" as const }),
        probeHealth: async () => ({ binary: null, version: "2.4.6", v2Compatible: true, endpoint: { url, headers: { authorization: currentAuth }, source: "service" as const } }),
        shutdown: async () => {},
      };
      const { server: mcpSrv, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon as never });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const cli = new Client({ name: "rot", version: "1.0.0" });
      await Promise.all([mcpSrv.connect(st), cli.connect(ct)]);
      try {
        const res1 = await cli.callTool({ name: "aom_list_models", arguments: { cwd: workDir, refresh: true } });
        expect(res1.isError).not.toBe(true);

        // Rotate password on same URL
        expectedAuth = "Basic dXNlcjpwMg==";
        currentAuth = "Basic dXNlcjpwMg==";
        const res2 = await cli.callTool({ name: "aom_list_models", arguments: { cwd: workDir, refresh: true } });
        expect(res2.isError).not.toBe(true);
      } finally {
        await cli.close();
        await shutdown();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
