import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { summarizeExitEvidence } from "../src/structured-verification.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function initRepo(): string {
  const dir = makeTmp("aom-repair-ws-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "T"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const app = 1;\n");
  fs.writeFileSync(path.join(dir, "src/utils.ts"), "export const util = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

function configureCoder(dataDir: string, opts: { maxRepair?: number; fallbacks?: string[] } = {}): void {
  if (opts.maxRepair !== undefined) {
    applyRoleConfigPatch({
      dataDir, scope: "user", mode: "replace", caller: "direct",
      patch: { maxVerificationRepairTurns: opts.maxRepair },
    });
  }
  applyRoleConfigPatch({
    dataDir, scope: "user", role: "coder", mode: "replace", caller: "direct",
    patch: { model: "mock/m1", fallbacks: opts.fallbacks ?? [] },
  });
}

interface ToolSpec { command: string; exit: number; output?: string }
interface TurnSpec { text?: string; error?: string; throwError?: string; tools?: ToolSpec[] }
interface MockPlan {
  turns: (sid: string, promptCount: number, promptText: string) => TurnSpec;
  diff?: (sid: string, promptCount: number) => string[];
}

function turnMessage(id: string, spec: TurnSpec) {
  const parts: Array<Record<string, unknown>> = [];
  for (const [i, t] of (spec.tools ?? []).entries()) {
    parts.push({
      type: "tool", tool: "shell", id: `${id}_c${i}`,
      state: { status: "completed", input: { command: t.command }, metadata: { exit: t.exit }, output: t.output ?? "" },
    });
  }
  if (spec.text !== undefined) parts.push({ type: "text", text: spec.text });
  const info: Record<string, unknown> = {
    id, role: "assistant",
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.01,
    ...(spec.error ? { error: spec.error } : {}),
  };
  return { info, parts };
}

function createHarness(dataDir: string, plan: MockPlan) {
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const emit = (ev: OpenCodeEvent) => { for (const fn of listeners) fn(ev); };
  const messages = new Map<string, unknown[]>();
  const prompts = new Map<string, Array<Record<string, unknown>>>();
  let seq = 0;
  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listModels: async () => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
      { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    listActiveSessions: async () => [],
    createSession: async () => ({ id: `ses_${++seq}` }),
    putSessionInstruction: async () => undefined,
    promptSession: async (sid: string, input: Record<string, unknown>) => {
      const list = prompts.get(sid) ?? [];
      list.push(input);
      prompts.set(sid, list);
      const msgs = messages.get(sid) ?? [];
      const spec = plan.turns(sid, list.length, String(input.text ?? "")); if (spec.throwError) throw new Error(spec.throwError);
      msgs.push(turnMessage(`${sid}_m${list.length}`, spec));
      messages.set(sid, msgs);
      setTimeout(() => emit({ type: "session.idle", sessionID: sid } as OpenCodeEvent), 5);
    },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async (sid: string) => messages.get(sid) ?? [],
    getSessionDiff: async (sid: string) => {
      const count = prompts.get(sid)?.length ?? 1;
      return (plan.diff ? plan.diff(sid, count) : []).map((p) => ({ path: p }));
    },
    interruptSession: async () => ({ interrupted: true }),
    updateSession: async () => undefined,
    replyPermission: async () => undefined,
    waitEventStreamReady: async () => true,
    subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const runLogs = new RunLogStore(dataDir);
  const runner = new TaskRunner({
    dataDir, getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns }), cooldowns, runLogs,
  });
  return {
    runner,
    createCount: () => seq,
    promptsFor: (sid: string) => prompts.get(sid) ?? [],
    sessionCount: () => prompts.size,
  };
}

const FAIL_TEXT = "Implemented change.\nTests 2 failed | 3 passed\nFAIL tests/app.test.ts";
const FAIL_TOOL: ToolSpec = {
  command: "npm test", exit: 1, output: "Tests 2 failed | 3 passed\nFAIL tests/app.test.ts",
};
const PASS_TEXT = "Fixed and re-verified.\nTests 5 passed";
const PASS_TOOL: ToolSpec = { command: "npm test", exit: 0, output: "Tests 5 passed" };

