import type { PersistedTaskRecord } from "../run-log.js";
import { isPathInsideDir, redactText } from "../security.js";
import type { RoleId, TaskResult, TaskStatus } from "../types.js";
import {
  countReportedBlockers,
  countUnresolvedQuestions,
} from "./collaboration-helpers.js";
import {
  MAX_ACTIVE_COLLAB_GROUPS,
  MAX_RETAINED_COLLAB_GROUPS,
  type CollaborationGroupKind,
  type CollaborationGroupSummary,
} from "./collaboration.js";
import { normalizeWorkspaceRoot } from "./handoff.js";
import type { ManagedTask, RunnerState } from "./types.js";

/** Verified on OpenCode v2.4.6 HTTP API: no session-scoped tool/MCP route with trusted peer identity. */
export const DIRECT_WORKER_COMMUNICATION = "unsupported" as const;
export const DEFAULT_TEAM_LIST_LIMIT = 20;
export const MAX_TEAM_LIST_LIMIT = 50;
const MAX_TEAM_MEMBERS_SHOWN = 50;

export type TeamGroupState = "open" | "closed" | "interrupted";
export type TeamGroupActivity = "active" | "idle" | "closed" | "historical";
export type TeamGroupKind = CollaborationGroupKind | "historical";

export interface TeamMemberCounts {
  total: number;
  running: number;
  queued: number;
  dependencyBlocked: number;
  resuming: number;
  needsInput: number;
  needsReconciliation: number;
  completed: number;
  failed: number;
  timedOut: number;
  cancelled: number;
  empty: number;
}

export interface TeamMemberStatus {
  taskId: string;
  role: RoleId;
  status: TaskStatus;
  phase?: string;
  resuming?: boolean;
  transitioning?: boolean;
  needsReconciliation?: boolean;
  waitingForTaskIds?: string[];
  waitReason?: string;
  hasPendingQuestion?: boolean;
  verificationOk?: boolean;
  errorCategory?: TaskResult["errorCategory"];
}

export interface TeamGroupListItem {
  groupId: string;
  state: TeamGroupState;
  activity: TeamGroupActivity;
  kind: TeamGroupKind;
  liveMembership: boolean;
  directWorkerCommunication: typeof DIRECT_WORKER_COMMUNICATION;
  workspaceRoot: string;
  memberCount: number;
  counts: TeamMemberCounts;
  entryCount: number;
  openQuestions: number;
  reportedBlockers: number;
  createdAt: number;
  closedAt?: number;
}

export interface TeamGroupStatus {
  groupId: string;
  state: TeamGroupState;
  activity: TeamGroupActivity;
  kind: TeamGroupKind;
  liveMembership: boolean;
  directWorkerCommunication: typeof DIRECT_WORKER_COMMUNICATION;
  workspaceRoot: string;
  createdAt: number;
  closedAt?: number;
  entryCount: number;
  openQuestions: number;
  reportedBlockers: number;
  counts: TeamMemberCounts;
  members: TeamMemberStatus[];
  membersOmitted?: number;
  alreadyClosed?: boolean;
  note?: string;
}

export interface TeamListOptions {
  workspaceRoots?: string[];
  includeClosed?: boolean;
  cursor?: number;
  limit?: number;
}

export interface TeamAccessOptions {
  workspaceRoots?: string[];
}

export interface TeamListResult {
  groups: TeamGroupListItem[];
  total: number;
  nextCursor: number | null;
  hasMore: boolean;
  limits: { maxOpenGroups: number; maxRetainedClosedGroups: number };
}

function emptyCounts(): TeamMemberCounts {
  return {
    total: 0, running: 0, queued: 0, dependencyBlocked: 0, resuming: 0, needsInput: 0,
    needsReconciliation: 0, completed: 0, failed: 0, timedOut: 0, cancelled: 0, empty: 0,
  };
}

function isMemberUnsettled(member: TeamMemberStatus): boolean {
  return (
    member.status === "running" ||
    member.status === "queued" ||
    member.status === "needs_input" ||
    member.resuming === true ||
    member.transitioning === true ||
    member.needsReconciliation === true
  );
}

function describeUnsettled(member: TeamMemberStatus): string {
  const tags: string[] = [member.status];
  if (member.resuming) tags.push("resuming");
  if (member.transitioning) tags.push("transitioning");
  if (member.needsReconciliation) tags.push("needs_reconciliation");
  if (member.waitingForTaskIds && member.waitingForTaskIds.length > 0) {
    tags.push(`waitingFor=[${member.waitingForTaskIds.join(",")}]`);
  }
  return `${member.taskId} (${tags.join(", ")})`;
}

