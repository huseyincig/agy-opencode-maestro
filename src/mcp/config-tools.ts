import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  applyRoleConfigPatch, getUserConfigPath, getWorkspaceConfigPath, loadEffectiveConfig, type EffectiveRoleConfig,
} from "../config.js";
import { buildGlobalSettings, formatRoleSummary, toSafeRoleSummary } from "../config/display.js";
import { controlCenterLauncher, type ControlCenterLauncher } from "../control-center-launcher.js";
import {
  collectRoleModelRefs, evaluateGoAccountOrderWarnings, evaluateRoleModelHealth,
  formatUnavailableRoleWarning, hasMissingConfiguredProvider, type ModelCatalogService, type RoleModelHealthSummary,
} from "../models.js";

export { toSafeRoleSummary } from "../config/display.js";
import type { OpenCodeClient } from "../opencode/client.js";
import type { OpenCodeDaemonManager } from "../opencode/daemon.js";
import { compileRolePermissions } from "../roles.js";
import type { RunLogStore } from "../run-log.js";
import type { TaskRunner } from "../runner.js";
import { parseModelString, redactText } from "../security.js";
import { discoverSkills, findSkills } from "../skills.js";
import { ROLE_NAMES, type RoleName } from "../types.js";
import { PLUGIN_VERSION } from "../version.js";
import { errorResult, jsonResult, OutputFormatEnum, RoleEnum } from "./schemas.js";

export interface ConfigToolDeps {
  server: McpServer; dataDir: string; pluginRoot?: string;
  daemon: OpenCodeDaemonManager; models: ModelCatalogService; runner: TaskRunner; runLogs: RunLogStore;
  getClient: () => Promise<OpenCodeClient>; awaitRootsReady: () => Promise<void>;
  getMcpRoots: () => string[]; resolveToolCwd: (explicitCwd?: string) => string;
  controlCenterLauncher?: ControlCenterLauncher;
}

/** Shape shared by every MCP tool handler result in this package. */
export type ToolResult = ReturnType<typeof jsonResult>;

interface ConfigHandlerContext {
  dataDir: string; pluginRoot?: string;
  daemon: OpenCodeDaemonManager; models: ModelCatalogService; runner: TaskRunner; runLogs: RunLogStore;
  getClient: () => Promise<OpenCodeClient>; getMcpRoots: () => string[];
  resolveToolCwd: (explicitCwd?: string) => string;
  resolveOptionalCwd: (explicitCwd?: string) => string | undefined;
  controlCenterLauncher: ControlCenterLauncher;
}

type EffectiveConfig = ReturnType<typeof loadEffectiveConfig>;
type Reconciled = Awaited<ReturnType<TaskRunner["reconcileHydratedTasks"]>>;
type NativeAgent = { id: string; name?: string; description?: string; mode?: string };
const STANDARD_OPENCODE_AGENTS = new Set(["build", "plan", "explore", "general", "compaction", "title", "summary"]);

/** Run a tool body after roots are ready, converting thrown errors into an MCP error result. */
export async function runToolHandler(
  awaitRootsReady: () => Promise<void>,
  handler: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    await awaitRootsReady();
    return await handler();
  } catch (err) {
    return errorResult(err);
  }
}

/** D042: Explicitly provided invalid/unauthorized cwd must fail explicitly instead of silently falling back to undefined. */
export function createOptionalCwdResolver(resolveToolCwd: (explicitCwd?: string) => string) {
  return (explicitCwd?: string): string | undefined => {
    if (explicitCwd !== undefined && explicitCwd.trim().length > 0) {
      return resolveToolCwd(explicitCwd);
    }
    try {
      return resolveToolCwd(undefined);
    } catch {
      return undefined;
    }
  };
}

function buildConfigPaths(dataDir: string, cwd?: string) {
  const workspace = cwd ? getWorkspaceConfigPath(cwd) : null;
  return { user: getUserConfigPath(dataDir), workspace, workspaceExists: workspace ? fs.existsSync(workspace) : false };
}