describe("structured verification root-cause probe handling", () => {
  it("Case A: Python unittest exit 5 probe is ignored only when a real test suite passed and rerun recovery is allowed", () => {
    const passed = [
      { command: "python3 -m unittest tests/test_ok.py", exitCode: 0, outputExcerpt: "Ran 5 tests in 0.01s\nOK" },
      { command: "python3 -m unittest src/module.py", exitCode: 5, outputExcerpt: "NO TESTS RAN\nRan 0 tests" },
    ];
    const recovered = summarizeExitEvidence(passed, true);
    expect(recovered.anyFailed).toBe(false);
    expect(recovered.intermediateFailures).toBe(1);

    expect(summarizeExitEvidence([passed[1]], true).anyFailed).toBe(true);
    expect(summarizeExitEvidence(passed, false).anyFailed).toBe(true);
  });

  it("Case B: unsupported-file lint probe is superseded by a same-tool passing subset, never a real lint failure", () => {
    const probe = {
      command: "npx prettier --check a.json b.json plugin.toml",
      exitCode: 2,
      outputExcerpt: "[error] No parser could be inferred for file: plugin.toml",
    };
    const passSubset = { command: "npx prettier --check a.json b.json", exitCode: 0 };
    const recovered = summarizeExitEvidence([probe, passSubset], true);
    expect(recovered.anyFailed).toBe(false);
    expect(recovered.intermediateFailures).toBe(1);

    const realFailure = {
      command: "npx prettier --check src/a.ts src/b.ts",
      exitCode: 1,
      outputExcerpt: "[warn] src/a.ts Code style issues found",
    };
    const subsetAfterReal = summarizeExitEvidence(
      [realFailure, { command: "npx prettier --check src/a.ts", exitCode: 0 }],
      true,
    );
    expect(subsetAfterReal.anyFailed).toBe(true);

    const wrongTool = summarizeExitEvidence([probe, { command: "npx eslint a.json", exitCode: 0 }], true);
    expect(wrongTool.anyFailed).toBe(true);
    expect(summarizeExitEvidence([probe, passSubset], false).anyFailed).toBe(true);
  });

  it("tightens unsupported-file lint probe supersession to identified files and full supported coverage", () => {
    const probe = { command: "npx prettier --check src/bad.ts src/good.ts plugin.toml", exitCode: 2, outputExcerpt: '[error] No parser could be inferred for file "plugin.toml"' };
    expect(summarizeExitEvidence([probe, { command: "npx prettier --check src/good.ts", exitCode: 0 }], true).anyFailed).toBe(true);
    const cleared = summarizeExitEvidence([probe, { command: "npx prettier --check src/bad.ts src/good.ts", exitCode: 0 }], true);
    expect(cleared.anyFailed).toBe(false);
    expect(cleared.intermediateFailures).toBe(1);
    const unidentified = { ...probe, outputExcerpt: "[error] Unsupported file" };
    expect(summarizeExitEvidence([unidentified, { command: "npx prettier --check src/bad.ts src/good.ts", exitCode: 0 }], true).anyFailed).toBe(true);
  });

  it("does not mask unittest exit 5 for a real test file while recovering non-test source modules", () => {
    const pass = { command: "python3 -m unittest tests/test_other.py", exitCode: 0 };
    const emptyReal = { command: "python3 -m unittest tests/test_auth.py", exitCode: 5, outputExcerpt: "NO TESTS RAN\nRan 0 tests" };
    expect(summarizeExitEvidence([pass, emptyReal], true).anyFailed).toBe(true);
    const srcProbe = { command: "python3 -m unittest src/ops.py", exitCode: 5, outputExcerpt: "NO TESTS RAN\nRan 0 tests" };
    const recovered = summarizeExitEvidence([pass, srcProbe], true);
    expect(recovered.anyFailed).toBe(false);
    expect(recovered.intermediateFailures).toBe(1);
  });
});

