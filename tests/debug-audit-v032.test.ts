import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateTaskAttachments } from "../src/attachments.js";
import { applyRoleConfigPatch } from "../src/config/update.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { jsonResult } from "../src/mcp/schemas.js";
import { RunLogStore } from "../src/run-log.js";
import { hydratePersistedTasks, hasUnreconciledWriteSessions } from "../src/runner/recovery.js";
import { toSnapshot } from "../src/runner/task-store.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { validateContextFiles } from "../src/security.js";
import { discoverSkills } from "../src/skills.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("v0.3.2 full line-by-line debug audit regressions (D-01..D-10)", () => {
  it("D-01: unrecognized legacy baseRole fails closed as write-capable during hydration and reconciliation", () => {
    const dataDir = makeTmp("aom-d01-data-");
    const cwd = makeTmp("aom-d01-cwd-");
    const runLogs = new RunLogStore(dataDir);
    runLogs.saveTaskRecord({
      taskId: "tsk_legacy_unknown_role",
      sessionId: "ses_legacy_unknown",
      role: "legacy_removed_custom_role",
      baseRole: "legacy_removed_custom_role" as never,
      cwd,
      modelUsed: "mock/m1",
      status: "running",
      startedAt: Date.now() - 10_000,
      durationMs: 0,
      toolCount: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
      filesChanged: [],
      summaryExcerpt: "",
      logPath: runLogs.getLogPath("tsk_legacy_unknown_role"),
      ownerInstanceId: "dead-instance",
      ownerPid: 999_999,
    });

    const state = {
      instanceId: "inst-d01",
      dataDir,
      runLogs,
      fileLocks: new FileOwnershipLockManager(),
      tasks: new Map(),
      hydratedInFlightSessions: [],
      resumingTasks: new Set(),
    } as unknown as RunnerState;

    hydratePersistedTasks(state);
    expect(state.tasks.get("tsk_legacy_unknown_role")?.baseRole).toBe("coder");
    expect(hasUnreconciledWriteSessions(state)).toBe(true);
  });

  it("D-03: toSnapshot includes permissionRejectionCount when tracked on ManagedTask", () => {
    const managed: ManagedTask = {
      taskId: "tsk_d03",
      role: "coder",
      baseRole: "coder",
      cwd: "/tmp",
      writeScopeRecorded: true,
      modelUsed: "mock/m1",
      stallThresholdMs: 60_000,
      status: "running",
      phase: "running",
      turnGeneration: 1,
      confirmedTouchedPaths: new Set(),
      startedAt: Date.now() - 1000,
      lastEventAt: Date.now(),
      toolCount: 4,
      permissionRejectionCount: 2,
      recentBreadcrumbs: [],
      abortController: new AbortController(),
      promise: Promise.resolve({} as never),
    };
    const snap = toSnapshot(managed);
    expect(snap.permissionRejectionCount).toBe(2);
  });

  it("D-05: applyRoleModelField validates embedded #variant tokens against VALID_VARIANT_RE", () => {
    const dataDir = makeTmp("aom-d05-");
    const overlongVariant = "x".repeat(70);
    expect(() =>
      applyRoleConfigPatch({
        scope: "user",
        dataDir,
        mode: "replace",
        role: "explorer",
        patch: { model: `openai/gpt-5#${overlongVariant}` },
      }),
    ).toThrow(/Invalid model variant/i);
  });

  it("D-06: jsonResult handles undefined cleanly and fails closed on deeply nested secret strings (>20 levels)", () => {
    const undefRes = jsonResult(undefined);
    expect(typeof undefRes.content[0].text).toBe("string");
    expect(undefRes.content[0].text).toBe("null");

    let deep: Record<string, unknown> = { secret: "sk-1234567890abcdefghijklmnop" };
    for (let i = 0; i < 25; i++) deep = { nested: deep };
    const res = jsonResult(deep);
    expect(res.content[0].text).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(res.content[0].text).toContain("[REDACTED_DEPTH]");
  });

  it("D-07 & D-08: validateContextFiles canonicalizes non-existent symlink-aliased paths and attachments work with O_NOFOLLOW", () => {
    const root = makeTmp("aom-d07-");
    const workspace = path.join(root, "work");
    const aliasDir = path.join(root, "alias");
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(workspace, aliasDir);

    // Non-existent file referenced via external symlink pointing INTO workspace must return clean canonical relative path
    const rels = validateContextFiles(workspace, [path.join(aliasDir, "future.ts")]);
    expect(rels).toEqual(["future.ts"]);
    expect(rels[0].startsWith("..")).toBe(false);

    // Legitimate in-workspace symlink attachment still succeeds with O_NOFOLLOW (canonicalized target is regular file)
    const imgReal = path.join(workspace, "real.png");
    const imgLink = path.join(workspace, "link.png");
    fs.writeFileSync(imgReal, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.symlinkSync(imgReal, imgLink);
    const attached = validateTaskAttachments(workspace, ["link.png"], [workspace]);
    expect(attached).toHaveLength(1);
    expect(attached[0].canonicalPath).toBe(fs.realpathSync(imgReal));
  });

  it("D-09: discoverSkills preserves multi-paragraph YAML block-scalar descriptions across blank lines", () => {
    const cwd = makeTmp("aom-d09-");
    const skillDir = path.join(cwd, ".agents", "skills", "multi-para");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: multi-para",
        "description: |",
        "  First paragraph line.",
        "",
        "  Second paragraph after blank line.",
        "---",
        "",
        "# Multi-para Skill",
      ].join("\n"),
      "utf8",
    );
    const result = discoverSkills({ cwd, globalDirs: [] });
    const found = result.skills.find((s) => s.name === "multi-para");
    expect(found).toBeTruthy();
    expect(found!.description).toContain("First paragraph line.");
    expect(found!.description).toContain("Second paragraph after blank line.");
  });

  it("D-10: validate-plugin.mjs reports broken symlinks cleanly without uncaught exception", () => {
    const fakePlugin = makeTmp("aom-d10-");
    fs.mkdirSync(path.join(fakePlugin, "scripts"), { recursive: true });
    fs.copyFileSync(path.resolve("scripts/validate-plugin.mjs"), path.join(fakePlugin, "scripts/validate-plugin.mjs"));
    fs.writeFileSync(
      path.join(fakePlugin, "plugin.json"),
      JSON.stringify({ name: "test", version: "0.0.1", description: "test" }),
    );
    fs.symlinkSync(path.join(fakePlugin, "missing-target.txt"), path.join(fakePlugin, "broken-link.txt"));
    let stderr = "";
    try {
      execFileSync("node", [path.join(fakePlugin, "scripts/validate-plugin.mjs")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      stderr = String((err as { stderr?: string }).stderr ?? "");
    }
    expect(stderr).toContain("Broken symlink in plugin tree: broken-link.txt");
    expect(stderr).not.toContain("ENOENT");
  });
});
