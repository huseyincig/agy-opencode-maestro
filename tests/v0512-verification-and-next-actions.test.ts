import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { applyRoleConfigPatch } from "../src/config.js";
import { type PersistedTaskRecord, RunLogStore } from "../src/run-log.js";
import { attachNextActions } from "../src/runner/execution-finalize.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { detachWorktreeFromTask, markWorktreeDetachedInMemory } from "../src/runner/worktree-integrate-helpers.js";
import { TaskRunner } from "../src/runner.js";
import { extractStructuredOutput } from "../src/structured.js";
import { tokenizeShellArgs } from "../src/structured-verification-helpers.js";
import { canonicalVerificationTarget, summarizeExitEvidence } from "../src/structured-verification.js";
import type { TaskResult } from "../src/types.js";

const fail = (command: string) => ({ command, exitCode: 1 });
const pass = (command: string) => ({ command, exitCode: 0 });
const summarize = (first: string, second: string) => summarizeExitEvidence([fail(first), pass(second)], true);

const NODE = "node --import ./test/setup-env.ts --test";
const FILE = "test/gui-experimental.test.ts";
const FILTERED = `${NODE} --test-name-pattern="pending reload" ${FILE}`;
const UNFILTERED = `${NODE} ${FILE}`;

describe("tokenizeShellArgs", () => {
  it.each([
    [`a --x="b c" d`, ["a", "--x=b c", "d"]],
    [`a -t 'b  c' d`, ["a", "-t", "b  c", "d"]],
    [`a b\\ c "d \\" e"`, ["a", "b c", 'd " e']],
    [`  a   b  `, ["a", "b"]],
    [`a 'b\\' c`, ["a", "b\\", "c"]],
  ])("splits %s", (input, expected) => {
    expect(tokenizeShellArgs(input)).toEqual(expected);
  });
});

describe("bug 1B: quoted test-name filters (tsk_myae9tgt_875c0f90)", () => {
  it("keeps concrete files on the filtered target", () => {
    expect(canonicalVerificationTarget(FILTERED)).toMatchObject({ files: [FILE], isSuite: false });
  });

  it.each([
    [FILTERED, UNFILTERED],
    [FILTERED, `${NODE}`],
    [`npx vitest run -t 'pending reload' ${FILE}`, `npx vitest run ${FILE}`],
  ])("%s is cleared by %s", (failing, passing) => {
    expect(summarize(failing, passing).anyFailed).toBe(false);
  });

  it.each([
    [UNFILTERED, FILTERED],
    [`npx vitest run ${FILE}`, `npx vitest run -t "pending reload" ${FILE}`],
    [`npx vitest run ${FILE}`, `NODE_OPTIONS=--no-warnings npx vitest run ${FILE}`],
    [FILTERED, `${NODE} test/other.test.ts`],
  ])("%s is NOT cleared by %s", (failing, passing) => {
    expect(summarize(failing, passing).anyFailed).toBe(true);
  });
});

describe("bug 1C: pkg:test path-prefix filter (tsk_myagcshi_a7064398)", () => {
  const ws = "npm test --workspace=packages/oc-studio --";
  const failing = `${ws} tests/gui-inspect-skills.test.ts`;

  it("is cleared by a passing prefix filter in the same workspace", () => {
    expect(summarize(failing, `${ws} tests/gui-`).anyFailed).toBe(false);
  });

  it.each([
    `${ws} gui`,
    `${ws} tests/gui`,
    `${ws} tests/other-`,
    `${ws} tests/gui-inspect.ts`,
    "npm test --workspace=packages/other -- tests/gui-",
    "npm test -- tests/gui-",
  ])("is NOT cleared by %s", (passing) => {
    expect(summarize(failing, passing).anyFailed).toBe(true);
  });
});

describe("shell comments cannot spoof a rerun", () => {
  it("keeps the failure when the failing file is only named in a comment", () => {
    const failing = "npx vitest run tests/fail.test.ts";
    const commented = "npx vitest run tests/pass.test.ts #/ tests/fail.test.ts";
    expect(canonicalVerificationTarget(commented).family).toBe("other");
    expect(summarize(failing, commented).anyFailed).toBe(true);
    expect(extractStructuredOutput("coder", "Done.", [fail(failing), pass(commented)])?.verification?.ok).toBe(false);
  });

  it.each([`npx vitest run -t "#12" tests/a.test.ts`, "npx vitest run tests/a#1.test.ts"])(
    "does not treat a quoted or mid-word # as a comment: %s",
    (command) => {
      expect(canonicalVerificationTarget(command).family).toBe("test");
    },
  );
});

