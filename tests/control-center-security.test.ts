import { describe, it, expect, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { applySecurityHeaders, isValidLoopbackHost, isValidLoopbackOrigin, validateRequestOrigin, CONTENT_SECURITY_POLICY } from "../src/control-center/security/headers.js";
import { ApiError, WorkspaceAuthorizer, assertNoForbiddenSecrets, buildApiErrorEnvelope, projectResponse } from "../src/control-center/security/project.js";
import { ControlCenterAuth, parseCookieHeader } from "../src/control-center/auth.js";
import { probeVerifiedService, readVerifiedServiceRegistration, resolveServiceJsonPath, validateLoopbackServiceUrl, type ServiceFetch } from "../src/control-center/native/service.js";
import { assertLoopbackHost, formatControlCenterHelp, parseControlCenterArgs, resolveDataDir, startControlCenter } from "../src/control-center/main.js";
import { parseHash } from "../src/control-center/ui/router.js";
import { apiFetch, clearCsrfToken, getCsrfToken, parseErrorEnvelope, setCsrfToken } from "../src/control-center/ui/api.js";
import { StandaloneRunner, buildSessionMessageRoute, buildSessionUsageRoute, scrubEnv, validateStandaloneRoute, type StandaloneExec } from "../src/control-center/native/standalone.js";
import { NativeSessionResolver, normalizeContextUsage, safeRatio } from "../src/control-center/native/resolve.js";
import { createControlCenterServer } from "../src/control-center/server.js";
import { buildIndexHtml, loadControlCenterAssets } from "../src/control-center/assets.js";

const tmpRoots: string[] = [];
function tmpDir(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cc-sec-")); tmpRoots.push(d); return d; }
afterEach(() => { for (const d of tmpRoots.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function makeServiceFile(opts: { url?: string; fileMode?: number; dirMode?: number; symlink?: boolean } = {}) {
  const root = tmpDir();
  const stateDir = path.join(root, "state");
  const svcDir = path.join(stateDir, "opencode");
  fs.mkdirSync(svcDir, { recursive: true });
  const filePath = path.join(svcDir, "service.json");
  const payload = JSON.stringify({ url: opts.url ?? "http://127.0.0.1:4096/", password: "test-password-123", pid: 4242, version: "2.5.1" });
  if (opts.symlink) {
    const realPath = path.join(root, "real-service.json");
    fs.writeFileSync(realPath, payload, { mode: 0o600 });
    fs.symlinkSync(realPath, filePath);
  } else fs.writeFileSync(filePath, payload, { mode: opts.fileMode ?? 0o600 });
  fs.chmodSync(svcDir, opts.dirMode ?? 0o700);
  if (!opts.symlink) fs.chmodSync(filePath, opts.fileMode ?? 0o600);
  return { root, stateDir, env: { XDG_STATE_HOME: stateDir, HOME: root } as NodeJS.ProcessEnv };
}

interface FakeCall { file: string; args: string[]; options: Record<string, unknown>; kills: string[] }
function fakeExec(handler: (cb: (e: Error | null, out: string) => void, call: FakeCall) => void) {
  const calls: FakeCall[] = [];
  const fn: StandaloneExec = ((file: string, args: string[], options: Record<string, unknown>, cb: never) => {
    const call: FakeCall = { file, args: [...args], options, kills: [] };
    calls.push(call);
    const child = { pid: 9876, kill: (sig: string) => { call.kills.push(sig); return true; } };
    handler(cb as never, call);
    return child;
  }) as never;
  return { fn, calls };
}

function rawRequest(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("SEC-05 Host/Origin/CSP headers", () => {
  it("accepts loopback hosts on any port (ssh -L) and rejects rebinding attempts", () => {
    for (const ok of ["localhost:9999", "127.0.0.1:4312", "[::1]:8080"]) expect(isValidLoopbackHost(ok), ok).toBe(true);
    for (const bad of ["attacker.example:7777", "localhost.:9999", "2130706433:9999", "127.1:9999", "user@localhost:9999", "localhost:9999,evil:1", "localhost:0", "localhost:65536", "localhost"]) {
      expect(isValidLoopbackHost(bad), bad).toBe(false);
    }
    expect(isValidLoopbackHost("cc.example.test:8080", { allowHosts: ["cc.example.test"] })).toBe(true);
    expect(isValidLoopbackHost("cc.example.test.:8080", { allowHosts: ["cc.example.test"] })).toBe(false);
  });
  it("requires valid Origin on non-GET, rejects null/https, honors Sec-Fetch-Site", () => {
    expect(isValidLoopbackOrigin("http://localhost:9999")).toBe(true);
    for (const bad of ["null", "https://localhost:9999", "http://evil.example:9999", "http://localhost:9999/path"]) expect(isValidLoopbackOrigin(bad), bad).toBe(false);
    expect(isValidLoopbackOrigin(undefined)).toBe(false);
    expect(validateRequestOrigin({ origin: "http://localhost:9999" }, "GET").ok).toBe(true);
    expect(validateRequestOrigin({}, "POST").ok).toBe(false);
    expect(validateRequestOrigin({ origin: "http://localhost:9999", "sec-fetch-site": "cross-site" }, "POST").ok).toBe(false);
    expect(validateRequestOrigin({ origin: "http://localhost:9999", "sec-fetch-site": "same-origin" }, "POST").ok).toBe(true);
  });
  it("applies strict security headers and never emits ACAO", () => {
    const headers = new Map<string, string>();
    applySecurityHeaders({ setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v), removeHeader: (k: string) => headers.delete(k.toLowerCase()) } as never);
    expect(headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.has("access-control-allow-origin")).toBe(false);
  });
});

describe("SEC-06 bootstrap auth", () => {
  it("issues 26-char base32 code, exchanges once, replay fails, cookie auth works", () => {
    const auth = new ControlCenterAuth();
    const code = auth.issueBootstrapCode();
    expect(code).toMatch(/^[A-Z2-7]{26}$/);
    const { token, csrfToken, cookieHeader } = auth.exchangeBootstrapCode(code);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(cookieHeader).toContain(`aom_cc=${token}`); expect(cookieHeader).toContain("HttpOnly"); expect(cookieHeader).toContain("SameSite=Strict");
    expect(() => auth.exchangeBootstrapCode(code)).toThrow(ApiError);
    const session = auth.authenticateRequest({ headers: { cookie: `aom_cc=${token}` } });
    expect(session?.csrfToken).toBe(csrfToken);
    expect(auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": csrfToken } }, session)).toBe(true);
    expect(auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": "1" } }, session)).toBe(false);
    expect(auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": "wrong-token-value" } }, session)).toBe(false);
    expect(auth.verifyCsrfHeader({ headers: { "x-maestro-csrf": "1" } })).toBe(true);
    expect(auth.authenticateRequest({ headers: { cookie: "aom_cc=tampered-token-value-123456" } })).toBeNull();
    expect(auth.authenticateRequest({ headers: {}, url: `/?token=${token}` } as never)).toBeNull(); // query tokens never accepted
    expect(parseCookieHeader(`aom_cc=${token}; other=1`).get("aom_cc")).toBe(token);
    expect(auth.revokeRequest({ headers: { cookie: `aom_cc=${token}` } })).toBe(true);
    expect(auth.authenticateRequest({ headers: { cookie: `aom_cc=${token}` } })).toBeNull();
  });
  it("hard-locks after 5 failed exchanges per process lifetime", () => {
    const auth = new ControlCenterAuth();
    const code = auth.issueBootstrapCode();
    for (let i = 0; i < 5; i++) expect(() => auth.exchangeBootstrapCode("AAAAAAAAAAAAAAAAAAAAAAAAAA")).toThrow(ApiError);
    expect(auth.isLockedOut()).toBe(true);
    expect(() => auth.exchangeBootstrapCode(code)).toThrow(ApiError);
  });
  it("expires bootstrap codes and idle sessions (injectable clock)", () => {
    let nowMs = 1_000_000;
    const auth = new ControlCenterAuth({ now: () => nowMs, bootstrapTtlMs: 1000, sessionIdleTtlMs: 5000 });
    const code = auth.issueBootstrapCode();
    nowMs += 2000;
    expect(() => auth.exchangeBootstrapCode(code)).toThrow(ApiError);
    const auth2 = new ControlCenterAuth({ now: () => nowMs, bootstrapTtlMs: 60_000, sessionIdleTtlMs: 5000 });
    const { token } = auth2.exchangeBootstrapCode(auth2.issueBootstrapCode());
    nowMs += 6000;
    expect(auth2.authenticateRequest({ headers: { cookie: `aom_cc=${token}` } })).toBeNull();
  });
});

describe("SEC-07/SEC-08 T4 tripwire, envelope, workspace authorization", () => {
  it("catches nested value.key, instructions, apiKey; allows safe summaries; strict projection", () => {
    expect(() => assertNoForbiddenSecrets({ credential: { value: { key: "k".repeat(8) } } })).toThrow(/Forbidden T4/);
    expect(() => assertNoForbiddenSecrets({ role: { instructions: "private prompt" } })).toThrow(/Forbidden T4/);
    expect(() => assertNoForbiddenSecrets({ items: [{ nested: { apiKey: "x".repeat(8) } }] })).toThrow(/Forbidden T4/);
    expect(() => assertNoForbiddenSecrets({ "value.key": "x".repeat(8) })).toThrow(/Forbidden T4/);
    expect(() => assertNoForbiddenSecrets({ password: "pw" })).toThrow(/Forbidden T4/);
    expect(() => assertNoForbiddenSecrets({ tokenPresence: { reported: ["input"], omitted: [] } })).not.toThrow();
    expect(() => assertNoForbiddenSecrets({ hasInstructions: true, instructionsChars: 12 })).not.toThrow();
    const schema = z.object({ ok: z.literal(true) }).strict();
    expect(projectResponse(schema, { ok: true })).toEqual({ ok: true });
    expect(() => projectResponse(schema, { ok: true, token: "secret-token-value" })).toThrow();
  });
  it("error envelope redacts secrets and absolute paths", () => {
    const env = buildApiErrorEnvelope("internal", "failed at /home/alice/project/x.ts Authorization: Bearer abcdefgh12345678 password=hunter2");
    expect(env.error.message).not.toContain("/home/alice");
    expect(env.error.message).not.toContain("abcdefgh12345678");
    expect(env.error.message).not.toContain("hunter2");
  });
  it("workspace authorizer maps opaque ids and rejects foreign cwds", () => {
    const root = tmpDir();
    const a = path.join(root, "ws-a"); const b = path.join(root, "ws-b");
    fs.mkdirSync(path.join(a, "sub"), { recursive: true }); fs.mkdirSync(b, { recursive: true });
    const authz = new WorkspaceAuthorizer([a, b]);
    const idA = authz.workspaceIdForPath(path.join(a, "sub")); const idB = authz.workspaceIdForPath(b);
    expect(idA).toMatch(/^ws_[0-9a-f]{24}$/); expect(idA).not.toBe(idB); expect(idA).not.toContain("ws-a");
    expect(authz.verifyRecordCwd({ cwd: path.join(a, "sub") }).workspaceId).toBe(idA);
    let caught: unknown;
    try { authz.assertAuthorized(path.join(root, "outside")); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ApiError); expect((caught as ApiError).code).toBe("forbidden_workspace");
    const narrowed = new WorkspaceAuthorizer([a, b], { workspacePaths: [b] });
    expect(narrowed.workspaceIds()).toEqual([idB]); expect(narrowed.isAuthorized(a)).toBe(false);
  });
});

describe("SEC-01 Tier-1 verified service.json", () => {
  it.skipIf(process.platform === "win32")("accepts 0700 dir + 0600 file owned by current uid", () => {
    const res = readVerifiedServiceRegistration({ env: makeServiceFile().env });
    expect(res.status).toBe("verified");
    expect(res.registration?.url).toBe("http://127.0.0.1:4096");
    expect(res.registration?.password).toBe("test-password-123");
    expect(JSON.stringify(res)).not.toContain("test-password-123");
  });
  it.skipIf(process.platform === "win32")("rejects symlink, 0644, 0755 dir, foreign uid, non-loopback url", () => {
    expect(readVerifiedServiceRegistration({ env: makeServiceFile({ symlink: true }).env }).reason).toBe("symlink_rejected");
    expect(readVerifiedServiceRegistration({ env: makeServiceFile({ fileMode: 0o644 }).env }).reason).toBe("mode_rejected");
    expect(readVerifiedServiceRegistration({ env: makeServiceFile({ dirMode: 0o755 }).env }).reason).toBe("mode_rejected");
    expect(readVerifiedServiceRegistration({ env: makeServiceFile().env, currentUid: 424242 }).reason).toBe("uid_rejected");
    expect(readVerifiedServiceRegistration({ env: makeServiceFile({ url: "http://example.com:4096/" }).env }).reason).toBe("invalid_registration");
  });
  it("inspects only the deterministic XDG path; strict loopback URL validation", () => {
    const fx = makeServiceFile();
    const emptyXdg = path.join(fx.root, "empty-xdg"); fs.mkdirSync(emptyXdg, { recursive: true });
    expect(readVerifiedServiceRegistration({ env: { XDG_STATE_HOME: emptyXdg, HOME: fx.root } as NodeJS.ProcessEnv, platform: "linux" }).status).toBe("unavailable");
    expect(validateLoopbackServiceUrl("http://localhost:4096/")).toBe("http://localhost:4096");
    expect(validateLoopbackServiceUrl("http://[::1]:4096")).toBe("http://[::1]:4096");
    for (const bad of ["https://127.0.0.1:4096", "http://127.0.0.1:80/", "http://127.0.0.1:4096/path", "http://2130706433:4096/"]) {
      expect(validateLoopbackServiceUrl(bad), bad).toBeNull();
    }
    expect(validateLoopbackServiceUrl("http://user:pass@127.0.0.1:4096/")).toBeNull();
    expect(resolveServiceJsonPath({ XDG_STATE_HOME: "relative/state", HOME: fx.root } as NodeJS.ProcessEnv))
      .toBe(path.join(fx.root, ".local", "state", "opencode", "service.json"));
    expect(resolveServiceJsonPath(fx.env)).toBe(path.join(fx.stateDir, "opencode", "service.json"));
  });
  it("marks Windows registrations unverified and never exposes the password", () => {
    const res = readVerifiedServiceRegistration({ env: makeServiceFile({ fileMode: 0o644, dirMode: 0o755 }).env, platform: "win32" });
    expect(res.status).toBe("unverified"); expect(res.canSendCredentials).toBe(false);
    expect(res.registration?.password).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("test-password-123");
  });
});

describe("SEC-02 Tier-1 PID reuse probe", () => {
  function probeFetch(statuses: number[], seen: Array<Record<string, string>>): ServiceFetch {
    let i = 0;
    return async (_url, init) => { seen.push({ ...(init?.headers ?? {}) }); return { status: statuses[Math.min(i++, statuses.length - 1)] as number, text: async () => "{}" }; };
  }
  const reg = () => readVerifiedServiceRegistration({ env: makeServiceFile().env }).registration;
  it("never sends Authorization when PID verification fails on 401", async () => {
    const seen: Array<Record<string, string>> = [];
    const probe = await probeVerifiedService(reg(), { fetchFn: probeFetch([401], seen), verifyProcess: () => false });
    expect(probe.usable).toBe(false); expect(probe.sendCredentials).toBe(false);
    expect(seen).toHaveLength(1); expect(seen.every((h) => !("authorization" in h))).toBe(true);
  });
  it("sends Basic Auth only after 401 plus verified PID; none needed on unauthenticated 200", async () => {
    const seen: Array<Record<string, string>> = [];
    const probe = await probeVerifiedService(reg(), { fetchFn: probeFetch([401, 200], seen), verifyProcess: () => true });
    expect(probe.usable).toBe(true); expect(seen[0]?.authorization).toBeUndefined(); expect(seen[1]?.authorization).toMatch(/^Basic /);
    const seen2: Array<Record<string, string>> = [];
    const open = await probeVerifiedService(reg(), { fetchFn: probeFetch([200], seen2), verifyProcess: () => false });
    expect(open.usable).toBe(true); expect(open.sendCredentials).toBe(false); expect(seen2).toHaveLength(1);
  });
});

describe("SEC-03/SEC-04 Tier-2 standalone boundary", () => {
  it("validates sessionIds and anchored allowlist; bans credential/auth/provider routes", () => {
    expect(buildSessionUsageRoute("ses_abc-123_X")).toBe("/api/experimental/session/ses_abc-123_X/context/usage?includeText=false");
    expect(validateStandaloneRoute("/api/session/ses_x/message?limit=50&order=asc&cursor=abc123")).toBe("/api/session/ses_x/message?limit=50&order=asc&cursor=abc123");
    expect(validateStandaloneRoute("/api/experimental/session/ses_x/context/usage?includeText=true")).toContain("includeText=false");
    const bad = ["/api/session/ses_../message", "/api/session/ses_%2e%2e/message", "/api/session/ses_x?limit=1", "/api/session/ses_x/message?limit=101", "/api/session/ses_x/message?order=sideways", "/api/session/ses_x/message?admin=1", "/api/session/ses_x/message?limit=1&limit=2", "/api/credential", "/api/credential/cred_1/activate", "/api/auth/session", "/api/provider", "/api/event", "/openapi.json", "/api/session/ses_x/../../etc", "/api/session/--flag", "/api/session/ses_x/message?cursor=a b", "/api/session/ses_x#frag", "relative/path"];
    for (const route of bad) expect(() => validateStandaloneRoute(route), route).toThrow(ApiError);
    expect(() => buildSessionMessageRoute("ses_x", { limit: 101 })).toThrow(ApiError);
    expect(() => buildSessionUsageRoute("ses_..%2e%2e")).toThrow(ApiError);
  });
  it("scrubs env, spawns shell:false in neutral cwd, never spawns banned routes", async () => {
    const dataDir = tmpDir();
    const { fn, calls } = fakeExec((cb) => cb(null, JSON.stringify({ data: { id: "ses_abc" } })));
    const runner = new StandaloneRunner({
      dataDir, binary: "fake-opencode", execFileFn: fn,
      env: { PATH: "/usr/bin", HOME: "/home/test", XDG_STATE_HOME: "/xdg", LANG: "en_US", TERM: "xterm", EDITOR: "vi", OPENCODE_SERVER_PASSWORD: "pw", OPENAI_API_KEY: "sk-test", NODE_OPTIONS: "--require evil", LD_PRELOAD: "/evil.so", DYLD_INSERT_LIBRARIES: "/evil.dylib", AWS_SECRET_ACCESS_KEY: "awssecret" },
    });
    const out = (await runner.run("/api/session/ses_abc")) as { data: { id: string } };
    expect(out.data.id).toBe("ses_abc");
    expect(calls[0]?.file).toBe("fake-opencode");
    expect(calls[0]?.args).toEqual(["api", "--standalone", "GET", "/api/session/ses_abc"]);
    expect(calls[0]?.options.shell).toBe(false); expect(calls[0]?.options.cwd).toBe(dataDir);
    expect(Object.keys(calls[0]?.options.env as Record<string, string>).sort()).toEqual(["HOME", "LANG", "PATH", "TERM", "XDG_STATE_HOME"]);
    expect(scrubEnv({ PATH: "/bin", GH_TOKEN: "ghp_x", NODE_OPTIONS: "x" })).toEqual({ PATH: "/bin" });
    await expect(runner.run("/api/credential")).rejects.toThrow(ApiError);
    expect(calls).toHaveLength(1);
  });
  it("kills at timeout SIGTERM->SIGKILL and rejects oversized output", async () => {
    const dataDir = tmpDir();
    const slow = fakeExec(() => { /* never calls back */ });
    const runner = new StandaloneRunner({ dataDir, binary: "fake-opencode", execFileFn: slow.fn, timeoutMs: 20, killEscalationMs: 10 });
    await expect(runner.run("/api/info")).rejects.toThrow(ApiError);
    expect(slow.calls[0]?.kills).toEqual(["SIGTERM", "SIGKILL"]);
    const big = fakeExec((cb) => cb(null, "x".repeat(600 * 1024)));
    await expect(new StandaloneRunner({ dataDir, binary: "fake-opencode", execFileFn: big.fn }).run("/api/info")).rejects.toThrow(ApiError);
  });
  it("opens circuit after 5 failures, then allows a single half-open probe", async () => {
    const dataDir = tmpDir();
    let nowMs = 5_000_000; let succeed = false;
    const { fn, calls } = fakeExec((cb) => (succeed ? cb(null, '{"data":{"ok":true}}') : cb(new Error("boom"), "")));
    const runner = new StandaloneRunner({ dataDir, binary: "fake-opencode", execFileFn: fn, now: () => nowMs });
    for (let i = 0; i < 5; i++) await expect(runner.run("/api/info")).rejects.toThrow(ApiError);
    expect(calls).toHaveLength(5); expect(runner.getBreakerState().state).toBe("open");
    await expect(runner.run("/api/info")).rejects.toThrow(ApiError);
    expect(calls).toHaveLength(5);
    nowMs += 61_000; succeed = true;
    await runner.run("/api/info");
    expect(calls).toHaveLength(6); expect(runner.getBreakerState().state).toBe("closed");
  });
  it("enforces concurrency semaphore of 2", async () => {
    const dataDir = tmpDir();
    const pending: Array<(e: Error | null, out: string) => void> = [];
    const { fn, calls } = fakeExec((cb) => pending.push(cb));
    const runner = new StandaloneRunner({ dataDir, binary: "fake-opencode", execFileFn: fn });
    const runs = [runner.run("/api/info"), runner.run("/api/info"), runner.run("/api/info")];
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(2);
    while (pending.length) { const cbs = pending.splice(0); for (const cb of cbs) cb(null, '{"data":{}}'); await new Promise((r) => setTimeout(r, 20)); }
    await Promise.all(runs);
  });
});

describe("native resolver tiers + G08 usage guard", () => {
  it("window.limit 0 yields usageRatio null (never Infinity/NaN); safeRatio guards", () => {
    expect(safeRatio(1, 0)).toBeNull(); expect(safeRatio(Number.NaN, 100)).toBeNull(); expect(safeRatio(25, 100)).toBe(0.25);
    const zero = normalizeContextUsage({ window: { limit: 0, used: 50 } }, "ses_x", "standalone", 2);
    expect(zero.windowLimit).toBe(0); expect(zero.usageRatio).toBeNull();
    expect(normalizeContextUsage({ window: { limit: 100, used: 25 } }, "ses_x", "service", 1).usageRatio).toBe(0.25);
    expect(JSON.stringify(zero)).not.toMatch(/Infinity|NaN/);
  });
  it("falls back Tier 1 -> Tier 2 standalone -> Tier 3 disk-only", async () => {
    const dataDir = tmpDir();
    const emptyXdg = path.join(dataDir, "xdg-empty"); fs.mkdirSync(emptyXdg, { recursive: true });
    const { fn } = fakeExec((cb) => cb(null, JSON.stringify({ data: { window: { limit: 0, used: 10 }, tokens: { input: 10 } } })));
    const env = { XDG_STATE_HOME: emptyXdg, HOME: dataDir } as NodeJS.ProcessEnv;
    const resolver = new NativeSessionResolver({ dataDir, env, standaloneOptions: { binary: "fake-opencode", execFileFn: fn } });
    const usage = await resolver.getSessionContextUsage("ses_abc");
    expect(usage.source).toBe("standalone"); expect(usage.tier).toBe(2); expect(usage.usageRatio).toBeNull();
    const caps = await resolver.getCapabilities();
    expect(caps.readOnly).toBe(true); expect(caps.tiers.tier3.available).toBe(true);
    const diskOnly = new NativeSessionResolver({ dataDir, env, tier2Enabled: false });
    const info = await diskOnly.getSessionInfo("ses_abc");
    expect(info.tier).toBe(3); expect(info.degraded).toBe(true); expect(info.data).toBeNull();
    await expect(diskOnly.getSessionInfo("ses_..%2e%2e")).rejects.toThrow(ApiError);
  });
});

describe("server shell integration (SEC-05/SEC-06)", () => {
  it("health public; bad Host/Origin, unauth API, replay rejected; bootstrap over forwarded port works", async () => {
    const auth = new ControlCenterAuth();
    const code = auth.issueBootstrapCode();
    const handle = createControlCenterServer({
      auth, instanceId: "test-instance",
      assets: { "app.js": { body: "console-marker-1", contentType: "text/javascript" } },
      handleApi: async (_req, res) => { res.statusCode = 200; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ ok: true })); return true; },
    });
    const { port } = await handle.listen();
    if (!port) throw new Error("no port");
    const host = { Host: "localhost:9999" };
    const postAuth = (path: string, body: unknown, origin = "http://localhost:9999") =>
      rawRequest(port, { method: "POST", path, headers: { ...host, Origin: origin, "X-Maestro-CSRF": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      const health = await rawRequest(port, { path: "/api/health", headers: host });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ ok: true, instanceId: "test-instance" });
      expect(health.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(health.headers["access-control-allow-origin"]).toBeUndefined();
      const badHost = await rawRequest(port, { path: "/api/health", headers: { Host: "attacker.example:7777" } });
      expect(badHost.status).toBe(403); expect(JSON.parse(badHost.body).error.code).toBe("forbidden_host");
      expect((await rawRequest(port, { path: "/api/snapshot", headers: host })).status).toBe(401);
      expect((await postAuth("/api/auth/session", { code }, "null")).status).toBe(403);
      expect((await postAuth(`/api/auth/session?token=${code}`, {})).status).toBe(401);
      const exchanged = await postAuth("/api/auth/session", { code });
      expect(exchanged.status).toBe(200);
      const cookie = String(exchanged.headers["set-cookie"] ?? "");
      expect(cookie).toContain("aom_cc="); expect(cookie).toContain("HttpOnly"); expect(cookie).toContain("SameSite=Strict");
      const csrf = (JSON.parse(exchanged.body) as { csrfToken: string }).csrfToken;
      const sessionCookie = cookie.split(";")[0] as string;
      expect((await postAuth("/api/auth/session", { code })).status).toBe(401); // replay
      expect((await rawRequest(port, { path: "/api/snapshot", headers: { ...host, Cookie: sessionCookie } })).status).toBe(200);
      const asset = await rawRequest(port, { path: "/assets/app.js", headers: host });
      expect(asset.status).toBe(200); expect(asset.body).toContain("console-marker-1");
      expect((await rawRequest(port, { path: "/assets/..%2fserver.ts", headers: host })).status).toBe(404);
      expect((await rawRequest(port, { path: "/assets/nope.js", headers: host })).status).toBe(404);
      const delWrong = await rawRequest(port, { method: "DELETE", path: "/api/auth/session", headers: { ...host, Origin: "http://localhost:9999", "X-Maestro-CSRF": "1", Cookie: sessionCookie } });
      expect(delWrong.status).toBe(403);
      const delBogus = await rawRequest(port, { method: "DELETE", path: "/api/auth/session", headers: { ...host, Origin: "http://localhost:9999", "X-Maestro-CSRF": "bogus-token", Cookie: sessionCookie } });
      expect(delBogus.status).toBe(403);
      expect((await rawRequest(port, { path: "/api/snapshot", headers: { ...host, Cookie: sessionCookie } })).status).toBe(200);
      const del = await rawRequest(port, { method: "DELETE", path: "/api/auth/session", headers: { ...host, Origin: "http://localhost:9999", "X-Maestro-CSRF": csrf, Cookie: sessionCookie } });
      expect(del.status).toBe(200);
      expect((await rawRequest(port, { path: "/api/snapshot", headers: { ...host, Cookie: sessionCookie } })).status).toBe(401);
    } finally { await handle.close(); }
  });
});

describe("F01 reissue endpoint + bootstrap pool", () => {
  it("pool: exchanging one code consumes only it; sessions survive later exchanges", () => {
    const auth = new ControlCenterAuth();
    const c1 = auth.issueBootstrapCode(); const c2 = auth.issueBootstrapCode(); const s1 = auth.exchangeBootstrapCode(c1);
    expect(() => auth.exchangeBootstrapCode(c1)).toThrow(ApiError);
    const s2 = auth.exchangeBootstrapCode(c2);
    expect(auth.authenticateRequest({ headers: { cookie: `aom_cc=${s1.token}` } })?.sessionId).toBe(s1.sessionId); expect(auth.authenticateRequest({ headers: { cookie: `aom_cc=${s2.token}` } })?.sessionId).toBe(s2.sessionId);
    expect(auth.isSessionActive(s1.sessionId)).toBe(true); expect(auth.isSessionActive("nope")).toBe(false);
  });
  it("rejects unauthenticated, wrong-HMAC, replayed nonce, and browser Origin/Sec-Fetch-Site", async () => {
    const secretHex = crypto.randomBytes(32).toString("hex"); const auth = new ControlCenterAuth({ reissueSecret: secretHex });
    const first = auth.exchangeBootstrapCode(auth.issueBootstrapCode());
    const handle = createControlCenterServer({ auth, assets: {}, handleApi: async () => true });
    const { port } = await handle.listen(); if (!port) throw new Error("no port");
    const host = { Host: "localhost:9999" };
    const sign = (over: Record<string, string> = {}) => {
      const ts = over.ts ?? String(Math.floor(Date.now() / 1000));
      const nonce = over.nonce ?? crypto.randomBytes(16).toString("hex");
      const hmac = over.hmac ?? crypto.createHmac("sha256", Buffer.from(secretHex, "hex")).update(`${ts}.${nonce}`).digest("hex");
      return { "X-Maestro-Reissue-Ts": ts, "X-Maestro-Reissue-Nonce": nonce, "X-Maestro-Reissue-Hmac": hmac, ...(over.extra ? JSON.parse(over.extra) as Record<string, string> : {}) };
    };
    const post = (headers: Record<string, string>) => rawRequest(port, { method: "POST", path: "/api/auth/reissue", headers: { ...host, ...headers } });
    try {
      expect((await post({})).status).toBe(401);
      expect((await post(sign({ hmac: "00".repeat(32) }))).status).toBe(401);
      expect((await post(sign({ extra: JSON.stringify({ Origin: "http://localhost:9999" }) }))).status).toBe(403);
      expect((await post(sign({ extra: JSON.stringify({ "Sec-Fetch-Site": "same-origin" }) }))).status).toBe(403);
      const good = sign(); const ok = await post(good);
      expect(ok.status).toBe(200); expect(ok.headers["cache-control"]).toContain("no-store");
      const body = JSON.parse(ok.body) as { ok: boolean; bootstrapCode: string; ttlSec: number };
      expect(body.bootstrapCode).toMatch(/^[A-Z2-7]{26}$/); expect(body.ttlSec).toBe(300); expect((await post(good)).status).toBe(401); // replayed nonce
      expect(auth.authenticateRequest({ headers: { cookie: `aom_cc=${first.token}` } })).not.toBeNull();
      expect(auth.exchangeBootstrapCode(body.bootstrapCode).token.length).toBeGreaterThanOrEqual(40);
    } finally { await handle.close(); }
    const bare = createControlCenterServer({ assets: {}, handleApi: async () => true });
    const listen2 = await bare.listen(); const port2 = listen2.port as number;
    try { expect((await rawRequest(port2, { method: "POST", path: "/api/auth/reissue", headers: { Host: "localhost:9999", ...sign() } })).status).toBe(404); }
    finally { await bare.close(); }
  });
});

describe("F10 content-hashed assets + safe caching", () => {
  it("hashed immutable URLs, stable no-cache+ETag 304, and HTML shell upgrade URLs", async () => {
    const dir = tmpDir(); const dist = path.join(dir, "dist"); fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, "control-center-ui.js"), "js-body-v2"); fs.writeFileSync(path.join(dist, "control-center-ui.css"), "css-body-v2");
    const loaded = loadControlCenterAssets({ dir: dist }) as Record<string, { etag?: string; immutable?: boolean }>;
    const hashJs = crypto.createHash("sha256").update("js-body-v2").digest("hex").slice(0, 12);
    const hashCss = crypto.createHash("sha256").update("css-body-v2").digest("hex").slice(0, 12);
    expect(loaded[`app.${hashJs}.js`]).toMatchObject({ immutable: true, etag: `"${hashJs}"` }); expect(loaded["app.js"]).toMatchObject({ immutable: false, etag: `"${hashJs}"` });
    expect(loaded["control-center-ui.css"]).toMatchObject({ immutable: false, etag: `"${hashCss}"` });
    expect(buildIndexHtml(loaded as never)).toContain(`/assets/app.${hashJs}.js`);
    expect(buildIndexHtml(loaded as never)).toContain(`/assets/app.${hashCss}.css`);
    expect(buildIndexHtml({ "app.js": { body: "x", contentType: "text/javascript" } })).toContain("/assets/app.js");
    const handle = createControlCenterServer({ auth: new ControlCenterAuth(), assets: loaded as never, handleApi: async () => true });
    const { port } = await handle.listen(); if (!port) throw new Error("no port");
    const host = { Host: "localhost:9999" };
    try {
      const shell = await rawRequest(port, { path: "/", headers: host });
      expect(shell.headers["cache-control"]).toContain("no-store"); expect(shell.body).toContain(`/assets/app.${hashJs}.js`); expect(shell.body).toContain(`/assets/app.${hashCss}.css`);
      const hashed = await rawRequest(port, { path: `/assets/app.${hashJs}.js`, headers: host });
      expect(hashed.status).toBe(200); expect(hashed.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      const stable = await rawRequest(port, { path: "/assets/app.js", headers: host }); expect(stable.status).toBe(200); expect(stable.headers["cache-control"]).toBe("no-cache"); expect(stable.headers.etag).toBe(`"${hashJs}"`);
      const notModified = await rawRequest(port, { path: "/assets/app.js", headers: { ...host, "If-None-Match": `"${hashJs}"` } });
      expect(notModified.status).toBe(304); expect(notModified.body).toBe("");
    } finally { await handle.close(); }
  });
});

describe("P06 regressions: loopback host, dataDir discovery/chmod, UI robustness", () => {
  it("rejects non-loopback --host and lists every supported flag in help", () => {
    for (const ok of ["127.0.0.1", "localhost", "::1"]) expect(parseControlCenterArgs(["--host", ok]).host).toBe(ok);
    for (const bad of ["0.0.0.0", "::", "192.168.1.5", "example.com"]) {
      expect(() => parseControlCenterArgs(["--host", bad]), bad).toThrow(/loopback.*ssh -L|--socket/is);
      expect(() => assertLoopbackHost(bad), bad).toThrow(/loopback/is);
    }
    const help = formatControlCenterHelp();
    for (const flag of ["--data-dir", "--workspace", "--port", "--host", "--socket", "--idle-timeout", "--allow-host", "--no-open", "--help"]) {
      expect(help, flag).toContain(flag);
    }
    expect(help).toContain("ssh -L");
  });

  it("requires a Maestro marker before adopting cwd as dataDir", () => {
    const home = tmpDir();
    const cwd = tmpDir();
    const fallback = path.join(home, ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro");
    fs.mkdirSync(path.join(cwd, "runs"), { recursive: true });
    expect(resolveDataDir({ homeDir: home, cwd, env: {} as NodeJS.ProcessEnv })).toBe(fallback);
    fs.writeFileSync(path.join(cwd, "runs", "index.json"), "[]");
    expect(resolveDataDir({ homeDir: home, cwd, env: {} as NodeJS.ProcessEnv })).toBe(path.resolve(cwd));
    const cwd2 = tmpDir();
    fs.writeFileSync(path.join(cwd2, "config.json"), "{}");
    expect(resolveDataDir({ homeDir: home, cwd: cwd2, env: {} as NodeJS.ProcessEnv })).toBe(path.resolve(cwd2));
  });

  it.skipIf(process.platform === "win32")("chmods only dataDirs it newly creates, never pre-existing ones", async () => {
    const root = tmpDir();
    const preExisting = path.join(root, "pre-existing");
    fs.mkdirSync(preExisting, { recursive: true });
    fs.chmodSync(preExisting, 0o755);
    const handle1 = await startControlCenter({ dataDir: preExisting, homeDir: root, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0 });
    try { expect(fs.statSync(preExisting).mode & 0o777).toBe(0o755); } finally { await handle1.close(); }
    const fresh = path.join(root, "fresh", "data");
    const handle2 = await startControlCenter({ dataDir: fresh, homeDir: root, printStartup: false, quiet: true, assets: {}, idleTimeoutSec: 0 });
    try { expect(fs.statSync(fresh).mode & 0o777).toBe(0o700); } finally { await handle2.close(); }
  });

  it("UI router tolerates malformed escapes and API client parses nested errors + in-memory CSRF", async () => {
    expect(() => parseHash("#/tasks/%")).not.toThrow();
    expect(parseHash("#/tasks/%").taskId).toBe("%");
    const nested = parseErrorEnvelope({ error: { code: "forbidden_workspace", message: "Workspace is not authorized", retryable: true } }, 403);
    expect(nested).toMatchObject({ status: 403, code: "forbidden_workspace", message: "Workspace is not authorized", retryable: true });
    const flat = parseErrorEnvelope({ error: "boom", code: "validation" }, 400);
    expect(flat).toMatchObject({ status: 400, code: "validation", message: "boom" });
    setCsrfToken("tok-123");
    expect(getCsrfToken()).toBe("tok-123");
    const originalFetch = globalThis.fetch;
    let seenHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      seenHeaders = init?.headers ?? {};
      return { ok: true, status: 200, text: async () => '{"ok":true}' } as Response;
    }) as typeof fetch;
    try {
      await apiFetch("/api/snapshot", { method: "POST", body: {} });
      expect(seenHeaders["X-Maestro-CSRF"]).toBe("tok-123");
      expect(seenHeaders["X-CSRF-Token"]).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      clearCsrfToken();
    }
    expect(getCsrfToken()).toBeNull();
  });
});
