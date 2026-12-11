import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ALLOWED_FEEDBACK_LABELS,
  buildFeedbackDraft,
  FEEDBACK_REPOSITORY,
  submitFeedbackDraft,
} from "../feedback.js";
import type { OpenCodeDaemonManager } from "../opencode/daemon.js";
import type { RunLogStore } from "../run-log.js";
import { runToolHandler } from "./config-tools.js";
import { jsonResult } from "./schemas.js";

export interface FeedbackToolDeps {
  server: McpServer;
  daemon: OpenCodeDaemonManager;
  runLogs: RunLogStore;
  awaitRootsReady: () => Promise<void>;
}

export function registerFeedbackTools(deps: FeedbackToolDeps): void {
  const { server, daemon, runLogs } = deps;
  const noRoots = async () => {};

  server.tool(
    "aom_feedback",
    `Compile a project-agnostic, sanitized AOM issue draft from recent run telemetry (action="draft") and optionally open a GitHub issue on ${FEEDBACK_REPOSITORY} ONLY after explicit user approval (action="submit", confirmSubmit=true, matching draftHash).`,
    {
      action: z
        .enum(["draft", "submit"])
        .optional()
        .describe('Operation: "draft" (default, read-only local compilation) or "submit" (requires confirmSubmit=true and matching draftHash after user review).'),
      taskIds: z.array(z.string().min(1)).max(50).optional().describe('For action="draft": specific taskIds to analyze.'),
      limit: z.number().int().min(1).max(100).optional().describe('For action="draft": max recent tasks to analyze (default 25).'),
      sinceHours: z.number().min(0.1).max(720).optional().describe('For action="draft": include only tasks started within the last N hours.'),
      userNotes: z.string().max(4000).optional().describe('For action="draft": optional user context (automatically sanitized).'),
      title: z.string().max(200).optional().describe('Issue title (optional override for "draft"; required for "submit").'),
      body: z.string().max(16_000).optional().describe('For action="submit": exact Markdown body approved by the user.'),
      labels: z
        .array(z.enum(ALLOWED_FEEDBACK_LABELS))
        .max(7)
        .optional()
        .describe('For action="submit": approved issue labels.'),
      draftHash: z.string().min(8).max(64).optional().describe('For action="submit": exact draftHash returned by action="draft".'),
      confirmSubmit: z
        .boolean()
        .optional()
        .describe('For action="submit": MUST be true only after the user explicitly reviewed and approved the draft.'),
      delivery: z
        .enum(["auto", "url"])
        .optional()
        .describe('For action="submit": "auto" (default: try gh CLI, fallback to prefilled URL) or "url" (always return prefilled GitHub URL without invoking gh).'),
    },
    (args) =>
      runToolHandler(noRoots, async () => {
        const action = args.action ?? "draft";
        if (action === "draft") {
          const probe = await daemon.probeHealth().catch(() => null);
          const draft = buildFeedbackDraft({
            runLogs,
            opencodeVersion: probe?.version ?? null,
            taskIds: args.taskIds,
            limit: args.limit,
            sinceHours: args.sinceHours,
            title: args.title,
            userNotes: args.userNotes,
          });
          return jsonResult(draft);
        }
        if (!args.draftHash || !args.title || !args.body) {
          throw new Error('aom_feedback action="submit" requires draftHash, title, body, and confirmSubmit: true.');
        }
        const res = await submitFeedbackDraft({
          confirmSubmit: args.confirmSubmit === true,
          draftHash: args.draftHash,
          title: args.title,
          labels: args.labels,
          body: args.body,
          delivery: args.delivery,
        });
        return jsonResult(res);
      }),
  );
}
