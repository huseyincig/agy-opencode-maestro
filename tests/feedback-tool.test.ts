import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  buildFeedbackDraft,
  computeFeedbackDraftHash,
  FEEDBACK_REPOSITORY,
  sanitizeFeedbackText,
  submitFeedbackDraft,
} from "../src/feedback.js";
import { createMaestroServer } from "../src/mcp/server.js";
import { RunLogStore } from "../src/run-log.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function seedSampleRuns(dataDir: string): RunLogStore {
  const store = new RunLogStore(dataDir);
  const now = Date.now();

  store.saveTaskRecord({
    taskId: "tsk_fb_1",
    role: "coder",
    baseRole: "coder",
    cwd: "/opt/acme-private-corp/secret-billing",
    status: "timed_out",
    modelUsed: "opencode-go/deepseek-v4.1-flash#high",
    startedAt: now - 300_000,
    finishedAt: now - 10_000,
    durationMs: 290_000,
    toolCount: 26,
    tokens: { input: 50_000, output: 4_000, reasoning: 15_000, cacheRead: 950_000, cacheWrite: 0, total: 1_019_000 },
    costUsd: 0,
    filesChanged: ["apps/billing/invoice-engine.mjs"],
    summaryExcerpt: "Partial refactor in apps/billing/invoice-engine.mjs",
    logPath: store.getLogPath("tsk_fb_1"),
    warnings: [
      'Skill "acme-internal-billing-rules" was truncated to 16000 chars.',
      'Requested skill "verification-before-completion" was not found in project, global, or OpenCode skill catalogs.',
    ],
    error: "Task timed out after 120000ms of execution (phase=running, reasoningChars=2059, outputChars=0, tools=26)",
    structured: { verification: { ok: false, failingTests: [], verifiedByToolEvents: false, verificationEvidence: "none" } },
  });
  store.append("tsk_fb_1", {
    ts: new Date(now - 200_000).toISOString(),
    type: "permission.rejected",
    summary: "Auto-rejected interactive permission request req_1",
  });

  store.saveTaskRecord({
    taskId: "tsk_fb_2",
    role: "coder",
    baseRole: "coder",
    cwd: "/opt/acme-private-corp/secret-billing",
    status: "failed",
    modelUsed: "opencode-go/deepseek-v4.1-flash#high",
    startedAt: now - 250_000,
    finishedAt: now - 5_000,
    durationMs: 245_000,
    toolCount: 12,
    tokens: { input: 20_000, output: 2_000, reasoning: 5_000, cacheRead: 480_000, cacheWrite: 0, total: 507_000 },
    costUsd: 0,
    filesChanged: ["apps/billing/payroll.mjs"],
    summaryExcerpt: "Failed on boundary audit",
    logPath: store.getLogPath("tsk_fb_2"),
    error: "Boundary violation: worker modified /opt/acme-private-corp/secret-billing/apps/billing/payroll.mjs using token sk-ant-api03-1234567890abcdef1234567890",
    warnings: [
      'BOUNDARY VIOLATION: coder modified disallowed path "apps/billing/payroll.mjs"',
    ],
  });

  return store;
}