describe("pkg:test directory filters are not assumed recursive", () => {
  it.each(["tests/", "tests/gui-"])("%s does not clear a nested test", (filter) => {
    const nested = filter.endsWith("-") ? "tests/gui-panels/a.test.js" : "tests/sub/a.test.js";
    expect(summarize(`npm test -- ${nested}`, `npm test -- ${filter}`).anyFailed).toBe(true);
  });

  it.each([
    ["tests/", "tests/a.test.js"],
    ["tests/gui-", "tests/gui-inspect-skills.test.ts"],
  ])("%s still clears %s", (filter, file) => {
    const ws = "npm test --workspace=packages/oc-studio --";
    expect(summarize(`${ws} ${file}`, `${ws} ${filter}`).anyFailed).toBe(false);
  });
});

describe("bug 1A: historical prose never overrides superseding exit evidence", () => {
  const cmd = "npx vitest run tests/a.test.ts";
  const redGreen = [fail(cmd), pass(cmd)];
  const verify = (text: string, cmds = redGreen) => extractStructuredOutput("coder", text, cmds)?.verification;

  it.each([
    ["tsk_myackamp_29441e5d", "I added the regression test; the first test run failed on it (146 of 147 passed).\nAfter the fix all 147 tests passed."],
    ["tsk_myamr78c_f634f39c", "The reported failure (146 passed, 1 failed) came from the run before my fix."],
    ["possessive", "Before our fix, 1 test failed."],
    ["unmatched recap wording", "My TDD baseline showed 146 passed, 1 failed."],
    ["negated unresolved", "My TDD baseline showed 1 failed.\nNothing is unresolved."],
  ])("%s", (_id, text) => {
    expect(verify(text)).toMatchObject({ ok: true, verifiedByToolEvents: true, intermediateFailures: 1 });
  });

  it.each([
    "146 passed, 1 failed. One test still fails.",
    "1 failed; it remains failing.",
    "1 failed and is unresolved.",
    "1 failed; the suite is not yet green.",
    "1 failed and I can't fix it.",
    "1 failed; I cannot fix it.",
    "2 tests are currently failing.",
  ])("active failure prose still fails: %s", (text) => {
    expect(verify(text)?.ok).toBe(false);
  });

  it.each([
    "Tests 2 failed",
    "FAIL tests/a.test.ts > breaks",
    "Test Files 1 failed",
  ])("a surviving runner-shaped failure still fails: %s", (line) => {
    expect(verify(`Implemented the fix.\n${line}`)?.ok).toBe(false);
  });

  it.each([
    "Full suite: 146 passed, 1 failed (pre-existing, unrelated).",
    "Full suite: 146 passed, 1 failed.",
    "Before the fix 1 failed.\nFinal run: 146 passed, 1 failed.",
    "2 failures remaining in payments",
    "3 tests continue to fail",
    "1 test not fixed",
    "The earlier failure is unchanged: 1 failed.",
  ])("a current failure survives a superseded run: %s", (text) => {
    expect(verify(text)?.ok).toBe(false);
  });

  it("preserves the prose verdict without intermediate tool failures", () => {
    expect(verify("146 passed, 1 failed.", [pass(cmd)])?.ok).toBe(false);
  });

  it("preserves the prose verdict with partial or failing tool evidence", () => {
    expect(verify("146 passed, 1 failed.", [...redGreen, { command: "npx tsc --noEmit" } as never])?.ok).toBe(false);
    expect(verify("All good.", [pass(cmd), fail(cmd)])?.ok).toBe(false);
  });

  it("does not discount test failures when no test run passed", () => {
    const tsc = "npx tsc --noEmit";
    expect(verify("146 passed, 1 failed.", [fail(tsc), pass(tsc)])?.ok).toBe(false);
  });
});

const baseResult = (patch: Partial<TaskResult>): TaskResult => ({
  taskId: "tsk_1", role: "coder", status: "completed", modelUsed: "mock/m1", fallbackUsed: false,
  durationMs: 1, skillsInjected: [], summary: "", truncated: false, logPath: "", toolCount: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } as TaskResult["tokens"],
  costUsd: 0, filesChanged: [], warnings: [], ...patch,
});
const actions = (patch: Partial<TaskResult>) => attachNextActions(baseResult(patch)).nextActions;

