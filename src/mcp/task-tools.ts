import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateTaskAttachments } from "../attachments.js";
import { executeBatch, type BatchTaskInput } from "../batch.js";
import { validateWriteScope } from "../locks.js";
import { validateOutputContractSchema } from "../output-contract.js";
import { resolveEffectiveOutputContract } from "../output-contract-presets.js";
import type { RunLogStore } from "../run-log.js";
import type { TaskInput, TaskRunner } from "../runner.js";
import { createAsyncBatchLauncher } from "../runner/async-batch-manifest.js";
import { allocateSummaryBudgets } from "../runner/handoff.js";
import { parseModelString, redactText, validateContextFiles } from "../security.js";
import { runToolHandler, type ToolResult } from "./config-tools.js";
import { assertActiveCancelAllowed, BatchItemSchema, jsonResult, TaskPayloadFields } from "./schemas.js";
import { assertLocalDependencyWorkspaces, planStartTaskDag, rollbackStartTaskBatch, withLocalDependencies, type StartTaskItem } from "./start-task-dag.js";

export interface TaskToolDeps {
  server: McpServer;
  runner: TaskRunner;
  runLogs: RunLogStore;
  awaitRootsReady: () => Promise<void>;
  getMcpRoots: () => string[];
  isRootsFailClosed?: () => boolean;
  resolveToolCwd: (explicitCwd?: string) => string;
}

interface TaskHandlerContext {
  runner: TaskRunner;
  runLogs: RunLogStore;
  getMcpRoots: () => string[];
  isRootsFailClosed?: () => boolean;
  resolveToolCwd: (explicitCwd?: string) => string;
}

interface ToolExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total?: number; message?: string };
  }) => Promise<void>;
  signal: AbortSignal;
}

type StartTaskArgs = Partial<Omit<TaskInput, "prompt">> & {
  prompt?: string;
  tasks?: StartTaskItem[];
  createCollaborationGroup?: boolean;
};

/** Wait handlers must stay side-effect-free with respect to roots discovery. */
const noRoots = async (): Promise<void> => undefined;

function createProgressNotifier(extra: ToolExtra) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined || typeof extra.sendNotification !== "function") return undefined;
  const sendNotification = extra.sendNotification;
  let ticks = 0;
  return ({ completed, total, message }: { completed: number; total: number; message: string }) => {
    void sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress: ++ticks, message: `[${completed}/${total}] ${message}` },
    }).catch(() => undefined);
  };
}

function currentTaskIds(runner: TaskRunner): Set<string> {
  const snaps = runner.getStatus();
  return new Set((Array.isArray(snaps) ? snaps : [snaps]).map((s) => s.taskId));
}

export async function withLiveProgress<T>(
  runner: TaskRunner,
  extra: ToolExtra,
  run: (onTaskLaunched: (taskId: string) => void) => Promise<T>,
): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined || typeof extra.sendNotification !== "function") {
    return run(() => undefined);
  }
  const sendNotification = extra.sendNotification;
  // AOM-R09 + F32: Track exact taskIds launched by THIS MCP invocation so concurrent calls never bleed progress.
  const ownedTaskIds = new Set<string>();
  const preexisting = currentTaskIds(runner);
  let sawLaunchHook = false;
  const isOwned = (taskId: string) => (sawLaunchHook ? ownedTaskIds.has(taskId) : !preexisting.has(taskId));
  const onTaskLaunched = (taskId: string) => {
    sawLaunchHook = true;
    ownedTaskIds.add(taskId);
  };
  let ticks = 0;
  let lastEmitAt = 0;
  const emit = (force: boolean) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 500) return;
    const snaps = runner.getStatus();
    const active = (Array.isArray(snaps) ? snaps : [snaps]).filter(
      (s) =>
        isOwned(s.taskId) &&
        (s.status === "queued" || s.status === "running" || s.status === "needs_input"),
    );
    if (active.length === 0) return;
    lastEmitAt = now;
    ticks++;
    const summary = active
      .slice(0, 4)
      .map((s) => {
        const q = s.status === "needs_input" && s.pendingQuestion
          ? ` — ${redactText(s.pendingQuestion).replace(/\s+/g, " ").slice(0, 80)}`
          : "";
        const lastCrumb = s.recentBreadcrumbs.at(-1);
        const cleanCrumb = lastCrumb ? redactText(lastCrumb).replace(/\s+/g, " ").trim().slice(0, 60) : "";
        const crumb = cleanCrumb ? ` ${cleanCrumb}` : "";
        const toolTag = s.toolCount > 0 ? `, ${s.toolCount}t` : "";
        return `${s.role}(${s.phase}, ${Math.round(s.elapsedMs / 1000)}s${toolTag}${crumb}${q})`;
      })
      .join(", ");
    void sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress: ticks, message: `Maestro [${active.length}]: ${summary}` },
    }).catch(() => undefined);
  };
  const unsubscribe =
    typeof runner.subscribeProgress === "function"
      ? runner.subscribeProgress((taskId) => { if (isOwned(taskId)) emit(false); })
      : () => undefined;
  const keepalive = setInterval(() => emit(true), 10_000);
  keepalive.unref?.();
  try {
    return await run(onTaskLaunched);
  } finally {
    unsubscribe();
    clearInterval(keepalive);
  }
}

