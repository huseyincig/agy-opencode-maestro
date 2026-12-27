import crypto from "node:crypto";
import type { PersistedLineageFields, SessionRotationReason } from "../run-log-lock.js";
import type { ManagedTask } from "./types.js";

export type { PersistedLineageFields, SessionRotationReason } from "../run-log-lock.js";

export const MAX_LINEAGE_IDS = 20;
export const MAX_PREVIOUS_SESSION_IDS = 10;
const ROTATION_REASONS = new Set<string>(["policy_or_model_drift", "context_saturated", "session_unarchive_failed", "session_unavailable", "worktree_removed"]);

export function generateBatchId(startedAt: number = Date.now()): string {
  return `bat_${Math.trunc(startedAt).toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

export function boundLineageIds(values: string[] | undefined, max: number = MAX_LINEAGE_IDS): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id.slice(0, 128));
    if (ids.length >= max) break;
  }
  return ids.length > 0 ? ids : undefined;
}

export interface LineageSource {
  batchId?: string;
  batchItemId?: string;
  batchWave?: number;
  dependsOnTaskIds?: string[];
  handoffFromTaskIds?: string[];
  dependencyWaitMs?: number;
}

type LineageTarget = PersistedLineageFields & { dependencyWaitMs?: number };

/** Copies bounded lineage fields from a source (task input / prior record) onto a target. */
export function captureLineage(target: LineageTarget, source: LineageSource): LineageTarget {
  if (source.batchId) target.batchId = source.batchId.slice(0, 64);
  if (source.batchItemId) target.batchItemId = source.batchItemId.slice(0, 64);
  if (typeof source.batchWave === "number" && Number.isFinite(source.batchWave) && source.batchWave >= 0) {
    target.batchWave = Math.trunc(source.batchWave);
  }
  const dependsOnTaskIds = boundLineageIds(source.dependsOnTaskIds, MAX_LINEAGE_IDS);
  if (dependsOnTaskIds) target.dependsOnTaskIds = dependsOnTaskIds;
  const handoffFromTaskIds = boundLineageIds(source.handoffFromTaskIds, MAX_LINEAGE_IDS);
  if (handoffFromTaskIds) target.handoffFromTaskIds = handoffFromTaskIds;
  if (typeof source.dependencyWaitMs === "number" && Number.isFinite(source.dependencyWaitMs) && source.dependencyWaitMs >= 0) {
    target.dependencyWaitMs = Math.trunc(source.dependencyWaitMs);
  }
  return target;
}

export function pickLineageFields(source: Partial<PersistedLineageFields> | undefined): PersistedLineageFields {
  if (!source) return {};
  const target: PersistedLineageFields = {};
  captureLineage(target, source);
  const previousSessionIds = boundLineageIds(source.previousSessionIds, MAX_PREVIOUS_SESSION_IDS);
  if (previousSessionIds) target.previousSessionIds = previousSessionIds;
  if (source.rotationReason && ROTATION_REASONS.has(source.rotationReason)) target.rotationReason = source.rotationReason;
  return target;
}

/**
 * Appends a prior session id before it is overwritten during rotation.
 * Deduplicated, rotation-ordered, capped at MAX_PREVIOUS_SESSION_IDS.
 */
export function appendPreviousSession(
  target: { previousSessionIds?: string[]; rotationReason?: SessionRotationReason },
  sessionId: string | undefined,
  rotationReason?: SessionRotationReason,
): void {
  if (rotationReason && ROTATION_REASONS.has(rotationReason)) target.rotationReason = rotationReason;
  const id = sessionId?.trim();
  if (!id) return;
  const existing = target.previousSessionIds ?? [];
  const next = existing.includes(id) ? [...existing] : [...existing, id.slice(0, 128)];
  target.previousSessionIds = next.slice(-MAX_PREVIOUS_SESSION_IDS);
}

/** ManagedTask convenience wrapper used by session rotation. */
export function appendPreviousSessionToTask(task: ManagedTask, sessionId: string | undefined, rotationReason?: SessionRotationReason): void {
  appendPreviousSession(task, sessionId, rotationReason);
}
