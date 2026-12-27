import { loadEffectiveConfig } from "../config.js";
import type { OpenCodeClient } from "../opencode/client.js";
import { isWriteRole } from "../roles.js";
import { resolveSafeCwd } from "../security.js";
import type { RoleName, TaskStatus } from "../types.js";
import { reconcileBatchManifestTask } from "./async-batch-manifest.js";
import { retireCollaborationQuestionOnCancel } from "./collaboration-auto.js";
import { buildPromptMessageId } from "./helpers.js";
import { persistTask, registerUnreconciledSession } from "./recovery.js";
import { isStateTaskActive, type SteerTaskResult } from "./resume-helpers.js";
import { resumeTask } from "./session-resume.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { cleanupWorktree } from "./worktree.js";

async function callInterruptWithTimeout(
  client: OpenCodeClient,
  sessionId: string,
): Promise<{ interrupted?: boolean } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (await Promise.race([
      client.interruptSession(sessionId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("interrupt timeout")), 10_000);
      }),
    ])) as { interrupted?: boolean } | undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function verifySessionStopped(client: OpenCodeClient, sessionId: string): Promise<boolean> {
  for (let check = 0; check < 3; check++) {
    const active = await client.listActiveSessions();
    if (!active.includes(sessionId)) return true;
    if (check < 2) {
      await new Promise((r) => setTimeout(r, 250 * (check + 1)));
    }
  }
  return false;
}

interface LeaseOwnerHint {
  taskId?: string;
  leaseId?: string;
  ownerInstanceId?: string;
  ownerPid?: number;
}

function recordUnconfirmedInterrupt(
  state: RunnerState,
  sessionId: string,
  role: RoleName,
  canonicalDir: string,
  workspaceRoots: string[] | undefined,
  managed: ManagedTask | undefined,
  leaseOwner?: LeaseOwnerHint,
): void {
  if (isWriteRole(role)) {
    state.fileLocks.quarantine(canonicalDir, workspaceRoots);
  }
  const leaseId = leaseOwner?.leaseId ?? managed?.writeLeaseId;
  // B01 + B02: Record every unconfirmed interrupt in persistent reconciliation state.
  registerUnreconciledSession(state, {
    taskId: leaseOwner?.taskId ?? managed?.taskId ?? sessionId,
    sessionId,
    baseRole: role,
    execDir: canonicalDir,
    workspaceRoots: workspaceRoots ?? managed?.workspaceRoots,
    ...(leaseId ? { leaseId } : {}),
    ownerInstanceId: leaseOwner?.ownerInstanceId ?? state.instanceId,
    ownerPid: leaseOwner?.ownerPid ?? process.pid,
  });
}

export async function interruptAndGuard(
  state: RunnerState,
  client: OpenCodeClient,
  sessionId: string,
  role: RoleName,
  canonicalDir: string,
  workspaceRoots?: string[],
  managed?: ManagedTask,
  leaseOwner?: LeaseOwnerHint,
): Promise<boolean> {
  const existing = state.inflightInterrupts.get(sessionId);
  if (existing) return existing;

  const run = (async (): Promise<boolean> => {
    let confirmed = false;
    try {
      const res = await callInterruptWithTimeout(client, sessionId);
      confirmed = res?.interrupted !== false;
      if (confirmed && typeof client.listActiveSessions === "function") {
        confirmed = await verifySessionStopped(client, sessionId);
      }
    } catch {
      confirmed = false;
    } finally {
      if (!confirmed) {
        recordUnconfirmedInterrupt(state, sessionId, role, canonicalDir, workspaceRoots, managed, leaseOwner);
      }
      if (confirmed) {
        await client.updateSession(sessionId, { archived: true }).catch(() => undefined);
      }
      state.inflightInterrupts.delete(sessionId);
    }
    return confirmed;
  })();

  state.inflightInterrupts.set(sessionId, run);
  return run;
}

function assertLiveRootsAuthorized(
  state: RunnerState, t: ManagedTask, liveMcpRoots: string[], allowCwdFallback = true,
): void {
  // D009: Verify live workspace authorization before steering an active task too.
  const userPolicy = loadEffectiveConfig({ dataDir: state.dataDir, strictUserPolicy: true });
  resolveSafeCwd({
    explicitCwd: t.cwd,
    mcpRoots: liveMcpRoots,
    pluginRoot: state.pluginRoot,
    fallbackCwd: allowCwdFallback ? process.cwd() : undefined,
    allowExternalCwd: userPolicy.allowExternalCwd,
    allowedExternalRoots: userPolicy.allowedExternalRoots,
    requireAuthorizedRoot: true,
  });
}

function assertNotIntegrating(state: RunnerState, taskId: string): void {
  if (state.integratingTasks?.has(taskId)) {
    throw new Error(`Cannot steer task "${taskId}" while its worktree is being integrated; retry once integration finishes.`);
  }
}

