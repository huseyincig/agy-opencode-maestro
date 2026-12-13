import { execFile, type ChildProcess } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import { resolveOpencodeBinary } from "../../opencode/process-helpers.js";
import { ApiError } from "../security/project.js";

export const SAFE_SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,128}$/;

const SESSION_ID = "ses_[A-Za-z0-9_-]{1,128}";
const ROUTE_PATTERNS: RegExp[] = [
  /^\/api\/info$/,
  new RegExp(`^/api/session/(${SESSION_ID})$`),
  new RegExp(`^/api/session/(${SESSION_ID})/context$`),
  new RegExp(`^/api/session/(${SESSION_ID})/diff$`),
  new RegExp(`^/api/session/(${SESSION_ID})/message$`),
  new RegExp(`^/api/experimental/session/(${SESSION_ID})/context/usage$`),
  /^\/api\/experimental\/session\/stats$/,
  /^\/api\/agent$/,
  /^\/api\/model$/,
  /^\/api\/skill$/,
];

const BANNED_ROUTE_RE =
  /^\/api\/(credential(?:\/.*)?|auth.*|provider(?:\/.*)?|event(?:\/.*)?)$|^\/openapi\.json$/i;

export function assertSafeSessionId(sessionId: unknown): string {
  if (typeof sessionId !== "string" || !SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new ApiError("validation", "Invalid sessionId");
  }
  return sessionId;
}

function parseQueryStrict(query: string, allowed: Set<string>): Map<string, string> {
  const params = new URLSearchParams(query);
  const out = new Map<string, string>();
  for (const [key, value] of params) {
    if (!allowed.has(key) || out.has(key)) {
      throw new ApiError("validation", "Invalid route query parameter");
    }
    out.set(key, value);
  }
  return out;
}

