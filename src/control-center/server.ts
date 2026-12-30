import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PLUGIN_VERSION } from "../version.js";
import {
  ControlCenterAuth,
  handleAuthCsrf,
  handleAuthDelete,
  handleAuthExchange,
  type AuthOptions,
  type AuthSession,
} from "./auth.js";
import {
  applySecurityHeaders,
  validateRequestHost,
  validateRequestOrigin,
  type HostValidationOptions,
} from "./security/headers.js";
import { ApiError, buildApiErrorEnvelope } from "./security/project.js";
import { buildIndexHtml } from "./assets.js";

export interface StaticAsset {
  body: string | Buffer;
  contentType: string;
  immutable?: boolean;
  etag?: string;
}

export type StaticAssetManifest = Record<string, StaticAsset> | Map<string, StaticAsset>;

export interface ControlCenterRequestContext {
  auth: ControlCenterAuth;
  session: AuthSession | null;
  url: URL;
  pathname: string;
}

export type ApiRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ControlCenterRequestContext,
) => Promise<boolean | void> | boolean | void;

export interface ControlCenterServerOptions {
  auth?: ControlCenterAuth;
  authOptions?: AuthOptions;
  /** Pre-issued bootstrap code plaintext (only returned once via the handle when created here). */
  issueBootstrapOnCreate?: boolean;
  handleApi?: ApiRouteHandler;
  assets?: StaticAssetManifest;
  indexHtml?: string;
  allowHosts?: string[];
  host?: string;
  port?: number;
  socketPath?: string;
  idleTimeoutMs?: number;
  version?: string;
  protocolVersion?: string;
  instanceId?: string;
  now?: () => number;
  reissueSecret?: string | Buffer | null;
}

export interface ControlCenterServerHandle {
  server: http.Server;
  auth: ControlCenterAuth;
  bootstrapCode: string | null;
  protocolVersion: string;
  version: string;
  instanceId: string;
  listen(): Promise<{ port: number | null; url: string | null; socketPath: string | null }>;
  close(): Promise<void>;
  touchActivity(): void;
  lastActivityAt(): number;
}

const DEFAULT_INDEX_HTML =
  '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Maestro Control Center</title><link rel="stylesheet" href="/assets/app.css"></head><body><div id="app"></div><script type="module" src="/assets/app.js"></script></body></html>';

function assetMap(manifest: StaticAssetManifest | undefined): Map<string, StaticAsset> {
  if (!manifest) return new Map();
  return manifest instanceof Map ? new Map(manifest) : new Map(Object.entries(manifest));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}

function sendError(res: ServerResponse, err: ApiError): void {
  sendJson(res, err.status, buildApiErrorEnvelope(err.code, err.message, err.retryable));
}

