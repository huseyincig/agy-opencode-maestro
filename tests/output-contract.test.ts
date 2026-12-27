import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBatchTaskSuccess } from "../src/batch-result.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { boundContractResult, buildOutputContractPromptGuidance, evaluateOutputContract, validateOutputContractSchema } from "../src/output-contract.js";
import { buildRoleInstructions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { awaitDependencies } from "../src/runner/dependencies.js";
import { projectTaskResultToHandoffSource, renderStructuredHandoff } from "../src/runner/handoff.js";
import { buildTaskDetailPayload } from "../src/control-center/router-helpers.js";
import { assertNoForbiddenSecrets } from "../src/control-center/security/project.js";
import { runSessionTurn } from "../src/runner/session-turn.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import type { ModelInfo, TaskResult } from "../src/types.js";
const tmpDirs: string[] = [];
function makeTmp(prefix: string): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(dir); return dir; }
afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });
const VALID_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array", maxItems: 10,
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["critical", "minor"] },
          message: { type: "string", minLength: 1, maxLength: 50 },
          line: { type: "integer", minimum: 1, maximum: 1000 },
        },
        required: ["severity", "message"], additionalProperties: false,
      },
    },
    count: { type: "integer", minimum: 0, maximum: 10 },
  },
  required: ["findings", "count"], additionalProperties: false,
};
const VALID_DATA = { findings: [{ severity: "critical", message: "boom", line: 12 }], count: 2 };
const jsonBlock = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
describe("output contract schema preflight validation", () => {
  it("accepts the supported subset and rejects invalid roots, forbidden keywords, and unknown keywords", () => {
    expect(validateOutputContractSchema(VALID_SCHEMA)).toEqual({ ok: true });
    const cases: Array<[unknown, RegExp]> = [
      [null, /plain object/i],
      [{ type: "array", items: { type: "string" } }, /type: "object"/i],
      [{ type: "object", properties: { a: { $ref: "#/$defs/a" } } }, /\$ref/],
      [{ type: "object", properties: { a: { type: "string", pattern: "^a" } } }, /pattern/],
      [{ type: "object", properties: { a: { allOf: [{ type: "string" }] } } }, /allOf/],
      [{ type: "object", properties: { a: { type: "string", format: "email" } } }, /format/],
      [{ type: "object", properties: { a: { type: "string", mysteryKeyword: true } } }, /mysteryKeyword/],
      [{ type: "object", additionalProperties: { type: "string" } }, /additionalProperties/i],
      [{ type: "object", properties: { a: { type: "number", minimum: "1" } } }, /minimum/i],
    ];
    for (const [schema, re] of cases) {
      const res = validateOutputContractSchema(schema);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.join(" | ")).toMatch(re);
    }
  });

  it("enforces bounded size, depth, node, property, and enum caps", () => {
    const expectError = (schema: unknown, re: RegExp) => { const res = validateOutputContractSchema(schema); expect(res.ok).toBe(false); if (!res.ok) expect(res.errors.join(" | ")).toMatch(re); };
    expectError({ type: "object", description: "x".repeat(17_000) }, /exceeds|16384/i);
    let deep: Record<string, unknown> = { type: "object" };
    for (let i = 0; i < 10; i++) deep = { type: "object", properties: { child: deep } };
    expectError(deep, /depth/i);
    const wideProps: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      wideProps[`p${i}`] = {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" }, d: { type: "string" } },
      };
    }
    expectError({ type: "object", properties: wideProps }, /nodes/i);
    const tooManyProps: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) tooManyProps[`p${i}`] = { type: "string" };
    expectError({ type: "object", properties: tooManyProps }, /properties/i);
    expectError({ type: "object", properties: { e: { type: "string", enum: Array.from({ length: 65 }, (_, i) => `v${i}`) } } }, /enum/i);
  });
  it("rejects dangerous prototype keys and provable contradictions", () => {
    const expectError = (schema: unknown, re: RegExp) => { const res = validateOutputContractSchema(schema); expect(res.ok).toBe(false); if (!res.ok) expect(res.errors.join(" | ")).toMatch(re); };
    const dangerous = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"},"prototype":{"type":"string"}}}');
    expectError(dangerous, /dangerous prototype key/i);
    expectError({ type: "object", properties: {}, required: ["constructor"] }, /dangerous prototype key/i);
    expectError({ type: "object", properties: { a: { type: "string", enum: [] } } }, /empty/i);
    expectError({ type: "object", properties: { a: { type: "string", minLength: 5, maxLength: 2 } } }, /minLength/i);
    expectError({ type: "object", properties: { a: { type: "number", minimum: 9, maximum: 2 } } }, /minimum/i);
    expectError({ type: "object", properties: { a: { type: "array", items: { type: "string" }, minItems: 4, maxItems: 1 } } }, /minItems/i);
    expectError({ type: "object", properties: { a: { type: "string" } }, required: ["b"], additionalProperties: false }, /requires "b"|additionalProperties/i);
    expectError({ type: "object", properties: { a: { type: "string", const: 5 } } }, /const.*type/i);
    expectError({ type: "object", properties: { a: { type: "string", enum: [1, 2] } } }, /enum.*type/i);
    expectError({ type: "object", properties: { a: { const: "a", enum: ["b"] } } }, /enum.*const/i);
    expectError({ type: "object", properties: { a: { const: JSON.parse('{"__proto__":1}') } } }, /dangerous/i);
  });
});

