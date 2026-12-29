import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EffectiveConfig, EffectiveRoleConfig } from "../config/schema.js";
import { OpenCodeHttpError, type OpenCodeClient, type PromptSkillAttachment } from "../opencode/client.js";
import { auditCoderDiff, auditWriterDiff } from "../roles.js";
import type { RunLogEntry } from "../run-log.js";
import { isPathInsideDir, parseModelString, redactText, resolveCanonicalPath } from "../security.js";
import { discoverSkills, loadSkillsForInjection } from "../skills.js";
import type { RecordedCommand } from "../structured-verification.js";
import type { EffortLevel, TaskResult, VerifiedCommandRecord } from "../types.js";
import { emptyTokens, toInstructionSkillKey } from "./helpers.js";
import { extractAssistantOutput } from "./output.js";
import { leadWithAuditWarning } from "./persisted-record.js";
import { persistTask } from "./recovery.js";
import { accumulateMessageTokens } from "./turn-helpers.js";
import type { ManagedTask, RunnerState } from "./types.js";
import { auditSessionFiles } from "./write-audit.js";
import { cleanupWorktree, withTempIndex } from "./worktree.js";

export type RotationReason =
  "policy_or_model_drift" | "context_saturated" | "session_unarchive_failed" | "session_unavailable" | "worktree_removed";

export interface SteerTaskResult {
  taskId: string; sessionId: string; status: string; delivery: "steer" | "queue";
  sessionReused: boolean; rotatedSession?: boolean; rotationReason?: RotationReason;
}

const CONTEXT_SATURATION_THRESHOLD = 0.8;

const MAX_PARTIAL_COMMANDS = 30;
const MAX_PARTIAL_SKILLS = 50;
const MAX_PARTIAL_SUMMARY_CHARS = 8_000;
const RESUME_WORKTREE_CLEANUP_STATUSES: ReadonlySet<string> = new Set(["completed", "empty"]);

/** Resume preparation shares the task timeout budget, clamped so a hung client cannot block forever. */
export function resumePrepTimeout(timeoutMsOverride?: number): number {
  return Math.max(50, Math.min(1_800_000, Math.trunc(timeoutMsOverride ?? 120_000)));
}

/** Race a prep await against the prepared AbortSignal so getClient/reconcile cannot overrun the budget. */
export function raceResumePrepWithAbort<T>(promise: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error(message)));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

/** Diagnostic log appends must never strand a resumed task that is already persisted as queued/running. */
export function appendResumeRunLogSafely(state: RunnerState, taskId: string, entry: RunLogEntry, warnings: string[]): void {
  try {
    state.runLogs.append(taskId, entry);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? "append error";
    warnings.push(
      `Failed to append diagnostic "${entry.type}" run-log entry for task "${taskId}" (${code}); task execution continues.`,
    );
  }
}

function verifiedCommandIdentity(command: VerifiedCommandRecord): string {
  const identity = (command as RecordedCommand).commandHash ?? command.command;
  return `${identity}\u0000${command.exitCode ?? ""}\u0000${command.status ?? ""}`;
}

/** Merge REST-context and SSE verified commands without dropping SSE failures. */
export function mergeVerifiedCommandEvidence(
  rest: VerifiedCommandRecord[],
  sse: VerifiedCommandRecord[],
): VerifiedCommandRecord[] {
  const all: VerifiedCommandRecord[] = [];
  const seen = new Set<string>();
  for (const command of [...rest, ...sse]) {
    if (!command || typeof command.command !== "string" || !command.command.trim()) continue;
    const identity = verifiedCommandIdentity(command);
    if (seen.has(identity)) continue;
    seen.add(identity);
    all.push({ ...command, command: redactText(command.command).slice(0, 300) });
  }
  if (all.length <= MAX_PARTIAL_COMMANDS) return all;
  // N15: Prioritize retaining nonzero exit-code failures within the bounded evidence window.
  const failures = all.filter((c) => typeof c.exitCode === "number" && c.exitCode !== 0);
  if (failures.length === 0) return all.slice(0, MAX_PARTIAL_COMMANDS);
  if (failures.length >= MAX_PARTIAL_COMMANDS) return failures.slice(0, MAX_PARTIAL_COMMANDS);
  const retained = new Set(failures);
  const out: VerifiedCommandRecord[] = [];
  let nonFailureBudget = MAX_PARTIAL_COMMANDS - failures.length;
  for (const cmd of all) {
    if (retained.has(cmd)) {
      out.push(cmd);
    } else if (nonFailureBudget > 0) {
      out.push(cmd);
      nonFailureBudget--;
    }
  }
  return out;
}