function loadConfigWithFallback(dataDir: string, cwd: string | undefined) {
  try { return { cfg: loadEffectiveConfig({ dataDir, cwd, strictUserPolicy: true }) }; }
  catch (err) { return { cfg: loadEffectiveConfig({ dataDir, cwd }), configError: redactText((err as Error).message) }; }
}

async function runReconciliation(
  runner: TaskRunner,
  warnings: string[],
): Promise<{ reconciliation: Reconciled | null; reconciliationError?: string }> {
  let reconciliation: Reconciled | null = null;
  let reconciliationError: string | undefined;
  try {
    reconciliation = await runner.reconcileHydratedTasks();
  } catch (err) {
    reconciliationError = redactText((err as Error).message);
    warnings.push(`Pre-restart session reconciliation failed: ${reconciliationError}`);
  }
  if (reconciliation?.status === "unknown") {
    warnings.push("Pre-restart session reconciliation could not verify active OpenCode sessions (status=unknown); write tasks are paused until connectivity is confirmed.");
  } else if (reconciliation?.status === "quarantined") {
    warnings.push(`Session(s) [${reconciliation.quarantined.join(", ")}] could not be confirmed stopped; affected workspaces remain quarantined until resolved.`);
  }
  return { reconciliation, reconciliationError };
}

interface ModelHealth {
  modelCount: number; modelError?: string; warmingUp?: boolean;
  roleModelHealth: Record<string, RoleModelHealthSummary>; suggestedLiveModels: string[];
}

async function collectModelHealth(
  models: ModelCatalogService, cwd: string | undefined, cfg: EffectiveConfig, warnings: string[],
): Promise<ModelHealth> {
  const roleModelHealth: Record<string, RoleModelHealthSummary> = {};
  const allRoles = [...ROLE_NAMES.map((r) => cfg.roles[r]), ...Object.values(cfg.customRoles)];
  const configuredRefs = collectRoleModelRefs(allRoles);
  const catalogKey = cwd ?? "";
  try {
    let list = await models.listModels(catalogKey);
    const needsRefresh = (items: typeof list): boolean => {
      if (items.length === 0) return true;
      const map = new Map(items.map((m) => [`${m.providerID}/${m.modelID}`, m]));
      if (hasMissingConfiguredProvider(configuredRefs, map)) return true;
      const cd = models.getCooldownTracker();
      return allRoles.some((rc) => evaluateRoleModelHealth(rc, map, cd).status === "unavailable");
    };
    if (needsRefresh(list)) {
      models.invalidate(catalogKey || undefined);
      list = await models.listModels(catalogKey, { forceHydrate: true });
      for (let attempt = 0; attempt < 2 && (list.length === 0 || hasMissingConfiguredProvider(configuredRefs, new Map(list.map((m) => [`${m.providerID}/${m.modelID}`, m])))); attempt++) {
        await new Promise((r) => setTimeout(r, 600));
        models.invalidate(catalogKey || undefined);
        list = await models.listModels(catalogKey, { forceHydrate: true });
      }
    }
    if (list.length === 0) {
      const modelError = "OpenCode returned an empty model catalog (0 models) after brief warm-up retry; if the service just restarted, retry aom_doctor in a few seconds or configure a provider in OpenCode.";
      warnings.push(modelError);
      return { modelCount: 0, modelError, warmingUp: true, roleModelHealth, suggestedLiveModels: [] };
    }
    const catalogMap = new Map(list.map((m) => [`${m.providerID}/${m.modelID}`, m]));
    const cooldowns = models.getCooldownTracker();
    let anyUnavailable = false;
    for (const rc of allRoles) {
      const health = evaluateRoleModelHealth(rc, catalogMap, cooldowns);
      if (health.status === "unavailable") {
        anyUnavailable = true;
        warnings.push(formatUnavailableRoleWarning(rc, catalogMap));
      } else if (health.status === "cooling_down") {
        warnings.push(`Role "${rc.role}" configured models are currently in rate-limit cooldown ([${(health.coolingDownModels ?? []).join(", ")}]).`);
      }
      if (health.modalityWarnings) warnings.push(...health.modalityWarnings);
      roleModelHealth[rc.role] = health;
    }
    const suggestedLiveModels = anyUnavailable
      ? list.filter((m) => m.supportsTools).slice(0, 6).map((m) => `${m.providerID}/${m.modelID}`)
      : [];
    return { modelCount: list.length, roleModelHealth, suggestedLiveModels };
  } catch (err) {
    return { modelCount: 0, modelError: redactText((err as Error).message), roleModelHealth, suggestedLiveModels: [] };
  }
}

