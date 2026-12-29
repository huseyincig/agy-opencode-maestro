import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore, type PersistedTaskRecord } from "../src/run-log.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import { integrateTaskWorktree } from "../src/runner/worktree-integrate.js";
import { TaskRunner } from "../src/runner.js";

const MARKER = "BOUNDARY AUDIT ERROR:";
const tmpDirs: string[] = [];
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

function makeTmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aom-audit-incomplete-")));
  tmpDirs.push(dir);
  return dir;
}

function makeHarness() {
  const dataDir = makeTmp(), workDir = makeTmp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workDir, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(workDir, "README"), "x\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  applyRoleConfigPatch({
    dataDir, scope: "user", role: "coder", mode: "replace",
    patch: { model: "mock/primary", fallbacks: [], defaultSkills: [], allowedExternalRoots: [workDir] },
  });
  const sessionDirs = new Map<string, string>();
  const messages = new Map<string, unknown[]>();
  const turn: { edit?: (dir: string) => string[]; diff: string[]; diffError?: string; fail?: boolean } = { diff: [] };
  let seq = 0;
  const client = {
    listAgents: async () => [], getDefaultModel: async () => null, listSkills: async () => [],
    listModels: async () => [{
      id: "mock/primary", providerID: "mock", modelID: "primary", name: "primary", isFree: true,
      supportsTools: true, variants: [], contextLimit: 100_000,
    }],
    listActiveSessions: async () => [],
    createSession: async (input: { directory: string }) => {
      const id = `ses_${++seq}`; messages.set(id, []); sessionDirs.set(id, input.directory); return { id };
    },
    putSessionInstruction: async () => undefined, waitSession: async () => undefined, updateSession: async () => undefined,
    getSessionDiff: async () => {
      if (turn.diffError) throw new Error(turn.diffError);
      return turn.diff.map((file) => ({ path: file }));
    },
    interruptSession: async () => ({ interrupted: true }), replyPermission: async () => undefined,
    subscribeEvents: () => () => undefined, waitEventStreamReady: async () => true,
    promptSession: async (sessionId: string) => {
      if (turn.fail) throw new Error("dispatch failed");
      turn.diff = turn.edit?.(sessionDirs.get(sessionId)!) ?? [];
      turn.edit = undefined;
      messages.get(sessionId)!.push({ role: "assistant", text: "done", tokens: { input: 5, output: 5 } });
    },
    getSessionContext: async (sessionId: string) => messages.get(sessionId) ?? [],
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const models = new ModelCatalogService({ client, cooldowns, coldRetryDelayMs: 0 });
  const start = () => {
    const runner = new TaskRunner({ dataDir, getClient: async () => client, models, cooldowns, runLogs: new RunLogStore(dataDir) });
    return { runner, state: (runner as unknown as { state: RunnerState }).state };
  };
  return { ...start(), start, client, workDir, turn };
}

type Harness = ReturnType<typeof makeHarness>;
type Live = Pick<Harness, "runner" | "state">;

async function steer(live: Live, taskId: string) {
  await live.runner.steerTask(taskId, "Continue");
  await live.state.tasks.get(taskId)!.promise;
  return live.state.tasks.get(taskId)!.result!;
}

/** Turn 1 edits `src/a.ts` cleanly; turn 2 cannot fetch the session diff. */
async function makeIncompleteAuditTask(h: Harness, useWorktree = true) {
  h.turn.edit = (dir) => {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "a\n");
    return ["src/a.ts"];
  };
  const first = await h.runner.runSync({ role: "coder", cwd: h.workDir, prompt: "A", useWorktree, writeScope: ["src/**"] });
  expect(first).toMatchObject({ status: "completed", filesChanged: ["src/a.ts"] });
  h.turn.diffError = "diff backend exploded";
  const second = await steer(h, first.taskId);
  h.turn.diffError = undefined;
  expect(second).toMatchObject({ status: "failed", boundaryViolation: true, filesChanged: ["src/a.ts"] });
  expect(second.warnings.join("\n")).toContain(MARKER);
  return first.taskId;
}

async function expectStillBlocked(live: Live, workDir: string, taskId: string) {
  const result = live.state.tasks.get(taskId)!.result!;
  expect(result).toMatchObject({ status: "failed", boundaryViolation: true, errorCategory: "boundary_violation" });
  expect(result.warnings[0]).toContain(MARKER);
  await expect(integrateTaskWorktree(live.state, taskId, { mcpRoots: [workDir], allowPartial: true }))
    .rejects.toThrow(/boundary violation/);
  expect(fs.existsSync(path.join(workDir, "src", "a.ts"))).toBe(false);
}

