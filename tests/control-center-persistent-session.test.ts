import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ControlCenterAuth, type ExchangeResult } from "../src/control-center/auth.js";
import { startControlCenter, type ControlCenterHandle } from "../src/control-center/main.js";
import { clearCsrfToken, getCsrfToken, logoutSession, setCsrfToken } from "../src/control-center/ui/api.js";

const WEEK_SEC = 7 * 24 * 60 * 60;
const posixIt = it.skipIf(process.platform === "win32");

let dir: string;
let storePath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-session-"));
  storePath = path.join(dir, "control-center.sessions.json");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function cookieReq(token: string, headers: Record<string, string> = {}) {
  return { headers: { cookie: `aom_cc=${token}`, ...headers } };
}

function newAuth(now?: () => number, sessionIdleTtlMs?: number): ControlCenterAuth {
  return new ControlCenterAuth({
    sessionStorePath: storePath,
    ...(now ? { now } : {}),
    ...(sessionIdleTtlMs ? { sessionIdleTtlMs } : {}),
  });
}

function signIn(auth: ControlCenterAuth): ExchangeResult {
  return auth.exchangeBootstrapCode(auth.issueBootstrapCode());
}

function storedSessions(): Array<Record<string, unknown>> {
  return (JSON.parse(fs.readFileSync(storePath, "utf8")) as { sessions: Array<Record<string, unknown>> }).sessions;
}