async function collectNativeAgents(
  getClient: () => Promise<OpenCodeClient>,
  cwd: string | undefined,
): Promise<NativeAgent[]> {
  try {
    const client = await getClient();
    return await client.listAgents(cwd ?? "");
  } catch {
    return [];
  }
}

function isReconciliationBlocked(reconciliationError: string | undefined, reconciliation: Reconciled | null): boolean {
  return Boolean(reconciliationError) || reconciliation?.status === "unknown" || reconciliation?.status === "quarantined";
}

type DaemonProbe = Awaited<ReturnType<OpenCodeDaemonManager["probeHealth"]>>;

interface DoctorState {
  cwd: string | undefined; probe: DaemonProbe; cfg: EffectiveConfig; configError?: string;
  daemonWarnings: string[]; doctorWarnings: string[];
  reconciliation: Reconciled | null; reconciliationError?: string;
  modelCount: number; modelError?: string; warmingUp?: boolean; roleModelHealth: Record<string, RoleModelHealthSummary>;
  suggestedLiveModels: string[]; nativeAgents: NativeAgent[];
  opencodeGoAccounts: Awaited<ReturnType<TaskRunner["getGoAccountsSummary"]>>;
  controlCenter?: unknown;
}

async function collectConnectedDoctorState(ctx: ConfigHandlerContext, state: DoctorState): Promise<void> {
  const reconciled = await runReconciliation(ctx.runner, state.doctorWarnings);
  state.reconciliation = reconciled.reconciliation;
  state.reconciliationError = reconciled.reconciliationError;
  Object.assign(state, await collectModelHealth(ctx.models, state.cwd, state.cfg, state.doctorWarnings));
  state.nativeAgents = await collectNativeAgents(ctx.getClient, state.cwd);
  const canonicalAgentKey = (a: NativeAgent): string => (a.id?.trim() || a.name?.trim() || "").toLowerCase();
  const hasBuild = state.nativeAgents.some((a) => canonicalAgentKey(a) === "build" && a.mode !== "subagent");
  const customPrimary = state.nativeAgents.filter((a) => {
    const key = canonicalAgentKey(a);
    return key.length > 0 && a.mode !== "subagent" && !STANDARD_OPENCODE_AGENTS.has(key);
  });
  if (hasBuild && customPrimary.length > 0 && (["coder", "designer", "writer"] as const).some((r) => !state.cfg.roles[r].agent)) {
    state.doctorWarnings.push(
      `Custom primary OpenCode agent(s) detected (${customPrimary.map((a) => a.id || a.name).join(", ")}); write roles without an explicit agent will auto-target native "build" at runtime.`,
    );
  }
  state.opencodeGoAccounts = await ctx.runner.getGoAccountsSummary().catch(() => []);
  state.doctorWarnings.push(...evaluateGoAccountOrderWarnings(state.opencodeGoAccounts));
}

