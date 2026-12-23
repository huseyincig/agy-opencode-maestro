import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch, DEFAULT_MAX_RETAINED_RUNS, loadEffectiveConfig } from "../src/config.js";
import { buildRoleInstructions, compileRolePermissions, WORKSPACE_SAFE_SHELL_TOKEN } from "../src/roles.js";
import { expandShellPatternVariants } from "../src/roles/permissions.js";
import { RunLogStore } from "../src/run-log.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { persistTask } from "../src/runner/recovery.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import {
  isIncompleteFinishReason,
  isSuspectedIncompleteNarration,
  normalizeToolErrorDetail,
  shouldAutoContinueIncompleteTurn,
} from "../src/runner/turn-helpers.js";
import { createExecutionDeadline, emptyTokens, snapshotTaskProgress } from "../src/runner/helpers.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { extractStructuredOutput } from "../src/structured.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("Shell allowlist, opt-in workspace-safe profile & defense-in-depth deny floor", () => {
  it("keeps positive allowlist as default, supports opt-in workspace-safe, denies bypass vectors, and rejects raw '*'", () => {
    const defaultRules = compileRolePermissions("coder", {});
    expect(defaultRules.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "allow")).toBe(false);
    expect(defaultRules.some((r) => r.action === "shell" && r.resource === "npm run build*" && r.effect === "allow")).toBe(true);

    // Explicit opt-in workspace-safe emits shell:* BEFORE the defense-in-depth deny floor
    const wsRules = compileRolePermissions("coder", { allowedShellPatterns: [WORKSPACE_SAFE_SHELL_TOKEN] });
    const lastAllowIdx = wsRules.reduce((acc, r, i) => (r.action === "shell" && r.effect === "allow" ? i : acc), -1);
    expect(wsRules[lastAllowIdx]).toEqual({ action: "shell", resource: "*", effect: "allow" });
    for (const denied of [
      "curl *", "*/curl *", "git push*", "git -* push*", "sudo *", "rm -rf /*",
      "npm publish*", "gh *", "bash -c*", "*/bash -c*", "node -e*", "python3 -c*",
      "*$(*", "*`*", "*;*", "*--import /*", "*--import ../*",
      "*.env", "*secrets/*", "*/.aws/*", "*/proc/*/environ*", "*LD_PRELOAD=*", "*NODE_OPTIONS=*", "*PATH=*",
    ]) {
      const idx = wsRules.findIndex((r) => r.action === "shell" && r.resource === denied && r.effect === "deny");
      expect(idx, `expected deny rule for ${denied}`).toBeGreaterThan(lastAllowIdx);
    }

    // Raw "*" alone is never expanded into an allow rule
    const rawStar = compileRolePermissions("coder", { allowedShellPatterns: ["*"] });
    expect(rawStar.some((r) => r.action === "shell" && r.effect === "allow")).toBe(false);
    expect(expandShellPatternVariants("*")).toEqual([]);
  });

  it("blocks MCP widening to workspace-safe and blocks MCP changes to maxRetainedRuns while allowAgentPolicyEscalation=false", () => {
    const dataDir = makeTmp("aom-shell-pol-");
    applyRoleConfigPatch({ dataDir, scope: "user", role: "coder", mode: "replace", patch: { allowedShellPatterns: ["npm test*"] } });
    expect(() =>
      applyRoleConfigPatch({
        dataDir, scope: "user", role: "coder", mode: "replace", caller: "mcp",
        patch: { allowedShellPatterns: [WORKSPACE_SAFE_SHELL_TOKEN] },
      }),
    ).toThrow(/allowedShellPatterns/);

    // MCP must NOT raise or lower maxRetainedRuns while allowAgentPolicyEscalation=false
    expect(() =>
      applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", caller: "mcp", patch: { maxRetainedRuns: 500 } }),
    ).toThrow(/maxRetainedRuns/);
    expect(() =>
      applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", caller: "mcp", patch: { maxRetainedRuns: 10 } }),
    ).toThrow(/maxRetainedRuns/);

    // Direct user edit succeeds
    applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", patch: { maxRetainedRuns: 350 } });
    expect(loadEffectiveConfig({ dataDir }).maxRetainedRuns).toBe(350);
  });

  it("retains env-prefix, node flag-order, and local node_modules/.bin expansion for explicit allowlists", () => {
    const npmVars = expandShellPatternVariants("npm run build*");
    expect(npmVars).toContain("*=* npm run build*");
    expect(npmVars).toContain("env *=* npm run build*");

    const nodeVars = expandShellPatternVariants("node --test*");
    expect(nodeVars).toContain("node --import * --test*");
    expect(nodeVars).toContain("*=* node --import * --test*");

    const oxlintVars = expandShellPatternVariants("oxlint*");
    expect(oxlintVars).toContain("./node_modules/.bin/oxlint*");
  });
});

