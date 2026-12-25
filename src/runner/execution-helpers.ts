import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  filterModelsForAttachments,
  validateTaskAttachments,
  type ValidatedAttachment,
} from "../attachments.js";
import type { BatchSlotLimiter } from "../batch.js";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_STALL_THRESHOLD_MS,
  getUserConfigPath,
  type EffectiveConfig,
  type EffectiveRoleConfig,
} from "../config.js";
import { readonlyGitEnv } from "../git-env.js";
import { acquireSharedWriteOwnership } from "../lock-leases.js";
import { buildRoleInstructions, compileRolePermissions, isCodeWriteRole, isWriteRole } from "../roles.js";
import { autoSelectRelevantSkills } from "../router.js";
import { parseModelString, redactText } from "../security.js";
import { cloneAttempts, recordSkippedAttempt } from "./attempt-ledger.js";
import { ensureRequestedSkillsTracked } from "./execution-prepare.js";
import { discoverSkills, loadSkillsForInjection } from "../skills.js";
import { classifyErrorCategory } from "../structured.js";
import { truncateSummary, type RunLogEntry } from "../run-log.js";
import type {
  ModelRef,
  PermissionRule,
  RoleId,
  RoleName,
  RoutingDecision,
  StructuredTaskOutput,
  TaskResult,
  TaskStatus,
  TokenUsage,
  VerifiedCommandRecord,
} from "../types.js";
import type { OpenCodeClient, PromptSkillAttachment } from "../opencode/client.js";
import { notifyTaskProgress, type ExecutionDeadlineController } from "./helpers.js";
import type { ManagedTask, RunnerState, TaskInput } from "./types.js";

export interface ExecCtx {
  state: RunnerState; managed: ManagedTask; input: TaskInput; batchLimiter?: BatchSlotLimiter;
  userPolicy: EffectiveConfig; config: EffectiveConfig;
  configCapturedAtMs?: number;
  maxOutputChars: number; warnings: string[]; logPath: string; deadline: ExecutionDeadlineController;
  routing?: RoutingDecision; resolvedRole: RoleId; baseRole: RoleName; fallbackRoleModel: string;
  fallbackUsed: boolean; fallbackReason?: string; execDir: string; worktreeRepoRoot?: string;
  accTokens: TokenUsage; accCostUsd: number; skillsInjected: string[]; skillsRecommended: string[];
  nativeSkillAttachments: PromptSkillAttachment[];
  skillBodies: Array<{ name: string; content: string }>; partialSkillsUsed: Set<string>;
  partialVerifiedCommands: VerifiedCommandRecord[]; partialSummaryText: string; firstExecStartMs?: number;
  lastQueueMs?: number; partialModifiedFiles: Set<string>; priorBoundaryViolation: boolean;
  releaseOuterWriteLock: (() => void) | null;
  bindWriteLeaseSession?: (sessionId: string) => void;
  roleCfg: EffectiveRoleConfig;
  resolvedAgent?: string; permissions: PermissionRule[]; roleInstructions: string;
  attemptCandidates: ModelRef[]; lastError?: unknown; goAccountRotations: number; dispatchSeq: number;
  validatedAttachments?: ValidatedAttachment[];
  validatedContextFiles?: string[]; validatedWriteScope?: string[]; useCodeWorktree: boolean;
  isWriteTask: boolean; needsWriteLock: boolean; client: OpenCodeClient;
  combinedUpstreamContext?: string; fencedDiff?: string;
  currentAttemptSeq?: number;
}

