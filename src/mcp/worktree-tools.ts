import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RunnerState } from "../runner/types.js";
import { integrateTaskWorktree } from "../runner/worktree-integrate.js";
import type { TaskRunner } from "../runner.js";
import { runToolHandler } from "./config-tools.js";
import { jsonResult } from "./schemas.js";

export interface WorktreeToolDeps {
  server: McpServer;
  runner: TaskRunner;
  awaitRootsReady: () => Promise<void>;
  getAuthorizedRoots: () => string[];
}

export function registerWorktreeTools(deps: WorktreeToolDeps): void {
  const { server, runner, awaitRootsReady, getAuthorizedRoots } = deps;

  server.tool(
    "aom_integrate_worktree",
    "Safely apply a finished useWorktree task's changes to the main working tree (3-way, unstaged, conflict-preserving) and remove the worktree. Run with dryRun: true first to check for conflicts and review the file list.",
    {
      taskId: z.string().min(1).describe("Finished task that owns the isolated worktree."),
      dryRun: z.boolean().optional().describe("Check for conflicts and list files without modifying anything."),
      cleanupWorktree: z.boolean().optional().describe("Remove the worktree after a clean apply (default true; false for partial work or omitted gitignored outputs)."),
      allowDriftedHead: z.boolean().optional().describe("Integrate even if main HEAD moved since the worktree was created."),
      allowUnverified: z.boolean().optional().describe("Integrate even if the task's verification failed."),
      allowPartial: z.boolean().optional().describe("Salvage a task that did not complete or failed its output contract (never a boundary violation)."),
    },
    (args) => runToolHandler(awaitRootsReady, async () => {
      const mcpRoots = getAuthorizedRoots();
      // An empty list means roots failed closed; the engine would treat it as unrestricted.
      if (mcpRoots.length === 0) throw new Error("No authorized MCP workspace root is available; refusing to integrate.");
      const { state } = runner as unknown as { state: RunnerState };
      const { taskId, ...options } = args;
      const result = await integrateTaskWorktree(state, taskId, { ...options, mcpRoots });
      return jsonResult(result, !result.ok);
    }),
  );
}
