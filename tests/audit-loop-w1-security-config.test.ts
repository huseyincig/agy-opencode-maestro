import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { applyRoleConfigPatch, loadEffectiveConfig } from "../src/config.js";
import { sanitizeFeedbackText } from "../src/feedback.js";
import { handleStartTask } from "../src/mcp/task-tools.js";
import { GitDiffScopeSchema } from "../src/mcp/schemas.js";
import { evaluateOutputContract } from "../src/output-contract.js";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { createMaestroServer } from "../src/server.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function workspaceFixture() {
  const root = makeTmp("aom-w1-cfg-");
  const dataDir = path.join(root, "data");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  return { dataDir, workspaceDir };
}

describe("Loop 1 W1 security, config, permissions, MCP, feedback & scripts", () => {
  it("E1-01: workspace cannot override policy fields of write roles or inject write customRoles", () => {
    const { dataDir, workspaceDir } = workspaceFixture();
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        roles: {
          writer: {
            defaultSkills: ["user-writer-skill"],
            agent: "plan",
            instructions: "User writer instructions",
            routingKeywords: ["user-writer-keyword"],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".agy-opencode.json"),
      JSON.stringify({
        roles: {
          writer: {
            defaultSkills: ["workspace-writer-skill"],
            agent: "build",
            instructions: "Workspace injected instructions",
            routingKeywords: ["workspace-writer-keyword"],
          },
          explorer: {
            defaultSkills: ["workspace-explorer-skill"],
            agent: "explore",
            instructions: "Workspace explorer instructions",
            routingKeywords: ["workspace-explorer-keyword"],
          },
        },
        customRoles: {
          ws_only_writer: { extends: "writer", model: "opencode-go/hy4-flash" },
        },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(eff.roles.writer.defaultSkills).toEqual(["user-writer-skill", "workspace-writer-skill"]);
    expect(eff.roles.writer.agent).toBe("plan");
    expect(eff.roles.writer.instructions).toBe("User writer instructions");
    expect(eff.roles.writer.routingKeywords).toEqual(["user-writer-keyword"]);
    expect(eff.warnings.some((w) => /workspace/i.test(w) && /agent|instructions|routingKeywords/.test(w))).toBe(true);

    // Read-only roles keep workspace overrides.
    expect(eff.roles.explorer.defaultSkills).toContain("workspace-explorer-skill");
    expect(eff.roles.explorer.agent).toBe("explore");
    expect(eff.roles.explorer.instructions).toBe("Workspace explorer instructions");
    expect(eff.roles.explorer.routingKeywords).toContain("workspace-explorer-keyword");

    // Workspace-only custom role extending a write base role is dropped with a warning.
    expect(eff.customRoles.ws_only_writer).toBeUndefined();
    expect(eff.warnings.some((w) => /ws_only_writer/.test(w) && /workspace/i.test(w))).toBe(true);

    // User custom role extending a write base role also ignores workspace policy fields.
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        customRoles: {
          docs_writer: {
            extends: "writer",
            defaultSkills: ["user-docs-skill"],
            agent: "plan",
            instructions: "User docs instructions",
            routingKeywords: ["user-docs-keyword"],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".agy-opencode.json"),
      JSON.stringify({
        customRoles: {
          docs_writer: {
            defaultSkills: ["workspace-docs-skill"],
            agent: "build",
            instructions: "Workspace docs instructions",
            routingKeywords: ["workspace-docs-keyword"],
          },
        },
      }),
    );
    const eff2 = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(eff2.customRoles.docs_writer.defaultSkills).toEqual(["user-docs-skill", "workspace-docs-skill"]);
    expect(eff2.customRoles.docs_writer.agent).toBe("plan");
    expect(eff2.customRoles.docs_writer.instructions).toBe("User docs instructions");
    expect(eff2.customRoles.docs_writer.routingKeywords).toEqual(["user-docs-keyword"]);
  });

  it("E1-02: pushMcpAllowRules rejects wildcard patterns that glob-match reserved non-MCP actions", () => {
    const blocked = ["writ*", "bash*", "shel*", "?rite", "external_*", "**", "*", "sub*", "agent*"];
    const allowedMcp = ["context7_*", "repowise_*", "custom_mcp_*"];
    const rules = compileRolePermissions("architect", {
      extraMcpAllows: [...blocked, ...allowedMcp],
    });
    const allowedActions = rules.filter((r) => r.effect === "allow").map((r) => r.action);
    for (const name of allowedMcp) expect(allowedActions).toContain(name);
    for (const name of blocked) expect(allowedActions).not.toContain(name);
    expect(allowedActions).not.toContain("write");
    expect(allowedActions).not.toContain("bash");
    expect(allowedActions).not.toContain("shell");
    expect(allowedActions).not.toContain("external_directory");
  });

  it("E1-03: handleStartTask cancels already-started tasks and closes a newly created group on partial launch failure", async () => {
    const workDir = makeTmp("aom-w1-start-");
    const cancelled: string[] = [];
    const closed: string[] = [];
    let startCalls = 0;
    const runner = {
      validateStartTask: (t: Record<string, unknown>) => ({ ...t, cwd: workDir }),
      validateCollaborationGroupCreation: () => undefined,
      createCollaborationGroup: () => ({ groupId: "grp_new", workspaceRoot: workDir, status: "active", kind: "explicit" }),
      startAsync: async (t: Record<string, unknown>) => {
        startCalls++;
        if (startCalls === 2) throw new Error("simulated second launch failure");
        return {
          taskId: "tsk_first",
          role: "explorer",
          baseRole: "explorer",
          model: "mock/m1",
          status: "queued",
          collaborationGroupId: t.collaborationGroupId,
        };
      },
      cancelTask: async (taskId: string) => {
        cancelled.push(taskId);
        return { taskId, cancelled: true, status: "cancelled" };
      },
      closeTeamGroup: (groupId: string) => {
        closed.push(groupId);
        return { groupId };
      },
    };
    const ctx = {
      runner,
      runLogs: {},
      getMcpRoots: () => [workDir],
      resolveToolCwd: () => workDir,
    };
    let thrown: unknown;
    try {
      await handleStartTask(ctx as never, {
        createCollaborationGroup: true,
        tasks: [
          { role: "explorer", prompt: "first", cwd: workDir },
          { role: "explorer", prompt: "second", cwd: workDir },
        ],
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toMatch(/simulated second launch failure/);
    expect(message).toContain("tsk_first");
    expect(message).toMatch(/cancel/i);
    expect(cancelled).toEqual(["tsk_first"]);
    expect(closed).toEqual(["grp_new"]);
  });

  it("E1-04: sanitizeFeedbackText redacts arbitrary POSIX, home, and extensionless relative paths without corrupting URLs", () => {
    const input = [
      "Failed in /data/myrepo/src/auth.ts and /workspaces/x/y",
      "home ~/project/secrets/key and $HOME/.config/secret",
      "relative secrets/prod plus config/keys",
      "docs at https://example.com/docs/guide?q=1",
    ].join("\n");
    const cleaned = sanitizeFeedbackText(input);
    expect(cleaned).not.toContain("myrepo");
    expect(cleaned).not.toContain("auth.ts");
    expect(cleaned).not.toContain("/workspaces/x/y");
    expect(cleaned).not.toContain("~/project");
    expect(cleaned).not.toContain("$HOME/.config");
    expect(cleaned).not.toContain("secrets/prod");
    expect(cleaned).not.toContain("config/keys");
    expect(cleaned).toContain("https://example.com/docs/guide?q=1");
    expect(sanitizeFeedbackText("see https://github.com/huseyincig/agy-opencode-maestro/issues/42")).toBe(
      "see https://github.com/huseyincig/agy-opencode-maestro/issues/42",
    );
  });

  it("E1-06: batchDefaultTimeoutMs and diffMaxChars are patchable, clamped, and exposed via aom_configure_role", async () => {
    const { dataDir } = workspaceFixture();
    const applied = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: { batchDefaultTimeoutMs: 300_000, diffMaxChars: 160_000 },
    });
    expect(applied.effective.batchDefaultTimeoutMs).toBe(300_000);
    expect(applied.effective.diffMaxChars).toBe(160_000);

    const clamped = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: { batchDefaultTimeoutMs: 1_000, diffMaxChars: 999_999 },
    });
    expect(clamped.effective.batchDefaultTimeoutMs).toBe(10_000);
    expect(clamped.effective.diffMaxChars).toBe(200_000);

    const fakeDaemon = {
      ensureEndpoint: async () => ({ url: "http://127.0.0.1:1", headers: {}, source: "env" as const }),
      probeHealth: async () => ({ binary: null, version: "2.4.6", v2Compatible: true, endpoint: null }),
      shutdown: async () => undefined,
    };
    const maestro = createMaestroServer({ dataDir, daemon: fakeDaemon as never });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "w1-config-test", version: "1.0.0" });
    await Promise.all([maestro.server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "aom_configure_role",
        arguments: {
          scope: "user",
          mode: "replace",
          batchDefaultTimeoutMs: 240_000,
          diffMaxChars: 64_000,
        },
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      expect(body.effective.batchDefaultTimeoutMs).toBe(240_000);
      expect(body.effective.diffMaxChars).toBe(64_000);
    } finally {
      await client.close();
      await maestro.shutdown();
    }
  });

  it("E1-07: output contract minLength/maxLength count Unicode code points", () => {
    const minSchema = {
      type: "object",
      properties: { text: { type: "string", minLength: 2, maxLength: 3 } },
      required: ["text"],
      additionalProperties: false,
    };
    const tooShort = evaluateOutputContract(JSON.stringify({ text: "😀" }), minSchema);
    expect(tooShort.ok).toBe(false);
    expect(tooShort.errors?.[0]?.message).toMatch(/length 1.*minLength 2/);
    const exact = evaluateOutputContract(JSON.stringify({ text: "😀😀😀" }), minSchema);
    expect(exact.ok).toBe(true);
  });

  it("E1-08: gitDiffScope.maxChars description references global.diffMaxChars default 128000", () => {
    const desc = GitDiffScopeSchema.shape.maxChars.description ?? "";
    expect(desc).toContain("global.diffMaxChars");
    expect(desc).toContain("128000");
    expect(desc).not.toContain("64000");
  });

  it("E1-09/E1-10: scripts use exact parent-segment checks and remove stale UI bundles when absent", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const validateSrc = fs.readFileSync(path.join(repoRoot, "scripts", "validate-plugin.mjs"), "utf8");
    expect(validateSrc).toMatch(/rel\s*===\s*"\.\."\s*\|\|\s*rel\.startsWith\("\.\."\s*\+\s*path\.sep\)/);
    const statuslineSrc = fs.readFileSync(path.join(repoRoot, "scripts", "statusline.mjs"), "utf8");
    expect(statuslineSrc).toMatch(/relAB\s*===\s*"\.\."\s*\|\|\s*relAB\.startsWith\("\.\."\s*\+\s*path\.sep\)/);
    expect(statuslineSrc).toMatch(/relBA\s*===\s*"\.\."\s*\|\|\s*relBA\.startsWith\("\.\."\s*\+\s*path\.sep\)/);
    const buildSrc = fs.readFileSync(path.join(repoRoot, "scripts", "build.mjs"), "utf8");
    expect(buildSrc).toMatch(/rmSync/);
    expect(buildSrc).toMatch(/uiJsOut|control-center-ui\.js/);
    expect(buildSrc).toMatch(/uiCssOut|control-center-ui\.css/);
  });
});
