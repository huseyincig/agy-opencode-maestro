import { redactText } from "../security.js";
import type { ModelInfo, ModelRef, PermissionRule } from "../types.js";
import { AOM_SSE_EVENT_TYPES, SseEventHub, type OpenCodeEvent } from "./events.js";
import type { OpenCodeCredentialEntry } from "./go-quota.js";
import {
  extractQuotaMeta,
  formatQuotaMeta,
  normalizeModel,
  parseActiveSessionEntry,
  parseActiveSessionMap,
  readDefaultModelRef,
  validateDiffEntry,
  type QuotaErrorMeta,
  type SessionDiffEntry,
} from "./process-helpers.js";

export type { OpenCodeEvent } from "./events.js";
export type { SessionDiffEntry } from "./process-helpers.js";
export { toSafeCredentialSummary, type SafeCredentialSummary } from "./go-quota-helpers.js";

export class OpenCodeHttpError extends Error {
  readonly status: number;
  readonly body: string;
  quotaMeta?: QuotaErrorMeta;

  constructor(status: number, message: string, body = "") {
    super(message);
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.body = body;
  }
}

export interface PromptFileAttachment {
  uri: string;
  name?: string;
  description?: string;
}

export interface PromptSkillAttachment {
  id: string;
  mention?: string;
}

export interface OpenCodeClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  defaultTimeoutMs?: number;
}

interface RequestOptions { query?: Record<string, string | undefined>; body?: unknown; signal?: AbortSignal; timeoutMs?: number | null }

function unwrapData<T>(json: unknown): T {
  if (json && typeof json === "object" && "data" in (json as Record<string, unknown>)) {
    return (json as { data: T }).data;
  }
  return json as T;
}

function buildRequestBody(opts: RequestOptions, headers: Record<string, string>): string | undefined {
  if (opts.body === undefined) return undefined;
  headers["content-type"] = "application/json";
  return JSON.stringify(opts.body);
}

