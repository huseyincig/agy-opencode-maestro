import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readonlyGitEnv } from "../src/git-env.js";
import { TaskPayloadFields } from "../src/mcp/schemas.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import type { OpenCodeDaemonManager } from "../src/opencode/daemon.js";
import { classifyEffort } from "../src/router.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import { createMaestroServer } from "../src/server.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const ok = true;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P01 security, compatibility, and schema cleanup", () => {
  it("classifies OpenCode v2.5+ built-in agents by canonical id (no false custom-agent warnings)", async () => {
    const dataDir = makeTmp("aom-p01-doc-data-");
    const workDir = makeTmp("aom-p01-doc-work-");

    const buildAgents = [
      { id: "build", name: "Build", mode: "primary" },
      { id: "plan", name: "Plan", mode: "primary" },
      { id: "compaction", name: "Compaction", mode: "primary" },
      { id: "title", name: "Title", mode: "primary" },
      { id: "summary", name: "Summary", mode: "primary" },
      { id: "general", name: "General", mode: "subagent" },
      { id: "explore", name: "Explore", mode: "subagent" },
    ];
    let currentAgents = buildAgents;

    const fakeClient = {
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "opencode-go/beam-contributor", providerID: "opencode-go", modelID: "beam-contributor", name: "Beam", isFree: false, supportsTools: true, variants: ["high", "xhigh", "max"] },
        { id: "opencode-go/deepseek-v4.1-flash", providerID: "opencode-go", modelID: "deepseek-v4.1-flash", name: "DeepSeek", isFree: false, supportsTools: true, variants: ["low", "high", "max"] },
        { id: "opencode-go/muse-spark-1.3-contributor", providerID: "opencode-go", modelID: "muse-spark-1.3-contributor", name: "Muse", isFree: false, supportsTools: true, variants: ["medium", "high", "xhigh"] },
        { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", name: "HY4", isFree: false, supportsTools: true, variants: ["none", "high"] },
        { id: "opencode-go/mimo-v2.6-flash", providerID: "opencode-go", modelID: "mimo-v2.6-flash", name: "MiMo", isFree: false, supportsTools: true, variants: [] },
      ],
      listAgents: async () => currentAgents,
      listActiveSessions: async () => [],
      listCredentials: async () => [],
      listSkills: async () => [],
      getDefaultModel: async () => null,
      close: () => undefined,
    } as unknown as OpenCodeClient;

    const fakeDaemon = {
      orphanWarnings: [],
      probeHealth: async () => ({
        ok: true,
        v2Compatible: true,
        binary: "/usr/bin/opencode",
        version: "2.5.1",
        endpoint: { url: "http://127.0.0.1:49999", headers: {}, source: "service" as const },
      }),
      ensureEndpoint: async () => ({ url: "http://127.0.0.1:49999", headers: {}, source: "service" as const }),
      shutdown: async () => undefined,
    } as unknown as OpenCodeDaemonManager;

    const { server, shutdown } = createMaestroServer({ dataDir, daemon: fakeDaemon, client: fakeClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p01-test", version: "1.0.0" }, { capabilities: { roots: {} } });
    client.setRequestHandler(
      (await import("@modelcontextprotocol/sdk/types.js")).ListRootsRequestSchema,
      async () => ({ roots: [{ uri: `file://${workDir}`, name: "work" }] }),
    );
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const stockRes = await client.callTool({ name: "aom_doctor", arguments: { cwd: workDir } });
      const stockBody = JSON.parse((stockRes.content as Array<{ text: string }>)[0]!.text);
      expect(stockBody.ok).toBe(true);
      expect(
        stockBody.configWarnings.some((w: string) => /Custom primary OpenCode agent/i.test(w)),
      ).toBe(false);

      // Canonical id must take precedence over display name (a custom agent named "Build" is still custom)
      currentAgents = [
        ...buildAgents,
        { id: "custom-lead", name: "Build", mode: "primary" },
      ];
      const customRes = await client.callTool({ name: "aom_doctor", arguments: { cwd: workDir } });
      const customBody = JSON.parse((customRes.content as Array<{ text: string }>)[0]!.text);
      expect(
        customBody.configWarnings.some((w: string) => /Custom primary OpenCode agent/i.test(w)),
      ).toBe(true);
    } finally {
      await client.close();
      await shutdown();
    }
  });

  it("keeps well-structured routine prompts at balanced effort instead of auto-escalating on length/bullets", () => {
    const routinePrompt = [
      "Update the button label and add a focused unit test for the settings form:",
      "- Rename the submit button text from Save to Save changes in the settings panel.",
      "- Keep the existing keyboard shortcut behavior intact.",
      "- Add a unit test verifying the updated button label renders cleanly.",
      "- Ensure no unrelated components or CSS classes are modified.",
      "- Return the exact changed file paths and the test output summary.",
      "Additional context: this is a routine wording polish requested by the user and does not change any persistence contract, schema, or backend endpoint; keep all existing event handlers and accessibility attributes untouched across desktop and mobile layouts.",
    ].join("\n");
    expect(routinePrompt.length).toBeGreaterThan(600);
    expect(classifyEffort({ prompt: routinePrompt, resolvedRole: "coder" }).effort).toBe("balanced");

    // Genuine deep signals must still select deep
    expect(classifyEffort({ prompt: "Investigate race condition and deadlock risk", resolvedRole: "architect" }).effort).toBe("deep");
    expect(classifyEffort({ prompt: "Review diff", resolvedRole: "architect", gitDiffScope: { mode: "working-tree" } }).effort).toBe("deep");
  });

  it("derives aom_start_task single-task schema directly from TaskPayloadFields with zero missing keys", async () => {
    const dataDir = makeTmp("aom-p01-schema-");
    const { server, shutdown } = createMaestroServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p01-schema", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      const startTool = listed.tools.find((t) => t.name === "aom_start_task");
      expect(startTool).toBeDefined();
      const props = Object.keys((startTool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const key of Object.keys(TaskPayloadFields)) {
        expect(props).toContain(key);
      }
      // Verify descriptions match TaskPayloadFields (not bare un-described duplicates)
      const worktreeBaseProp = ((startTool!.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {}).worktreeBase;
      expect(worktreeBaseProp?.description).toContain("working-tree");
    } finally {
      await client.close();
      await shutdown();
    }
  });

  it("redacts inline secrets in reviewer git diffs while preserving [REDACTED] markers for sentinel visibility", () => {
    const repo = makeTmp("aom-p01-diff-");
    initGitRepo(repo);
    const fakeOpenAiKey = `sk-${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`;
    const fakeGhToken = `ghp_${"1234567890abcdef1234567890abcdef1234"}`;
    fs.writeFileSync(
      path.join(repo, "src", "app.ts"),
      `export const ok = true;\nexport const leakedA = "${fakeOpenAiKey}";\nexport const leakedB = "${fakeGhToken}";\n`,
      "utf8",
    );
    const res = captureReviewerGitDiff(repo, { mode: "working-tree" });
    expect(res.fenced).not.toContain(fakeOpenAiKey);
    expect(res.fenced).not.toContain(fakeGhToken);
    expect(res.fenced).toContain("[REDACTED]");
    expect(res.fenced).toContain("leakedA");
  });

  it("detects leaked absolute home paths across POSIX and Windows formats in validate-plugin.mjs", () => {
    const scriptText = fs.readFileSync(path.resolve("scripts/validate-plugin.mjs"), "utf8");
    const match = scriptText.match(/const leakedPathRe\s*=\s*(\/.+\/[gimsuy]*);/);
    expect(match).not.toBeNull();
    // eslint-disable-next-line no-eval
    const re: RegExp = eval(match![1]!);
    const linuxRoot = `"/${"root"}/project/file.ts"`;
    const macUsers = ` /${"Users"}/alice/repo`;
    const winUsers = `C:\\${"Users"}\\bob\\repo`;
    const legacyVar = `\${${"CLAUDE_PLUGIN_ROOT"}}/dist/server.mjs`;
    expect(re.test(linuxRoot)).toBe(true);
    expect(re.test(macUsers)).toBe(true);
    expect(re.test(winUsers)).toBe(true);
    expect(re.test(legacyVar)).toBe(true);
    expect(re.test("~/.gemini/config/plugins/agy-opencode-maestro")).toBe(false);
    expect(re.test("src/api/users/index.ts")).toBe(false);
  });

  it("sets GIT_OPTIONAL_LOCKS=0 without mutating process.env", () => {
    const prev = process.env.GIT_OPTIONAL_LOCKS;
    const env = readonlyGitEnv({ PATH: "/usr/bin" });
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.PATH).toBe("/usr/bin");
    expect(process.env.GIT_OPTIONAL_LOCKS).toBe(prev);
  });
});
