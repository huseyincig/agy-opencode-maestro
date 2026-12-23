import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { OpenCodeClient, OpenCodeHttpError } from "../src/opencode/client.js";
import { OpenCodeDaemonManager, resolveOpencodeBinary } from "../src/opencode/daemon.js";
import { SseEventHub } from "../src/opencode/events.js";
import { isRunnableOpencodeFile } from "../src/opencode/process-helpers.js";
import {
  getProcessStartIdentity,
  isPidRunning,
  terminateOwnedProcess,
  verifyOpencodeServeProcess,
} from "../src/opencode/process.js";

const tmpDirs: string[] = [];
const POSIX = process.platform !== "win32";
const MAX_BUFFER = 4 * 1024 * 1024;

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

function writeScript(dir: string, name: string, body: string, mode = 0o755): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode });
  fs.chmodSync(file, mode);
  return file;
}

function cmdlineHasServe(pid: number): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("serve");
  } catch {
    return !POSIX || process.platform !== "linux";
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("audit wave 6: OpenCode SSE, daemon ownership, HTTP client hardening", () => {
  let server: http.Server;
  let baseUrl: string;
  let infoStatus: number;
  let infoBody: string;
  let diffPayload: unknown;
  let activeDelayMs: number;

  beforeEach(async () => {
    infoStatus = 200;
    infoBody = JSON.stringify({ version: "2.4.6" });
    diffPayload = [];
    activeDelayMs = 0;
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/info") {
        res.writeHead(infoStatus, { "content-type": "application/json" });
        res.end(infoBody);
        return;
      }
      if (url.pathname === "/api/session/active") {
        const send = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
        };
        if (activeDelayMs > 0) {
          const timer = setTimeout(send, activeDelayMs);
          req.on("close", () => clearTimeout(timer));
        } else send();
        return;
      }
      if (url.pathname.endsWith("/wait")) {
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      if (url.pathname === "/api/session/ses_diff/diff") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: diffPayload }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("F11 cancels an unused non-OK SSE response body before retrying", async () => {
    let cancels = 0;
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches++;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
        },
        cancel() {
          cancels++;
        },
      });
      return new Response(body, { status: 503 });
    });
    const hub = new SseEventHub({ getUrl: () => "http://127.0.0.1:1/api/event", getHeaders: () => ({}) });
    const unsub = hub.subscribe(() => undefined);
    await sleep(60);
    unsub();
    hub.close();
    expect(fetches).toBeGreaterThanOrEqual(1);
    expect(cancels).toBeGreaterThanOrEqual(1);
  });

  it("F48 dispatches a >4MiB chunk of complete frames but rejects an oversized incomplete residual", async () => {
    const encoder = new TextEncoder();
    let chunk = "";
    for (let i = 0; i < 6500; i++) {
      chunk += `data: ${JSON.stringify({ type: "bulk", n: i, pad: "a".repeat(700) })}\n\n`;
    }
    expect(chunk.length).toBeGreaterThan(MAX_BUFFER);
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const hub = new SseEventHub({ getUrl: () => "http://127.0.0.1:1/api/event", getHeaders: () => ({}) });
    const seen: number[] = [];
    const unsub = hub.subscribe((event) => {
      if (event.type === "bulk") seen.push(event.n as number);
    });
    await sleep(150);
    unsub();
    hub.close();
    expect(seen).toHaveLength(6500);

    let cancels = 0;
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${"x".repeat(4_300_000)}`));
          },
          cancel() {
            cancels++;
          },
        }),
        { status: 200 },
      );
    });
    const hub2 = new SseEventHub({ getUrl: () => "http://127.0.0.1:1/api/event", getHeaders: () => ({}) });
    const seen2: string[] = [];
    const unsub2 = hub2.subscribe((event) => seen2.push(event.type));
    await sleep(320);
    unsub2();
    hub2.close();
    expect(seen2).toEqual([]);
    expect(fetches).toBeGreaterThanOrEqual(2);
    expect(cancels).toBeGreaterThanOrEqual(1);
  });

  it.skipIf(!POSIX)("F35 skips a non-executable opencode candidate so a later valid binary wins", () => {
    const home = makeTmp("aom-f35-home-");
    const defaultBinDir = path.join(home, ".opencode", "bin");
    fs.mkdirSync(defaultBinDir, { recursive: true });
    const executable = writeScript(defaultBinDir, "opencode", "#!/bin/sh\nexit 0\n", 0o755);
    const nonExecutable = writeScript(home, "opencode-not-executable", "#!/bin/sh\nexit 0\n", 0o644);

    expect(isRunnableOpencodeFile(nonExecutable)).toBe(false);
    expect(isRunnableOpencodeFile(executable)).toBe(true);
    const resolved = resolveOpencodeBinary({
      HOME: home,
      OPENCODE_BIN: nonExecutable,
      PATH: "",
    } as NodeJS.ProcessEnv);
    expect(resolved).toBe(executable);
  });

  it("F33 revalidates live v2 compatibility and never returns a failed cached endpoint", async () => {
    const dataDir = makeTmp("aom-f33-data-");
    const manager = new OpenCodeDaemonManager({
      dataDir,
      env: { ...process.env, HOME: dataDir, OPENCODE_SERVER_URL: baseUrl },
    });
    try {
      const endpoint = await manager.ensureEndpoint();
      expect(endpoint.url).toBe(baseUrl);
      const probe = await manager.probeHealth();
      expect(probe.v2Compatible).toBe(true);
      expect(probe.endpoint).not.toBeNull();

      // Cached endpoint silently downgrades to v1 -> must reject, never return the stale endpoint.
      infoBody = JSON.stringify({ version: "1.9.0" });
      await expect(manager.ensureEndpoint()).rejects.toThrow(/no longer a supported OpenCode v2/i);

      // Cached endpoint becomes unreachable -> no cached endpoint is returned.
      infoStatus = 500;
      infoBody = "down";
      await expect(manager.ensureEndpoint()).rejects.toThrow(/unreachable|health check/i);
      const failedProbe = await manager.probeHealth();
      expect(failedProbe.endpoint).toBeNull();
    } finally {
      await manager.shutdown();
    }
  });

  it.skipIf(!POSIX)("F34 persists managed daemon ownership state before HTTP startup/hydration", async () => {
    const home = makeTmp("aom-f34-home-");
    const binaryDir = makeTmp("aom-f34-bin-");
    const binary = writeScript(
      binaryDir,
      "opencode",
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.4.6"; exit 0; fi\nsleep 30\n',
    );
    const dataDir = makeTmp("aom-f34-data-");
    const manager = new OpenCodeDaemonManager({
      dataDir,
      env: { ...process.env, HOME: home, OPENCODE_BIN: binary },
    });
    const statePath = path.join(dataDir, "daemon.json");
    let pending: Promise<unknown> | undefined;
    try {
      pending = manager.ensureEndpoint().catch((err) => err);
      await waitFor(() => fs.existsSync(statePath), 4000);
      const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      expect(typeof state.pid).toBe("number");
      expect(state.ownerPid).toBe(process.pid);
      // Written before the HTTP server is reachable/unhydrated.
      expect(state.url).toBeUndefined();
      if (process.platform === "linux") expect(typeof state.startId).toBe("string");
    } finally {
      await manager.shutdown();
      await pending?.catch(() => undefined);
    }
  });

  it("F45-client normalizes diff entries that only provide file or path", async () => {
    diffPayload = [
      { file: "src/a.ts", additions: 2 },
      { path: "src/b.ts", deletions: 1 },
    ];
    const client = new OpenCodeClient({ baseUrl });
    try {
      const diff = await client.getSessionDiff("ses_diff");
      expect(diff[0]).toMatchObject({ path: "src/a.ts", file: "src/a.ts", additions: 2 });
      expect(diff[1]).toMatchObject({ path: "src/b.ts", file: "src/b.ts", deletions: 1 });
    } finally {
      client.close();
    }
  });

  it("F44/F68 parses quota metadata from the full body and redacts secrets before truncation", async () => {
    const client = new OpenCodeClient({ baseUrl });
    try {
      infoStatus = 429;
      infoBody = JSON.stringify({
        padding: "p".repeat(2000),
        type: "provider.go-limit",
        code: "rate_limit_exceeded",
        retryAfterMs: 9123,
        message: "opencode go usage limit reached",
      });
      let quotaErr: OpenCodeHttpError | null = null;
      try {
        await client.info();
      } catch (err) {
        quotaErr = err as OpenCodeHttpError;
      }
      expect(quotaErr).toBeInstanceOf(OpenCodeHttpError);
      expect(quotaErr!.status).toBe(429);
      expect(quotaErr!.quotaMeta).toMatchObject({ type: "provider.go-limit", retryAfterMs: 9123 });
      expect(quotaErr!.message).toContain("provider.go-limit");
      expect(quotaErr!.message).toContain("9123");

      // F68: a github token straddles the old 400-char truncation boundary.
      const secret = `github_pat_${"C".repeat(40)}`;
      infoStatus = 500;
      infoBody = `${" ".repeat(390)}${secret} tail`;
      let secretErr: OpenCodeHttpError | null = null;
      try {
        await client.info();
      } catch (err) {
        secretErr = err as OpenCodeHttpError;
      }
      expect(secretErr).toBeInstanceOf(OpenCodeHttpError);
      expect(secretErr!.message).not.toContain("github_pat");
      expect(secretErr!.body).not.toContain(secret);
      expect(secretErr!.quotaMeta).toBeUndefined();
    } finally {
      client.close();
    }
  });

  it("F58 waitSession rejects with AbortError when aborted before or during the active-list check", async () => {
    const pre = new AbortController();
    pre.abort();
    const client = new OpenCodeClient({ baseUrl });
    try {
      await expect(client.waitSession("ses_abort", { signal: pre.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      client.close();
    }

    activeDelayMs = 500;
    const client2 = new OpenCodeClient({ baseUrl });
    const ac = new AbortController();
    try {
      const pending = client2.waitSession("ses_abort_live", { signal: ac.signal, refreshIntervalMs: 25 });
      await sleep(70);
      ac.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      client2.close();
    }
  });

  it.skipIf(!POSIX)("F70 terminates real POSIX process-group descendants of an owned daemon", async () => {
    const dir = makeTmp("aom-f70-");
    const pidFile = path.join(dir, "grandchild.pid");
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      // Ignore SIGTERM in the leader so the group SIGTERM kills only the descendant,
      // then the escalation SIGKILL proves the leader and its group are gone.
      'process.on("SIGTERM", () => {});',
      'const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      "setInterval(()=>{},1000);",
    ].join("\n");
    const parent: ChildProcess = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    try {
      await waitFor(() => fs.existsSync(pidFile), 3000);
      const grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(isPidRunning(grandchildPid)).toBe(true);
      const result = await terminateOwnedProcess(parent, { termTimeoutMs: 1500, killTimeoutMs: 1000 });
      expect(result.exited).toBe(true);
      await waitFor(() => !isPidRunning(grandchildPid), 2000);
      expect(isPidRunning(grandchildPid)).toBe(false);
    } finally {
      try {
        if (parent.pid) process.kill(-parent.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  it.skipIf(!POSIX)("F71 rejects unrelated Node processes and F12 confirms orphan termination before state removal", async () => {
    const nodeChild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "opencode", "serve"], {
      stdio: "ignore",
    });
    try {
      await waitFor(() => Boolean(nodeChild.pid && isPidRunning(nodeChild.pid)), 2000);
      expect(verifyOpencodeServeProcess(nodeChild.pid!)).toBe(false);
    } finally {
      await terminateOwnedProcess(nodeChild, { termTimeoutMs: 500, killTimeoutMs: 500 });
    }

    const dataDir = makeTmp("aom-f12-data-");
    const statePath = path.join(dataDir, "daemon.json");
    // Real long-lived process whose kernel argv[0] identifies "opencode" and args include "serve".
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "serve"], {
      argv0: "opencode",
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(() => Boolean(child.pid && cmdlineHasServe(child.pid)), 3000);
      const startId = getProcessStartIdentity(child.pid!);
      expect(startId).toBeTruthy();
      expect(verifyOpencodeServeProcess(child.pid!, startId!)).toBe(true);
      fs.writeFileSync(statePath, JSON.stringify({ pid: child.pid, ownerPid: 999999, startId }));
      const manager = new OpenCodeDaemonManager({ dataDir, env: { ...process.env, HOME: dataDir } });
      await manager.orphanReapPromise;
      expect(isPidRunning(child.pid!)).toBe(false);
      expect(fs.existsSync(statePath)).toBe(false);
      expect(manager.orphanWarnings).toEqual([]);
    } finally {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  it.skipIf(!POSIX)("F12 retains ownership state and warns for a legacy orphan record without start identity", async () => {
    const dataDir = makeTmp("aom-f12-legacy-data-");
    const statePath = path.join(dataDir, "daemon.json");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "serve"], {
      argv0: "opencode",
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(() => Boolean(child.pid && cmdlineHasServe(child.pid)), 3000);
      fs.writeFileSync(statePath, JSON.stringify({ pid: child.pid, ownerPid: 999999 }));
      const manager = new OpenCodeDaemonManager({ dataDir, env: { ...process.env, HOME: dataDir } });
      await manager.orphanReapPromise;
      expect(isPidRunning(child.pid!)).toBe(true);
      expect(fs.existsSync(statePath)).toBe(true);
      expect(manager.orphanWarnings.some((warning) => /start identity/i.test(warning))).toBe(true);
    } finally {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
});
