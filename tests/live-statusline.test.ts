import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLiveStatusPath, LiveStatusWriter } from "../src/live-status.js";

const STATUSLINE_SCRIPT = path.resolve(import.meta.dirname, "..", "scripts", "statusline.mjs");

function runStatusline(
  dataDir: string,
  stdinPayload: Record<string, unknown> = { terminal_width: 140 },
  opts: { extraArgs?: string[]; spawnCwd?: string } = {},
): string {
  const payload =
    "cwd" in stdinPayload || "workspace" in stdinPayload || "workspace_roots" in stdinPayload || opts.spawnCwd
      ? stdinPayload
      : { cwd: dataDir, ...stdinPayload };
  const res = spawnSync(
    process.execPath,
    [STATUSLINE_SCRIPT, "--no-color", "--data-dir", dataDir, ...(opts.extraArgs ?? [])],
    {
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 5000,
      ...(opts.spawnCwd ? { cwd: opts.spawnCwd } : {}),
    },
  );
  expect(res.status).toBe(0);
  return res.stdout;
}

describe("live status writer & Antigravity CLI statusline", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-live-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes per-instance files with secret redaction, isolates concurrent writers, sweeps dead files, and cleans up when idle", () => {
    const legacyPath = getLiveStatusPath(tmpDir);
    const deadSiblingPath = getLiveStatusPath(tmpDir, "dead-inst");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    // Seed both a legacy shared file and a dead-PID per-instance file that must be swept
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        instances: {
          "dead-inst": {
            pid: 999_999_999,
            updatedAt: Date.now(),
            tasks: [
              {
                taskId: "tsk_dead",
                role: "explorer",
                baseRole: "explorer",
                modelUsed: "opencode-go/hy4-flash",
                status: "running",
                phase: "running",
                startedAt: Date.now() - 5000,
                lastEventAt: Date.now(),
                toolCount: 1,
                cwd: tmpDir,
              },
            ],
          },
        },
      }),
    );
    fs.writeFileSync(
      deadSiblingPath,
      JSON.stringify({
        version: 1,
        instanceId: "dead-inst",
        pid: 999_999_999,
        updatedAt: Date.now(),
        tasks: [],
      }),
    );

    const writer1 = new LiveStatusWriter(tmpDir, "inst-1");
    const writer2 = new LiveStatusWriter(tmpDir, "inst-2");
    writer1.sync(
      [
        {
          taskId: "tsk_1",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "running",
          phase: "running",
          startedAt: Date.now() - 8000,
          lastEventAt: Date.now(),
          toolCount: 3,
          lastTool: "edit",
          pendingQuestion: "Use token sk-1234567890abcdefghijklmnop?",
          cwd: tmpDir,
        },
        {
          taskId: "tsk_done",
          role: "explorer",
          baseRole: "explorer",
          modelUsed: "opencode-go/hy4-flash",
          status: "completed",
          phase: "completed",
          startedAt: Date.now() - 20000,
          lastEventAt: Date.now(),
          toolCount: 2,
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );

    // Dead legacy and dead per-instance files are swept, while writer1's file persists
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.existsSync(deadSiblingPath)).toBe(false);

    const persisted1 = JSON.parse(fs.readFileSync(writer1.getPath(), "utf8"));
    expect(persisted1.instanceId).toBe("inst-1");
    expect(persisted1.tasks).toHaveLength(1);
    expect(persisted1.tasks[0].pendingQuestion).not.toContain("sk-1234567890");
    expect(persisted1.tasks[0].pendingQuestion).toContain("[REDACTED]");

    // Second concurrent instance writes its own file without clobbering inst-1
    writer2.sync(
      [
        {
          taskId: "tsk_2",
          role: "sentinel",
          baseRole: "sentinel",
          modelUsed: "opencode-go/mimo-v2.6-flash",
          status: "running",
          phase: "running",
          startedAt: Date.now() - 4000,
          lastEventAt: Date.now(),
          toolCount: 1,
          lastTool: "read",
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );
    expect(fs.existsSync(writer1.getPath())).toBe(true);
    expect(fs.existsSync(writer2.getPath())).toBe(true);

    const combined = runStatusline(tmpDir, { terminal_width: 220 }).trim();
    expect(combined).toContain("Maestro [2]");
    expect(combined).toContain("coder");
    expect(combined).toContain("sentinel");

    // Clearing writer1 removes only writer1's file, leaving writer2 untouched
    writer1.sync([], { immediate: true });
    expect(fs.existsSync(writer1.getPath())).toBe(false);
    expect(fs.existsSync(writer2.getPath())).toBe(true);
    writer2.clear();
    expect(fs.existsSync(writer2.getPath())).toBe(false);
  });

  it("renders silent output when idle, formats parallel roles/phases, and truncates overflow cleanly", () => {
    expect(runStatusline(tmpDir)).toBe("");

    const writer = new LiveStatusWriter(tmpDir, "inst-live");
    const now = Date.now();
    writer.sync(
      [
        {
          taskId: "tsk_a",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "running",
          phase: "running",
          startedAt: now - 14_000,
          lastEventAt: now,
          toolCount: 4,
          lastTool: "edit",
          cwd: tmpDir,
        },
        {
          taskId: "tsk_b",
          role: "sentinel",
          baseRole: "sentinel",
          modelUsed: "opencode-go/mimo-v2.6-flash",
          status: "running",
          phase: "receiving_reasoning",
          startedAt: now - 9_000,
          lastEventAt: now,
          toolCount: 2,
          reasoningChars: 18_400,
          cwd: tmpDir,
        },
        {
          taskId: "tsk_b2",
          role: "writer",
          baseRole: "writer",
          modelUsed: "opencode-go/hy4-flash#high",
          status: "running",
          phase: "streaming_output",
          startedAt: now - 6_000,
          lastEventAt: now,
          toolCount: 1,
          outputChars: 850,
          cwd: tmpDir,
        },
        {
          taskId: "tsk_c",
          role: "architect",
          baseRole: "architect",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "needs_input",
          phase: "needs_input",
          startedAt: now - 3_000,
          lastEventAt: now,
          toolCount: 1,
          pendingQuestion: "Confirm schema migration?",
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );

    const wide = runStatusline(tmpDir, { terminal_width: 280 }).trim();
    expect(wide).toContain("Maestro [4]");
    expect(wide).toContain("coder deepseek-v4.1-flash#high");
    expect(wide).toContain("edit (4t)");
    expect(wide).toContain("sentinel mimo-v2.6-flash");
    expect(wide).toContain("thinking 18.4k (2t)");
    expect(wide).toContain("writer hy4-flash#high");
    expect(wide).toContain("writing 850c (1t)");
    expect(wide).toContain("architect needs_input: Confirm schema migration?");

    const narrow = runStatusline(tmpDir, { terminal_width: 85 }).trim();
    expect(narrow).toContain("Maestro [4]");
    expect(narrow).toContain("more");
    expect(narrow.length).toBeLessThanOrEqual(85);
  });

  it("keeps stale needs_input snapshots for live processes but expires dead or non-input ones", () => {
    const staleAt = Date.now() - 11 * 60 * 1000;
    const writeSnapshot = (instanceId: string, pid: number, role: string, status: string): string => {
      const filePath = getLiveStatusPath(tmpDir, instanceId);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          instanceId,
          pid,
          updatedAt: staleAt,
          tasks: [
            {
              taskId: `tsk_${instanceId}`,
              role,
              baseRole: role,
              modelUsed: "opencode-go/deepseek-v4.1-flash#high",
              status,
              phase: status,
              startedAt: staleAt,
              lastEventAt: staleAt,
              toolCount: 1,
              pendingQuestion: `Confirm ${instanceId}?`,
              cwd: tmpDir,
            },
          ],
        }),
      );
      return filePath;
    };

    // Live owner asking a question, dead owner asking a question, live owner merely running.
    const liveInputPath = writeSnapshot("live-input", process.pid, "architect", "needs_input");
    const deadInputPath = writeSnapshot("dead-input", 999_999_999, "sentinel", "needs_input");
    const liveRunningPath = writeSnapshot("live-running", process.pid, "writer", "running");

    // Statusline keeps the live pending question past the 10-minute cutoff.
    const rendered = runStatusline(tmpDir, { terminal_width: 200 }).trim();
    expect(rendered).toContain("architect");
    expect(rendered).toContain("needs_input: Confirm live-input?");
    expect(rendered).not.toContain("sentinel");
    expect(rendered).not.toContain("writer");

    // Sibling sweep by another live writer preserves the live pending-input file only.
    const sweeper = new LiveStatusWriter(tmpDir, "sweeper");
    sweeper.sync(
      [
        {
          taskId: "tsk_sweeper",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "running",
          phase: "running",
          startedAt: Date.now() - 1000,
          lastEventAt: Date.now(),
          toolCount: 1,
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );

    expect(fs.existsSync(liveInputPath)).toBe(true);
    expect(fs.existsSync(deadInputPath)).toBe(false);
    expect(fs.existsSync(liveRunningPath)).toBe(false);
    sweeper.clear();
  });

  it("ignores stale entries belonging to dead processes", () => {
    const livePath = getLiveStatusPath(tmpDir);
    fs.mkdirSync(path.dirname(livePath), { recursive: true });
    fs.writeFileSync(
      livePath,
      JSON.stringify({
        version: 1,
        instances: {
          gone: {
            pid: 999_999_999,
            updatedAt: Date.now(),
            tasks: [
              {
                taskId: "tsk_gone",
                role: "writer",
                baseRole: "writer",
                modelUsed: "opencode-go/hy4-flash",
                status: "running",
                phase: "running",
                startedAt: Date.now() - 2000,
                lastEventAt: Date.now(),
                toolCount: 0,
                cwd: tmpDir,
              },
            ],
          },
        },
      }),
    );

    expect(runStatusline(tmpDir)).toBe("");
  });

  it("sanitizes ANSI/OSC escapes, tolerates malformed legacy files, truncates narrow single-task output, and honors PLUGIN_DATA", () => {
    const legacyPath = getLiveStatusPath(tmpDir);
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    // Malformed legacy file with instances: null must not throw
    fs.writeFileSync(legacyPath, JSON.stringify({ version: 1, instances: null }));
    expect(runStatusline(tmpDir)).toBe("");

    // Write a live task containing terminal escape payloads
    const writer = new LiveStatusWriter(tmpDir, "inst-escape");
    writer.sync(
      [
        {
          taskId: "tsk_esc",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/\x1b]0;pwned\x07deepseek-v4.1-flash#high",
          status: "needs_input",
          phase: "needs_input",
          startedAt: Date.now() - 5_000,
          lastEventAt: Date.now(),
          toolCount: 1,
          lastTool: "\x1b[2Jbash",
          pendingQuestion: "\x1b]0;hijack\x07Pick A\x1b[31m or B?",
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );

    const out = runStatusline(tmpDir, { terminal_width: 200 }).trim();
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).toContain("Pick A or B?");

    // Single-task narrow terminal_width truncates to <= maxWidth (width - 2)
    const tight = runStatusline(tmpDir, { terminal_width: 44 }).trim();
    expect(tight.length).toBeLessThanOrEqual(42);
    expect(tight).toContain("Maestro");

    // PLUGIN_DATA fallback when --data-dir and AOM_DATA_DIR are absent
    const envRes = spawnSync(process.execPath, [STATUSLINE_SCRIPT, "--no-color"], {
      input: JSON.stringify({ terminal_width: 120, cwd: tmpDir }),
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, AOM_DATA_DIR: "", PLUGIN_DATA: tmpDir },
    });
    expect(envRes.status).toBe(0);
    expect(envRes.stdout).toContain("Maestro");
    expect(envRes.stdout).toContain("coder");
  });

  it("does not publish pre-restart hydratedFromDisk needs_input tasks into the live statusbar", () => {
    const writer = new LiveStatusWriter(tmpDir, "inst-hydrated");
    writer.sync(
      [
        {
          taskId: "tsk_old_ghost",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "needs_input",
          phase: "needs_input",
          startedAt: Date.now() - 86_400_000,
          lastEventAt: Date.now() - 86_400_000,
          toolCount: 1,
          pendingQuestion: "Old question from yesterday?",
          hydratedFromDisk: true,
          cwd: tmpDir,
        },
      ],
      { immediate: true },
    );
    expect(fs.existsSync(writer.getPath())).toBe(false);
    expect(runStatusline(tmpDir, { terminal_width: 140 }).trim()).toBe("");
  });

  it("scopes live statusbar tasks to the active workspace without leaking sibling projects", () => {
    const projA = path.join(tmpDir, "app");
    const projASub = path.join(projA, "packages", "core");
    const projB = path.join(tmpDir, "app-v2");
    const projTrim = path.join(tmpDir, "opencode-trim");
    fs.mkdirSync(projASub, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.mkdirSync(projTrim, { recursive: true });

    const now = Date.now();
    const trimWriter = new LiveStatusWriter(tmpDir, "inst-trim");
    trimWriter.sync(
      [
        {
          taskId: "tsk_trim",
          role: "architect",
          baseRole: "architect",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "running",
          phase: "running",
          startedAt: now - 5_000,
          lastEventAt: now,
          toolCount: 4,
          lastTool: "read",
          cwd: projTrim,
        },
        {
          taskId: "tsk_ext_from_a",
          role: "explorer",
          baseRole: "explorer",
          modelUsed: "opencode-go/hy4-flash#high",
          status: "running",
          phase: "running",
          startedAt: now - 3_000,
          lastEventAt: now,
          toolCount: 2,
          lastTool: "glob",
          cwd: projB,
          mcpRoots: [projA],
        },
        {
          taskId: "tsk_sub_a",
          role: "coder",
          baseRole: "coder",
          modelUsed: "opencode-go/deepseek-v4.1-flash#high",
          status: "running",
          phase: "running",
          startedAt: now - 2_000,
          lastEventAt: now,
          toolCount: 1,
          lastTool: "edit",
          cwd: projASub,
        },
      ],
      { immediate: true },
    );

    // Terminal in projA sees its subdirectory task + its own mcpRoots-owned external task, NOT projTrim.
    const inA = runStatusline(tmpDir, { terminal_width: 220, cwd: projA }).trim();
    expect(inA).toContain("explorer");
    expect(inA).toContain("coder");
    expect(inA).not.toContain("architect");

    // Prefix-similar sibling (app-v2) sees nothing — neither app's tasks nor app's external-cwd task!
    expect(runStatusline(tmpDir, { terminal_width: 220, cwd: projB }).trim()).toBe("");
    // Also works via nested workspace.current_dir and process.cwd() fallback when payload omits cwd.
    expect(runStatusline(tmpDir, { terminal_width: 220, workspace: { current_dir: projTrim } }).trim()).toContain("architect");
    expect(runStatusline(tmpDir, { terminal_width: 220 }, { spawnCwd: projB }).trim()).toBe("");
    expect(runStatusline(tmpDir, { terminal_width: 220 }, { spawnCwd: projTrim }).trim()).toContain("architect");
    // Explicit --all shows every workspace's active workers.
    const all = runStatusline(tmpDir, { terminal_width: 260, cwd: projB }, { extraArgs: ["--all"] }).trim();
    expect(all).toContain("Maestro [3]");
    trimWriter.clear();
  });
});