describe("Read-only bash/shell boundary clarity and external_directory guidance", () => {
  it("emits explicit disabled bash/shell and external_directory boundaries for explorer and normalizes alias error", () => {
    const instr = buildRoleInstructions("explorer", { outputFormat: "structured" });
    expect(instr).toContain("`bash` and `shell` tools are disabled and unavailable in the explorer role");
    expect(instr).toContain("read, glob, grep, list, lsp, websearch, webfetch, skill");
    expect(instr).toContain("external_directory");

    const normalized = normalizeToolErrorDetail("explorer", "bash", 'tool.execution: No tool named "shell" is currently available.');
    expect(normalized).toContain("Role policy: bash/shell tool disabled for explorer role");
    expect(normalizeToolErrorDetail("coder", "bash", 'No tool named "shell"')).toBe('No tool named "shell"');
  });
});

describe("Protocol-first incomplete turn detection & one-shot auto-continue", () => {
  it("triggers on finish=length/tool-calls/unknown, ignores content-filter, and resets stale finish across messages", () => {
    expect(isIncompleteFinishReason("length")).toBe(true);
    expect(isIncompleteFinishReason("tool-calls")).toBe(true);
    expect(isIncompleteFinishReason("unknown")).toBe(true);
    expect(isIncompleteFinishReason("content-filter")).toBe(false);
    expect(isIncompleteFinishReason("stop")).toBe(false);

    // Stale finish="tool-calls" on earlier assistant message must NOT leak onto a final message omitting finish
    const extracted = extractAssistantOutput([
      { info: { id: "m1", role: "assistant", finish: "tool-calls" }, parts: [{ type: "tool", id: "t1", name: "read", state: { status: "completed" } }] },
      { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "## Summary\nAll findings verified." }] },
    ]);
    expect(extracted.lastFinishReason).toBeUndefined();

    expect(
      shouldAutoContinueIncompleteTurn({
        finalStatus: "completed", boundaryViolation: false, currentTurnFileCount: 0,
        text: "Şimdi yapılandırma modülünü inceliyorum", toolCalls: 1, finishReason: "length",
      }),
    ).toBe(true);
    expect(isSuspectedIncompleteNarration("Sonraki adim olarak dosyayi okuyalim:")).toBe(true);
    expect(isSuspectedIncompleteNarration("Verified src/runner/output.ts:98 cleanly.")).toBe(false);
  });

  it("performs strictly one automatic continuation inside the same session on protocol finish=tool-calls", async () => {
    const dataDir = makeTmp("aom-autocont-data-");
    const workDir = makeTmp("aom-autocont-work-");
    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const promptsSent: string[] = [];
    let callCount = 0;

    const client = {
      subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      promptSession: async (_sid: string, body: { text: string }) => {
        promptsSent.push(body.text);
        callCount++;
        const turn = callCount;
        queueMicrotask(() => {
          for (const cb of listeners) cb({ type: "session.execution.succeeded", properties: { sessionID: "ses_ac", turn } });
        });
      },
      waitSession: async () => undefined,
      getSessionContext: async () => {
        if (callCount === 0) return [];
        if (callCount === 1) {
          return [{ info: { id: "msg_1", role: "assistant", finish: "tool-calls", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } }, cost: 0 }, parts: [{ type: "text", text: "Inceleme devam ediyor..." }] }];
        }
        return [
          { info: { id: "msg_1", role: "assistant", finish: "tool-calls", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } }, cost: 0 }, parts: [{ type: "text", text: "Inceleme devam ediyor..." }] },
          { info: { id: "msg_2", role: "assistant", finish: "stop", tokens: { input: 120, output: 80, reasoning: 0, cache: { read: 90, write: 0 } }, cost: 0 }, parts: [{ type: "text", text: "## Summary\nCompleted full analysis." }] },
        ];
      },
      interruptSession: async () => true,
      listActiveSessions: async () => ({}),
    } as unknown as OpenCodeClient;

    const managed: ManagedTask = {
      taskId: "tsk_ac_1", role: "explorer", baseRole: "explorer", cwd: workDir, writeScopeRecorded: true,
      modelUsed: "mock/m1", stallThresholdMs: 120_000, status: "running", phase: "running", turnGeneration: 0,
      confirmedTouchedPaths: new Set(), startedAt: Date.now(), lastEventAt: Date.now(), toolCount: 0,
      recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve({} as never),
    };
    const state = {
      instanceId: "inst_ac", runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined },
      fileLocks: { resolveLockRoot: (cwd: string) => cwd }, tasks: new Map(),
    } as unknown as RunnerState;
    const warnings: string[] = [];

    const result = await runSessionTurn(state, {
      client, managed, sessionId: "ses_ac", execDir: workDir, promptText: "Inspect module.", sendPrompt: true,
      resolvedRole: "explorer", baseRole: "explorer", modelStr: "mock/m1", fallbackUsed: false,
      skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: [], maxOutputChars: 24_000,
      logPath: state.runLogs.getLogPath("tsk_ac_1"), warnings, queueMs: 0, execStartMs: Date.now(),
    });

    expect(promptsSent).toHaveLength(2);
    expect(result.status).toBe("completed");
    expect(result.summary).toContain("Completed full analysis.");
    expect(result.tokens.output).toBe(100);
    expect(warnings.some((w) => w.includes("finish=tool-calls") && w.includes("automatically sent 1 continuation cue"))).toBe(true);
  });
});