export async function prepareModelsAndSkills(ctx: ExecCtx): Promise<void> {
  const { state, managed, input, config, roleCfg } = ctx;
  ensureRequestedSkillsTracked(managed);
  if (ctx.routing) managed.resolvedEffort = ctx.routing.resolvedEffort;
  if (input.attachments && input.attachments.length > 0) {
    ctx.validatedAttachments = validateTaskAttachments(managed.cwd, input.attachments, managed.workspaceRoots);
  }
  const client = await state.getClient();
  ctx.client = client;
  const resolvedModels = await state.models.resolveModelChain({
    directory: managed.cwd, role: ctx.resolvedRole, config, explicitModel: input.model,
    strictExplicitModel: input.strictExplicitModel, preferredVariant: ctx.routing!.preferredVariant,
    userConfigPath: getUserConfigPath(state.dataDir), signal: managed.abortController.signal,
  });
  if (resolvedModels.warnings.length > 0) ctx.warnings.push(...resolvedModels.warnings);
  if (
    input.effort && input.effort !== "auto" &&
    !resolvedModels.selected.variant &&
    roleCfg.variantsByEffort[ctx.routing!.resolvedEffort] === null
  ) {
    const modelLabel = `${resolvedModels.selected.providerID}/${resolvedModels.selected.modelID}`;
    ctx.routing!.reason = `${ctx.routing!.reason} Note: "${modelLabel}" has no configured variant for effort="${ctx.routing!.resolvedEffort}"; running at model default.`;
  }
  ctx.fallbackUsed = resolvedModels.fallbackUsed;
  ctx.fallbackReason = resolvedModels.fallbackReason;
  let candidates = resolvedModels.candidates.slice(0, config.maxFallbackAttempts);
  if (ctx.validatedAttachments && ctx.validatedAttachments.length > 0) {
    const liveCatalog = await state.models.listModels(managed.cwd, { signal: managed.abortController.signal });
    const catalogMap = new Map(liveCatalog.map((m) => [`${m.providerID}/${m.modelID}`, m]));
    const firstBefore = candidates[0];
    candidates = filterModelsForAttachments(candidates, catalogMap, ctx.validatedAttachments, ctx.warnings);
    if (firstBefore && candidates[0] && (firstBefore.providerID !== candidates[0].providerID || firstBefore.modelID !== candidates[0].modelID)) {
      ctx.fallbackUsed = true;
      ctx.fallbackReason = ctx.fallbackReason ?? "Primary model lacked required attachment input modality.";
    }
  }
  ctx.attemptCandidates = candidates;
  // G03: cooling-down configured candidates are filtered by the resolver before dispatch;
  // record them as skipped attempts so the ledger explains the fallback.
  {
    const candidateKeys = new Set(candidates.map((c) => `${c.providerID}/${c.modelID}`));
    const seenSkipped = new Set<string>();
    for (const rawModel of [roleCfg.model, ...roleCfg.fallbacks]) {
      try {
        const ref = parseModelString(rawModel);
        const key = `${ref.providerID}/${ref.modelID}`;
        if (candidateKeys.has(key) || seenSkipped.has(key)) continue;
        seenSkipped.add(key);
        if (state.cooldowns.isModelCoolingDown(ref.providerID, ref.modelID)) {
          recordSkippedAttempt(ctx.managed.attempts ??= [], { model: key, errorCategory: "rate_limit" });
        }
      } catch { /* unparseable configured refs are handled by routing validation elsewhere */ }
    }
  }
  const explicitSkills = input.skills ?? [];
  const shouldAutoSelect = config.autoSelectSkills && explicitSkills.length === 0;
  if (shouldAutoSelect || roleCfg.defaultSkills.length > 0 || explicitSkills.length > 0) {
    const ocSkills = await client.listSkills(managed.cwd, managed.abortController.signal).catch(() => []);
    const ocIdByLower = new Map(ocSkills.map((s) => [s.id.toLowerCase(), s.id]));
    const discovery = discoverSkills({
      cwd: managed.cwd, boundaryRoots: managed.workspaceRoots, pluginRoot: state.pluginRoot, opencodeSkills: ocSkills,
    });
    if (shouldAutoSelect) {
      ctx.routing!.autoSelectedSkills = autoSelectRelevantSkills(input.prompt, discovery.skills);
      // N22: Record auto-selected skills so fresh resumed/rotated sessions retain them.
      if (ctx.routing!.autoSelectedSkills.length > 0) {
        managed.requestedSkills = Array.from(
          new Set([...(managed.requestedSkills ?? []), ...ctx.routing!.autoSelectedSkills]),
        );
      }
    }
    const requestedSkills = Array.from(
      new Set([...roleCfg.defaultSkills, ...explicitSkills, ...ctx.routing!.autoSelectedSkills]),
    );
    if (requestedSkills.length > 0) {
      const loaded = loadSkillsForInjection(discovery.skills, requestedSkills);
      ctx.skillsInjected = loaded.injected.map((s) => s.name);
      ctx.skillsRecommended = loaded.recommended.map((s) => s.name);
      const injectedLower = new Set(ctx.skillsInjected.map((n) => n.toLowerCase()));
      ctx.nativeSkillAttachments = loaded.recommended
        .filter((s) => !injectedLower.has(s.name.toLowerCase()))
        .map((s) => ({ id: ocIdByLower.get(s.name.toLowerCase()) ?? s.name }));
      ctx.skillBodies = loaded.injected.map((s) => ({ name: s.name, content: s.content }));
      ctx.warnings.push(...loaded.warnings);
    }
  }
}