function summarizeDoctorState(ctx: ConfigHandlerContext, state: DoctorState): ToolResult {
  const reconcileBlocked = isReconciliationBlocked(state.reconciliationError, state.reconciliation);
  const serviceHealthy = Boolean(
    state.probe.v2Compatible && state.probe.endpoint && !state.configError && !state.modelError && state.modelCount > 0 && !reconcileBlocked,
  );
  const roleStatuses = Object.values(state.roleModelHealth);
  const rolesReady = roleStatuses.length > 0 && roleStatuses.every((h) => h.status === "ok" || h.status === "fallback_only");
  return jsonResult({
    ok: Boolean(serviceHealthy && rolesReady), serviceHealthy, rolesReady,
    version: PLUGIN_VERSION, opencodeVersion: state.probe.version, binary: state.probe.binary, v2Compatible: state.probe.v2Compatible,
    endpointUrl: state.probe.endpoint?.url ?? null, endpointSource: state.probe.endpoint?.source ?? null,
    modelCount: state.modelCount, nativeAgents: state.nativeAgents,
    batchDefaultTimeoutMs: state.cfg.batchDefaultTimeoutMs, diffMaxChars: state.cfg.diffMaxChars,
    ...(state.opencodeGoAccounts.length > 0 ? { opencodeGoAccounts: state.opencodeGoAccounts } : {}),
    roleModelHealth: state.roleModelHealth, ...(state.suggestedLiveModels.length > 0 ? { suggestedLiveModels: state.suggestedLiveModels } : {}),
    ...buildGlobalSettings(state.cfg, false), customRoleCount: Object.keys(state.cfg.customRoles).length,
    persistedTaskCount: ctx.runLogs.loadIndex().length, worktrees: ctx.runner.listWorktrees(),
    ...(state.daemonWarnings.length > 0 ? { daemonWarnings: [...state.daemonWarnings] } : {}),
    ...(state.reconciliation && state.reconciliation.checked > 0 ? { reconciliation: state.reconciliation } : {}),
    ...(state.reconciliationError ? { reconciliationError: state.reconciliationError } : {}),
    configPaths: buildConfigPaths(ctx.dataDir, state.cwd), configWarnings: state.doctorWarnings,
    ...(state.probe.error ? { error: state.probe.error } : {}),
    ...(state.configError ? { configError: state.configError } : {}),
    ...(state.modelError ? { modelError: state.modelError } : {}),
    ...(state.warmingUp ? { warmingUp: true } : {}),
    ...(state.controlCenter !== undefined ? { controlCenter: state.controlCenter } : {}),
  });
}

export type DoctorControlCenterAction = "status" | "open" | "stop";

function defaultPluginRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, ".."), path.resolve(here, "..", "..")];
  return candidates.find((c) => fs.existsSync(path.join(c, "dist", "control-center.mjs"))) ?? candidates[1] ?? candidates[0];
}

async function resolveControlCenter(
  ctx: ConfigHandlerContext, cfg: EffectiveConfig, action: DoctorControlCenterAction | undefined,
): Promise<unknown> {
  const launcher = ctx.controlCenterLauncher;
  const autoStart = cfg.autoStartControlCenter ?? true;
  const configuredPort = cfg.controlCenterPort ?? 0;
  try {
    if (action === "stop") return await launcher.stop(ctx.dataDir);
    if (action === "open") {
      return await launcher.open({ dataDir: ctx.dataDir, pluginRoot: ctx.pluginRoot ?? defaultPluginRoot(), port: configuredPort, autoStart, configuredPort });
    }
    return launcher.getStatus({ dataDir: ctx.dataDir, autoStart, configuredPort });
  } catch {
    return { running: false, autoStart, configuredPort };
  }
}