describe("aom_feedback tool (project-agnostic drafting & approval-gated submission)", () => {
  it("sanitizes absolute paths, relative file paths, secrets, and workspace names from feedback text", () => {
    const raw =
      "Failed in /opt/acme-private-corp/secret-billing/apps/billing/payroll.mjs and src/private/auth.ts with key sk-ant-api03-1234567890abcdef1234567890 and ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    const cleaned = sanitizeFeedbackText(raw);
    expect(cleaned).not.toContain("acme-private-corp");
    expect(cleaned).not.toContain("secret-billing");
    expect(cleaned).not.toContain("payroll.mjs");
    expect(cleaned).not.toContain("src/private/auth.ts");
    expect(cleaned).not.toContain("sk-ant-api03");
    expect(cleaned).not.toContain("ghp_abcdef");
  });

  it("compiles a sanitized project-agnostic issue draft from RunLogStore anomalies with deterministic draftHash", () => {
    const dataDir = makeTmp("aom-fb-draft-");
    const store = seedSampleRuns(dataDir);

    const draft = buildFeedbackDraft({
      runLogs: store,
      opencodeVersion: "2.5.0",
      limit: 20,
      userNotes: "Observed repeated timeout during refactor in /opt/acme-private-corp/secret-billing",
    });

    expect(draft.mode).toBe("draft");
    expect(draft.repository).toBe(FEEDBACK_REPOSITORY);
    expect(draft.hasFindings).toBe(true);
    expect(draft.summary.analyzedTasks).toBe(2);
    expect(draft.summary.anomalies.timeouts).toBe(1);
    expect(draft.summary.anomalies.boundaryViolations).toBe(1);
    expect(draft.summary.anomalies.permissionRejections).toBe(1);
    expect(draft.summary.anomalies.skillTruncations).toBe(1);
    expect(draft.summary.anomalies.missingSkills).toBe(1);
    expect(draft.summary.anomalies.verificationGaps).toBe(1);
    expect(draft.draftHash).toBe(computeFeedbackDraftHash(draft.title, draft.labels, draft.body));
    expect(draft.prefilledIssueUrl).toContain(`https://github.com/${FEEDBACK_REPOSITORY}/issues/new?`);

    // Must never leak private repo names, file paths, skill names, or secrets.
    const serialized = `${draft.title}\n${draft.body}\n${draft.prefilledIssueUrl}`;
    expect(serialized).not.toContain("acme-private-corp");
    expect(serialized).not.toContain("secret-billing");
    expect(serialized).not.toContain("payroll.mjs");
    expect(serialized).not.toContain("invoice-engine");
    expect(serialized).not.toContain("acme-internal-billing-rules");
    expect(serialized).not.toContain("sk-ant-api03");
  });

  it("refuses submission without explicit confirmSubmit=true or matching draftHash", async () => {
    const title = "AOM feedback: timeout and boundary_violation anomalies";
    const labels = ["feedback", "bug"];
    const body = "## Environment\n- AOM: 0.2.0\n\n## Summary\n- 1 timeout observed.";
    const hash = computeFeedbackDraftHash(title, labels, body);

    await expect(
      submitFeedbackDraft({ confirmSubmit: false, draftHash: hash, title, labels, body }),
    ).rejects.toThrow(/explicit user approval|confirmSubmit/i);

    await expect(
      submitFeedbackDraft({ confirmSubmit: true, draftHash: "deadbeef00000000", title, labels, body }),
    ).rejects.toThrow(/draftHash/i);

    await expect(
      submitFeedbackDraft({ confirmSubmit: true, draftHash: hash, title, labels, body: `${body}\nTampered` }),
    ).rejects.toThrow(/draftHash/i);
  });

  it("submits via gh CLI when available and falls back to prefilled GitHub URL when gh is unavailable", async () => {
    const title = "AOM feedback: timeout anomaly";
    const labels = ["feedback", "bug"];
    const body = "## Environment\n- AOM: 0.2.0\n\n## Summary\n- 1 timeout observed.";
    const hash = computeFeedbackDraftHash(title, labels, body);

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ok = await submitFeedbackDraft(
      { confirmSubmit: true, draftHash: hash, title, labels, body },
      {
        execGh: async (args) => {
          calls.push({ cmd: "gh", args });
          return "https://github.com/huseyincig/agy-opencode-maestro/issues/42\n";
        },
      },
    );
    expect(ok.submitted).toBe(true);
    expect(ok.method).toBe("gh_cli");
    expect(ok.issueUrl).toBe("https://github.com/huseyincig/agy-opencode-maestro/issues/42");
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("--repo");
    expect(calls[0].args).toContain(FEEDBACK_REPOSITORY);

    const fallback = await submitFeedbackDraft(
      { confirmSubmit: true, draftHash: hash, title, labels, body },
      {
        execGh: async () => {
          throw new Error("gh: command not found");
        },
      },
    );
    expect(fallback.submitted).toBe(false);
    expect(fallback.method).toBe("prefilled_url");
    expect(fallback.prefilledIssueUrl).toContain(`https://github.com/${FEEDBACK_REPOSITORY}/issues/new?`);
  });

  it("registers aom_feedback on the MCP server and supports draft + fail-closed submit end-to-end", async () => {
    const dataDir = makeTmp("aom-fb-mcp-data-");
    seedSampleRuns(dataDir);
    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: "http://127.0.0.1:1", headers: {}, source: "env" as const }),
      probeHealth: async () => ({ binary: null, version: "2.5.0", v2Compatible: true, endpoint: null }),
      shutdown: async () => {},
    };
    const maestro = createMaestroServer({ dataDir, daemon: fakeDaemon as never });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "fb-test", version: "1.0.0" });
    await Promise.all([maestro.server.connect(sT), client.connect(cT)]);

    try {
      const listed = await client.listTools();
      expect(listed.tools.some((t) => t.name === "aom_feedback")).toBe(true);

      const draftOut = await client.callTool({ name: "aom_feedback", arguments: { action: "draft", limit: 10 } });
      expect(draftOut.isError).toBeFalsy();
      const draft = JSON.parse((draftOut.content as Array<{ text: string }>)[0].text);
      expect(draft.mode).toBe("draft");
      expect(draft.hasFindings).toBe(true);
      expect(draft.draftHash).toMatch(/^[0-9a-f]{16}$/);

      // Submit without confirmSubmit=true must fail closed.
      const denied = await client.callTool({
        name: "aom_feedback",
        arguments: {
          action: "submit",
          confirmSubmit: false,
          draftHash: draft.draftHash,
          title: draft.title,
          body: draft.body,
          labels: draft.labels,
        },
      });
      expect(denied.isError).toBe(true);
    } finally {
      await client.close();
      await maestro.shutdown();
    }
  });
});
