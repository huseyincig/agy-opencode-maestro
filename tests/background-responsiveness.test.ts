import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeBatch } from "../src/batch.js";
import { registerTaskTools } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner, type TaskSnapshot } from "../src/runner.js";
import { createMaestroServer } from "../src/server.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error("waitFor timed out");
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
  return { data: JSON.parse(text), isError: res.isError === true };
}

async function startStub() {
  const sse = new Set<http.ServerResponse>();
  const sessions = new Map<string, { text: string }>();
  const prompted: string[] = [];
  let counter = 0;
  const json = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const emit = (event: Record<string, unknown>) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of sse) if (!stream.writableEnded) stream.write(line);
  };
  const readBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/info") return json(res, { version: "2.4.6", pid: 1 });
    if (req.method === "GET" && (url.pathname === "/api/agent" || url.pathname === "/api/skill" || url.pathname === "/api/provider")) {
      return json(res, { data: [] });
    }
    if (req.method === "GET" && url.pathname === "/api/model") {
      return json(res, {
        data: [
          { id: "hy4-flash", providerID: "opencode-go", name: "HY4 Flash", capabilities: { tools: true }, variants: [{ id: "high" }] },
          { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek", capabilities: { tools: true }, variants: [{ id: "high" }] },
        ],
      });
    }
    if (req.method === "GET" && url.pathname === "/api/model/default") return json(res, { data: null });
    if (req.method === "GET" && url.pathname === "/api/session/active") return json(res, { data: [] });
    if (req.method === "GET" && url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      sse.add(res);
      res.on("close", () => sse.delete(res));
      res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      const id = `ses_stub_${++counter}`;
      sessions.set(id, { text: "" });
      return json(res, { data: { id } });
    }
    const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
    if (req.method === "POST" && promptMatch) {
      const sid = decodeURIComponent(promptMatch[1]);
      const body = await readBody(req);
      const text = String(body.text ?? "");
      sessions.set(sid, { text });
      prompted.push(sid);
      json(res, { data: { id: `msg_${prompted.length}` } });
      const slow = /SLOW|HOLD/.test(text);
      const needs = /NEEDS/.test(text);
      const fail = /FAIL/.test(text);
      setTimeout(() => {
        if (slow) return;
        if (fail) emit({ type: "session.execution.failed", sessionID: sid, error: "boom" });
        else emit({ type: "session.execution.succeeded", sessionID: sid });
      }, 15);
      return;
    }
    const waitMatch = url.pathname.match(/^\/api\/(?:experimental\/)?session\/([^/]+)\/wait$/);
    if (req.method === "POST" && waitMatch) {
      const sid = decodeURIComponent(waitMatch[1]);
      if (/SLOW|HOLD/.test(sessions.get(sid)?.text ?? "")) {
        req.on("close", () => { if (!res.writableEnded) res.end(); });
        return;
      }
      setTimeout(() => { if (!res.writableEnded) { res.writeHead(204); res.end(); } }, 20);
      return;
    }
    if (req.method === "GET" && url.pathname.endsWith("/context")) {
      const sid = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
      const text = /NEEDS/.test(sessions.get(sid)?.text ?? "") ? "[NEEDS_INPUT]: Which mode?" : "stub summary";
      return json(res, {
        data: [{ role: "assistant", text, finish: "stop", tokens: { input: 10, output: 5 } }],
      });
    }
    if (req.method === "GET" && url.pathname.endsWith("/diff")) return json(res, { data: [] });
    if (req.method === "POST" && url.pathname.endsWith("/interrupt")) return json(res, { interrupted: true });
    if (req.method === "PUT" || req.method === "PATCH" || req.method === "POST") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    promptedCount: () => prompted.length,
    close: async () => {
      for (const stream of sse) if (!stream.writableEnded) stream.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function buildValidatorFixture(root: string, mcpConfigText: string): string {
  const write = (rel: string, content: string) => {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), "scripts", "validate-plugin.mjs"), path.join(root, "scripts", "validate-plugin.mjs"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  write("plugin.json", JSON.stringify({
    name: "agy-opencode-maestro", displayName: "Maestro", description: "d", version: "1.0.0",
    logo: "logo.txt", suggestedPrompts: ["a", "b", "c"],
  }));
  write("logo.txt", "x");
  write("mcp_config.json", mcpConfigText);
  write("dist/server.mjs", 'if (process.argv.includes("--help")) { console.log("v1.0.0"); process.exit(0); }\n');
  write("rules/AGENTS.md", "# rules\n");
  write("rules/GEMINI.md", "# rules\n");
  write("skills/agy-opencode-maestro/SKILL.md", "---\nname: agy-opencode-maestro\ndescription: x\n---\n");
  for (const ws of [
    "codebase-investigation", "architecture-review", "security-assessment",
    "implementation-verification", "interface-design", "technical-writing", "interface-inspection",
  ]) {
    write(`worker-skills/${ws}/SKILL.md`, `---\nname: ${ws}\ndescription: x\n---\n`);
  }
  return path.join(root, "scripts", "validate-plugin.mjs");
}

function runValidator(scriptPath: string) {
  return spawnSync(process.execPath, [scriptPath], { encoding: "utf8", timeout: 8000 });
}

describe("Option C: background responsiveness contracts", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;
  let stub: Awaited<ReturnType<typeof startStub>>;
  let openCodeClient: OpenCodeClient;
  let runLogs: RunLogStore;
  let runner: TaskRunner;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-bg-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { allowedExternalRoots: [workDir], maxConcurrency: 1 } }),
    );
    stub = await startStub();
    openCodeClient = new OpenCodeClient({ baseUrl: stub.url, headers: {} });
    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: openCodeClient, cooldowns });
    runLogs = new RunLogStore(dataDir);
    runner = new TaskRunner({
      dataDir, getClient: async () => openCodeClient, models, cooldowns, runLogs,
    });
  });

  afterEach(async () => {
    await runner.cancelAll().catch(() => undefined);
    openCodeClient.close();
    await stub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("declares per-tool backgrounding only for the three multi-minute blocking tools", () => {
    const configPath = path.join(process.cwd(), "mcp_config.json");
    const raw = fs.readFileSync(configPath);
    expect(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf).toBe(false);
    const mcpConfig = JSON.parse(raw.toString("utf8"));
    const srv = mcpConfig.mcpServers.aom;
    expect(srv.command).toBe("node");
    expect(srv.args).toEqual(["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"]);
    expect(srv.timeoutSeconds).toBe(3660);
    expect(srv.eager).not.toBe(true);
    expect(srv.tools).toEqual({
      aom_delegate_task: { background: "always" },
      aom_delegate_batch: { background: "always" },
      aom_wait_tasks: { background: "always" },
    });
    for (const name of ["aom_start_task", "aom_steer_task", "aom_task_status", "aom_cancel_task", "aom_task_logs", "aom_doctor"]) {
      expect(srv.tools[name]).toBeUndefined();
    }
  });

  it("validator accepts the new mcp_config and rejects malformed tool background/eager entries", () => {
    const fixtureRoot = path.join(tmpDir, "validator-fixture");
    const actualConfig = fs.readFileSync(path.join(process.cwd(), "mcp_config.json"), "utf8");
    const script = buildValidatorFixture(fixtureRoot, actualConfig);
    const valid = runValidator(script);
    expect(valid.stderr).toBe("");
    expect(valid.status).toBe(0);

    const validTools = {
      aom_delegate_task: { background: "always" },
      aom_delegate_batch: { background: "always" },
      aom_wait_tasks: { background: "always" },
    };
    const withTools = (tools: unknown) => JSON.stringify({
      mcpServers: {
        aom: {
          command: "node",
          args: ["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"],
          timeoutSeconds: 3660,
          tools,
        },
      },
    });
    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), withTools({ ...validTools, aom_start_task: { background: "off", eager: false } }));
    expect(runValidator(script).status).toBe(0);

    const requiredOff = withTools({ ...validTools, aom_delegate_task: { background: "off" } });
    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), requiredOff);
    const requiredOffRes = runValidator(script);
    expect(requiredOffRes.status).toBe(1);
    expect(requiredOffRes.stderr).toContain("aom_delegate_task");

    const missingRequired = withTools({ aom_delegate_task: { background: "always" }, aom_wait_tasks: { background: "always" } });
    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), missingRequired);
    const missingRes = runValidator(script);
    expect(missingRes.status).toBe(1);
    expect(missingRes.stderr).toContain("aom_delegate_batch");

    const badBackground = withTools({ ...validTools, aom_wait_tasks: { background: "sometimes" } });
    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), badBackground);
    const badBgRes = runValidator(script);
    expect(badBgRes.status).toBe(1);
    expect(badBgRes.stderr).toContain("background");

    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), withTools({ ...validTools, aom_wait_tasks: { eager: "yes" } }));
    const badEagerRes = runValidator(script);
    expect(badEagerRes.status).toBe(1);
    expect(badEagerRes.stderr).toContain("eager");

    fs.writeFileSync(path.join(fixtureRoot, "mcp_config.json"), withTools(["aom_wait_tasks"]));
    const badShapeRes = runValidator(script);
    expect(badShapeRes.status).toBe(1);
    expect(badShapeRes.stderr).toContain("tools");
  });

  it("aom_task_status preserves legacy shapes and filters with activeOnly, taskIds, and limit", async () => {
    const run = (prompt: string, extra: Record<string, unknown> = {}) =>
      runner.runSync({ role: "explorer", prompt, cwd: workDir, ...extra });
    const done1 = await run("OK completed one");
    await sleep(12);
    const failed = await run("FAIL task");
    await sleep(12);
    const needs = await run("NEEDS task");
    await sleep(12);
    const timedOut = await run("SLOW timed out", { timeoutMs: 70 });
    await sleep(12);
    const running = await runner.startAsync({ role: "explorer", prompt: "SLOW running", cwd: workDir });
    await waitFor(() => (runner.getStatus(running.taskId) as TaskSnapshot).status === "running");
    await sleep(12);
    const queued = await runner.startAsync({ role: "explorer", prompt: "SLOW queued", cwd: workDir });
    await waitFor(() => (runner.getStatus(queued.taskId) as TaskSnapshot).status === "queued");
    await sleep(12);
    const queued2 = await runner.startAsync({ role: "explorer", prompt: "SLOW queued two", cwd: workDir });
    await runner.cancelTask(queued2.taskId);
    expect((runner.getStatus(done1.taskId) as TaskSnapshot).status).toBe("completed");
    expect((runner.getStatus(failed.taskId) as TaskSnapshot).status).toBe("failed");
    expect((runner.getStatus(needs.taskId) as TaskSnapshot).status).toBe("needs_input");
    expect((runner.getStatus(timedOut.taskId) as TaskSnapshot).status).toBe("timed_out");
    expect((runner.getStatus(queued2.taskId) as TaskSnapshot).status).toBe("cancelled");

    const server = new McpServer({ name: "status-test", version: "1.0.0" });
    registerTaskTools({
      server, runner, runLogs, awaitRootsReady: async () => undefined,
      getMcpRoots: () => [workDir], resolveToolCwd: (cwd?: string) => cwd ?? workDir,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "status-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const idsNewestFirst = [queued2.taskId, queued.taskId, running.taskId, timedOut.taskId, needs.taskId, failed.taskId, done1.taskId];
      const legacy = await callTool(client, "aom_task_status", {});
      expect(legacy.isError).toBe(false);
      expect(legacy.data.map((s: { taskId: string }) => s.taskId)).toEqual(idsNewestFirst);

      const active = await callTool(client, "aom_task_status", { activeOnly: true });
      expect(active.data.map((s: { taskId: string }) => s.taskId)).toEqual([queued.taskId, running.taskId, needs.taskId]);
      expect(active.data.every((s: { status: string }) => ["queued", "running", "needs_input"].includes(s.status))).toBe(true);

      const filtered = await callTool(client, "aom_task_status", {
        taskIds: [done1.taskId, failed.taskId, "tsk_missing"],
      });
      expect(filtered.data.map((s: { taskId: string }) => s.taskId)).toEqual([failed.taskId, done1.taskId]);

      const limited = await callTool(client, "aom_task_status", { limit: 3 });
      expect(limited.data.map((s: { taskId: string }) => s.taskId)).toEqual(idsNewestFirst.slice(0, 3));

      const composed = await callTool(client, "aom_task_status", {
        taskIds: [done1.taskId, running.taskId, queued.taskId, needs.taskId],
        activeOnly: true,
        limit: 2,
      });
      expect(composed.data.map((s: { taskId: string }) => s.taskId)).toEqual([queued.taskId, running.taskId]);

      const single = await callTool(client, "aom_task_status", { taskId: running.taskId });
      expect(Array.isArray(single.data)).toBe(false);
      expect(single.data).toMatchObject({ taskId: running.taskId, status: "running" });
      expect(single.data.result).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("documents host-neutral backgrounding and filter guidance across MCP instructions and tool descriptions", async () => {
    const server = new McpServer({ name: "docs-test", version: "1.0.0" });
    registerTaskTools({
      server, runner, runLogs, awaitRootsReady: async () => undefined,
      getMcpRoots: () => [workDir], resolveToolCwd: (cwd?: string) => cwd ?? workDir,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "docs-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const byName = new Map(listed.tools.map((t) => [t.name, t]));
      for (const name of ["aom_delegate_task", "aom_delegate_batch"]) {
        const desc = byName.get(name)?.description ?? "";
        expect(desc).toMatch(/background/i);
        expect(desc).toMatch(/aom_start_task/);
      }
      const waitDesc = byName.get("aom_wait_tasks")?.description ?? "";
      expect(waitDesc).toMatch(/never cancels|never cancel/i);
      expect(waitDesc).toMatch(/mode/i);
      expect(waitDesc).toMatch(/background/i);
      const steerDesc = byName.get("aom_steer_task")?.description ?? "";
      expect(steerDesc).toMatch(/asynchronous/i);
      expect(steerDesc).toMatch(/aom_wait_tasks/);
      expect(steerDesc).toMatch(/aom_task_status/);
      const steerProps = (byName.get("aom_steer_task")?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties;
      expect(steerProps?.timeoutMs?.description ?? "").toMatch(/resumed execution budget|timeout/i);
      const statusDesc = byName.get("aom_task_status")?.description ?? "";
      expect(statusDesc).toMatch(/activeOnly/);
      expect(statusDesc).toMatch(/taskIds/);
      expect(statusDesc).toMatch(/limit/);
      const statusProps = (byName.get("aom_task_status")?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect(Object.keys(statusProps)).toEqual(expect.arrayContaining(["taskId", "activeOnly", "taskIds", "limit"]));
      expect(statusProps.taskIds).toMatchObject({ maxItems: 50 });
      expect(statusProps.limit).toMatchObject({ minimum: 1, maximum: 200 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("publishes host-neutral backgrounding and status-filter guidance in MCP server instructions", async () => {
    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: stub.url, headers: {}, source: "env" as const }),
      probeHealth: async () => ({
        binary: "/usr/bin/opencode", version: "2.4.6", v2Compatible: true,
        endpoint: { url: stub.url, headers: {}, source: "env" as const },
      }),
      shutdown: async () => undefined,
    } as never;
    const { server, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "instructions-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const instructions = client.getInstructions() ?? "";
      for (const name of ["aom_delegate_task", "aom_delegate_batch", "aom_wait_tasks", "aom_start_task"]) {
        expect(instructions).toContain(name);
      }
      expect(instructions).toMatch(/background/i);
      expect(instructions).toContain('mode: "any"');
      expect(instructions).toContain("activeOnly: true");
      expect(instructions).toContain("limit");
    } finally {
      await client.close();
      await server.close();
      await shutdown();
    }
  });

  it("runSync external AbortSignal aborts a running task cleanly to a terminal state", async () => {
    const ac = new AbortController();
    let taskId = "";
    const pending = runner.runSync(
      { role: "explorer", prompt: "HOLD abort me", cwd: workDir },
      { signal: ac.signal, onTaskLaunched: (id) => { taskId = id; } },
    );
    await waitFor(() => taskId !== "" && (runner.getStatus(taskId) as TaskSnapshot).status === "running");
    await waitFor(() => stub.promptedCount() >= 1);
    ac.abort("user-cancelled");
    const res = await pending;
    expect(res.status).toBe("cancelled");
    const snap = runner.getStatus(taskId) as TaskSnapshot;
    expect(snap.status).toBe("cancelled");
    expect(snap.result?.status).toBe("cancelled");
  });

  it("executeBatch external AbortSignal cancels running/unstarted items and releases batch/group resources", async () => {
    const ac = new AbortController();
    const batchPromise = executeBatch(runner, {
      tasks: [
        { id: "a", role: "explorer", prompt: "SLOW batch a", cwd: workDir },
        { id: "b", role: "explorer", prompt: "SLOW batch b", cwd: workDir },
        { id: "c", role: "explorer", prompt: "OK batch c", cwd: workDir, dependsOn: ["a"] },
      ],
      maxConcurrency: 1,
      enableCollaborationGroup: true,
      signal: ac.signal,
    });
    await waitFor(() => stub.promptedCount() >= 1);
    ac.abort("user-cancelled");
    const batch = await batchPromise;
    expect(batch.collaborationGroupId).toMatch(/^grp_/);
    const byId = new Map(batch.results.map((r) => [r.batchItemId, r]));
    expect(byId.get("a")?.status).toBe("cancelled");
    expect(byId.get("b")?.status).toBe("cancelled");
    expect(byId.get("c")?.status).toBe("failed");
    expect(byId.get("c")?.error ?? "").toMatch(/upstream dependency/i);
    const group = runner.getTeamGroupStatus(batch.collaborationGroupId!, { workspaceRoots: [workDir] });
    expect(group.state).toBe("closed");
    const after = await runner.runSync({ role: "explorer", prompt: "OK after abort", cwd: workDir });
    expect(after.status).toBe("completed");
  });

  it("waitTasks AbortSignal returns promptly without cancelling the underlying running worker", async () => {
    const started = await runner.startAsync({ role: "explorer", prompt: "HOLD wait abort", cwd: workDir });
    await waitFor(() => stub.promptedCount() >= 1 && (runner.getStatus(started.taskId) as TaskSnapshot).status === "running");
    const ac = new AbortController();
    const startedWait = Date.now();
    const waitPromise = runner.waitTasks([started.taskId], {
      mode: "all", timeoutMs: 2000, signal: ac.signal,
    });
    setTimeout(() => ac.abort("client-abort"), 40);
    const waited = await waitPromise;
    const elapsed = Date.now() - startedWait;
    expect(elapsed).toBeLessThan(1000);
    expect(waited.completed).toHaveLength(0);
    expect(waited.running.map((s) => s.taskId)).toEqual([started.taskId]);
    expect((runner.getStatus(started.taskId) as TaskSnapshot).status).toBe("running");
    await runner.cancelTask(started.taskId);
  });

  it("resolves runSync with needs_input and blocks batch dependents cleanly", async () => {
    const needs = await runner.runSync({ role: "explorer", prompt: "NEEDS input", cwd: workDir });
    expect(needs.status).toBe("needs_input");
    expect(needs.pendingQuestion).toContain("Which mode");
    const promptedBeforeBatch = stub.promptedCount();
    const batch = await executeBatch(runner, {
      tasks: [
        { id: "ask", role: "explorer", prompt: "NEEDS batch input", cwd: workDir },
        { id: "dep", role: "explorer", prompt: "OK dependent", cwd: workDir, dependsOn: ["ask"] },
      ],
      failFast: false,
    });
    const byId = new Map(batch.results.map((r) => [r.batchItemId, r]));
    expect(byId.get("ask")?.status).toBe("needs_input");
    expect(byId.get("dep")?.status).toBe("failed");
    expect(byId.get("dep")?.error ?? "").toMatch(/upstream dependency/i);
    expect(stub.promptedCount()).toBe(promptedBeforeBatch + 1);
  });
});
