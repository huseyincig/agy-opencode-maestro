import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { handleStartTask } from "../src/mcp/task-tools.js";
import { TaskPayloadFields } from "../src/mcp/schemas.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { evaluateOutputContract, validateOutputContractSchema } from "../src/output-contract.js";
import {
  getOutputContractPreset,
  OUTPUT_CONTRACT_PRESET_NAMES,
  resolveEffectiveOutputContract,
} from "../src/output-contract-presets.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const jsonBlock = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

const VALID_PAYLOADS: Record<(typeof OUTPUT_CONTRACT_PRESET_NAMES)[number], unknown> = {
  review_findings: {
    summary: "One bug found",
    clean: false,
    findings: [
      { severity: "high", file: "src/app.ts", line: 12, title: "Null deref", evidence: "value may be null", fix: "guard input" },
    ],
  },
  investigation_report: {
    answer: "Cache is invalidated twice.",
    confidence: "high",
    evidence: [{ file: "src/cache.ts", line: 41, detail: "calls invalidate twice" }],
    gaps: ["runtime metrics not inspected"],
  },
  verification_summary: {
    verdict: "pass",
    checks: [{ command: "npm test", outcome: "pass", detail: "42 passed" }],
    risks: ["no integration coverage"],
  },
};

const INVALID_PAYLOADS: Record<(typeof OUTPUT_CONTRACT_PRESET_NAMES)[number], unknown> = {
  review_findings: {
    summary: "Bad",
    clean: "no",
    findings: [{ severity: "urgent", title: "t", evidence: "e", extra: true }],
  },
  investigation_report: {
    answer: "a",
    confidence: "certain",
    evidence: [{ file: "f" }],
    extra: 1,
  },
  verification_summary: {
    verdict: "pass",
    checks: [{ command: "npm test", outcome: "skipped" }],
  },
};

describe("built-in outputContractPreset schemas", () => {
  it("exports the three canonical preset names", () => {
    expect([...OUTPUT_CONTRACT_PRESET_NAMES]).toEqual([
      "review_findings",
      "investigation_report",
      "verification_summary",
    ]);
  });

  it("every preset passes preflight validation and accepts valid while rejecting invalid payloads", () => {
    for (const name of OUTPUT_CONTRACT_PRESET_NAMES) {
      const schema = getOutputContractPreset(name);
      expect(validateOutputContractSchema(schema), name).toEqual({ ok: true });

      const ok = evaluateOutputContract(jsonBlock(VALID_PAYLOADS[name]), schema);
      expect(ok.ok, name).toBe(true);
      expect(ok.data, name).toEqual(VALID_PAYLOADS[name]);

      const bad = evaluateOutputContract(jsonBlock(INVALID_PAYLOADS[name]), schema);
      expect(bad.ok, name).toBe(false);
      expect(bad.errors?.length ?? 0, name).toBeGreaterThan(0);
    }
  });

  it("returns fresh deep clones so callers cannot mutate shared presets", () => {
    const first = getOutputContractPreset("review_findings") as { required: string[] };
    first.required.push("tampered");
    const second = getOutputContractPreset("review_findings") as { required: string[] };
    expect(second.required).toEqual(["summary", "clean", "findings"]);
    expect(getOutputContractPreset("review_findings")).not.toBe(getOutputContractPreset("review_findings"));
  });

  it("resolveEffectiveOutputContract enforces conflicts, unknown names, and fresh preset clones", () => {
    expect(() =>
      resolveEffectiveOutputContract({
        outputContract: { type: "object" },
        outputContractPreset: "review_findings",
      }),
    ).toThrow(/Cannot specify both outputContract and outputContractPreset/);

    expect(() => resolveEffectiveOutputContract({ outputContractPreset: "missing_preset" })).toThrow(
      /Unknown outputContractPreset.*review_findings.*investigation_report.*verification_summary/i,
    );

    expect(resolveEffectiveOutputContract({})).toBeUndefined();
    const explicit = { type: "object", properties: {} };
    expect(resolveEffectiveOutputContract({ outputContract: explicit })).toBe(explicit);

    const resolved = resolveEffectiveOutputContract({ outputContractPreset: "investigation_report" });
    expect(resolved).toEqual(getOutputContractPreset("investigation_report"));
    expect(resolved).not.toBe(resolveEffectiveOutputContract({ outputContractPreset: "investigation_report" }));
    (resolved as { required: string[] }).required.push("mutated");
    expect((resolveEffectiveOutputContract({ outputContractPreset: "investigation_report" }) as { required: string[] }).required)
      .toEqual(["answer", "confidence", "evidence"]);
  });
});