function memberFromManaged(state: RunnerState, managed: ManagedTask): TeamMemberStatus {
  const resuming = state.resumingTasks.has(managed.taskId) || Boolean(managed.resumePrepPromise);
  const transitioning =
    managed.activeTurnGeneration !== undefined &&
    managed.finishedAt === undefined &&
    managed.status !== "running";
  const verificationOk = managed.result?.structured?.verification?.ok;
  return {
    taskId: managed.taskId,
    role: managed.role,
    status: managed.status,
    ...(managed.phase ? { phase: managed.phase } : {}),
    ...(resuming ? { resuming: true } : {}),
    ...(transitioning ? { transitioning: true } : {}),
    ...(managed.needsReconciliation ? { needsReconciliation: true } : {}),
    ...(managed.waitingForTaskIds && managed.waitingForTaskIds.length > 0
      ? { waitingForTaskIds: [...managed.waitingForTaskIds] }
      : {}),
    ...(managed.waitReason ? { waitReason: redactText(managed.waitReason).slice(0, 240) } : {}),
    ...(managed.pendingQuestion || managed.result?.pendingQuestion ? { hasPendingQuestion: true } : {}),
    ...(typeof verificationOk === "boolean" ? { verificationOk } : {}),
    ...(managed.result?.errorCategory ? { errorCategory: managed.result.errorCategory } : {}),
  };
}

function memberFromRecord(rec: PersistedTaskRecord): TeamMemberStatus {
  const verificationOk = rec.verification?.ok ?? rec.structured?.verification?.ok;
  return {
    taskId: rec.taskId,
    role: rec.role,
    status: rec.status,
    ...(rec.needsReconciliation ? { needsReconciliation: true } : {}),
    ...(rec.pendingQuestion ? { hasPendingQuestion: true } : {}),
    ...(typeof verificationOk === "boolean" ? { verificationOk } : {}),
  };
}

function resolveMember(state: RunnerState, taskId: string): TeamMemberStatus {
  const managed = state.tasks.get(taskId);
  if (managed) return memberFromManaged(state, managed);
  const rec = state.runLogs.getTaskRecord(taskId);
  if (rec) return memberFromRecord(rec);
  return { taskId, role: "explorer", status: "failed" };
}

function summarizeCounts(members: TeamMemberStatus[]): TeamMemberCounts {
  const counts = emptyCounts();
  counts.total = members.length;
  for (const m of members) {
    if (m.status === "running") counts.running++;
    else if (m.status === "queued") counts.queued++;
    else if (m.status === "needs_input") counts.needsInput++;
    else if (m.status === "completed") counts.completed++;
    else if (m.status === "failed") counts.failed++;
    else if (m.status === "timed_out") counts.timedOut++;
    else if (m.status === "cancelled") counts.cancelled++;
    else if (m.status === "empty") counts.empty++;
    if (m.waitingForTaskIds && m.waitingForTaskIds.length > 0) counts.dependencyBlocked++;
    if (m.resuming) counts.resuming++;
    if (m.needsReconciliation) counts.needsReconciliation++;
  }
  return counts;
}

function isRootAuthorized(groupRoot: string, workspaceRoots: string[] | undefined): boolean {
  if (workspaceRoots === undefined) return true;
  if (workspaceRoots.length === 0) return false;
  const normalized = workspaceRoots
    .map((raw) => normalizeWorkspaceRoot(raw))
    .filter((v): v is string => Boolean(v));
  if (normalized.length === 0) return false;
  return normalized.some((root) => isPathInsideDir(groupRoot, root));
}

function buildLiveStatus(
  state: RunnerState,
  summary: CollaborationGroupSummary,
  extra?: { alreadyClosed?: boolean; note?: string },
): TeamGroupStatus {
  const allMembers = summary.memberTaskIds.map((id) => resolveMember(state, id));
  const counts = summarizeCounts(allMembers);
  const groupState: TeamGroupState = summary.status === "active" ? "open" : "closed";
  const activity: TeamGroupActivity =
    groupState === "closed" ? "closed" : allMembers.some(isMemberUnsettled) ? "active" : "idle";
  const shown = allMembers.slice(0, MAX_TEAM_MEMBERS_SHOWN);
  const omitted = allMembers.length - shown.length;
  return {
    groupId: summary.groupId,
    state: groupState,
    activity,
    kind: summary.kind,
    liveMembership: groupState === "open",
    directWorkerCommunication: DIRECT_WORKER_COMMUNICATION,
    workspaceRoot: summary.workspaceRoot,
    createdAt: summary.createdAt,
    ...(summary.closedAt !== undefined ? { closedAt: summary.closedAt } : {}),
    entryCount: summary.entryCount,
    openQuestions: summary.unresolvedQuestions,
    reportedBlockers: summary.blockerCount,
    counts,
    members: shown,
    ...(omitted > 0 ? { membersOmitted: omitted } : {}),
    ...(extra?.alreadyClosed !== undefined ? { alreadyClosed: extra.alreadyClosed } : {}),
    ...(extra?.note ? { note: extra.note } : {}),
  };
}

