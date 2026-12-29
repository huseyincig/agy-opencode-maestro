import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRoleConfigPatch } from "../src/config.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { getOutputContractPreset, type OutputContractPresetName } from "../src/output-contract-presets.js";
import { boundContractResult, buildOutputContractPromptGuidance, evaluateOutputContract } from "../src/output-contract.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { canonicalVerificationTarget, summarizeExitEvidence } from "../src/structured-verification.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const text = (length: number) => "a".repeat(length);
const jsonBlock = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

type Lengths = Record<string, number>;
const CEILINGS: Array<{ name: OutputContractPresetName; limits: Lengths; build: (n: Lengths) => unknown }> = [
  {
    name: "review_findings",
    limits: { summary: 4000, file: 400, title: 300, evidence: 3000, fix: 1500 },
    build: (n) => ({
      summary: text(n.summary!),
      clean: false,
      findings: [{ severity: "low", file: text(n.file!), title: text(n.title!), evidence: text(n.evidence!), fix: text(n.fix!) }],
    }),
  },
  {
    name: "investigation_report",
    limits: { answer: 16000, file: 400, detail: 2000, gaps: 800 },
    build: (n) => ({
      answer: text(n.answer!),
      confidence: "high",
      evidence: [{ file: text(n.file!), detail: text(n.detail!) }],
      gaps: [text(n.gaps!)],
    }),
  },
  {
    name: "verification_summary",
    limits: { command: 500, detail: 1500, risks: 800 },
    build: (n) => ({
      verdict: "pass",
      checks: [{ command: text(n.command!), outcome: "pass", detail: text(n.detail!) }],
      risks: [text(n.risks!)],
    }),
  },
];

describe("preset maxLength ceilings", () => {
  for (const { name, limits, build } of CEILINGS) {
    it(`${name} accepts values at each ceiling and rejects one character over`, () => {
      const schema = getOutputContractPreset(name);
      expect(evaluateOutputContract(jsonBlock(build(limits)), schema).errors).toBeUndefined();
      for (const [field, max] of Object.entries(limits)) {
        const result = evaluateOutputContract(jsonBlock(build({ ...limits, [field]: max + 1 })), schema);
        expect(result.ok, field).toBe(false);
        expect(result.errors?.[0]?.message, field).toContain(`exceeds maxLength ${max}`);
      }
    });
  }

  it("guidance reminds the worker to obey maxLength and maxItems", () => {
    const guidance = buildOutputContractPromptGuidance(getOutputContractPreset("review_findings"));
    expect(guidance).toMatch(/obey.*maxLength.*maxItems/i);
  });
});

describe("retained contract data bound", () => {
  const blobSchema = { type: "object", properties: { blob: { type: "string" } }, required: ["blob"] };

  it("keeps a large valid investigation_report intact", () => {
    const report = {
      answer: text(15_500), confidence: "high",
      evidence: [{ file: "src/a.ts", detail: text(2000) }], gaps: [text(800)],
    };
    const result = evaluateOutputContract(jsonBlock(report), getOutputContractPreset("investigation_report"));
    expect(result).toEqual({ ok: true, data: report });
    expect(boundContractResult(result)).toEqual({ ok: true, data: report });
  });

  it("flags valid data beyond 32,768 bytes as omitted and keeps the flag when re-bounded", () => {
    const result = evaluateOutputContract(jsonBlock({ blob: text(33_000) }), blobSchema);
    expect(result).toEqual({ ok: true, dataOmitted: true });
    expect(result.data).toBeUndefined();
    expect(boundContractResult(result)).toEqual({ ok: true, dataOmitted: true });
    expect(boundContractResult({ ok: true, data: { blob: text(33_000) } })).toEqual({ ok: true, dataOmitted: true });
  });

  it("flags unserializable data as omitted, but never on a failed contract", () => {
    expect(boundContractResult({ ok: true, data: { n: 1n } })).toEqual({ ok: true, dataOmitted: true });
    expect(boundContractResult({ ok: false, data: { blob: text(33_000) }, dataOmitted: true })).toEqual({ ok: false });
  });
});

const failed = (command: string) => ({ command, exitCode: 1 });
const passed = (command: string) => ({ command, exitCode: 0 });
const unresolved = (before: string, after: string) =>
  summarizeExitEvidence([failed(before), passed(after)], true).anyFailed;