describe("output contract extraction and validation", () => {
  it("extracts valid fenced JSON (preferring the last valid block), raw JSON, and the last balanced object", () => {
    const fenced = `Report first\n${jsonBlock({ wrong: true })}\nmore\n${jsonBlock(VALID_DATA)}\nfinal`;
    const r1 = evaluateOutputContract(fenced, VALID_SCHEMA);
    expect(r1).toEqual({ ok: true, data: VALID_DATA });

    const raw = `  ${JSON.stringify(VALID_DATA)}  `;
    expect(evaluateOutputContract(raw, VALID_SCHEMA)).toEqual({ ok: true, data: VALID_DATA });

    const balanced = `noise {"ignored":true} and then\n${JSON.stringify(VALID_DATA)}\ndone`;
    expect(evaluateOutputContract(balanced, VALID_SCHEMA)).toEqual({ ok: true, data: VALID_DATA });
  });

  it("reports precise bounded path-level errors for contract violations", () => {
    const bad = {
      findings: [
        { severity: "high", message: "", line: 5000, extra: true },
        {},
      ],
      count: "two",
      unexpected: 1,
    };
    const res = evaluateOutputContract(jsonBlock(bad), VALID_SCHEMA);
    expect(res.ok).toBe(false);
    const errors = res.errors ?? [];
    expect(errors.length).toBeGreaterThanOrEqual(5);
    expect(errors.length).toBeLessThanOrEqual(12);
    const paths = errors.map((e) => e.path);
    expect(paths).toContain("$.findings[0].severity");
    expect(paths).toContain("$.findings[0].message");
    expect(paths).toContain("$.findings[0].line");
    expect(paths).toContain("$.findings[0].extra");
    expect(paths).toContain("$.findings[1].severity");
    expect(paths).toContain("$.count");
    expect(paths).toContain("$.unexpected");
    expect(res.data).toBeUndefined();

    const manyInvalid: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) manyInvalid[`k${i}`] = i;
    const capped = evaluateOutputContract(JSON.stringify(manyInvalid), VALID_SCHEMA);
    expect(capped.ok).toBe(false);
    expect(capped.errors).toHaveLength(12);
  });

  it("rejects malformed JSON, oversized payloads, prototype-pollution keys, and redacts secrets", () => {
    expect(evaluateOutputContract("```json\n{ not valid json }\n```", VALID_SCHEMA).ok).toBe(false);
    expect(evaluateOutputContract("{ \"findings\": [], \"count\": 1, }", VALID_SCHEMA).ok).toBe(false);

    const oversized = JSON.stringify({ findings: [], count: 1, pad: "x".repeat(70_000) });
    const overRes = evaluateOutputContract(oversized, VALID_SCHEMA);
    expect(overRes.ok).toBe(false);
    expect(overRes.errors?.[0]?.message).toMatch(/65536|exceed|large|size/i);

    const protoPayload = '{"findings":[],"count":1,"__proto__":{"polluted":true},"constructor":{"x":1}}';
    const protoRes = evaluateOutputContract(protoPayload, VALID_SCHEMA);
    expect(protoRes.ok).toBe(false);
    expect(protoRes.errors?.some((e) => /__proto__|constructor|dangerous/i.test(e.message))).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const secret = "sk-ABCDEFGHIJKLMNOP1234";
    const secretSchema = {
      type: "object",
      properties: { ok: { type: "string" } },
      additionalProperties: false,
    };
    const secretRes = evaluateOutputContract(JSON.stringify({ ok: "yes", [secret]: 1 }), secretSchema);
    expect(secretRes.ok).toBe(false);
    const serializedErrors = JSON.stringify(secretRes.errors);
    expect(serializedErrors).toContain("[REDACTED]");
    expect(serializedErrors).not.toContain(secret);
  });

  it("caps deep JSON nesting and scans repeated unclosed fences linearly", () => {
    const deep = `${'{"a":'.repeat(500)}1${'}'.repeat(500)}`;
    const deepRes = evaluateOutputContract(deep, { type: "object" });
    expect(deepRes.ok).toBe(false);
    expect(deepRes.errors?.[0]?.message ?? "").toMatch(/depth/i);
    const fences = evaluateOutputContract("```json\n".repeat(4000), { type: "object" });
    expect(fences.ok).toBe(false);
    expect(fences.errors?.length).toBeGreaterThan(0);
  });

  it("omits data when the valid payload exceeds the 32 KiB result bound", () => {
    const schema = { type: "object", properties: { blob: { type: "string" } }, required: ["blob"] };
    const huge = evaluateOutputContract(JSON.stringify({ blob: "a".repeat(33_000) }), schema);
    expect(huge).toEqual({ ok: true, dataOmitted: true });
    const small = evaluateOutputContract(JSON.stringify({ blob: "ok" }), schema);
    expect(small).toEqual({ ok: true, data: { blob: "ok" } });
  });

  it("bounds persisted contract projections and strips dangerous keys", () => {
    const errors = Array.from({ length: 20 }, (_, i) => ({ path: `$.k${i}`, message: `bad ${i} sk-ABCDEFGHIJKLMNOP1234` }));
    const bounded = boundContractResult({ ok: false, errors });
    expect(bounded?.errors).toHaveLength(12);
    expect(JSON.stringify(bounded)).not.toContain("sk-ABCDEFGHIJKLMNOP1234");
    const withData = boundContractResult({ ok: true, data: { secret: "sk-ABCDEFGHIJKLMNOP1234", huge: "x".repeat(33_000) } });
    expect(withData).toEqual({ ok: true, dataOmitted: true });
    const safe = boundContractResult({ ok: true, data: JSON.parse('{"__proto__":{"x":1},"keep":"ok"}') });
    expect(safe?.data).toEqual({ keep: "ok" });
  });
});