interface HistoricalGroup {
  groupId: string;
  workspaceRoot: string;
  createdAt: number;
  closedAt?: number;
  members: TeamMemberStatus[];
}

function discoverHistoricalGroups(
  state: RunnerState,
  liveIds: Set<string>,
  workspaceRoots: string[] | undefined,
): HistoricalGroup[] {
  let records: PersistedTaskRecord[];
  try {
    records = state.runLogs.loadIndex();
  } catch {
    return [];
  }
  const byGroup = new Map<string, PersistedTaskRecord[]>();
  for (const rec of records) {
    if (!rec.collaborationGroupId || liveIds.has(rec.collaborationGroupId)) continue;
    const list = byGroup.get(rec.collaborationGroupId) ?? [];
    list.push(rec);
    byGroup.set(rec.collaborationGroupId, list);
  }
  const groups: HistoricalGroup[] = [];
  for (const [groupId, recs] of byGroup) {
    const authorizedRecs = recs.filter((r) => {
      const root = normalizeWorkspaceRoot(r.cwd);
      return Boolean(root && isRootAuthorized(root, workspaceRoots));
    });
    if (authorizedRecs.length === 0) continue;
    const canonicalRoot = normalizeWorkspaceRoot(authorizedRecs[0]!.cwd)!;
    const members = authorizedRecs.map((r) => resolveMember(state, r.taskId));
    const createdAt = Math.min(...authorizedRecs.map((r) => r.startedAt));
    const finished = authorizedRecs
      .map((r) => r.finishedAt ?? r.updatedAt)
      .filter((v): v is number => typeof v === "number");
    groups.push({
      groupId,
      workspaceRoot: canonicalRoot,
      createdAt,
      ...(finished.length > 0 ? { closedAt: Math.max(...finished) } : {}),
      members,
    });
  }
  return groups.sort((a, b) => b.createdAt - a.createdAt);
}

function buildHistoricalStatus(
  state: RunnerState,
  group: HistoricalGroup,
  extra?: { alreadyClosed?: boolean },
): TeamGroupStatus {
  const counts = summarizeCounts(group.members);
  const shown = group.members.slice(0, MAX_TEAM_MEMBERS_SHOWN);
  const omitted = group.members.length - shown.length;
  // N09: Reflect actual retained collaboration messages when persisted on disk without reopening membership.
  const retained = state.collaboration ? state.collaboration.readHistoricalEntries(group.groupId) : [];
  return {
    groupId: group.groupId,
    state: "interrupted",
    activity: "historical",
    kind: "historical",
    liveMembership: false,
    directWorkerCommunication: DIRECT_WORKER_COMMUNICATION,
    workspaceRoot: group.workspaceRoot,
    createdAt: group.createdAt,
    ...(group.closedAt !== undefined ? { closedAt: group.closedAt } : {}),
    entryCount: retained.length,
    openQuestions: countUnresolvedQuestions(retained),
    reportedBlockers: countReportedBlockers(retained),
    counts,
    members: shown,
    ...(omitted > 0 ? { membersOmitted: omitted } : {}),
    ...(extra?.alreadyClosed !== undefined ? { alreadyClosed: extra.alreadyClosed } : {}),
    note: "Historical collaboration record from before restart; live membership is not active and cannot be reopened.",
  };
}

function toListItem(status: TeamGroupStatus): TeamGroupListItem {
  return {
    groupId: status.groupId,
    state: status.state,
    activity: status.activity,
    kind: status.kind,
    liveMembership: status.liveMembership,
    directWorkerCommunication: status.directWorkerCommunication,
    workspaceRoot: status.workspaceRoot,
    memberCount: status.counts.total,
    counts: status.counts,
    entryCount: status.entryCount,
    openQuestions: status.openQuestions,
    reportedBlockers: status.reportedBlockers,
    createdAt: status.createdAt,
    ...(status.closedAt !== undefined ? { closedAt: status.closedAt } : {}),
  };
}

function notFoundError(groupId: string): Error {
  return new Error(`Collaboration group "${groupId}" was not found or is not authorized for the current workspace.`);
}

