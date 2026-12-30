export interface OpenCodeEvent {
  type: string;
  sessionID?: string;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

/** OpenCode v2.7.0 SSE event types AOM consumes; sent as the server-side `types` filter. */
export const AOM_SSE_EVENT_TYPES: readonly string[] = [
  "permission.asked", "form.created",
  "session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended",
  "session.text.started", "session.text.delta", "session.text.ended",
  "session.compaction.started", "session.compaction.delta", "session.compaction.ended", "session.compaction.failed",
  "experimental.job.updated", "session.skill.activated", "session.retry.scheduled",
  "session.tool.input.started", "session.tool.input.delta", "session.tool.input.ended",
  "session.tool.called", "session.tool.durable", "session.tool.progress", "session.tool.success", "session.tool.failed",
  "session.step.started", "session.step.first-token", "session.step.streamed", "session.step.ended",
  "session.usage.updated",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle",
  "model.updated", "provider.updated",
];

const INITIAL_BACKOFF_MS = 200;
const MAX_BACKOFF_MS = 5_000;
const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024; // S4: 4 MiB headroom for v2.6.7 1 MiB tools.shell outputs + envelope
const FRAME_SEPARATOR = /\r?\n\r?\n/;

/**
 * A14: Abort-aware sleep that ALWAYS removes its AbortSignal listener on normal completion and abort.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SseEventHub {
  private readonly listeners = new Set<(event: OpenCodeEvent) => void>();
  private readonly getUrl: () => string;
  private readonly getHeaders: () => Record<string, string>;
  private readonly eventTypes: readonly string[];
  private typeFilterDisabled = false;
  private sseAbort: AbortController | null = null;
  private sseGeneration = 0;
  private closed = false;
  private connected = false;
  private readonly readyWaiters = new Set<(ok: boolean) => void>();

  constructor(opts: { getUrl: () => string; getHeaders: () => Record<string, string>; eventTypes?: readonly string[] }) {
    this.getUrl = opts.getUrl;
    this.getHeaders = opts.getHeaders;
    this.eventTypes = opts.eventTypes ?? [];
  }

  private markConnected(): void {
    this.connected = true;
    for (const resolve of Array.from(this.readyWaiters)) {
      this.readyWaiters.delete(resolve);
      resolve(true);
    }
  }

  /**
   * D035: Bounded, abortable wait until the shared SSE stream has completed HTTP handshake.
   */
  async waitReady(timeoutMs = 1500, signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return false;
    if (this.connected) return true;
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.readyWaiters.delete(onReady);
        resolve(ok);
      };
      const onReady = (ok: boolean) => done(ok);
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(this.connected && !this.closed), Math.max(50, timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.readyWaiters.add(onReady);
    });
  }

  subscribe(listener: (event: OpenCodeEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.sseAbort && !this.closed) {
      this.startLoop();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.sseAbort) {
        this.sseGeneration++;
        this.connected = false;
        this.sseAbort.abort();
        this.sseAbort = null;
      }
    };
  }

  close(): void {
    this.closed = true;
    this.connected = false;
    this.sseGeneration++;
    this.listeners.clear();
    for (const resolve of Array.from(this.readyWaiters)) {
      this.readyWaiters.delete(resolve);
      resolve(false);
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
  }

  private isGenActive(gen: number, hubAbort: AbortController): boolean {
    return this.sseGeneration === gen && !hubAbort.signal.aborted && !this.closed && this.listeners.size > 0;
  }

  private startLoop(): void {
    const gen = ++this.sseGeneration;
    const hubAbort = new AbortController();
    this.sseAbort = hubAbort;
    void this.runLoop(gen, hubAbort);
  }

  private async runLoop(gen: number, hubAbort: AbortController): Promise<void> {
    let backoffMs = INITIAL_BACKOFF_MS;
    while (this.isGenActive(gen, hubAbort)) {
      const connectedAt = Date.now();
      const attempt = { receivedValidFrame: false };
      try {
        const opened = await this.openStream(gen, hubAbort);
        if (opened === "stale") break;
        await this.consumeStream(opened.reader, gen, hubAbort, attempt);
      } catch {
        // Handled uniformly by backoff below
      } finally {
        if (this.sseGeneration === gen) this.connected = false;
      }
      if (!this.isGenActive(gen, hubAbort)) break;
      // A13: Apply backoff on unexpected EOF as well as thrown errors; only reset backoff after healthy sustained stream.
      if (attempt.receivedValidFrame && Date.now() - connectedAt >= 2_000) {
        backoffMs = INITIAL_BACKOFF_MS;
      }
      await abortableSleep(backoffMs, hubAbort.signal);
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    }
    if (this.sseGeneration === gen && this.sseAbort === hubAbort) {
      this.sseAbort = null;
    }
  }

  private fetchStream(url: string, hubAbort: AbortController): Promise<Response> {
    return fetch(url, {
      method: "GET",
      headers: {
        ...this.getHeaders(),
        accept: "text/event-stream",
      },
      signal: hubAbort.signal,
    });
  }

  private filteredUrl(): string {
    const url = new URL(this.getUrl());
    for (const type of this.eventTypes) url.searchParams.append("types", type);
    return url.toString();
  }

  private async openStream(
    gen: number,
    hubAbort: AbortController,
  ): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array> } | "stale"> {
    const filtered = !this.typeFilterDisabled && this.eventTypes.length > 0;
    let res = await this.fetchStream(filtered ? this.filteredUrl() : this.getUrl(), hubAbort);
    // Older servers reject `types` or unknown enum values: drop the filter for this hub and retry without backoff.
    if (filtered && (res.status === 400 || res.status === 422) && this.isGenActive(gen, hubAbort)) {
      await res.body?.cancel().catch(() => undefined);
      this.typeFilterDisabled = true;
      res = await this.fetchStream(this.getUrl(), hubAbort);
    }
    if (!this.isGenActive(gen, hubAbort)) {
      await res.body?.cancel().catch(() => undefined);
      return "stale";
    }
    if (!res.ok || !res.body) {
      // F11: release an unused non-OK response body before throwing/retrying.
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`SSE HTTP ${res.status}`);
    }
    this.markConnected();
    return { reader: res.body.getReader() };
  }

  private async consumeStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    gen: number,
    hubAbort: AbortController,
    attempt: { receivedValidFrame: boolean },
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    while (this.isGenActive(gen, hubAbort)) {
      const { value, done } = await reader.read();
      // D036: Re-check generation/closed/abort AFTER awaiting read() so stale frames never leak to new subscribers.
      if (!this.isGenActive(gen, hubAbort)) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // F48: parse complete \n\n frames first so a large chunk full of valid frames is
      // dispatched, then apply the size cap only to the incomplete residual buffer.
      const frames = buffer.split(FRAME_SEPARATOR);
      buffer = frames.pop() ?? "";
      attempt.receivedValidFrame = this.dispatchFrames(frames, gen, hubAbort, attempt.receivedValidFrame);
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`SSE frame buffer exceeded ${MAX_SSE_BUFFER_CHARS} chars (>4 MiB) limit`);
      }
    }
    // D036: Only flush trailing bytes if this stream generation is still active.
    if (this.isGenActive(gen, hubAbort)) {
      // Always drain the decoder, then flush any pending buffer even when the tail is empty:
      // a final frame at EOF without a trailing blank line must not be dropped.
      const tail = decoder.decode();
      if (tail) buffer += tail;
      if (buffer.trim().length > 0 && buffer.length <= MAX_SSE_BUFFER_CHARS) {
        attempt.receivedValidFrame = this.dispatchFrames(buffer.split(FRAME_SEPARATOR), gen, hubAbort, attempt.receivedValidFrame);
      }
    }
  }

  private dispatchFrames(
    frames: string[],
    gen: number,
    hubAbort: AbortController,
    alreadyReceived: boolean,
  ): boolean {
    let received = alreadyReceived;
    for (const frame of frames) {
      if (!this.isGenActive(gen, hubAbort)) break;
      // N49: Enforce the 4 MiB per-frame cap even when the final chunk completes an oversized frame.
      if (frame.length > MAX_SSE_BUFFER_CHARS) continue;
      if (this.dispatchFrame(frame)) received = true;
    }
    return received;
  }

  private parseFrame(frame: string): OpenCodeEvent | null {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n").trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as OpenCodeEvent;
      return parsed && typeof parsed.type === "string" ? parsed : null;
    } catch {
      // ignore non-JSON heartbeat frames
      return null;
    }
  }

  private dispatchFrame(frame: string): boolean {
    const event = this.parseFrame(frame);
    if (!event) return false;
    this.emitEvent(event);
    return true;
  }

  private emitEvent(event: OpenCodeEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // isolate listener failures
      }
    }
  }
}
