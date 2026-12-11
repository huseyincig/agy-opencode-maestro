import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFeedbackDraft } from "../src/feedback.js";
import { shapeMultiWaitResults } from "../src/mcp/task-tools.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { OpenCodeGoQuotaRotator, type OpenCodeCredentialEntry } from "../src/opencode/go-quota.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-p05-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P05 F-10C: water-filling fair multi-task aom_wait_tasks summary budget", () => {
  it("preserves short summaries completely while fairly capping oversized summaries when total exceeds 48k", () => {
    const shortText = "Short clean summary (200 chars).".repeat(5);
    const hugeA = "A".repeat(40_000);
    const hugeB = "B".repeat(40_000);

    const shaped = shapeMultiWaitResults(
      [
        { taskId: "t1", summary: shortText },
        { taskId: "t2", summary: hugeA },
        { taskId: "t3", summary: hugeB },
      ],
      "full",
    );

    // Short task keeps 100% of its summary untouched.
    expect(shaped[0].summary).toBe(shortText);
    expect(shaped[0].summaryTruncatedForWait).toBeUndefined();

    // Oversized tasks are fairly split and clearly annotated with original length.
    expect(shaped[1].summaryTruncatedForWait).toBe(true);
    expect(shaped[1].summaryChars).toBe(40_000);
    expect(shaped[2].summaryTruncatedForWait).toBe(true);
    expect(shaped[2].summaryChars).toBe(40_000);
    expect(shaped[1].summary.length).toBeLessThan(26_000);
    expect(shaped[2].summary.length).toBeLessThan(26_000);

    // Single-task wait in full mode is untouched even if large.
    const single = shapeMultiWaitResults([{ taskId: "t_single", summary: "S".repeat(55_000) }], "full");
    expect(single[0].summary.length).toBe(55_000);
    expect(single[0].summaryTruncatedForWait).toBeUndefined();
  });
});

