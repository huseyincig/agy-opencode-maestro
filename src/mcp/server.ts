import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureUserConfigFile, loadEffectiveConfig } from "../config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../models.js";
import { OpenCodeClient } from "../opencode/client.js";
import { OpenCodeDaemonManager } from "../opencode/daemon.js";
import { LiveStatusWriter } from "../live-status.js";
import { RunLogStore } from "../run-log.js";
import { TaskRunner } from "../runner.js";
import { resolveSafeCwd } from "../security.js";
import { PLUGIN_VERSION } from "../version.js";
import { registerConfigTools } from "./config-tools.js";
import { registerCollabTools } from "./collab-tools.js";
import { registerFeedbackTools } from "./feedback-tools.js";
import { registerTaskTools } from "./task-tools.js";
import { registerWorktreeTools } from "./worktree-tools.js";

export interface CreateMaestroServerOptions {
  dataDir: string;
  pluginRoot?: string;
  daemon?: OpenCodeDaemonManager;
  client?: OpenCodeClient;
}

export function createMaestroServer(opts: CreateMaestroServerOptions): {
  server: McpServer;
  shutdown: () => Promise<void>;
} {
  const daemon = opts.daemon ?? new OpenCodeDaemonManager({ dataDir: opts.dataDir });
  try {
    ensureUserConfigFile(opts.dataDir);
  } catch {
    // non-fatal if dataDir is temporarily read-only
  }
  let cachedClient: OpenCodeClient | null = opts.client ?? null;
  let cachedEndpointKey: string | null = null;
  let lastEndpointUrl: string | null = null;
  let mcpRoots: string[] = [];
  let rootsGeneration = 0;
  let rootsCommittedGeneration = 0;
  let rootsSupported = false;
  let rootsFailed = false;
  let rootsReadyPromise: Promise<void> = Promise.resolve();

  // F39: OpenCodeClient keeps its normalized base URL private, so read it via a narrow structural probe.
  const readClientBaseUrl = (client: OpenCodeClient): string => {
    const candidate = (client as unknown as { baseUrl?: unknown }).baseUrl;
    return typeof candidate === "string" ? candidate : "";
  };

  const getClient = async (): Promise<OpenCodeClient> => {
    if (opts.client) return opts.client;
    const ep = await daemon.ensureEndpoint();
    const epKey = `${ep.url}|${JSON.stringify(ep.headers)}`;
    if (cachedClient && cachedEndpointKey === epKey) {
      return cachedClient;
    }
    const endpointChanged = cachedEndpointKey !== null && cachedEndpointKey !== epKey;
    if (cachedClient) {
      cachedClient.close();
    }
    cachedEndpointKey = epKey;
    cachedClient = new OpenCodeClient({ baseUrl: ep.url, headers: ep.headers });
    const resolvedUrl = readClientBaseUrl(cachedClient);
    // F39 + N53: Invalidate cached model catalog whenever endpoint URL OR auth headers change.
    if (endpointChanged || (lastEndpointUrl !== null && lastEndpointUrl !== resolvedUrl)) {
      models.invalidate();
    }
    lastEndpointUrl = resolvedUrl;
    return cachedClient;
  };

  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client: getClient, cooldowns });
  const initialMaxRetainedRuns = loadEffectiveConfig({ dataDir: opts.dataDir }).maxRetainedRuns;
  const runLogs = new RunLogStore(opts.dataDir, initialMaxRetainedRuns);
  const runner = new TaskRunner({
    dataDir: opts.dataDir,
    pluginRoot: opts.pluginRoot,
    getClient,
    models,
    cooldowns,
    runLogs,
  });
  const runnerLive = (runner as unknown as { state?: { liveStatus?: unknown } }).state?.liveStatus;
  const livePresence = runnerLive && typeof (runnerLive as LiveStatusWriter).startPresence === "function"
    ? runnerLive as LiveStatusWriter
    : new LiveStatusWriter(opts.dataDir, `mcp-${process.pid}`);
  livePresence.startPresence({ workspaceRoots: mcpRoots.length > 0 ? [...mcpRoots] : undefined });

  const server = new McpServer(
    {
      name: "agy-opencode-maestro",
      version: PLUGIN_VERSION,
    },
    {
      instructions:
        "Antigravity OpenCode Maestro: orchestrate permission-bounded OpenCode v2 workers (explorer, architect, sentinel, coder, designer, writer, vision, plus customRoles) via aom_* tools while Antigravity remains the Maestro; default to Maestro specialists (explorer, coder, designer, writer, architect, sentinel, vision) on any multi-file implementation/refactor, multi-item fix, UI/GUI build, broad codebase investigation, multi-section docs update, or independent architecture/security review WITHOUT waiting for the user to mention Maestro or AOM, reserving direct Antigravity edits for simple questions or trivial single-file changes. " +
        "Long execution/wait tools (aom_delegate_task, aom_delegate_batch, aom_wait_tasks) run as background tasks on hosts supporting per-tool backgrounding, freeing the turn for concurrent user questions and parallel aom_start_task work; on hosts without tool backgrounding, prefer aom_start_task plus short mode: \"any\" waits. " +
        "Use aom_task_status({ activeOnly: true }), taskIds, limit, or includeResult: false to avoid dumping large task histories. " +
        "For multi-worker waves, repeat aom_wait_tasks({ taskIds, mode: \"any\", summaryMode: \"excerpt\" }) omitting timeoutMs so it honors configured global.waitDefaultTimeoutMs (default 180000 ms = 180 s; customizable in config.json) while waking immediately on any task completion or needs_input. " +
        "Prefer aom_steer_task for follow-up fixes, review remediations, or iterative refinements within the same writeScope/files of a finished or needs_input task to reuse session and prompt cache instead of a cold duplicate (dispatch a new task if edits must reach outside the original writeScope). " +
        "Use outputContractPreset=\"review_findings\" with gitDiffScope for blind architect/sentinel reviews, \"investigation_report\" for structured explorer audits, and \"verification_summary\" for check rollups when machine-checkable JSON structure helps; pass native local attachments[] (.png/.jpg/.webp/.gif/.pdf) for vision or other multimodal tasks, and keep writer writeScope strictly to Markdown/MDX/text docs (.md/.mdx/.txt). " +
        "Use useWorktree:true for concurrent coder/designer edits touching overlapping files/shared manifests, monorepo builds emitting tracked dist/, or risky exploratory refactors needing isolation; otherwise prefer disjoint writeScope in the shared tree. " +
        "Integrate finished useWorktree:true tasks with aom_integrate_worktree (dryRun first); chain local aom_start_task calls with id+dependsOn, and collaboration group settlement outcomes are published automatically. " +
        "Prefer handoffFromTaskIds + dependsOnTaskIds for ordinary 2–3 task waves; reserve createCollaborationGroup for larger multi-wave (4+ worker) dynamic investigations needing shared live findings. " +
        "Active receiving_reasoning or streaming_output with stale: false is normal forward progress across ALL roles (including coder/designer/writer with 0 writes and 0 new tool calls across multiple wait windows); NEVER cancel, steer, downgrade effort, or manually switch away from a healthy configured primary model to a fallback merely because it thinks deeply — configured fallbacks are strictly for automatic runtime error, outage, or quota recovery. " +
        "Cancelling a backgrounded aom_wait_tasks wait does not cancel the underlying worker; use aom_cancel_task to stop it.",
    },
  );

  const isStaleRootsGeneration = (generation: number): boolean =>
    generation < rootsGeneration || generation < rootsCommittedGeneration;

  const refreshRoots = async (): Promise<void> => {
    // F09: Every refresh owns a monotonic generation so late/stale roots/list responses cannot overwrite newer roots.
    const generation = ++rootsGeneration;
    let caps: ReturnType<typeof server.server.getClientCapabilities>;
    try {
      caps = server.server.getClientCapabilities();
    } catch {
      return;
    }
    // Hosts that never declared roots support keep the intentional CWD fallback; only roots-capable hosts fail closed.
    if (!caps?.roots) return;
    rootsSupported = true;
    try {
      const res = await server.server.listRoots();
      if (isStaleRootsGeneration(generation)) return;
      mcpRoots = (res.roots ?? []).map((r) => r.uri).filter(Boolean);
      rootsCommittedGeneration = generation;
      rootsFailed = false;
      livePresence.setPresenceWorkspaceRoots(mcpRoots);
    } catch {
      if (isStaleRootsGeneration(generation)) return;
      // Fail closed after roots were previously supported; a newer successful refresh restores roots.
      if (rootsSupported) {
        mcpRoots = [];
        rootsFailed = true;
        livePresence.setPresenceWorkspaceRoots(mcpRoots);
      }
    }
  };

  server.server.oninitialized = () => {
    rootsReadyPromise = refreshRoots();
  };
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    // F09: Await the active refresh directly instead of racing it against an arbitrary timeout.
    rootsReadyPromise = refreshRoots();
    await rootsReadyPromise;
  });

  const awaitRootsReady = async (): Promise<void> => {
    // Follow the promise chain until no newer refresh superseded the one we awaited.
    let pending = rootsReadyPromise;
    while (pending) {
      await pending;
      if (pending === rootsReadyPromise) return;
      pending = rootsReadyPromise;
    }
  };

  const isRootsFailClosed = (): boolean => rootsFailed || (rootsSupported && mcpRoots.length === 0);

  const resolveToolCwd = (explicitCwd?: string): string => {
    const userPolicy = loadEffectiveConfig({ dataDir: opts.dataDir });
    return resolveSafeCwd({
      explicitCwd,
      mcpRoots,
      pluginRoot: opts.pluginRoot,
      // Keep the intentional CWD fallback only for hosts that never declared roots; fail closed on roots error or empty roots.
      fallbackCwd: isRootsFailClosed() ? undefined : process.cwd(),
      allowExternalCwd: userPolicy.allowExternalCwd,
      allowedExternalRoots: userPolicy.allowedExternalRoots,
      requireAuthorizedRoot: true,
    });
  };

  registerTaskTools({
    server,
    runner,
    runLogs,
    awaitRootsReady,
    getMcpRoots: () => mcpRoots,
    isRootsFailClosed,
    resolveToolCwd,
  });

  const getAuthorizedWorkspaceRoots = (): string[] => {
    if (isRootsFailClosed()) return [];
    const userPolicy = loadEffectiveConfig({ dataDir: opts.dataDir });
    if (rootsSupported) {
      return [...mcpRoots, ...userPolicy.allowedExternalRoots];
    }
    return [process.cwd(), ...userPolicy.allowedExternalRoots];
  };

  registerCollabTools({
    server,
    runner,
    awaitRootsReady,
    getMcpRoots: getAuthorizedWorkspaceRoots,
  });

  registerWorktreeTools({ server, runner, awaitRootsReady, getAuthorizedRoots: getAuthorizedWorkspaceRoots });

  registerConfigTools({
    server,
    dataDir: opts.dataDir,
    pluginRoot: opts.pluginRoot,
    daemon,
    models,
    runner,
    runLogs,
    getClient,
    awaitRootsReady,
    getMcpRoots: () => mcpRoots,
    resolveToolCwd,
  });

  registerFeedbackTools({
    server,
    daemon,
    runLogs,
    awaitRootsReady,
  });

  // F17: Reuse one in-flight cleanup promise so concurrent close/signal handlers await the same cleanup.
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await runner.cancelAll().catch(() => undefined);
      try { livePresence.clear(); } catch { /* best effort */ }
      if (cachedClient && !opts.client) {
        cachedClient.close();
        cachedClient = null;
      }
      await daemon.shutdown().catch(() => undefined);
      await server.close().catch(() => undefined);
    })();
    return shutdownPromise;
  };

  server.server.onclose = () => {
    void shutdown();
  };

  return { server, shutdown };
}
