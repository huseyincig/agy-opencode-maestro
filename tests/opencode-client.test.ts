import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readServiceRegistration } from "../src/opencode/daemon.js";
import { OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";

describe("OpenCode v2 daemon & HTTP/SSE client", () => {
  let server: http.Server;
  let baseUrl: string;
  let waitCount = 0;
  let capturedSessionBody: Record<string, unknown> | null = null;
  let sseResponses: http.ServerResponse[] = [];
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-oc-"));
    waitCount = 0;
    capturedSessionBody = null;
    sseResponses = [];

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ version: "2.4.6", pid: 1234, urls: [baseUrl] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/model") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "hy4-flash-free",
                modelID: "hy4-flash-free",
                providerID: "opencode",
                name: "HY4 Flash Free",
                capabilities: { tools: true },
                limit: { context: 262144 },
                variants: [{ id: "low" }, { id: "high" }],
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
      if (req.method === "POST" && url.pathname === "/api/session") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        capturedSessionBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { id: "ses_test_1" } }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/experimental/session/ses_test_1/wait") {
        waitCount++;
        if (waitCount === 1) {
          // Hold until client refresh aborts first attempt
          req.on("close", () => {
            if (!res.writableEnded) res.end();
          });
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        sseResponses.push(res);
        res.write(`data: ${JSON.stringify({ type: "session.execution.started", sessionID: "ses_test_1" })}\n\n`);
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
    for (const r of sseResponses) {
      if (!r.writableEnded) r.end();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reads service.json from XDG_STATE_HOME and treats empty XDG_STATE_HOME as unset", () => {
    const stateDir = path.join(tmpDir, "state", "opencode");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:49999", password: "pw", pid: 42, version: "2.4.6" }),
    );
    const reg = readServiceRegistration({ XDG_STATE_HOME: path.join(tmpDir, "state"), HOME: tmpDir });
    expect(reg?.url).toBe("http://127.0.0.1:49999");
    expect(reg?.password).toBe("pw");

    const homeStateDir = path.join(tmpDir, ".local", "state", "opencode");
    fs.mkdirSync(homeStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeStateDir, "service.json"),
      JSON.stringify({ url: "http://127.0.0.1:48888", password: "pw2" }),
    );
    const fallback = readServiceRegistration({ XDG_STATE_HOME: "", HOME: tmpDir });
    expect(fallback?.url).toBe("http://127.0.0.1:48888");
  });

  it("queries V2 info, model catalog with variants/isFree, default null, and forwards session permissions", async () => {
    const client = new OpenCodeClient({ baseUrl, headers: {} });
    try {
      const info = await client.info();
      expect(info.version).toBe("2.4.6");

      const models = await client.listModels("/tmp");
      expect(models).toHaveLength(1);
      expect(models[0]).toMatchObject({
        id: "opencode/hy4-flash-free",
        isFree: true,
        contextLimit: 262144,
        variants: ["low", "high"],
        supportsTools: true,
      });

      expect(await client.getDefaultModel("/tmp")).toBeNull();

      const ses = await client.createSession({
        directory: "/tmp",
        title: "test",
        model: { providerID: "opencode", modelID: "hy4-flash-free" },
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      });
      expect(ses.id).toBe("ses_test_1");
      expect(capturedSessionBody?.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    } finally {
      client.close();
    }
  });

  it("refreshes waitSession across refreshIntervalMs and fans out multiplexed SSE events", async () => {
    const client = new OpenCodeClient({ baseUrl, headers: {} });
    try {
      const seenA: OpenCodeEvent[] = [];
      const seenB: OpenCodeEvent[] = [];
      const unsubA = client.subscribeEvents((e) => seenA.push(e));
      const unsubB = client.subscribeEvents((e) => seenB.push(e));

      await new Promise((r) => setTimeout(r, 60));
      expect(sseResponses.length).toBe(1);
      expect(seenA.some((e) => e.type === "session.execution.started")).toBe(true);
      expect(seenB.some((e) => e.type === "session.execution.started")).toBe(true);

      await client.waitSession("ses_test_1", { refreshIntervalMs: 50 });
      expect(waitCount).toBe(2);

      unsubA();
      unsubB();
    } finally {
      client.close();
    }
  });
});
