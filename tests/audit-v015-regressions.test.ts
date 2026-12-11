import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskPayloadFields } from "../src/mcp/schemas.js";
import { buildRoleInstructions, compileRolePermissions } from "../src/roles.js";
import { createExecutionDeadline } from "../src/runner/helpers.js";
import type { ManagedTask } from "../src/runner/types.js";
import { defaultGlobalSkillDirs, loadSkillsForInjection, type SkillRecord } from "../src/skills.js";
import { extractStructuredOutput } from "../src/structured.js";
import type { VerifiedCommandRecord } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.1.5 operational regressions", () => {
  it("expands /**/ writeScope globs to also match zero-depth directory files for OpenCode permission parity", () => {
    const coderRules = compileRolePermissions("coder", {
      writeScope: ["apps/control-plane/test/**/*.mjs", "**/*.ts"],
    });
    const hasAllow = (action: string, resource: string) =>
      coderRules.some((r) => r.action === action && r.resource === resource && r.effect === "allow");

    expect(hasAllow("edit", "apps/control-plane/test/**/*.mjs")).toBe(true);
    expect(hasAllow("edit", "apps/control-plane/test/*.mjs")).toBe(true);
    expect(hasAllow("write", "apps/control-plane/test/*.mjs")).toBe(true);
    expect(hasAllow("edit", "**/*.ts")).toBe(true);
    expect(hasAllow("edit", "*.ts")).toBe(true);

    const writerRules = compileRolePermissions("writer", {
      writeScope: ["docs/**/*.md"],
    });
    expect(writerRules.some((r) => r.action === "edit" && r.resource === "docs/*.md" && r.effect === "allow")).toBe(true);
    expect(writerRules.some((r) => r.action === "write" && r.resource === "docs/*.md" && r.effect === "allow")).toBe(true);
  });

  it("ignores non-zero read-only inspection commands (rg/git) and respects latest TDD re-run exitCode for verification.ok", () => {
    // 1. rg exit 1 (no matches) & exit 2 (missing file) must not poison passing tests/lint.
    const withRg = extractStructuredOutput("coder", "All tests passed.", [
      { command: 'rg -n "refactor" package.json', exitCode: 1, callID: "c1" } as VerifiedCommandRecord,
      { command: 'rg -n "refactor" Makefile', exitCode: 2, callID: "c2" } as VerifiedCommandRecord,
      { command: "node --test apps/control-plane/test/a.test.mjs", exitCode: 0, callID: "c3" } as VerifiedCommandRecord,
      { command: "npm run lint", exitCode: 0, callID: "c4" } as VerifiedCommandRecord,
    ]);
    expect(withRg?.verification?.ok).toBe(true);
    expect(withRg?.verification?.verifiedByToolEvents).toBe(true);

    // 2. TDD RED -> fix -> GREEN on the same command yields ok=true.
    const tddGreen = extractStructuredOutput("coder", "Fixed and re-verified.", [
      { command: "node --test apps/control-plane/test/a.test.mjs", exitCode: 1, callID: "red_1" } as VerifiedCommandRecord,
      { command: "node --test apps/control-plane/test/a.test.mjs", exitCode: 0, callID: "green_2" } as VerifiedCommandRecord,
    ]);
    expect(tddGreen?.verification?.ok).toBe(true);

    // 3. A different failing verification command that was never re-run to pass stays ok=false.
    const stillFailing = extractStructuredOutput("coder", "Partial.", [
      { command: "node --test apps/control-plane/test/a.test.mjs", exitCode: 0, callID: "c1" } as VerifiedCommandRecord,
      { command: "npm run lint", exitCode: 1, callID: "c2" } as VerifiedCommandRecord,
    ]);
    expect(stillFailing?.verification?.ok).toBe(false);

    // 4. Conflicting same-callID evidence must still fail closed (N11 invariant).
    const sameCallConflict = extractStructuredOutput("coder", "", [
      { command: "npm test", exitCode: 1, callID: "same" } as VerifiedCommandRecord,
      { command: "npm test", exitCode: 0, callID: "same" } as VerifiedCommandRecord,
    ]);
    expect(sameCallConflict?.verification?.ok).toBe(false);

    // 5. Read-only inspection commands alone do not claim ok=false or ok=true.
    const inspectionOnly = extractStructuredOutput("coder", "Inspected.", [
      { command: "git status --short", exitCode: 0, callID: "c1" } as VerifiedCommandRecord,
      { command: 'rg -n "missing" src/', exitCode: 1, callID: "c2" } as VerifiedCommandRecord,
    ]);
    expect(inspectionOnly?.verification?.ok).toBeUndefined();
  });

  it("uses up to 120s active progress window (aligned with stallThresholdMs) and supports 1800s default adaptive hard cap", async () => {
    const start = Date.now();
    // Simulate a deep reasoning model that paused 75s after its last progress event (< 120s stallThresholdMs).
    const managed = {
      phase: "running",
      stallThresholdMs: 120_000,
      lastEventAt: start,
      lastProgressAt: start - 75_000,
      activeToolCalls: 0,
      activeBackgroundJobs: 0,
      abortController: new AbortController(),
    } as unknown as ManagedTask;

    const extensions: Array<{ extendedByMs: number; totalBudgetMs: number }> = [];
    const deadline = createExecutionDeadline({
      managed,
      baseTimeoutMs: 40,
      explicitTimeout: false,
      extensionStepMs: 60,
      onExtend: (info) => {
        extensions.push({ extendedByMs: info.extendedByMs, totalBudgetMs: info.totalBudgetMs });
        managed.abortController.abort("done");
      },
    });
    // Set execStartedAt 100s ago, then record progress 25s later (75s ago, which is >60s but <120s stallThresholdMs).
    deadline.startExecution(start - 100_000);
    managed.lastProgressAt = start - 75_000;
    await new Promise<void>((resolve) => {
      if (managed.abortController.signal.aborted) resolve();
      else managed.abortController.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    deadline.clear();

    expect(extensions.length).toBe(1);
    expect(managed.abortController.signal.reason).toBe("done");

    // Verify timeoutMs schema accepts up to 1,800,000ms (30 min) and rejects above it.
    expect(TaskPayloadFields.timeoutMs.safeParse(1_800_000).success).toBe(true);
    expect(TaskPayloadFields.timeoutMs.safeParse(1_800_001).success).toBe(false);
  });

  it("injects 24KB skills without truncation (64KB per-skill / 128KB total default) and discovers plugin skill directories", () => {
    const longBody = `# Domain Skill\n${"Line of guidance.\n".repeat(1350)}`;
    expect(longBody.length).toBeGreaterThan(22_000);
    expect(longBody.length).toBeLessThan(64_000);

    const catalog: SkillRecord[] = [
      {
        name: "nc-edge-and-deploy",
        description: "Edge deploy rules",
        source: "project",
        excerpt: "Edge deploy rules",
        content: longBody,
      },
    ];
    const loaded = loadSkillsForInjection(catalog, ["nc-edge-and-deploy"]);
    expect(loaded.injected).toHaveLength(1);
    expect(loaded.injected[0].truncated).toBe(false);
    expect(loaded.injected[0].content).toBe(longBody);
    expect(loaded.warnings).toEqual([]);

    // Plugin skill discovery includes non-maestro Antigravity plugins under <home>/.gemini/config/plugins/*/skills.
    const fakeHome = makeTmp("aom-v015-home-");
    const spSkills = path.join(fakeHome, ".gemini", "config", "plugins", "superpowers", "skills");
    const selfSkills = path.join(fakeHome, ".gemini", "config", "plugins", "agy-opencode-maestro", "skills");
    fs.mkdirSync(spSkills, { recursive: true });
    fs.mkdirSync(selfSkills, { recursive: true });

    const dirs = defaultGlobalSkillDirs(fakeHome);
    expect(dirs).toContain(spSkills);
    expect(dirs).not.toContain(selfSkills);
  });

  it("allows safe wc -l, absolute node test/check paths, and verification scripts while clarifying single denial behavior", () => {
    const coderRules = compileRolePermissions("coder", {});
    const designerRules = compileRolePermissions("designer", {});
    for (const rules of [coderRules, designerRules]) {
      const shells = new Set(rules.filter((r) => r.action === "shell" && r.effect === "allow").map((r) => r.resource));
      const bashes = new Set(rules.filter((r) => r.action === "bash" && r.effect === "allow").map((r) => r.resource));
      for (const pat of [
        "wc -l*",
        "/usr/bin/node --test*",
        "/usr/bin/node --check*",
        "/usr/local/bin/node --test*",
        "/usr/local/bin/node --check*",
        "node scripts/*gate*",
        "node scripts/*check*",
        "node scripts/*validate*",
        "node scripts/*verify*",
        "node scripts/*lint*",
        "node scripts/*test*",
      ]) {
        expect(shells.has(pat)).toBe(true);
        expect(bashes.has(pat)).toBe(true);
      }
      // Content-reading commands remain excluded to protect .env/secrets.
      expect(shells.has("cat *")).toBe(false);
      expect(shells.has("head *")).toBe(false);
      expect(shells.has("tail *")).toBe(false);
    }

    const instr = buildRoleInstructions("designer", {
      outputFormat: "structured",
      allowedShellPatterns: ["node --check*", "npm run lint*"],
    });
    expect(instr).toContain("does NOT mean shell is disabled");
  });
});