const execFileAsync = promisify(execFile);
const gitHeadCache = new Map<string, { value: string | undefined; ts: number }>();
const GIT_HEAD_CACHE_TTL_MS = 5_000;
const GIT_HEAD_CACHE_MAX = 64;

function cacheGitHead(cwd: string, value: string | undefined, ts: number): string | undefined {
  if (gitHeadCache.size >= GIT_HEAD_CACHE_MAX) gitHeadCache.clear();
  gitHeadCache.set(cwd, { value, ts });
  return value;
}

function hasGitAncestor(startDir: string): boolean {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 32; depth++) {
    if (fs.existsSync(path.join(cur, ".git"))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

export async function readGitHeadSummary(cwd: string): Promise<string | undefined> {
  const now = Date.now();
  const cached = gitHeadCache.get(cwd);
  if (cached && now - cached.ts < GIT_HEAD_CACHE_TTL_MS) return cached.value;
  if (!hasGitAncestor(cwd)) return cacheGitHead(cwd, undefined, now);
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-dir", "--short", "HEAD"], {
      cwd, encoding: "utf8", timeout: 500, env: readonlyGitEnv(),
    });
    const [gitDir = "", sha = ""] = stdout.trim().split(/\r?\n/);
    if (!sha) return cacheGitHead(cwd, undefined, now);
    let branch = "";
    try {
      const headRaw = await fs.promises.readFile(path.resolve(cwd, gitDir, "HEAD"), "utf8");
      const m = headRaw.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
      if (m?.[1]) branch = m[1].trim();
    } catch { /* detached or unreadable HEAD file */ }
    const value = branch ? `${sha} (${branch})` : sha;
    return cacheGitHead(cwd, value, now);
  } catch {
    return cacheGitHead(cwd, undefined, now);
  }
}

export type DefaultWriteAgentLookup = { ok: true; agent?: string } | { ok: false };

