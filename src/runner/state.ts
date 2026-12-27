import crypto from "node:crypto";
import { LiveStatusWriter, type LiveRuntimeSnapshot } from "../live-status.js";
import { FileOwnershipLockManager } from "../locks.js";
import type { ModelCatalogService, ProviderCooldownTracker } from "../models.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { OpenCodeGoQuotaRotator } from "../opencode/go-quota.js";
import type { RunLogStore } from "../run-log.js";
import { AsyncSemaphore } from "./admission.js";
import { CollaborationStore } from "./collaboration.js";
import type { RunnerState } from "./types.js";

/** Bounded live runtime snapshot (G06) sourced from the global semaphore and cooldown tracker. */
export function buildLiveRuntimeSnapshot(state: RunnerState): LiveRuntimeSnapshot {
  const stats = typeof state.semaphore.stats === "function"
    ? state.semaphore.stats()
    : { active: 0, limit: 0, waiting: 0 };
  const activeCooldowns = typeof state.cooldowns.snapshot === "function" ? state.cooldowns.snapshot() : [];
  return {
    globalSlots: {
      active: Math.max(0, Math.trunc(stats.active) || 0),
      limit: Math.max(0, Math.trunc(stats.limit) || 0),
      waiting: Math.max(0, Math.trunc(stats.waiting) || 0),
    },
    activeCooldowns: activeCooldowns.slice(0, 20).map((entry) => ({
      scope: entry.scope,
      key: String(entry.key).slice(0, 128),
      untilMs: Math.trunc(entry.untilMs),
    })),
  };
}

export function createRunnerState(opts: {
  dataDir: string;
  pluginRoot?: string;
  getClient: () => Promise<OpenCodeClient>;
  models: ModelCatalogService;
  cooldowns: ProviderCooldownTracker;
  goQuotaRotator?: OpenCodeGoQuotaRotator;
  runLogs: RunLogStore;
}): { state: RunnerState; collaboration: CollaborationStore } {
  const instanceId = crypto.randomUUID();
  const collaboration = new CollaborationStore(opts.dataDir, instanceId);
  const state: RunnerState = {
    instanceId,
    dataDir: opts.dataDir,
    pluginRoot: opts.pluginRoot,
    getClient: opts.getClient,
    models: opts.models,
    cooldowns: opts.cooldowns,
    goQuotaRotator: opts.goQuotaRotator ?? new OpenCodeGoQuotaRotator({ dataDir: opts.dataDir }),
    runLogs: opts.runLogs,
    liveStatus: new LiveStatusWriter(opts.dataDir, instanceId),
    semaphore: new AsyncSemaphore(5),
    workspaceSemaphores: new Map(),
    modelSemaphores: new Map(),
    fileLocks: new FileOwnershipLockManager(),
    inflightInterrupts: new Map(),
    resumingTasks: new Set(),
    integratingTasks: new Set(),
    tasks: new Map(),
    collaboration,
    hydratedInFlightSessions: [],
    reconcilePromise: null,
    maxRetainedTasks: 100,
  };
  state.liveStatus.setRuntimeProvider(() => buildLiveRuntimeSnapshot(state));
  return { state, collaboration };
}