function validateTaskLaunch(
  input: TaskInput,
  resolveToolCwd: (explicitCwd?: string) => string,
  mcpRoots?: string[],
): void {
  const resolvedCwd = resolveToolCwd(input.cwd);
  if (input.model) parseModelString(input.model);
  if (input.attachments && input.attachments.length > 0) validateTaskAttachments(resolvedCwd, input.attachments, mcpRoots);
  if (input.contextFiles && input.contextFiles.length > 0) validateContextFiles(resolvedCwd, input.contextFiles);
  if (input.writeScope && input.writeScope.length > 0) validateWriteScope(resolvedCwd, input.writeScope);
  const contract = resolveEffectiveOutputContract(input);
  if (contract !== undefined) {
    const check = validateOutputContractSchema(contract);
    if (!check.ok) throw new Error(`Invalid outputContract: ${check.errors.join("; ")}`);
  }
}

function allowCwdFallbackFor(ctx: TaskHandlerContext): boolean {
  return ctx.isRootsFailClosed?.() !== true;
}

async function handleDelegateTask(ctx: TaskHandlerContext, args: TaskInput, extra: ToolExtra): Promise<ToolResult> {
  const result = await withLiveProgress(ctx.runner, extra, (onTaskLaunched) =>
    ctx.runner.runSync(args, {
      signal: extra.signal,
      mcpRoots: ctx.getMcpRoots(),
      allowCwdFallback: allowCwdFallbackFor(ctx),
      onTaskLaunched,
    }),
  );
  return jsonResult(result, result.status === "failed");
}

async function handleDelegateBatch(
  ctx: TaskHandlerContext,
  args: {
    tasks: Array<Record<string, unknown>>;
    maxConcurrency?: number;
    timeoutMs?: number;
    failFast?: boolean;
    enableCollaborationGroup?: boolean;
    createCollaborationGroup?: boolean;
    collaborationGroupId?: string;
  },
  extra: ToolExtra,
): Promise<ToolResult> {
  const result = await withLiveProgress(ctx.runner, extra, (onTaskLaunched) =>
    executeBatch(ctx.runner, {
      tasks: args.tasks as unknown as BatchTaskInput[],
      maxConcurrency: args.maxConcurrency,
      timeoutMs: args.timeoutMs,
      failFast: args.failFast,
      signal: extra.signal,
      mcpRoots: ctx.getMcpRoots(),
      allowCwdFallback: allowCwdFallbackFor(ctx),
      enableCollaborationGroup: Boolean(args.createCollaborationGroup || args.enableCollaborationGroup),
      collaborationGroupId: args.collaborationGroupId,
      onTaskLaunched,
    }),
  );
  return jsonResult(result, result.status === "failed");
}