describe("Pure liveness/stall watchdog with zero extension noise & accurate stall duration", () => {
  it("runs actively progressing tasks with zero extension callbacks and reports actual elapsed stall duration on abort", async () => {
    const managed = {
      phase: "receiving_reasoning", stallThresholdMs: 60, lastEventAt: Date.now(), abortController: new AbortController(),
    } as unknown as ManagedTask;
    let extendCalls = 0;
    const deadline = createExecutionDeadline({
      managed, baseTimeoutMs: 120_000, explicitTimeout: false, hardCapMs: 1_800_000,
      onExtend: () => { extendCalls++; },
    });
    deadline.startExecution(Date.now());
    const heartbeat = setInterval(() => { managed.lastProgressAt = Date.now(); }, 20);
    await new Promise((r) => setTimeout(r, 110));
    clearInterval(heartbeat);
    expect(managed.abortController.signal.aborted).toBe(false);
    expect(extendCalls).toBe(0);
    expect(snapshotTaskProgress(managed).budgetExtensions).toBeUndefined();

    // Stop progressing: receiving_reasoning gets a 3x stall window (180ms), so it must NOT abort at 95ms,
    // then aborts promptly after 3x and records actual elapsed duration (< 1000ms), NOT 1800000ms
    await new Promise((r) => setTimeout(r, 95));
    expect(managed.abortController.signal.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 125));
    deadline.clear();
    expect(managed.abortController.signal.aborted).toBe(true);
    expect(managed.abortController.signal.reason).toBe("timeout");
    expect(deadline.getEffectiveBudgetMs()).toBeLessThan(1_000);
  });
});