describe("persistent Control Center sessions", () => {
  it("authenticates in a new instance and keeps the cookie attributes", () => {
    const session = signIn(newAuth());
    expect(session.cookieHeader).toContain(`Max-Age=${WEEK_SEC}`);
    expect(session.cookieHeader).toContain("HttpOnly");
    expect(session.cookieHeader).toContain("SameSite=Strict");
    expect(session.cookieHeader).toContain("Path=/");

    const restored = newAuth().authenticateRequest(cookieReq(session.token));
    expect(restored).toMatchObject({ sessionId: session.sessionId, csrfToken: "" });
  });

  it("verifies CSRF for restored sessions against the hash only", () => {
    const session = signIn(newAuth());
    const auth = newAuth();
    const restored = auth.authenticateRequest(cookieReq(session.token));
    const check = (value: string) => auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": value } }, restored);
    expect(check(session.csrfToken)).toBe(true);
    expect(check("1")).toBe(false);
    expect(check("")).toBe(false);
    expect(check(session.token)).toBe(false);
    const unknown = { sessionId: "unknown", csrfToken: "", createdAt: 0, lastSeenAt: 0 };
    expect(auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": "1" } }, unknown)).toBe(false);
  });

  it("stores hashes only, with owner-only permissions", () => {
    const session = signIn(newAuth());
    const text = fs.readFileSync(storePath, "utf8");
    expect(text).not.toContain(session.token);
    expect(text).not.toContain(session.csrfToken);
    expect(storedSessions()[0]?.tokenHashHex).toBe(crypto.createHash("sha256").update(session.token).digest("hex"));
    if (process.platform !== "win32") expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
  });

  it("removes revoked sessions from disk", () => {
    const first = newAuth();
    const revoked = signIn(first);
    const kept = signIn(first);
    expect(first.revokeRequest(cookieReq(revoked.token))).toBe(true);

    const second = newAuth();
    expect(second.authenticateRequest(cookieReq(revoked.token))).toBeNull();
    expect(second.authenticateRequest(cookieReq(kept.token))).not.toBeNull();
  });

  it("drops the store when a revocation cannot be written", () => {
    const auth = newAuth();
    const session = signIn(auth);
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("disk full"); });
    expect(auth.revokeByToken(session.token)).toBe(true);
    expect(fs.existsSync(storePath)).toBe(false);
    expect(newAuth().authenticateRequest(cookieReq(session.token))).toBeNull();
  });

  it("empties the store when a revocation can be neither written nor unlinked", () => {
    const auth = newAuth();
    const session = signIn(auth);
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("EACCES"); });
    vi.spyOn(fs, "unlinkSync").mockImplementation(() => { throw new Error("EACCES"); });
    expect(auth.revokeByToken(session.token)).toBe(true);
    vi.restoreAllMocks();
    expect(fs.readFileSync(storePath, "utf8")).toBe("");
    expect(newAuth().authenticateRequest(cookieReq(session.token))).toBeNull();
  });

  it("does not let activity extend a session past its absolute lifetime", () => {
    const start = 1_000_000;
    let now = start;
    const make = () => new ControlCenterAuth({ sessionStorePath: storePath, now: () => now, sessionIdleTtlMs: 5000, sessionAbsoluteTtlMs: 12_000 });
    const auth = make();
    const session = signIn(auth);
    for (now = start + 4000; now <= start + 12_000; now += 4000) {
      expect(auth.authenticateRequest(cookieReq(session.token))).not.toBeNull();
    }
    now = start + 12_001;
    // The store still holds the session here, so this exercises the load-time check.
    expect(make().sessionCount()).toBe(0);
    expect(auth.authenticateRequest(cookieReq(session.token))).toBeNull();
    expect(auth.isSessionActive(session.sessionId, { touch: true })).toBe(false);
  });

  it("clamps future timestamps when loading", () => {
    let now = 9_000_000;
    const session = signIn(newAuth(() => now));
    now = 1_000_000;
    const restored = newAuth(() => now).authenticateRequest(cookieReq(session.token));
    expect(restored).toMatchObject({ createdAt: now, lastSeenAt: now });
  });

  it("ignores expired sessions on load", () => {
    let now = 1_000_000;
    const session = signIn(newAuth(() => now, 5000));
    now += 5001;
    const restored = newAuth(() => now, 5000);
    expect(restored.sessionCount()).toBe(0);
    expect(restored.authenticateRequest(cookieReq(session.token))).toBeNull();
  });

  it("flushes activity to disk at most once every five minutes", () => {
    const start = 1_000_000;
    let now = start;
    const auth = newAuth(() => now);
    const session = signIn(auth);

    now = start + 299_999;
    auth.authenticateRequest(cookieReq(session.token));
    auth.isSessionActive(session.sessionId, { touch: true });
    expect(storedSessions()[0]?.lastSeenAt).toBe(start);

    now = start + 300_000;
    auth.authenticateRequest(cookieReq(session.token));
    expect(storedSessions()[0]?.lastSeenAt).toBe(now);

    now += 300_000;
    auth.isSessionActive(session.sessionId, { touch: true });
    expect(storedSessions()[0]?.lastSeenAt).toBe(now);
  });

  it("retains only the 32 newest sessions", () => {
    let now = 1_000_000;
    const auth = newAuth(() => now);
    const sessions = Array.from({ length: 33 }, () => {
      now += 1;
      return auth.createSession();
    });
    expect(storedSessions()).toHaveLength(32);
    const restored = newAuth(() => now);
    expect(restored.authenticateRequest(cookieReq(sessions[0]!.token))).toBeNull();
    expect(restored.authenticateRequest(cookieReq(sessions[32]!.token))).not.toBeNull();
  });

  posixIt("rejects symlinked, group/world-accessible and foreign-owned stores", () => {
    const session = signIn(newAuth());
    const rejected = () => newAuth().authenticateRequest(cookieReq(session.token)) === null;

    for (const mode of [0o644, 0o640, 0o602]) {
      fs.chmodSync(storePath, mode);
      expect(rejected()).toBe(true);
    }
    fs.chmodSync(storePath, 0o600);
    expect(rejected()).toBe(false);

    const uid = process.getuid!();
    const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect(rejected()).toBe(true);
    spy.mockRestore();

    const target = path.join(dir, "real.json");
    fs.renameSync(storePath, target);
    fs.symlinkSync(target, storePath);
    expect(rejected()).toBe(true);

    fs.unlinkSync(storePath);
    fs.mkdirSync(storePath);
    expect(rejected()).toBe(true);
  });

  it("rejects oversized and malformed stores", () => {
    const session = signIn(newAuth());
    const valid = fs.readFileSync(storePath, "utf8");
    const record = storedSessions()[0]!;
    const invalid = [
      valid + " ".repeat(64 * 1024),
      "{not json",
      "null",
      JSON.stringify({ version: 2, sessions: [record] }),
      JSON.stringify({ version: 1, sessions: [record, { ...record, csrfHashHex: "zz" }] }),
    ];
    for (const content of invalid) {
      fs.writeFileSync(storePath, content);
      expect(newAuth().sessionCount()).toBe(0);
    }
    fs.writeFileSync(storePath, valid);
    expect(newAuth().authenticateRequest(cookieReq(session.token))).not.toBeNull();
  });
});