describe("prompt guidance, instructions, batch success, and handoff", () => {
  it("builds redacted guidance and injects it into role instructions when supplied", () => {
    const guidance = buildOutputContractPromptGuidance(VALID_SCHEMA);
    expect(guidance).toContain("```json");
    expect(guidance).toContain('"findings"');
    const naive = buildRoleInstructions("explorer", { outputFormat: "structured" });
    expect(naive).not.toContain("Output contract");
    const withContract = buildRoleInstructions("explorer", { outputFormat: "structured", outputContract: VALID_SCHEMA });
    expect(withContract).toContain("Output contract");
    expect(withContract).toContain("```json");
    const redacted = buildOutputContractPromptGuidance({
      type: "object",
      description: "token sk-ABCDEFGHIJKLMNOP1234",
      properties: {},
    });
    expect(redacted).not.toContain("sk-ABCDEFGHIJKLMNOP1234");
    expect(redacted).toContain("[REDACTED]");
    const bigDesc = "y".repeat(6000);
    const big = buildOutputContractPromptGuidance({ type: "object", description: bigDesc, properties: {} });
    expect(big).toContain(bigDesc);
    const fenced = buildOutputContractPromptGuidance({ type: "object", description: "```json", properties: {} });
    expect(fenced.split("```").length - 1).toBe(3);
    expect(fenced).toContain("\\u0060\\u0060\\u0060json");
  });

  it("treats failed outputContract as non-success for batch/dependency gating", () => {
    expect(isBatchTaskSuccess({ status: "completed", structured: { contract: { ok: false, errors: [] } } })).toBe(false);
    expect(isBatchTaskSuccess({ status: "completed", structured: { contract: { ok: true } } })).toBe(true);
    expect(isBatchTaskSuccess({ status: "completed" })).toBe(true);
    expect(
      isBatchTaskSuccess({
        status: "completed",
        structured: { verification: { ok: true, failingTests: [] }, contract: { ok: false } },
      }),
    ).toBe(false);
  });

  it("surfaces concise contract status in structured handoff", () => {
    const failed = projectTaskResultToHandoffSource(
      {
        taskId: "t_contract",
        role: "explorer",
        status: "completed",
        summary: "done",
        filesChanged: [],
        warnings: [],
        structured: { contract: { ok: false, errors: [{ path: "$.x", message: "missing" }] } },
      } as unknown as TaskResult,
      { sourceWorkspace: "/workspace" },
    );
    expect(renderStructuredHandoff([failed]).fenced ?? "").toContain("Contract: failed (1 error)");
    const okSrc = projectTaskResultToHandoffSource(
      {
        taskId: "t_ok",
        role: "explorer",
        status: "completed",
        summary: "done",
        filesChanged: [],
        warnings: [],
        structured: { contract: { ok: true } },
      } as unknown as TaskResult,
      { sourceWorkspace: "/workspace" },
    );
    expect(renderStructuredHandoff([okSrc]).fenced ?? "").toContain("Contract: ok");
  });
});