describe("Whole-file boundary packing for reviewer diffs", () => {
  it("packs complete files on clean boundaries without mid-hunk slicing and strictly respects maxChars", () => {
    const repo = makeTmp("aom-diff-pack-");
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repo, "src/b.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(repo, "src/c.ts"), "export const c = 1;\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);

    fs.writeFileSync(path.join(repo, "src/a.ts"), Array.from({ length: 12 }, (_, i) => `export const a_${i} = ${i};`).join("\n") + "\n");
    fs.writeFileSync(path.join(repo, "src/b.ts"), Array.from({ length: 12 }, (_, i) => `export const b_${i} = ${i};`).join("\n") + "\n");
    fs.writeFileSync(path.join(repo, "src/c.ts"), Array.from({ length: 120 }, (_, i) => `export const c_${i} = "${"z".repeat(40)}";`).join("\n") + "\n");

    const res = captureReviewerGitDiff(repo, { mode: "working-tree", maxChars: 4_000 });
    expect(res.warning).toContain("truncated at 4000 chars");
    expect(res.fenced).toContain("export const a_11 = 11;");
    expect(res.fenced).toContain("export const b_11 = 11;");
    expect(res.fenced).not.toContain("export const c_0");
    expect(res.fenced).toContain("Omitted patch bodies (1 file(s)): src/c.ts");
  });
});

