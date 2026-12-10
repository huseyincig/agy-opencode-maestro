import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LiveStatusWriter } from "../src/live-status.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator } from "../src/opencode/go-quota.js";
import { compileRolePermissions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { AsyncSemaphore } from "../src/runner/admission.js";
import { formatToolBreadcrumb } from "../src/runner/helpers.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import { extractStructuredOutput } from "../src/structured.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.1.4 OpenCode v2.5 wire parity & polyglot verification shell regressions", () => {
  it("extracts touchedPaths, verifiedCommands (with state.content output), and skillsUsed (input.id) when OpenCode v2.5 sets executed:false on completed host tools", () => {
    const messages = [
      {
        id: "msg_a1",
        type: "assistant",
        time: { created: Date.now() },
        tokens: { input: 100, output: 50 },
        content: [
          {
            type: "tool",
            id: "call_skill_1",
            name: "skill",
            executed: false,
            native: true,
            state: {
              status: "completed",
              input: { id: "nc-security-and-crypto" },
              content: [{ type: "text", text: "<skill_content name=\"nc-security-and-crypto\">..." }],
            },
          },
          {
            type: "tool",
            id: "call_edit_1",
            name: "edit",
            executed: false,
            native: true,
            state: {
              status: "completed",
              input: { path: "apps/agent/core/structured-ops.mjs", oldString: "a", newString: "b" },
              content: [{ type: "text", text: "Updated" }],
            },
          },
          {
            type: "tool",
            id: "call_shell_ok",
            name: "shell",
            executed: false,
            native: true,
            state: {
              status: "completed",
              input: { command: "node --test apps/agent/test/read-shared-dir-safety.test.mjs" },
              metadata: { status: "completed", truncated: false, exit: 0 },
              content: [{ type: "text", text: "pass 5\nfail 0" }],
            },
          },
          {
            type: "tool",
            id: "call_shell_fail",
            name: "shell",
            executed: false,
            native: true,
            state: {
              status: "error",
              input: { command: "npx eslint apps/agent/core/structured-ops.mjs" },
              metadata: { status: "error", exit: 1 },
              content: [{ type: "text", text: "1 lint error" }],
            },
          },
          {
            type: "tool",
            id: "call_shell_denied",
            name: "shell",
            executed: false,
            native: true,
            state: {
              status: "denied",
              input: { command: "rm -rf /" },
              metadata: { exit: 0 },
            },
          },
          { type: "text", text: "Completed edits and ran tests." },
        ],
      },
    ];

    const extracted = extractAssistantOutput(messages);
    expect(extracted.successfulToolCalls).toBe(3);
    expect(extracted.skillsUsed).toEqual(["nc-security-and-crypto"]);
    expect(extracted.touchedPaths).toEqual(["apps/agent/core/structured-ops.mjs"]);
    expect(extracted.verifiedCommands).toHaveLength(2);
    expect(extracted.verifiedCommands[0]).toMatchObject({
      command: "node --test apps/agent/test/read-shared-dir-safety.test.mjs",
      exitCode: 0,
    });
    expect((extracted.verifiedCommands[0] as { outputExcerpt?: string }).outputExcerpt).toContain("pass 5");
    expect(extracted.verifiedCommands[1]).toMatchObject({
      command: "npx eslint apps/agent/core/structured-ops.mjs",
      exitCode: 1,
    });

    const structured = extractStructuredOutput("coder", extracted.text, [extracted.verifiedCommands[0]]);
    expect(structured?.verification?.verifiedByToolEvents).toBe(true);
    expect(structured?.verification?.verificationEvidence).toBe("complete");
  });

  it("records SSE confirmedTouchedPaths, sseVerifiedCommands, sseSkillsUsed (input.id), and breadcrumbs when session.tool.success carries executed:false", () => {
    const dataDir = makeTmp("aom-v014-sse-data-");
    const workDir = makeTmp("aom-v014-sse-work-");
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };

    const managed = {
      taskId: "tsk_sse_v25",
      role: "coder",
      baseRole: "coder",
      cwd: workDir,
      writeScopeRecorded: true,
      sessionId: "ses_v25",
      modelUsed: "mock/m1",
      stallThresholdMs: 60_000,
      status: "running",
      phase: "running",
      turnGeneration: 1,
      activeTurnGeneration: 1,
      confirmedTouchedPaths: new Set<string>(),
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      toolCount: 0,
      recentBreadcrumbs: [],
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
    } as unknown as ManagedTask;

    const client = {
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const state = {
      instanceId: "inst-v014",
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      goQuotaRotator: new OpenCodeGoQuotaRotator(),
      runLogs: new RunLogStore(dataDir),
      liveStatus: new LiveStatusWriter(dataDir, "inst-v014"),
      semaphore: new AsyncSemaphore(4),
      workspaceSemaphores: new Map(),
      modelSemaphores: new Map(),
      fileLocks: new FileOwnershipLockManager(),
      inflightInterrupts: new Map(),
      resumingTasks: new Set(),
      tasks: new Map([[managed.taskId, managed]]),
      hydratedInFlightSessions: [],
      reconcilePromise: null,
      maxRetainedTasks: 50,
    } as unknown as RunnerState;

    const tracker = subscribeTurnEvents(state, {
      client,
      managed,
      sessionId: "ses_v25",
      baseRole: "coder",
      execDir: workDir,
      waitAbort: new AbortController(),
      warnings: [],
    });

    const skillStartEvent: OpenCodeEvent = {
      type: "session.tool.called",
      data: { sessionID: "ses_v25", id: "c_sk", name: "skill", input: { id: "nc-security-and-crypto" }, executed: false },
    };
    expect(formatToolBreadcrumb(skillStartEvent, new Map())).toBe("-> [skill] nc-security-and-crypto");
    emit(skillStartEvent);
    emit({
      type: "session.tool.success",
      data: { sessionID: "ses_v25", id: "c_sk", name: "skill", executed: false },
    });

    emit({
      type: "session.tool.called",
      data: { sessionID: "ses_v25", id: "c_ed", name: "edit", input: { path: "apps/agent/core/git-ops.mjs" }, executed: false },
    });
    emit({
      type: "session.tool.success",
      data: { sessionID: "ses_v25", id: "c_ed", name: "edit", executed: false },
    });

    emit({
      type: "session.tool.called",
      data: { sessionID: "ses_v25", id: "c_sh", name: "shell", input: { command: "node --test apps/agent/test/a.test.mjs" }, executed: false },
    });
    emit({
      type: "session.tool.success",
      data: {
        sessionID: "ses_v25",
        id: "c_sh",
        name: "shell",
        executed: false,
        metadata: { exit: 0, status: "completed" },
        content: [{ type: "text", text: "pass 12" }],
      },
    });

    expect(Array.from(tracker.sseSkillsUsed)).toEqual(["nc-security-and-crypto"]);
    expect(managed.confirmedTouchedPaths.has("apps/agent/core/git-ops.mjs")).toBe(true);
    expect(tracker.sseVerifiedCommands).toHaveLength(1);
    expect(tracker.sseVerifiedCommands[0].exitCode).toBe(0);
    expect(tracker.getSuccessfulToolCount()).toBe(3);
    tracker.cleanup();
  });

  it("prevents false-positive boundary_violation between parallel shared-tree coders when OpenCode v2.5 sibling context has executed:false", async () => {
    const workDir = makeTmp("aom-v014-par-work-");
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src/coder1.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(workDir, "src/coder2.ts"), "export const b = 2;\n");

    const now = Date.now();
    const coder1 = {
      taskId: "tsk_c1",
      baseRole: "coder",
      cwd: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/coder1.ts"],
      sessionId: "ses_c1",
      confirmedTouchedPaths: new Set(["src/coder1.ts"]),
      startedAt: now - 200,
      turnGeneration: 1,
      activeTurnGeneration: 1,
    } as unknown as ManagedTask;

    const coder2 = {
      taskId: "tsk_c2",
      baseRole: "coder",
      cwd: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/coder2.ts"],
      sessionId: "ses_c2",
      confirmedTouchedPaths: new Set<string>(),
      startedAt: now - 190,
      turnGeneration: 1,
      activeTurnGeneration: 1,
    } as unknown as ManagedTask;

    const state = {
      fileLocks: new FileOwnershipLockManager(),
      tasks: new Map([
        [coder1.taskId, coder1],
        [coder2.taskId, coder2],
      ]),
    } as unknown as RunnerState;

    const client = {
      getSessionDiff: async () => [{ path: "src/coder1.ts" }, { path: "src/coder2.ts" }],
      getSessionContext: async (sid: string) =>
        sid === "ses_c2"
          ? [
              {
                id: "m_c2",
                type: "assistant",
                time: { created: now - 50 },
                content: [
                  {
                    type: "tool",
                    id: "call_c2_edit",
                    name: "edit",
                    executed: false,
                    state: { status: "completed", input: { path: "src/coder2.ts" } },
                  },
                ],
              },
            ]
          : [],
    } as unknown as OpenCodeClient;

    const audit = await auditSessionFiles(state, {
      client,
      managed: coder1,
      sessionId: "ses_c1",
      baseRole: "coder",
      execDir: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/coder1.ts"],
      sessionTouchedPaths: ["src/coder1.ts"],
      turnStartedAtMs: now - 200,
      warnings: [],
    });

    expect(audit.boundaryViolation).toBe(false);
    expect(audit.filesChanged).toEqual(["src/coder1.ts"]);
  });

  it("includes broad polyglot safe verification commands in default shell/bash allowlist while excluding arbitrary execution", () => {
    const rules = compileRolePermissions("coder", {});
    const allowedShells = new Set(rules.filter((r) => r.action === "shell" && r.effect === "allow").map((r) => r.resource));
    const allowedBashes = new Set(rules.filter((r) => r.action === "bash" && r.effect === "allow").map((r) => r.resource));

    for (const pat of [
      "node --test*",
      "node --check*",
      "bash -n*",
      "sh -n*",
      "shellcheck*",
      "ruff check*",
      "mypy*",
      "pyright*",
      "python3 -m pytest*",
      "go vet*",
      "cargo clippy*",
      "make test*",
      "dotnet test*",
      "swift test*",
      "prettier --check*",
    ]) {
      expect(allowedShells.has(pat)).toBe(true);
      expect(allowedBashes.has(pat)).toBe(true);
    }

    for (const unsafe of ["*", "node -e*", "python -c*", "bash -c*", "sh -c*", "rm*", "curl*"]) {
      expect(allowedShells.has(unsafe)).toBe(false);
      expect(allowedBashes.has(unsafe)).toBe(false);
    }
  });
});
