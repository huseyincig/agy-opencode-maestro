import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { buildOutputContractPromptGuidance } from "../src/output-contract.js";
import { getOutputContractPreset } from "../src/output-contract-presets.js";
import { buildRoleInstructions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { extractStructuredOutput } from "../src/structured.js";
import {
  canonicalVerificationTarget,
  getFullVerifiedCommands,
  summarizeExitEvidence,
  supersedesPrevious,
} from "../src/structured-verification.js";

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
  const dir = makeTmp("aom-fixes-ws-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "T"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const app = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

function configureCoder(dataDir: string): void {
  applyRoleConfigPatch({
    dataDir, scope: "user", role: "coder", mode: "replace", caller: "direct",
    patch: { model: "mock/m1", fallbacks: [] },
  });
}

interface ToolSpec { command: string; exit: number; output?: string }
interface TurnSpec { text?: string; tools?: ToolSpec[] }
interface Plan { turns: (sid: string, count: number, prompt: string) => TurnSpec; diff?: (sid: string, count: number) => string[] }

function turnMessage(id: string, spec: TurnSpec) {
  const parts: Array<Record<string, unknown>> = [];
  for (const [i, t] of (spec.tools ?? []).entries()) {
    parts.push({
      type: "tool", tool: "shell", id: `${id}_c${i}`,
      state: { status: "completed", input: { command: t.command }, metadata: { exit: t.exit }, output: t.output ?? "" },
    });
  }
  if (spec.text !== undefined) parts.push({ type: "text", text: spec.text });
  return {
    info: { id, role: "assistant", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.01 },
    parts,
  };
}

function createHarness(dataDir: string, plan: Plan) {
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
      const spec = plan.turns(sid, list.length, String(input.text ?? ""));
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
  return { runner, promptsFor: (sid: string) => prompts.get(sid) ?? [] };
}

async function runRepair(plan: Plan) {
  const dataDir = makeTmp("aom-fixes-data-");
  const workDir = initRepo();
  configureCoder(dataDir);
  const h = createHarness(dataDir, plan);
  const res = await h.runner.runSync(
    { role: "coder", prompt: "Fix the failing check", cwd: workDir, writeScope: ["src/app.ts"] },
    { mcpRoots: [workDir] },
  );
  return { res, h };
}

const FAIL_TEXT = "Implemented change.\nTests 2 failed | 3 passed\nFAIL tests/app.test.ts";
const FAIL_TOOL: ToolSpec = { command: "npm test", exit: 1, output: "Tests 2 failed | 3 passed\nFAIL tests/app.test.ts" };
const PASS_TEXT = "Fixed and re-verified.\nTests 5 passed";
const PASS_TOOL: ToolSpec = { command: "npm test", exit: 0, output: "Tests 5 passed" };

describe("Bug #2: env-prefixed verification commands canonicalize and repair cleanly", () => {
  it("strips empty unquoted, chained, quoted and env-wrapper assignments", () => {
    expect(canonicalVerificationTarget(
      "OPENCODE_PASSWORD= npx vitest run packages/oc-media/tests/host-smoke.test.ts",
    )).toMatchObject({
      key: "verify:test:vitest:files:packages/oc-media/tests/host-smoke.test.ts", family: "test",
      files: ["packages/oc-media/tests/host-smoke.test.ts"],
    });
    expect(canonicalVerificationTarget("OPENCODE_PASSWORD= npm run test")).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test", isSuite: true,
    });
    expect(canonicalVerificationTarget("FOO= BAR=1 npm test")).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test", isSuite: true,
    });
    expect(canonicalVerificationTarget("env FOO= npx vitest run tests/app.test.ts")).toMatchObject({
      key: "verify:test:vitest:files:tests/app.test.ts", family: "test",
    });
    expect(canonicalVerificationTarget("FOO='' npm test")).toMatchObject({ key: "verify:test:pkg:test:suite", family: "test" });
    expect(canonicalVerificationTarget('FOO="" npm test')).toMatchObject({ key: "verify:test:pkg:test:suite", family: "test" });

    const summary = summarizeExitEvidence(
      [{ command: "OPENCODE_PASSWORD= npm test", exitCode: 0 }],
      true,
    );
    expect(summary.hasVerificationCommand).toBe(true);
    expect(summary.anyFailed).toBe(false);
    expect(extractStructuredOutput("coder", "", [
      { command: "OPENCODE_PASSWORD= npm test", exitCode: 0 },
    ])?.verification?.ok).toBe(true);
  });

  it("rejects unquoted shell control operators while preserving quoted env values", () => {
    for (const command of [
      "FOO=bar&&true npm test",
      "FOO=bar|true npm test",
      "FOO=bar;true npm test",
      "FOO=bar||true npm test",
      "npm test && npm run lint",
      "npm test | tee out.txt",
      "npm test; npm run lint",
    ]) {
      expect(canonicalVerificationTarget(command).family, command).toBe("other");
    }
    expect(canonicalVerificationTarget('FOO="a&&b" npm test')).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test",
    });
    expect(canonicalVerificationTarget("FOO='a;b' npm test")).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test",
    });
  });

  it("accepts an env-prefixed repair rerun but rejects an unrelated passing command", async () => {
    const accepted = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [{ command: "OPENCODE_PASSWORD= npm test", exit: 1, output: "Tests 2 failed" }] }
        : { text: PASS_TEXT, tools: [{ command: "OPENCODE_PASSWORD= npm test", exit: 0, output: "Tests 5 passed" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(accepted.res.structured?.verification?.ok).toBe(true);

    const rejected = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [{ command: "OPENCODE_PASSWORD= npx vitest run tests/app.test.ts", exit: 1, output: "FAIL tests/app.test.ts" }] }
        : { text: "Updated src/app.ts and ran typecheck.", tools: [{ command: "OPENCODE_PASSWORD= npx tsc --noEmit", exit: 0, output: "ok" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(rejected.res.structured?.verification?.ok).toBe(false);
    expect(rejected.res.warnings.some((w) => /verify:test:vitest:files:tests\/app\.test\.ts/.test(w))).toBe(true);
  });
});

describe("Bug #3a: clean repair turns are not vetoed by historical failure recaps", () => {
  const recapText = [
    "Fixed the issue in src/app.ts.",
    "The earlier failure in tests/app.test.ts was fixed.",
    "Previously failed:",
    "FAIL tests/app.test.ts",
    "Tests 2 failed | 3 passed",
    "Tests 5 passed",
  ].join("\n");

  it("trumps historical recaps with complete passing tool evidence while rejecting current failures", () => {
    const clean = extractStructuredOutput("coder", recapText, [{ command: "npm test", exitCode: 0 }]);
    expect(clean?.verification?.ok).toBe(true);
    expect(clean?.verification?.verificationEvidence).toBe("complete");

    const proseOnlyRecap = extractStructuredOutput(
      "coder",
      "The earlier failure in tests/app.test.ts was fixed.\nPreviously failed: FAIL tests/app.test.ts\nTests 5 passed",
      [{ command: "npm test", exitCode: 0 }],
    );
    expect(proseOnlyRecap?.verification?.ok).toBe(true);

    const currentFailure = extractStructuredOutput(
      "coder",
      "The earlier failure was fixed.\nTests 2 failed",
      [{ command: "npm test", exitCode: 0 }],
    );
    expect(currentFailure?.verification?.ok).toBe(false);
  });

  it("never strips intervening active failure lines during historical recap removal", () => {
    const forwardActive = [
      "RED first: 7/7 failed before implementation.",
      "Tests 2 failed (still failing)",
      "Tests 5 passed",
    ].join("\n");
    expect(extractStructuredOutput("coder", forwardActive, [
      { command: "npm test", exitCode: 0 },
    ])?.verification?.ok).toBe(false);

    const backwardActive = [
      "Tests 2 failed (still failing)",
      "The earlier failure was fixed.",
      "Tests 5 passed",
    ].join("\n");
    expect(extractStructuredOutput("coder", backwardActive, [
      { command: "npm test", exitCode: 0 },
    ])?.verification?.ok).toBe(false);
  });

  it("requires positive stripped pass evidence and matching test-family tool coverage", () => {
    const redOnly = "RED first: 7/7 failed before implementation.";
    expect(extractStructuredOutput("coder", redOnly, [
      { command: "npx tsc --noEmit", exitCode: 0 },
    ])?.verification?.ok).not.toBe(true);
    expect(extractStructuredOutput("coder", redOnly, [
      { command: "npm test", exitCode: 0 },
    ])?.verification?.ok).not.toBe(true);

    const recap = "Tests 2 failed before fix\nTests 0 failed";
    expect(extractStructuredOutput("coder", recap, [
      { command: "npx tsc --noEmit", exitCode: 0 },
    ])?.verification?.ok).toBe(false);
    expect(extractStructuredOutput("coder", recap, [
      { command: "npm test", exitCode: 0 },
    ])?.verification?.ok).toBe(true);
  });

  it("accepts a repair turn that edits files and only reports historical failures in text", async () => {
    const { res, h } = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL] }
        : { text: recapText, tools: [{ command: "npm test", exit: 0, output: "Tests 5 passed" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(res.status).toBe("completed");
    expect(res.structured?.verification?.ok).toBe(true);
    expect(res.structured?.verification?.intermediateFailures).toBeUndefined();
    expect(h.promptsFor("ses_1")).toHaveLength(2);
    expect(res.warnings.some((w) => /unresolved/i.test(w))).toBe(false);
  });
});

describe("Bug #3b/c: unbounded repair coverage, typecheck aliases, and accurate diagnostics", () => {
  it("accepts a repair whose passing target rerun is beyond the 30-command display slice", async () => {
    const bulk: ToolSpec[] = Array.from({ length: 34 }, (_, i) => ({
      command: `custom-check-${i}`, exit: 0, output: "ok",
    }));
    const { res } = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL] }
        : { text: PASS_TEXT, tools: [...bulk, { command: "npm test", exit: 0, output: "Tests 5 passed" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(res.structured?.verification?.ok).toBe(true);
    expect(res.structured?.verification?.verifiedCommands).toHaveLength(30);
    expect(res.warnings.some((w) => /without passing tool coverage/i.test(w))).toBe(false);
  });

  it("never aliases pkg:typecheck with direct tsc across separate tools", () => {
    const pkg = canonicalVerificationTarget("npm run typecheck");
    const tsc = canonicalVerificationTarget("npx tsc --noEmit");
    const scoped = canonicalVerificationTarget("npx tsc --noEmit -p tsconfig.a.json");
    const files = canonicalVerificationTarget("npx tsc --noEmit src/app.ts");
    expect(pkg).toMatchObject({ family: "typecheck", tool: "pkg:typecheck", isSuite: true });
    expect(tsc).toMatchObject({ family: "typecheck", tool: "tsc", isSuite: true });
    expect(supersedesPrevious(pkg, tsc)).toBe(false);
    expect(supersedesPrevious(tsc, pkg)).toBe(false);
    expect(supersedesPrevious(pkg, scoped)).toBe(false);
    expect(supersedesPrevious(tsc, scoped)).toBe(false);
    expect(supersedesPrevious(pkg, files)).toBe(false);
    expect(supersedesPrevious(files, pkg)).toBe(false);
    expect(supersedesPrevious(tsc, files)).toBe(false);
    expect(supersedesPrevious(files, tsc)).toBe(true);

    const notRecovered = summarizeExitEvidence([
      { command: "npm run typecheck", exitCode: 1 },
      { command: "npx tsc --noEmit", exitCode: 0 },
    ], true);
    expect(notRecovered.anyFailed).toBe(true);
    expect(notRecovered.intermediateFailures).toBe(0);
  });

  it("rejects a passing direct tsc repair for a failing npm run typecheck target", async () => {
    const { res } = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: "Typecheck failed.", tools: [{ command: "npm run typecheck", exit: 1, output: "error TS2322" }] }
        : { text: "Typecheck passed.", tools: [{ command: "npx tsc --noEmit", exit: 0, output: "ok" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(res.structured?.verification?.ok).toBe(false);
    expect(res.warnings.some((w) => /without passing tool coverage/i.test(w))).toBe(true);
    expect(res.warnings.some((w) => /verify:typecheck:pkg:typecheck:suite/.test(w))).toBe(true);
  });

  it("preserves the full hidden command list across verification clones", async () => {
    const bulk: ToolSpec[] = Array.from({ length: 34 }, (_, i) => ({
      command: `observed-${i}`, exit: 0, output: "ok",
    }));
    const { res } = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL, ...bulk] }
        : { text: "Updated src/app.ts." },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    const verification = res.structured?.verification;
    expect(verification?.ok).toBe(false);
    expect(verification?.verifiedCommands).toHaveLength(30);
    expect(getFullVerifiedCommands(verification)).toHaveLength(35);
  });

  it("reports coverage rejection once and retains repair passing commands with failing targets", async () => {
    const { res } = await runRepair({
      turns: (_sid, count) => count === 1
        ? { text: FAIL_TEXT, tools: [FAIL_TOOL] }
        : { text: "Updated src/app.ts and ran typecheck.", tools: [{ command: "npx tsc --noEmit", exit: 0, output: "ok" }] },
      diff: (_sid, count) => (count >= 2 ? ["src/app.ts"] : []),
    });
    expect(res.structured?.verification?.ok).toBe(false);
    const warnings = res.warnings.join("\n");
    expect(warnings).toMatch(/claimed verification\.ok=true without passing tool coverage/);
    expect(warnings).not.toMatch(/the repair turn did not produce verification\.ok === true/);
    expect(warnings).toMatch(/verification\.ok=false remains unresolved/i);
    const commands = res.structured?.verification?.verifiedCommands ?? [];
    expect(commands.some((c) => c.command === "npm test" && c.exitCode === 1)).toBe(true);
    expect(commands.some((c) => c.command === "npx tsc --noEmit" && c.exitCode === 0)).toBe(true);
  });
});

describe("Bug #5b: outputContract first-turn prompt guidance", () => {
  it("defers to JSON contract, includes an exact-key instance skeleton once, and removes Markdown conflicts", () => {
    const schema = getOutputContractPreset("investigation_report");
    const instr = buildRoleInstructions("explorer", { outputFormat: "structured", outputContract: schema });
    expect(instr).not.toMatch(/Summary, Key Findings/);
    expect(instr).not.toMatch(/Gaps\/Risks/);
    expect(instr).not.toMatch(/Markdown sections appropriate/i);
    expect(instr).toMatch(/Output format:[\s\S]{0,240}outputContract|required JSON/i);
    expect(instr).toContain('{"answer":"...","confidence":"high","evidence":[{"file":"...","detail":"..."}],"gaps":[]}');
    expect(instr).toMatch(/exact keys/i);
    expect(instr).toMatch(/no extra keys/i);
    expect(instr).toMatch(/do not echo the schema/i);
    expect(instr.match(/Output contract \(required\)/g)).toHaveLength(1);
    expect(instr.match(/Instance skeleton/g)).toHaveLength(1);

    const coderInstr = buildRoleInstructions("coder", { outputFormat: "structured", outputContract: schema });
    expect(coderInstr).not.toContain("Outcome, Changed Files, Verification, and Remaining Issues");
    expect(coderInstr.match(/Output contract \(required\)/g)).toHaveLength(1);
  });

  it("bounds instance skeleton sampling for extreme minLength and minItems", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["note"],
      properties: {
        note: { type: "string", minLength: 1_000_000 },
        tags: { type: "array", minItems: 10_000, items: { type: "string" } },
      },
    };
    const guidance = buildOutputContractPromptGuidance(schema);
    expect(guidance).toContain(`"note":"${"x".repeat(32)}"`);
    expect(guidance).not.toContain("x".repeat(33));
    expect(guidance).toContain('"tags":["...","..."]');
  });
});