/** Exported for focused atomicity tests; always invoked through runToolHandler in production. */
export async function handleStartTask(ctx: TaskHandlerContext, args: StartTaskArgs): Promise<ToolResult> {
  const mcpRoots = ctx.getMcpRoots();
  const allowCwdFallback = allowCwdFallbackFor(ctx);
  if (args.tasks && args.tasks.length > 0) {
    // N02: Pre-validate EVERY item (including derived/inherited group membership) before creating a group or launching any task.
    const plan = planStartTaskDag(args.tasks);
    for (const t of args.tasks) validateTaskLaunch(t, ctx.resolveToolCwd, mcpRoots);
    const validated = args.tasks.map((t) => ctx.runner.validateStartTask(t, { mcpRoots, allowCwdFallback }));
    assertLocalDependencyWorkspaces(plan, validated.map((v) => v.cwd), ctx.runner, mcpRoots);
    const existingDefaultGroup = args.collaborationGroupId ?? args.tasks.find((t) => t.collaborationGroupId)?.collaborationGroupId;
    const creatingNewGroup = !existingDefaultGroup && args.createCollaborationGroup === true;
    let plannedGroupCwd: string | undefined;
    if (creatingNewGroup) {
      plannedGroupCwd = args.cwd
        ? ctx.runner.validateStartTask({ prompt: "", cwd: args.cwd }, { mcpRoots, allowCwdFallback }).cwd
        : validated[0]!.cwd;
      const inheritingCwds = args.tasks
        .map((t, i) => (t.collaborationGroupId ? undefined : validated[i]!.cwd))
        .filter((cwd): cwd is string => Boolean(cwd));
      ctx.runner.validateCollaborationGroupCreation(plannedGroupCwd, inheritingCwds, { mcpRoots });
    } else if (existingDefaultGroup) {
      for (const t of args.tasks) {
        if (!t.collaborationGroupId) {
          ctx.runner.validateStartTask({ ...t, collaborationGroupId: existingDefaultGroup }, { mcpRoots, allowCwdFallback });
        }
      }
    }
    const groupId = creatingNewGroup ? ctx.runner.createCollaborationGroup({ workspaceRoot: plannedGroupCwd! }).groupId : existingDefaultGroup;
    const tasks = groupId ? args.tasks.map((t) => (t.collaborationGroupId ? t : { ...t, collaborationGroupId: groupId })) : args.tasks;
    const startedInOriginalOrder: Array<Awaited<ReturnType<TaskRunner["startAsync"]>>> = [];
    const startedTaskIds: string[] = [];
    const wave = tasks.length >= 2 ? createAsyncBatchLauncher(ctx.runner, tasks, { cwds: validated.map((v) => v.cwd), collaborationGroupId: groupId }) : undefined;
    try {
      for (const idx of plan.launchOrder) {
        const t = withLocalDependencies(tasks[idx]!, plan.localDepIndices[idx]!.map((dep) => startedInOriginalOrder[dep]!.taskId), plan.dependencyWaitTimeoutMs[idx]);
        const s = await ctx.runner.startAsync(wave ? { ...t, ...wave.metaAt(idx) } : t, { mcpRoots, allowCwdFallback });
        startedInOriginalOrder[idx] = s;
        startedTaskIds.push(s.taskId);
      }
      wave?.commit(startedInOriginalOrder);
    } catch (launchErr) {
      throw await rollbackStartTaskBatch(ctx.runner, {
        startedTaskIds, newGroupId: creatingNewGroup ? groupId : undefined, groupWorkspace: plannedGroupCwd, launchErr,
      });
    }
    return jsonResult({
      tasks: startedInOriginalOrder.map((s, idx) => {
        const actualGroupId = s.collaborationGroupId ?? tasks[idx]?.collaborationGroupId;
        const id = tasks[idx]?.id?.trim();
        return { ...(id ? { id } : {}), ...s, ...(actualGroupId ? { collaborationGroupId: actualGroupId } : {}) };
      }),
      ...(groupId ? { collaborationGroupId: groupId } : {}), ...(wave ? { batchId: wave.batchId } : {}),
    });
  }
  if (!args.prompt) {
    throw new Error("Provide either `prompt` (with optional `role`) or `tasks[]` to aom_start_task.");
  }
  validateTaskLaunch(args as TaskInput, ctx.resolveToolCwd, mcpRoots);
  const validated = ctx.runner.validateStartTask(args as TaskInput, { mcpRoots, allowCwdFallback });
  let groupId = args.collaborationGroupId;
  if (!groupId && args.createCollaborationGroup === true) {
    // Always hand the collaboration store a resolved filesystem cwd, never a raw file:// URI.
    groupId = ctx.runner.createCollaborationGroup({ workspaceRoot: validated.cwd }).groupId;
  }
  const started = await ctx.runner.startAsync(
    groupId ? { ...(args as TaskInput), collaborationGroupId: groupId } : (args as TaskInput),
    { mcpRoots, allowCwdFallback },
  );
  return jsonResult(groupId ? { ...started, collaborationGroupId: groupId } : started);
}

type WaitSummaryMode = "full" | "excerpt" | "metadata";
const WAIT_EXCERPT_MAX_CHARS = 2_000;
const WAIT_MULTI_FULL_BUDGET_CHARS = 48_000;