describe("TaskResult.nextActions", () => {
  it.each([
    { filesChanged: ["packages/a/dist/index.js"] },
    { filesChanged: ["build/x.js"] },
    { filesChanged: ["src/types.d.ts"] },
    { warnings: ['BOUNDARY VIOLATION: coder modified disallowed path "lib/x.js.map" (outside writeScope)'] },
  ])("suggests a worktree for build-output violations: %o", (patch) => {
    expect(actions({ status: "failed", boundaryViolation: true, ...patch })).toEqual([
      "Boundary violation on build output — rerun with useWorktree: true (and land via aom_integrate_worktree) or restrict checks to --noEmit.",
    ]);
  });

  it("ignores source-only violations even when the hint mentions dist/", () => {
    expect(actions({
      status: "failed", boundaryViolation: true, filesChanged: ["src/a.ts"],
      warnings: ["Hint: monorepo builds emitting tracked dist/ artifacts, use useWorktree: true."],
    })).toBeUndefined();
  });

  it.each(["isolated_changes_pending", "unintegrated_commits"] as const)("suggests integration for %s", (integrationState) => {
    expect(actions({ worktreeStatus: { dirty: true, integrationState } })).toEqual([
      'Pending isolated worktree changes — preview via aom_integrate_worktree({ taskId: "tsk_1", dryRun: true }) then integrate.',
    ]);
  });

  it("suggests steering for unresolved verification only when completed", () => {
    const structured = { verification: { ok: false, failingTests: [] } };
    expect(actions({ structured })).toEqual([
      'Verification unresolved — inspect failing commands/logs and continue in the same session via aom_steer_task({ taskId: "tsk_1" }).',
    ]);
    expect(actions({ structured, status: "failed" })).toBeUndefined();
  });

  it("flags a truncated reviewer diff once", () => {
    const warning = "Reviewer git diff truncated at 500 chars.";
    expect(actions({ warnings: [warning, warning] })).toEqual([
      "Reviewer diff was truncated — inspect listed omitted files or re-run with gitDiffScope.excludePaths / higher diffMaxChars.",
    ]);
  });

  it("omits the field on clean runs", () => {
    expect("nextActions" in attachNextActions(baseResult({ worktreeStatus: { dirty: false, integrationState: "clean_empty" } }))).toBe(false);
  });
});

describe("nextActions after integration or detachment", () => {
  const pending = () => attachNextActions(baseResult({
    worktreePath: "/wt", worktreeStatus: { dirty: true, integrationState: "isolated_changes_pending" },
  }));
  const state = (saved: unknown[]) => ({ runLogs: { saveTaskRecord: (r: unknown) => saved.push(r) } }) as unknown as RunnerState;

  it("drops only the pending-worktree action on detach", () => {
    const result = pending();
    result.nextActions!.push("keep me");
    markWorktreeDetachedInMemory({ result } as unknown as ManagedTask);
    expect(result.nextActions).toEqual(["keep me"]);

    const only = pending();
    markWorktreeDetachedInMemory({ result: only } as unknown as ManagedTask);
    expect("nextActions" in only).toBe(false);
  });

  it("drops it from a record-only task", () => {
    const saved: unknown[] = [];
    const record = { taskId: "tsk_1", worktreePath: "/wt", nextActions: pending().nextActions };
    detachWorktreeFromTask(state(saved), undefined, record as unknown as PersistedTaskRecord);
    expect(saved).toEqual([{ taskId: "tsk_1" }]);
  });

  it("clears a stale array when recomputed actions are empty", () => {
    expect("nextActions" in attachNextActions(baseResult({ nextActions: ["stale"] }))).toBe(false);
  });
});

describe("nextActions wiring", () => {
  const tmpDirs: string[] = [];
  const makeTmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-next-"));
    tmpDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  it("attaches nextActions to a finalized task with failing verification", async () => {
    const cwd = makeTmp();
    execFileSync("git", ["init", "-q"], { cwd, stdio: "ignore" });
    const dataDir = makeTmp();
    applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", caller: "direct", patch: { maxVerificationRepairTurns: 0 } });
    applyRoleConfigPatch({ dataDir, scope: "user", role: "coder", mode: "replace", caller: "direct", patch: { model: "mock/m1", fallbacks: [] } });
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const messages: unknown[] = [];
    const client = {
      listAgents: async () => [], listSkills: async () => [], getDefaultModel: async () => null,
      listModels: async () => [{ id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] }],
      listActiveSessions: async () => [], createSession: async () => ({ id: "ses_1" }),
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        messages.push({
          info: { id: "m1", role: "assistant", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
          parts: [
            { type: "tool", tool: "shell", id: "c1", state: { status: "completed", input: { command: "npm test" }, metadata: { exit: 1 }, output: "1 failed" } },
            { type: "text", text: "One test still fails." },
          ],
        });
        setTimeout(() => { for (const fn of listeners) fn({ type: "session.idle", sessionID: sid } as OpenCodeEvent); }, 5);
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => messages, getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }), updateSession: async () => undefined,
      replyPermission: async () => undefined, waitEventStreamReady: async () => true,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    } as unknown as OpenCodeClient;
    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir, getClient: async () => client, models: new ModelCatalogService({ client, cooldowns }),
      cooldowns, runLogs: new RunLogStore(dataDir),
    });
    const res = await runner.runSync({ role: "coder", prompt: "Fix", cwd }, { mcpRoots: [cwd] });
    expect(res.status).toBe("completed");
    expect(res.nextActions?.[0]).toContain(`aom_steer_task({ taskId: "${res.taskId}" })`);
  });
});