export function boundedSkillsUsed(skills: Iterable<string>): string[] {
  return Array.from(skills, (skill) => redactText(skill)).slice(0, MAX_PARTIAL_SKILLS);
}

interface ResumePartialOptions {
  rotatedSession: boolean;
  capturedBaseline?: { count: number; ids: Set<string> };
  ssePartial?: { skillsUsed: Set<string>; verifiedCommands: VerifiedCommandRecord[] };
}

/** Preserve bounded partial evidence from both REST context and SSE when a resumed turn fails. */
export function absorbResumePartialEvidence(
  partialMsgs: unknown[],
  opts: ResumePartialOptions,
  partialSkillsUsed: Set<string>,
): {
  partialTokens: ReturnType<typeof emptyTokens>;
  partialCostUsd: number;
  partialSummary: string;
  partialVerifiedCommands: VerifiedCommandRecord[];
} {
  const result = {
    partialTokens: emptyTokens(), partialCostUsd: 0, partialSummary: "",
    partialVerifiedCommands: [] as VerifiedCommandRecord[],
  };
  for (const skill of opts.ssePartial?.skillsUsed ?? []) partialSkillsUsed.add(redactText(skill));
  const sseCommands = opts.ssePartial?.verifiedCommands ?? [];
  let restCommands: VerifiedCommandRecord[] = [];
  const shouldExtract = partialMsgs.length > 0 && (opts.rotatedSession || Boolean(opts.capturedBaseline));
  if (shouldExtract) {
    const baselineOpts = opts.capturedBaseline
      ? { baselineMessageCount: opts.capturedBaseline.count, baselineMessageIds: opts.capturedBaseline.ids }
      : {};
    const extracted = extractAssistantOutput(partialMsgs, baselineOpts);
    result.partialTokens = extracted.tokens;
    result.partialCostUsd = extracted.costUsd;
    if (extracted.text.trim()) {
      result.partialSummary = redactText(extracted.text).slice(0, MAX_PARTIAL_SUMMARY_CHARS);
    }
    for (const skill of extracted.skillsUsed) partialSkillsUsed.add(redactText(skill));
    restCommands = extracted.verifiedCommands;
  }
  result.partialVerifiedCommands = mergeVerifiedCommandEvidence(restCommands, sseCommands);
  return result;
}

interface ResumeFileAuditOptions {
  state: RunnerState; managed: ManagedTask; client: OpenCodeClient; sessionId: string;
  baseRole: ManagedTask["baseRole"]; execDir: string; allowedWriteGlobs: string[]; writeScope?: string[];
  preDirtySnapshot?: Map<string, string>; turnStartedAtMs?: number; warnings: string[];
}

export async function collectResumeFileAudit(
  opts: ResumeFileAuditOptions,
): Promise<{ filesChanged: string[]; boundaryViolation: boolean }> {
  const audit = await auditSessionFiles(opts.state, {
    client: opts.client, managed: opts.managed, sessionId: opts.sessionId, baseRole: opts.baseRole,
    execDir: opts.execDir, allowedWriteGlobs: opts.allowedWriteGlobs, writeScope: opts.writeScope,
    sessionTouchedPaths: Array.from(opts.managed.confirmedTouchedPaths),
    preDirtySnapshot: opts.preDirtySnapshot, turnStartedAtMs: opts.turnStartedAtMs,
    signal: AbortSignal.timeout(2000), warnings: opts.warnings,
  });
  return { filesChanged: audit.filesChanged, boundaryViolation: audit.boundaryViolation };
}

/**
 * Worktree diff plus prior-turn paths it cannot show (e.g. gitignored files) that still exist.
 * Returns undefined when remediation is unprovable: no recorded paths, or one outside the worktree.
 */
