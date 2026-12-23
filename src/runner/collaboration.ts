import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir, redactText } from "../security.js";
import {
  bytesOf,
  countReportedBlockers,
  countUnresolvedQuestions,
  MAX_ACTIVE_COLLAB_GROUPS,
  MAX_COLLAB_ENTRY_REFS,
  MAX_COLLAB_ENTRY_SERIALIZED_CHARS,
  MAX_COLLAB_ENTRY_TEXT_CHARS,
  MAX_COLLAB_GROUP_BYTES,
  MAX_COLLAB_GROUP_ENTRIES,
  MAX_COLLAB_READ_CHARS,
  MAX_COLLAB_READ_ENTRIES,
  MAX_RETAINED_COLLAB_GROUPS,
  paginateEntries,
  payloadSignature,
  readHistoricalCollabEntries,
  redactReferences,
  renderInitialGroupContext,
} from "./collaboration-helpers.js";
import { normalizeWorkspaceRoot, type EvidenceReference } from "./handoff.js";

export {
  MAX_ACTIVE_COLLAB_GROUPS,
  MAX_COLLAB_ENTRY_REFS,
  MAX_COLLAB_ENTRY_SERIALIZED_CHARS,
  MAX_COLLAB_ENTRY_TEXT_CHARS,
  MAX_COLLAB_GROUP_BYTES,
  MAX_COLLAB_GROUP_ENTRIES,
  MAX_COLLAB_READ_CHARS,
  MAX_COLLAB_READ_ENTRIES,
  MAX_RETAINED_COLLAB_GROUPS,
};

export type CollaborationKind = "evidence" | "inform" | "question" | "answer" | "blocker";
export type CollaborationGroupKind = "explicit" | "batch";

export interface CollaborationEntry {
  id: string; groupId: string;
  from: { taskId?: string; role: string; turn?: number };
  to?: string; kind: CollaborationKind; topic?: string; text: string;
  references?: EvidenceReference[]; replyTo?: string; supersedes?: string; supersededBy?: string;
  replayId?: string; createdAt: number;
}

export interface CollaborationGroupSummary {
  groupId: string; status: "active" | "closed"; kind: CollaborationGroupKind; workspaceRoot: string;
  memberTaskIds: string[]; entryCount: number; unresolvedQuestions: number; blockerCount: number;
  createdAt: number; closedAt?: number;
}

export type CollaborationCaller =
  | { kind: "manager" }
  | { kind: "worker"; taskId: string; role: string; turn?: number };

export interface CollaborationPublishRequest {
  groupId: string; caller: CollaborationCaller; workspaceRoots?: string[];
  kind: CollaborationKind; text: string; toTaskId?: string; topic?: string;
  replyTo?: string; supersedes?: string; references?: EvidenceReference[]; replayId?: string;
}

export interface CollaborationPublishResult {
  entry: CollaborationEntry; stored: true; deduplicated: boolean; persisted: boolean;
}

export interface CollaborationReadRequest {
  groupId: string; caller: { kind: "manager" } | { kind: "worker"; taskId: string };
  workspaceRoots?: string[]; topic?: string; entryId?: string; fromTaskId?: string;
  afterCursor?: number | string; limit?: number;
}

export interface CollaborationReadResult {
  entries: CollaborationEntry[]; nextCursor: number | null; hasMore: boolean;
  group: CollaborationGroupSummary;
}

interface ReplayRecord { signature: string; entryId: string; persisted: boolean }

interface GroupRecord {
  groupId: string; kind: CollaborationGroupKind; workspaceRoot: string; ownerInstanceId: string; label?: string;
  status: "active" | "closed"; memberTaskIds: string[]; entries: CollaborationEntry[];
  bytes: number; createdAt: number; closedAt?: number; replay: Map<string, ReplayRecord>;
  isTaskActive?: (id: string) => boolean;
}

const KINDS = new Set<CollaborationKind>(["evidence", "inform", "question", "answer", "blocker"]);
export const MAX_COLLAB_MEMBERS = 200;

