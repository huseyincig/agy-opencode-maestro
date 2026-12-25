import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { computeSnapshotDelta, DeltaRingBuffer } from "./diff.js";
import type { ControlCenterSnapshot, SnapshotDelta } from "./types.js";

// SSE watcher: <=2 fs.watch handles (150 ms debounce) + 2 s sweep while connected.

export const WATCHER_MAX_CLIENTS = 8;
export const WATCHER_DEBOUNCE_MS = 150;
export const WATCHER_MAX_WAIT_MS = 500;
export const WATCHER_SWEEP_MS = 2000;
export const WATCHER_HEARTBEAT_MS = 15_000;
export const WATCHER_BACKPRESSURE_MS = 20_000;
export const WATCHER_MAX_QUEUED_EVENTS = 300;
export const WATCHER_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

export type SnapshotBuildFn = () => ControlCenterSnapshot | Promise<ControlCenterSnapshot>;

export interface SnapshotWatcherOptions {
  dataDir: string;
  buildFn: SnapshotBuildFn;
  maxClients?: number;
  debounceMs?: number;
  sweepMs?: number;
  heartbeatMs?: number;
  backpressureMs?: number;
  maxQueuedEvents?: number;
  maxQueuedBytes?: number;
  now?: () => number;
}

export interface SseAuthBinding {
  isSessionActive(sessionId: string, opts?: { touch?: boolean }): boolean;
  onSessionEnd?: (sessionId: string, listener: (sessionId: string) => void) => () => void;
}

export interface SseConnectOptions {
  lastEventId?: number | string | null;
  sessionId?: string;
  auth?: SseAuthBinding | null;
}

export type SnapshotWatcherListener = (event: { seq: number; delta: SnapshotDelta }) => void;

interface SseClient {
  res: ServerResponse;
  queue: string[];
  queuedBytes: number;
  lastWriteAt: number;
  blockedSince: number | null;
  backpressureTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  waitingForDrain: boolean;
  sessionId?: string;
  auth?: SseAuthBinding | null;
  unsubscribeSessionEnd: (() => void) | null;
}

export interface SnapshotWatcher {
  handleSseRequest(req: IncomingMessage, res: ServerResponse, opts?: SseConnectOptions): Promise<boolean>;
  handleRequest(req: IncomingMessage, res: ServerResponse, opts?: SseConnectOptions): Promise<boolean>;
  connect(a: ServerResponse | IncomingMessage, b?: ServerResponse | SseConnectOptions, opts?: SseConnectOptions): Promise<boolean>;
  handleConnection(res: ServerResponse, opts?: SseConnectOptions): Promise<boolean>;
  addClient(res: ServerResponse, opts?: SseConnectOptions): Promise<boolean>;
  clientCount(): number;
  getClientCount(): number;
  refresh(): Promise<ControlCenterSnapshot | null>;
  rebuild(): Promise<ControlCenterSnapshot | null>;
  getSnapshot(): ControlCenterSnapshot | null;
  getFreshSnapshot(): Promise<ControlCenterSnapshot | null>;
  currentSnapshot(): ControlCenterSnapshot | null;
  subscribe(listener: SnapshotWatcherListener): () => void;
  close(): Promise<void>;
  stop(): Promise<void>;
  isClosed(): boolean;
}

function parseLastEventId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  if (Array.isArray(value) && value.length > 0) return parseLastEventId(value[0]);
  return null;
}

function stripVolatile(snapshot: ControlCenterSnapshot): unknown {
  const { seq: _seq, asOf: _asOf, resync: _resync, sources, instances, ...rest } = snapshot;
  const { indexAsOf: _i, liveAsOf: _l, leasesAsOf: _a, ...stable } = (sources && typeof sources === "object" ? sources : {}) as Partial<ControlCenterSnapshot["sources"]>;
  const base = instances ? { ...rest, instances: instances.map(({ ageMs: _ageMs, ...inst }) => inst) } : rest;
  return Object.keys(stable).length > 0 ? { ...base, sources: stable } : base;
}