function shapeWaitResult<T extends { summary: string }>(item: T, mode: WaitSummaryMode): T & { summaryChars?: number; summaryTruncatedForWait?: boolean } {
  if (mode === "full") return item;
  const summaryChars = item.summary.length;
  if (mode === "metadata") {
    return { ...item, summary: "", summaryChars, summaryTruncatedForWait: summaryChars > 0 };
  }
  if (summaryChars <= WAIT_EXCERPT_MAX_CHARS) return item;
  return {
    ...item,
    summary: `${item.summary.slice(0, WAIT_EXCERPT_MAX_CHARS)}\n... [excerpt truncated for aom_wait_tasks; read full output via aom_task_logs]`,
    summaryChars,
    summaryTruncatedForWait: true,
  };
}

export function shapeMultiWaitResults<T extends { summary: string }>(
  items: T[],
  mode: WaitSummaryMode,
  multiFullBudget = WAIT_MULTI_FULL_BUDGET_CHARS,
): Array<T & { summaryChars?: number; summaryTruncatedForWait?: boolean }> {
  if (mode !== "full") return items.map((item) => shapeWaitResult(item, mode));
  if (items.length <= 1) return items;
  const totalChars = items.reduce((acc, item) => acc + item.summary.length, 0);
  if (totalChars <= multiFullBudget) return items;
  const budgets = allocateSummaryBudgets(items.map((item) => item.summary.length), multiFullBudget);
  const marker = "\n... [summary clipped for multi-task aom_wait_tasks budget; full output preserved in aom_task_logs]";
  return items.map((item, idx) => {
    const budget = budgets[idx] ?? 0;
    if (item.summary.length <= budget) return item;
    const keep = Math.max(0, budget - marker.length);
    return {
      ...item,
      summary: keep > 0 ? `${item.summary.slice(0, keep)}${marker}` : marker.slice(0, budget),
      summaryChars: item.summary.length,
      summaryTruncatedForWait: true,
    };
  });
}

async function handleWaitTasks(
  ctx: TaskHandlerContext,
  args: { taskIds: string[]; mode?: "all" | "any"; timeoutMs?: number; summaryMode?: WaitSummaryMode },
  extra: ToolExtra,
): Promise<ToolResult> {
  const result = await ctx.runner.waitTasks(args.taskIds, {
    mode: args.mode,
    timeoutMs: args.timeoutMs,
    signal: extra.signal,
    onProgress: createProgressNotifier(extra),
  });
  const summaryMode: WaitSummaryMode = args.summaryMode ?? "full";
  return jsonResult({
    ...result,
    completed: shapeMultiWaitResults(result.completed, summaryMode),
  });
}

async function handleTaskStatus(ctx: TaskHandlerContext, args: { taskId?: string; activeOnly?: boolean; taskIds?: string[]; limit?: number; includeResult?: boolean }): Promise<ToolResult> {
  return jsonResult(ctx.runner.getStatus(args.taskId, { activeOnly: args.activeOnly, taskIds: args.taskIds, limit: args.limit, includeResult: args.includeResult }));
}

async function handleTaskLogs(
  ctx: TaskHandlerContext,
  args: { taskId: string; cursor?: number; tail?: number; limit?: number },
): Promise<ToolResult> {
  return jsonResult(ctx.runLogs.readLogs(args.taskId, args));
}

async function handleSteerTask(
  ctx: TaskHandlerContext,
  args: { taskId: string; message: string; delivery?: "steer" | "queue"; timeoutMs?: number },
): Promise<ToolResult> {
  return jsonResult(
    await ctx.runner.steerTask(
      args.taskId,
      args.message,
      args.delivery,
      args.timeoutMs,
      ctx.getMcpRoots(),
      allowCwdFallbackFor(ctx),
    ),
  );
}

export async function handleCancelTask(
  ctx: TaskHandlerContext,
  args: { taskId: string; cleanupWorktree?: boolean; forceCleanupWorktree?: boolean; confirmActiveCancel?: boolean },
): Promise<ToolResult> {
  let snap: unknown;
  try {
    snap = ctx.runner.getStatus(args.taskId, { includeResult: false });
  } catch { /* unknown or already pruned taskId falls through to cancelTask */ }
  assertActiveCancelAllowed(Array.isArray(snap) ? undefined : (snap as never), args.confirmActiveCancel);
  return jsonResult(
    await ctx.runner.cancelTask(args.taskId, {
      cleanupWorktree: args.cleanupWorktree,
      forceCleanupWorktree: args.forceCleanupWorktree,
    }),
  );
}