async function handleDoctor(ctx: ConfigHandlerContext, args: { cwd?: string; controlCenter?: DoctorControlCenterAction }): Promise<ToolResult> {
  const cwd = ctx.resolveOptionalCwd(args.cwd);
  const probe = await ctx.daemon.probeHealth();
  const { cfg, configError } = loadConfigWithFallback(ctx.dataDir, cwd);
  const daemonWarnings = Array.isArray(ctx.daemon.orphanWarnings) ? ctx.daemon.orphanWarnings : [];
  const state: DoctorState = {
    cwd, probe, cfg, configError, daemonWarnings,
    doctorWarnings: [...(configError ? [`User config error: ${configError}`] : []), ...cfg.warnings, ...daemonWarnings],
    reconciliation: null, modelCount: 0, roleModelHealth: {}, suggestedLiveModels: [], nativeAgents: [], opencodeGoAccounts: [],
  };
  if (probe.endpoint) await collectConnectedDoctorState(ctx, state);
  state.controlCenter = await resolveControlCenter(ctx, cfg, args.controlCenter);
  return summarizeDoctorState(ctx, state);
}

async function collectRoleCatalog(
  models: ModelCatalogService,
  getClient: () => Promise<OpenCodeClient>,
  cwd: string | undefined,
): Promise<{ catalogMap: Map<string, string[]>; nativeAgents: NativeAgent[] }> {
  let catalogMap = new Map<string, string[]>();
  let nativeAgents: NativeAgent[] = [];
  try {
    const liveModels = await models.listModels(cwd ?? "");
    catalogMap = new Map(liveModels.map((m) => [`${m.providerID}/${m.modelID}`, m.variants]));
    const client = await getClient();
    nativeAgents = await client.listAgents(cwd ?? "").catch(() => []);
  } catch {
    // non-fatal if OpenCode is offline
  }
  return { catalogMap, nativeAgents };
}

async function handleListRoles(ctx: ConfigHandlerContext, args: { cwd?: string }): Promise<ToolResult> {
  const cwd = ctx.resolveOptionalCwd(args.cwd);
  const cfg = loadEffectiveConfig({ dataDir: ctx.dataDir, cwd });
  const { catalogMap, nativeAgents } = await collectRoleCatalog(ctx.models, ctx.getClient, cwd);

  const rolesOut: Record<string, unknown> = {};
  for (const r of ROLE_NAMES) rolesOut[r] = formatRoleSummary(cfg.roles[r], catalogMap);
  const customRolesOut: Record<string, unknown> = {};
  for (const [name, rc] of Object.entries(cfg.customRoles)) customRolesOut[name] = formatRoleSummary(rc, catalogMap);

  return jsonResult({
    ...buildGlobalSettings(cfg, true),
    nativeAgents,
    configPaths: buildConfigPaths(ctx.dataDir, cwd),
    roles: rolesOut,
    customRoles: customRolesOut,
    warnings: cfg.warnings,
  });
}

async function handleListModels(
  ctx: ConfigHandlerContext,
  args: { cwd?: string; provider?: string; query?: string; freeOnly?: boolean; refresh?: boolean },
): Promise<ToolResult> {
  const cwd = ctx.resolveOptionalCwd(args.cwd) ?? "";
  if (args.refresh) ctx.models.invalidate(cwd || undefined);
  const list = await ctx.models.listModels(cwd, {
    provider: args.provider,
    query: args.query,
    freeOnly: args.freeOnly,
    forceHydrate: Boolean(args.refresh),
  });
  return jsonResult({ count: list.length, models: list });
}

async function handleFindSkills(
  ctx: ConfigHandlerContext,
  args: { query?: string; cwd?: string; limit?: number },
): Promise<ToolResult> {
  const cwd = ctx.resolveOptionalCwd(args.cwd);
  let ocSkills: Array<{ id: string; name?: string; description?: string }> = [];
  try {
    const client = await ctx.getClient();
    ocSkills = await client.listSkills(cwd ?? "");
  } catch {
    // non-fatal if OpenCode is offline during local skill discovery
  }
  const userPolicy = loadEffectiveConfig({ dataDir: ctx.dataDir });
  const boundaryRoots = [...ctx.getMcpRoots(), ...userPolicy.allowedExternalRoots];
  const discovery = discoverSkills({ cwd, boundaryRoots, pluginRoot: ctx.pluginRoot, opencodeSkills: ocSkills });
  const matches = findSkills(discovery.skills, { query: args.query, limit: args.limit });
  return jsonResult({
    totalDiscovered: discovery.skills.length,
    skills: matches,
    skippedDefinitions: discovery.skippedDefinitions,
  });
}