function validateMessageQuery(query: string): string {
  if (!query) return "";
  const params = parseQueryStrict(query, new Set(["limit", "order", "cursor"]));
  const parts: string[] = [];
  if (params.has("limit")) {
    const raw = params.get("limit") as string;
    if (!/^\d+$/.test(raw)) throw new ApiError("validation", "Invalid limit");
    const limit = Number.parseInt(raw, 10);
    if (limit < 1 || limit > 100) throw new ApiError("validation", "Invalid limit");
    parts.push(`limit=${limit}`);
  }
  if (params.has("order")) {
    const order = params.get("order") as string;
    if (order !== "asc" && order !== "desc") throw new ApiError("validation", "Invalid order");
    parts.push(`order=${order}`);
  }
  if (params.has("cursor")) {
    const cursor = params.get("cursor") as string;
    if (!/^[A-Za-z0-9._~+/=-]{1,512}$/.test(cursor)) throw new ApiError("validation", "Invalid cursor");
    parts.push(`cursor=${encodeURIComponent(cursor)}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

/** Validates + normalizes a route against the anchored positive allowlist. Throws ApiError(validation). */
export function validateStandaloneRoute(route: unknown): string {
  if (typeof route !== "string" || route.length === 0 || route.length > 1024) {
    throw new ApiError("validation", "Invalid route");
  }
  if (
    /[\s\x00-\x1f\x7f\\#]/.test(route) ||
    route.includes("..") ||
    /%2e%2e|%2f|%5c|%3f|%23/i.test(route) ||
    route.startsWith("--") ||
    route.includes(" --") ||
    !route.startsWith("/") ||
    route.startsWith("//")
  ) {
    throw new ApiError("validation", "Invalid route");
  }
  const qIndex = route.indexOf("?");
  const pathname = qIndex === -1 ? route : route.slice(0, qIndex);
  const query = qIndex === -1 ? "" : route.slice(qIndex + 1);
  if (BANNED_ROUTE_RE.test(pathname)) throw new ApiError("validation", "Route not allowed");
  if (query.includes("?") || query.includes("#")) throw new ApiError("validation", "Invalid route");

  if (new RegExp(`^/api/session/${SESSION_ID}/message$`).test(pathname)) {
    return `${pathname}${validateMessageQuery(query)}`;
  }
  if (new RegExp(`^/api/experimental/session/${SESSION_ID}/context/usage$`).test(pathname)) {
    if (query) parseQueryStrict(query, new Set(["includeText"]));
    return `${pathname}?includeText=false`;
  }
  if (query) throw new ApiError("validation", "Route query not allowed");
  if (!ROUTE_PATTERNS.some((re) => re.test(pathname))) {
    throw new ApiError("validation", "Route not allowed");
  }
  return pathname;
}

export function buildSessionRoute(sessionId: string): string {
  return `/api/session/${assertSafeSessionId(sessionId)}`;
}
export function buildSessionContextRoute(sessionId: string): string {
  return `/api/session/${assertSafeSessionId(sessionId)}/context`;
}
export function buildSessionDiffRoute(sessionId: string): string {
  return `/api/session/${assertSafeSessionId(sessionId)}/diff`;
}
export function buildSessionUsageRoute(sessionId: string): string {
  return `/api/experimental/session/${assertSafeSessionId(sessionId)}/context/usage?includeText=false`;
}
export function buildSessionMessageRoute(
  sessionId: string,
  opts: { limit?: number; order?: "asc" | "desc"; cursor?: string } = {},
): string {
  const id = assertSafeSessionId(sessionId);
  const parts: string[] = [];
  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
      throw new ApiError("validation", "Invalid limit");
    }
    parts.push(`limit=${opts.limit}`);
  }
  if (opts.order !== undefined) {
    if (opts.order !== "asc" && opts.order !== "desc") throw new ApiError("validation", "Invalid order");
    parts.push(`order=${opts.order}`);
  }
  if (opts.cursor !== undefined) {
    if (!/^[A-Za-z0-9._~+/=-]{1,512}$/.test(opts.cursor)) throw new ApiError("validation", "Invalid cursor");
    parts.push(`cursor=${encodeURIComponent(opts.cursor)}`);
  }
  const suffix = parts.length > 0 ? `?${parts.join("&")}` : "";
  return validateStandaloneRoute(`/api/session/${id}/message${suffix}`);
}

export const STANDALONE_ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "TERM"] as const;

const ENV_DENY_RE =
  /^(OPENCODE_PASSWORD|OPENCODE_SERVER_PASSWORD|OPENCODE_SERVER_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GH_TOKEN|AWS_.*|NODE_OPTIONS|LD_PRELOAD|DYLD_.*)$/i;

export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (ENV_DENY_RE.test(key)) continue;
    const upper = key.toUpperCase();
    if ((STANDALONE_ENV_ALLOWLIST as readonly string[]).includes(upper) || upper.startsWith("XDG_")) {
      out[key] = value;
    }
  }
  return out;
}

export type StandaloneExec = (
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => ChildProcess;

export interface StandaloneRunnerOptions {
  dataDir: string;
  binary?: string | null;
  resolveBinary?: () => string | null;
  env?: NodeJS.ProcessEnv;
  execFileFn?: StandaloneExec;
  timeoutMs?: number;
  killEscalationMs?: number;
  maxBuffer?: number;
  maxConcurrency?: number;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  now?: () => number;
}

export interface BreakerState {
  state: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  openedAt: number | null;
  nextProbeAt: number | null;
}

interface Waiter {
  resolve: () => void;
}

export class StandaloneRunner {
  readonly #dataDir: string;
  readonly #binaryOption: string | null | undefined;
  readonly #resolveBinary: (() => string | null) | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #execFileFn: StandaloneExec;
  readonly #timeoutMs: number;
  readonly #killEscalationMs: number;
  readonly #maxBuffer: number;
  readonly #maxConcurrency: number;
  readonly #breakerThreshold: number;
  readonly #breakerCooldownMs: number;
  readonly #now: () => number;
  #active = 0;
  readonly #waiters: Waiter[] = [];
  #consecutiveFailures = 0;
  #openedAt: number | null = null;
  #probeInFlight = false;

  constructor(opts: StandaloneRunnerOptions) {
    if (!opts.dataDir || typeof opts.dataDir !== "string") {
      throw new ApiError("validation", "dataDir is required");
    }
    this.#dataDir = opts.dataDir;
    this.#binaryOption = opts.binary;
    this.#resolveBinary = opts.resolveBinary;
    this.#env = opts.env ?? process.env;
    this.#execFileFn = opts.execFileFn ?? (execFile as unknown as StandaloneExec);
    this.#timeoutMs = Math.max(1, opts.timeoutMs ?? 4000);
    this.#killEscalationMs = Math.max(1, opts.killEscalationMs ?? 400);
    this.#maxBuffer = Math.max(1024, opts.maxBuffer ?? 512 * 1024);
    this.#maxConcurrency = Math.max(1, opts.maxConcurrency ?? 2);
    this.#breakerThreshold = Math.max(1, opts.breakerThreshold ?? 5);
    this.#breakerCooldownMs = Math.max(1, opts.breakerCooldownMs ?? 60_000);
    this.#now = opts.now ?? (() => Date.now());
  }

  resolveBinary(): string | null {
    if (this.#binaryOption !== undefined) return this.#binaryOption;
    if (this.#resolveBinary) return this.#resolveBinary();
    return resolveOpencodeBinary(this.#env);
  }

  hasBinary(): boolean {
    return this.resolveBinary() !== null;
  }

  getBreakerState(): BreakerState {
    if (this.#openedAt === null) {
      return { state: "closed", consecutiveFailures: this.#consecutiveFailures, openedAt: null, nextProbeAt: null };
    }
    const nextProbeAt = this.#openedAt + this.#breakerCooldownMs;
    if (this.#now() >= nextProbeAt) {
      return { state: "half-open", consecutiveFailures: this.#consecutiveFailures, openedAt: this.#openedAt, nextProbeAt };
    }
    return { state: "open", consecutiveFailures: this.#consecutiveFailures, openedAt: this.#openedAt, nextProbeAt };
  }

  #acquire(): Promise<void> {
    if (this.#active < this.#maxConcurrency) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.#waiters.push({ resolve }));
  }

  #release(): void {
    const next = this.#waiters.shift();
    if (next) next.resolve();
    else this.#active = Math.max(0, this.#active - 1);
  }

  #recordSuccess(isProbe: boolean): void {
    this.#consecutiveFailures = 0;
    this.#openedAt = null;
    if (isProbe) this.#probeInFlight = false;
  }

  #recordFailure(isProbe: boolean): void {
    this.#consecutiveFailures += 1;
    if (isProbe || this.#consecutiveFailures >= this.#breakerThreshold) {
      this.#openedAt = this.#now();
    }
    if (isProbe) this.#probeInFlight = false;
  }

  async run(route: string): Promise<unknown> {
    const validated = validateStandaloneRoute(route);
    const binary = this.resolveBinary();
    if (!binary) throw new ApiError("native_unavailable", "OpenCode binary unavailable", true);

    const breaker = this.getBreakerState();
    let isProbe = false;
    if (breaker.state === "open") {
      throw new ApiError("native_unavailable", "Standalone circuit breaker open", true);
    }
    if (breaker.state === "half-open") {
      if (this.#probeInFlight) throw new ApiError("native_unavailable", "Standalone circuit breaker open", true);
      this.#probeInFlight = true;
      isProbe = true;
    }

    await this.#acquire();
    try {
      const result = await this.#execOnce(binary, validated);
      this.#recordSuccess(isProbe);
      return result;
    } catch (err) {
      this.#recordFailure(isProbe);
      if (err instanceof ApiError) throw err;
      throw new ApiError("native_unavailable", "Standalone request failed", true);
    } finally {
      this.#release();
    }
  }

  #execOnce(binary: string, route: string): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        fn();
      };
      let child: ChildProcess;
      try {
        child = this.#execFileFn(
          binary,
          ["api", "--standalone", "GET", route],
          {
            shell: false,
            cwd: this.#dataDir,
            env: scrubEnv(this.#env),
            timeout: 0,
            maxBuffer: this.#maxBuffer,
            encoding: "utf8",
          },
          (error, stdout) => {
            if (error) {
              finish(() => reject(new ApiError("native_unavailable", "Standalone request failed", true)));
              return;
            }
            const text = typeof stdout === "string" ? stdout : String(stdout ?? "");
            if (Buffer.byteLength(text, "utf8") > this.#maxBuffer) {
              finish(() => reject(new ApiError("native_unavailable", "Standalone output too large", true)));
              return;
            }
            finish(() => {
              try {
                resolve(JSON.parse(text.trim()) as unknown);
              } catch {
                const lastLine = text.trim().split("\n").filter(Boolean).pop() ?? "";
                try {
                  resolve(JSON.parse(lastLine) as unknown);
                } catch {
                  reject(new ApiError("native_unavailable", "Standalone output was not JSON", true));
                }
              }
            });
          },
        );
      } catch {
        finish(() => reject(new ApiError("native_unavailable", "Standalone spawn failed", true)));
        return;
      }
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish(() => reject(new ApiError("native_unavailable", "Standalone request timed out", true)));
        }, this.#killEscalationMs);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }, this.#timeoutMs);
      if (typeof termTimer.unref === "function") termTimer.unref();
    });
  }
}

export function createStandaloneRunner(opts: StandaloneRunnerOptions): StandaloneRunner {
  return new StandaloneRunner(opts);
}