describe("outputContractPreset MCP schema wiring", () => {
  it("accepts every preset name and rejects unknown names", () => {
    for (const name of OUTPUT_CONTRACT_PRESET_NAMES) {
      expect(TaskPayloadFields.outputContractPreset.safeParse(name).success, name).toBe(true);
    }
    expect(TaskPayloadFields.outputContractPreset.safeParse("not_a_preset").success).toBe(false);
    expect(TaskPayloadFields.outputContractPreset.safeParse(undefined).success).toBe(true);
  });
});

function makeRunnerWithReplies(replies: string[], opts: { hangPrompt?: boolean } = {}) {
  const dataDir = makeTmp("aom-preset-data-");
  const cwd = makeTmp("aom-preset-work-");
  const createCalls: unknown[] = [];
  const promptCalls: unknown[] = [];
  const instructions: string[] = [];
  let contextCalls = 0;
  const models: ModelInfo[] = [
    { id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1", name: "Muse", isFree: false, supportsTools: true, variants: [] },
  ];
  const client = {
    listModels: async () => models,
    getDefaultModel: async () => null,
    listAgents: async () => [],
    listSkills: async () => [],
    createSession: async (input: Record<string, unknown>) => {
      createCalls.push(input);
      return { id: "ses_preset_mock" };
    },
    putSessionInstruction: async (_sid: string, _key: string, value: string) => {
      instructions.push(value);
    },
    promptSession: async (_sid: string, input: Record<string, unknown>, signal?: AbortSignal) => {
      promptCalls.push(input);
      if (!opts.hangPrompt) return;
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    waitSession: async () => undefined,
    listActiveSessions: async () => [],
    getSessionContext: async () => {
      const text = replies[Math.min(contextCalls, replies.length - 1)]!;
      contextCalls++;
      return [{ role: "assistant", id: `msg_preset_${contextCalls}`, content: [{ type: "text", text }] }];
    },
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    subscribeEvents: () => () => undefined,
    waitEventStreamReady: async () => true,
    close: () => undefined,
  } as unknown as OpenCodeClient;
  const cooldowns = new ProviderCooldownTracker();
  const modelsSvc = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
  const runLogs = new RunLogStore(dataDir);
  const runner = new TaskRunner({ dataDir, getClient: () => Promise.resolve(client), models: modelsSvc, cooldowns, runLogs });
  return { runner, cwd, createCalls, promptCalls, instructions };
}

describe("outputContractPreset execution integration", () => {
  it("injects schema guidance and evaluates a valid preset response", async () => {
    const valid = jsonBlock(VALID_PAYLOADS.review_findings);
    const h = makeRunnerWithReplies([`Review complete\n${valid}`]);
    const res = await h.runner.runSync(
      { role: "architect", prompt: "Review src/app.ts", cwd: h.cwd, outputContractPreset: "review_findings" },
      { mcpRoots: [h.cwd] },
    );
    expect(res.status, res.error).toBe("completed");
    expect(res.structured?.contract?.ok).toBe(true);
    expect(res.structured?.contract?.data).toEqual(VALID_PAYLOADS.review_findings);
    expect(h.instructions.some((v) => v.includes("```json") && v.includes('"findings"'))).toBe(true);
    expect(h.createCalls).toHaveLength(1);
    expect(h.promptCalls).toHaveLength(1);
  });

  it("triggers bounded same-session repair when the first preset response is invalid JSON", async () => {
    const invalid = jsonBlock({ summary: "bad", clean: "nope", findings: [] });
    const valid = jsonBlock(VALID_PAYLOADS.review_findings);
    const h = makeRunnerWithReplies([`First\n${invalid}`, `Repaired\n${valid}`]);
    const res = await h.runner.runSync(
      { role: "architect", prompt: "Review src/app.ts", cwd: h.cwd, outputContractPreset: "review_findings" },
      { mcpRoots: [h.cwd] },
    );
    expect(res.status, res.error).toBe("completed");
    expect(res.structured?.contract?.ok).toBe(true);
    expect(res.structured?.contract?.data).toEqual(VALID_PAYLOADS.review_findings);
    expect(h.createCalls).toHaveLength(1);
    expect(h.promptCalls).toHaveLength(2);
    expect(String((h.promptCalls[1] as { text?: string }).text ?? "")).toMatch(/repair|outputContract/i);
    expect(res.warnings.some((w) => /repair turn 1\//i.test(w))).toBe(true);
  });

  it("rejects conflicting contract options and unknown presets before creating a session", async () => {
    const h = makeRunnerWithReplies(["unused"]);
    const both = await h.runner.runSync(
      {
        role: "explorer",
        prompt: "Investigate",
        cwd: h.cwd,
        outputContract: { type: "object" },
        outputContractPreset: "investigation_report",
      },
      { mcpRoots: [h.cwd] },
    );
    expect(both.status).toBe("failed");
    expect(both.error ?? "").toMatch(/Cannot specify both outputContract and outputContractPreset/);

    const unknown = await h.runner.runSync(
      { role: "explorer", prompt: "Investigate", cwd: h.cwd, outputContractPreset: "bogus" as never },
      { mcpRoots: [h.cwd] },
    );
    expect(unknown.status).toBe("failed");
    expect(unknown.error ?? "").toMatch(/Unknown outputContractPreset.*review_findings/i);
    expect(h.createCalls).toHaveLength(0);
    expect(h.promptCalls).toHaveLength(0);
  });

  it("fails conflicting outputContract preflight immediately without waiting on dependencies", async () => {
    const h = makeRunnerWithReplies(["unused"], { hangPrompt: true });
    const dep = await h.runner.startAsync(
      { role: "explorer", prompt: "PENDING_DEP", cwd: h.cwd },
      { mcpRoots: [h.cwd] },
    );
    try {
      const startedAt = Date.now();
      const res = await h.runner.runSync(
        {
          role: "explorer", prompt: "Depends on pending task", cwd: h.cwd, dependsOnTaskIds: [dep.taskId], timeoutMs: 1000,
          outputContract: { type: "object" }, outputContractPreset: "review_findings",
        },
        { mcpRoots: [h.cwd] },
      );
      expect(res.status).toBe("failed");
      expect(res.error ?? "").toMatch(/Cannot specify both outputContract and outputContractPreset/);
      expect(Date.now() - startedAt).toBeLessThan(500);
    } finally {
      await h.runner.cancelAll().catch(() => undefined);
    }
  });
});

describe("aom_start_task multi-task contract preflight atomicity", () => {
  it("rejects conflicting and invalid output contracts before launching any task", async () => {
    const workDir = makeTmp("aom-preset-pre-data-");
    let startCalls = 0;
    const runner = {
      validateStartTask: () => ({ cwd: workDir }),
      startAsync: async () => {
        startCalls++;
        return { taskId: `tsk_pre_${startCalls}`, role: "explorer", baseRole: "explorer", model: "mock/m1", status: "running" };
      },
    };
    const ctx = {
      runner, runLogs: new RunLogStore(workDir),
      getMcpRoots: () => [workDir], resolveToolCwd: (explicit?: string) => explicit ?? workDir,
    };
    const badCases = [
      { outputContract: { type: "object" }, outputContractPreset: "review_findings" },
      { outputContract: { type: "object", properties: { a: { $ref: "#/$defs/a" } } } },
    ];
    for (const bad of badCases) {
      await expect(handleStartTask(ctx as never, {
        tasks: [
          { role: "explorer", prompt: "VALID", cwd: workDir },
          { role: "explorer", prompt: "INVALID", cwd: workDir, ...bad },
        ],
      } as never)).rejects.toThrow(/outputContract|outputContractPreset/);
    }
    expect(startCalls).toBe(0);
  });
});

describe("coordinator skill budget", () => {
  it("keeps SKILL.md within a single read and rules/AGENTS.md under the host truncation limit", () => {
    const skill = fs.readFileSync(path.resolve("skills/agy-opencode-maestro/SKILL.md"), "utf8");
    const agents = fs.readFileSync(path.resolve("rules/AGENTS.md"), "utf8");
    expect(Buffer.byteLength(skill, "utf8")).toBeLessThan(46_080);
    expect(Buffer.byteLength(agents, "utf8")).toBeLessThan(24_000);
  });
});