function request(port: number, pathname: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Connection: "close", ...opts.headers };
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("POST /api/auth/csrf", () => {
  let handle: ControlCenterHandle;
  const start = (port: number): Promise<ControlCenterHandle> =>
    startControlCenter({ dataDir: dir, workspace: dir, port, env: {}, printStartup: false, idleTimeoutMs: 0 });

  beforeEach(async () => { handle = await start(0); });
  afterEach(async () => { await handle.close(); });

  async function login() {
    const res = await request(handle.port!, "/api/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Maestro-CSRF": "1" },
      body: JSON.stringify({ code: handle.bootstrapCode }),
    });
    const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
    return { cookie, csrf: (JSON.parse(res.body) as { csrfToken: string }).csrfToken };
  }

  const hydrate = (headers: Record<string, string>) =>
    request(handle.port!, "/api/auth/csrf", { method: "POST", headers: { "X-Maestro-CSRF": "1", ...headers } });
  const tokenOf = (res: { body: string }) => (JSON.parse(res.body) as { csrfToken: string }).csrfToken;
  // A route that does not exist: 404 proves the request passed the CSRF gate, 403 that it did not.
  const mutate = (cookie: string, csrf: string) =>
    request(handle.port!, "/api/no-such-route", { method: "POST", headers: { Cookie: cookie, "X-Maestro-CSRF": csrf } });

  it("rejects bad Origin, bad CSRF header and missing session", async () => {
    const { cookie } = await login();
    const port = handle.port!;
    for (const Origin of ["", "null", "http://evil.example", `https://127.0.0.1:${port}`]) {
      expect((await hydrate({ Cookie: cookie, Origin })).status).toBe(403);
    }
    expect((await hydrate({ Cookie: cookie, "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    const noOrigin = await new Promise<number>((resolve, reject) => {
      const headers = { Cookie: cookie, "X-Maestro-CSRF": "1", Connection: "close" };
      http.request({ host: "127.0.0.1", port, path: "/api/auth/csrf", method: "POST", headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject).end();
    });
    expect(noOrigin).toBe(403);
    expect((await request(port, "/api/auth/csrf", { method: "POST", headers: { Cookie: cookie } })).status).toBe(403);
    expect((await hydrate({ Cookie: cookie, "X-Maestro-CSRF": "2" })).status).toBe(403);
    expect((await hydrate({})).status).toBe(401);
    expect((await hydrate({ Cookie: `aom_cc=${"x".repeat(43)}` })).status).toBe(401);
  });

  it("returns the same token for a live session", async () => {
    const { cookie, csrf } = await login();
    const before = fs.readFileSync(storePath, "utf8");
    const first = await hydrate({ Cookie: cookie });
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(tokenOf(first)).toBe(csrf);
    expect(tokenOf(await hydrate({ Cookie: cookie }))).toBe(csrf);
    expect(fs.readFileSync(storePath, "utf8")).toBe(before);
    expect((await mutate(cookie, csrf)).status).toBe(404);
  });

  it("issues a hash-only token after restart that allows mutations and logout", async () => {
    const { cookie, csrf } = await login();
    const port = handle.port!;
    await handle.close();
    handle = await start(port);

    const fresh = tokenOf(await hydrate({ Cookie: cookie }));
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fresh).not.toBe(csrf);
    expect(tokenOf(await hydrate({ Cookie: cookie }))).toBe(fresh);
    expect(fs.readFileSync(storePath, "utf8")).not.toContain(fresh);
    expect(storedSessions()[0]?.csrfHashHex).toBe(crypto.createHash("sha256").update(fresh).digest("hex"));
    expect((await mutate(cookie, csrf)).status).toBe(403);
    expect((await mutate(cookie, fresh)).status).toBe(404);

    const logout = await request(port, "/api/auth/session", { method: "DELETE", headers: { Cookie: cookie, "X-Maestro-CSRF": fresh } });
    expect(logout.status).toBe(200);
    expect((await hydrate({ Cookie: cookie })).status).toBe(401);
  }, 30_000);
});