function scheduleTimeout(
  reqAbort: AbortController,
  method: string,
  pathname: string,
  timeoutMs: number | null,
): ReturnType<typeof setTimeout> | undefined {
  if (timeoutMs === null) return undefined;
  return setTimeout(() => {
    reqAbort.abort(new Error(`OpenCode HTTP request ${method} ${pathname} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
}

async function parseJsonResponse<T>(res: Response, method: string, pathname: string): Promise<T> {
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  if (!res.ok) {
    // F68 + N52: redact FULL body and ALL structured quota metadata fields before truncating/formatting.
    // F44: parse structured quota metadata from the full body first so truncation cannot drop it.
    const quota = extractQuotaMeta(text);
    if (quota) {
      if (quota.type) quota.type = redactText(quota.type).slice(0, 120);
      if (quota.code) quota.code = redactText(quota.code).slice(0, 120);
      if (quota.message) quota.message = redactText(quota.message).slice(0, 300);
    }
    const redacted = redactText(text);
    const snippet = redacted.slice(0, 400);
    const message = `OpenCode HTTP ${res.status} on ${method} ${pathname}: ${snippet}${quota ? formatQuotaMeta(quota) : ""}`;
    const err = new OpenCodeHttpError(res.status, message, redacted.slice(0, 1000));
    if (quota) err.quotaMeta = quota;
    throw err;
  }
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "The operation was aborted";
  const err = new Error(message || "The operation was aborted");
  err.name = "AbortError";
  return err;
}

export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly defaultTimeoutMs: number;
  private readonly closeAbort = new AbortController();
  private readonly eventHub: SseEventHub;
  private closed = false;
  constructor(opts: OpenCodeClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.headers = { ...(opts.headers ?? {}) };
    this.defaultTimeoutMs = Math.max(500, Math.trunc(opts.defaultTimeoutMs ?? 30_000));
    this.eventHub = new SseEventHub({
      getUrl: () => this.buildUrl("/api/event"),
      getHeaders: () => this.headers,
      eventTypes: AOM_SSE_EVENT_TYPES,
    });
  }
  private buildUrl(pathname: string, query?: Record<string, string | undefined>): string {
    const url = new URL(`${this.baseUrl}${pathname}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }
  private linkAbortSignals(reqAbort: AbortController, outer?: AbortSignal): () => void {
    const onOuterAbort = () => reqAbort.abort(outer?.reason ?? "aborted");
    const onCloseAbort = () => reqAbort.abort("client-closed");
    if (outer) {
      if (outer.aborted) reqAbort.abort(outer.reason ?? "aborted");
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    if (this.closeAbort.signal.aborted) {
      reqAbort.abort("client-closed");
    } else {
      this.closeAbort.signal.addEventListener("abort", onCloseAbort, { once: true });
    }
    return () => {
      outer?.removeEventListener("abort", onOuterAbort);
      this.closeAbort.signal.removeEventListener("abort", onCloseAbort);
    };
  }
  private async requestJson<T>(method: string, pathname: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(pathname, opts.query);
    const headers: Record<string, string> = {
      ...this.headers,
      accept: "application/json",
    };
    const bodyStr = buildRequestBody(opts, headers);
    const reqAbort = new AbortController();
    const detach = this.linkAbortSignals(reqAbort, opts.signal);
    const effectiveTimeout = opts.timeoutMs === null ? null : (opts.timeoutMs ?? this.defaultTimeoutMs);
    const timeoutHandle = scheduleTimeout(reqAbort, method, pathname, effectiveTimeout);
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: bodyStr,
        signal: reqAbort.signal,
      });
      return await parseJsonResponse<T>(res, method, pathname);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      detach();
    }
  }
  async info(signal?: AbortSignal): Promise<{ version: string; pid?: number; urls?: string[] }> {
    return this.requestJson("GET", "/api/info", { signal });
  }
  async listAgents(
    directory?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; name?: string; description?: string; mode?: string }>> {
    const raw = await this.requestJson<unknown>("GET", "/api/agent", {
      query: directory ? { "location[directory]": directory } : undefined,
      signal,
    });
    const list = unwrapData<unknown>(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
      .map((a) => ({
        id: String(a.id ?? a.name ?? ""),
        name: typeof a.name === "string" ? a.name : undefined,
        description: typeof a.description === "string" ? a.description : undefined,
        ...(typeof a.mode === "string" ? { mode: a.mode } : {}),
      }))
      .filter((a) => a.id.length > 0);
  }
  async listModels(directory?: string, signal?: AbortSignal, opts?: { hydrate?: boolean }): Promise<ModelInfo[]> {
    const query = directory ? { "location[directory]": directory } : undefined;
    const parseModels = (raw: unknown): ModelInfo[] => {
      const list = unwrapData<unknown>(raw);
      // D034: Distinguish valid empty model list from malformed API payload.
      if (!Array.isArray(list)) {
        throw new Error("OpenCode /api/model returned unexpected non-array response.");
      }
      const out: ModelInfo[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object") {
          throw new Error("OpenCode /api/model returned malformed model entry.");
        }
        const norm = normalizeModel(item as Record<string, unknown>);
        if (norm) out.push(norm);
      }
      if (list.length > 0 && out.length === 0) {
        throw new Error("OpenCode /api/model returned invalid entries without usable provider/model identifiers.");
      }
      return out;
    };

    if (opts?.hydrate) {
      try {
        await this.requestJson<unknown>("GET", "/api/provider", { query, signal });
      } catch {
        // Best-effort provider hydration when refreshing a non-empty catalog; /api/model below remains authoritative.
      }
      return parseModels(await this.requestJson<unknown>("GET", "/api/model", { query, signal }));
    }

    const first = parseModels(await this.requestJson<unknown>("GET", "/api/model", { query, signal }));
    if (first.length > 0) return first;

    // D034: Hydrate via /api/provider on cold start; surface provider/hydration errors instead of silently masquerading as empty.
    await this.requestJson<unknown>("GET", "/api/provider", { query, signal });
    return parseModels(await this.requestJson<unknown>("GET", "/api/model", { query, signal }));
  }
  async getDefaultModel(directory?: string, signal?: AbortSignal): Promise<ModelRef | null> {
    const raw = await this.requestJson<unknown>("GET", "/api/model/default", {
      query: directory ? { "location[directory]": directory } : undefined,
      signal,
    });
    const data = unwrapData<Record<string, unknown> | null>(raw);
    if (!data || typeof data !== "object") return null;
    return readDefaultModelRef(data);
  }
  async listSkills(
    directory?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; name?: string; description?: string }>> {
    const raw = await this.requestJson<unknown>("GET", "/api/skill", {
      query: directory ? { "location[directory]": directory } : undefined,
      signal,
    });
    const list = unwrapData<unknown>(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
      .map((s) => ({
        id: String(s.id ?? s.name ?? ""),
        name: typeof s.name === "string" ? s.name : undefined,
        description: typeof s.description === "string" ? s.description : undefined,
      }))
      .filter((s) => s.id.length > 0);
  }
  async createSession(
    input: {
      id?: string;
      directory: string;
      title: string;
      model: ModelRef;
      agent?: string;
      permissions: PermissionRule[];
      metadata?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const modelPayload: Record<string, unknown> = {
      providerID: input.model.providerID,
      id: input.model.modelID,
    };
    if (input.model.variant) {
      modelPayload.variant = input.model.variant;
    }
    const body: Record<string, unknown> = {
      ...(input.id && input.id.trim() ? { id: input.id.trim() } : {}),
      location: { directory: input.directory },
      title: input.title,
      model: modelPayload,
      permissions: input.permissions,
      metadata: input.metadata,
    };
    if (input.agent && input.agent.trim()) {
      body.agent = input.agent.trim();
    }
    const raw = await this.requestJson<unknown>("POST", "/api/session", { body, signal });
    const data = unwrapData<Record<string, unknown>>(raw);
    const sessionId = data && typeof data.id === "string" ? data.id.trim() : "";
    if (!sessionId) {
      throw new Error("OpenCode session.create returned no valid session id.");
    }
    return { id: sessionId };
  }
  async putSessionInstruction(sessionID: string, key: string, value: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson(
      "PUT",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(key)}`,
      { body: { value }, signal },
    );
  }
  async promptSession(
    sessionID: string,
    input: {
      text: string;
      delivery?: "steer" | "queue";
      id?: string;
      files?: PromptFileAttachment[];
      skills?: PromptSkillAttachment[];
    },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      body: input,
      signal,
    });
  }
  async listActiveSessions(signal?: AbortSignal): Promise<string[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/session/active", { signal });
    const payload = unwrapData<unknown>(raw);
    if (Array.isArray(payload)) return payload.map(parseActiveSessionEntry);
    // OpenCode v2.4+ returns Record<sessionID, { type: string }> (e.g. {} or { ses_x: { type: "running" } }).
    if (payload && typeof payload === "object") return parseActiveSessionMap(payload as Record<string, unknown>);
    throw new Error("OpenCode /api/session/active returned unexpected response shape.");
  }
  async waitSession(
    sessionID: string,
    opts: { signal?: AbortSignal; refreshIntervalMs?: number } = {},
  ): Promise<void> {
    const refreshMs = opts.refreshIntervalMs ?? 240_000;
    const outerSignal = opts.signal;
    while (!this.closed) {
      // F58: abort always wins, checked before and after each wait attempt.
      if (outerSignal?.aborted) throw abortError(outerSignal);
      const finished = await this.waitSessionAttempt(sessionID, refreshMs, outerSignal);
      if (outerSignal?.aborted) throw abortError(outerSignal);
      if (finished) return;
    }
    throw new Error("OpenCode client closed while waiting for session completion.");
  }
  private async waitSessionAttempt(
    sessionID: string,
    refreshMs: number,
    outerSignal?: AbortSignal,
  ): Promise<boolean> {
    const iterController = new AbortController();
    let timedRefresh = false;
    const onOuterAbort = () => iterController.abort(outerSignal?.reason);
    const onCloseAbort = () => iterController.abort("client-closed");
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
    this.closeAbort.signal.addEventListener("abort", onCloseAbort, { once: true });
    const timer = setTimeout(() => {
      timedRefresh = true;
      iterController.abort("wait-refresh");
    }, refreshMs);

    try {
      await this.requestJson("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, {
        signal: iterController.signal,
        timeoutMs: null,
      });
      return true;
    } catch (err) {
      if (!timedRefresh || outerSignal?.aborted || this.closed) throw err;
      // A16: After A11 schema validation, a valid empty active-sessions array also proves sessionID is finished.
      return await this.isSessionFinished(sessionID, outerSignal);
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
      this.closeAbort.signal.removeEventListener("abort", onCloseAbort);
    }
  }
  private async isSessionFinished(sessionID: string, outerSignal?: AbortSignal): Promise<boolean> {
    if (outerSignal?.aborted) throw abortError(outerSignal);
    const activeSignal = outerSignal ? AbortSignal.any([outerSignal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
    try {
      const active = await this.listActiveSessions(activeSignal);
      // F58: an abort that landed while the active list was in flight must not look like completion.
      if (outerSignal?.aborted) throw abortError(outerSignal);
      return !active.includes(sessionID);
    } catch (err) {
      if (outerSignal?.aborted) throw abortError(outerSignal);
      // proceed with next wait refresh when active list could not be verified
      return false;
    }
  }
  async getSessionContext(sessionID: string, signal?: AbortSignal): Promise<unknown[]> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/context`, {
      signal,
    });
    const list = unwrapData<unknown>(raw);
    // D032: Fail closed on malformed context responses instead of silently returning [] (losing history/evidence).
    if (!Array.isArray(list)) {
      throw new Error(`OpenCode /api/session/${sessionID}/context returned unexpected non-array response.`);
    }
    for (const item of list) {
      if (!item || typeof item !== "object") {
        throw new Error(`OpenCode /api/session/${sessionID}/context returned malformed message entry.`);
      }
    }
    return list;
  }
  async getSessionDiff(sessionID: string, signal?: AbortSignal): Promise<SessionDiffEntry[]> {
    const raw = await this.requestJson<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/diff`, {
      signal,
    });
    const list = unwrapData<unknown>(raw);
    // A12 + B13: Fail closed on malformed diff responses or malformed entries instead of silently dropping edits.
    if (!Array.isArray(list)) {
      throw new Error(`OpenCode /api/session/${sessionID}/diff returned unexpected non-array response.`);
    }
    return list.map((item) => validateDiffEntry(sessionID, item));
  }
  async updateSession(sessionID: string, patch: { archived?: boolean; title?: string }, signal?: AbortSignal): Promise<void> {
    await this.requestJson("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, { body: patch, signal });
  }
  async interruptSession(sessionID: string, signal?: AbortSignal): Promise<{ interrupted: boolean }> {
    const raw = await this.requestJson<Record<string, unknown> | undefined>("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, { signal });
    return { interrupted: raw?.interrupted !== false };
  }
  async replyPermission(sessionID: string, requestID: string, decision: "reject" | "once" | "always", message?: string): Promise<void> {
    await this.requestJson("POST", `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, {
      body: message ? { decision, message } : { decision },
    });
  }
  /**
   * @internal T4 — raw credential entries include secret `value` material.
   * Maestro-internal rotation code only; Control Center must use `toSafeCredentialSummary()` instead.
   */
  async listCredentials(signal?: AbortSignal): Promise<OpenCodeCredentialEntry[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/credential", { signal });
    const list = unwrapData<unknown>(raw);
    return Array.isArray(list) ? list.filter((c): c is OpenCodeCredentialEntry => Boolean(c && typeof c === "object" && typeof (c as Record<string, unknown>).id === "string")) : [];
  }
  async activateCredential(credentialID: string, signal?: AbortSignal): Promise<void> {
    await this.requestJson("POST", `/api/credential/${encodeURIComponent(credentialID)}/activate`, { signal });
  }
  subscribeEvents(listener: (event: OpenCodeEvent) => void): () => void {
    return this.eventHub.subscribe(listener);
  }
  waitEventStreamReady(timeoutMs = 1500, signal?: AbortSignal): Promise<boolean> {
    return this.eventHub.waitReady(timeoutMs, signal);
  }
  close(): void {
    this.closed = true;
    this.eventHub.close();
    this.closeAbort.abort("client-closed");
  }
}
