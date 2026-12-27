import { redactText } from "../security.js";
import type { TaskResult, TaskStatus } from "../types.js";
import { MAX_COLLAB_ENTRY_REFS, renderInitialGroupContextWithMeta } from "./collaboration-helpers.js";
import type { CollaborationEntry, CollaborationKind, CollaborationPublishRequest } from "./collaboration.js";
import type { ManagedTask, RunnerState } from "./types.js";

const MAX_AUTO_TEXT_CHARS = 1_200;
const MAX_AUTO_REF_PATH_CHARS = 300;
const AUTO_TOPIC = "auto-outcome";

const AUTO_KINDS: Partial<Record<TaskStatus, CollaborationKind>> = {
  completed: "evidence",
  needs_input: "question",
  failed: "blocker",
  timed_out: "blocker",
};

const lastAutoEntryId = new WeakMap<ManagedTask, string>();
const deliveredEntryIds = new WeakMap<ManagedTask, Set<string>>();
/** Tasks whose rotated session has not yet received the full history. */
const pendingFullHistory = new WeakSet<ManagedTask>();
/** Entries older than the task were injected at launch; they stay eligible only after a full-history rebuild. */
const fullHistorySynced = new WeakSet<ManagedTask>();

function buildOutcomeText(managed: ManagedTask, result: TaskResult): string {
  const verification = result.structured?.verification?.ok;
  const contract = result.structured?.contract?.ok;
  const header = [
    `${managed.role} task ${managed.taskId}: ${result.status}`,
    ...(verification === undefined ? [] : [`verification: ${verification ? "passed" : "failed"}`]),
    ...(contract === undefined ? [] : [`contract: ${contract ? "ok" : "failed"}`]),
    `files changed: ${result.filesChanged.length}`,
  ].join(" | ");
  const detail = result.status === "needs_input"
    ? result.pendingQuestion
    : result.status === "completed" ? result.summary : result.error;
  // Redact before truncating so a cut can never split a secret past the redaction patterns.
  const text = redactText(`${header}\n${detail || result.summary}`.trim());
  return text.length > MAX_AUTO_TEXT_CHARS ? `${text.slice(0, MAX_AUTO_TEXT_CHARS - 1)}…` : text;
}

function liveGroupId(state: RunnerState, managed: ManagedTask): string | undefined {
  const groupId = managed.collaborationGroupId;
  return groupId && state.collaboration?.hasLiveGroup(groupId) ? groupId : undefined;
}