describe("named workspace verification scripts", () => {
  const gui = "npm run typecheck:gui --workspace=packages/oc-studio";

  it("recognizes typecheck:*, lint:* and build:* with script-specific identities", () => {
    expect(canonicalVerificationTarget(gui)).toMatchObject({ family: "typecheck", tool: "pkg:typecheck:gui" });
    expect(canonicalVerificationTarget("pnpm run lint:foo")).toMatchObject({ family: "lint", tool: "pkg:lint:foo" });
    expect(canonicalVerificationTarget("yarn build:foo")).toMatchObject({
      family: "build", tool: "pkg:build:foo", key: "verify:build:pkg:build:foo",
    });
  });

  it("supersedes only a rerun of the same named script", () => {
    for (const command of [gui, "npm run lint:foo", "npm run build:foo"]) {
      expect(unresolved(command, command), command).toBe(false);
    }
    const unrelated: Array<[string, string]> = [
      ["npm run typecheck", gui], [gui, "npm run typecheck"], ["npx tsc --noEmit", gui], [gui, "npx tsc --noEmit"],
      ["npm run lint", "npm run lint:foo"], ["npx eslint .", "npm run lint:foo"],
      ["npm run build", "npm run build:foo"], ["npm run build:foo", "npm run build:bar"],
    ];
    for (const [before, after] of unrelated) expect(unresolved(before, after), `${before} -> ${after}`).toBe(true);
  });

  it("treats short -v on named scripts as a no-op probe", () => {
    for (const script of ["typecheck:gui", "lint:foo", "build:foo"]) {
      expect(canonicalVerificationTarget(`npm run ${script} -- -v`).family, script).toBe("other");
    }
  });

  it("does not read a workspace selector value as a target file", () => {
    for (const manager of ["npm", "pnpm", "yarn", "bun"]) {
      for (const selector of ["-w packages/oc-studio", "--workspace packages/oc-studio", "--workspace=./packages/oc-studio/"]) {
        const target = canonicalVerificationTarget(`${manager} test ${selector}`);
        expect(target, selector).toMatchObject({
          family: "test", key: "verify:test:pkg:test:suite:ws:packages/oc-studio", workspace: "packages/oc-studio",
        });
        expect(target.files, selector).toBeUndefined();
      }
    }
  });

  it("keeps targets that follow a boolean -w or --workspaces flag", () => {
    expect(canonicalVerificationTarget("npx prettier -w src/a.ts").files).toEqual(["src/a.ts"]);
    expect(canonicalVerificationTarget("npx prettier -w src/components")).toMatchObject({
      files: ["src/components"], isSuite: false,
    });
    expect(canonicalVerificationTarget("npm test --workspaces tests/unit").files).toEqual(["tests/unit"]);
    expect(canonicalVerificationTarget("npm test -- -w tests/a.test.ts").files).toEqual(["tests/a.test.ts"]);
    expect(unresolved("npx prettier --check docs/x.md", "npx prettier -w src/components")).toBe(true);
  });
});

describe("workspace-scoped verification identity", () => {
  const a = "--workspace=packages/a";
  const b = "--workspace=packages/b";

  it("never lets another workspace's pass clear a failure", () => {
    for (const run of ["test", "run test:unit", "run typecheck", "run typecheck:gui", "run lint", "run lint:foo", "run build", "run build:web"]) {
      expect(unresolved(`npm ${run} ${a}`, `npm ${run} ${b}`), run).toBe(true);
    }
    expect(unresolved("npm test -w packages/a", "npm test -w packages/b")).toBe(true);
  });

  it("never lets a workspace pass clear a root failure or the reverse", () => {
    const pairs: Array<[string, string]> = [
      ["npm test tests/root.test.ts", "npm test --workspace packages/clean"],
      ["npm test", "npm test --workspaces"],
      ["npm run lint -- src/x.ts", `npm run lint ${a}`],
      ["npm test -w packages/a -- tests/x.test.ts", "npm test tests/x.test.ts"],
    ];
    for (const [before, after] of pairs) expect(unresolved(before, after), `${before} -> ${after}`).toBe(true);
  });

  it("does not let an unsupported-file lint probe cross workspaces", () => {
    const probe = {
      command: `npm run lint ${a} -- src/a.ts x.toml`, exitCode: 2,
      outputExcerpt: '[error] No parser could be inferred for file "x.toml"',
    };
    expect(summarizeExitEvidence([probe, passed(`npm run lint ${b}`)], true).anyFailed).toBe(true);
  });

  it("still clears failures from the same workspace", () => {
    const pairs: Array<[string, string]> = [
      ["npm test -w packages/a", "npm test -w packages/a"],
      ["npm test -w packages/a", "npm test --workspace=./packages/a/"],
      ["npm test -w packages/a -- tests/x.test.ts", "npm test -w packages/a"],
      [`npm run build:web ${a}`, `npm run build:web ${a}`],
    ];
    for (const [before, after] of pairs) expect(unresolved(before, after), `${before} -> ${after}`).toBe(false);
  });
});