function makeId(prefix: "grp" | "ent"): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
}

export class CollaborationStore {
  private readonly groups = new Map<string, GroupRecord>();
  private readonly holds = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    private readonly instanceId: string,
    private readonly maxRetainedGroups = MAX_RETAINED_COLLAB_GROUPS,
    private readonly maxActiveGroups = MAX_ACTIVE_COLLAB_GROUPS,
  ) {}

  getLimits(): { maxOpenGroups: number; maxRetainedClosedGroups: number } {
    return { maxOpenGroups: this.maxActiveGroups, maxRetainedClosedGroups: this.maxRetainedGroups };
  }

  assertCanCreateAndEnroll(plannedWorkspaceRoot: string, consumerWorkspaces: string[], workspaceRoots?: string[]): void {
    const canonicalRoot = normalizeWorkspaceRoot(plannedWorkspaceRoot);
    if (!canonicalRoot) {
      throw new Error(`Cannot create collaboration group: workspace root "${plannedWorkspaceRoot}" could not be canonicalized.`);
    }
    const openCount = Array.from(this.groups.values()).filter((g) => g.status === "active").length;
    if (openCount >= this.maxActiveGroups) {
      throw new Error(
        `Open collaboration group limit reached (${openCount}/${this.maxActiveGroups}); ` +
        'close an idle group with aom_team({ action: "close", groupId }) before creating another.',
      );
    }
    for (const consumer of consumerWorkspaces) {
      const rejected = this.authorizeWorkspaceRoot(canonicalRoot, consumer, workspaceRoots, "enroll");
      if (rejected) {
        throw new Error(`Cannot enroll task in planned collaboration group (${canonicalRoot}): ${rejected}.`);
      }
    }
  }

  createGroup(opts: { workspaceRoot: string; ownerInstanceId: string; label?: string; kind?: CollaborationGroupKind }): {
    groupId: string; workspaceRoot: string; status: "active"; kind: CollaborationGroupKind;
  } {
    const workspaceRoot = normalizeWorkspaceRoot(opts.workspaceRoot);
    if (!workspaceRoot) {
      throw new Error(`Cannot create collaboration group: workspace root "${opts.workspaceRoot}" could not be canonicalized.`);
    }
    const openCount = Array.from(this.groups.values()).filter((g) => g.status === "active").length;
    if (openCount >= this.maxActiveGroups) {
      throw new Error(
        `Open collaboration group limit reached (${openCount}/${this.maxActiveGroups}); ` +
        'close an idle group with aom_team({ action: "close", groupId }) before creating another.',
      );
    }
    const kind: CollaborationGroupKind = opts.kind ?? "explicit";
    const groupId = makeId("grp");
    this.groups.set(groupId, {
      groupId, kind, workspaceRoot, ownerInstanceId: opts.ownerInstanceId || this.instanceId,
      ...(opts.label ? { label: opts.label } : {}),
      status: "active", memberTaskIds: [], entries: [], bytes: 0, createdAt: Date.now(), replay: new Map(),
    });
    this.enforceRetention();
    return { groupId, workspaceRoot, status: "active", kind };
  }

  assertEnrollable(groupId: string, consumerWorkspace: string, workspaceRoots?: string[]): GroupRecord {
    const group = this.requireGroup(groupId);
    if (group.status !== "active") {
      throw new Error(`Collaboration group "${groupId}" is closed; new task enrollment is rejected.`);
    }
    const rejected = this.authorizeWorkspaceRoot(group.workspaceRoot, consumerWorkspace, workspaceRoots, "enroll");
    if (rejected) throw new Error(`Cannot enroll task in collaboration group "${groupId}": ${rejected}.`);
    return group;
  }

  enrollTask(groupId: string, taskId: string, consumerWorkspace: string, workspaceRoots?: string[]): void {
    const group = this.assertEnrollable(groupId, consumerWorkspace, workspaceRoots);
    if (group.memberTaskIds.includes(taskId)) return;
    if (group.memberTaskIds.length >= MAX_COLLAB_MEMBERS) {
      throw new Error(
        `Collaboration group "${groupId}" reached the maximum of ${MAX_COLLAB_MEMBERS} enrolled members; create a new group for additional work.`,
      );
    }
    group.memberTaskIds.push(taskId);
  }

  acquireGroupHold(groupId: string, isTaskActive?: (id: string) => boolean): () => void {
    const group = this.requireGroup(groupId);
    if (isTaskActive) group.isTaskActive = isTaskActive;
    if (group.status !== "active") return () => undefined;
    this.holds.set(groupId, (this.holds.get(groupId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseGroupHold(groupId);
    };
  }

  closeGroup(groupId: string): void {
    this.closeGroupRecord(this.requireGroup(groupId));
  }

  onTaskTerminal(taskId: string, isTaskActive: (id: string) => boolean): void {
    const group = Array.from(this.groups.values()).find((g) => g.memberTaskIds.includes(taskId));
    if (!group || group.status !== "active") return;
    group.isTaskActive = isTaskActive;
    // Explicit manager-created groups stay open & idle until explicitly closed; only implicit batch groups auto-close.
    if (group.kind !== "batch") return;
    if ((this.holds.get(group.groupId) ?? 0) > 0) return;
    if (!group.memberTaskIds.every((id) => !isTaskActive(id))) return;
    this.closeGroupRecord(group);
  }

  hasLiveGroup(groupId: string): boolean {
    return this.groups.has(groupId);
  }

  listAllLiveGroupIds(): Set<string> {
    return new Set(this.groups.keys());
  }

  listAuthorizedGroups(opts: {
    ownerInstanceId: string; workspaceRoots?: string[]; includeClosed?: boolean;
  }): CollaborationGroupSummary[] {
    const out: CollaborationGroupSummary[] = [];
    for (const group of this.groups.values()) {
      if (!opts.includeClosed && group.status !== "active") continue;
      if (group.ownerInstanceId !== opts.ownerInstanceId) continue;
      if (this.authorizeWorkspaceRoot(group.workspaceRoot, group.workspaceRoot, opts.workspaceRoots, "access")) continue;
      out.push(this.summarize(group));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  getAuthorizedGroupSummary(
    groupId: string, opts: { ownerInstanceId: string; workspaceRoots?: string[] },
  ): CollaborationGroupSummary | undefined {
    const group = this.groups.get(groupId);
    if (!group || group.ownerInstanceId !== opts.ownerInstanceId) return undefined;
    if (this.authorizeWorkspaceRoot(group.workspaceRoot, group.workspaceRoot, opts.workspaceRoots, "access")) return undefined;
    return this.summarize(group);
  }

  closeAuthorizedGroup(
    groupId: string,
    opts: { ownerInstanceId: string; workspaceRoots?: string[]; checkSettled: (s: CollaborationGroupSummary) => void },
  ): { summary: CollaborationGroupSummary; alreadyClosed: boolean } | undefined {
    const group = this.groups.get(groupId);
    if (!group || group.ownerInstanceId !== opts.ownerInstanceId) return undefined;
    if (this.authorizeWorkspaceRoot(group.workspaceRoot, group.workspaceRoot, opts.workspaceRoots, "access")) return undefined;
    if (group.status === "closed") return { summary: this.summarize(group), alreadyClosed: true };
    opts.checkSettled(this.summarize(group));
    this.closeGroupRecord(group);
    return { summary: this.summarize(group), alreadyClosed: false };
  }

  readHistoricalEntries(groupId: string): CollaborationEntry[] {
    return readHistoricalCollabEntries(this.dataDir, groupId);
  }

  readHistoricalGroup(opts: {
    groupId: string; workspaceRoot: string; memberTaskIds: string[];
    createdAt: number; closedAt?: number; req: CollaborationReadRequest;
  }): CollaborationReadResult {
    const allEntries = this.readHistoricalEntries(opts.groupId);
    const page = paginateEntries(allEntries, opts.req, (entry) => this.isVisibleTo(entry, opts.req.caller));
    return {
      ...page,
      group: {
        groupId: opts.groupId,
        status: "closed",
        kind: "explicit",
        workspaceRoot: opts.workspaceRoot,
        memberTaskIds: [...opts.memberTaskIds],
        entryCount: allEntries.length,
        unresolvedQuestions: countUnresolvedQuestions(allEntries),
        blockerCount: countReportedBlockers(allEntries),
        createdAt: opts.createdAt,
        ...(opts.closedAt !== undefined ? { closedAt: opts.closedAt } : {}),
      },
    };
  }

  publish(req: CollaborationPublishRequest): CollaborationPublishResult {
    const group = this.requireGroup(req.groupId);
    if (!KINDS.has(req.kind)) throw new Error(`Unsupported collaboration kind "${String(req.kind)}".`);
    const rejected = this.authorizeWorkspaceRoot(group.workspaceRoot, group.workspaceRoot, req.workspaceRoots, "access");
    if (rejected) throw new Error(`Cannot publish to collaboration group "${req.groupId}": ${rejected}.`);
    if (group.status !== "active") {
      throw new Error(`Collaboration group "${req.groupId}" is closed; new entries are rejected.`);
    }

    const from = this.resolveAuthor(group, req.caller);
    this.validatePublishPayload(group, req);

    const signature = payloadSignature(req);
    if (req.replayId) {
      const prior = group.replay.get(req.replayId);
      if (prior) {
        if (prior.signature !== signature) {
          throw new Error(
            `Replay id "${req.replayId}" was already used in group "${req.groupId}" with a different payload; ` +
            "use a fresh replayId for a new message.",
          );
        }
        const entry = this.findEntry(group, prior.entryId);
        if (entry) return { entry, stored: true, deduplicated: true, persisted: prior.persisted };
      }
    }

    const references = req.references ?? [];
    const superseded = req.supersedes ? this.findEntry(group, req.supersedes) : undefined;
    const entry: CollaborationEntry = {
      id: makeId("ent"), groupId: req.groupId, from,
      ...(req.toTaskId ? { to: req.toTaskId } : {}),
      kind: req.kind,
      ...(req.topic ? { topic: redactText(req.topic) } : {}),
      text: redactText(req.text),
      ...(references.length > 0 ? { references: redactReferences(references) } : {}),
      ...(req.replyTo ? { replyTo: req.replyTo } : {}),
      ...(req.supersedes ? { supersedes: req.supersedes } : {}),
      ...(req.replayId ? { replayId: req.replayId } : {}),
      createdAt: Date.now(),
    };
    const serializedLen = JSON.stringify(entry).length;
    if (serializedLen > MAX_COLLAB_ENTRY_SERIALIZED_CHARS) {
      throw new Error(
        `Collaboration entry serialized size is ${serializedLen} chars (maximum ${MAX_COLLAB_ENTRY_SERIALIZED_CHARS}); ` +
        "shorten reference paths, topic, or text so the entry stays within the bounded read budget.",
      );
    }
    const entryBytes = bytesOf(entry);
    const supersedeDelta = superseded ? bytesOf({ ...superseded, supersededBy: entry.id }) - bytesOf(superseded) : 0;
    if (group.entries.length >= MAX_COLLAB_GROUP_ENTRIES || group.bytes + entryBytes + supersedeDelta > MAX_COLLAB_GROUP_BYTES) {
      throw new Error(
        `Collaboration group "${req.groupId}" is saturated (${group.entries.length}/${MAX_COLLAB_GROUP_ENTRIES} entries, ` +
        `${group.bytes}/${MAX_COLLAB_GROUP_BYTES} bytes); the new entry was rejected without discarding existing unresolved messages.`,
      );
    }
    if (superseded) superseded.supersededBy = entry.id;
    group.entries.push(entry);
    group.bytes += entryBytes + supersedeDelta;
    const persisted = this.persistEntry(group.groupId, entry);
    if (req.replayId) group.replay.set(req.replayId, { signature, entryId: entry.id, persisted });
    return { entry, stored: true, deduplicated: false, persisted };
  }

  read(req: CollaborationReadRequest): CollaborationReadResult {
    const group = this.requireGroup(req.groupId);
    if (req.workspaceRoots !== undefined) {
      const rejected = this.authorizeWorkspaceRoot(group.workspaceRoot, group.workspaceRoot, req.workspaceRoots, "access");
      if (rejected) throw new Error(`Cannot read collaboration group "${req.groupId}": ${rejected}.`);
    }
    if (req.caller.kind === "worker" && !group.memberTaskIds.includes(req.caller.taskId)) {
      throw new Error(`Task "${req.caller.taskId}" is not an enrolled member of collaboration group "${req.groupId}".`);
    }
    const page = paginateEntries(group.entries, req, (entry) => this.isVisibleTo(entry, req.caller));
    return { ...page, group: this.summarize(group) };
  }

  buildInitialGroupContext(
    groupId: string, taskId: string, consumerWorkspace: string, workspaceRoots?: string[],
  ): string | undefined {
    const group = this.groups.get(groupId);
    if (!group || !group.memberTaskIds.includes(taskId)) return undefined;
    if (this.authorizeWorkspaceRoot(group.workspaceRoot, consumerWorkspace, workspaceRoots, "enroll")) return undefined;
    const caller: { kind: "worker"; taskId: string } = { kind: "worker", taskId };
    const visible = group.entries.filter((entry) => this.isVisibleTo(entry, caller));
    return renderInitialGroupContext(groupId, visible);
  }

  private resolveAuthor(group: GroupRecord, caller: CollaborationCaller): CollaborationEntry["from"] {
    if (caller.kind !== "worker") return { role: "manager" };
    if (!group.memberTaskIds.includes(caller.taskId)) {
      throw new Error(`Task "${caller.taskId}" is not an enrolled member of collaboration group "${group.groupId}".`);
    }
    return { taskId: caller.taskId, role: caller.role, ...(caller.turn !== undefined ? { turn: caller.turn } : {}) };
  }

  private validatePublishPayload(group: GroupRecord, req: CollaborationPublishRequest): void {
    if (typeof req.text !== "string" || req.text.length === 0) {
      throw new Error("Collaboration entry text must be a non-empty string.");
    }
    if (req.text.length > MAX_COLLAB_ENTRY_TEXT_CHARS) {
      throw new Error(
        `Collaboration entry text is ${req.text.length} chars (maximum ${MAX_COLLAB_ENTRY_TEXT_CHARS}); ` +
        "shorten the message or split it into a topic-focused entry plus references.",
      );
    }
    if ((req.references?.length ?? 0) > MAX_COLLAB_ENTRY_REFS) {
      throw new Error(
        `Collaboration entry has ${req.references!.length} references (maximum ${MAX_COLLAB_ENTRY_REFS}); ` +
        "keep the most decisive evidence pointers and summarize the rest in the text.",
      );
    }
    if (req.toTaskId && !group.memberTaskIds.includes(req.toTaskId)) {
      throw new Error(`Directed collaboration entry targets "${req.toTaskId}", which is not enrolled in group "${req.groupId}".`);
    }
    if (req.replyTo && !this.findEntry(group, req.replyTo)) {
      throw new Error(`Cannot reply: entry "${req.replyTo}" was not found in collaboration group "${req.groupId}".`);
    }
    if (req.supersedes && !this.findEntry(group, req.supersedes)) {
      throw new Error(`Cannot supersede: entry "${req.supersedes}" was not found in collaboration group "${req.groupId}".`);
    }
  }

  private releaseGroupHold(groupId: string): void {
    const count = this.holds.get(groupId) ?? 0;
    if (count > 1) { this.holds.set(groupId, count - 1); return; }
    this.holds.delete(groupId);
    const group = this.groups.get(groupId);
    if (!group || group.status !== "active" || group.kind !== "batch") return;
    if (group.isTaskActive && !group.memberTaskIds.every((id) => !group.isTaskActive!(id))) return;
    this.closeGroupRecord(group);
  }

  private closeGroupRecord(group: GroupRecord): void {
    if (group.status !== "active") return;
    group.status = "closed";
    group.closedAt = Date.now();
    this.enforceRetention();
  }

  private requireGroup(groupId: string): GroupRecord {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Collaboration group "${groupId}" was not found or is no longer available.`);
    return group;
  }

  private findEntry(group: GroupRecord, entryId: string): CollaborationEntry | undefined {
    return group.entries.find((entry) => entry.id === entryId);
  }

  private isVisibleTo(
    entry: CollaborationEntry,
    caller: { kind: "manager" } | { kind: "worker"; taskId: string },
  ): boolean {
    if (!entry.to || caller.kind === "manager") return true;
    return entry.from.taskId === caller.taskId || entry.to === caller.taskId;
  }

  private authorizeWorkspaceRoot(
    groupRoot: string, consumerWorkspace: string | undefined, workspaceRoots: string[] | undefined,
    mode: "enroll" | "access",
  ): string | null {
    // N08: Both access AND enrollment require the group's own root to be authorized by current live workspaceRoots.
    if (workspaceRoots !== undefined) {
      if (mode === "access" || workspaceRoots.length > 0) {
        if (workspaceRoots.length === 0) return "provided workspace roots are empty";
        const normalized = Array.from(new Set(workspaceRoots
          .map((raw) => normalizeWorkspaceRoot(raw))
          .filter((value): value is string => Boolean(value))));
        if (normalized.length === 0) return "provided workspace roots could not be verified";
        const authorized = normalized.some((candidate) => isPathInsideDir(groupRoot, candidate));
        if (!authorized) return "provided workspace roots no longer authorize the group workspace";
      }
    }
    if (consumerWorkspace && consumerWorkspace.trim()) {
      const consumer = normalizeWorkspaceRoot(consumerWorkspace);
      if (!consumer) return "consumer workspace could not be verified";
      const sameWorkspace = isPathInsideDir(consumer, groupRoot) || isPathInsideDir(groupRoot, consumer);
      if (!sameWorkspace) return "consumer workspace is outside the group workspace boundary";
    } else if (mode === "enroll" || workspaceRoots === undefined) {
      return "consumer workspace is outside the group workspace boundary";
    }
    return null;
  }

  private summarize(group: GroupRecord): CollaborationGroupSummary {
    return {
      groupId: group.groupId, status: group.status, kind: group.kind, workspaceRoot: group.workspaceRoot,
      memberTaskIds: [...group.memberTaskIds], entryCount: group.entries.length,
      unresolvedQuestions: countUnresolvedQuestions(group.entries),
      blockerCount: countReportedBlockers(group.entries),
      createdAt: group.createdAt,
      ...(group.closedAt !== undefined ? { closedAt: group.closedAt } : {}),
    };
  }

  private persistEntry(groupId: string, entry: CollaborationEntry): boolean {
    try {
      const dir = path.join(this.dataDir, "runs");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(dir, `collab-${groupId}.jsonl`), `${JSON.stringify(entry)}\n`, {
        encoding: "utf8", mode: 0o600,
      });
      return true;
    } catch {
      return false;
    }
  }

  private enforceRetention(): void {
    // Only reclaim closed/history-only groups; never silently close active or explicitly managed groups.
    const closed = Array.from(this.groups.values())
      .filter((group) => group.status === "closed")
      .sort((a, b) => (a.closedAt ?? a.createdAt) - (b.closedAt ?? b.createdAt));
    while (closed.length > this.maxRetainedGroups) {
      const evicted = closed.shift()!;
      this.groups.delete(evicted.groupId);
      this.deleteCollabLog(evicted.groupId);
    }
  }

  private deleteCollabLog(groupId: string): void {
    try { fs.unlinkSync(path.join(this.dataDir, "runs", `collab-${groupId}.jsonl`)); } catch { /* no audit log */ }
  }
}