describe("incomplete session diff audit", () => {
  it("retains session-touched paths when the diff fetch fails", async () => {
    const h = makeHarness();
    h.turn.diffError = "boom";
    const warnings: string[] = [];
    const audit = await auditSessionFiles(h.state, {
      client: h.client, managed: { taskId: "tsk_x" } as ManagedTask, sessionId: "ses_x", baseRole: "coder",
      execDir: h.workDir, allowedWriteGlobs: [], writeScope: ["src/**"],
      sessionTouchedPaths: ["src/b.ts", path.join(h.workDir, "src", "c.ts")], warnings,
    });
    expect(audit).toEqual({ filesChanged: ["src/b.ts", "src/c.ts"], boundaryViolation: true });
    expect(warnings.join("\n")).toContain(MARKER);
  });

  it("stays a violation across later clean turns and refuses integration", async () => {
    const h = makeHarness();
    const taskId = await makeIncompleteAuditTask(h);
    for (let turn = 3; turn <= 4; turn++) {
      await steer(h, taskId);
      await expectStillBlocked(h, h.workDir, taskId);
    }
  });

  it("keeps the marker through a failed resume and a following clean turn", async () => {
    const h = makeHarness();
    const taskId = await makeIncompleteAuditTask(h);
    h.turn.fail = true;
    const failed = await steer(h, taskId);
    expect(failed).toMatchObject({ status: "failed", boundaryViolation: true });
    expect(failed.warnings[0]).toContain(MARKER);
    h.turn.fail = false;
    await steer(h, taskId);
    await expectStillBlocked(h, h.workDir, taskId);
  });

  it("keeps the marker on shared-tree tasks", async () => {
    const h = makeHarness();
    const taskId = await makeIncompleteAuditTask(h, false);
    await steer(h, taskId);
    const fourth = await steer(h, taskId);
    expect(fourth).toMatchObject({ status: "failed", boundaryViolation: true });
    expect(fourth.warnings[0]).toContain(MARKER);
  });

  it("keeps a tolerated audit timeout visible across later clean and failed resumes without a violation", async () => {
    const h = makeHarness();
    const first = await h.runner.runSync({ role: "coder", cwd: h.workDir, prompt: "A", useWorktree: true, writeScope: ["src/**"] });
    h.turn.diffError = "diff request timed out";
    const timedOut = await steer(h, first.taskId);
    h.turn.diffError = undefined;
    expect(timedOut.status).not.toBe("failed");
    expect(timedOut.boundaryViolation).not.toBe(true);
    expect(timedOut.warnings.join("\n")).toContain("file audit timed out");

    let inFlight: PersistedTaskRecord | undefined;
    h.turn.edit = () => { inFlight = h.state.runLogs.getTaskRecord(first.taskId); return []; };
    const clean = await steer(h, first.taskId);
    expect(inFlight!.warnings?.[0]).toContain("file audit timed out");
    expect(inFlight!.boundaryViolation).not.toBe(true);
    h.turn.fail = true;
    const failed = await steer(h, first.taskId);
    h.turn.fail = false;
    const again = await steer(h, first.taskId);
    for (const result of [clean, failed, again]) {
      expect(result.boundaryViolation).not.toBe(true);
      expect(result.warnings[0]).toContain("file audit timed out");
      expect(result.warnings.join("\n")).not.toContain(MARKER);
    }
    expect(h.state.runLogs.getTaskRecord(first.taskId)?.warnings?.[0]).toContain("file audit timed out");
  });

  it("records the post-integration state after a worktree is merged", async () => {
    const h = makeHarness();
    h.turn.edit = (dir) => {
      fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
      return ["b.txt"];
    };
    const first = await h.runner.runSync({ role: "coder", cwd: h.workDir, prompt: "A", useWorktree: true, writeScope: ["**"] });
    expect(h.state.runLogs.getTaskRecord(first.taskId)?.integrationState).toBe("isolated_changes_pending");
    await integrateTaskWorktree(h.state, first.taskId, { dryRun: true });
    expect(h.state.runLogs.getTaskRecord(first.taskId)?.integrationState).toBe("isolated_changes_pending");
    await integrateTaskWorktree(h.state, first.taskId);
    const record = h.state.runLogs.getTaskRecord(first.taskId)!;
    expect(record.worktreePath).toBeUndefined();
    expect(record.integrationState).toBe("integrated");
  });

  it("survives a crash mid-resume and rehydration", async () => {
    const h = makeHarness();
    const taskId = await makeIncompleteAuditTask(h);
    let inFlight: PersistedTaskRecord | undefined;
    h.turn.edit = () => { inFlight = h.state.runLogs.getTaskRecord(taskId); return []; };
    await steer(h, taskId);
    expect(inFlight).toMatchObject({ status: "running", boundaryViolation: true, errorCategory: "boundary_violation" });
    expect(inFlight!.warnings?.[0]).toContain(MARKER);

    h.state.runLogs.saveTaskRecord({ ...inFlight!, ownerInstanceId: "crashed", ownerPid: 2_147_483_646, updatedAt: Date.now() });
    const restarted = h.start();
    const recovered = restarted.state.tasks.get(taskId)!.result!;
    expect(recovered).toMatchObject({ status: "cancelled", boundaryViolation: true });
    expect(recovered.warnings.join("\n")).toContain(MARKER);

    await steer(restarted, taskId);
    await expectStillBlocked(restarted, h.workDir, taskId);
  });
});