export function listTeamGroups(state: RunnerState, opts: TeamListOptions = {}): TeamListResult {
  const includeClosed = opts.includeClosed === true;
  const liveSummaries = state.collaboration
    ? state.collaboration.listAuthorizedGroups({
        ownerInstanceId: state.instanceId,
        workspaceRoots: opts.workspaceRoots,
        includeClosed,
      })
    : [];
  const liveStatuses = liveSummaries.map((s) => buildLiveStatus(state, s));
  const items: TeamGroupListItem[] = liveStatuses.map(toListItem);

  if (includeClosed) {
    // Hard-exclude ALL live groups (authorized or not) so denied live groups never fall through to historical discovery.
    const liveIds = state.collaboration ? state.collaboration.listAllLiveGroupIds() : new Set<string>();
    const historical = discoverHistoricalGroups(state, liveIds, opts.workspaceRoots);
    for (const h of historical) items.push(toListItem(buildHistoricalStatus(state, h)));
  }

  items.sort((a, b) => b.createdAt - a.createdAt);
  const start = Math.max(0, Math.min(items.length, Math.trunc(opts.cursor ?? 0)));
  const limit = Math.max(1, Math.min(MAX_TEAM_LIST_LIMIT, Math.trunc(opts.limit ?? DEFAULT_TEAM_LIST_LIMIT)));
  const page = items.slice(start, start + limit);
  const nextIndex = start + page.length;
  const hasMore = nextIndex < items.length;

  return {
    groups: page,
    total: items.length,
    nextCursor: hasMore ? nextIndex : null,
    hasMore,
    limits: state.collaboration?.getLimits() ?? {
      maxOpenGroups: MAX_ACTIVE_COLLAB_GROUPS,
      maxRetainedClosedGroups: MAX_RETAINED_COLLAB_GROUPS,
    },
  };
}

export function getTeamGroupStatus(
  state: RunnerState,
  groupId: string,
  opts: TeamAccessOptions = {},
): TeamGroupStatus {
  const id = groupId.trim();
  if (!id) throw new Error('aom_team action="status" requires a non-empty groupId.');
  const summary = state.collaboration?.getAuthorizedGroupSummary(id, {
    ownerInstanceId: state.instanceId,
    workspaceRoots: opts.workspaceRoots,
  });
  if (summary) return buildLiveStatus(state, summary);
  // Never fall through to historical discovery for an existing live group (prevents auth-direction bypass).
  if (state.collaboration?.hasLiveGroup(id)) throw notFoundError(id);

  const liveIds = state.collaboration ? state.collaboration.listAllLiveGroupIds() : new Set<string>();
  const historical = discoverHistoricalGroups(state, liveIds, opts.workspaceRoots).find((g) => g.groupId === id);
  if (historical) return buildHistoricalStatus(state, historical);
  throw notFoundError(id);
}

export function closeTeamGroup(
  state: RunnerState,
  groupId: string,
  opts: TeamAccessOptions = {},
): TeamGroupStatus {
  const id = groupId.trim();
  if (!id) throw new Error('aom_team action="close" requires a non-empty groupId.');
  const closed = state.collaboration?.closeAuthorizedGroup(id, {
    ownerInstanceId: state.instanceId,
    workspaceRoots: opts.workspaceRoots,
    checkSettled: (summary) => {
      const unsettled = summary.memberTaskIds
        .map((taskId) => resolveMember(state, taskId))
        .filter(isMemberUnsettled);
      if (unsettled.length > 0) {
        throw new Error(
          `Cannot close collaboration group "${id}": ${unsettled.length} member(s) are still unsettled ` +
          `[${unsettled.map(describeUnsettled).join("; ")}]. ` +
          "Wait for, answer, or cancel them with existing task tools before closing the group.",
        );
      }
    },
  });

  if (closed) {
    const notes: string[] = [];
    if (closed.summary.unresolvedQuestions > 0) {
      notes.push(`${closed.summary.unresolvedQuestions} unanswered peer question(s) remain preserved in retained history.`);
    }
    if (closed.summary.blockerCount > 0) {
      notes.push(`${closed.summary.blockerCount} worker-reported blocker claim(s) remain preserved in retained history.`);
    }
    return buildLiveStatus(state, closed.summary, {
      alreadyClosed: closed.alreadyClosed,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    });
  }

  if (state.collaboration?.hasLiveGroup(id)) throw notFoundError(id);
  const liveIds = state.collaboration ? state.collaboration.listAllLiveGroupIds() : new Set<string>();
  const historical = discoverHistoricalGroups(state, liveIds, opts.workspaceRoots).find((g) => g.groupId === id);
  if (historical) return buildHistoricalStatus(state, historical, { alreadyClosed: true });
  throw notFoundError(id);
}