async function handleConfigureRole(ctx: ConfigHandlerContext, args: ConfigureRoleArgs): Promise<ToolResult> {
  const scope = args.scope ?? "user";
  // D024 + D042: Workspace scope strictly validates cwd; user scope never evaluates an unvalidated workspace cwd.
  const cwd = scope === "workspace" ? ctx.resolveToolCwd(args.cwd) : undefined;
  const result = applyRoleConfigPatch({
    dataDir: ctx.dataDir,
    cwd,
    scope,
    role: args.role,
    mode: args.mode ?? "replace",
    caller: "mcp",
    patch: {
      extends: args.extends as RoleName | undefined,
      description: args.description,
      model: args.model,
      variant: args.variant,
      variantsByEffort: args.variantsByEffort,
      fallbacks: args.fallbacks,
      agent: args.agent,
      defaultSkills: args.defaultSkills,
      instructions: args.instructions,
      routingKeywords: args.routingKeywords,
      allowedWriteGlobs: args.allowedWriteGlobs,
      allowedShellPatterns: args.allowedShellPatterns,
      extraMcpAllows: args.extraMcpAllows,
      outputFormat: args.outputFormat,
      maxConcurrency: args.maxConcurrency, maxOutputChars: args.maxOutputChars, batchDefaultTimeoutMs: args.batchDefaultTimeoutMs, waitDefaultTimeoutMs: args.waitDefaultTimeoutMs, diffMaxChars: args.diffMaxChars, maxRetainedRuns: args.maxRetainedRuns,
      maxFallbackAttempts: args.maxFallbackAttempts, maxVerificationRepairTurns: args.maxVerificationRepairTurns, stallThresholdMs: args.stallThresholdMs, modelConcurrency: args.modelConcurrency,
      diffExcludePaths: args.diffExcludePaths, strictModelPolicy: args.strictModelPolicy, allowAdHocModelOverride: args.allowAdHocModelOverride,
      allowWorkspaceModelExpansion: args.allowWorkspaceModelExpansion, allowExternalCwd: args.allowExternalCwd,
      allowedExternalRoots: args.allowedExternalRoots, autoRouting: args.autoRouting, autoSelectSkills: args.autoSelectSkills,
      autoRotateGoAccounts: args.autoRotateGoAccounts,
      autoStartControlCenter: args.autoStartControlCenter, controlCenterPort: args.controlCenterPort,
    },
  });
  if (scope === "user" && result.effective?.maxRetainedRuns) ctx.runLogs.setMaxRetainedRuns(result.effective.maxRetainedRuns);
  return jsonResult(result);
}