export async function lookupDefaultWriteAgent(
  client: OpenCodeClient, cwd: string, baseRole: RoleName, signal: AbortSignal,
): Promise<DefaultWriteAgentLookup> {
  if (!isWriteRole(baseRole)) return { ok: true };
  try {
    const agents = await client.listAgents(cwd, AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    const buildAgent = agents.find(
      (a) => (a.id?.trim() || a.name?.trim() || "").toLowerCase() === "build" && a.mode !== "subagent",
    );
    return buildAgent ? { ok: true, agent: buildAgent.id?.trim() || "build" } : { ok: true };
  } catch {
    return { ok: false };
  }
}

export async function resolveDefaultWriteAgent(
  client: OpenCodeClient, cwd: string, baseRole: RoleName, signal: AbortSignal,
): Promise<string | undefined> {
  const lookup = await lookupDefaultWriteAgent(client, cwd, baseRole, signal);
  return lookup.ok ? lookup.agent : undefined;
}

export async function preparePermissionsAndInstructions(ctx: ExecCtx): Promise<void> {
  const { state, managed, input, config, roleCfg, baseRole, resolvedRole } = ctx;
  const permissions = compileRolePermissions(baseRole, {
    allowedWriteGlobs: roleCfg.allowedWriteGlobs, allowedShellPatterns: roleCfg.allowedShellPatterns,
    extraMcpAllows: roleCfg.extraMcpAllows, writeScope: ctx.validatedWriteScope,
  });
  ctx.permissions = permissions;
  const explicitOrConfiguredAgent = input.agent?.trim() || roleCfg.agent || undefined;
  const resolvedAgent = explicitOrConfiguredAgent
    ?? await resolveDefaultWriteAgent(ctx.client, managed.cwd, baseRole, managed.abortController.signal);
  ctx.resolvedAgent = resolvedAgent;
  managed.agent = resolvedAgent;
  managed.permissionHash = computePermissionHash(
    permissions, config.strictModelPolicy, [roleCfg.model, ...roleCfg.fallbacks],
    {
      allowAdHocModelOverride: config.allowAdHocModelOverride,
      agent: resolvedAgent ?? null,
      variantsByEffort: roleCfg.variantsByEffort,
    },
  );
  ctx.roleInstructions = buildRoleInstructions(baseRole, {
    roleDisplayName: resolvedRole, customInstructions: roleCfg.instructions ?? undefined,
    outputFormat: input.outputFormat ?? roleCfg.outputFormat, contextFiles: ctx.validatedContextFiles,
    ...(input.outputContract ? { outputContract: input.outputContract } : {}),
    writeScope: ctx.validatedWriteScope,
    allowedShellPatterns: isCodeWriteRole(baseRole) ? roleCfg.allowedShellPatterns : undefined,
    recommendedSkills: ctx.skillsRecommended,
    upstreamContext: ctx.combinedUpstreamContext, fencedDiff: ctx.fencedDiff,
    gitHead: await readGitHeadSummary(managed.cwd),
  });
  ctx.needsWriteLock = !ctx.useCodeWorktree && isWriteRole(baseRole);
  if (ctx.needsWriteLock) {
    const owned = await acquireSharedWriteOwnership(state, {
      taskId: managed.taskId,
      dir: managed.cwd,
      writeScope: ctx.validatedWriteScope ?? [],
      workspaceRoots: managed.workspaceRoots,
      signal: managed.abortController.signal,
      isSessionUnconfirmed: () =>
        Boolean(managed.needsReconciliation || (managed.sessionId && managed.confirmedSessionTerminal === false)),
      onLeaseReleased: () => {
        if (managed.writeLeaseId === owned.leaseId) managed.writeLeaseId = undefined;
      },
    });
    managed.writeLeaseId = owned.leaseId;
    ctx.releaseOuterWriteLock = owned.release;
    ctx.bindWriteLeaseSession = owned.bindSession;
  }
}

export function cooldownAction(
  ctx: ExecCtx, chosenModel: ModelRef, attempt: number, modelBaseKey: string, phase: "queued" | "slot",
): "skip" | undefined {
  const { state, attemptCandidates, warnings } = ctx;
  // A07: Re-check live cooldown right before dispatch after waiting on locks/slots.
  if (!state.cooldowns.isModelCoolingDown(chosenModel.providerID, chosenModel.modelID)) return;
  const hasAnotherReady = attemptCandidates
    .slice(attempt + 1)
    .some((c) => !state.cooldowns.isModelCoolingDown(c.providerID, c.modelID));
  if (hasAnotherReady) {
    const where = phase === "queued" ? "task was queued" : "waiting for slot";
    warnings.push(`Model "${modelBaseKey}" entered rate-limit cooldown while ${where}; advancing to next fallback.`);
    ctx.fallbackUsed = true;
    return "skip";
  }
  const remSecs = Math.max(1, Math.ceil(state.cooldowns.remainingMs(chosenModel.providerID, chosenModel.modelID) / 1000));
  if (phase === "queued") {
    throw new Error(
      `All configured models for role "${ctx.resolvedRole}" entered rate-limit cooldown while task was queued; retry in ~${remSecs}s.`,
    );
  }
  throw new Error(`Model "${modelBaseKey}" entered rate-limit cooldown while waiting for slot; retry in ~${remSecs}s.`);
}

export function buildTurnParams(
  ctx: ExecCtx, sessionId: string, modelStr: string, attempt: number, queueMs: number, execStartMs: number,
  onPreDirty: (snap: Map<string, string>) => void,
  onPartial: (ev: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] }) => void,
) {
  return {
    client: ctx.client, managed: ctx.managed, sessionId, execDir: ctx.execDir, promptText: ctx.input.prompt,
    attempt,
    files: ctx.validatedAttachments?.map((a) => a.fileAttachment),
    revalidateFiles:
      ctx.input.attachments && ctx.input.attachments.length > 0
        ? () => validateTaskAttachments(ctx.managed.cwd, ctx.input.attachments!, ctx.managed.workspaceRoots).map((a) => a.fileAttachment)
        : undefined,
    skills: ctx.nativeSkillAttachments.length > 0 ? ctx.nativeSkillAttachments : undefined,
    sendPrompt: true, resolvedRole: ctx.resolvedRole, baseRole: ctx.baseRole, modelStr,
    fallbackUsed: ctx.fallbackUsed, fallbackReason: ctx.fallbackReason, routing: ctx.routing,
    skillsInjected: ctx.skillsInjected, skillsRecommended: ctx.skillsRecommended,
    allowedWriteGlobs: ctx.roleCfg.allowedWriteGlobs, writeScope: ctx.validatedWriteScope,
    maxOutputChars: ctx.maxOutputChars, logPath: ctx.logPath, warnings: ctx.warnings,
    queueMs, execStartMs, priorTokens: ctx.accTokens, priorCostUsd: ctx.accCostUsd, priorTokenPresence: ctx.managed.tokenPresence,
    priorModifiedFiles: ctx.partialModifiedFiles, priorBoundaryViolation: ctx.priorBoundaryViolation,
    priorSkillsUsed: ctx.partialSkillsUsed, priorVerifiedCommands: ctx.partialVerifiedCommands,
    onPreDirtySnapshot: onPreDirty, onPartialEvidence: onPartial,
  };
}

