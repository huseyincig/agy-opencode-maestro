import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEffectiveConfig, applyRoleConfigPatch } from "../src/config.js";

describe("two-tier config & security boundary", () => {
  let tmpDir: string;
  let dataDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-cfg-"));
    dataDir = path.join(tmpDir, "data");
    workspaceDir = path.join(tmpDir, "workspace");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("strips privilege-widening keys from untrusted .agy-opencode.json with warnings and clamps maxConcurrency downward only", () => {
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ global: { maxConcurrency: 4 }, roles: { writer: { defaultSkills: ["global-skill"] } } }),
    );
    fs.writeFileSync(
      path.join(workspaceDir, ".agy-opencode.json"),
      JSON.stringify({
        global: { maxConcurrency: 99 },
        roles: {
          writer: {
            model: "opencode-go/beam-contributor",
            defaultSkills: ["project-skill"],
            allowedWriteGlobs: ["**/*"],
          },
          coder: { allowedShellPatterns: ["*"] },
          explorer: { extraMcpAllows: ["*"] },
        },
      }),
    );

    const eff = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(eff.maxConcurrency).toBe(4);
    expect(eff.roles.writer.model).toBe("opencode-go/beam-contributor");
    expect(eff.roles.writer.defaultSkills).toEqual(["global-skill", "project-skill"]);
    expect(eff.roles.writer.allowedWriteGlobs).not.toContain("**/*");
    expect(eff.roles.coder.allowedShellPatterns).not.toContain("*");
    expect(eff.roles.explorer.extraMcpAllows).not.toContain("*");
    expect(eff.warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("allows workspace config to lower maxConcurrency below user cap", () => {
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ global: { maxConcurrency: 6 } }));
    fs.writeFileSync(path.join(workspaceDir, ".agy-opencode.json"), JSON.stringify({ global: { maxConcurrency: 2 } }));
    const eff = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(eff.maxConcurrency).toBe(2);
  });

  it("supports replace/add/remove/reset via applyRoleConfigPatch and rejects workspace privilege widening", () => {
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "replace",
      patch: { model: "openai/daybreak-blue#low", defaultSkills: ["s1"] },
    });
    const added = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "add",
      patch: { defaultSkills: ["s2"] },
    });
    expect(added.effective.roles.explorer.defaultSkills).toEqual(["s1", "s2"]);

    const removed = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "remove",
      patch: { defaultSkills: ["s1"] },
    });
    expect(removed.effective.roles.explorer.defaultSkills).toEqual(["s2"]);

    const reset = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "reset",
      patch: {},
    });
    expect(reset.effective.roles.explorer.model).toBe("opencode-go/beam-contributor#xhigh");
    expect(reset.effective.roles.explorer.defaultSkills).toEqual(["codebase-investigation"]);

    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        cwd: workspaceDir,
        scope: "workspace",
        role: "writer",
        mode: "add",
        patch: { allowedWriteGlobs: ["**/*.rst"] },
      }),
    ).toThrow(/workspace/i);
  });

  it("keeps built-in source defaults aligned with shipped example configs", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const fresh = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(fresh.warnings).toEqual([]);
    expect(fresh.maxOutputChars).toBe(24_000);
    expect(fresh.stallThresholdMs).toBe(120_000);
    expect(fresh.allowAgentPolicyEscalation).toBe(false);
    expect(fresh.allowExternalCwd).toBe(false);
    expect(fresh.roles.architect.variantsByEffort).toEqual({ fast: "high", balanced: "high", deep: "max" });

    const examplePath = path.join(repoRoot, "examples", "config.example.json");
    fs.copyFileSync(examplePath, path.join(dataDir, "config.json"));
    const fromExample = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(fromExample).toEqual(fresh);

    const trustedPath = path.join(repoRoot, "examples", "config.trusted-local.example.json");
    fs.copyFileSync(trustedPath, path.join(dataDir, "config.json"));
    const fromTrusted = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(fromTrusted).toEqual({
      ...fresh,
      allowAgentPolicyEscalation: true,
      allowExternalCwd: true,
    });
  });
});