const ConfigureRoleSchema = z.object({
  scope: z.enum(["user", "workspace"]).optional().describe("Config layer (default user). Workspace rejects permission widening and model policy weakening."),
  role: z.string().min(1).optional().describe("Target built-in role or customRole name (omit to update global settings only or when mode='init')."),
  extends: RoleEnum.optional().describe("Required when creating a new customRole: built-in permission profile to inherit (explorer, architect, sentinel, coder, designer, writer, vision)."),
  description: z.string().optional().describe("Optional human-readable description for a customRole."),
  mode: z.enum(["replace", "add", "remove", "reset", "init"]).optional().describe("Update mode: replace (default), add, remove, reset, or init."),
  cwd: z.string().optional().describe("Workspace directory (required for workspace scope)."),
  model: z.string().optional(),
  variant: z.string().nullable().optional().describe("Optional reasoning variant (e.g. none, low, high, xhigh, max, or null to clear)."),
  variantsByEffort: z
    .object({ fast: z.string().nullable().optional(), balanced: z.string().nullable().optional(), deep: z.string().nullable().optional() })
    .optional()
    .describe("Optional effort-tier variant map ({ fast, balanced, deep }) used by auto-routing within this role's configured model."),
  fallbacks: z.array(z.string()).optional(),
  agent: z.string().nullable().optional().describe("Optional native OpenCode agent id/name for this role (null to clear)."),
  defaultSkills: z.array(z.string()).optional(),
  instructions: z.string().nullable().optional().describe("Optional persistent custom instructions for this role (max 2000 chars, or null to clear)."),
  routingKeywords: z.array(z.string()).optional().describe("Optional keywords/phrases that automatically route role='auto' tasks to this role."),
  allowedWriteGlobs: z.array(z.string()).optional().describe("User scope only: writer/coder/designer allowed write globs."),
  allowedShellPatterns: z.array(z.string()).optional().describe('User scope only: coder/designer allowlisted shell patterns (default: safe polyglot verification allowlist; optional ["workspace-safe"] for trusted workstations; [] disables shell).'),
  extraMcpAllows: z.array(z.string()).optional().describe("User scope only: extra MCP action patterns for this role."),
  outputFormat: OutputFormatEnum.optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional().describe("Global concurrent task limit (1..16)."),
  maxOutputChars: z.number().int().min(500).max(200_000).optional().describe("Default summary truncation cap in chars (500..200000, default 24000)."),
  batchDefaultTimeoutMs: z.number().int().min(10_000).max(1_800_000).optional().describe("Default overall batch deadline in ms when timeoutMs is omitted (10000..1800000, default 1800000)."), diffMaxChars: z.number().int().min(4_000).max(200_000).optional().describe("Default max characters for architect/sentinel captured diff bodies (4000..200000, default 128000)."), waitDefaultTimeoutMs: z.number().int().min(10_000).max(300_000).optional().describe("Default aom_wait_tasks wait window in ms when timeoutMs is omitted (10000..300000, default 180000)."),
  maxRetainedRuns: z.number().int().min(10).max(1_000).optional().describe("User scope only: max persisted terminal records retained in runs/index.json (10..1000, default 200; newest 50 retain full .jsonl logs while older entries stay compact)."),
  maxFallbackAttempts: z.number().int().min(1).max(10).optional().describe("Max configured main+fallback attempts per task on retryable errors (default 3)."), maxVerificationRepairTurns: z.number().int().min(0).max(3).optional().describe("Max bounded same-session verification/outputContract repair turns after completion (0..3, default 1; workspace may lower but not raise user cap)."),
  stallThresholdMs: z.number().int().min(10_000).max(600_000).optional().describe("No-event duration in ms before flagging a running worker as stale (default 120000)."),
  modelConcurrency: z.record(z.string(), z.number().int().min(1).max(16)).optional().describe("Optional per-model concurrency caps."),
  diffExcludePaths: z.array(z.string()).optional().describe("Global extra glob patterns excluded from architect/sentinel gitDiffScope patches."),
  strictModelPolicy: z.boolean().optional().describe("User scope only (relaxing via MCP requires global.allowAgentPolicyEscalation=true in config.json)."),
  allowAdHocModelOverride: z.boolean().optional().describe("User scope only (relaxing via MCP requires global.allowAgentPolicyEscalation=true in config.json)."),
  allowWorkspaceModelExpansion: z.boolean().optional().describe("User scope only (relaxing via MCP requires global.allowAgentPolicyEscalation=true in config.json)."),
  allowExternalCwd: z.boolean().optional().describe("User scope only (relaxing via MCP requires global.allowAgentPolicyEscalation=true in config.json)."),
  allowedExternalRoots: z.array(z.string()).optional().describe("User scope only (widening via MCP requires global.allowAgentPolicyEscalation=true in config.json)."),
  autoRouting: z.boolean().optional().describe("Enable effort-based variant selection within configured models (default true)."),
  autoSelectSkills: z.boolean().optional().describe("Automatically inject high-confidence matching skills when caller omits skills[] (default true)."),
  autoRotateGoAccounts: z.boolean().optional().describe("User scope only: automatically rotate OpenCode Go credentials on verified quota exhaustion (default true)."),
  autoStartControlCenter: z.boolean().optional().describe("User scope only: auto-start the detached Control Center on MCP server startup (default true)."),
  controlCenterPort: z.number().int().min(0).max(65_535).refine((v) => v === 0 || v >= 1024, { message: "controlCenterPort must be 0 or 1024..65535" })
    .optional().describe("User scope only: preferred Control Center TCP port, 0 (ephemeral, default) or 1024..65535."),
});