export function registerTaskTools(deps: TaskToolDeps): void {
  const { server, runner, runLogs, awaitRootsReady, getMcpRoots, isRootsFailClosed, resolveToolCwd } = deps;
  const ctx: TaskHandlerContext = { runner, runLogs, getMcpRoots, isRootsFailClosed, resolveToolCwd };

  // 1. aom_delegate_task
  server.tool(
    "aom_delegate_task",
    "Run one specialist OpenCode v2 worker to completion (up to 30 min) and return a compact structured summary. Auto-backgrounds on hosts supporting per-tool backgrounding; on hosts without tool backgrounding, prefer aom_start_task for multi-minute work to keep chat responsive.",
    TaskPayloadFields,
    (args, extra) => runToolHandler(awaitRootsReady, () => handleDelegateTask(ctx, args as TaskInput, extra)),
  );

  // 2. aom_delegate_batch
  server.tool(
    "aom_delegate_batch",
    "Run up to 10 specialist OpenCode v2 tasks in parallel (to completion, up to 30 min), with optional topological dependsOn waves. Auto-backgrounds on hosts supporting per-tool backgrounding; on hosts without tool backgrounding, prefer aom_start_task for multi-minute work to keep chat responsive.",
    {
      tasks: z.array(BatchItemSchema).min(1).max(10).describe("Batch of 1..10 tasks with optional id and dependsOn."),
      maxConcurrency: z.number().int().min(1).max(10).optional().describe("Max concurrent tasks (default 5)."),
      timeoutMs: z.number().int().min(1000).max(1_800_000).optional().describe("Overall batch deadline in ms (1000–1800000, default 1800000 or configured batchDefaultTimeoutMs)."),
      failFast: z.boolean().optional().describe("Abort remaining tasks on first failure (default false)."),
      createCollaborationGroup: z.boolean().optional().describe("Create one collaboration group for the whole batch and pass it to every item (default false)."),
      enableCollaborationGroup: z.boolean().optional().describe("Alias of createCollaborationGroup."),
      collaborationGroupId: z.string().min(1).optional().describe("Apply an existing collaboration group to every item instead of creating a new one."),
    },
    (args, extra) =>
      runToolHandler(awaitRootsReady, () => handleDelegateBatch(ctx, args, extra)),
  );

  // 3. aom_start_task
  server.tool(
    "aom_start_task",
    "Start one or more long-running OpenCode v2 worker tasks asynchronously and return taskIds immediately. tasks[] runs in parallel, or as a multi-wave DAG via local id + dependsOn (e.g. coder then architect/sentinel review in one call): a dependent waits for its upstreams to succeed and receives their handoff.",
    {
      ...TaskPayloadFields,
      prompt: TaskPayloadFields.prompt.optional().describe("Prompt for single-task launch."),
      createCollaborationGroup: z
        .boolean()
        .optional()
        .describe("Create one collaboration group for this call (single task or tasks[]) and pass it to every launched task."),
      tasks: z.array(BatchItemSchema).max(10).optional().describe("Optional tasks to launch asynchronously: parallel by default; set id + dependsOn for multi-wave ordering."),
    },
    (args) => runToolHandler(awaitRootsReady, () => handleStartTask(ctx, args as StartTaskArgs)),
  );

  // 4. aom_wait_tasks
  server.tool(
    "aom_wait_tasks",
    "Wait for one or more async tasks to complete, emitting MCP progress heartbeats while waiting. Defaults to mode \"all\" and summaryMode \"full\"; window expiry never cancels workers. For periodic multi-worker progress updates use mode: \"any\" and omit timeoutMs to honor configured global.waitDefaultTimeoutMs (default 180000 ms / 180 s), waking immediately on any task completion or needs_input. Auto-backgrounds on hosts supporting per-tool backgrounding; on foreground-only hosts prefer mode \"any\" with a shorter explicit timeoutMs when needed.",
    {
      taskIds: z.array(z.string()).min(1).max(20).describe("Async taskIds to wait for."),
      mode: z.enum(["all", "any"]).optional().describe("Wait for all tasks or any single task (default all)."),
      timeoutMs: z.number().int().min(1000).max(300_000).optional().describe("Wait window in ms (1000..300000; default configured global.waitDefaultTimeoutMs, 180000 ms / 180 s)."),
      summaryMode: z
        .enum(["full", "excerpt", "metadata"])
        .optional()
        .describe('Summary verbosity in returned completed tasks: "full" (default), "excerpt" (first 2000 chars + logPath), or "metadata" (omits summary body to keep multi-task responses compact).'),
    },
    (args, extra) => runToolHandler(noRoots, () => handleWaitTasks(ctx, args, extra)),
  );

  // 5. aom_task_status
  server.tool(
    "aom_task_status",
    "Side-effect-free live peek at status, phase, elapsed time, and recent tool breadcrumbs for one or all tasks. Supports activeOnly, taskIds, limit, and includeResult (default true; set includeResult: false to omit full result bodies and return compact redacted resultSummary); on large histories use activeOnly: true or limit to avoid dumping every retained task.",
    {
      taskId: z.string().min(1).max(128).optional().describe("Optional taskId; when set, returns the exact single snapshot object and ignores list filters (activeOnly/taskIds/limit). Omit to list tasks."),
      activeOnly: z.boolean().optional().describe("When true, return only active/attention tasks (queued, running, needs_input)."),
      taskIds: z.array(z.string().min(1).max(128)).min(1).max(50).optional().describe("Return only tasks matching these IDs (max 50; unknown IDs are ignored)."),
      limit: z.number().int().min(1).max(200).optional().describe("Cap returned list to the newest N tasks (1–200)."),
      includeResult: z.boolean().optional().describe("Include full TaskResult bodies (default true). Set false to omit result and return compact resultSummary instead."),
    },
    (args) => runToolHandler(noRoots, () => handleTaskStatus(ctx, args)),
  );

  // 6. aom_task_logs
  server.tool(
    "aom_task_logs",
    "Read cursor-paginated lossless JSONL logs and tool breadcrumbs for a task.",
    {
      taskId: z.string().describe("Task ID to read logs for."),
      cursor: z.number().int().min(0).max(1_000_000).optional().describe("0-based line cursor to resume from."),
      tail: z.number().int().min(1).max(200).optional().describe("Return the last N log entries."),
      limit: z.number().int().min(1).max(200).optional().describe("Max entries to return (default 50)."),
    },
    (args) => runToolHandler(noRoots, () => handleTaskLogs(ctx, args)),
  );

  // 7. aom_steer_task
  server.tool(
    "aom_steer_task",
    "Send a live course-correction, answer a worker's needs_input question, or resume a finished worker session. On a finished/needs_input task this returns immediately after resume preparation while the resumed turn runs asynchronously; collect the result via aom_wait_tasks or aom_task_status.",
    {
      taskId: z.string().describe("Task ID to steer, answer, or resume."),
      message: z.string().describe("Follow-up, answer, or steering instruction."),
      delivery: z.enum(["steer", "queue"]).optional().describe("OpenCode V2 delivery mode (default steer)."),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(1_800_000)
        .optional()
        .describe(
          "Optional hard timeout in ms (1000–1800000) capping the resumed execution budget when resuming a finished/needs_input task; steering returns immediately after resume preparation while the resumed turn runs asynchronously. Omit to use the liveness/stall watchdog (aborts if stalled beyond stallThresholdMs, with a 1800s safety cap and bounded streaming finish grace); setting an explicit value enforces a strict wall-clock cap.",
        ),
    },
    (args) => runToolHandler(awaitRootsReady, () => handleSteerTask(ctx, args)),
  );

  // 8. aom_cancel_task
  server.tool(
    "aom_cancel_task",
    "Interrupt a running OpenCode worker session, archive it, mark the task cancelled, and optionally clean up its worktree. Refuses to cancel a live actively-thinking/streaming worker (stale=false) unless confirmActiveCancel: true is explicitly set.",
    {
      taskId: z.string().describe("Task ID to cancel."),
      cleanupWorktree: z.boolean().optional().describe("Optional: also remove this task's preserved git worktree directory if clean (default false)."),
      forceCleanupWorktree: z.boolean().optional().describe("Optional: permanently remove the worktree even if it has uncommitted changes (requires cleanupWorktree=true)."),
      confirmActiveCancel: z.boolean().optional().describe("Required only to abort a live actively-thinking/streaming worker (stale=false); set true ONLY when the user explicitly requested cancellation or the task objective is obsolete — never for slow reasoning."),
    },
    (args) => runToolHandler(noRoots, () => handleCancelTask(ctx, args)),
  );
}