describe("P05 F-10A + F-13A: event-driven progress, persisted telemetry, and feedback cacheWrite", () => {
  it("persists actualModelUsed, queueMs, executionMs, permissionRejectionCount and reports cacheWrite in aom_feedback", async () => {
    const dataDir = makeTmpDir();
    const cwd = makeTmpDir();
    const listeners = new Set<(ev: { type: string; properties?: Record<string, unknown> }) => void>();
    const progressEvents: string[] = [];

    const modelsList: ModelInfo[] = [
      {
        id: "opencode-go/beam-contributor",
        providerID: "opencode-go",
        modelID: "beam-contributor",
        name: "Beam",
        isFree: false,
        supportsTools: true,
        variants: ["high", "xhigh", "max"],
      },
    ];

    const client = {
      listModels: vi.fn(async () => modelsList),
      getDefaultModel: vi.fn(async () => null),
      listAgents: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      createSession: vi.fn(async () => ({ id: "ses_p05_1" })),
      putSessionInstruction: vi.fn(async () => undefined),
      promptSession: vi.fn(async () => {
        for (const fn of listeners) {
          fn({ type: "permission.asked", properties: { sessionID: "ses_p05_1", id: "perm_1" } });
          fn({ type: "permission.asked", properties: { sessionID: "ses_p05_1", id: "perm_2" } });
          fn({ type: "message.part.delta", properties: { sessionID: "ses_p05_1", delta: "hello" } });
        }
      }),
      replyPermission: vi.fn(async () => undefined),
      waitSession: vi.fn(async () => undefined),
      listActiveSessions: vi.fn(async () => []),
      getSessionContext: vi.fn(async () => [
        {
          role: "assistant",
          id: "msg_p05_1",
          providerID: "opencode-go",
          modelID: "beam-contributor",
          variant: "xhigh",
          tokens: { input: 500, output: 100, cache: { read: 4500, write: 1200 } },
          content: [{ type: "text", text: "Done." }],
        },
      ]),
      getSessionDiff: vi.fn(async () => []),
      updateSession: vi.fn(async () => undefined),
      interruptSession: vi.fn(async () => ({ interrupted: true })),
      subscribeEvents: vi.fn((fn: (ev: { type: string; properties?: Record<string, unknown> }) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      }),
      waitEventStreamReady: vi.fn(async () => true),
      close: vi.fn(),
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: () => Promise.resolve(client), cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({
      dataDir,
      getClient: () => Promise.resolve(client),
      models,
      cooldowns,
      runLogs,
    });

    const unsub = runner.subscribeProgress((taskId) => progressEvents.push(taskId));
    const res = await runner.runSync({ role: "explorer", prompt: "Inspect", cwd }, { mcpRoots: [cwd] });
    unsub();

    expect(res.status).toBe("completed");
    expect(progressEvents).toContain(res.taskId);

    // Check persisted telemetry fields on disk!
    const persisted = runLogs.getTaskRecord(res.taskId);
    expect(persisted?.actualModelUsed).toBe("opencode-go/beam-contributor#xhigh");
    expect(typeof persisted?.queueMs).toBe("number");
    expect(typeof persisted?.executionMs).toBe("number");
    expect(persisted?.permissionRejectionCount).toBe(2);

    // Feedback draft uses persisted permissionRejectionCount and reports cacheWriteTokens!
    const draft = buildFeedbackDraft({ runLogs });
    expect(draft.summary.anomalies.permissionRejections).toBe(2);
    expect(draft.summary.cacheWriteTokens).toBe(1200);
    expect(draft.body).toMatch(/cache write:\s*1,200/i);
  });
});

describe("P05 F-13B: Go quota active-credential re-check & cross-process rotation guard", () => {
  it("skips activateCredential and returns alreadyRotated when active credential changed during async usage probe", async () => {
    const dataDir = makeTmpDir();
    let listCall = 0;
    const credsInitial: OpenCodeCredentialEntry[] = [
      { id: "cred_1", integrationID: "opencode", label: "Acct 1", active: true, value: { apiKey: "key-1" } },
      { id: "cred_2", integrationID: "opencode", label: "Acct 2", active: false, value: { apiKey: "key-2" } },
      { id: "cred_3", integrationID: "opencode", label: "Acct 3", active: false, value: { apiKey: "key-3" } },
    ];
    const credsAfterOtherProcessRotated: OpenCodeCredentialEntry[] = [
      { id: "cred_1", integrationID: "opencode", label: "Acct 1", active: false, value: { apiKey: "key-1" } },
      { id: "cred_2", integrationID: "opencode", label: "Acct 2", active: true, value: { apiKey: "key-2" } },
      { id: "cred_3", integrationID: "opencode", label: "Acct 3", active: false, value: { apiKey: "key-3" } },
    ];

    const activateSpy = vi.fn(async () => undefined);
    const client = {
      listCredentials: vi.fn(async () => {
        listCall++;
        return listCall === 1 ? credsInitial : credsAfterOtherProcessRotated;
      }),
      activateCredential: activateSpy,
    };

    const rotator = new OpenCodeGoQuotaRotator({
      dataDir,
      fetchUsage: async (apiKey) => {
        if (apiKey === "key-1") {
          return {
            rolling: { status: "rate-limited", percent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            weekly: { status: "ok", percent: 50, resetsAt: null },
            monthly: { status: "ok", percent: 50, resetsAt: null },
          };
        }
        return {
          rolling: { status: "ok", percent: 10, resetsAt: null },
          weekly: { status: "ok", percent: 10, resetsAt: null },
          monthly: { status: "ok", percent: 10, resetsAt: null },
        };
      },
    });

    const decision = await rotator.handleRateLimitError(
      client,
      new Error("HTTP 429 provider.go-limit exceeded"),
    );

    expect(decision.action).toBe("retry_same_model");
    expect(decision.alreadyRotated).toBe(true);
    expect(decision.toLabel).toBe("Acct 2");
    expect(activateSpy).not.toHaveBeenCalled();
  });
});
