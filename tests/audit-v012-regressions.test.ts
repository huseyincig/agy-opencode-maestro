import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { readGitHeadSummary } from "../src/runner/execution-helpers.js";
import { createExecutionDeadline } from "../src/runner/helpers.js";
import { buildPartialStructured } from "../src/runner/turn-helpers.js";
import type { ManagedTask } from "../src/runner/types.js";
import { extractStructuredOutput } from "../src/structured.js";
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

describe("v0.1.2 regressions", () => {
  it("archives full lossless partial summary to .jsonl before timed_out so truncated bytes are recoverable", async () => {
    const dataDir = makeTmp("aom-v012-log-data-");
    const workDir = makeTmp("aom-v012-log-work-");
    const tailMarker = "END_OF_28K_PARTIAL_MARKER";
    const partialBody =
      "### Critical\n- Verified finding in src/core/engine.ts:42.\n\n" +
      "X".repeat(26_000) +
      `\n${tailMarker}\n- **Cut mid-sentence fragment is a`;

    const client = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        {
          id: "opencode-go/deepseek-v4.1-flash",
          providerID: "opencode-go",
          modelID: "deepseek-v4.1-flash",
          name: "DeepSeek",
          isFree: false,
          supportsTools: true,
          variants: ["low", "high", "max"],
        },
      ],
      getDefaultModel: async () => null,
      createSession: async () => ({ id: "ses_partial_timeout" }),
      putSessionInstruction: async () => undefined,
      promptSession: async () => ({ id: "msg_u1" }),
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async () => [
        {
          info: { id: "msg_a1", role: "assistant", tokens: { input: 500, output: 4000 } },
          parts: [{ type: "text", text: partialBody }],
        },
      ],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => {},
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs,
    });

    const result = await runner.runSync(
      { role: "architect", prompt: "Audit architecture", cwd: workDir, timeoutMs: 120, maxOutputChars: 24_000 },
      { mcpRoots: [workDir] },
    );

    expect(result.status).toBe("timed_out");
    expect(result.truncated).toBe(true);
    expect(result.summary).toContain("full lossless archive");
    expect(result.summary).not.toContain(tailMarker);
    // Partial structured findings drop the mid-sentence fragment while retaining the completed finding.
    expect(result.structured?.findings).toHaveLength(1);
    expect(result.structured?.findings?.[0]?.message).toContain("Verified finding in src/core/engine.ts:42");

    const rawLines = fs.readFileSync(result.logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const partialResultIdx = rawLines.findIndex(
      (e: { type?: string; data?: { partial?: boolean; status?: string } }) =>
        e.type === "result" && e.data?.partial === true && e.data?.status === "timed_out",
    );
    const timedOutIdx = rawLines.findIndex((e: { type?: string }) => e.type === "timed_out");
    expect(partialResultIdx).toBeGreaterThanOrEqual(0);
    expect(timedOutIdx).toBeGreaterThan(partialResultIdx);
    expect(rawLines[partialResultIdx].summary).toContain(tailMarker);
    expect(rawLines[partialResultIdx].summary.length).toBeGreaterThan(26_000);
  });

  it("drops truncated partial trailing fragments while preserving valid findings and strict inline severity parsing", () => {
    const partial = buildPartialStructured(
      "architect",
      "### High\n- Confirmed bug in src/a.ts:12.\n- **Research-acceptance behavior change is a",
      [],
    );
    expect(partial?.findings).toHaveLength(1);
    expect(partial?.findings?.[0]?.message).toBe("Confirmed bug in src/a.ts:12.");

    // Preserves a complete single-line finding ending in file:line without period.
    const singleLine = buildPartialStructured(
      "architect",
      "- [Important] Missing null guard in src/auth.ts:42",
      [],
    );
    expect(singleLine?.findings).toHaveLength(1);
    expect(singleLine?.findings?.[0]?.file).toBe("src/auth.ts");
    expect(singleLine?.findings?.[0]?.line).toBe(42);

    // Requires delimiter after bare unbracketed severity words while keeping [Bracketed] flexible.
    const parsed = extractStructuredOutput(
      "architect",
      [
        "- High throughput requires connection pooling",
        "- Low latency depends on cache warmth",
        "- High: Real connection leak in src/pool.ts:88",
        "- [Important] Missing lock in src/lock.ts:15",
      ].join("\n"),
      [],
    );
    expect(parsed?.findings).toHaveLength(2);
    expect(parsed?.findings?.[0]?.message).toContain("Real connection leak");
    expect(parsed?.findings?.[1]?.message).toContain("Missing lock");
  });

  it("grants bounded multi-step streaming grace while outputChars grows and stops when output stalls", async () => {
    const managed = {
      phase: "streaming_output",
      stallThresholdMs: 500,
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      outputChars: 1000,
      activeToolCalls: 0,
      activeBackgroundJobs: 0,
      abortController: new AbortController(),
    } as unknown as ManagedTask;

    const extensions: number[] = [];
    const deadline = createExecutionDeadline({
      managed,
      baseTimeoutMs: 50,
      hardCapMs: 50,
      explicitTimeout: false,
      streamingGraceMs: 40,
      streamingGraceMaxMs: 120,
      onExtend: (info) => {
        extensions.push(info.extendedByMs);
        managed.lastProgressAt = Date.now();
        // Grow output on first two grace extensions, then stall so grace stops cleanly.
        if (extensions.length < 2) managed.outputChars = (managed.outputChars ?? 0) + 500;
      },
    });
    deadline.startExecution(Date.now());
    await new Promise<void>((resolve) => {
      if (managed.abortController.signal.aborted) resolve();
      else managed.abortController.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    deadline.clear();

    // First grace triggers at output=1000 (onExtend bumps to 1500), second triggers because 1500 > 1000
    // (onExtend leaves it at 1500), third does NOT trigger because output stopped growing -> aborts.
    expect(extensions).toEqual([40, 40]);
    expect(managed.abortController.signal.reason).toBe("timeout");
  });

  it("resolves git HEAD asynchronously without spawning git in non-git temp directories", async () => {
    const nonGitDir = makeTmp("aom-v012-nongit-");
    expect(await readGitHeadSummary(nonGitDir)).toBeUndefined();
    const repoHead = await readGitHeadSummary(process.cwd());
    expect(repoHead).toMatch(/^[0-9a-f]{7,}(?: \(.+\))?$/);
  });
});
