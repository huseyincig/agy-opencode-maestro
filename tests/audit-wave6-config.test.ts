import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyRoleConfigPatch,
  getUserConfigPath,
  getWorkspaceConfigPath,
  loadEffectiveConfig,
} from "../src/config.js";
import { writeFileAtomic } from "../src/security.js";

function makeDirs() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-wave6-cfg-"));
  const dataDir = path.join(tmpDir, "data");
  const workspaceDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  return { tmpDir, dataDir, workspaceDir };
}

describe("audit wave 6 config fixes (F14, F29, F37, F56, F61, F65)", () => {
  let tmpDir: string;
  let dataDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    ({ tmpDir, dataDir, workspaceDir } = makeDirs());
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("F14 rejects malformed or schema-invalid existing workspace config without overwriting it", () => {
    const wsPath = getWorkspaceConfigPath(workspaceDir);
    const malformed = '{ "global": { "maxConcurrency": 2 } ';
    fs.writeFileSync(wsPath, malformed, "utf8");

    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        cwd: workspaceDir,
        scope: "workspace",
        mode: "replace",
        patch: { maxConcurrency: 1 },
      }),
    ).toThrow();
    expect(fs.readFileSync(wsPath, "utf8")).toBe(malformed);

    // Non-mutating discovery keeps warning-based behavior instead of throwing.
    const discovered = loadEffectiveConfig({ dataDir, cwd: workspaceDir });
    expect(discovered.warnings.some((w) => /parse|invalid config/i.test(w))).toBe(true);

    const schemaInvalid = JSON.stringify({ global: { maxConcurrency: "not-a-number" } });
    fs.writeFileSync(wsPath, schemaInvalid, "utf8");
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        cwd: workspaceDir,
        scope: "workspace",
        mode: "replace",
        patch: { maxConcurrency: 1 },
      }),
    ).toThrow(/invalid config/i);
    expect(fs.readFileSync(wsPath, "utf8")).toBe(schemaInvalid);
  });

  it("F29 fails closed on malformed user model strings under strict model policy instead of substituting defaults", () => {
    const cfgPath = getUserConfigPath(dataDir);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ roles: { explorer: { model: "missing-slash-model" } } }),
      "utf8",
    );

    expect(() => loadEffectiveConfig({ dataDir, strictUserPolicy: true })).toThrow(/invalid model/i);
    expect(() => loadEffectiveConfig({ dataDir })).toThrow(/invalid model/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        role: "explorer",
        mode: "replace",
        patch: { variant: "high" },
      }),
    ).toThrow(/invalid model/i);

    // Only an explicit non-strict model policy falls back to defaults with a warning.
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ global: { strictModelPolicy: false }, roles: { explorer: { model: "missing-slash-model" } } }),
      "utf8",
    );
    const relaxed = loadEffectiveConfig({ dataDir });
    expect(relaxed.warnings.some((w) => /invalid model/i.test(w))).toBe(true);
  });

  it("F37 blocks MCP reset from re-enabling user-disabled autoRotateGoAccounts", () => {
    const cfgPath = getUserConfigPath(dataDir);
    const raw = {
      global: { autoRotateGoAccounts: false },
      roles: { explorer: { model: "mock/ok" } },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(raw), "utf8");
    const bytes = fs.readFileSync(cfgPath, "utf8");

    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        caller: "mcp",
        mode: "reset",
        patch: {},
      }),
    ).toThrow(/autoRotateGoAccounts|cannot be widened or relaxed/i);
    expect(fs.readFileSync(cfgPath, "utf8")).toBe(bytes);

    // Resetting an unrelated role must not flip the user's global control.
    const roleReset = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      caller: "mcp",
      role: "explorer",
      mode: "reset",
      patch: {},
    });
    expect(roleReset.effective.autoRotateGoAccounts).toBe(false);
  });

  it("F56 applies add/remove deltas to the inherited effective role baseline", () => {
    const before = loadEffectiveConfig({ dataDir });
    const baseSkills = before.roles.explorer.defaultSkills;
    const baseFallbacks = before.roles.writer.fallbacks;

    const added = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "explorer",
      mode: "add",
      patch: { defaultSkills: ["wave6-extra-skill"] },
    });
    expect(added.effective.roles.explorer.defaultSkills).toEqual([...baseSkills, "wave6-extra-skill"]);

    const removed = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "writer",
      mode: "remove",
      patch: { fallbacks: [baseFallbacks[0]] },
    });
    expect(removed.effective.roles.writer.fallbacks).toEqual(baseFallbacks.slice(1));

    // Workspace deltas inherit the user layer as their baseline.
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "designer",
      mode: "replace",
      patch: { model: "mock/base-model", fallbacks: ["mock/base-one", "mock/base-two"] },
    });
    const wsAdded = applyRoleConfigPatch({
      dataDir,
      cwd: workspaceDir,
      scope: "workspace",
      role: "designer",
      mode: "add",
      patch: { fallbacks: ["mock/base-model"] },
    });
    expect(wsAdded.effective.roles.designer.fallbacks).toEqual([
      "mock/base-one",
      "mock/base-two",
      "mock/base-model",
    ]);
  });

  it("F61 preserves an existing file's POSIX permission mode when overwriting atomically", () => {
    if (process.platform === "win32") return;
    const target = path.join(workspaceDir, "config-with-mode.json");
    fs.writeFileSync(target, "{}", { mode: 0o600 });
    fs.chmodSync(target, 0o600);

    writeFileAtomic(target, '{"ok":true}\n', { privateDir: false });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it("F65 normalizes modelConcurrency keys and removes variant-qualified caps for a base model", () => {
    const cfgPath = getUserConfigPath(dataDir);
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      patch: { modelConcurrency: { "mock/model#high": 2 } },
    });

    const rawWritten = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(rawWritten.global.modelConcurrency).toEqual({ "mock/model": 2 });
    expect(loadEffectiveConfig({ dataDir }).modelConcurrency).toEqual({ "mock/model": 2 });

    // Simulate a legacy variant-qualified stored key, then remove the canonical base cap.
    const legacy = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    legacy.global.modelConcurrency = { "mock/model#high": 2 };
    fs.writeFileSync(cfgPath, JSON.stringify(legacy, null, 2), "utf8");

    const removed = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "remove",
      patch: { modelConcurrency: { "mock/model": 1 } },
    });
    const rawAfter = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    expect(rawAfter.global.modelConcurrency).toEqual({});
    expect(removed.effective.modelConcurrency).toEqual({});
  });
});