/** F30: Serialize per-task lifecycle transitions so cancel and resume cannot interleave. */
function withTaskLifecycle<T>(t: ManagedTask, fn: () => Promise<T>): Promise<T> {
  const prev = t.lifecycleTransition;
  const run = prev
    ? prev.then(fn, fn)
    : (() => {
        try {
          return fn();
        } catch (err) {
          return Promise.reject(err);
        }
      })();
  const settled = run.then(() => undefined, () => undefined);
  t.lifecycleTransition = settled;
  void settled.finally(() => {
    if (t.lifecycleTransition === settled) t.lifecycleTransition = undefined;
  });
  return run;
}

async function steerRunningTask(
  state: RunnerState,
  t: ManagedTask,
  taskId: string,
  message: string,
  delivery: "steer" | "queue",
): Promise<SteerTaskResult> {
  // D007: Snapshot monotonic turn generation before awaiting client/HTTP steer.
  const activeGen = t.activeTurnGeneration;
  if (activeGen === undefined || t.finishedAt !== undefined) {
    throw new Error(
      `Task "${taskId}" is transitioning between turns and cannot accept a live steer right now; retry after checking aom_task_status.`,
    );
  }
  const client = await state.getClient();
  if (t.status !== "running" || t.activeTurnGeneration !== activeGen || t.finishedAt !== undefined) {
    throw new Error(
      `Task "${taskId}" finished its active turn before steer could be sent (status=${t.status}); inspect aom_task_status before steering again.`,
    );
  }
  const steerSeq = (t.steerSeq = (t.steerSeq ?? 0) + 1);
  await client.promptSession(
    t.sessionId!,
    { text: message, delivery, id: buildPromptMessageId(taskId, activeGen, 1000 + steerSeq) },
    t.abortController.signal,
  );
  t.lastEventAt = Date.now();
  state.runLogs.append(taskId, {
    ts: new Date().toISOString(),
    type: "steer",
    summary: `delivery=${delivery} gen=${activeGen} ${message.slice(0, 200)}`,
  });
  if (t.status === "running" && t.activeTurnGeneration === activeGen) {
    return { taskId, sessionId: t.sessionId!, status: t.status, delivery, sessionReused: true };
  }
  // D007: Report clearly that prompt was delivered while the turn ended (do NOT auto-resend).
  throw new Error(
    `Steer message was sent to session "${t.sessionId}", but turn #${activeGen} of task "${taskId}" ended concurrently (status=${t.status}); inspect aom_task_status before sending another message.`,
  );
}

export async function steerTask(
  state: RunnerState,
  taskId: string,
  message: string,
  delivery: "steer" | "queue" = "steer",
  timeoutMsOverride?: number,
  liveMcpRoots?: string[],
  allowCwdFallback = true,
): Promise<SteerTaskResult> {
  const t = state.tasks.get(taskId);
  if (!t) {
    throw new Error(`Cannot steer task "${taskId}": task or OpenCode session not found.`);
  }
  assertNotIntegrating(state, taskId);
  // A dependency-waiting task is queued before it has any session; report its real blocker first.
  if (t.status === "queued" && t.waitingForTaskIds && t.waitingForTaskIds.length > 0) {
    throw new Error(
      `Cannot steer task "${taskId}" while it is waiting for dependencies [${t.waitingForTaskIds.join(", ")}]. ` +
        'Wait until status="running" or cancel and re-submit.',
    );
  }
  if (t.status === "queued") {
    throw new Error(
      `Cannot steer task "${taskId}" while it is queued waiting for execution slots. Wait until status="running" or cancel and re-submit.`,
    );
  }
  if (!t.sessionId) {
    throw new Error(`Cannot steer task "${taskId}": task or OpenCode session not found.`);
  }
  if (state.resumingTasks.has(taskId)) {
    throw new Error(
      `Task "${taskId}" already has a resume operation in progress. Wait or inspect aom_task_status before steering again.`,
    );
  }
  return withTaskLifecycle(t, async () => {
    assertNotIntegrating(state, taskId);
    if (state.resumingTasks.has(taskId)) {
      throw new Error(
        `Task "${taskId}" already has a resume operation in progress. Wait or inspect aom_task_status before steering again.`,
      );
    }
    // B06: Never dispatch a prompt to a task still queued waiting for admission slots.
    if (t.status === "queued") {
      throw new Error(
        `Cannot steer task "${taskId}" while it is queued waiting for execution slots. Wait until status="running" or cancel and re-submit.`,
      );
    }

    if (liveMcpRoots !== undefined || !allowCwdFallback) {
      assertLiveRootsAuthorized(state, t, liveMcpRoots ?? [], allowCwdFallback);
    }

    if (t.status === "running") {
      return steerRunningTask(state, t, taskId, message, delivery);
    }

    // D006: Claim resumingTasks inside the lifecycle lock so concurrent cancel/resume cannot interleave.
    state.resumingTasks.add(taskId);
    return resumeTask(state, t, taskId, message, delivery, timeoutMsOverride, liveMcpRoots, allowCwdFallback);
  });
}

