import type { BatchTaskInput } from "./batch.js";
import { classifyRole } from "./router.js";
import type { RoleId, TaskResult, TaskStatus } from "./types.js";

export type BatchResultItem = TaskResult & { batchItemId: string };
export type BatchResultStatus = "completed" | "partial" | "failed";

/**
 * Single consistent success predicate used across dependency unlocking, failFast, and final batch status (F06 / D043).
 * Silent no-op (`empty`), `needs_input`, `failed`, `timed_out`, `cancelled`, completed coder/designer tasks
 * whose structured verification explicitly failed (`structured.verification.ok === false`), and tasks whose
 * requested outputContract failed (`structured.contract.ok === false`) are all non-success.
 */
export function isBatchTaskSuccess(input: TaskStatus | Pick<TaskResult, "status" | "structured">): boolean {
  if (typeof input === "string") return input === "completed";
  return (
    input.status === "completed" &&
    input.structured?.verification?.ok !== false &&
    input.structured?.contract?.ok !== false
  );
}

export function resolveBatchFallbackRole(item: BatchTaskInput): RoleId {
  if (item.role && item.role !== "auto") return item.role;
  return classifyRole({
    prompt: item.prompt,
    gitDiffScope: item.gitDiffScope,
    contextFiles: item.contextFiles,
    writeScope: item.writeScope,
  }).role;
}

export function createSyntheticBatchResult(
  item: BatchTaskInput & { batchItemId: string },
  taskId: string,
  status: TaskStatus,
  error: string,
): BatchResultItem {
  return {
    batchItemId: item.batchItemId,
    taskId,
    role: resolveBatchFallbackRole(item),
    status,
    modelUsed: item.model ?? "",
    fallbackUsed: false,
    durationMs: 0,
    skillsInjected: [],
    summary: "",
    truncated: false,
    logPath: "",
    toolCount: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0,
    filesChanged: [],
    warnings: [],
    error,
  };
}

export function orderBatchResults(
  tasks: BatchTaskInput[],
  resultsById: Map<string, BatchResultItem>,
): BatchResultItem[] {
  return tasks.map((t, idx) => {
    const id = t.id?.trim() || `task_${idx + 1}`;
    return resultsById.get(id)!;
  });
}

export function computeBatchStatus(orderedResults: BatchResultItem[]): BatchResultStatus {
  const okCount = orderedResults.filter((r) => isBatchTaskSuccess(r)).length;
  return okCount === orderedResults.length ? "completed" : okCount > 0 ? "partial" : "failed";
}