export function safeRunLogAppend(
  state: RunnerState, taskId: string, entry: RunLogEntry, warnings?: string[],
): void {
  if (entry.type === "start" || entry.type === "progress") notifyTaskProgress(state, taskId);
  try {
    state.runLogs.append(taskId, entry);
  } catch (err) {
    warnings?.push(
      `Run log write failed (${redactText((err as Error)?.message ?? String(err))}); task result preserved.`,
    );
  }
}

export interface TerminalFailureOptions {
  taskId: string; sessionId?: string; role: RoleId; baseRole: RoleName; modelUsed: string;
  fallbackUsed: boolean; fallbackReason?: string; startedAt: number; queueMs?: number; executionMs?: number;
  timeoutMs: number; stallThresholdMs?: number; signal: AbortSignal; err: unknown; logPath: string;
  toolCount: number; tokens: TokenUsage; costUsd: number; skillsInjected?: string[]; skillsUsed?: string[];
  partialSummary?: string; maxOutputChars?: number; structured?: StructuredTaskOutput;
  progress?: TaskProgressInfoLike; filesChanged: string[]; boundaryViolation?: boolean;
  worktreePath?: string; warnings: string[]; routing?: RoutingDecision;
  tokenPresence?: import("../run-log-lock.js").PersistedTokenPresence;
  attempts?: import("../run-log-lock.js").PersistedAttemptRecord[];
  executionStartedAt?: number;
}

type TaskProgressInfoLike = NonNullable<TaskResult["progress"]>;

function resolveFailureStatus(opts: TerminalFailureOptions): TaskStatus {
  if (opts.boundaryViolation === true) return "failed";
  if (opts.signal.reason === "timeout") return "timed_out";
  if (opts.signal.aborted) return "cancelled";
  return "failed";
}

function resolveFailureMessage(opts: TerminalFailureOptions): string {
  if (opts.signal.reason !== "timeout") {
    return redactText(opts.err instanceof Error ? opts.err.message : String(opts.err));
  }
  if (opts.executionMs === undefined) {
    return `Task timed out while queued after ${opts.timeoutMs}ms`;
  }
  if (!opts.progress) {
    return `Task timed out after ${opts.timeoutMs}ms`;
  }
  const p = opts.progress;
  const stallCap = opts.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
  const unresponsive = p.lastEventAgeMs >= stallCap && p.activeTools === 0 && p.activeBackgroundJobs === 0;
  const baseMsg = unresponsive
    ? `Task timed out after ${opts.timeoutMs}ms of execution (unresponsive for ${Math.round(p.lastEventAgeMs / 1000)}s, phase=${p.phase}, tools=${opts.toolCount})`
    : `Task timed out after ${opts.timeoutMs}ms of execution (phase=${p.phase}, reasoningChars=${p.reasoningChars}, outputChars=${p.outputChars}, tools=${opts.toolCount})`;
  return opts.boundaryViolation === true
    ? `${baseMsg}; boundary audit also detected disallowed workspace file change(s)`
    : baseMsg;
}

