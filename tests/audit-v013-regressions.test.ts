import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureUserConfigFile } from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { createMaestroServer } from "../src/mcp/server.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import { OpenCodeClient } from "../src/opencode/client.js";
import { buildRoleInstructions, compileRolePermissions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { createCoderWorktree, removeGitWorktree } from "../src/runner/worktree.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.1.3 operational regressions", () => {
  it("warns on dirty working tree for worktreeBase=head and snapshots safe changes for worktreeBase=working-tree", () => {
    const repo = makeTmp("aom-v013-wt-repo-");
    const dataDir = makeTmp("aom-v013-wt-data-");
    initGitRepo(repo);

    fs.writeFileSync(path.join(repo, "src/a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(repo, "src/new-mod.ts"), "export const b = 3;\n");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=do-not-copy\n");

    const wtHead = createCoderWorktree(repo, dataDir, "tsk_head_1", {
      base: "head",
      writeScope: ["src/a.ts"],
    });
    expect(wtHead.warnings.some((w) => w.includes("overlap writeScope") && w.includes("src/a.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(wtHead.worktreePath, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(fs.existsSync(path.join(wtHead.worktreePath, "src/new-mod.ts"))).toBe(false);
    removeGitWorktree(repo, wtHead.worktreePath);

    const wtDirty = createCoderWorktree(repo, dataDir, "tsk_dirty_1", { base: "working-tree" });
    expect(fs.readFileSync(path.join(wtDirty.worktreePath, "src/a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(fs.readFileSync(path.join(wtDirty.worktreePath, "src/new-mod.ts"), "utf8")).toBe("export const b = 3;\n");
    expect(fs.existsSync(path.join(wtDirty.worktreePath, ".env"))).toBe(false);
    expect(wtDirty.warnings.some((w) => w.includes(".env"))).toBe(true);
    removeGitWorktree(repo, wtDirty.worktreePath);
  });

  it("attributes parallel sibling writer edits without explicit writeScope and prevents false boundary_violation", async () => {
    const workDir = makeTmp("aom-v013-sib-work-");
    fs.mkdirSync(path.join(workDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "docs/configuration.md"), "# updated\n");
    fs.writeFileSync(path.join(workDir, "scripts/check-docs.mjs"), "export const ok = true;\n");

    const now = Date.now();
    const writerTask = {
      taskId: "tsk_writer_1",
      baseRole: "writer",
      cwd: workDir,
      allowedWriteGlobs: ["*.md", "**/*.md"],
      writeScope: undefined,
      confirmedTouchedPaths: new Set<string>(),
      startedAt: now - 100,
      finishedAt: now - 20,
      turnGeneration: 1,
      result: { filesChanged: ["docs/configuration.md"] },
    } as unknown as ManagedTask;

    const coderTask = {
      taskId: "tsk_coder_1",
      baseRole: "coder",
      cwd: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["scripts/check-docs.mjs"],
      confirmedTouchedPaths: new Set(["scripts/check-docs.mjs"]),
      startedAt: now - 110,
      turnGeneration: 1,
    } as unknown as ManagedTask;

    const state = {
      fileLocks: new FileOwnershipLockManager(),
      tasks: new Map([
        [writerTask.taskId, writerTask],
        [coderTask.taskId, coderTask],
      ]),
    } as unknown as RunnerState;

    const client = {
      getSessionDiff: async () => [
        { path: "scripts/check-docs.mjs" },
        { path: "docs/configuration.md" },
      ],
      getSessionContext: async () => {
        throw new Error("archived");
      },
    } as unknown as OpenCodeClient;

    const warnings: string[] = [];
    const audit = await auditSessionFiles(state, {
      client,
      managed: coderTask,
      sessionId: "ses_coder",
      baseRole: "coder",
      execDir: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["scripts/check-docs.mjs"],
      sessionTouchedPaths: ["scripts/check-docs.mjs"],
      turnStartedAtMs: now - 110,
      warnings,
    });
    expect(audit.boundaryViolation).toBe(false);
    expect(audit.filesChanged).toEqual(["scripts/check-docs.mjs"]);

    // Unattributed unauthorized file still fails closed.
    const badClient = {
      ...client,
      getSessionDiff: async () => [{ path: "scripts/check-docs.mjs" }, { path: "src/unauthorized.ts" }],
    } as unknown as OpenCodeClient;
    const badAudit = await auditSessionFiles(state, {
      client: badClient,
      managed: coderTask,
      sessionId: "ses_coder",
      baseRole: "coder",
      execDir: workDir,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["scripts/check-docs.mjs"],
      sessionTouchedPaths: ["scripts/check-docs.mjs"],
      turnStartedAtMs: now - 110,
      warnings: [],
    });
    expect(badAudit.boundaryViolation).toBe(true);
  });

  it("auto-targets native build primary agent for write roles when unset, without affecting read-only roles", async () => {
    const dataDir = makeTmp("aom-v013-agent-data-");
    const workDir = makeTmp("aom-v013-agent-work-");
    const seenAgents: Array<{ role?: string; agent?: string }> = [];

    const client = {
      listAgents: async () => [
        { id: "custom-orch", name: "custom-orch", mode: "primary" },
        { id: "build", name: "build", mode: "primary" },
      ],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "opencode-go/hy4-flash", providerID: "opencode-go", modelID: "hy4-flash", name: "HY4", isFree: false, supportsTools: true, variants: ["high"] },
        { id: "opencode-go/muse-ember-1.1", providerID: "opencode-go", modelID: "muse-ember-1.1", name: "Muse Ember", isFree: false, supportsTools: true, variants: ["medium", "high", "max"] },
      ],
      getDefaultModel: async () => null,
      createSession: async (opts: { agent?: string; metadata?: { role?: string } }) => {
        seenAgents.push({ role: opts.metadata?.role, agent: opts.agent });
        return { id: `ses_${seenAgents.length}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async () => ({ id: "m1" }),
      waitSession: async () => undefined,
      getSessionContext: async () => [
        { info: { id: "a1", role: "assistant", tokens: { input: 10, output: 10 } }, parts: [{ type: "text", text: "Done." }] },
      ],
      getSessionDiff: async () => [],
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => {},
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    await runner.runSync({ role: "writer", prompt: "Update README", cwd: workDir }, { mcpRoots: [workDir] });
    await runner.runSync({ role: "explorer", prompt: "Inspect repo", cwd: workDir }, { mcpRoots: [workDir] });

    expect(seenAgents).toEqual([
      { role: "writer", agent: "build" },
      { role: "explorer", agent: undefined },
    ]);
  });

  it("emits both shell and bash allowlist rules, includes modern test/lint commands, and states allowlist in instructions", () => {
    const coderRules = compileRolePermissions("coder", {});
    for (const pat of ["node --test*", "oxlint*", "npx oxlint*", "eslint*", "biome*", "npm run check*"]) {
      expect(coderRules.some((r) => r.action === "shell" && r.resource === pat && r.effect === "allow")).toBe(true);
      expect(coderRules.some((r) => r.action === "bash" && r.resource === pat && r.effect === "allow")).toBe(true);
    }

    const withShell = buildRoleInstructions("coder", {
      outputFormat: "structured",
      allowedShellPatterns: ["node --test*", "oxlint*"],
    });
    expect(withShell).toContain("use read/glob/grep for file inspection");
    expect(withShell).toContain("node --test*, oxlint*");

    const noShell = buildRoleInstructions("coder", { outputFormat: "structured", allowedShellPatterns: [] });
    expect(noShell).toContain("Shell execution is disabled");
  });

  it("preserves full nested file paths in --stat and lists omitted patch bodies on truncated gitDiffScope", () => {
    const repo = makeTmp("aom-v013-diff-repo-");
    initGitRepo(repo);
    const deepRel = "src/z-adapters/setup/very-long-subdirectory-name/metrics.ts";
    fs.mkdirSync(path.dirname(path.join(repo, deepRel)), { recursive: true });
    fs.writeFileSync(path.join(repo, deepRel), "export const m = 1;\n");
    fs.writeFileSync(path.join(repo, "src/large-alpha.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "add files"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "src/large-alpha.ts"), Array.from({ length: 260 }, (_, i) => `export const line_${i} = "${"x".repeat(40)}";`).join("\n") + "\n");
    fs.writeFileSync(path.join(repo, deepRel), "export const m = 2;\n");

    const captured = captureReviewerGitDiff(repo, { mode: "working-tree", maxChars: 4000 });
    expect(captured.warning).toContain("truncated at 4000 chars");
    expect(captured.fenced).toContain(deepRel);
    expect(captured.fenced).toContain("Omitted patch bodies");
    expect(captured.fenced.slice(captured.fenced.indexOf("Omitted patch bodies"))).toContain(deepRel);
  });

  it("retries cold-start empty model catalog in aom_doctor and reports custom primary agent auto-build guidance", async () => {
    const dataDir = makeTmp("aom-v013-doc-data-");
    const workDir = makeTmp("aom-v013-doc-work-");
    let modelCalls = 0;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/info") {
        res.end(JSON.stringify({ version: "2.5.0" }));
      } else if (url.pathname === "/api/agent") {
        res.end(JSON.stringify({
          data: [
            { id: "custom-orch", name: "custom-orch", mode: "primary" },
            { id: "build", name: "build", mode: "primary" },
          ],
        }));
      } else if (url.pathname === "/api/model") {
        modelCalls++;
        const models = modelCalls === 1
          ? []
          : [
              { id: "beam-contributor", providerID: "opencode-go", name: "Beam", capabilities: { tools: true }, variants: { high: {}, xhigh: {}, max: {} } },
              { id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DS", capabilities: { tools: true }, variants: { low: {}, high: {}, max: {} } },
              { id: "muse-spark-1.3-contributor", providerID: "opencode-go", name: "Muse", capabilities: { tools: true }, variants: { medium: {}, high: {}, xhigh: {} } },
              { id: "hy4-flash", providerID: "opencode-go", name: "HY4", capabilities: { tools: true }, variants: { none: {}, high: {} } },
              { id: "mimo-v2.6-flash", providerID: "opencode-go", name: "MiMo", capabilities: { tools: true }, variants: {} },
            ];
        res.end(JSON.stringify({ data: models }));
      } else {
        res.end(JSON.stringify({ data: [] }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ocClient = new OpenCodeClient({ baseUrl, headers: {} });
    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: baseUrl, headers: {}, source: "env" as const }),
      probeHealth: async () => ({
        binary: null,
        version: "2.5.0",
        v2Compatible: true,
        endpoint: { url: baseUrl, headers: {}, source: "env" as const },
      }),
      shutdown: async () => {},
    };
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    rawCfg.global.allowedExternalRoots = [workDir];
    fs.writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
    const maestro = createMaestroServer({ dataDir, daemon: fakeDaemon as never, client: ocClient });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([maestro.server.connect(sT), mcpClient.connect(cT)]);
    try {
      const out = await mcpClient.callTool({ name: "aom_doctor", arguments: { cwd: workDir } });
      const body = JSON.parse((out.content as Array<{ text: string }>)[0].text);
      expect(modelCalls).toBe(2);
      expect(body.serviceHealthy).toBe(true);
      expect(body.modelCount).toBe(5);
      expect(body.configWarnings.some((w: string) => w.includes("custom-orch") && w.includes('native "build"'))).toBe(true);
    } finally {
      await mcpClient.close();
      await maestro.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