export function createControlCenterServer(opts: ControlCenterServerOptions = {}): ControlCenterServerHandle {
  const auth = opts.auth ?? new ControlCenterAuth(opts.authOptions ?? {});
  if (opts.reissueSecret !== undefined) auth.configureReissueSecret(opts.reissueSecret);
  const reissueConfigured = (): boolean => opts.reissueSecret !== undefined ? opts.reissueSecret !== null : auth.hasReissueSecret();
  const bootstrapCode =
    opts.issueBootstrapOnCreate === false ? null : !opts.auth ? auth.issueBootstrapCode() : null;
  const assets = assetMap(opts.assets);
  const allowHosts = opts.allowHosts ?? [];
  const hostOpts: HostValidationOptions = { allowHosts };
  const version = opts.version ?? PLUGIN_VERSION;
  const protocolVersion = opts.protocolVersion ?? "1";
  const instanceId = opts.instanceId ?? `cc-${process.pid}`;
  const now = opts.now ?? (() => Date.now());
  const idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? 0);

  let lastActivityAt = now();
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let closePromise: Promise<void> | null = null;

  const touchActivity = (): void => {
    lastActivityAt = now();
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendError(res, new ApiError("internal", "Internal error"));
      else if (!res.writableEnded) res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    touchActivity();
    applySecurityHeaders(res);
    const method = (req.method ?? "GET").toUpperCase();

    if (!validateRequestHost(req.headers, hostOpts)) {
      sendError(res, new ApiError("forbidden_host", "Forbidden Host"));
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendError(res, new ApiError("validation", "Invalid request URL"));
      return;
    }
    const pathname = url.pathname;

    if (method === "POST" && pathname === "/api/auth/reissue") {
      if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
        sendError(res, new ApiError("forbidden_origin", "Forbidden Origin"));
        return;
      }
      if (!reissueConfigured()) {
        sendError(res, new ApiError("not_found", "Route not found"));
        return;
      }
      if (!auth.verifyReissueRequest(req)) {
        sendError(res, new ApiError("unauthorized", "Unauthorized"));
        return;
      }
      auth.clearLockout();
      sendJson(res, 200, { ok: true, bootstrapCode: auth.issueBootstrapCode(), ttlSec: Math.ceil(auth.getBootstrapTtlMs() / 1000) });
      return;
    }

    const originResult = validateRequestOrigin(req.headers, method, hostOpts);
    if (!originResult.ok) {
      sendError(res, new ApiError("forbidden_origin", originResult.message));
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, version, protocolVersion, instanceId });
      return;
    }

    if (method === "GET" && pathname === "/") {
      const html = opts.indexHtml ?? assets.get("index.html")?.body ?? (assets.size > 0 ? buildIndexHtml(assets) : DEFAULT_INDEX_HTML);
      const body = Buffer.isBuffer(html) ? html : Buffer.from(String(html), "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", body.length);
      res.end(body);
      return;
    }

    if (method === "GET" && pathname.startsWith("/assets/")) {
      const rawKey = pathname.slice("/assets/".length);
      let key: string;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      if (!key || key.includes("/") || key.includes("\\") || key.includes("\0") || key === "..") {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      const asset = assets.get(key);
      if (!asset) {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      const body = Buffer.isBuffer(asset.body) ? asset.body : Buffer.from(asset.body, "utf8");
      const immutable = asset.immutable ?? /^app\.[0-9a-f]{12}\.(js|css)$/.test(key);
      const etag = asset.etag ?? `"${crypto.createHash("sha256").update(body).digest("hex").slice(0, 12)}"`;
      res.setHeader("Content-Type", asset.contentType);
      res.setHeader("ETag", etag);
      if (immutable) {
        res.statusCode = 200;
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.setHeader("Content-Length", body.length);
        res.end(body);
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      const ifNoneMatch = req.headers["if-none-match"];
      const candidate = Array.isArray(ifNoneMatch) ? ifNoneMatch[0] : ifNoneMatch;
      if (typeof candidate === "string" && [etag, etag.slice(1, -1)].includes(candidate.trim().replace(/^W\//, ""))) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Length", body.length);
      res.end(body);
      return;
    }

    if (method === "POST" && pathname === "/api/auth/session") {
      await handleAuthExchange(req, res, auth);
      return;
    }

    // Ahead of the CSRF gate: this is how a reloaded page gets its token back.
    if (method === "POST" && pathname === "/api/auth/csrf") {
      handleAuthCsrf(req, res, auth);
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (method === "DELETE" && pathname === "/api/auth/session") {
        await handleAuthDelete(req, res, auth);
        return;
      }
      const session = auth.authenticateRequest(req);
      if (!session) {
        sendError(res, new ApiError("unauthorized", "Unauthorized"));
        return;
      }
      if (method !== "GET" && method !== "HEAD" && !auth.verifyCsrfHeader(req, session)) {
        sendError(res, new ApiError("forbidden_origin", "Missing CSRF header"));
        return;
      }
      if (!opts.handleApi) {
        sendError(res, new ApiError("not_found", "Route not found"));
        return;
      }
      if ((method === "GET" || method === "HEAD") && pathname === "/api/events") {
        const decorated = req as unknown as Record<string, unknown>;
        decorated.controlCenterSession = session;
        decorated.controlCenterSessionId = session.sessionId;
        decorated.controlCenterAuth = auth;
        const unsubscribe = auth.onSessionEnd(session.sessionId, () => {
          try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
        });
        res.on("close", unsubscribe);
        res.on("finish", unsubscribe);
      }
      try {
        const handled = await opts.handleApi(req, res, { auth, session, url, pathname });
        if (!handled && !res.writableEnded && !res.headersSent) {
          sendError(res, new ApiError("not_found", "Route not found"));
        }
      } catch (err) {
        if (!res.headersSent && !res.writableEnded) {
          sendError(res, err instanceof ApiError ? err : new ApiError("internal", "Internal error"));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    sendError(res, new ApiError("not_found", "Route not found"));
  }

  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      if (now() - lastActivityAt >= idleTimeoutMs) {
        void handle.close();
      }
    }, Math.min(1000, idleTimeoutMs));
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  const handle: ControlCenterServerHandle = {
    server,
    auth,
    bootstrapCode,
    protocolVersion,
    version,
    instanceId,
    listen(): Promise<{ port: number | null; url: string | null; socketPath: string | null }> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once("error", onError);
        const done = () => {
          server.off("error", onError);
          if (opts.socketPath && process.platform !== "win32") {
            try {
              fs.chmodSync(opts.socketPath, 0o600);
            } catch {
              // best effort
            }
          }
          if (opts.socketPath) {
            resolve({ port: null, url: null, socketPath: opts.socketPath });
          } else {
            const address = server.address();
            const port = address && typeof address === "object" ? address.port : null;
            const bindHost = opts.host ?? "127.0.0.1";
            const urlHost = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
            resolve({ port, url: port !== null ? `http://${urlHost}:${port}/` : null, socketPath: null });
          }
        };
        if (opts.socketPath) {
          const dir = path.dirname(opts.socketPath);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          if (process.platform !== "win32") {
            try {
              fs.chmodSync(dir, 0o700);
            } catch {
              // best effort
            }
          }
          try {
            const existing = fs.lstatSync(opts.socketPath);
            if (existing.isSocket()) fs.unlinkSync(opts.socketPath);
          } catch {
            // no stale socket
          }
          server.listen(opts.socketPath, done);
        } else {
          server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", done);
        }
      });
    },
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((resolve) => {
        if (idleTimer) clearInterval(idleTimer);
        idleTimer = null;
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => {
          if (opts.socketPath && process.platform !== "win32") {
            try {
              fs.unlinkSync(opts.socketPath);
            } catch {
              // ignore
            }
          }
          resolve();
        });
        const closable = server as http.Server & { closeAllConnections?: () => void };
        if (typeof closable.closeAllConnections === "function") closable.closeAllConnections();
      });
      return closePromise;
    },
    touchActivity,
    lastActivityAt: () => lastActivityAt,
  };

  return handle;
}
