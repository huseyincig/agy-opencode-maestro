// Coalescing and throttling helpers for live UI refreshes. Keeps concurrent
// refetches single-flight and turns SSE-driven bursts into one trailing run.

export function createInFlightCoalescer<T>(run: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return () => {
    if (inFlight !== null) return inFlight;
    const promise = (async () => run())();
    inFlight = promise;
    const clear = (): void => {
      if (inFlight === promise) inFlight = null;
    };
    promise.then(clear, clear);
    return promise;
  };
}

export interface ThrottledRefresh {
  trigger: () => void;
  reset: () => void;
  dispose: () => void;
}

export interface ThrottledRefreshOptions {
  minIntervalMs: number;
  run: () => Promise<void> | void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export function createThrottledRefresh(options: ThrottledRefreshOptions): ThrottledRefresh {
  const minIntervalMs = Math.max(0, Math.floor(options.minIntervalMs));
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  let lastRunAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let pending = false;
  let disposed = false;
  let generation = 0;

  const execute = async (): Promise<void> => {
    if (disposed || running) return;
    const runGeneration = generation;
    running = true;
    pending = false;
    lastRunAt = now();
    try {
      await options.run();
    } catch {
      // The caller owns error reporting; a failed run must not wedge the scheduler.
    } finally {
      if (runGeneration !== generation) return;
      running = false;
      if (pending && !disposed) schedule();
    }
  };

  const schedule = (): void => {
    if (disposed) return;
    if (running) {
      pending = true;
      return;
    }
    if (timer !== null) return;
    const elapsed = now() - lastRunAt;
    if (elapsed >= minIntervalMs) {
      void execute();
      return;
    }
    const delay = Math.max(0, minIntervalMs - elapsed);
    timer = setTimer(() => {
      timer = null;
      if (!disposed) void execute();
    }, delay);
  };

  return {
    trigger: schedule,
    reset: () => {
      generation++;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      running = false;
      pending = false;
      lastRunAt = Number.NEGATIVE_INFINITY;
    },
    dispose: () => {
      disposed = true;
      generation++;
      pending = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
  };
}
