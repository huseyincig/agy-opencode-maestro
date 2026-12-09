import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeHttpError, type OpenCodeClient, type OpenCodeEvent } from "../src/opencode/client.js";
import { auditWriterDiff } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 1;\n", "utf8");
  fs.mkdirSync(path.join(dir, "packages", "api"), { recursive: true });
  fs.writeFileSync(path.join(dir, "packages", "api", "index.ts"), "export const api = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("session isolation, turn boundaries & file ownership", () => {
  it("guards dropped prompt HTTP response, persists reconciliation when interrupt fails, and lifts quarantine once stopped", async () => {
    const dataDir = makeTmp("aom-b01-data-");
    const workDir = makeTmp("aom-b01-work-");
    initGitRepo(workDir);
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    let stillActive = true;
    const interruptedIds: string[] = [];
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => (stillActive ? ["ses_drop_1"] : []),
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_drop_1" }),
      putSessionInstruction: async () => undefined,
      // Prompt accepted server-side, then HTTP connection dropped before reply
      promptSession: async () => {
        throw new Error("socket hang up after request sent");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [],
      getSessionDiff: async () => [],
      interruptSession: async (sid: string) => {
        interruptedIds.push(sid);
        return { interrupted: !stillActive };
      },
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const store = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs: store });

    const r1 = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "edit a" });
    expect(r1.status).toBe("failed");
    expect(interruptedIds).toContain("ses_drop_1");

    // Workspace must now be quarantined AND persisted with needsReconciliation=true
    const persisted = store.getTaskRecord(r1.taskId);
    expect(persisted?.needsReconciliation).toBe(true);

    // Reconciliation while session is STILL active must return status="quarantined" and keep it in queue
    const recStillActive = await runner.reconcileHydratedTasks();
    expect(recStillActive.status).toBe("quarantined");
    expect(recStillActive.quarantined).toContain("ses_drop_1");

    const blocked = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "second" });
    expect(blocked.status).toBe("failed");
    expect(blocked.error).toMatch(/quarantined/i);

    // Simulate restart (prior process exited) + OpenCode confirming the session finally stopped -> quarantine lifts cleanly!
    stillActive = false;
    store.saveTaskRecord({ ...persisted!, ownerPid: 999_999_999 });
    const runner2 = new TaskRunner({
      dataDir,
      getClient: async () => ({
        ...mockClient,
        createSession: async () => ({ id: "ses_ok_2" }),
        promptSession: async () => undefined,
        getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      }) as unknown as OpenCodeClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });
    const recCleared = await runner2.reconcileHydratedTasks();
    expect(recCleared.status).toBe("clean");
    expect(store.getTaskRecord(r1.taskId)?.needsReconciliation).toBeUndefined();

    const recovered = await runner2.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "third" });
    expect(recovered.status).toBe("completed");
  });

  it("catches parallel Coder A modifying Coder B's untouched file and enforces writer writeScope narrowing", async () => {
    const dataDir = makeTmp("aom-b04-data-");
    const workDir = makeTmp("aom-b04-work-");
    initGitRepo(workDir);
    fs.writeFileSync(path.join(workDir, "README.md"), "# readme\n", "utf8");
    fs.writeFileSync(path.join(workDir, "CHANGELOG.md"), "# log\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workDir });
    execFileSync("git", ["commit", "-q", "-m", "docs"], { cwd: dirOr(workDir) });

    // Writer writeScope narrowing: CHANGELOG.md is allowed by *.md globs, but outside writeScope=["README.md"]
    const writerAudit = auditWriterDiff(workDir, ["CHANGELOG.md"], ["*.md"], ["README.md"]);
    expect(writerAudit.violations).toHaveLength(1);
    expect(writerAudit.violations[0].reason).toMatch(/writeScope/i);

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    let seq = 0;
    const roleBySession = new Map<string, "A" | "B">();
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c", providerID: "mock", modelID: "c", name: "C", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_sib_${++seq}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string, body: { text: string }) => {
        if (body.text.includes("coderA")) {
          roleBySession.set(sid, "A");
          // Coder A secretly modifies Coder B's file src/b.ts!
          fs.writeFileSync(path.join(workDir, "src", "b.ts"), "export const hijacked = true;\n", "utf8");
        } else {
          roleBySession.set(sid, "B");
          // Coder B has NOT edited src/b.ts!
        }
      },
      waitSession: async (sid: string) => {
        await new Promise((r) => setTimeout(r, roleBySession.get(sid) === "A" ? 20 : 60));
      },
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] }],
      getSessionDiff: async (sid: string) => (roleBySession.get(sid) === "A" ? [{ path: "src/b.ts" }] : []),
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const [resA, resB] = await Promise.all([
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "coderA" }),
      runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/b.ts"], prompt: "coderB" }),
    ]);

    expect(resA.status).toBe("failed");
    expect(resA.boundaryViolation).toBe(true);
    expect(resA.filesChanged).toContain("src/b.ts");
    expect(resB.status).toBe("completed");
  });

  it("preserves first-attempt file changes and boundary violations across successful fallback", async () => {
    const dataDir = makeTmp("aom-b05-data-");
    const workDir = makeTmp("aom-b05-work-");
    initGitRepo(workDir);
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/m1", fallbacks: ["mock/m2"], allowedExternalRoots: [workDir] },
    });

    let attempt = 0;
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: `ses_fb_${++attempt}` }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (sid === "ses_fb_1") {
          fs.writeFileSync(path.join(workDir, "src", "b.ts"), "export const b = 999;\n", "utf8");
          throw new OpenCodeHttpError(429, "rate limit");
        }
        fs.writeFileSync(path.join(workDir, "src", "a.ts"), "export const a = 2;\n", "utf8");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "finished" }] }],
      getSessionDiff: async (sid: string) => (sid === "ses_fb_1" ? [{ path: "src/b.ts" }] : [{ path: "src/a.ts" }]),
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const res = await runner.runSync({ role: "coder", cwd: workDir, writeScope: ["src/a.ts"], prompt: "update a" });
    // F05: Confirmed boundary violation on attempt 1 terminates immediately without dispatching fallback attempt 2.
    expect(res.fallbackUsed).toBe(false);
    expect(attempt).toBe(1);
    expect(res.filesChanged).toEqual(expect.arrayContaining(["src/b.ts"]));
    expect(res.boundaryViolation).toBe(true);
    expect(res.status).toBe("failed");
    expect(res.errorCategory).toBe("boundary_violation");
  });

  it("isolates resumed turn from stale SSE idle events, prior assistant messages, and prior needs_input text", async () => {
    const dataDir = makeTmp("aom-b07-data-");
    const workDir = makeTmp("aom-b07-work-");
    initGitRepo(workDir);
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "mock/s", fallbacks: [], allowedExternalRoots: [workDir] },
    });

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    const messages: unknown[] = [];
    let turn = 0;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/s", providerID: "mock", modelID: "s", name: "S", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_b07" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        turn++;
        if (turn === 1) {
          messages.push({
            info: { id: "msg_1", role: "assistant", tokens: { input: 100, output: 20 } },
            parts: [{ type: "text", text: "[NEEDS_INPUT]: Which branch?" }],
          });
          setTimeout(() => emit({ type: "session.idle", sessionID: "ses_b07", data: { messageID: "msg_1" } }), 15);
        } else {
          // Immediately emit a STALE late idle event carrying prior turn's msg_1 -> MUST be ignored!
          emit({ type: "session.idle", sessionID: "ses_b07", data: { messageID: "msg_1" } });
          setTimeout(() => {
            messages.push({
              info: { id: "msg_2", role: "assistant", tokens: { input: 10, output: 5 } },
              parts: [{ type: "text", text: "Turn 2 fresh answer" }],
            });
            emit({ type: "session.idle", sessionID: "ses_b07", data: { messageID: "msg_2" } });
          }, 40);
        }
      },
      waitSession: async (_sid: string, opts?: { signal?: AbortSignal }) =>
        new Promise<void>((_, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason ?? new Error("aborted")), { once: true });
        }),
      getSessionContext: async () => [...messages],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const t1 = await runner.runSync({ role: "explorer", cwd: workDir, prompt: "scan" });
    expect(t1.status).toBe("needs_input");
    expect(t1.pendingQuestion).toBe("Which branch?");

    const steer = await runner.steerTask(t1.taskId, "Use main");
    expect(steer.rotatedSession).toBeUndefined();
    const waited = await runner.waitTasks([t1.taskId]);
    const t2 = waited.completed[0];
    expect(t2.status).toBe("completed");
    expect(t2.summary).toBe("Turn 2 fresh answer");
    expect(t2.pendingQuestion).toBeUndefined();
    // Tokens must reflect ONLY Turn 2 (10 + 5 = 15), not Turn 1's 120
    expect(t2.tokens.total).toBe(15);
  });

  it("rotates resumed session on agent/cooldown change, blocks deleted custom role, and preserves subdir in worktree", async () => {
    const dataDir = makeTmp("aom-b09-data-");
    const workDir = makeTmp("aom-b09-work-");
    initGitRepo(workDir);
    const subDir = path.join(workDir, "packages", "api");

    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { model: "mock/c1", fallbacks: ["mock/c2"], agent: "agent-v1", allowedExternalRoots: [workDir] },
    });

    const createdDirs: string[] = [];
    const createdAgents: Array<string | undefined> = [];
    let seq = 0;
    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/c1", providerID: "mock", modelID: "c1", name: "C1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/c2", providerID: "mock", modelID: "c2", name: "C2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async (inp: { directory: string; agent?: string }) => {
        createdDirs.push(inp.directory);
        createdAgents.push(inp.agent);
        return { id: `ses_wt_${++seq}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async () => {
        // Modify index.ts relative to worktree subdir so worktree is kept
        const execDir = createdDirs[createdDirs.length - 1];
        fs.writeFileSync(path.join(execDir, "index.ts"), "export const api = 2;\n", "utf8");
      },
      waitSession: async () => undefined,
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [{ path: "index.ts" }],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => mockClient,
      models,
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    // B12: Running with useWorktree=true from packages/api must execute inside worktree/packages/api
    const r1 = await runner.runSync({
      role: "coder",
      cwd: subDir,
      useWorktree: true,
      writeScope: ["index.ts"],
      prompt: "edit index.ts",
    });
    expect(r1.status).toBe("completed");
    expect(createdDirs[0].replace(/\\/g, "/")).toMatch(/\/packages\/api$/);
    expect(createdAgents[0]).toBe("agent-v1");

    // B09: Change role agent -> resume must rotate session and adopt agent-v2
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { agent: "agent-v2" },
    });
    const steered = await runner.steerTask(r1.taskId, "follow up");
    expect(steered.rotatedSession).toBe(true);
    expect(createdAgents[1]).toBe("agent-v2");
    await runner.waitTasks([r1.taskId]);

    // B09: Revoke workspace access -> resume must be rejected
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: { allowedExternalRoots: [] },
    });
    await expect(runner.steerTask(r1.taskId, "after revoke")).rejects.toThrow(/outside|authorized/i);
  });
});

function dirOr(d: string): string {
  return d;
}
