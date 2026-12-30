// Typed fetch wrapper (CSRF header + ApiErrorEnvelope parsing) and an
// EventSource client with exponential backoff and resync handling.

export type ConnectionState = "live" | "reconnecting" | "stale" | "offline";

export interface ApiErrorEnvelope {
  error:
    | string
    | {
        code?: string;
        message?: string;
        retryable?: boolean;
      };
  code?: string;
  message?: string;
  retryable?: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(status: number, message: string, code?: string, retryable = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code !== undefined) this.code = code;
    this.retryable = retryable;
  }
}

export interface FetchOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

let csrfTokenMemory: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfTokenMemory = token !== null && token.trim().length > 0 ? token : null;
}

export function clearCsrfToken(): void {
  csrfTokenMemory = null;
}

export function getCsrfToken(): string | null {
  return csrfTokenMemory;
}

function parseErrorEnvelope(payload: unknown, status: number): ApiError {
  if (payload !== null && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    const nested = record.error !== null && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : null;
    const message =
      (nested !== null && typeof nested.message === "string" && nested.message ? nested.message : null)
      ?? (typeof record.error === "string" && record.error ? record.error : null)
      ?? (typeof record.message === "string" && record.message ? record.message : null)
      ?? `Request failed (${status})`;
    const code =
      (nested !== null && typeof nested.code === "string" ? nested.code : null)
      ?? (typeof record.code === "string" ? record.code : undefined);
    const retryable = nested?.retryable === true || record.retryable === true;
    return new ApiError(status, message, code, retryable);
  }
  return new ApiError(status, `Request failed (${status})`);
}
export { parseErrorEnvelope };

/** JSON fetch against a same-origin /api path. Throws ApiError on failure. */
export async function apiFetch<T>(path: string, options?: FetchOptions): Promise<T> {
  const csrf = getCsrfToken();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options?.body !== undefined) headers["Content-Type"] = "application/json";
  if (csrf !== null) headers["X-Maestro-CSRF"] = csrf;
  const response = await fetch(path, {
    method: options?.method ?? "GET",
    headers,
    credentials: "same-origin",
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options?.signal,
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = null;
    }
  }
  if (!response.ok) throw parseErrorEnvelope(payload, response.status);
  return payload as T;
}

/** Fetch the CSRF token for the cookie session (lost on reload, may rotate on server restart). */
export async function hydrateCsrfToken(): Promise<string | null> {
  const response = await fetch("/api/auth/csrf", {
    method: "POST",
    headers: { Accept: "application/json", "X-Maestro-CSRF": "1" },
    credentials: "same-origin",
  });
  const payload = (await response.json().catch(() => null)) as { csrfToken?: unknown } | null;
  if (!response.ok) {
    if (response.status === 401) clearCsrfToken();
    throw parseErrorEnvelope(payload, response.status);
  }
  const token = payload?.csrfToken;
  if (typeof token !== "string" || token.trim().length === 0) return null;
  setCsrfToken(token);
  return token;
}

/**
 * DELETE the session (real CSRF token) and clear the in-memory token. A stale
 * token is refreshed once; network errors and an already-ended session are ignored.
 */
export async function logoutSession(): Promise<void> {
  const send = (): Promise<Response | null> => {
    const csrf = getCsrfToken();
    return fetch("/api/auth/session", {
      method: "DELETE",
      headers: csrf !== null ? { "X-Maestro-CSRF": csrf } : {},
      credentials: "same-origin",
    }).catch(() => null);
  };
  try {
    let response = await send();
    if (response?.status === 403) {
      await hydrateCsrfToken().catch((err: unknown) => {
        if (err instanceof ApiError && err.status !== 401) throw err;
      });
      response = await send();
    }
    if (response !== null && !response.ok && response.status !== 401) {
      throw new ApiError(response.status, `Logout failed (${response.status})`);
    }
  } finally {
    clearCsrfToken();
  }
}

export interface StreamHandlers {
  onDelta: (data: unknown, seq: number | null) => void;
  onResync: () => void;
  onStateChange: (state: ConnectionState) => void;
  onAuthExpired?: () => void;
}

export interface StreamHandle {
  disconnect: () => void;
  reconnect: () => void;
}

const BACKOFF_START_MS = 500;
const BACKOFF_MAX_MS = 15000;

function seqFromEvent(event: MessageEvent): number | null {
  const id = (event as MessageEvent & { lastEventId?: string }).lastEventId;
  if (typeof id === "string" && id.length > 0) {
    const parsed = Number.parseInt(id, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Subscribe to GET /api/events (SSE). Reconnects with exponential backoff;
 * a server "resync" event resets local sequence tracking via onResync.
 */
export function connectEventStream(url: string, handlers: StreamHandlers): StreamHandle {
  let source: EventSource | null = null;
  let closed = false;
  let backoffMs = BACKOFF_START_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const open = (): void => {
    if (closed || typeof EventSource === "undefined") {
      handlers.onStateChange("offline");
      return;
    }
    try {
      source = new EventSource(url);
    } catch {
      handlers.onStateChange("offline");
      schedule();
      return;
    }
    handlers.onStateChange("reconnecting");

    source.onopen = () => {
      backoffMs = BACKOFF_START_MS;
      handlers.onStateChange("live");
    };
    const handlePayloadEvent = (event: Event): void => {
      const message = event as MessageEvent;
      let data: unknown = null;
      try {
        data = typeof message.data === "string" && message.data.length > 0 ? JSON.parse(message.data) : null;
      } catch {
        data = null;
      }
      handlers.onDelta(data, seqFromEvent(message));
    };
    source.addEventListener("snapshot", handlePayloadEvent);
    source.addEventListener("delta", handlePayloadEvent);
    source.addEventListener("resync", () => {
      backoffMs = BACKOFF_START_MS;
      handlers.onResync();
    });
    source.addEventListener("shutdown", () => {
      closed = true;
      clearTimer();
      source?.close();
      source = null;
      handlers.onStateChange("offline");
    });
    source.onerror = () => {
      source?.close();
      source = null;
      if (closed) return;
      handlers.onStateChange("reconnecting");
      void probeSessionAfterError();
    };
  };

  const probeSessionAfterError = async (): Promise<void> => {
    if (closed) return;
    try {
      await apiFetch<unknown>("/api/capabilities");
    } catch (err) {
      if (closed) return;
      if (err instanceof ApiError && err.status === 401) {
        closed = true;
        clearTimer();
        handlers.onStateChange("offline");
        handlers.onAuthExpired?.();
        return;
      }
    }
    if (!closed) schedule();
  };

  const schedule = (): void => {
    if (closed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!closed) open();
      backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2);
    }, backoffMs);
  };

  open();

  return {
    disconnect: () => {
      closed = true;
      clearTimer();
      source?.close();
      source = null;
    },
    reconnect: () => {
      source?.close();
      source = null;
      clearTimer();
      if (!closed) open();
    },
  };
}
