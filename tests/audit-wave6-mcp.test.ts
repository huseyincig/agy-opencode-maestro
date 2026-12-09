import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMaestroServer } from "../src/server.js";

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeConfig(dataDir: string, global: Record<string, unknown> = {}): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global }));
}

function makeDaemon(overrides: Record<string, unknown> = {}) {
  return {
    ensureEndpoint: async () => ({ url: "http://127.0.0.1:9", headers: {}, source: "env" as const }),
    probeHealth: async () => ({
      binary: "/usr/bin/opencode",
      version: "2.4.6",
      v2Compatible: true,
      endpoint: { url: "http://127.0.0.1:9", headers: {}, source: "env" as const },
    }),
    shutdown: async () => undefined,
    orphanWarnings: [],
    ...overrides,
  } as never;
}

async function connectServer(
  opts: Parameters<typeof createMaestroServer>[0],
  clientOptions?: ConstructorParameters<typeof Client>[1],
) {
  const { server, shutdown } = createMaestroServer(opts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "audit-client", version: "1.0.0" }, clientOptions);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, shutdown, client };
}

async function callJson(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  options?: Parameters<Client["callTool"]>[2],
): Promise<{ data: Record<string, unknown>; isError: boolean }> {
  const res = await client.callTool({ name, arguments: args }, undefined, options);
  const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "{}";
  return { data: JSON.parse(text) as Record<string, unknown>, isError: res.isError === true };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

const settle = () => new Promise((r) => setTimeout(r, 60));

interface StubOptions {
  models?: Array<Record<string, unknown>>;
  /** Session index is 1-based insertion order; returning undefined keeps that session running forever. */
  promptDelay?: (sessionIndex: number) => number | undefined;
}

async function startStub(opts: StubOptions = {}) {
  const models = opts.models ?? [
    { id: "hy4-flash", providerID: "opencode-go", name: "HY4 Flash", capabilities: { tools: true }, variants: [{ id: "high" }] },
    { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek", capabilities: { tools: true }, variants: [{ id: "high" }] },
    { id: "mimo-v2.6-flash", providerID: "opencode-go", name: "MiMo", capabilities: { tools: true } },
  ];
  const sse = new Set<http.ServerResponse>();
  const sessionIndex = new Map<string, number>();
  let counter = 0;
  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/info") return json(res, { version: "2.4.6", pid: 1 });
    if (req.method === "GET" && url.pathname === "/api/agent") return json(res, { data: [] });
    if (req.method === "GET" && url.pathname === "/api/skill") return json(res, { data: [] });
    if (req.method === "GET" && url.pathname === "/api/provider") return json(res, { data: [] });
    if (req.method === "GET" && url.pathname === "/api/model") return json(res, { data: models });
    if (req.method === "GET" && url.pathname === "/api/model/default") return json(res, { data: null });
    if (req.method === "GET" && url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      sse.add(res);
      res.on("close", () => sse.delete(res));
      res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_stub_${++counter}`;
      sessionIndex.set(id, counter);
      return json(res, { data: { id } });
    }
    const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (req.method === "POST" && promptMatch) {
      const sessionID = decodeURIComponent(promptMatch[1]);
      json(res, { data: { id: "msg_1" } });
      const index = sessionIndex.get(sessionID) ?? 0;
      const delay = opts.promptDelay ? opts.promptDelay(index) : 0;
      if (delay !== undefined) {
        setTimeout(() => {
          for (const stream of sse) {
            if (!stream.writableEnded) {
              stream.write(`data: ${JSON.stringify({ type: "session.execution.succeeded", sessionID })}\n\n`);
            }
          }
        }, delay);
      }
      return;
    }
    const waitMatch = url.pathname.match(/^\/api\/(?:experimental\/)?session\/([^/]+)\/wait$/);
    if (req.method === "POST" && waitMatch) {
      // Sessions with an undefined delay stay running; the others finish via SSE after the configured delay.
      const index = sessionIndex.get(decodeURIComponent(waitMatch[1])) ?? 0;
      const delay = opts.promptDelay ? opts.promptDelay(index) : 0;
      if (delay !== undefined) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, delay);
      }
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/context")) {
      return json(res, { data: [{ role: "assistant", text: "stub summary", tokens: { input: 1, output: 1 } }] });
    }
    if (req.method === "GET" && url.pathname.endsWith("/diff")) return json(res, { data: [] });
    if (req.method === "PUT" || req.method === "PATCH" || req.method === "POST") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const stream of sse) {
        if (!stream.writableEnded) stream.end();
      }
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("audit wave 6: MCP server roots, shutdown, progress, endpoint catalog, role count", () => {
  it("F09 ignores stale roots refreshes, awaits list_changed, and fails closed after a roots error", async () => {
    const dataDir = makeTmp("aom-w6-f09-data-");
    const rootA = makeTmp("aom-w6-f09-a-");
    const rootB = makeTmp("aom-w6-f09-b-");
    writeConfig(dataDir, { allowedExternalRoots: [] });

    const client = new Client(
      { name: "roots-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    let calls = 0;
    let failNext = false;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((resolve) => (firstStarted = resolve));
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      const call = ++calls;
      if (call === 1) {
        firstStarted();
        await firstGate;
        return { roots: [{ uri: pathToFileURL(rootA).href }] };
      }
      if (failNext) throw new Error("roots/list unavailable");
      return { roots: [{ uri: pathToFileURL(rootB).href }] };
    });

    const { server, shutdown } = createMaestroServer({ dataDir, daemon: makeDaemon() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await firstStartedP;
      // A newer refresh (gen 2) starts while gen 1 is still in flight.
      await client.sendRootsListChanged();
      await waitFor(() => calls >= 2);
      await settle();

      const committed = await callJson(client, "aom_configure_role", {
        scope: "workspace",
        cwd: rootB,
        maxConcurrency: 1,
      });
      expect(committed.isError).toBe(false);

      // Gen 1's late response must not overwrite the committed gen 2 roots.
      releaseFirst();
      await settle();
      const staleA = await callJson(client, "aom_configure_role", {
        scope: "workspace",
        cwd: rootA,
        maxConcurrency: 1,
      });
      expect(staleA.isError).toBe(true);
      const stillB = await callJson(client, "aom_configure_role", {
        scope: "workspace",
        cwd: rootB,
        maxConcurrency: 1,
      });
      expect(stillB.isError).toBe(false);

      // A failed refresh after roots were supported fails closed.
      failNext = true;
      await client.sendRootsListChanged();
      await waitFor(() => calls >= 3);
      await settle();
      const closed = await callJson(client, "aom_configure_role", {
        scope: "workspace",
        cwd: rootB,
        maxConcurrency: 1,
      });
      expect(closed.isError).toBe(true);

      // A newer successful refresh restores authorization.
      failNext = false;
      await client.sendRootsListChanged();
      await waitFor(() => calls >= 4);
      await settle();
      const recovered = await callJson(client, "aom_configure_role", {
        scope: "workspace",
        cwd: rootB,
        maxConcurrency: 1,
      });
      expect(recovered.isError).toBe(false);
    } finally {
      releaseFirst();
      await client.close().catch(() => undefined);
      await shutdown();
    }
  });

  it("F17 reuses a single in-flight shutdown promise across close/signal handlers", async () => {
    const dataDir = makeTmp("aom-w6-f17-");
    let daemonCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => (started = resolve));
    const daemon = makeDaemon({
      shutdown: async () => {
        daemonCalls++;
        started();
        await gate;
      },
    });

    const { shutdown } = createMaestroServer({ dataDir, daemon });
    const first = shutdown();
    const second = shutdown();
    expect(second).toBe(first);
    await startedP;
    expect(daemonCalls).toBe(1);

    release();
    await Promise.all([first, second]);
    expect(daemonCalls).toBe(1);

    const third = shutdown();
    expect(third).toBe(first);
    await third;
    expect(daemonCalls).toBe(1);
  });

  it("F39 invalidates the cached model catalog when the resolved endpoint URL changes", async () => {
    const dataDir = makeTmp("aom-w6-f39-data-");
    const workDir = makeTmp("aom-w6-f39-work-");
    writeConfig(dataDir, { allowedExternalRoots: [workDir] });
    const stubA = await startStub({ models: [{ id: "one", providerID: "p", name: "One", capabilities: { tools: true } }] });
    const stubB = await startStub({ models: [{ id: "two", providerID: "p", name: "Two", capabilities: { tools: true } }] });
    let endpoint = 0;
    const daemon = makeDaemon({
      ensureEndpoint: async () => ({ url: endpoint === 0 ? stubA.url : stubB.url, headers: {}, source: "env" }),
    });
    const { shutdown, client } = await connectServer({ dataDir, daemon });
    try {
      const first = await callJson(client, "aom_list_models", { cwd: workDir });
      expect((first.data.models as Array<{ id: string }>).map((m) => m.id)).toEqual(["p/one"]);

      endpoint = 1;
      // Any tool that resolves the OpenCode client must observe the new endpoint and drop stale catalog entries.
      await callJson(client, "aom_find_skills", { cwd: workDir });
      const second = await callJson(client, "aom_list_models", { cwd: workDir });
      expect((second.data.models as Array<{ id: string }>).map((m) => m.id)).toEqual(["p/two"]);
    } finally {
      await client.close().catch(() => undefined);
      await shutdown();
      await stubA.close();
      await stubB.close();
    }
  });

  it("F32 progress notifications only report tasks launched by the delegate invocation", async () => {
    const dataDir = makeTmp("aom-w6-f32-data-");
    const workDir = makeTmp("aom-w6-f32-work-");
    writeConfig(dataDir, { allowedExternalRoots: [workDir] });
    const stub = await startStub({ promptDelay: (index) => (index === 1 ? undefined : 3200) });
    const daemon = makeDaemon({
      ensureEndpoint: async () => ({ url: stub.url, headers: {}, source: "env" }),
    });
    const { shutdown, client } = await connectServer({ dataDir, daemon });
    try {
      const unrelated = await callJson(client, "aom_start_task", {
        role: "explorer",
        prompt: "unrelated long running task",
        cwd: workDir,
      });
      const unrelatedId = unrelated.data.taskId as string;
      expect(unrelatedId).toMatch(/^tsk_/);
      // Wait until its OpenCode session exists so the stub deterministically assigns index 1 to the unrelated task.
      await waitFor(async () => {
        const status = await callJson(client, "aom_task_status", { taskId: unrelatedId });
        return typeof status.data.sessionId === "string" && status.data.sessionId.length > 0;
      });

      const progressMessages: string[] = [];
      const res = await client.callTool(
        {
          name: "aom_delegate_task",
          arguments: { role: "explorer", prompt: "owned progress task", cwd: workDir },
          _meta: { progressToken: "f32-progress" },
        },
        undefined,
        { timeout: 20_000, onprogress: (progress) => progressMessages.push(String(progress.message ?? "")) },
      );
      const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "{}";
      const data = JSON.parse(text) as { status?: string };
      expect(res.isError).not.toBe(true);
      expect(data.status).toBe("completed");

      expect(progressMessages.length).toBeGreaterThan(0);
      for (const message of progressMessages) {
        expect(message).toMatch(/^Maestro \[1\]: /);
      }
      expect(progressMessages.some((message) => message.includes("explorer"))).toBe(true);

      await callJson(client, "aom_cancel_task", { taskId: unrelatedId });
    } finally {
      await client.close().catch(() => undefined);
      await shutdown();
      await stub.close();
    }
  });

  it("D03 advertises seven built-in specialist roles in the list-roles tool description", async () => {
    const dataDir = makeTmp("aom-w6-d03-");
    writeConfig(dataDir);
    const { shutdown, client } = await connectServer({ dataDir, daemon: makeDaemon() });
    try {
      const listed = await client.listTools();
      const listRoles = listed.tools.find((tool) => tool.name === "aom_list_roles");
      expect(listRoles?.description).toContain("7 built-in specialist roles");
    } finally {
      await client.close().catch(() => undefined);
      await shutdown();
    }
  });
});