function collectRemediationPaths(root: string, execDir: string, baseRef: string, priorFiles: string[]): string[] | undefined {
  const prior = priorFiles.map((file) => path.resolve(execDir, file));
  if (prior.length === 0 || priorFiles.some((file, i) => path.isAbsolute(file) || !isPathInsideDir(prior[i], root))) return undefined;
  return withTempIndex(root, (env) => {
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe", timeout: 30_000 })
      .split("\0").filter(Boolean);
    git(["add", "-A"]);
    const diff = git(["diff", "--cached", "--name-only", "--no-renames", "--no-relative", "-z", baseRef, "--"]);
    const existing = prior.filter((file) => fs.lstatSync(file, { throwIfNoEntry: false }))
      .map((file) => path.relative(root, file).split(path.sep).join("/"));
    // A base-tree file absent from the diff is unchanged (restored); any other survivor must be audited.
    const inBase = new Set(existing.length === 0 ? [] : git(["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "--full-tree", baseRef, "--", ...existing]));
    return [...diff, ...existing.filter((file) => !inBase.has(file))];
  });
}

/**
 * A worktree violation recorded by an earlier turn stays sticky until neither the live worktree diff nor any
 * surviving prior path is out of scope. `result` must reflect only the current turn's own audit.
 */
export function reauditInheritedWorktreeViolation(
  managed: ManagedTask, result: TaskResult, execDir: string, allowedWriteGlobs: string[], priorFilesChanged: string[],
  auditIncomplete = false,
): TaskResult {
  // An incomplete audit may have missed writes that no later diff can show, so it never clears.
  if (auditIncomplete) result = { ...result, warnings: leadWithAuditWarning(result.warnings, true) };
  if (result.boundaryViolation) return result;
  if (!auditIncomplete) try {
    const root = resolveCanonicalPath(managed.worktreePath!);
    const realExecDir = resolveCanonicalPath(execDir);
    const baseRef = managed.worktreeBaselineTree ?? managed.worktreeBaseRevision ?? "HEAD";
    const changed = collectRemediationPaths(root, realExecDir, baseRef, priorFilesChanged)
      ?.map((file) => path.relative(realExecDir, path.join(root, file)));
    if (changed) {
      const audit = managed.baseRole === "writer"
        ? auditWriterDiff(execDir, changed, allowedWriteGlobs, managed.writeScope)
        : auditCoderDiff(execDir, changed, managed.writeScope, allowedWriteGlobs);
      if (audit.violations.length === 0) return result;
    }
  } catch { /* an unverifiable worktree keeps the violation */ }
  const { pendingQuestion: _dropped, ...rest } = result;
  return {
    ...rest, status: "failed", boundaryViolation: true, errorCategory: "boundary_violation",
    error: "Boundary violation from an earlier turn: out-of-scope changes remain or their removal cannot be verified.",
  };
}

export interface ResumeSkillPlan {
  skillsInjected: string[];
  skillsRecommended: string[];
  nativeSkillAttachments: PromptSkillAttachment[];
  skillBodies: Array<{ name: string; content: string }>;
  warnings: string[];
}

/** Rebuild the skill set for a rotated session from current role defaults plus recorded task skills. */
export async function planResumedSkills(opts: {
  state: RunnerState;
  client: OpenCodeClient;
  managed: ManagedTask;
  roleDefaultSkills: string[];
  signal: AbortSignal;
}): Promise<ResumeSkillPlan> {
  const { managed } = opts;
  const warnings: string[] = [];
  const requested = new Set<string>(opts.roleDefaultSkills);
  const autoSelected = managed.result?.routing?.autoSelectedSkills ?? [];
  if (managed.requestedSkills !== undefined) {
    for (const skill of managed.requestedSkills) requested.add(skill);
    for (const skill of autoSelected) requested.add(skill);
  } else if (autoSelected.length > 0) {
    for (const skill of autoSelected) requested.add(skill);
  } else {
    warnings.push(
      `Resumed task "${managed.taskId}" predates task-specific skill tracking; re-injected only current role default skills.`,
    );
  }
  if (requested.size === 0) {
    return { skillsInjected: [], skillsRecommended: [], nativeSkillAttachments: [], skillBodies: [], warnings };
  }
  const opencodeSkills = await opts.client.listSkills(managed.cwd, opts.signal).catch(() => []);
  const ocIdByLower = new Map(opencodeSkills.map((s) => [s.id.toLowerCase(), s.id]));
  const discovery = discoverSkills({
    cwd: managed.cwd,
    boundaryRoots: managed.workspaceRoots,
    pluginRoot: opts.state.pluginRoot,
    opencodeSkills,
  });
  const loaded = loadSkillsForInjection(discovery.skills, Array.from(requested));
  warnings.push(...loaded.warnings);
  const skillsInjected = loaded.injected.map((skill) => skill.name);
  const injectedLower = new Set(skillsInjected.map((n) => n.toLowerCase()));
  const nativeSkillAttachments = loaded.recommended
    .filter((s) => !injectedLower.has(s.name.toLowerCase()))
    .map((s) => ({ id: ocIdByLower.get(s.name.toLowerCase()) ?? s.name }));
  return {
    skillsInjected,
    skillsRecommended: loaded.recommended.map((skill) => skill.name),
    nativeSkillAttachments,
    skillBodies: loaded.injected.map((skill) => ({ name: skill.name, content: skill.content })),
    warnings,
  };
}

export async function injectResumedSkillInstructions(
  client: OpenCodeClient,
  sessionId: string,
  plan: ResumeSkillPlan,
  signal: AbortSignal,
): Promise<void> {
  for (const skill of plan.skillBodies) {
    await client.putSessionInstruction(sessionId, toInstructionSkillKey(skill.name), skill.content, signal);
  }
}

/** Only remove a clean worktree on terminal completion; needs_input and resumable outcomes keep it. */
export function cleanupResumeWorktreeIfComplete(state: RunnerState, managed: ManagedTask, status: string, warnings: string[]): void {
  if (!managed.worktreePath || managed.needsReconciliation) return;
  if (!RESUME_WORKTREE_CLEANUP_STATUSES.has(status)) return;
  try {
    cleanupWorktree(state, managed.taskId, { allowFinalizing: managed.confirmedSessionTerminal === true });
  } catch (err) {
    warnings.push(
      `Kept worktree "${managed.worktreePath}" for task "${managed.taskId}": ${redactText((err as Error).message)}`,
    );
  }
}

function normalizeResumeEffort(value: unknown): EffortLevel | undefined {
  return value === "fast" || value === "balanced" || value === "deep" ? value : undefined;
}

export function resolveResumePreferredVariant(
  managed: ManagedTask,
  roleCfg: EffectiveRoleConfig,
  rotationReason?: RotationReason,
): string | undefined {
  const effort = normalizeResumeEffort(managed.resolvedEffort ?? managed.result?.routing?.resolvedEffort);
  if (effort && Object.prototype.hasOwnProperty.call(roleCfg.variantsByEffort ?? {}, effort)) {
    const mapped = roleCfg.variantsByEffort?.[effort];
    return typeof mapped === "string" && mapped.trim() ? mapped.trim() : undefined;
  }
  let previousVariant: string | undefined;
  let previousBaseKey: string | undefined;
  if (managed.modelUsed) {
    try {
      const parsed = parseModelString(managed.modelUsed);
      previousVariant = parsed.variant;
      previousBaseKey = `${parsed.providerID}/${parsed.modelID}`;
    } catch { /* ignore malformed legacy modelUsed */ }
  }
  let primaryBaseKey: string | undefined;
  let configuredVariant: string | undefined;
  try {
    const primary = parseModelString(roleCfg.model);
    primaryBaseKey = `${primary.providerID}/${primary.modelID}`;
    configuredVariant = primary.variant ?? roleCfg.variant ?? undefined;
  } catch { /* ignore malformed configured primary model */ }
  if (!previousVariant || !primaryBaseKey || previousBaseKey !== primaryBaseKey) return undefined;
  if (configuredVariant && configuredVariant !== previousVariant) return configuredVariant;
  if (rotationReason === "policy_or_model_drift" && !configuredVariant) return undefined;
  return previousVariant;
}

export function isResumeModelAuthorized(
  config: EffectiveConfig,
  roleCfg: EffectiveRoleConfig,
  modelUsed: string,
): boolean {
  const allowedBaseKeys = new Set<string>();
  for (const rawModel of [roleCfg.model, ...roleCfg.fallbacks]) {
    const key = extractModelBaseKey(rawModel);
    if (key) allowedBaseKeys.add(key);
  }
  const previousKey = extractModelBaseKey(modelUsed);
  return Boolean(previousKey) && (config.allowAdHocModelOverride || allowedBaseKeys.has(previousKey!));
}

function extractModelBaseKey(modelStr: string | undefined): string | undefined {
  if (!modelStr) return undefined;
  try {
    const ref = parseModelString(modelStr);
    return `${ref.providerID}/${ref.modelID}`;
  } catch {
    return undefined;
  }
}

export function isPrevModelCoolingDown(state: RunnerState, modelUsed: string): boolean {
  if (!modelUsed) return false;
  try {
    const parsed = parseModelString(modelUsed);
    return state.cooldowns.isModelCoolingDown(parsed.providerID, parsed.modelID);
  } catch {
    return false;
  }
}

export function assertResumedModelNotCoolingDown(state: RunnerState, modelUsed: string): void {
  let parsed: ReturnType<typeof parseModelString>;
  try {
    parsed = parseModelString(modelUsed);
  } catch {
    return;
  }
  if (!state.cooldowns.isModelCoolingDown(parsed.providerID, parsed.modelID)) return;
  const remainingSecs = Math.max(
    1, Math.ceil(state.cooldowns.remainingMs(parsed.providerID, parsed.modelID) / 1000),
  );
  throw new Error(
    `Model "${parsed.providerID}/${parsed.modelID}" entered rate-limit cooldown while resumed task waited for slots; retry in ~${remainingSecs}s.`,
  );
}

function readLatestNativeContextTokens(messages: unknown[]): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const info = (msg.info && typeof msg.info === "object" ? msg.info : msg) as Record<string, unknown>;
    const role = info.role ?? msg.role;
    if (role !== "assistant") continue;
    const tok = emptyTokens();
    accumulateMessageTokens(tok, info.tokens ?? msg.tokens);
    const activeContext = tok.input + tok.cacheRead + tok.cacheWrite;
    if (activeContext > 0) return activeContext;
  }
  return null;
}

async function resolveContextLimit(state: RunnerState, cwd: string, modelUsed: string, signal: AbortSignal): Promise<number | undefined> {
  const baseKey = extractModelBaseKey(modelUsed);
  if (!baseKey) return undefined;
  try {
    const list = await state.models.listModels(cwd, { signal });
    const match = list.find((m) => `${m.providerID}/${m.modelID}` === baseKey);
    return typeof match?.contextLimit === "number" && match.contextLimit > 0 ? match.contextLimit : undefined;
  } catch {
    return undefined;
  }
}

export async function verifySessionReusable(opts: {
  state: RunnerState;
  client: OpenCodeClient;
  sessionId: string;
  cwd: string;
  modelUsed: string;
  signal: AbortSignal;
}): Promise<{ reusable: true } | { reusable: false; reason: RotationReason; warning: string }> {
  const { state, client, sessionId, cwd, modelUsed, signal } = opts;
  try {
    const contextLimit = await resolveContextLimit(state, cwd, modelUsed, signal);
    if (contextLimit && typeof client.getSessionContext === "function") {
      const messages = await client.getSessionContext(sessionId, signal);
      const usedTokens = readLatestNativeContextTokens(messages);
      if (usedTokens !== null && usedTokens / contextLimit >= CONTEXT_SATURATION_THRESHOLD) {
        const pct = Math.round((usedTokens / contextLimit) * 100);
        return {
          reusable: false,
          reason: "context_saturated",
          warning: `Native session context usage reached ${pct}% (${usedTokens}/${contextLimit} tokens); rotated to a fresh OpenCode session.`,
        };
      }
    }
  } catch (err) {
    if (signal.aborted) throw err;
    if (err instanceof OpenCodeHttpError && (err.status === 404 || err.status === 410)) {
      return {
        reusable: false,
        reason: "session_unavailable",
        warning: `Previous OpenCode session "${sessionId}" is no longer available (HTTP ${err.status}); rotated to a fresh session.`,
      };
    }
  }
  if (typeof client.updateSession === "function") {
    try {
      await client.updateSession(sessionId, { archived: false }, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      return {
        reusable: false,
        reason: "session_unarchive_failed",
        warning: `Failed to unarchive OpenCode session "${sessionId}" (${redactText((err as Error).message)}); rotated to a fresh session.`,
      };
    }
  }
  return { reusable: true };
}

export function isStateTaskActive(state: RunnerState, taskId: string): boolean {
  const task = state.tasks.get(taskId);
  if (!task) return false;
  return task.status === "queued" || task.status === "running" ||
    task.status === "needs_input" || state.resumingTasks.has(taskId);
}

export async function archiveOrphanedFreshSession(
  client: OpenCodeClient | undefined,
  sessionId: string | undefined,
): Promise<void> {
  if (sessionId && client) {
    await client.updateSession(sessionId, { archived: true }).catch(() => undefined);
  }
}

/** Durably reserve the next monotonic turnGeneration before creating a rotated OpenCode session. */
export function reserveRotatedTurnGeneration(state: RunnerState, t: ManagedTask): number {
  const nextGen = ++t.turnGeneration;
  try {
    persistTask(state, t, t.result, { strict: true });
    return nextGen;
  } catch (err) {
    t.turnGeneration--;
    throw err;
  }
}