describe("logoutSession", () => {
  afterEach(() => {
    clearCsrfToken();
    vi.unstubAllGlobals();
  });

  function stubFetch(...replies: Array<Response | Error>) {
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => {
      const reply = replies.shift()!;
      if (reply instanceof Error) throw reply;
      return reply;
    });
    vi.stubGlobal("fetch", mock);
    setCsrfToken("stale");
    return mock;
  }
  const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

  it("refreshes a stale token once and retries", async () => {
    const mock = stubFetch(reply(403), reply(200, { csrfToken: "fresh" }), reply(200));
    await logoutSession();
    expect(mock.mock.calls.map(([url]) => url)).toEqual(["/api/auth/session", "/api/auth/csrf", "/api/auth/session"]);
    expect(mock.mock.calls[2]![1]?.headers).toEqual({ "X-Maestro-CSRF": "fresh" });
    expect(getCsrfToken()).toBeNull();
  });

  it("ignores an ended session or network failure and reports other errors", async () => {
    for (const replies of [[reply(401)], [new TypeError("offline")], [reply(403), reply(401), reply(401)]]) {
      stubFetch(...replies);
      await expect(logoutSession()).resolves.toBeUndefined();
    }
    for (const replies of [[reply(500)], [reply(403), reply(500)], [reply(403), reply(200, { csrfToken: "f" }), reply(403)]]) {
      stubFetch(...replies);
      await expect(logoutSession()).rejects.toMatchObject({ name: "ApiError" });
      expect(getCsrfToken()).toBeNull();
    }
  });
});

describe("startControlCenter restart", () => {
  it("keeps the old cookie valid on the same port until it is revoked", async () => {
    const start = (port: number): Promise<ControlCenterHandle> =>
      startControlCenter({ dataDir: dir, workspace: dir, port, env: {}, printStartup: false, idleTimeoutMs: 0 });
    let handle = await start(0);
    try {
      const port = handle.port!;
      const exchanged = await request(port, "/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Maestro-CSRF": "1" },
        body: JSON.stringify({ code: handle.bootstrapCode }),
      });
      expect(exchanged.status).toBe(200);
      const cookie = String(exchanged.headers["set-cookie"]).split(";")[0]!;
      const csrf = (JSON.parse(exchanged.body) as { csrfToken: string }).csrfToken;

      await handle.close();
      expect(fs.existsSync(storePath)).toBe(true);
      handle = await start(port);
      expect((await request(port, "/api/capabilities", { headers: { Cookie: cookie } })).status).toBe(200);

      const remove = (token: string) =>
        request(port, "/api/auth/session", { method: "DELETE", headers: { Cookie: cookie, "X-Maestro-CSRF": token } });
      expect((await remove("1")).status).toBe(403);
      expect((await remove(csrf)).status).toBe(200);

      await handle.close();
      handle = await start(port);
      expect((await request(port, "/api/capabilities", { headers: { Cookie: cookie } })).status).toBe(401);
    } finally {
      await handle.close();
    }
  }, 30_000);
});
