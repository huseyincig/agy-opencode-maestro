import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenCodeClient } from "../src/opencode/client.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { executeBatch, validateBatchDag } from "../src/batch.js";

interface MockSessionState {
  id: string;
  model: { providerID: string; modelID: string };
  permissions: unknown[];
  instructions: Record<string, string>;
  prompts: Array<{ text: string; delivery?: string }>;
  archived: boolean;
  interrupted: boolean;
}

describe("TaskRunner & Wave/DAG batch engine", () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;
  let sessions: Map<string, MockSessionState>;
  let sseStreams: http.ServerResponse[];
  let permissionReplies: Array<{ sessionID: string; reqId: string; reply: string }>;
  let sessionCounter = 0;
  let activeWriterOverlap = 0;
  let maxWriterOverlap = 0;

  let scenario:
    | "normal"
    | "empty"
    | "permission-ask"
    | "timeout"
    | "fallback-429"
    | "writer-violation"
    | "writer-serial"
    | "batch"
    | "steer" = "normal";

  function emitSse(event: Record<string, unknown>) {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const s of sseStreams) {
      if (!s.writableEnded) s.write(line);
    }
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-run-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { allowedExternalRoots: [workDir] } }));
    fs.mkdirSync(path.join(workDir, ".agents/skills/my-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".agents/skills/my-skill/SKILL.md"),
      "---\nname: my-skill\ndescription: Test skill\n---\nFollow rule X.",
    );
    fs.writeFileSync(path.join(workDir, "README.md"), "# hello");

    sessions = new Map();
    sseStreams = [];
    permissionReplies = [];
    sessionCounter = 0;
    activeWriterOverlap = 0;
    maxWriterOverlap = 0;
    scenario = "normal";

    server = http.createServer(async (req, res) => {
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
              { id: "beam-contributor", providerID: "opencode-go", name: "Beam Contributor", capabilities: { tools: true } },
              { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek Flash", capabilities: { tools: true } },
              { id: "hy4-flash", providerID: "opencode-go", name: "HY4 Flash", capabilities: { tools: true } },
              { id: "mimo-v2.6-flash", providerID: "opencode-go", name: "MiMo Flash", capabilities: { tools: true } },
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
        const body = await readBody();
        const id = `ses_${++sessionCounter}`;
        sessions.set(id, {
          id,
          model: body.model,
          permissions: body.permissions ?? [],
          instructions: {},
          prompts: [],
          archived: false,
          interrupted: false,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id } }));
        return;
      }

      const instrMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/instructions\/entries\/(.+)$/);
      if (req.method === "PUT" && instrMatch) {
        const ses = sessions.get(decodeURIComponent(instrMatch[1]));
        const body = await readBody();
        if (ses) ses.instructions[decodeURIComponent(instrMatch[2])] = String(body.value ?? "");
        res.writeHead(204);
        res.end();
        return;
      }

      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === "POST" && promptMatch) {
        const sid = decodeURIComponent(promptMatch[1]);
        const ses = sessions.get(sid)!;
        const body = await readBody();
        const reqModel = ses.model as { id?: string; modelID?: string };
        if (scenario === "fallback-429" && (reqModel.id === "beam-contributor" || reqModel.modelID === "beam-contributor")) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "rate limit exceeded" }));
          return;
        }
        ses.prompts.push({ text: body.text, delivery: body.delivery });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "msg_1" } }));

        if (scenario === "permission-ask") {
          setTimeout(() => {
            emitSse({ type: "permission.asked", sessionID: sid, properties: { id: "perm_1", sessionID: sid } });
          }, 15);
          setTimeout(() => emitSse({ type: "session.execution.succeeded", sessionID: sid }), 50);
        } else if (scenario === "empty") {
          setTimeout(() => emitSse({ type: "session.execution.succeeded", sessionID: sid }), 20);
        } else if (scenario === "timeout") {
          // Never complete
        } else if (scenario === "writer-serial") {
          activeWriterOverlap++;
          maxWriterOverlap = Math.max(maxWriterOverlap, activeWriterOverlap);
          setTimeout(() => {
            activeWriterOverlap--;
            emitSse({ type: "session.execution.succeeded", sessionID: sid });
          }, 50);
        } else if (scenario === "steer" && ses.prompts.length === 1) {
          setTimeout(() => emitSse({ type: "session.reasoning.delta", sessionID: sid, delta: "thinking..." }), 10);
          setTimeout(() => emitSse({ type: "session.execution.succeeded", sessionID: sid }), 120);
        } else if (scenario === "batch" && body.text.includes("FAIL_ME")) {
          setTimeout(() => emitSse({ type: "session.execution.failed", sessionID: sid, error: "boom" }), 25);
        } else {
          setTimeout(() => {
            emitSse({ type: "session.reasoning.delta", sessionID: sid, delta: "analyzing" });
            emitSse({ type: "session.tool.called", sessionID: sid, tool: "read", input: { filePath: "README.md" } });
            emitSse({ type: "session.execution.succeeded", sessionID: sid });
          }, 25);
        }
        return;
      }

      const waitMatch = url.pathname.match(/^\/api\/experimental\/session\/([^/]+)\/wait$/);
      if (req.method === "POST" && waitMatch) {
        if (scenario === "timeout") {
          req.on("close", () => {
            if (!res.writableEnded) res.end();
          });
          return;
        }
        const waitDelay = scenario === "steer" ? 140 : scenario === "writer-serial" ? 70 : 40;
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, waitDelay);
        return;
      }

      const ctxMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/context$/);
      if (req.method === "GET" && ctxMatch) {
        const sid = decodeURIComponent(ctxMatch[1]);
        const ses = sessions.get(sid)!;
        if (scenario === "empty") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ role: "assistant", text: "" }] }));
          return;
        }
        const replyText =
          scenario === "batch"
            ? `Result for ${ses.prompts[0]?.text ?? sid}`
            : `Scanned README.md cleanly (${ses.prompts.length} prompts)`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { role: "user", text: ses.prompts[0]?.text ?? "" },
              {
                role: "assistant",
                text: replyText,
                finish: "stop",
                tokens: { input: 100, output: 50, reasoning: 20, cache: { read: 30, write: 10 } },
                cost: 0.0005,
              },
            ],
          }),
        );
        return;
      }

      const diffMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/diff$/);
      if (req.method === "GET" && diffMatch) {
        const diffs =
          scenario === "writer-violation"
            ? [{ path: "README.md" }, { path: "src/app.ts" }]
            : [{ path: "README.md" }];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: diffs }));
        return;
      }

      const permMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/);
      if (req.method === "POST" && permMatch) {
        const body = await readBody();
        permissionReplies.push({
          sessionID: decodeURIComponent(permMatch[1]),
          reqId: decodeURIComponent(permMatch[2]),
          reply: body.decision,
        });
        res.writeHead(204);
        res.end();
        return;
      }

      const patchMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (req.method === "PATCH" && patchMatch) {
        const ses = sessions.get(decodeURIComponent(patchMatch[1]));
        const body = await readBody();
        if (ses && typeof body.archived === "boolean") ses.archived = body.archived;
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/session/active") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }

      const intMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
      if (req.method === "POST" && intMatch) {
        const ses = sessions.get(decodeURIComponent(intMatch[1]));
        if (ses) ses.interrupted = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ interrupted: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    for (const s of sseStreams) {
      if (!s.writableEnded) s.end();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeRunner() {
    const client = new OpenCodeClient({ baseUrl, headers: {} });
    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models,
      cooldowns,
      runLogs,
    });
    return { client, runner, runLogs };
  }

  it("runs explorer sync, injects built-in and explicit skills, sums all token fields, archives session, and writes JSONL", async () => {
    const { client, runner, runLogs } = makeRunner();
    try {
      const res = await runner.runSync({
        role: "explorer",
        prompt: "Explore README",
        cwd: workDir,
        skills: ["my-skill"],
      });
      expect(res.status).toBe("completed");
      expect(res.skillsInjected).toEqual(["codebase-investigation", "my-skill"]);
      expect(res.tokens.total).toBe(210);
      expect(res.costUsd).toBeCloseTo(0.0005);
      expect(res.toolCount).toBe(1);
      expect(sessions.get(res.sessionId!)?.archived).toBe(true);
      expect(sessions.get(res.sessionId!)?.instructions["agy-skill.my-skill"]).toContain("Follow rule X.");
      expect(runLogs.readLogs(res.taskId).totalLines).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });

  it("auto-rejects permission.asked, flags empty silent no-ops, and cancels/archives on sync timeout", async () => {
    const { client, runner } = makeRunner();
    try {
      scenario = "permission-ask";
      const r1 = await runner.runSync({ role: "explorer", prompt: "Ask", cwd: workDir });
      expect(r1.status).toBe("completed");
      expect(permissionReplies).toEqual([{ sessionID: r1.sessionId!, reqId: "perm_1", reply: "reject" }]);

      scenario = "empty";
      const r2 = await runner.runSync({ role: "explorer", prompt: "Empty", cwd: workDir });
      expect(r2.status).toBe("empty");

      scenario = "timeout";
      const r3 = await runner.runSync({ role: "explorer", prompt: "Hang", cwd: workDir, timeoutMs: 80 });
      expect(r3.status).toBe("timed_out");
      expect(sessions.get(r3.sessionId!)?.interrupted).toBe(true);
      expect(sessions.get(r3.sessionId!)?.archived).toBe(true);
    } finally {
      client.close();
    }
  });

  it("falls back 1 hop on provider 429, serializes writer per directory, and audits writer violations", async () => {
    const { client, runner } = makeRunner();
    try {
      scenario = "fallback-429";
      const r1 = await runner.runSync({ role: "explorer", prompt: "Retry", cwd: workDir });
      expect(r1.status).toBe("completed");
      expect(r1.fallbackUsed).toBe(true);
      expect(r1.modelUsed).toBe("opencode-go/deepseek-v4.1-flash");

      scenario = "writer-serial";
      await Promise.all([
        runner.runSync({ role: "writer", prompt: "Doc 1", cwd: workDir }),
        runner.runSync({ role: "writer", prompt: "Doc 2", cwd: workDir }),
      ]);
      expect(maxWriterOverlap).toBe(1);

      scenario = "writer-violation";
      const r3 = await runner.runSync({ role: "writer", prompt: "Touch code", cwd: workDir });
      expect(r3.boundaryViolation).toBe(true);
      expect(r3.warnings.some((w) => w.includes("src/app.ts"))).toBe(true);
    } finally {
      client.close();
    }
  });

  it("supports async start, wait with progress, steering, cancellation, and Wave/DAG batches", async () => {
    const { client, runner } = makeRunner();
    try {
      scenario = "steer";
      const started = await runner.startAsync({ role: "explorer", prompt: "Long scan", cwd: workDir });
      await new Promise((r) => setTimeout(r, 30));
      const steered = await runner.steerTask(started.taskId, "Focus on src/", "steer");
      expect(steered.delivery).toBe("steer");

      const progressEvents: number[] = [];
      const waited = await runner.waitTasks([started.taskId], {
        mode: "all",
        timeoutMs: 2000,
        onProgress: (p) => progressEvents.push(p.completed),
      });
      expect(waited.completed).toHaveLength(1);
      expect(waited.completed[0].summary).toContain("2 prompts");

      // DAG validation: reject cycles & dangling deps
      expect(() =>
        validateBatchDag([
          { id: "a", role: "explorer", prompt: "A", dependsOn: ["b"] },
          { id: "b", role: "explorer", prompt: "B", dependsOn: ["a"] },
        ]),
      ).toThrow(/cycle/i);
      expect(() =>
        validateBatchDag([{ id: "a", role: "explorer", prompt: "A", dependsOn: ["missing"] }]),
      ).toThrow(/unknown/i);

      // Wave batch with partial failure (failFast: false)
      scenario = "batch";
      const batch = await executeBatch(runner, {
        tasks: [
          { id: "a", role: "explorer", prompt: "FAIL_ME", cwd: workDir },
          { id: "b", role: "explorer", prompt: "OK_B", cwd: workDir },
          { id: "c", role: "writer", prompt: "Write summary", cwd: workDir, dependsOn: ["a"] },
          { id: "d", role: "writer", prompt: "Write B summary", cwd: workDir, dependsOn: ["b"] },
        ],
        failFast: false,
      });
      expect(batch.status).toBe("partial");
      const byId = new Map(batch.results.map((r) => [r.batchItemId, r]));
      expect(byId.get("a")?.status).toBe("failed");
      expect(byId.get("b")?.status).toBe("completed");
      expect(byId.get("c")?.status).toBe("failed");
      expect(byId.get("d")?.status).toBe("completed");
      // Downstream wave received upstream summary
      const dSession = sessions.get(byId.get("d")!.sessionId!);
      expect(dSession?.instructions["agy-role"]).toContain("Result for OK_B");
    } finally {
      client.close();
    }
  });
});
