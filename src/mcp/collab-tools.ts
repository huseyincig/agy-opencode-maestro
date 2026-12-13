import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { EvidenceReference } from "../runner/handoff.js";
import type { TaskRunner } from "../runner.js";
import { runToolHandler, type ToolResult } from "./config-tools.js";
import { jsonResult } from "./schemas.js";

export interface CollabToolDeps {
  server: McpServer;
  runner: TaskRunner;
  awaitRootsReady: () => Promise<void>;
  getMcpRoots: () => string[];
}

const CollaborationKindEnum = z.enum(["evidence", "inform", "question", "answer", "blocker"]);

const ReferenceSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative or absolute evidence path."),
  line: z.number().int().min(1).max(10_000_000).optional(),
  endLine: z.number().int().min(1).max(10_000_000).optional(),
  symbol: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
  artifactScope: z.enum(["shared-workspace", "isolated-worktree", "unknown"]).optional(),
});

interface PublishArgs {
  groupId: string;
  kind: "evidence" | "inform" | "question" | "answer" | "blocker";
  text: string;
  toTaskId?: string;
  topic?: string;
  replyTo?: string;
  supersedes?: string;
  references?: EvidenceReference[];
  replayId?: string;
}

interface ReadArgs {
  groupId: string;
  topic?: string;
  entryId?: string;
  fromTaskId?: string;
  afterCursor?: number | string;
  limit?: number;
}

interface TeamArgs {
  action: "list" | "status" | "close";
  groupId?: string;
  includeClosed?: boolean;
  cursor?: number;
  limit?: number;
}

function normalizeRoots(roots: string[]): string[] {
  return roots.flatMap((root) => {
    const trimmed = root.trim();
    if (!trimmed) return [];
    if (!/^file:\/\//i.test(trimmed)) return [trimmed];
    try { return [fileURLToPath(trimmed)]; } catch { return []; }
  });
}

function handlePublish(runner: TaskRunner, roots: string[], args: PublishArgs): ToolResult {
  const result = runner.publishCollaborationEntry({
    groupId: args.groupId,
    kind: args.kind,
    text: args.text,
    ...(args.toTaskId ? { toTaskId: args.toTaskId } : {}),
    ...(args.topic ? { topic: args.topic } : {}),
    ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    ...(args.supersedes ? { supersedes: args.supersedes } : {}),
    ...(args.references ? { references: args.references } : {}),
    ...(args.replayId ? { replayId: args.replayId } : {}),
    workspaceRoots: roots,
  });
  return jsonResult(result);
}

function handleRead(runner: TaskRunner, roots: string[], args: ReadArgs): ToolResult {
  const result = runner.readCollaborationGroup({
    groupId: args.groupId,
    ...(args.topic ? { topic: args.topic } : {}),
    ...(args.entryId ? { entryId: args.entryId } : {}),
    ...(args.fromTaskId ? { fromTaskId: args.fromTaskId } : {}),
    ...(args.afterCursor !== undefined ? { afterCursor: args.afterCursor } : {}),
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    workspaceRoots: roots,
  });
  return jsonResult(result);
}

function handleTeam(runner: TaskRunner, roots: string[], args: TeamArgs): ToolResult {
  if (args.action === "list") {
    if (args.groupId !== undefined) {
      throw new Error('aom_team action="list" does not accept groupId; use action="status" to inspect one group.');
    }
    return jsonResult(runner.listTeamGroups({
      workspaceRoots: roots,
      includeClosed: args.includeClosed === true,
      ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    }));
  }
  if (!args.groupId || !args.groupId.trim()) {
    throw new Error(`aom_team action="${args.action}" requires a non-empty groupId.`);
  }
  if (args.includeClosed !== undefined || args.cursor !== undefined || args.limit !== undefined) {
    throw new Error(`aom_team action="${args.action}" does not accept list pagination parameters (includeClosed/cursor/limit).`);
  }
  if (args.action === "status") {
    return jsonResult(runner.getTeamGroupStatus(args.groupId, { workspaceRoots: roots }));
  }
  return jsonResult(runner.closeTeamGroup(args.groupId, { workspaceRoots: roots }));
}

export function registerCollabTools(deps: CollabToolDeps): void {
  const { server, runner, awaitRootsReady, getMcpRoots } = deps;

  server.tool(
    "aom_collab_publish",
    "Manager publishes a bounded, redacted shared technical-context entry into an active collaboration group.",
    {
      groupId: z.string().min(1).describe("Collision-resistant collaboration group id returned by task launch or batch."),
      kind: CollaborationKindEnum.describe("Entry kind: evidence, inform, question, answer, or blocker."),
      text: z.string().describe("Message text (server rejects entries longer than 2000 chars instead of truncating intent)."),
      toTaskId: z.string().min(1).optional().describe("Optional enrolled recipient taskId for a directed message."),
      topic: z.string().min(1).optional().describe("Optional topic used for case-insensitive filtering."),
      replyTo: z.string().min(1).optional().describe("Optional entry id this message answers."),
      supersedes: z.string().min(1).optional().describe("Optional earlier entry id this message corrects."),
      references: z.array(ReferenceSchema).max(8).optional().describe("Optional evidence pointers (maximum 8)."),
      replayId: z.string().min(1).optional().describe("Optional idempotency key; same payload dedupes, different payload conflicts."),
    },
    (args) => runToolHandler(awaitRootsReady, async () =>
      handlePublish(runner, normalizeRoots(getMcpRoots()), args as PublishArgs),
    ),
  );

  server.tool(
    "aom_collab_read",
    "Manager reads bounded collaboration-group entries with cursor pagination plus peer, unresolved-question and blocker summary.",
    {
      groupId: z.string().min(1).describe("Collaboration group id."),
      topic: z.string().min(1).optional().describe("Case-insensitive topic filter."),
      entryId: z.string().min(1).optional().describe("Exact entry id filter."),
      fromTaskId: z.string().min(1).optional().describe("Filter entries authored by this enrolled taskId."),
      afterCursor: z.union([z.number().int().min(0).max(1_000_000), z.string().min(1)]).optional()
        .describe("Resume after a 0-based index or an entry id."),
      limit: z.number().int().min(1).max(20).optional().describe("Max entries to return (server cap 20)."),
    },
    (args) => runToolHandler(awaitRootsReady, async () =>
      handleRead(runner, normalizeRoots(getMcpRoots()), args as ReadArgs),
    ),
  );

  server.tool(
    "aom_team",
    "Manager-only collaboration group lifecycle control: list authorized groups, inspect compact member/dependency/question status, or explicitly close a settled group.",
    {
      action: z.enum(["list", "status", "close"]).describe('Management action: "list", "status", or "close".'),
      groupId: z.string().min(1).optional().describe('Required for "status" and "close"; omitted for "list".'),
      includeClosed: z.boolean().optional().describe('For "list": include retained closed and pre-restart historical groups (default false).'),
      cursor: z.number().int().min(0).max(1_000_000).optional().describe('For "list": 0-based pagination cursor.'),
      limit: z.number().int().min(1).max(50).optional().describe('For "list": max groups per page (default 20, cap 50).'),
    },
    (args) => runToolHandler(awaitRootsReady, async () =>
      handleTeam(runner, normalizeRoots(getMcpRoots()), args as TeamArgs),
    ),
  );
}