async function runTurnWithOutput(
  text: string,
  outputContract: Record<string, unknown>,
  baseRole: "explorer" | "coder",
) {
  const dataDir = makeTmp("aom-oc-data-");
  const workDir = makeTmp("aom-oc-work-");
  const listeners = new Set<(ev: OpenCodeEvent) => void>();
  let promptCount = 0;
  const client = {
    subscribeEvents: (cb: (ev: OpenCodeEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    promptSession: async () => {
      promptCount++;
      queueMicrotask(() => {
        for (const cb of listeners) cb({ type: "session.execution.succeeded", properties: { sessionID: "ses_oc" } });
      });
    },
    waitSession: async () => undefined,
    getSessionContext: async () => [
      {
        info: { id: "msg_1", role: "assistant", finish: "stop", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
        parts: [{ type: "text", text }],
      },
    ],
    getSessionDiff: async () => [],
    updateSession: async () => undefined,
    interruptSession: async () => ({ interrupted: true }),
    waitEventStreamReady: async () => true,
    replyPermission: async () => undefined,
    listActiveSessions: async () => ({}),
  } as unknown as OpenCodeClient;
  const managed: ManagedTask = {
    taskId: "tsk_oc_1", role: baseRole, baseRole, cwd: workDir, writeScopeRecorded: true,
    modelUsed: "mock/m1", stallThresholdMs: 120_000, status: "running", phase: "running", turnGeneration: 0,
    confirmedTouchedPaths: new Set(), startedAt: Date.now(), lastEventAt: Date.now(), toolCount: 0,
    recentBreadcrumbs: [], abortController: new AbortController(), promise: Promise.resolve({} as never),
  };
  const state = {
    instanceId: "inst_oc", runLogs: new RunLogStore(dataDir), liveStatus: { sync: () => undefined },
    fileLocks: { resolveLockRoot: (cwd: string) => cwd }, tasks: new Map(),
  } as unknown as RunnerState;
  const warnings: string[] = [];
  const result = await runSessionTurn(state, {
    client, managed, sessionId: "ses_oc", execDir: workDir, promptText: "Inspect module.", sendPrompt: true,
    resolvedRole: baseRole, baseRole, modelStr: "mock/m1", fallbackUsed: false,
    skillsInjected: [], skillsRecommended: [], allowedWriteGlobs: [], maxOutputChars: 24_000,
    logPath: state.runLogs.getLogPath("tsk_oc_1"), warnings, queueMs: 0, execStartMs: Date.now(),
    outputContract,
  });
  return { result, promptCount, warnings };
}

describe("end-to-end output contract evaluation without autonomous repair", () => {
  it("attaches structured.contract on valid output, merges with verifier fields, and sends one prompt", async () => {
    const text = `Tests 3 passed | 0 failed\n\n${jsonBlock(VALID_DATA)}`;
    const { result, promptCount, warnings } = await runTurnWithOutput(text, VALID_SCHEMA, "coder");
    expect(result.status).toBe("completed");
    expect(result.structured?.verification?.ok).toBe(true);
    expect(result.structured?.contract).toEqual({ ok: true, data: VALID_DATA });
    expect(promptCount).toBe(1);
    expect(warnings.some((w) => w.includes("outputContract"))).toBe(false);
  });

  it("reports failed contract with a warning and zero retry/repair calls", async () => {
    const badText = `Answer\n${jsonBlock({ findings: [{ severity: "high" }], count: 99 })}`;
    const { result, promptCount, warnings } = await runTurnWithOutput(badText, VALID_SCHEMA, "explorer");
    expect(result.status).toBe("completed");
    expect(result.structured?.contract?.ok).toBe(false);
    const paths = (result.structured?.contract?.errors ?? []).map((e) => e.path);
    expect(paths).toContain("$.findings[0].severity");
    expect(paths).toContain("$.findings[0].message");
    expect(paths).toContain("$.count");
    expect(warnings.some((w) => w.startsWith("Output failed requested outputContract validation ("))).toBe(true);
    expect(promptCount).toBe(1);
  });

  it("fails outputContract when final text is empty", async () => {
    const { result, promptCount, warnings } = await runTurnWithOutput("   ", VALID_SCHEMA, "explorer");
    expect(result.status).toBe("empty");
    expect(result.structured?.contract).toEqual({
      ok: false, errors: [{ path: "$", message: "No JSON output produced for requested outputContract." }],
    });
    expect(warnings.some((w) => w.startsWith("Output failed requested outputContract validation ("))).toBe(true);
    expect(promptCount).toBe(1);
  });
});

function makeRunnerWithReply(replyText: string, maxVerificationRepairTurns?: number) {
  const dataDir = makeTmp("aom-oc-run-data-");
  const cwd = makeTmp("aom-oc-run-work-");
  if (maxVerificationRepairTurns !== undefined) fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { maxVerificationRepairTurns } }));
  const createCalls: unknown[] = [];
  const promptCalls: unknown[] = [];
  const instructions: string[] = [];
  const models: ModelInfo[] = [
    { id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1", name: "Muse", isFree: false, supportsTools: true, variants: [] },
    { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "DeepSeek", isFree: false, supportsTools: true, variants: [] },
    { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", name: "HY4", isFree: false, supportsTools: true, variants: [] },
  ];
  const client = {
    listModels: async () => models,
    getDefaultModel: async () => null,
    listAgents: async () => [],
    listSkills: async () => [],
    createSession: async (input: Record<string, unknown>) => {
      createCalls.push(input);
      return { id: "ses_mock" };
    },
    putSessionInstruction: async (_sid: string, _key: string, value: string) => {
      instructions.push(value);
    },
    promptSession: async (_sid: string, input: Record<string, unknown>) => {
      promptCalls.push(input);
    },
    waitSession: async () => undefined,
    listActiveSessions: async () => [],
    getSessionContext: async () => [
      { role: "assistant", id: "msg_resp_1", content: [{ type: "text", text: replyText }] },
    ],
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

describe("execution preflight validation and contract plumbing", () => {
  it("rejects an invalid outputContract before creating a session or prompting", async () => {
    const h = makeRunnerWithReply("unused");
    const bad = await h.runner.runSync(
      {
        role: "explorer",
        prompt: "Do work",
        cwd: h.cwd,
        outputContract: { type: "object", properties: { a: { $ref: "#/$defs/a" } } },
      },
      { mcpRoots: [h.cwd] },
    );
    expect(bad.status).toBe("failed");
    expect(bad.error ?? "").toMatch(/outputContract/i);
    expect(bad.error ?? "").toMatch(/\$ref/);
    expect(h.createCalls).toHaveLength(0);
    expect(h.promptCalls).toHaveLength(0);
  });

  it("injects contract guidance, evaluates worker output, and bounds contract repair by maxVerificationRepairTurns", async () => {
    const good = makeRunnerWithReply(`Done\n${jsonBlock(VALID_DATA)}`);
    const okRes = await good.runner.runSync(
      { role: "explorer", prompt: "Do work", cwd: good.cwd, outputContract: VALID_SCHEMA },
      { mcpRoots: [good.cwd] },
    );
    expect(okRes.status, okRes.error).toBe("completed");
    expect(okRes.structured?.contract).toEqual({ ok: true, data: VALID_DATA });
    expect(good.createCalls).toHaveLength(1);
    expect(good.promptCalls).toHaveLength(1);
    expect(good.instructions.some((v) => v.includes("```json") && v.includes('"findings"'))).toBe(true);

    const bad = makeRunnerWithReply(`Done\n${jsonBlock({ findings: [], count: "nope" })}`);
    const badRes = await bad.runner.runSync({ role: "explorer", prompt: "Do work", cwd: bad.cwd, outputContract: VALID_SCHEMA }, { mcpRoots: [bad.cwd] });
    expect(badRes.status).toBe("completed");
    expect(badRes.structured?.contract?.ok).toBe(false);
    expect(badRes.warnings.some((w) => w.startsWith("Output failed requested outputContract validation ("))).toBe(true);
    expect(bad.createCalls).toHaveLength(1);
    expect(bad.promptCalls).toHaveLength(2);
    const noRepair = makeRunnerWithReply(`Done\n${jsonBlock({ findings: [], count: "nope" })}`, 0);
    const noRepairRes = await noRepair.runner.runSync({ role: "explorer", prompt: "Do work", cwd: noRepair.cwd, outputContract: VALID_SCHEMA }, { mcpRoots: [noRepair.cwd] });
    expect(noRepairRes.structured?.contract?.ok).toBe(false);
    expect(noRepair.createCalls).toHaveLength(1);
    expect(noRepair.promptCalls).toHaveLength(1);
  });

  it("blocks async dependsOnTaskIds successors when upstream structured.contract failed", async () => {
    const state = {
      tasks: new Map<string, ManagedTask>(), liveStatus: { sync: () => undefined }, runLogs: new RunLogStore(makeTmp("aom-oc-dep-")),
    } as unknown as RunnerState;
    const producer = {
      taskId: "tsk_dep_fail", cwd: "/tmp", status: "completed", phase: "completed", turnGeneration: 1,
      result: {
        taskId: "tsk_dep_fail", role: "explorer", status: "completed", summary: "done", truncated: false,
        filesChanged: [], warnings: [], structured: { contract: { ok: false, errors: [] } },
      },
    } as unknown as ManagedTask;
    state.tasks.set(producer.taskId, producer);
    const successor = { taskId: "tsk_dep_next", cwd: "/tmp", status: "queued", phase: "queued" } as ManagedTask;
    const outcome = await awaitDependencies(state, successor, [producer.taskId], {
      budgetMs: 1000, signal: new AbortController().signal,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("contract.ok=false");
  });

  it("projects bounded redacted contract and warnings through task detail without T4 400", () => {
    const contract = {
      ok: true,
      data: {
        token: "sk-ABCDEFGHIJKLMNOP1234", tokenCount: 5, nested: { password: "p" },
        value: { key: "k" }, items: [{ secret: "s" }],
      },
    };
    const record = {
      taskId: "tsk_c", role: "coder", status: "completed", warnings: ["warn sk-ABCDEFGHIJKLMNOP1234"],
      structured: { contract },
    };
    const summary = { taskId: "tsk_c", role: "coder", status: "completed", workspaceId: "ws_a" };
    const payload = buildTaskDetailPayload({ workspaceIdForRecord: () => "ws_a" } as any, "tsk_c", {
      record, summary, live: null, workspaceId: "ws_a",
    });
    expect(payload.contract?.ok).toBe(true);
    expect(payload.task.contract?.ok).toBe(true);
    expect(payload.task.warnings).toEqual(["warn [REDACTED]"]);
    expect(payload.contract.data.tokenCount).toBe(5);
    expect(Object.keys(payload.contract.data)).toContain("redacted_token");
    expect(() => assertNoForbiddenSecrets(payload)).not.toThrow();
    expect(JSON.stringify(payload)).not.toContain("sk-ABCDEFGHIJKLMNOP1234");
  });
});
