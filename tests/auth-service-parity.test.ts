import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildAuthHeaders, readServiceRegistration } from "../src/opencode/process-helpers.js";
import { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import {
  buildServiceAuthHeader,
  readVerifiedServiceRegistration,
  resolveServiceJsonPath,
} from "../src/control-center/native/service.js";

const tmpRoots: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-auth-parity-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function decodeBasic(header: string | undefined): string | null {
  if (!header?.startsWith("Basic ")) return null;
  return Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
}

function writeServiceJson(root: string, stateDir: string, payload: Record<string, unknown>, mode = 0o600): string {
  const svcDir = path.join(stateDir, "opencode");
  fs.mkdirSync(svcDir, { recursive: true });
  fs.chmodSync(stateDir, 0o700);
  fs.chmodSync(svcDir, 0o700);
  const filePath = path.join(svcDir, "service.json");
  fs.writeFileSync(filePath, JSON.stringify(payload), { mode });
  fs.chmodSync(filePath, mode);
  return filePath;
}

async function startInfoServer(version = "2.6.0"): Promise<{ url: string; headers: string[]; close: () => Promise<void> }> {
  const headers: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.headers.authorization) headers.push(String(req.headers.authorization));
    if (req.method === "GET" && req.url === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    headers,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeBasic(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

describe("S1 Basic Auth username in buildAuthHeaders", () => {
  it("defaults to opencode when username is omitted or blank", () => {
    expect(buildAuthHeaders("secret")).toEqual({ authorization: makeBasic("opencode", "secret") });
    expect(buildAuthHeaders("secret", undefined, "")).toEqual({ authorization: makeBasic("opencode", "secret") });
    expect(buildAuthHeaders("secret", undefined, "   ")).toEqual({ authorization: makeBasic("opencode", "secret") });
  });

  it("uses a trimmed custom username when provided", () => {
    expect(buildAuthHeaders("secret", undefined, "  alice  ")).toEqual({ authorization: makeBasic("alice", "secret") });
  });

  it("falls back to opencode for usernames containing colon, control chars, or over 128 chars", () => {
    const invalid = ["bad:user", "bad\nuser", "bad\x00user", "bad\x7fuser", "x".repeat(129)];
    for (const username of invalid) {
      expect(buildAuthHeaders("secret", undefined, username), JSON.stringify(username)).toEqual({
        authorization: makeBasic("opencode", "secret"),
      });
    }
    expect(buildAuthHeaders("secret", undefined, "x".repeat(128))).toEqual({
      authorization: makeBasic("x".repeat(128), "secret"),
    });
  });

  it("preserves Bearer token precedence over Basic auth", () => {
    expect(buildAuthHeaders("secret", "tok-123", "alice")).toEqual({ authorization: "Bearer tok-123" });
  });
});

describe("S1 service registration username parsing", () => {
  it("parseServiceRegistration extracts a valid username", () => {
    const root = makeTmpDir();
    const stateDir = path.join(root, "state");
    writeServiceJson(root, stateDir, {
      url: "http://127.0.0.1:49999",
      password: "pw",
      username: "  alice  ",
    });
    const reg = readServiceRegistration({ XDG_STATE_HOME: stateDir, HOME: root } as NodeJS.ProcessEnv);
    expect(reg?.username).toBe("alice");
  });

  it("parseServiceRegistration ignores invalid usernames containing colon or control chars", () => {
    const root = makeTmpDir();
    for (const username of ["bad:user", "bad\nuser", "bad\x7fuser", "\x00user"]) {
      const stateDir = path.join(root, `state-${Math.random().toString(36).slice(2)}`);
      writeServiceJson(root, stateDir, { url: "http://127.0.0.1:49999", password: "pw", username });
      const reg = readServiceRegistration({ XDG_STATE_HOME: stateDir, HOME: root } as NodeJS.ProcessEnv);
      expect(reg, JSON.stringify(username)).not.toBeNull();
      expect(reg?.username, JSON.stringify(username)).toBeUndefined();
    }
  });

  it.skipIf(process.platform === "win32")("control-center parseRegistration extracts valid username and ignores invalid ones", () => {
    const root = makeTmpDir();
    const validState = path.join(root, "valid-state");
    writeServiceJson(root, validState, {
      url: "http://127.0.0.1:4096",
      password: "pw",
      pid: 4242,
      username: "  bob  ",
    });
    const valid = readVerifiedServiceRegistration({
      env: { XDG_STATE_HOME: validState, HOME: root } as NodeJS.ProcessEnv,
    });
    expect(valid.status).toBe("verified");
    expect(valid.registration?.username).toBe("bob");

    for (const username of ["bad:user", "bad\nuser", "bad\x7fuser", "\x00user"]) {
      const stateDir = path.join(root, `state-${Math.random().toString(36).slice(2)}`);
      writeServiceJson(root, stateDir, {
        url: "http://127.0.0.1:4096",
        password: "pw",
        pid: 4242,
        username,
      });
      const res = readVerifiedServiceRegistration({
        env: { XDG_STATE_HOME: stateDir, HOME: root } as NodeJS.ProcessEnv,
      });
      expect(res.status, JSON.stringify(username)).toBe("verified");
      expect(res.registration?.username, JSON.stringify(username)).toBeUndefined();
    }
  });

  it("buildServiceAuthHeader passes reg.username into Basic auth", () => {
    expect(buildServiceAuthHeader({ url: "http://127.0.0.1:4096", password: "pw", username: "bob" })).toBe(
      makeBasic("bob", "pw"),
    );
    expect(buildServiceAuthHeader({ url: "http://127.0.0.1:4096", password: "pw", username: "bad:user" })).toBe(
      makeBasic("opencode", "pw"),
    );
  });
});

describe("S1 daemon auth username wiring", () => {
  it("env endpoint uses OPENCODE_SERVER_USERNAME and falls back to opencode", async () => {
    const server = await startInfoServer();
    try {
      const dataDir = makeTmpDir();
      const custom = new OpenCodeDaemonManager({
        dataDir,
        env: {
          ...process.env,
          OPENCODE_SERVER_URL: server.url,
          OPENCODE_PASSWORD: "pw",
          OPENCODE_SERVER_USERNAME: "envuser",
        },
      });
      const endpoint = await custom.ensureEndpoint();
      expect(decodeBasic(endpoint.headers.authorization)).toBe("envuser:pw");
      await custom.shutdown();

      const fallback = new OpenCodeDaemonManager({
        dataDir,
        env: {
          ...process.env,
          OPENCODE_SERVER_URL: server.url,
          OPENCODE_PASSWORD: "pw",
          OPENCODE_SERVER_USERNAME: "",
        },
      });
      const fallbackEndpoint = await fallback.ensureEndpoint();
      expect(decodeBasic(fallbackEndpoint.headers.authorization)).toBe("opencode:pw");
      await fallback.shutdown();
    } finally {
      await server.close();
    }
  });

  it("service endpoint uses username from service.json", async () => {
    const server = await startInfoServer();
    try {
      const root = makeTmpDir();
      const stateDir = path.join(root, "state");
      writeServiceJson(root, stateDir, {
        url: server.url,
        password: "pw",
        pid: 4242,
        username: "svcuser",
        version: "2.6.0",
      });
      const manager = new OpenCodeDaemonManager({
        dataDir: root,
        env: { HOME: root, XDG_STATE_HOME: stateDir } as NodeJS.ProcessEnv,
      });
      const endpoint = await manager.ensureEndpoint();
      expect(endpoint.source).toBe("service");
      expect(decodeBasic(endpoint.headers.authorization)).toBe("svcuser:pw");
      await manager.shutdown();
    } finally {
      await server.close();
    }
  });
});

describe("S1 XDG_STATE_HOME absolute-path parity", () => {
  it("relative XDG_STATE_HOME falls back to ~/.local/state in both process-helpers and control-center", () => {
    const root = makeTmpDir();
    const homeState = path.join(root, ".local", "state");
    writeServiceJson(root, homeState, { url: "http://127.0.0.1:48888", password: "home-pw" });
    // If relative XDG_STATE_HOME were honored, this file would win for process-helpers.
    writeServiceJson(root, path.join(root, "relative", "state"), {
      url: "http://127.0.0.1:47777",
      password: "relative-pw",
    });

    const env = { XDG_STATE_HOME: "relative/state", HOME: root } as NodeJS.ProcessEnv;
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      const reg = readServiceRegistration(env);
      expect(reg?.url).toBe("http://127.0.0.1:48888");
      expect(resolveServiceJsonPath(env)).toBe(path.join(homeState, "opencode", "service.json"));
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("absolute XDG_STATE_HOME is honored identically in both process-helpers and control-center", () => {
    const root = makeTmpDir();
    const homeState = path.join(root, ".local", "state");
    writeServiceJson(root, homeState, { url: "http://127.0.0.1:48888", password: "home-pw" });
    const xdgState = path.join(root, "absolute-state");
    writeServiceJson(root, xdgState, { url: "http://127.0.0.1:49999", password: "xdg-pw" });

    const env = { XDG_STATE_HOME: xdgState, HOME: root } as NodeJS.ProcessEnv;
    const reg = readServiceRegistration(env);
    expect(reg?.url).toBe("http://127.0.0.1:49999");
    expect(resolveServiceJsonPath(env)).toBe(path.join(xdgState, "opencode", "service.json"));
  });

  it.skipIf(process.platform === "win32")("absolute XDG_STATE_HOME with no service.json does not fall back to stale HOME registration", () => {
    const root = makeTmpDir();
    writeServiceJson(root, path.join(root, ".local", "state"), {
      url: "http://127.0.0.1:48888",
      password: "home-pw",
      pid: 4242,
    });
    const xdgState = path.join(root, "empty-xdg-state");
    const env = { XDG_STATE_HOME: xdgState, HOME: root } as NodeJS.ProcessEnv;

    expect(readServiceRegistration(env)).toBeNull();
    const verified = readVerifiedServiceRegistration({ env });
    expect(verified.status).toBe("unavailable");
    expect(verified.registration).toBeNull();
    expect(resolveServiceJsonPath(env)).toBe(path.join(xdgState, "opencode", "service.json"));
  });

  it.skipIf(process.platform === "win32")("whitespace-padded HOME resolves identically in process-helpers and control-center", () => {
    const root = makeTmpDir();
    const homeState = path.join(root, ".local", "state");
    writeServiceJson(root, homeState, {
      url: "http://127.0.0.1:49999",
      password: "pw",
      pid: 4242,
    });
    const env = { HOME: `  ${root}  ` } as NodeJS.ProcessEnv;

    expect(resolveServiceJsonPath(env)).toBe(path.join(homeState, "opencode", "service.json"));
    const reg = readServiceRegistration(env);
    expect(reg?.url).toBe("http://127.0.0.1:49999");
    const verified = readVerifiedServiceRegistration({ env });
    expect(verified.status).toBe("verified");
    expect(verified.registration?.url).toBe("http://127.0.0.1:49999");
  });
});