type ConfigureRoleArgs = z.infer<typeof ConfigureRoleSchema>;

export function registerConfigTools(deps: ConfigToolDeps): void {
  const { server, dataDir, pluginRoot, daemon, models, runner, runLogs, getClient, awaitRootsReady, getMcpRoots, resolveToolCwd } = deps;
  const ctx: ConfigHandlerContext = {
    dataDir, pluginRoot, daemon, models, runner, runLogs, getClient, getMcpRoots, resolveToolCwd,
    resolveOptionalCwd: createOptionalCwdResolver(resolveToolCwd), controlCenterLauncher: deps.controlCenterLauncher ?? controlCenterLauncher,
  };

  // 9. aom_doctor
  server.tool(
    "aom_doctor",
    "Check OpenCode v2 binary, service connectivity, model catalog readiness, configuration warnings, and Control Center lifecycle (controlCenter: status|open|stop).",
    { cwd: z.string().optional().describe("Optional workspace directory to check config and models against."), controlCenter: z.enum(["status", "open", "stop"]).optional().describe('Control Center: "status" (default, no secrets), "open" (start/reissue 5-minute bootstrap link), or "stop".') },
    (args) => runToolHandler(awaitRootsReady, () => handleDoctor(ctx, args)),
  );

  // 10. aom_list_roles
  server.tool(
    "aom_list_roles",
    "List all 7 built-in specialist roles and customRoles with effective models, fallbacks, default skills, and permission boundaries.",
    { cwd: z.string().optional().describe("Workspace directory to evaluate effective config for.") },
    (args) => runToolHandler(awaitRootsReady, () => handleListRoles(ctx, args)),
  );

  // 11. aom_list_models
  server.tool(
    "aom_list_models",
    "List available OpenCode v2 models with provider, free status, context limits, and reasoning variants.",
    {
      cwd: z.string().optional(),
      provider: z.string().optional().describe("Filter by provider prefix (e.g. opencode-go, opencode, anthropic)."),
      query: z.string().optional().describe("Substring filter on model id or name."),
      freeOnly: z.boolean().optional().describe("Return only explicitly free models."), refresh: z.boolean().optional().describe("Force refresh cached model catalog."),
    },
    (args) => runToolHandler(awaitRootsReady, () => handleListModels(ctx, args)),
  );

  // 12. aom_find_skills
  server.tool(
    "aom_find_skills",
    "Search or list discovered project, global, built-in worker, and OpenCode skills via field-weighted BM25 without dumping bodies.",
    {
      query: z.string().optional().describe("Keyword query to rank matching skills."),
      cwd: z.string().optional().describe("Workspace directory to discover project skills from."),
      limit: z.number().int().min(1).max(50).optional().describe("Max skills to return (default 20)."),    },
    (args) => runToolHandler(awaitRootsReady, () => handleFindSkills(ctx, args)),
  );

  // 13. aom_configure_role
  server.tool(
    "aom_configure_role",
    "Persist role model/fallback/skill/permission or global concurrency settings to user or workspace config.",
    ConfigureRoleSchema.shape,
    (args) => runToolHandler(awaitRootsReady, () => handleConfigureRole(ctx, args)),
  );
}
