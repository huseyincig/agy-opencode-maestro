import crypto from "node:crypto";
import { redactText, resolveCanonicalPath, isPathInsideDir } from "../../security.js";
import { z, type ZodTypeAny } from "zod";

export type ApiErrorCode =
  | "unauthorized"
  | "forbidden_host"
  | "forbidden_origin"
  | "forbidden_workspace"
  | "not_found"
  | "validation"
  | "source_unavailable"
  | "native_unavailable"
  | "log_too_large"
  | "rate_limited"
  | "internal";

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    retryable?: boolean;
  };
}

const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  unauthorized: 401,
  forbidden_host: 403,
  forbidden_origin: 403,
  forbidden_workspace: 403,
  not_found: 404,
  validation: 400,
  source_unavailable: 503,
  native_unavailable: 503,
  log_too_large: 413,
  rate_limited: 429,
  internal: 500,
};

const POSIX_ABS_PATH_RE =
  /(?<![A-Za-z0-9_./:~-])\/(?:opt|home|Users|root|tmp|var|srv|mnt|etc|usr|workspace|projects|Volumes|private)\/[^\s"'`)\],;]*/g;
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'`)\],;]*/g;
const WIN_UNC_PATH_RE = /\\\\[^\s"'`)\],;]+/g;

export function sanitizeApiMessage(message: string): string {
  let out = redactText(String(message ?? "Internal error"));
  out = out.replace(/\b(password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
  out = out.replace(POSIX_ABS_PATH_RE, "<path>").replace(WIN_ABS_PATH_RE, "<path>").replace(WIN_UNC_PATH_RE, "<path>");
  out = out.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return out.slice(0, 500) || "Internal error";
}

export function buildApiErrorEnvelope(
  code: ApiErrorCode,
  message: string,
  retryable?: boolean,
): ApiErrorEnvelope {
  return {
    error: {
      code,
      message: sanitizeApiMessage(message),
      ...(retryable !== undefined ? { retryable } : {}),
    },
  };
}

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly retryable?: boolean;
  constructor(code: ApiErrorCode, message: string, retryable?: boolean) {
    super(sanitizeApiMessage(message));
    this.name = "ApiError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.retryable = retryable;
  }
  toEnvelope(): ApiErrorEnvelope {
    return buildApiErrorEnvelope(this.code, this.message, this.retryable);
  }
}

export function makeApiError(code: ApiErrorCode, message: string, retryable?: boolean): ApiError {
  return new ApiError(code, message, retryable);
}

// ---------------------------------------------------------------------------
// T4 structural tripwire
// ---------------------------------------------------------------------------

const FORBIDDEN_STRIPPED_KEYS = new Set([
  "password",
  "passwd",
  "apikey",
  "secret",
  "secretkey",
  "token",
  "privatekey",
  "authorization",
  "instructions",
  "cookie",
  "credentials",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
]);

function normalizeKeySegment(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}

function isForbiddenKey(key: string, parentKey: string | null): boolean {
  const stripped = normalizeKeySegment(key);
  if (stripped === "valuekey") return true;
  if (parentKey !== null && normalizeKeySegment(parentKey) === "value" && stripped === "key") return true;
  return FORBIDDEN_STRIPPED_KEYS.has(stripped);
}

/** Returns dotted paths of every forbidden T4 field; empty when clean. */
export function findForbiddenSecrets(value: unknown, path = "$", seen = new Set<object>()): string[] {
  const walk = (current: unknown, currentPath: string, parentKey: string | null): string[] => {
    if (current === null || typeof current !== "object") return [];
    if (seen.has(current)) return [];
    seen.add(current);
    const found: string[] = [];
    try {
      if (Array.isArray(current)) {
        current.forEach((item, i) => found.push(...walk(item, `${currentPath}[${i}]`, parentKey)));
        return found;
      }
      for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
        const childPath = currentPath === "$" ? `$.${key}` : `${currentPath}.${key}`;
        if (isForbiddenKey(key, parentKey)) found.push(childPath);
        found.push(...walk(child, childPath, key));
      }
      return found;
    } finally {
      seen.delete(current);
    }
  };
  return walk(value, path, null);
}

export function assertNoForbiddenSecrets(value: unknown): void {
  const found = findForbiddenSecrets(value);
  if (found.length > 0) {
    throw new ApiError("validation", `Forbidden T4 field at ${found[0]}`);
  }
}

/** Strict response projection: T4 tripwire first, then the (strict) Zod schema. */
export function projectResponse<T extends ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  assertNoForbiddenSecrets(value);
  return schema.parse(value);
}

export const strictObject = <S extends z.ZodRawShape>(shape: S) => z.object(shape).strict();

// ---------------------------------------------------------------------------
// Workspace authorization
// ---------------------------------------------------------------------------

export function buildWorkspaceId(canonicalRoot: string): string {
  const digest = crypto.createHash("sha256").update(canonicalRoot).digest("hex");
  return `ws_${digest.slice(0, 24)}`;
}

export interface WorkspaceSummaryPublic {
  workspaceId: string;
}

interface WorkspaceEntry {
  root: string;
  workspaceId: string;
}

export class WorkspaceAuthorizer {
  readonly #entries: WorkspaceEntry[] = [];
  readonly #byId = new Map<string, WorkspaceEntry>();

  constructor(roots: readonly string[], opts: { workspacePaths?: readonly string[] } = {}) {
    const source = opts.workspacePaths && opts.workspacePaths.length > 0 ? opts.workspacePaths : roots;
    const seenRoots = new Set<string>();
    for (const raw of source) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      let root: string;
      try {
        root = resolveCanonicalPath(raw.trim());
      } catch {
        continue;
      }
      if (seenRoots.has(root)) continue;
      seenRoots.add(root);
      const entry: WorkspaceEntry = { root, workspaceId: buildWorkspaceId(root) };
      this.#entries.push(entry);
      this.#byId.set(entry.workspaceId, entry);
    }
  }

  listWorkspaces(): WorkspaceSummaryPublic[] {
    return this.#entries.map((e) => ({ workspaceId: e.workspaceId }));
  }

  workspaceIds(): string[] {
    return this.#entries.map((e) => e.workspaceId);
  }

  workspaceIdForPath(candidate: string): string | null {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    let best: WorkspaceEntry | null = null;
    for (const entry of this.#entries) {
      if (isPathInsideDir(candidate, entry.root) && (!best || entry.root.length > best.root.length)) best = entry;
    }
    return best?.workspaceId ?? null;
  }

  workspaceIdForCwd(cwd: string): string | null {
    return this.workspaceIdForPath(cwd);
  }

  rootForWorkspaceId(workspaceId: string): string | null {
    return this.#byId.get(workspaceId)?.root ?? null;
  }

  isAuthorized(candidate: string): boolean {
    return this.workspaceIdForPath(candidate) !== null;
  }

  assertAuthorized(candidate: string): string {
    const workspaceId = this.workspaceIdForPath(candidate);
    if (!workspaceId) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
    return workspaceId;
  }

  /** Verifies a persisted record's `cwd` (or `lockRoot`) is inside an authorized root. */
  verifyRecordCwd(record: { cwd?: unknown; lockRoot?: unknown }): { workspaceId: string; cwd: string } {
    const cwd = typeof record.cwd === "string" && record.cwd.trim() ? record.cwd : null;
    const lockRoot = typeof record.lockRoot === "string" && record.lockRoot.trim() ? record.lockRoot : null;
    const candidate = cwd ?? lockRoot;
    if (!candidate) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
    const workspaceId = this.assertAuthorized(candidate);
    return { workspaceId, cwd: resolveCanonicalPath(candidate) };
  }

  authorizeWorkspaceId(workspaceId: string, cwd: string): boolean {
    return this.workspaceIdForPath(cwd) === workspaceId;
  }
}

export function createWorkspaceAuthorizer(
  roots: readonly string[],
  opts: { workspacePaths?: readonly string[] } = {},
): WorkspaceAuthorizer {
  return new WorkspaceAuthorizer(roots, opts);
}