describe("Two-tier run retention & scoped generic verification engine", () => {
  it("retains hot full logs + compact cold ledger up to maxRetainedRuns and persists telemetry fields", () => {
    const dataDir = makeTmp("aom-twotier-");
    const wsDir = makeTmp("aom-twotier-ws-");
    expect(loadEffectiveConfig({ dataDir }).maxRetainedRuns).toBe(DEFAULT_MAX_RETAINED_RUNS);
    fs.writeFileSync(path.join(wsDir, ".agy-opencode.json"), JSON.stringify({ global: { maxRetainedRuns: 10 } }));
    const eff = loadEffectiveConfig({ dataDir, cwd: wsDir });
    expect(eff.maxRetainedRuns).toBe(DEFAULT_MAX_RETAINED_RUNS);
    expect(eff.warnings.some((w) => w.includes("maxRetainedRuns"))).toBe(true);

    const store = new RunLogStore(dataDir, 5, 2);
    const state = {
      instanceId: "inst_tt", runLogs: store, liveStatus: { sync: () => undefined },
      fileLocks: { resolveLockRoot: (cwd: string) => cwd }, tasks: new Map(),
    } as unknown as RunnerState;

    const baseNow = Date.now() - 10_000;
    for (let i = 1; i <= 6; i++) {
      const id = `tsk_tt_${i}`;
      store.append(id, { ts: new Date(baseNow + i * 100).toISOString(), type: "result", summary: `run ${i}` });
      const m: ManagedTask = {
        taskId: id, role: "coder", baseRole: "coder", cwd: dataDir, writeScopeRecorded: true,
        modelUsed: "mock/m1", stallThresholdMs: 120_000, status: "failed", phase: "failed", turnGeneration: 1,
        confirmedTouchedPaths: new Set(), startedAt: baseNow + i * 100, finishedAt: baseNow + i * 100 + 50,
        lastEventAt: baseNow + i * 100 + 50, toolCount: 2, recentBreadcrumbs: [],
        abortController: new AbortController(), promise: Promise.resolve({} as never),
      };
      persistTask(state, m, {
        taskId: id, sessionId: `ses_${i}`, role: "coder", baseRole: "coder", status: "failed",
        modelUsed: "mock/m2", fallbackUsed: true, fallbackReason: "Primary cooling down", durationMs: 50,
        skillsInjected: [], summary: "X".repeat(600), truncated: false, logPath: store.getLogPath(id),
        toolCount: 2, tokens: emptyTokens(), costUsd: 0, costProvenance: "unknown", filesChanged: ["src/a.ts"],
        warnings: [], error: "Boundary violation", errorCategory: "boundary_violation", boundaryViolation: true,
        structured: { findings: [{ severity: "minor", message: "test" }] },
      });
    }

    const index = store.loadIndex();
    expect(index).toHaveLength(5);
    expect(index.some((r) => r.taskId === "tsk_tt_1")).toBe(false);
    expect(fs.existsSync(store.getLogPath("tsk_tt_1"))).toBe(false);

    const hot = store.getTaskRecord("tsk_tt_6");
    expect(hot?.summaryExcerpt.length).toBe(600);
    expect(hot?.structured).toBeDefined();
    expect(hot?.costProvenance).toBe("unknown");
    expect(hot?.errorCategory).toBe("boundary_violation");
    expect(hot?.boundaryViolation).toBe(true);
    expect(hot?.fallbackReason).toBe("Primary cooling down");
    expect(fs.existsSync(store.getLogPath("tsk_tt_6"))).toBe(true);

    const cold = store.getTaskRecord("tsk_tt_4");
    expect(cold!.summaryExcerpt.length).toBeLessThanOrEqual(300);
    expect(cold?.structured).toBeUndefined();
    expect(cold?.costProvenance).toBe("unknown");
    expect(fs.existsSync(store.getLogPath("tsk_tt_4"))).toBe(false);
  });

  it("prevents false ok:true across distinct typecheck/lint targets, filtered test runs, and non-verification commands", () => {
    // 1. Valid TDD recovery + generic CLI usage probe still succeeds
    const recovered = extractStructuredOutput("coder", "All checks passed cleanly.", [
      { command: "rg -n foo src/", exitCode: 1, outputExcerpt: "(no output)" },
      { command: 'node --test --test-name-pattern "P16" tests/unit/worker.test.mjs', exitCode: 1, outputExcerpt: "fail 1" },
      { command: "node --test tests/unit/worker.test.mjs", exitCode: 0, outputExcerpt: "pass 12" },
      { command: "npx tsc --noEmit", exitCode: 0 },
      { command: "npx tsc --noEmit --unknown-opt", exitCode: 1, outputExcerpt: "error TS5023: Unknown compiler option" },
      { command: "node --test --eval '1'", exitCode: 9, outputExcerpt: "either --test or --eval" },
    ]);
    expect(recovered?.verification?.ok).toBe(true);
    expect(recovered?.verification?.intermediateFailures).toBe(3);

    // 2. Distinct tsconfig/lint targets MUST NOT mask earlier failures
    const distinctProjects = extractStructuredOutput("coder", "Done.", [
      { command: "npx tsc --noEmit -p tsconfig.a.json", exitCode: 1 },
      { command: "npx tsc --noEmit -p tsconfig.b.json", exitCode: 0 },
    ]);
    expect(distinctProjects?.verification?.ok).toBe(false);

    const distinctLint = extractStructuredOutput("coder", "Done.", [
      { command: "eslint src/a.ts", exitCode: 1 },
      { command: "eslint src/b.ts", exitCode: 0 },
    ]);
    expect(distinctLint?.verification?.ok).toBe(false);

    // 3. Filtered passing subset MUST NOT supersede a failing full suite
    const filteredAfterFullFail = extractStructuredOutput("coder", "Done.", [
      { command: "npm test", exitCode: 1 },
      { command: "npm test -- --grep smoke", exitCode: 0 },
    ]);
    expect(filteredAfterFullFail?.verification?.ok).toBe(false);

    // 4. Non-verification commands (family: "other") alone MUST NOT fabricate ok:true
    const nonVerifyOnly = extractStructuredOutput("coder", "Checked package.json.", [
      { command: "cat package.json", exitCode: 0 },
    ]);
    expect(nonVerifyOnly?.verification?.ok).toBeUndefined();
  });
});
