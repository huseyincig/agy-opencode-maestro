import { loadEffectiveConfig } from "../config.js";
import { isPathInsideDir } from "../security.js";
import { assignBatchItemIds } from "../runner/async-batch-manifest.js";
import { MAX_ASYNC_DEPENDENCIES } from "../runner/dependencies.js";
import { normalizeWorkspaceRoot } from "../runner/handoff.js";
import type { TaskRunner } from "../runner.js";
import type { TaskInput } from "../runner/types.js";

export type StartTaskItem = TaskInput & { dependsOn?: string[] };
export interface StartTaskDagPlan {
  launchOrder: number[]; localDepIndices: number[][]; itemIds: string[];
  /** Set only for nodes with local dependencies. */
  dependencyWaitTimeoutMs: Array<number | undefined>;
}

const DEFAULT_TASK_TIMEOUT_MS = 1_800_000, MAX_DEPENDENCY_WAIT_MS = 6 * DEFAULT_TASK_TIMEOUT_MS;

/** An explicit timeoutMs bounds external wait plus execution; otherwise each gets its own default. */
function upstreamCost({ timeoutMs, dependsOnTaskIds }: StartTaskItem): number {
  return timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS * (dependsOnTaskIds?.length ? 2 : 1);
}

/** Longest chain of upstream timeouts in front of each node. */
function dependencyWaitBudgets(tasks: ReadonlyArray<StartTaskItem>, deps: number[][], order: number[]): Array<number | undefined> {
  const chain: number[] = tasks.map(() => 0);
  for (const idx of order) {
    chain[idx] = Math.max(0, ...deps[idx]!.map((dep) => chain[dep]! + upstreamCost(tasks[dep]!)));
  }
  return chain.map((ms, idx) => deps[idx]!.length === 0
    ? undefined
    : Math.min(MAX_DEPENDENCY_WAIT_MS, Math.max(DEFAULT_TASK_TIMEOUT_MS, ms)));
}

function indexDeclaredIds(tasks: ReadonlyArray<StartTaskItem>): Map<string, number> {
  const declared = new Map<string, number>();
  tasks.forEach((task, idx) => {
    if (task.id === undefined) return;
    const id = typeof task.id === "string" ? task.id.trim() : "";
    if (!id) throw new Error(`Task ${idx + 1}: id must be a non-empty string.`);
    if (id.length > 64 || /[\u0000-\u001f\u007f]/.test(id)) {
      throw new Error(`Task ${idx + 1}: invalid id (max 64 chars, no control characters).`);
    }
    if (declared.has(id)) throw new Error(`Duplicate task id: "${id}".`);
    declared.set(id, idx);
  });
  return declared;
}

/** Every unlaunched node has an unlaunched dependency, so following them must revisit one. */
function describeCycle(deps: number[][], launched: ReadonlySet<number>, itemIds: string[]): string {
  const path: number[] = [];
  let node = deps.findIndex((_, idx) => !launched.has(idx));
  while (!path.includes(node)) {
    path.push(node);
    node = deps[node]!.find((dep) => !launched.has(dep))!;
  }
  return [...path.slice(path.indexOf(node)), node].map((idx) => itemIds[idx]).join(" -> ");
}

/** Validates the local `dependsOn` graph and orders it wave by wave (caller order within a wave). */
export function planStartTaskDag(rawTasks: ReadonlyArray<StartTaskItem>): StartTaskDagPlan {
  const declared = indexDeclaredIds(rawTasks);
  const itemIds = assignBatchItemIds(rawTasks);
  const localDepIndices = rawTasks.map((task, idx) => {
    const name = itemIds[idx];
    const deps = new Set<number>();
    for (const entry of task.dependsOn ?? []) {
      const id = typeof entry === "string" ? entry.trim() : "";
      if (!id) throw new Error(`Task "${name}": dependsOn entries must be non-empty strings.`);
      const target = declared.get(id);
      if (target === undefined) throw new Error(`Task "${name}" depends on unknown task id "${id}".`);
      if (target === idx) throw new Error(`Cycle detected: task "${name}" depends on itself.`);
      deps.add(target);
    }
    const external = new Set((task.dependsOnTaskIds ?? []).map((id) => id.trim()));
    const total = deps.size + external.size;
    if (total > MAX_ASYNC_DEPENDENCIES) {
      throw new Error(`Task "${name}" has ${total} combined dependencies (maximum is ${MAX_ASYNC_DEPENDENCIES}).`);
    }
    return [...deps];
  });
  const launchOrder: number[] = [];
  const launched = new Set<number>();
  while (launchOrder.length < rawTasks.length) {
    const wave = [...localDepIndices.keys()].filter(
      (idx) => !launched.has(idx) && localDepIndices[idx]!.every((dep) => launched.has(dep)),
    );
    if (wave.length === 0) {
      throw new Error(`Cycle detected in dependsOn graph: ${describeCycle(localDepIndices, launched, itemIds)}`);
    }
    for (const idx of wave) launched.add(idx);
    launchOrder.push(...wave);
  }
  const dependencyWaitTimeoutMs = dependencyWaitBudgets(rawTasks, localDepIndices, launchOrder);
  return { launchOrder, localDepIndices, itemIds, dependencyWaitTimeoutMs };
}