/** All entries visible to the task, or undefined once the group is no longer active. */
function readActiveEntries(state: RunnerState, managed: ManagedTask, groupId: string): CollaborationEntry[] | undefined {
  const entries: CollaborationEntry[] = [];
  let cursor: number | undefined;
  do {
    const page = state.collaboration!.read({
      groupId, caller: { kind: "worker", taskId: managed.taskId },
      workspaceRoots: managed.workspaceRoots, afterCursor: cursor,
    });
    if (page.group.status !== "active") return undefined;
    entries.push(...page.entries);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return entries;
}

/** The task's latest auto-outcome; the group scan covers a restarted runner. */
function findAutoEntry(state: RunnerState, managed: ManagedTask, groupId: string): CollaborationEntry | undefined {
  const entries = readActiveEntries(state, managed, groupId) ?? [];
  const cachedId = lastAutoEntryId.get(managed);
  return entries.find((e) => e.id === cachedId && !e.supersededBy) ??
    entries.filter((e) => e.from.taskId === managed.taskId && e.topic === AUTO_TOPIC && !e.supersededBy).at(-1);
}

function publishAutoEntry(
  state: RunnerState, managed: ManagedTask,
  req: Pick<CollaborationPublishRequest, "groupId" | "kind" | "text" | "references" | "supersedes" | "replayId">,
): void {
  const { entry } = state.collaboration!.publish({
    ...req,
    caller: { kind: "worker", taskId: managed.taskId, role: managed.role, turn: managed.turnGeneration },
    workspaceRoots: managed.workspaceRoots,
    topic: AUTO_TOPIC,
  });
  lastAutoEntryId.set(managed, entry.id);
}

/** Best-effort: a closed, saturated or unauthorized group must never affect task settlement. */
export function autoPublishCollaborationOutcome(state: RunnerState, managed: ManagedTask, result: TaskResult): void {
  if (result.status === "cancelled") {
    retireCollaborationQuestionOnCancel(state, managed);
    return;
  }
  const kind = AUTO_KINDS[result.status];
  if (!kind) return;
  try {
    const groupId = liveGroupId(state, managed);
    if (!groupId) return;
    // A resume that fails before dispatch keeps turnGeneration, so attempts and turn start disambiguate it.
    const replayId = `auto_settle:${managed.taskId}:g${managed.turnGeneration}` +
      `:a${managed.attempts?.length ?? 0}:t${managed.turnStartedAt ?? managed.startedAt}`;
    const previous = findAutoEntry(state, managed, groupId);
    if (previous?.replayId === replayId) return;
    const artifactScope = result.worktreePath ? "isolated-worktree" : "shared-workspace";
    const references = result.filesChanged
      .filter((file) => file.length <= MAX_AUTO_REF_PATH_CHARS)
      .slice(0, MAX_COLLAB_ENTRY_REFS)
      .map((file) => ({ path: file, artifactScope } as const));
    publishAutoEntry(state, managed, {
      groupId, kind, text: buildOutcomeText(managed, result), references, supersedes: previous?.id, replayId,
    });
  } catch {
    // Non-fatal by design.
  }
}

/** Supersede the task's open auto question so a cancelled task never leaves it unresolved. */
export function retireCollaborationQuestionOnCancel(state: RunnerState, managed: ManagedTask): void {
  try {
    const groupId = liveGroupId(state, managed);
    if (!groupId) return;
    const previous = findAutoEntry(state, managed, groupId);
    if (previous?.kind !== "question") return;
    publishAutoEntry(state, managed, {
      groupId, kind: "inform", supersedes: previous.id, replayId: `auto_retire:${managed.taskId}:${previous.id}`,
      text: `${managed.role} task ${managed.taskId}: cancelled (open question retired)`,
    });
  } catch {
    // Non-fatal by design.
  }
}

/**
 * Peer context for a resumed turn, fenced as untrusted. `commit` marks only the rendered entries as
 * delivered; call it once the turn has run. `fullHistory` rebuilds a fresh (rotated) session.
 */
export function prepareResumedCollaborationContext(
  state: RunnerState, managed: ManagedTask, opts: { fullHistory?: boolean } = {},
): { block?: string; commit: () => void } {
  const nothing = { commit: () => undefined };
  try {
    const groupId = liveGroupId(state, managed);
    if (!groupId) return nothing;
    if (opts.fullHistory) pendingFullHistory.add(managed);
    const full = pendingFullHistory.has(managed);
    const entries = readActiveEntries(state, managed, groupId);
    if (!entries) return nothing;
    const delivered = deliveredEntryIds.get(managed);
    const anyAge = fullHistorySynced.has(managed);
    const selected = full ? entries : entries.filter((e) =>
      e.from.taskId !== managed.taskId && !delivered?.has(e.id) && (anyAge || e.createdAt >= managed.startedAt));
    const { text, includedIds } = renderInitialGroupContextWithMeta(groupId, selected);
    return {
      block: text,
      commit: () => {
        const seen = full ? new Set<string>() : deliveredEntryIds.get(managed) ?? new Set<string>();
        for (const id of includedIds) seen.add(id);
        deliveredEntryIds.set(managed, seen);
        if (full) {
          pendingFullHistory.delete(managed);
          fullHistorySynced.add(managed);
        }
      },
    };
  } catch {
    return nothing;
  }
}

export function buildResumedCollaborationContext(state: RunnerState, managed: ManagedTask): string | undefined {
  const { block, commit } = prepareResumedCollaborationContext(state, managed);
  commit();
  return block;
}
