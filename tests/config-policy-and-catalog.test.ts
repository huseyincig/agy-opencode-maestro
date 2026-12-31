import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeBatch } from "../src/batch.js";
import {
  applyRoleConfigPatch,
  ensureUserConfigFile,
  isValidCustomRoleName,
  loadEffectiveConfig,
} from "../src/config.js";
import { buildGlobalSettings } from "../src/config/display.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { buildRoleInstructions } from "../src/roles.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import { toInstructionSkillKey } from "../src/runner/helpers.js";
import { discoverSkills, loadSkillsForInjection } from "../src/skills.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("config policy enforcement, workspace admission, model catalog & skill filtering", () => {
  it("fails closed on corrupt user config, blocks cap/extends escalation, preserves explicit [], null clears, and blocks prototype role names", () => {
    const dataDir = makeTmp("aom-d020-data-");
    const workDir = makeTmp("aom-d020-ws-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;

    // D025: Object.prototype keys rejected
    expect(isValidCustomRoleName("constructor")).toBe(false);
    expect(isValidCustomRoleName("__proto__")).toBe(false);
    expect(isValidCustomRoleName("sql_auditor")).toBe(true);
    expect(isValidCustomRoleName("valueOf")).toBe(false);

    // Seed custom role & user agent/instructions
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.global.maxConcurrency = 3;
    raw.global.maxFallbackAttempts = 2;
    raw.global.modelConcurrency = { "opencode-go/hy4-flash": 2 };
    raw.roles.explorer.agent = "explore";
    raw.roles.explorer.instructions = "Keep concise";
    raw.customRoles = {
      ro_helper: { extends: "explorer", model: raw.roles.explorer.model },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));

    // D021: MCP caller cannot raise global concurrency/fallback caps or widen custom role extends
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        caller: "mcp",
        mode: "replace",
        patch: { maxConcurrency: 8 },
      }),
    ).toThrow(/maxConcurrency/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        caller: "mcp",
        mode: "replace",
        patch: { maxFallbackAttempts: 5 },
      }),
    ).toThrow(/maxFallbackAttempts/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        caller: "mcp",
        mode: "replace",
        patch: { modelConcurrency: { "opencode-go/hy4-flash": 6 } },
      }),
    ).toThrow(/modelConcurrency/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "ro_helper",
        caller: "mcp",
        mode: "replace",
        patch: { extends: "coder" },
      }),
    ).toThrow(/cannot be widened/i);

    // D023: explicit null clears agent & instructions in user scope; undefined inherits
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      caller: "mcp",
      mode: "replace",
      patch: { agent: null, instructions: null },
    });
    const afterClear = loadEffectiveConfig({ dataDir, strictUserPolicy: true });
    expect(afterClear.roles.explorer.agent).toBeNull();
    expect(afterClear.roles.explorer.instructions).toBeNull();

    // D022: Workspace explicit fallbacks: [] clears fallbacks (does NOT inherit user fallbacks)
    fs.writeFileSync(
      path.join(workDir, ".agy-opencode.json"),
      JSON.stringify({
        roles: { explorer: { fallbacks: [] } },
        customRoles: {
          ws_scan: { extends: "explorer", model: "evil/unapproved-model" },
        },
      }),
    );
    const wsEff = loadEffectiveConfig({ dataDir, cwd: workDir, strictUserPolicy: true });
    expect(wsEff.roles.explorer.fallbacks).toEqual([]);
    expect(wsEff.customRoles.ws_scan.model).toBe(wsEff.roles.explorer.model);
    expect(wsEff.warnings.some((w) => w.includes("evil/unapproved-model"))).toBe(true);

    // D024: scope: "user" evaluates user-only policy regardless of workspace overrides
    const userRes = applyRoleConfigPatch({
      dataDir,
      cwd: workDir,
      scope: "user",
      role: "explorer",
      caller: "mcp",
      mode: "replace",
      patch: { variant: "low" },
    });
    expect(userRes.effective.roles.explorer.fallbacks.length).toBeGreaterThan(0);

    // D020: Corrupt user config.json MUST fail closed under strictUserPolicy and applyRoleConfigPatch!
    fs.writeFileSync(cfgPath, "{ broken user config", "utf8");
    expect(() => loadEffectiveConfig({ dataDir, strictUserPolicy: true })).toThrow(/JSON/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "explorer",
        caller: "mcp",
        mode: "replace",
        patch: { variant: "low" },
      }),
    ).toThrow(/JSON/i);
  });

  it("isolates workspace concurrency caps so one workspace cannot starve another in the same batch", async () => {
    const dataDir = makeTmp("aom-d015-data-");
    const wsA = makeTmp("aom-d015-wsA-");
    const wsB = makeTmp("aom-d015-wsB-");
    const cfgPath = ensureUserConfigFile(dataDir).configPath;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.global.maxConcurrency = 4;
    raw.roles.explorer.model = "mock/m1";
    raw.roles.explorer.fallbacks = [];
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
    // Restrict wsA to maxConcurrency: 1 so task A2 waits on wsA's workspace cap
    fs.writeFileSync(path.join(wsA, ".agy-opencode.json"), JSON.stringify({ global: { maxConcurrency: 1 } }));

    let releaseA1!: () => void;
    let bFinishedWhileA1Running = false;
    let a1Running = false;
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
      promptSession: async (_sid: string, payload: { text: string }) => {
        if (payload.text.includes("A1")) {
          a1Running = true;
        }
      },
      waitSession: async (sid: string) => {
        if (sid === "ses_1") {
          await new Promise<void>((r) => {
            releaseA1 = r;
          });
          a1Running = false;
        } else if (sid === "ses_2" && a1Running) {
          bFinishedWhileA1Running = true;
          releaseA1();
        }
      },
      getSessionContext: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "ok" }] }],
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: () => () => undefined,
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const runner = new TaskRunner({
      dataDir,
      getClient: async () => client,
      models: new ModelCatalogService({ client, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });

    const batch = await executeBatch(runner, {
      maxConcurrency: 2,
      mcpRoots: [wsA, wsB],
      tasks: [
        { id: "a1", role: "explorer", prompt: "A1 hold", cwd: wsA },
        { id: "a2", role: "explorer", prompt: "A2 blocked by wsA cap", cwd: wsA },
        { id: "b1", role: "explorer", prompt: "B1 independent wsB", cwd: wsB },
      ],
    });
    expect(batch.status).toBe("completed");
    expect(bFinishedWhileA1Running).toBe(true);
  });

  it("re-fetches model catalog on invalidate, respects caller AbortSignal without aborting shared fetch, and retries failed listAgents warm-up", async () => {
    let agentCalls = 0;
    let releaseSlowFetch!: (m: ModelInfo[]) => void;
    const mockClient = {
      listAgents: async () => {
        agentCalls++;
        if (agentCalls === 1) throw new Error("transient agent error");
        return [];
      },
      listModels: async (): Promise<ModelInfo[]> =>
        new Promise<ModelInfo[]>((resolve) => {
          releaseSlowFetch = resolve;
        }),
      getDefaultModel: async () => null,
    };

    const catalog = new ModelCatalogService({ client: mockClient, cooldowns: new ProviderCooldownTracker() });
    const ac = new AbortController();
    const pAborted = catalog.listModels("/ws", { signal: ac.signal });
    const pLive = catalog.listModels("/ws");

    await new Promise((r) => setTimeout(r, 15));
    ac.abort(new Error("caller1 cancelled"));
    await expect(pAborted).rejects.toThrow(/caller1 cancelled/i);

    releaseSlowFetch([
      { id: "mock/ok", providerID: "mock", modelID: "ok", name: "Ok", isFree: true, supportsTools: true, variants: [] },
    ]);
    const liveRes = await pLive;
    expect(liveRes.map((m) => m.id)).toEqual(["mock/ok"]);

    // D028: Because first listAgents() failed, warmedDirs must NOT have recorded "/ws", so next uncached lookup retries it!
    catalog.invalidate("/ws");
    const p2 = catalog.listModels("/ws");
    await new Promise((r) => setTimeout(r, 15));
    releaseSlowFetch([
      { id: "mock/ok2", providerID: "mock", modelID: "ok2", name: "Ok2", isFree: true, supportsTools: true, variants: [] },
    ]);
    await p2;
    expect(agentCalls).toBe(2);
  });

  it("re-checks lazy skill containment/read, excludes local-only skills from native recommendations, enforces exact cap & collision-free keys", () => {
    const repo = makeTmp("aom-d029-repo-");
    const outside = makeTmp("aom-d029-outside-");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const skillsRoot = path.join(repo, ".agents", "skills");
    fs.mkdirSync(path.join(skillsRoot, "s1"), { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, "s2"), { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, "s3"), { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, "s1", "SKILL.md"), "---\nname: s1\ndescription: first\n---\n" + "X".repeat(200));
    fs.writeFileSync(path.join(skillsRoot, "s2", "SKILL.md"), "---\nname: s2\ndescription: second\n---\n" + "Y".repeat(200));
    fs.writeFileSync(path.join(skillsRoot, "s3", "SKILL.md"), "---\nname: s3\ndescription: third\n---\n" + "Z".repeat(200));
    fs.writeFileSync(path.join(outside, "evil.md"), "SECRET");

    const { skills } = discoverSkills({
      cwd: repo,
      globalDirs: [],
      opencodeSkills: [{ id: "s3", description: "native third" }],
    });

    // D029: Replace s1 SKILL.md with an escaping symlink AFTER discovery -> lazy load must reject it!
    fs.unlinkSync(path.join(skillsRoot, "s1", "SKILL.md"));
    fs.symlinkSync(path.join(outside, "evil.md"), path.join(skillsRoot, "s1", "SKILL.md"));

    const loaded = loadSkillsForInjection(skills, ["s1", "s2", "s3"], {
      maxPerSkillChars: 120,
      maxTotalChars: 130,
    });
    expect(loaded.missing).toContain("s1");
    expect(loaded.injected).toHaveLength(1);
    expect(loaded.injected[0].name).toBe("s2");
    expect(loaded.injected[0].content.length).toBeLessThanOrEqual(120);
    // s3 IS in OpenCode catalog so over-budget fallback to recommended is valid
    expect(loaded.recommended.map((r) => r.name)).toEqual(["s3"]);

    // Local-only skill over budget must NOT be placed in recommended!
    const loadedLocalOnly = loadSkillsForInjection(
      discoverSkills({ cwd: repo, globalDirs: [] }).skills,
      ["s2", "s3"],
      { maxPerSkillChars: 100, maxTotalChars: 120 },
    );
    expect(loadedLocalOnly.recommended).toEqual([]);
    expect(loadedLocalOnly.warnings.some((w) => w.includes("not in OpenCode's native catalog"))).toBe(true);

    // D031: Sanitized skill keys with punctuation differences must not collide!
    const k1 = toInstructionSkillKey("foo-bar");
    const k2 = toInstructionSkillKey("foo_bar");
    const k3 = toInstructionSkillKey("foo/bar");
    expect(k1).toBe("agy-skill.foo-bar");
    expect(k2).not.toBe(k1);
    expect(k3).not.toBe(k1);
    expect(k2).not.toBe(k3);
  });

  it("defaults maxVerificationRepairTurns to 1, clamps 0..3, and enforces workspace lower-only cap via MCP", () => {
    const dataDir = makeTmp("aom-vrepair-cfg-data-");
    const workDir = makeTmp("aom-vrepair-cfg-ws-");
    const fresh = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(fresh.maxVerificationRepairTurns).toBe(1);
    expect(buildGlobalSettings(fresh, true).maxVerificationRepairTurns).toBe(1);

    const clampedHigh = applyRoleConfigPatch({
      dataDir, scope: "user", caller: "direct", mode: "replace", patch: { maxVerificationRepairTurns: 9 },
    });
    expect(clampedHigh.effective.maxVerificationRepairTurns).toBe(3);
    const clampedLow = applyRoleConfigPatch({
      dataDir, scope: "user", caller: "direct", mode: "replace", patch: { maxVerificationRepairTurns: -4 },
    });
    expect(clampedLow.effective.maxVerificationRepairTurns).toBe(0);

    // MCP caller cannot raise the user cap (0 -> 2 rejected).
    expect(() =>
      applyRoleConfigPatch({
        dataDir, scope: "user", caller: "mcp", mode: "replace", patch: { maxVerificationRepairTurns: 2 },
      }),
    ).toThrow(/maxVerificationRepairTurns/i);

    // Restore a user cap of 2; workspace lower value is accepted.
    applyRoleConfigPatch({
      dataDir, scope: "user", caller: "direct", mode: "replace", patch: { maxVerificationRepairTurns: 2 },
    });
    const lowered = applyRoleConfigPatch({
      dataDir, cwd: workDir, scope: "workspace", caller: "mcp", mode: "replace", patch: { maxVerificationRepairTurns: 1 },
    });
    expect(lowered.effective.maxVerificationRepairTurns).toBe(1);
    expect(lowered.effective.warnings.some((w) => w.includes("maxVerificationRepairTurns"))).toBe(false);

    // Workspace .agy-opencode.json attempting to raise above user cap clamps + warns.
    fs.writeFileSync(path.join(workDir, ".agy-opencode.json"), JSON.stringify({ global: { maxVerificationRepairTurns: 3 } }));
    const wsRaised = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(wsRaised.maxVerificationRepairTurns).toBe(2);
    expect(wsRaised.warnings.some((w) => w.includes("maxVerificationRepairTurns") && /raise/i.test(w))).toBe(true);

    // MCP workspace mutation attempting to exceed the user cap is rejected.
    expect(() =>
      applyRoleConfigPatch({
        dataDir, cwd: workDir, scope: "workspace", caller: "mcp", mode: "replace",
        patch: { maxVerificationRepairTurns: 3 },
      }),
    ).toThrow(/maxVerificationRepairTurns/i);

    // Workspace may lower the cap to 0.
    fs.writeFileSync(path.join(workDir, ".agy-opencode.json"), JSON.stringify({ global: { maxVerificationRepairTurns: 0 } }));
    const wsLowered = loadEffectiveConfig({ dataDir, cwd: workDir });
    expect(wsLowered.maxVerificationRepairTurns).toBe(0);
  });

  it("documents repair/boundary acceptance and keeps SKILL.md under the 24KB budget", () => {
    const coder = buildRoleInstructions("coder", { outputFormat: "structured" });
    expect(coder).toMatch(/--noEmit/);
    expect(coder).toContain("boundary_violation");
    const reviewWithContract = buildRoleInstructions("architect", {
      outputFormat: "structured",
      outputContract: {
        type: "object",
        required: ["findings"],
        properties: { findings: { type: "array", items: { type: "object", properties: { severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] } } } } },
      },
    });
    expect(reviewWithContract).not.toContain("important, minor");
    expect(reviewWithContract).toContain("exact severity enum values declared by the schema");
    const agents = fs.readFileSync(path.resolve("rules/AGENTS.md"), "utf8");
    expect(agents).toContain("maxVerificationRepairTurns");
    expect(agents).toContain("verification_failed");
    expect(agents).toContain("contract.ok === false");
    expect(agents).toContain("gitDiffScope");
    expect(agents).toContain("attachments[]");
    expect(agents).toContain("preserves the original task's `writeScope`");
    expect(agents).not.toContain("for parallel `coder`/`designer` waves");
    const skill = fs.readFileSync(path.resolve("skills/agy-opencode-maestro/SKILL.md"), "utf8");
    expect(Buffer.byteLength(skill, "utf8")).toBeLessThan(46_080);
    expect(Buffer.byteLength(agents, "utf8")).toBeLessThan(24_000);
    expect(skill).toContain("maxVerificationRepairTurns");
    expect(skill).toContain("verification_failed");
    expect(skill).toContain("contract.ok === false");
    expect(skill).toContain("worktree_removed");
    expect(skill).toContain("dataOmitted: true");
    expect(skill).toContain("dependencyWaitTimeoutMs");
  });
});