/** Preflight mirror of the handoff same-workspace rule, so a bad local edge fails before any launch. */
export function assertLocalDependencyWorkspaces(
  plan: StartTaskDagPlan, cwds: ReadonlyArray<string>, runner: TaskRunner, mcpRoots: string[],
): void {
  if (plan.localDepIndices.every((deps) => deps.length === 0)) return;
  const dataDir = (runner as unknown as { state?: { dataDir?: string } }).state?.dataDir;
  const external = dataDir ? loadEffectiveConfig({ dataDir, strictUserPolicy: true }).allowedExternalRoots : [];
  const canonical = (raw: string) => normalizeWorkspaceRoot(raw) ?? raw;
  const roots = [...mcpRoots, ...external].map(canonical);
  plan.localDepIndices.forEach((deps, idx) => {
    const consumer = canonical(cwds[idx]!);
    for (const dep of deps) {
      const source = canonical(cwds[dep]!);
      if (isPathInsideDir(source, consumer)) continue;
      const root = [consumer, ...roots].filter((r) => isPathInsideDir(source, r)).sort((a, b) => b.length - a.length)[0];
      if (root && (isPathInsideDir(root, consumer) || isPathInsideDir(consumer, root))) continue;
      throw new Error(
        `Task "${plan.itemIds[idx]}" cannot depend on "${plan.itemIds[dep]}": they do not share an authorized workspace boundary.`,
      );
    }
  });
}

export function withLocalDependencies(item: StartTaskItem, upstreamTaskIds: string[], dependencyWaitTimeoutMs?: number): TaskInput {
  const { dependsOn: _local, ...task } = item;
  if (upstreamTaskIds.length === 0) return task;
  const external = (task.dependsOnTaskIds ?? []).map((id) => id.trim());
  return { ...task, dependsOnTaskIds: [...new Set([...external, ...upstreamTaskIds])], dependencyWaitTimeoutMs };
}

export async function rollbackStartTaskBatch(
  runner: TaskRunner,
  opts: { startedTaskIds: string[]; newGroupId?: string; groupWorkspace?: string; launchErr: unknown },
): Promise<Error> {
  const cancelled: string[] = [], cancelErrors: string[] = [];
  // Newest first, so dependents are cancelled before the upstreams they are waiting on.
  for (const taskId of [...opts.startedTaskIds].reverse()) {
    try { await runner.cancelTask(taskId); cancelled.push(taskId); }
    catch (err) { cancelErrors.push(`${taskId}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  let groupClosed = false;
  if (opts.newGroupId) {
    try {
      if (typeof runner.closeTeamGroup === "function") {
        runner.closeTeamGroup(opts.newGroupId, { workspaceRoots: [opts.groupWorkspace!] });
        groupClosed = true;
      }
    } catch { groupClosed = false; }
  }
  const failure = opts.launchErr instanceof Error ? opts.launchErr.message : String(opts.launchErr);
  const cancelledNote = cancelled.length > 0 ? `cancelled started task(s) [${cancelled.join(", ")}]` : "no earlier tasks had started";
  const cancelErrorNote = cancelErrors.length > 0 ? `; cancel failures: ${cancelErrors.join("; ")}` : "";
  const groupNote = opts.newGroupId ? `; collaboration group ${opts.newGroupId} ${groupClosed ? "closed" : "could not be closed"}` : "";
  return new Error(`Batch task launch failed: ${failure}; ${cancelledNote}${cancelErrorNote}${groupNote}.`);
}