describe("bounded same-session verification repair engine", () => {
  it("repairs failing verification once in-session, merges files and tokens, and records warning + progress log", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir);
    const h = createHarness(dataDir, {
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL] }
        : { text: PASS_TEXT, tools: [PASS_TOOL] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts", "src/utils.ts"] : ["src/app.ts"]),
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix the failing test", cwd: workDir, writeScope: ["src/app.ts", "src/utils.ts"] },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(true);
    expect(res.filesChanged).toEqual(expect.arrayContaining(["src/app.ts", "src/utils.ts"]));
    expect(res.tokens.input).toBe(20);
    expect(res.tokens.output).toBe(10);
    expect(res.costUsd).toBeCloseTo(0.02, 5);
    expect(res.warnings.some((w) => /automatic verification repair/i.test(w) && /1\/1/.test(w))).toBe(true);
    expect(h.createCount()).toBe(1);
    const prompts = h.promptsFor("ses_1");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].delivery).toBe("steer");
    const repairPrompt = String(prompts[1].text);
    expect(repairPrompt).toContain("npm test");
    expect(repairPrompt).toMatch(/exit(?:\s+code)?\s+1/i);
    expect(repairPrompt).toContain("FAIL tests/app.test.ts");
    expect(repairPrompt).toMatch(/writeScope/i);
    expect(repairPrompt).toMatch(/exit 0|exits 0/i);
    const entries = fs.readFileSync(res.logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(entries.some((e) => e.type === "progress" && /repair/i.test(e.summary))).toBe(true);
  });

  it("anti-gaming: preserves verification.ok=false and failing details when repair edits without rerunning checks", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir);
    const h = createHarness(dataDir, {
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL] }
        : { text: "Updated src/app.ts and cleaned up code." },
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix the failing test", cwd: workDir, writeScope: ["src/app.ts"] },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(res.structured?.verification?.verifiedCommands?.some((c) => c.command === "npm test" && c.exitCode === 1)).toBe(true);
    expect(res.warnings.some((w) => /unresolved/i.test(w) && /repair/i.test(w))).toBe(true);
    expect(h.promptsFor("ses_1")).toHaveLength(2);
  });

  it("maxVerificationRepairTurns=0 disables repair", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir, { maxRepair: 0 });
    const h = createHarness(dataDir, {
      turns: () => ({ text: FAIL_TEXT, tools: [FAIL_TOOL] }),
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix the failing test", cwd: workDir, writeScope: ["src/app.ts"] },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(h.promptsFor("ses_1")).toHaveLength(1);
    expect(res.warnings.some((w) => /automatic verification repair turn/i.test(w))).toBe(false);
  });

  it("repairs a failed outputContract in the same session", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir);
    const schema = {
      type: "object",
      properties: { status: { type: "string", enum: ["ok"] } },
      required: ["status"], additionalProperties: false,
    };
    const h = createHarness(dataDir, {
      turns: (_sid, count) => count === 1
        ? { text: "Done.\n```json\n{\"status\":\"bad\"}\n```" }
        : { text: "Done.\n```json\n{\"status\":\"ok\"}\n```" },
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Return status", cwd: workDir, writeScope: ["src/app.ts"], outputContract: schema },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.structured?.contract).toEqual({ ok: true, data: { status: "ok" } });
    expect(res.warnings.some((w) => /repair/i.test(w))).toBe(true);
    const prompts = h.promptsFor("ses_1");
    expect(prompts).toHaveLength(2);
    expect(String(prompts[1].text)).toMatch(/\$\.status|outputContract/i);
  });

  it("skips repair safely when remaining deadline budget is below 30s", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir);
    const h = createHarness(dataDir, {
      turns: () => ({ text: FAIL_TEXT, tools: [FAIL_TOOL] }),
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix the failing test", cwd: workDir, writeScope: ["src/app.ts"], timeoutMs: 20_000 },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(h.promptsFor("ses_1")).toHaveLength(1);
    expect(res.warnings.some((w) => /repair.*skipped|skipped.*repair/i.test(w))).toBe(true);
  });

  it("does not trigger repair on boundaryViolation or pending needs_input", async () => {
    const boundaryData = makeTmp("aom-repair-data-");
    const boundaryWork = initRepo();
    configureCoder(boundaryData);
    const boundary = createHarness(boundaryData, {
      turns: () => ({ text: FAIL_TEXT, tools: [FAIL_TOOL] }),
      diff: () => ["src/evil.ts"],
    });
    const boundaryRes = await boundary.runner.runSync(
      { role: "coder", prompt: "Fix", cwd: boundaryWork, writeScope: ["src/app.ts"] },
      { mcpRoots: [boundaryWork] },
    );
    expect(boundaryRes.boundaryViolation).toBe(true);
    expect(boundary.promptsFor("ses_1")).toHaveLength(1);
    expect(boundaryRes.warnings.some((w) => /automatic verification repair turn/i.test(w))).toBe(false);

    const needsData = makeTmp("aom-repair-data-");
    const needsWork = initRepo();
    configureCoder(needsData);
    const needs = createHarness(needsData, {
      turns: () => ({ text: `${FAIL_TEXT}\n[NEEDS_INPUT]: Need production credentials?`, tools: [FAIL_TOOL] }),
      diff: () => ["src/app.ts"],
    });
    const needsRes = await needs.runner.runSync(
      { role: "coder", prompt: "Fix", cwd: needsWork, writeScope: ["src/app.ts"] },
      { mcpRoots: [needsWork] },
    );
    expect(needsRes.status).toBe("needs_input");
    expect(needsRes.pendingQuestion).toMatch(/credentials/i);
    expect(needs.promptsFor("ses_1")).toHaveLength(1);
    expect(needsRes.warnings.some((w) => /automatic verification repair turn/i.test(w))).toBe(false);
  });

  it("keeps retryable provider errors returned by a repair turn eligible for fallback retry", async () => {
    const dataDir = makeTmp("aom-repair-data-");
    const workDir = initRepo();
    configureCoder(dataDir, { fallbacks: ["mock/m2"] });
    const h = createHarness(dataDir, {
      turns: (sid, count) => {
        if (sid === "ses_1" && count === 1) return { text: FAIL_TEXT, tools: [FAIL_TOOL] };
        if (sid === "ses_1" && count === 2) return { error: "HTTP 429 rate limit exceeded" };
        if (sid === "ses_2" && count === 1) return { text: PASS_TEXT, tools: [PASS_TOOL] };
        throw new Error(`Unexpected turn ${sid}/${count}`);
      },
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix the failing test", cwd: workDir, writeScope: ["src/app.ts"] },
      { mcpRoots: [workDir] },
    );
    expect(res.status).toBe("completed");
    expect(res.fallbackUsed).toBe(true);
    expect(res.modelUsed).toBe("mock/m2");
    expect(res.structured?.verification?.ok).toBe(true);
    expect(h.createCount()).toBe(2);
    expect(h.promptsFor("ses_1")).toHaveLength(2);
    expect(h.promptsFor("ses_2")).toHaveLength(1);
    expect(res.tokens.input).toBe(30);
    expect(res.tokens.output).toBe(15);
  });

  const setup = (plan: MockPlan, opts: { maxRepair?: number; role?: "coder" | "explorer" } = {}) => {
    const dataDir = makeTmp("aom-repair-data-"); const workDir = initRepo();
    if (opts.role === "explorer") {
      applyRoleConfigPatch({ dataDir, scope: "user", role: "explorer", mode: "replace", caller: "direct", patch: { model: "mock/m1", fallbacks: [] } });
      if (opts.maxRepair !== undefined) applyRoleConfigPatch({ dataDir, scope: "user", mode: "replace", caller: "direct", patch: { maxVerificationRepairTurns: opts.maxRepair } });
    } else configureCoder(dataDir, opts);
    return { h: createHarness(dataDir, plan), workDir };
  };

  it("anti-gaming: rejects repair pass when only an unrelated tsc check runs", async () => {
    const { h, workDir } = setup({
      turns: (_sid, count) => count === 1 ? { text: FAIL_TEXT, tools: [FAIL_TOOL] } : { text: "Updated src/app.ts and ran typecheck.", tools: [{ command: "npx tsc --noEmit", exit: 0, output: "ok" }] },
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync({ role: "coder", prompt: "Fix", cwd: workDir, writeScope: ["src/app.ts"] }, { mcpRoots: [workDir] });
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(res.structured?.verification?.verifiedCommands?.some((c) => c.command === "npm test" && c.exitCode === 1)).toBe(true);
    expect(res.warnings.some((w) => /repair/i.test(w) && /(unresolved|target|verify:test:suite)/i.test(w))).toBe(true);
  });

  it("anti-gaming: rejects prose-only test pass claims without tool evidence", async () => {
    const { h, workDir } = setup({
      turns: (_sid, count) => count === 1 ? { text: FAIL_TEXT, tools: [FAIL_TOOL] } : { text: "Fixed.\nTests: 10 passed" },
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync({ role: "coder", prompt: "Fix", cwd: workDir, writeScope: ["src/app.ts"] }, { mcpRoots: [workDir] });
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(false);
    expect(res.warnings.some((w) => /repair/i.test(w) && /unresolved|target/i.test(w))).toBe(true);
  });

  it("fences untrusted repair evidence, collapses command newlines and keeps host constraints after huge evidence", async () => {
    const hugeSchema = { type: "object", required: Array.from({ length: 8 }, (_, i) => `prop_${i}_${"z".repeat(220)}`) };
    const failLines = Array.from({ length: 10 }, (_, i) => `FAIL ${i} ${"x".repeat(180)}`).join("\n");
    const { h, workDir } = setup({
      turns: (_sid, count) => count === 1
        ? { text: `${FAIL_TEXT}\n${failLines}\n\`\`\`json\n{"x":1}\n\`\`\``, tools: [{ command: "npm test\n--watch=false", exit: 1, output: "FAIL tests/app.test.ts" }] }
        : { text: PASS_TEXT, tools: [PASS_TOOL] },
      diff: () => ["src/app.ts"],
    });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix", cwd: workDir, writeScope: ["src/app.ts"], outputContract: hugeSchema },
      { mcpRoots: [workDir] },
    );
    expect(res.structured?.contract?.ok).toBe(false);
    const prompt = String(h.promptsFor("ses_1")[1].text);
    expect(prompt).toMatch(/===== BEGIN UNTRUSTED [A-Z ]+ [0-9a-f]+ =====/);
    expect(prompt).toMatch(/===== END UNTRUSTED [A-Z ]+ [0-9a-f]+ =====/);
    expect(prompt).toContain("npm test --watch=false");
    expect(prompt).not.toContain("npm test\n--watch=false");
    expect(prompt).toMatch(/only within your assigned writeScope/i);
    expect(prompt).toMatch(/never fabricate/i);
  });

  it("allows one contract-only repair turn for read-only explorer role", async () => {
    const schema = { type: "object", properties: { status: { type: "string", enum: ["ok"] } }, required: ["status"], additionalProperties: false };
    const { h, workDir } = setup({
      turns: (_sid, count) => count === 1 ? { text: "Done.\n```json\n{\"status\":\"bad\"}\n```" } : { text: "Done.\n```json\n{\"status\":\"ok\"}\n```" },
    }, { role: "explorer" });
    const res = await h.runner.runSync({ role: "explorer", prompt: "Return status", cwd: workDir, outputContract: schema }, { mcpRoots: [workDir] });
    expect(res.status).toBe("completed");
    expect(res.structured?.contract).toEqual({ ok: true, data: { status: "ok" } });
    expect(h.promptsFor("ses_1")).toHaveLength(2);
    expect(String(h.promptsFor("ses_1")[1].text)).toMatch(/outputContract|\$\.status/i);
  });

  it("preserves prior completed outcome with failing verification when repair turn is empty, errors or throws non-retryable", async () => {
    const plans: Array<(sid: string, count: number) => TurnSpec> = [
      (_sid, count) => count === 1 ? { text: FAIL_TEXT, tools: [FAIL_TOOL] } : { text: "" },
      (_sid, count) => count === 1 ? { text: FAIL_TEXT, tools: [FAIL_TOOL] } : { error: "unexpected model crash" },
      (_sid, count) => count === 1 ? { text: FAIL_TEXT, tools: [FAIL_TOOL] } : { throwError: "unexpected transport crash" },
    ];
    for (const turns of plans) {
      const { h, workDir } = setup({ turns: (sid, count) => turns(sid, count), diff: (_sid, count) => count === 1 ? ["src/app.ts"] : [] });
      const res = await h.runner.runSync({ role: "coder", prompt: "Fix", cwd: workDir, writeScope: ["src/app.ts"] }, { mcpRoots: [workDir] });
      expect(res.status).toBe("completed");
      expect(res.structured?.verification?.ok).toBe(false);
      expect(res.structured?.verification?.verifiedCommands?.some((c) => c.command === "npm test" && c.exitCode === 1)).toBe(true);
      expect(res.warnings.some((w) => /repair/i.test(w) && /did not complete cleanly/i.test(w))).toBe(true);
    }
  });

  it("clears stale failing verification after a genuine passing repair before a later contract-only turn", async () => {
    const schema = { type: "object", properties: { status: { type: "string", enum: ["ok"] } }, required: ["status"], additionalProperties: false };
    const { h, workDir } = setup({
      turns: (_sid, count) => count === 1
        ? { text: `${FAIL_TEXT}\n\`\`\`json\n{"status":"bad"}\n\`\`\``, tools: [FAIL_TOOL] }
        : count === 2
          ? { text: `${PASS_TEXT}\n\`\`\`json\n{"status":"bad"}\n\`\`\``, tools: [PASS_TOOL] }
          : { text: "Done.\n```json\n{\"status\":\"ok\"}\n```" },
      diff: (_sid, count) => count >= 2 ? ["src/app.ts"] : [],
    }, { maxRepair: 2 });
    const res = await h.runner.runSync(
      { role: "coder", prompt: "Fix", cwd: workDir, writeScope: ["src/app.ts"], outputContract: schema },
      { mcpRoots: [workDir] },
    );
    expect(res.structured?.contract).toEqual({ ok: true, data: { status: "ok" } });
    expect(res.structured?.verification?.ok).not.toBe(false);
  });
});