function initRepo(): string {
  const dir = makeTmp("aom-v058-ws-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "T"]);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/app.ts"), "export const app = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

async function runCoder(replies: string[], maxRepair: number) {
  const dataDir = makeTmp("aom-v058-data-");
  const cwd = initRepo();
  applyRoleConfigPatch({
    dataDir, scope: "user", mode: "replace", caller: "direct",
    patch: { maxVerificationRepairTurns: maxRepair },
  });
  applyRoleConfigPatch({
    dataDir, scope: "user", role: "coder", mode: "replace", caller: "direct",
    patch: { model: "mock/m1", fallbacks: [] },
  });
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  const messages: unknown[] = [];
  const prompts: string[] = [];
  const client = {
    listAgents: async () => [],
    listSkills: async () => [],
    listModels: async () => [
      { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
    ],
    getDefaultModel: async () => null,
    listActiveSessions: async () => [],
    createSession: async () => ({ id: "ses_1" }),
    putSessionInstruction: async () => undefined,
    promptSession: async (sid: string, input: Record<string, unknown>) => {
      prompts.push(String(input.text ?? ""));
      const id = `m${prompts.length}`;
      messages.push({
        info: { id, role: "assistant", cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
        parts: [
          {
            type: "tool", tool: "shell", id: `${id}_c`,
            state: { status: "completed", input: { command: "npm test" }, metadata: { exit: 1 }, output: "Tests 1 failed" },
          },
          { type: "text", text: replies[Math.min(prompts.length, replies.length) - 1] },
        ],
      });
      setTimeout(() => {
        for (const fn of listeners) fn({ type: "session.idle", sessionID: sid } as OpenCodeEvent);
      }, 5);
    },
    waitSession: async () => new Promise<void>(() => undefined),
    getSessionContext: async () => messages,
    getSessionDiff: async () => [{ path: "src/app.ts" }],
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
  const runner = new TaskRunner({
    dataDir, getClient: async () => client,
    models: new ModelCatalogService({ client, cooldowns }), cooldowns, runLogs: new RunLogStore(dataDir),
  });
  const result = await runner.runSync(
    { role: "coder", prompt: "Fix the failing test", cwd, writeScope: ["src/app.ts"] },
    { mcpRoots: [cwd] },
  );
  return { result, prompts };
}

const FAIL_REPLY = "Implemented.\nTests 1 failed";

describe("verification repair with out-of-scope blockers", () => {
  it("tells the worker to report out-of-scope blockers without asking for input", async () => {
    const { prompts } = await runCoder([FAIL_REPLY], 1);
    const prompt = prompts[1]!;
    expect(prompt).toMatch(/concurrent sibling edits/i);
    expect(prompt).toMatch(/normal completed response/i);
    expect(prompt).toMatch(/MUST NOT emit `?\[NEEDS_INPUT\]`? merely because/);
    expect(prompt).toMatch(/only for genuine ambiguity/i);
  });

  for (const maxRepair of [1, 2]) {
    it(`reports a paused repair, not exhaustion, on needs_input (maxTurns=${maxRepair})`, async () => {
      const { result, prompts } = await runCoder([FAIL_REPLY, `${FAIL_REPLY}\n[NEEDS_INPUT]: Which API shape?`], maxRepair);
      expect(result.status).toBe("needs_input");
      expect(result.structured?.verification?.ok).toBe(false);
      expect(prompts).toHaveLength(2);
      expect(result.warnings).toContain(
        `Automatic verification repair turn 1/${maxRepair} paused for input (needs_input); answer via aom_steer_task or close via aom_cancel_task.`,
      );
      expect(result.warnings.some((w) => /repair exhausted/i.test(w))).toBe(false);
    });
  }

  it("still reports exhaustion when the repair turn completes and keeps failing", async () => {
    const { result } = await runCoder([FAIL_REPLY], 1);
    expect(result.status).toBe("completed");
    expect(result.warnings.some((w) => /repair exhausted/i.test(w))).toBe(true);
  });
});
