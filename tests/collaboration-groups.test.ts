import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeBatch } from "../src/batch.js";
import { registerCollabTools } from "../src/mcp/collab-tools.js";
import { registerTaskTools } from "../src/mcp/task-tools.js";
import { RunLogStore } from "../src/run-log.js";
import { CollaborationStore } from "../src/runner/collaboration.js";
import type { TaskInput, TaskRunner } from "../src/runner.js";
import type { TaskResult } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: "t1", role: "explorer", baseRole: "explorer", status: "completed", modelUsed: "mock/m",
    fallbackUsed: false, durationMs: 1, skillsInjected: [], summary: "", truncated: false, logPath: "",
    toolCount: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 0, filesChanged: [], warnings: [], ...overrides,
  };
}

interface StoreFixture {
  store: CollaborationStore;
  dataDir: string;
  workDir: string;
  foreignDir: string;
}

function makeStore(prefix = "aom-p02-"): StoreFixture {
  const root = makeTmp(prefix);
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  const foreignDir = path.join(root, "foreign");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(foreignDir, { recursive: true });
  return { store: new CollaborationStore(dataDir, "inst-test"), dataDir, workDir, foreignDir };
}

function createEnrolled(fixture: StoreFixture, taskIds: string[]): string {
  const group = fixture.store.createGroup({ workspaceRoot: fixture.workDir, ownerInstanceId: "inst-test" });
  for (const taskId of taskIds) fixture.store.enrollTask(group.groupId, taskId, fixture.workDir, [fixture.workDir]);
  return group.groupId;
}

function makeMcpRunner(store: CollaborationStore, captured: TaskInput[]): TaskRunner {
  let started = 0;
  return {
    validateStartTask: (input: TaskInput) => ({ cwd: input.cwd ?? process.cwd() }),
    acquireCollaborationGroupHold: (id: string) => store.acquireGroupHold(id),
    createCollaborationGroup: (o: { workspaceRoot: string; label?: string; kind?: "explicit" | "batch" }) =>
      store.createGroup({ ...o, ownerInstanceId: "inst-test" }),
    publishCollaborationEntry: (req: never) => store.publish({ ...(req as object), caller: { kind: "manager" } } as never),
    readCollaborationGroup: (req: never) => store.read({ ...(req as object), caller: { kind: "manager" } } as never),
    async runSync(input: TaskInput) {
      captured.push(input);
      return makeResult({ taskId: `tsk_${++started}`, collaborationGroupId: input.collaborationGroupId });
    },
    async startAsync(input: TaskInput) {
      captured.push(input);
      return {
        taskId: `tsk_${++started}`, role: "explorer", baseRole: "explorer", model: "mock/m", status: "queued",
      };
    },
    getStatus: () => [],
  } as unknown as TaskRunner;
}

