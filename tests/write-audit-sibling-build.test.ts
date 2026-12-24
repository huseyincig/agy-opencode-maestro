import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { buildRoleInstructions } from "../src/roles.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-write-audit-floor-"));
  tempDirs.push(dir);
  return dir;
}

function makeTask(opts: {
  taskId: string;
  cwd: string;
  writeScope: string[];
  startedAt: number;
  finishedAt?: number;
  confirmedTouchedPaths?: string[];
  filesChanged?: string[];
}): ManagedTask {
  return {
    taskId: opts.taskId,
    role: "coder",
    baseRole: "coder",
    cwd: opts.cwd,
    writeScope: opts.writeScope,
    writeScopeRecorded: true,
    status: opts.finishedAt ? "completed" : "running",
    phase: opts.finishedAt ? "completed" : "running",
    startedAt: opts.startedAt,
    finishedAt: opts.finishedAt,
    turnGeneration: 1,
    activeTurnGeneration: opts.finishedAt ? undefined : 1,
    toolCount: 1,
    modelUsed: "opencode-go/deepseek-v4.1-flash#high",
    sessionId: `ses_${opts.taskId}`,
    abortController: new AbortController(),
    confirmedTouchedPaths: new Set(opts.confirmedTouchedPaths ?? []),
    confirmedTouchedPathsAt: new Map((opts.confirmedTouchedPaths ?? []).map((p) => [p, opts.startedAt + 10])),
    result: opts.filesChanged
      ? {
          taskId: opts.taskId,
          sessionId: `ses_${opts.taskId}`,
          role: "coder",
          baseRole: "coder",
          status: "completed",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          fallbackUsed: false,
          durationMs: 100,
          skillsInjected: [],
          summary: "done",
          truncated: false,
          logPath: "",
          toolCount: 1,
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          costUsd: 0,
          filesChanged: opts.filesChanged,
          warnings: [],
        }
      : undefined,
  } as unknown as ManagedTask;
}

function makeState(tasks: ManagedTask[]): RunnerState {
  const map = new Map(tasks.map((t) => [t.taskId, t]));
  return {
    tasks: map,
    fileLocks: {
      resolveLockRoot: (cwd: string) => fs.realpathSync(cwd),
    },
  } as unknown as RunnerState;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("write-audit floor hardening and overlapping sibling dist diagnostics", () => {
  it("never excuses floor-blocked .git/secrets/.env paths even when a sibling claims them", async () => {
    const cwd = makeTempWorkspace();
    fs.mkdirSync(path.join(cwd, "packages/victim/dist/secrets"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "packages/victim/dist/secrets/prod.json"), '{"token":"x"}');
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1");

    const now = Date.now();
    const managed = makeTask({ taskId: "tsk_a", cwd, writeScope: ["mcps/a/**"], startedAt: now - 1000 });
    const sibling = makeTask({
      taskId: "tsk_b",
      cwd,
      writeScope: ["packages/victim/**"],
      startedAt: now - 1000,
      confirmedTouchedPaths: ["packages/victim/dist/secrets/prod.json"],
    });
    const client = {
      getSessionDiff: async () => [
        { path: "packages/victim/dist/secrets/prod.json" },
        { path: ".env" },
      ],
      getSessionContext: async () => [],
    } as unknown as OpenCodeClient;

    const warnings: string[] = [];
    const res = await auditSessionFiles(makeState([managed, sibling]), {
      client,
      managed,
      sessionId: managed.sessionId!,
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: managed.writeScope,
      turnStartedAtMs: now - 1000,
      peerClaims: [{ path: ".env", atMs: now - 500 }],
      signal: AbortSignal.timeout(2000),
      warnings,
    });

    expect(res.boundaryViolation).toBe(true);
    expect(res.filesChanged).toContain("packages/victim/dist/secrets/prod.json");
    expect(res.filesChanged).toContain(".env");
    expect(warnings.some((w) => w.includes("non-overridable .git or secret floor"))).toBe(true);
  });

  it("stays fail-closed on unattributed sibling dist/ writes and emits a useWorktree/--noEmit hint", async () => {
    const cwd = makeTempWorkspace();
    fs.mkdirSync(path.join(cwd, "packages/oc-media/dist"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "packages/oc-media/dist/index.js"), "export {};");

    const now = Date.now();
    const managed = makeTask({ taskId: "tsk_a", cwd, writeScope: ["mcps/oc-krita/**"], startedAt: now - 1000 });
    const sibling = makeTask({ taskId: "tsk_b", cwd, writeScope: ["packages/oc-media/**"], startedAt: now - 1000 });
    const client = {
      getSessionDiff: async () => [{ path: "packages/oc-media/dist/index.js" }],
      getSessionContext: async () => [],
    } as unknown as OpenCodeClient;

    const warnings: string[] = [];
    const res = await auditSessionFiles(makeState([managed, sibling]), {
      client,
      managed,
      sessionId: managed.sessionId!,
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: managed.writeScope,
      turnStartedAtMs: now - 1000,
      signal: AbortSignal.timeout(2000),
      warnings,
    });

    expect(res.boundaryViolation).toBe(true);
    expect(warnings.some((w) => w.includes("useWorktree: true") && w.includes("--noEmit"))).toBe(true);
  });

  it("does not emit the overlapping-sibling hint when no sibling overlapped", async () => {
    const cwd = makeTempWorkspace();
    fs.mkdirSync(path.join(cwd, "packages/oc-media/dist"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "packages/oc-media/dist/index.js"), "export {};");

    const now = Date.now();
    const managed = makeTask({ taskId: "tsk_solo", cwd, writeScope: ["mcps/oc-krita/**"], startedAt: now - 1000 });
    const client = {
      getSessionDiff: async () => [{ path: "packages/oc-media/dist/index.js" }],
      getSessionContext: async () => [],
    } as unknown as OpenCodeClient;

    const warnings: string[] = [];
    const res = await auditSessionFiles(makeState([managed]), {
      client,
      managed,
      sessionId: managed.sessionId!,
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: managed.writeScope,
      turnStartedAtMs: now - 1000,
      signal: AbortSignal.timeout(2000),
      warnings,
    });

    expect(res.boundaryViolation).toBe(true);
    expect(warnings.some((w) => w.includes("overlapping shared-tree write sibling"))).toBe(false);
  });

  it("instructs coder workers to avoid unscoped monorepo root builds outside writeScope", () => {
    const instructions = buildRoleInstructions("coder", {
      outputFormat: "structured",
      writeScope: ["packages/oc-media/src/**"],
    });
    expect(instructions).toContain("--noEmit");
    expect(instructions).toContain("--workspace=<pkg>");
  });
});