function isTaskCancellable(state: RunnerState, taskId: string, t: ManagedTask): boolean {
  return t.status === "queued" || t.status === "running" || state.resumingTasks.has(taskId);
}

async function cancelActiveTask(state: RunnerState, t: ManagedTask): Promise<void> {
  t.abortController.abort("cancelled");
  if (t.sessionId) {
    const client = await state.getClient().catch(() => null);
    if (client) {
      await interruptAndGuard(
        state,
        client,
        t.sessionId,
        t.baseRole,
        t.worktreeExecDir ?? t.worktreePath ?? t.cwd,
        t.workspaceRoots,
        t,
      );
    }
  }
  // D006: Await any in-flight resume prep promise as well as the active task promise (re-check if resume swapped t.promise).
  if (t.resumePrepPromise) {
    await t.resumePrepPromise.catch(() => undefined);
  }
  const activePromise = t.promise;
  await activePromise.catch(() => undefined);
  if (t.promise !== activePromise) await t.promise.catch(() => undefined);
}

async function cancelNeedsInputTask(state: RunnerState, t: ManagedTask): Promise<void> {
  t.status = "cancelled";
  t.phase = "cancelled";
  t.pendingQuestion = undefined;
  t.finishedAt = Date.now();
  if (t.result) {
    const { pendingQuestion: _ignored, ...rest } = t.result;
    t.result = {
      ...rest,
      status: "cancelled",
      error: "Task cancelled while waiting for input",
      errorCategory: "cancelled",
    };
  }
  if (t.sessionId) {
    const client = await state.getClient().catch(() => null);
    if (client) {
      // N16: If needs_input termination was not confirmed (e.g. pending reconciliation),
      // confirm interruption first and never archive an unconfirmed active session.
      if (t.needsReconciliation || t.confirmedSessionTerminal === false) {
        await interruptAndGuard(
          state,
          client,
          t.sessionId,
          t.baseRole,
          t.worktreeExecDir ?? t.worktreePath ?? t.cwd,
          t.workspaceRoots,
          t,
        );
      }
      if (!t.needsReconciliation && t.confirmedSessionTerminal !== false) {
        await client.updateSession(t.sessionId, { archived: true }).catch(() => undefined);
      }
    }
  }
  try {
    state.runLogs.append(t.taskId, { ts: new Date().toISOString(), type: "cancelled", summary: "Cancelled task waiting in needs_input state" });
  } catch { /* diagnostic log failure must not break cancellation */ }
  persistTask(state, t, t.result);
  if (t.batchId && t.result) reconcileBatchManifestTask(state.dataDir, t.batchId, t.taskId, { result: t.result }, state.instanceId);
  retireCollaborationQuestionOnCancel(state, t);
  try { state.collaboration?.onTaskTerminal(t.taskId, (id) => isStateTaskActive(state, id)); } catch { /* non-fatal */ }
}

export async function cancelTask(
  state: RunnerState,
  taskId: string,
  opts: { cleanupWorktree?: boolean; forceCleanupWorktree?: boolean } = {},
): Promise<{ taskId: string; cancelled: boolean; status: TaskStatus; worktreeRemoved?: boolean }> {
  const t = state.tasks.get(taskId);
  if (!t) throw new Error(`Unknown taskId: "${taskId}"`);
  if (isTaskCancellable(state, taskId, t)) {
    await cancelActiveTask(state, t);
    if (t.status === "needs_input") {
      await cancelNeedsInputTask(state, t);
    }
    let worktreeRemoved: boolean | undefined;
    if (opts.cleanupWorktree && t.worktreePath) {
      worktreeRemoved = cleanupWorktree(state, taskId, { force: opts.forceCleanupWorktree === true }).removed;
    }
    return {
      taskId,
      cancelled: t.status === "cancelled",
      status: t.status,
      ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
    };
  }
  return withTaskLifecycle(t, async () => {
    if (isTaskCancellable(state, taskId, t)) {
      await cancelActiveTask(state, t);
      if (t.status === "needs_input") {
        await cancelNeedsInputTask(state, t);
      }
    } else if (t.status === "needs_input") {
      await cancelNeedsInputTask(state, t);
    }
    let worktreeRemoved: boolean | undefined;
    if (opts.cleanupWorktree && t.worktreePath) {
      worktreeRemoved = cleanupWorktree(state, taskId, { force: opts.forceCleanupWorktree === true }).removed;
    }
    return {
      taskId,
      cancelled: t.status === "cancelled",
      status: t.status,
      ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
    };
  });
}

export async function cancelAll(state: RunnerState): Promise<void> {
  const active = Array.from(state.tasks.values()).filter(
    (t) => t.status === "queued" || t.status === "running" || t.status === "needs_input" || state.resumingTasks.has(t.taskId),
  );
  await Promise.allSettled(active.map((t) => cancelTask(state, t.taskId)));
}