async function callJson(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("collaboration groups (P02)", () => {
  it("creates groups, enrolls tasks, shares evidence and rejects non-members / guessed ids / foreign workspaces", () => {
    const fx = makeStore("aom-p02-basic-");
    const groupId = createEnrolled(fx, ["task_a", "task_b"]);
    expect(groupId).toMatch(/^grp_[a-z0-9]+_[0-9a-f]+$/);

    const published = fx.store.publish({
      groupId,
      caller: { kind: "worker", taskId: "task_a", role: "explorer", turn: 2 },
      kind: "evidence",
      text: "observed auth gap",
      topic: "auth",
      references: [{ path: "src/auth.ts", line: 4 }],
    });
    expect(published).toMatchObject({ stored: true, deduplicated: false });
    expect(published.persisted).toBe(true);

    const read = fx.store.read({ groupId, caller: { kind: "worker", taskId: "task_b" } });
    expect(read.entries.map((entry) => entry.id)).toEqual([published.entry.id]);
    expect(read.entries[0].from).toMatchObject({ taskId: "task_a", role: "explorer", turn: 2 });
    expect(read.entries[0].references?.[0].path).toBe("src/auth.ts");
    expect(read.group.memberTaskIds).toEqual(["task_a", "task_b"]);

    expect(() => fx.store.read({ groupId, caller: { kind: "worker", taskId: "task_x" } }))
      .toThrow(/not an enrolled member/);
    expect(() => fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_x", role: "coder" }, kind: "inform", text: "hi",
    })).toThrow(/not an enrolled member/);
    expect(() => fx.store.read({ groupId: "grp_missing_0", caller: { kind: "manager" } }))
      .toThrow(/was not found/);
    expect(() => fx.store.enrollTask(groupId, "task_c", fx.foreignDir, [fx.foreignDir]))
      .toThrow(/outside|authorize/);
    expect(() => fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "inform", text: "x", workspaceRoots: [fx.foreignDir],
    })).toThrow(/authorize|outside/);
  });

  it("keeps directed messages visible only to manager, sender and recipient", () => {
    const fx = makeStore("aom-p02-directed-");
    const groupId = createEnrolled(fx, ["task_a", "task_b", "task_c"]);
    const managerQuestion = fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "question", text: "who owns auth?", toTaskId: "task_b",
    });
    const peerQuestion = fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_a", role: "architect" },
      kind: "question", text: "peer-only question", toTaskId: "task_b",
    });

    const idsFor = (taskId?: string) => fx.store.read({
      groupId, caller: taskId ? { kind: "worker", taskId } : { kind: "manager" },
    }).entries.map((entry) => entry.id);

    expect(idsFor(undefined)).toEqual([managerQuestion.entry.id, peerQuestion.entry.id]);
    expect(idsFor("task_b")).toEqual([managerQuestion.entry.id, peerQuestion.entry.id]);
    expect(idsFor("task_a")).toEqual([peerQuestion.entry.id]);
    expect(idsFor("task_c")).toEqual([]);
    expect(fx.store.read({ groupId, caller: { kind: "manager" } }).group.unresolvedQuestions).toBe(2);
  });

  it("supports replies, corrections and replay idempotency", () => {
    const fx = makeStore("aom-p02-thread-");
    const groupId = createEnrolled(fx, ["task_a", "task_b"]);
    const question = fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_a", role: "sentinel" },
      kind: "question", text: "is the migration safe?", toTaskId: "task_b",
    });
    fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_b", role: "coder" },
      kind: "answer", text: "yes, verified locally", replyTo: question.entry.id, toTaskId: "task_a",
    });
    expect(fx.store.read({ groupId, caller: { kind: "manager" } }).group.unresolvedQuestions).toBe(0);

    const original = fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_a", role: "sentinel" }, kind: "inform", text: "old claim",
    });
    const correction = fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_a", role: "sentinel" },
      kind: "inform", text: "corrected claim", supersedes: original.entry.id,
    });
    const corrected = fx.store.read({ groupId, caller: { kind: "manager" } })
      .entries.find((entry) => entry.id === original.entry.id);
    expect(corrected?.supersededBy).toBe(correction.entry.id);

    const first = fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "same payload", replayId: "r1",
    });
    const replay = fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "same payload", replayId: "r1",
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.entry.id).toBe(first.entry.id);
    expect(() => fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "different payload", replayId: "r1",
    })).toThrow(/different payload/);
  });

  it("enforces text, reference and read pagination/character bounds", () => {
    const fx = makeStore("aom-p02-bounds-");
    const groupId = createEnrolled(fx, ["task_a"]);
    expect(() => fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "inform", text: "x".repeat(2_001),
    })).toThrow(/maximum 2000/);
    expect(() => fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "evidence", text: "ok",
      references: Array.from({ length: 9 }, (_v, i) => ({ path: `src/f${i}.ts` })),
    })).toThrow(/maximum 8/);

    for (let i = 0; i < 25; i++) {
      fx.store.publish({ groupId, caller: { kind: "manager" }, kind: "inform", text: `entry-${i}`, topic: "page" });
    }
    const page1 = fx.store.read({ groupId, caller: { kind: "manager" }, topic: "page" });
    expect(page1.entries).toHaveLength(20);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(20);
    const page2 = fx.store.read({ groupId, caller: { kind: "manager" }, topic: "page", afterCursor: page1.nextCursor! });
    expect(page2.entries).toHaveLength(5);
    expect(page2.hasMore).toBe(false);

    const charGroupId = createEnrolled(fx, ["task_b"]);
    for (let i = 0; i < 20; i++) {
      fx.store.publish({ groupId: charGroupId, caller: { kind: "manager" }, kind: "inform", text: "z".repeat(600) });
    }
    const capped = fx.store.read({ groupId: charGroupId, caller: { kind: "manager" } });
    const totalChars = capped.entries.reduce((sum, entry) => sum + JSON.stringify(entry).length, 0);
    expect(capped.entries.length).toBeLessThan(20);
    expect(totalChars).toBeLessThanOrEqual(8_000);
  });

  it("rejects entry-count and byte saturation without discarding unresolved directed questions", () => {
    const fx = makeStore("aom-p02-saturation-");
    const groupId = createEnrolled(fx, ["task_a", "task_b"]);
    const unresolved = fx.store.publish({
      groupId, caller: { kind: "worker", taskId: "task_a", role: "sentinel" },
      kind: "question", text: "must stay visible", toTaskId: "task_b",
    });
    for (let i = 1; i < 100; i++) {
      fx.store.publish({ groupId, caller: { kind: "manager" }, kind: "inform", text: `filler-${i}` });
    }
    expect(() => fx.store.publish({
      groupId, caller: { kind: "manager" }, kind: "inform", text: "overflow",
    })).toThrow(/saturated/);
    const stillThere = fx.store.read({ groupId, caller: { kind: "manager" }, entryId: unresolved.entry.id });
    expect(stillThere.entries).toHaveLength(1);

    const byteGroupId = createEnrolled(fx, ["task_c"]);
    let published = 0;
    let saturated = false;
    for (let i = 0; i < 70; i++) {
      try {
        fx.store.publish({ groupId: byteGroupId, caller: { kind: "manager" }, kind: "inform", text: "b".repeat(2_000) });
        published++;
      } catch (err) {
        saturated = /saturated/.test(err instanceof Error ? err.message : String(err));
        break;
      }
    }
    expect(saturated).toBe(true);
    expect(published).toBeLessThan(70);
  });

  it("auto-closes implicit batch groups when settled while keeping explicit groups open-idle until closed", () => {
    const fx = makeStore("aom-p02-lifecycle-");
    const batchGroup = fx.store.createGroup({ workspaceRoot: fx.workDir, ownerInstanceId: "inst-test", kind: "batch" });
    fx.store.enrollTask(batchGroup.groupId, "task_a", fx.workDir, [fx.workDir]);
    fx.store.enrollTask(batchGroup.groupId, "task_b", fx.workDir, [fx.workDir]);
    fx.store.publish({ groupId: batchGroup.groupId, caller: { kind: "manager" }, kind: "inform", text: "retained evidence" });
    const active = new Set(["task_a", "task_b"]);

    active.delete("task_a");
    fx.store.onTaskTerminal("task_a", (id) => active.has(id));
    expect(fx.store.read({ groupId: batchGroup.groupId, caller: { kind: "manager" } }).group.status).toBe("active");

    active.delete("task_b");
    fx.store.onTaskTerminal("task_b", (id) => active.has(id));
    expect(fx.store.read({ groupId: batchGroup.groupId, caller: { kind: "manager" } }).group.status).toBe("closed");

    expect(() => fx.store.enrollTask(batchGroup.groupId, "task_c", fx.workDir, [fx.workDir])).toThrow(/closed/);
    expect(() => fx.store.publish({ groupId: batchGroup.groupId, caller: { kind: "manager" }, kind: "inform", text: "late" }))
      .toThrow(/closed/);
    const retained = fx.store.read({ groupId: batchGroup.groupId, caller: { kind: "manager" } });
    expect(retained.entries).toHaveLength(1);
    expect(retained.group.closedAt).toBeGreaterThan(0);

    // Explicit manager-created groups stay open & idle after members settle until explicitly closed.
    const explicitId = createEnrolled(fx, ["task_e1"]);
    const explicitActive = new Set(["task_e1"]);
    explicitActive.delete("task_e1");
    fx.store.onTaskTerminal("task_e1", (id) => explicitActive.has(id));
    expect(fx.store.read({ groupId: explicitId, caller: { kind: "manager" } }).group.status).toBe("active");
    fx.store.enrollTask(explicitId, "task_e2", fx.workDir, [fx.workDir]);
    fx.store.closeGroup(explicitId);
    expect(fx.store.read({ groupId: explicitId, caller: { kind: "manager" } }).group.status).toBe("closed");
  });

  it("reports persisted=false without failing live storage when the audit log cannot be written", () => {
    const root = makeTmp("aom-p02-nofs-");
    const notADir = path.join(root, "not-a-dir");
    fs.writeFileSync(notADir, "x");
    const store = new CollaborationStore(notADir, "inst-test");
    const group = store.createGroup({ workspaceRoot: root, ownerInstanceId: "inst-test" });
    store.enrollTask(group.groupId, "task_a", root, [root]);
    const res = store.publish({ groupId: group.groupId, caller: { kind: "manager" }, kind: "inform", text: "live only" });
    expect(res.persisted).toBe(false);
    expect(res.stored).toBe(true);
    expect(store.read({ groupId: group.groupId, caller: { kind: "manager" } }).entries).toHaveLength(1);
  });

  it("creates zero groups, files or context for ordinary no-group tasks", async () => {
    const fx = makeStore("aom-p02-nogroup-");
    expect(fx.store.buildInitialGroupContext("grp_missing_0", "task_a", fx.workDir, [fx.workDir]))
      .toBeUndefined();

    let collaborationCalled = false;
    const runner = {
      runSync: async (input: TaskInput) => makeResult({ taskId: "t", collaborationGroupId: input.collaborationGroupId }),
      createCollaborationGroup: () => {
        collaborationCalled = true;
        throw new Error("should not be called");
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(runner, {
      tasks: [{ id: "a", prompt: "noop", cwd: fx.workDir }],
      mcpRoots: [fx.workDir],
    });
    expect(collaborationCalled).toBe(false);
    expect(batch.collaborationGroupId).toBeUndefined();
    expect(batch.results[0].collaborationGroupId).toBeUndefined();
    expect(fs.existsSync(path.join(fx.dataDir, "runs"))).toBe(false);
  });

  it("passes one created group to every batch item when enableCollaborationGroup is set", async () => {
    const fx = makeStore("aom-p02-batch-");
    const store = new CollaborationStore(fx.dataDir, "inst-test");
    const captured: TaskInput[] = [];
    const runner = {
      createCollaborationGroup: (o: { workspaceRoot: string }) =>
        store.createGroup({ workspaceRoot: o.workspaceRoot, ownerInstanceId: "inst-test" }),
      runSync: async (input: TaskInput) => {
        captured.push(input);
        return makeResult({ taskId: `tsk_${captured.length}`, collaborationGroupId: input.collaborationGroupId });
      },
    } as unknown as TaskRunner;
    const batch = await executeBatch(runner, {
      tasks: [
        { id: "a", prompt: "a", cwd: fx.workDir },
        { id: "b", prompt: "b", cwd: fx.workDir },
      ],
      mcpRoots: [fx.workDir],
      enableCollaborationGroup: true,
    });
    expect(batch.collaborationGroupId).toMatch(/^grp_/);
    expect(captured).toHaveLength(2);
    for (const input of captured) expect(input.collaborationGroupId).toBe(batch.collaborationGroupId);
    for (const result of batch.results) expect(result.collaborationGroupId).toBe(batch.collaborationGroupId);
  });

  it("round-trips aom_collab_publish/read and aom_delegate_batch through MCP", async () => {
    const fx = makeStore("aom-p02-mcp-");
    const store = new CollaborationStore(fx.dataDir, "inst-test");
    const captured: TaskInput[] = [];
    const runner = makeMcpRunner(store, captured);
    const runLogs = new RunLogStore(fx.dataDir);
    const server = new McpServer({ name: "p02-test", version: "1.0.0" });
    registerTaskTools({
      server, runner, runLogs, awaitRootsReady: async () => undefined,
      getMcpRoots: () => [fx.workDir], resolveToolCwd: (cwd?: string) => cwd ?? fx.workDir,
    });
    registerCollabTools({
      server, runner, awaitRootsReady: async () => undefined, getMcpRoots: () => [fx.workDir],
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p02-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const started = await callJson(client, "aom_start_task", {
        prompt: "single", cwd: fx.workDir, createCollaborationGroup: true,
      });
      const activeGroupId = started.collaborationGroupId as string;
      expect(activeGroupId).toMatch(/^grp_/);

      const published = await callJson(client, "aom_collab_publish", {
        groupId: activeGroupId, kind: "evidence", text: "shared MCP finding", topic: "mcp",
      });
      expect(published).toMatchObject({ stored: true, deduplicated: false });

      const read = await callJson(client, "aom_collab_read", { groupId: activeGroupId });
      expect((read.entries as Array<{ text: string }>)[0].text).toBe("shared MCP finding");
      expect((read.group as { groupId: string }).groupId).toBe(activeGroupId);

      const batch = await callJson(client, "aom_delegate_batch", {
        tasks: [{ prompt: "a", cwd: fx.workDir }, { prompt: "b", cwd: fx.workDir }],
        enableCollaborationGroup: true,
      });
      const batchGroupId = batch.collaborationGroupId as string;
      expect(batchGroupId).toMatch(/^grp_/);
      const batchRead = await callJson(client, "aom_collab_read", { groupId: batchGroupId });
      expect((batchRead.group as { status: string }).status).toBe("closed");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