function truncatePartialOutput(opts: TerminalFailureOptions): { summary: string; truncated: boolean } {
  return opts.partialSummary?.trim()
    ? truncateSummary(redactText(opts.partialSummary), opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS, opts.logPath)
    : { summary: "", truncated: false };
}

/** Keeps only present optional TaskResult fields so the emitted object matches the original conditional spreads. */
function presentFailureOptionals(entries: Partial<TaskResult>): Partial<TaskResult> {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined && value !== ""),
  ) as Partial<TaskResult>;
}

function buildFailureTaskResult(
  opts: TerminalFailureOptions, status: TaskStatus, finalError: string,
  boundaryViolation: boolean, truncatedPartial: { summary: string; truncated: boolean },
): TaskResult {
  const skillsUsed = opts.skillsUsed && opts.skillsUsed.length > 0 ? opts.skillsUsed : undefined;
  return {
    taskId: opts.taskId, sessionId: opts.sessionId, role: opts.role, baseRole: opts.baseRole, status,
    modelUsed: opts.modelUsed, fallbackUsed: opts.fallbackUsed,
    ...presentFailureOptionals({ fallbackReason: opts.fallbackReason }),
    durationMs: Date.now() - opts.startedAt,
    ...presentFailureOptionals({ queueMs: opts.queueMs, executionMs: opts.executionMs }),
    skillsInjected: opts.skillsInjected ?? [],
    ...presentFailureOptionals({ skillsUsed }),
    summary: truncatedPartial.summary, truncated: truncatedPartial.truncated,
    logPath: opts.logPath, toolCount: opts.toolCount, tokens: opts.tokens, costUsd: opts.costUsd,
    costProvenance: opts.costUsd > 0 ? "measured" : "unknown",
    filesChanged: opts.filesChanged,
    ...presentFailureOptionals({ worktreePath: opts.worktreePath, structured: opts.structured }),
    warnings: opts.warnings, error: finalError,
    errorCategory: classifyErrorCategory({ status, error: finalError, boundaryViolation }),
    ...presentFailureOptionals({
      boundaryViolation: boundaryViolation ? true : undefined,
      progress: opts.progress,
      routing: opts.routing,
    }),
    ...(opts.tokenPresence ? { tokenPresence: opts.tokenPresence } : {}),
    ...(opts.attempts && opts.attempts.length > 0 ? { attempts: cloneAttempts(opts.attempts) } : {}),
    ...(opts.executionStartedAt !== undefined ? { executionStartedAt: opts.executionStartedAt } : {}),
  } as TaskResult;
}

export function buildTerminalFailureResult(opts: TerminalFailureOptions): {
  status: TaskStatus; finalError: string; result: TaskResult;
} {
  const status = resolveFailureStatus(opts);
  const finalError = resolveFailureMessage(opts);
  const boundaryViolation = opts.boundaryViolation === true;
  const truncatedPartial = truncatePartialOutput(opts);
  const result = buildFailureTaskResult(opts, status, finalError, boundaryViolation, truncatedPartial);
  return { status, finalError, result };
}

export function computePermissionHash(
  permissions: PermissionRule[],
  strictModelPolicy: boolean,
  allowedModels: string[],
  opts: {
    allowAdHocModelOverride?: boolean;
    agent?: string | null;
    variantsByEffort?: EffectiveRoleConfig["variantsByEffort"];
  } = {},
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        permissions,
        strictModelPolicy,
        allowAdHocModelOverride: opts.allowAdHocModelOverride === true,
        allowedModels,
        agent: opts.agent ?? null,
        ...(opts.variantsByEffort !== undefined ? { variantsByEffort: opts.variantsByEffort } : {}),
      }),
    )
    .digest("hex")
    .slice(0, 16);
}