export function createSnapshotWatcher(opts: SnapshotWatcherOptions): SnapshotWatcher {
  if (!opts || typeof opts.dataDir !== "string" || !opts.dataDir.trim()) throw new Error("dataDir is required");
  if (typeof opts.buildFn !== "function") throw new Error("buildFn is required");
  const dataDir = opts.dataDir;
  const maxClients = Math.max(1, Math.trunc(opts.maxClients ?? WATCHER_MAX_CLIENTS));
  const debounceMs = Math.max(0, opts.debounceMs ?? WATCHER_DEBOUNCE_MS);
  const sweepMs = Math.max(1, opts.sweepMs ?? WATCHER_SWEEP_MS);
  const heartbeatMs = Math.max(1, opts.heartbeatMs ?? WATCHER_HEARTBEAT_MS);
  const backpressureMs = Math.max(1, opts.backpressureMs ?? WATCHER_BACKPRESSURE_MS);
  const maxQueuedEvents = Math.max(1, Math.trunc(opts.maxQueuedEvents ?? WATCHER_MAX_QUEUED_EVENTS));
  const maxQueuedBytes = Math.max(1, Math.trunc(opts.maxQueuedBytes ?? WATCHER_MAX_QUEUED_BYTES));
  const now = opts.now ?? (() => Date.now());

  const ring = new DeltaRingBuffer();
  const clients = new Set<SseClient>();
  const listeners = new Set<SnapshotWatcherListener>();
  const handles: fs.FSWatcher[] = [];
  let current: ControlCenterSnapshot | null = null;
  let currentJson = "";
  let seqCounter = 0;
  let closed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let refreshInFlight: Promise<ControlCenterSnapshot | null> | null = null;
  let refreshQueued = false; let dirty = false; let lastRefreshAt = 0;

  const endResponse = (res: ServerResponse): void => {
    try {
      if (typeof (res as ServerResponse & { destroy?: unknown }).destroy === "function") {
        (res as ServerResponse & { destroy: () => void }).destroy();
        return;
      }
    } catch { /* fall through */ }
    try { res.end(); } catch { /* ignore */ }
  };

  const sessionAlive = (client: SseClient): boolean => {
    if (!client.auth || !client.sessionId) return true;
    try { return client.auth.isSessionActive(client.sessionId); } catch { return false; }
  };

  const writeClient = (client: SseClient, text: string): void => {
    if (client.closed) return;
    if (!sessionAlive(client)) { removeClient(client, true); return; }
    const incomingBytes = Buffer.byteLength(text, "utf8");
    if (client.waitingForDrain || client.queue.length > 0) {
      if (client.queue.length + 1 > maxQueuedEvents || client.queuedBytes + incomingBytes > maxQueuedBytes) {
        removeClient(client, true);
        return;
      }
      client.queue.push(text);
      client.queuedBytes += incomingBytes;
      maybeArmBackpressure(client);
      return;
    }
    let ok: boolean | undefined;
    try {
      ok = client.res.write(text);
    } catch {
      removeClient(client, true);
      return;
    }
    client.lastWriteAt = now();
    if (ok === false) {
      client.waitingForDrain = true;
      client.blockedSince = now();
      maybeArmBackpressure(client);
    }
  };

  function maybeArmBackpressure(client: SseClient): void {
    if (client.backpressureTimer || client.closed) return;
    client.backpressureTimer = setTimeout(() => {
      client.backpressureTimer = null;
      if (client.closed) return;
      if (client.queue.length > 0 || client.blockedSince !== null) {
        removeClient(client, true); // 20 s stall: client resyncs on reconnect
      }
    }, backpressureMs);
    if (typeof client.backpressureTimer.unref === "function") client.backpressureTimer.unref();
  }

  function flushClient(client: SseClient): void {
    if (client.closed) return;
    client.waitingForDrain = false;
    while (client.queue.length > 0) {
      if (!sessionAlive(client)) { removeClient(client, true); return; }
      const text = client.queue[0] as string;
      let ok: boolean | undefined;
      try {
        ok = client.res.write(text);
      } catch {
        removeClient(client, true);
        return;
      }
      client.queue.shift();
      client.queuedBytes -= Buffer.byteLength(text, "utf8");
      if (client.queuedBytes < 0) client.queuedBytes = 0;
      client.lastWriteAt = now();
      if (ok === false) {
        client.waitingForDrain = true;
        client.blockedSince = now();
        maybeArmBackpressure(client);
        return;
      }
    }
    client.waitingForDrain = false;
    client.blockedSince = null;
    if (client.backpressureTimer) {
      clearTimeout(client.backpressureTimer);
      client.backpressureTimer = null;
    }
  }

  function removeClient(client: SseClient, endIt: boolean): void {
    if (client.closed) {
      clients.delete(client);
      return;
    }
    client.closed = true;
    client.waitingForDrain = false;
    if (client.unsubscribeSessionEnd) {
      const unsub = client.unsubscribeSessionEnd;
      client.unsubscribeSessionEnd = null;
      try { unsub(); } catch { /* ignore */ }
    }
    if (client.backpressureTimer) clearTimeout(client.backpressureTimer);
    client.backpressureTimer = null;
    client.queue = [];
    client.queuedBytes = 0;
    clients.delete(client);
    if (endIt) endResponse(client.res);
    if (clients.size === 0) {
      if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    }
  }

  const broadcast = (eventName: string, seq: number | null, payload: unknown): void => {
    const data = JSON.stringify(payload);
    const text = seq !== null
      ? `event: ${eventName}\nid: ${seq}\ndata: ${data}\n\n`
      : `event: ${eventName}\ndata: ${data}\n\n`;
    for (const client of [...clients]) writeClient(client, text);
  };

  const ensureTimers = (): void => {
    if (!sweepTimer && clients.size > 0) {
      sweepTimer = setInterval(() => { void refresh(); }, sweepMs);
      if (typeof sweepTimer.unref === "function") sweepTimer.unref();
    }
    if (!heartbeatTimer && clients.size > 0) {
      heartbeatTimer = setInterval(() => {
        const t = now();
        void t;
        for (const client of [...clients]) writeClient(client, ": ping\n\n");
      }, heartbeatMs);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
    }
  };

  async function refreshOnce(): Promise<ControlCenterSnapshot | null> {
    if (closed) return current; ensureWatches(); dirty = false;
    let built: ControlCenterSnapshot;
    try {
      built = await opts.buildFn();
    } catch {
      return current;
    }
    if (!built || typeof built !== "object") return current; lastRefreshAt = now();
    if (!current) {
      seqCounter = Math.max(seqCounter, built.seq && built.seq > 0 ? built.seq : seqCounter + 1);
      current = { ...built, seq: seqCounter };
      currentJson = JSON.stringify(stripVolatile(current));
      ring.reset(seqCounter);
      if (clients.size > 0) broadcast("snapshot", current.seq, current);
      return current;
    }
    const nextVolatile = JSON.stringify(stripVolatile(built));
    if (nextVolatile === currentJson) return current;
    const prev = current;
    const prevSeq = prev.seq;
    seqCounter = Math.max(seqCounter, prevSeq) + 1;
    if (built.seq > seqCounter) seqCounter = built.seq;
    const next: ControlCenterSnapshot = { ...built, seq: seqCounter };
    current = next;
    currentJson = nextVolatile;
    const delta = computeSnapshotDelta(prev, next);
    const emitted: SnapshotDelta = { ...delta, seq: seqCounter, prevSeq };
    ring.push(emitted);
    broadcast("delta", emitted.seq, emitted);
    for (const listener of [...listeners]) {
      try { listener({ seq: emitted.seq, delta: emitted }); } catch { /* ignore */ }
    }
    return current;
  }

  async function refresh(): Promise<ControlCenterSnapshot | null> {
    if (closed) return current;
    if (refreshInFlight) {
      refreshQueued = true;
      return refreshInFlight;
    }
    const run = (async (): Promise<ControlCenterSnapshot | null> => {
      let result = await refreshOnce();
      while (refreshQueued && !closed) {
        refreshQueued = false;
        result = await refreshOnce();
      }
      return result;
    })();
    refreshInFlight = run;
    try {
      return await run;
    } finally {
      if (refreshInFlight === run) refreshInFlight = null;
    }
  }

  const scheduleRefresh = (): void => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
      void refresh();
    }, debounceMs);
    if (typeof debounceTimer.unref === "function") debounceTimer.unref();
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
        void refresh();
      }, WATCHER_MAX_WAIT_MS);
      if (typeof maxWaitTimer.unref === "function") maxWaitTimer.unref();
    }
  };

  const dirsWatched = { runs: false, locks: false, batches: false };
  const watchDir = (dir: string): boolean => {
    try {
      const handle = fs.watch(dir, { persistent: false }, onFsEvent);
      handle.on("error", () => { /* sweep remains authoritative */ });
      handles.push(handle); return true;
    } catch { return false; }
  };
  const onFsEvent = (_eventType: string, filename: string | Buffer | null): void => {
    if (closed) return;
    const name = filename ? String(filename) : "";
    if (name.endsWith(".tmp") || name.includes(".tmp.") || name.endsWith(".lock")) return;
    if (name === "batches" && !dirsWatched.batches) dirsWatched.batches = watchDir(path.join(dataDir, "runs", "batches"));
    dirty = true; scheduleRefresh();
  };
  const ensureWatches = (): void => {
    if (!dirsWatched.runs) dirsWatched.runs = watchDir(path.join(dataDir, "runs"));
    if (!dirsWatched.locks) dirsWatched.locks = watchDir(path.join(dataDir, "locks"));
    if (!dirsWatched.batches) dirsWatched.batches = watchDir(path.join(dataDir, "runs", "batches"));
  };
  ensureWatches();

  const setSseHeaders = (res: ServerResponse): void => {
    try { res.statusCode = 200; } catch { /* ignore */ }
    const headers: [string, string][] = [
      ["Content-Type", "text/event-stream; charset=utf-8"],
      ["Cache-Control", "no-store"],
      ["Connection", "keep-alive"],
      ["X-Accel-Buffering", "no"],
    ];
    for (const [key, value] of headers) {
      try {
        if (typeof res.setHeader === "function") res.setHeader(key, value);
      } catch { /* ignore */ }
    }
    try {
      if (typeof (res as ServerResponse & { flushHeaders?: unknown }).flushHeaders === "function") {
        (res as ServerResponse & { flushHeaders: () => void }).flushHeaders();
      }
    } catch { /* ignore */ }
  };

  const handleConnection = async (res: ServerResponse, o: SseConnectOptions = {}): Promise<boolean> => {
    if (closed) return false;
    if (clients.size >= maxClients) return false; // caller responds 429 rate_limited
    if (!current) await refresh();
    if (closed || clients.size >= maxClients) return false;
    if (!current) {
      const body = JSON.stringify({ error: { code: "source_unavailable", message: "Snapshot is not ready", retryable: true } });
      try {
        res.statusCode = 503;
        if (typeof res.setHeader === "function") { res.setHeader("Content-Type", "application/json; charset=utf-8"); res.setHeader("Cache-Control", "no-store"); res.setHeader("Retry-After", "2"); }
      } catch { /* best effort */ }
      try { res.end(body); } catch { /* ignore */ }
      return true;
    }
    setSseHeaders(res);
    const client: SseClient = {
      res,
      queue: [],
      queuedBytes: 0,
      lastWriteAt: now(),
      blockedSince: null,
      backpressureTimer: null,
      closed: false,
      waitingForDrain: false,
      sessionId: o.sessionId,
      auth: o.auth ?? null,
      unsubscribeSessionEnd: null,
    };
    clients.add(client);
    if (o.auth && o.sessionId && typeof o.auth.onSessionEnd === "function") {
      try { client.unsubscribeSessionEnd = o.auth.onSessionEnd(o.sessionId, () => removeClient(client, true)); }
      catch { client.unsubscribeSessionEnd = null; }
    }
    const onClose = (): void => removeClient(client, false);
    try {
      if (typeof res.on === "function") {
        res.on("close", onClose);
        res.on("error", onClose);
        res.on("drain", () => flushClient(client));
      }
    } catch { /* fake responses may lack emitter APIs */ }
    ensureTimers();
    writeClient(client, "retry: 2000\n\n");
    const lastEventId = parseLastEventId(o.lastEventId ?? null);
    const snapshot = current;
    if (lastEventId !== null) {
      const replay = ring.replay(lastEventId);
      if (!replay.resyncRequired) {
        for (const delta of replay.deltas) {
          writeClient(client, `event: delta\nid: ${delta.seq}\ndata: ${JSON.stringify(delta)}\n\n`);
        }
      } else {
        writeClient(client, `event: snapshot\nid: ${snapshot.seq}\ndata: ${JSON.stringify({ ...snapshot, resync: true })}\n\n`);
      }
    } else {
      writeClient(client, `event: snapshot\nid: ${snapshot.seq}\ndata: ${JSON.stringify({ ...snapshot, resync: true })}\n\n`);
    }
    return true;
  };

  const handleSseRequest = async (req: IncomingMessage, res: ServerResponse, opts?: SseConnectOptions): Promise<boolean> => {
    const header = req?.headers?.["last-event-id"];
    const decorated = req as unknown as Record<string, unknown>;
    const session = (decorated.controlCenterSession ?? decorated.session) as { sessionId?: string } | undefined;
    const sessionId = opts?.sessionId ?? (typeof decorated.controlCenterSessionId === "string" ? decorated.controlCenterSessionId : undefined) ?? session?.sessionId;
    const auth = opts?.auth ?? (decorated.controlCenterAuth as SseAuthBinding | undefined) ?? (decorated.auth as SseAuthBinding | undefined);
    return handleConnection(res, { lastEventId: opts?.lastEventId ?? parseLastEventId(header), sessionId, auth: auth ?? null });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    const seq = current?.seq ?? seqCounter;
    try {
      broadcast("shutdown", seq, { seq, asOf: now(), shutdown: true });
    } catch { /* ignore */ }
    if (debounceTimer) clearTimeout(debounceTimer);
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    debounceTimer = null;
    maxWaitTimer = null;
    if (sweepTimer) clearInterval(sweepTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    sweepTimer = null;
    heartbeatTimer = null;
    for (const handle of handles.splice(0)) {
      try { handle.close(); } catch { /* ignore */ }
    }
    for (const client of [...clients]) removeClient(client, true);
    listeners.clear();
    ring.clear();
  };

  const getFreshSnapshot = async (): Promise<ControlCenterSnapshot | null> => {
    if (!closed && (!current || dirty || now() - lastRefreshAt >= sweepMs)) await refresh();
    return current;
  };
  const connect = async (a: ServerResponse | IncomingMessage, b?: ServerResponse | SseConnectOptions, opts?: SseConnectOptions): Promise<boolean> =>
    a && typeof a === "object" && "headers" in a ? handleSseRequest(a as IncomingMessage, b as ServerResponse, opts)
      : handleConnection(a as ServerResponse, { ...((b as SseConnectOptions | undefined) ?? {}), ...(opts ?? {}) });
  return {
    handleSseRequest,
    handleRequest: handleSseRequest,
    connect,
    handleConnection,
    addClient: handleConnection,
    clientCount: () => clients.size,
    getClientCount: () => clients.size,
    refresh,
    rebuild: refresh,
    getSnapshot: () => current,
    getFreshSnapshot,
    currentSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close,
    stop: close,
    isClosed: () => closed,
  };
}
