import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyRoleConfigPatch,
  ensureUserConfigFile,
  resolveEffectiveConfigFromFiles,
} from "../src/config.js";
import { FileOwnershipLockManager } from "../src/locks.js";
import { ModelCatalogService, ProviderCooldownTracker } from "../src/models.js";
import type { OpenCodeClient, OpenCodeEvent } from "../src/opencode/client.js";
import { SseEventHub } from "../src/opencode/events.js";
import { autoSelectRelevantSkills, classifyRole } from "../src/router.js";
import { RunLogStore } from "../src/run-log.js";
import { TaskRunner } from "../src/runner.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import { createCoderWorktree } from "../src/runner/worktree.js";
import { auditSessionFiles, capturePreDirtySnapshot } from "../src/runner/write-audit.js";
import { discoverSkills, loadSkillsForInjection, type SkillRecord } from "../src/skills.js";
import { extractNeedsInputQuestion, parseReviewerFindings } from "../src/structured.js";
import type { ModelInfo } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initGitRepo(dir: string, files: Record<string, string> = { "README.md": "# demo\n" }): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

function setupModelsConfig(dataDir: string): void {
  const cfgPath = ensureUserConfigFile(dataDir).configPath;
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  for (const role of ["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]) {
    raw.roles[role].model = "mock/m1";
    raw.roles[role].fallbacks = ["mock/m2"];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hardening regressions", () => {
  it("parses bracketed reviewer severities cleanly and bounds [NEEDS_INPUT] to one line", () => {
    const findings = parseReviewerFindings(
      [
        "- [High] Unsanitized path in src/worktree.ts:42",
        "- **[Important]**: Missing timeout guard in src/resume.ts:88",
        "1. [Low] Minor style nit",
      ].join("\n"),
    );

    expect(findings).toHaveLength(3);
    expect(findings[0]).toMatchObject({
      severity: "critical",
      file: "src/worktree.ts",
      line: 42,
    });
    expect(findings[0].message.startsWith("]")).toBe(false);
    expect(findings[1].severity).toBe("important");
    expect(findings[1].message).toBe("Missing timeout guard in src/resume.ts:88");
    expect(findings[2]).toMatchObject({ severity: "minor", message: "Minor style nit" });

    const q = extractNeedsInputQuestion(
      "Context above.\n[NEEDS_INPUT]: Choose option A or B?\n\nTrailing diagnostic note that must not leak.",
    );
    expect(q).toBe("Choose option A or B?");
  });

  it("flushes an unterminated trailing SSE frame on stream EOF", async () => {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requests === 1) {
        // Intentionally omit trailing \n\n before closing the stream
        res.end('data: {"type":"session.idle","sessionID":"ses_eof","properties":{"sessionID":"ses_eof"}}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const received: OpenCodeEvent[] = [];
    const hub = new SseEventHub({
      getUrl: () => `http://127.0.0.1:${port}/event`,
      getHeaders: () => ({}),
    });
    try {
      const unsub = hub.subscribe((ev: OpenCodeEvent) => received.push(ev));
      await new Promise((r) => setTimeout(r, 120));
      unsub();
      expect(received.some((e) => e.type === "session.idle" && e.sessionID === "ses_eof")).toBe(true);
    } finally {
      hub.close();
      server.close();
      server.closeAllConnections?.();
    }
  });

  it("routes doc edits to writer and requires >=2 non-generic overlaps for auto-selected skills", () => {
    const routed = classifyRole({
      prompt: "Fix the typo in README.md",
      writeScope: ["README.md"],
    });
    expect(routed.role).toBe("writer");

    const catalog: SkillRecord[] = [
      {
        name: "ae-sqlite-durability",
        description: "SQLite WAL transactions, checkpoints, FTS5 indexes and database migrations",
        source: "global",
        path: "/tmp/s1/SKILL.md",
        excerpt: "SQLite WAL checkpoints, SQLITE_BUSY_SNAPSHOT, FTS5 triggers and migrations.",
      },
      {
        name: "opencode-v2-gui-plugin",
        description: "Desktop GUI plugin for Electron Solid UI themes and side panels",
        source: "global",
        path: "/tmp/s2/SKILL.md",
        excerpt: "Electron main window IPC and Solid theme side panels.",
      },
    ];

    // Single incidental domain word ("electron" alone) must not trigger auto-selection
    expect(autoSelectRelevantSkills("Investigate an electron race condition in our plugin", catalog)).toEqual([]);
    // Genuine multi-term topical match must still select the skill
    expect(
      autoSelectRelevantSkills("Fix SQLite WAL transactions and FTS5 index migrations", catalog),
    ).toContain("ae-sqlite-durability");
  });

  it("rejects blanket diffExcludePaths, honors empty custom defaultSkills, preserves operational tuning flexibility, and enforces true security caps", () => {
    const warnings: string[] = [];
    const eff = resolveEffectiveConfigFromFiles(
      {
        global: { maxOutputChars: 8_000, stallThresholdMs: 120_000, maxConcurrency: 3 },
        customRoles: {
          quiet_coder: { extends: "coder", defaultSkills: [] },
        },
      },
      {
        global: {
          maxOutputChars: 24_000,
          stallThresholdMs: 180_000,
          maxConcurrency: 9,
          diffExcludePaths: ["**/*", "*", ".", "./**", "dist/**"],
        },
      },
      warnings,
    );

    // Ordinary operational preferences (maxOutputChars, stallThresholdMs) remain flexible within schema bounds
    expect(eff.maxOutputChars).toBe(24_000);
    expect(eff.stallThresholdMs).toBe(180_000);
    // Real authority/capacity boundaries remain enforced
    expect(eff.maxConcurrency).toBe(3);
    expect(eff.diffExcludePaths).toEqual(["dist/**"]);
    expect(eff.customRoles.quiet_coder.defaultSkills).toEqual([]);
    expect(eff.warnings.some((w) => w.includes("maxConcurrency"))).toBe(true);
    expect(eff.warnings.some((w) => w.includes("blanket diffExcludePaths"))).toBe(true);

    // MCP policy blocks raising true capacity/security caps while allowing operational tuning
    const dataDir = makeTmp("aom-pol-cap-");
    ensureUserConfigFile(dataDir);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        mode: "replace",
        caller: "mcp",
        patch: { maxConcurrency: 12 },
      }),
    ).toThrow(/cannot be (?:widened or )?relaxed.*allowAgentPolicyEscalation/i);
    expect(() =>
      applyRoleConfigPatch({
        dataDir,
        scope: "user",
        mode: "replace",
        caller: "mcp",
        patch: { maxFallbackAttempts: 8 },
      }),
    ).toThrow(/cannot be (?:widened or )?relaxed.*allowAgentPolicyEscalation/i);

    const tuned = applyRoleConfigPatch({
      dataDir,
      scope: "user",
      mode: "replace",
      caller: "mcp",
      patch: { maxOutputChars: 24_000, stallThresholdMs: 180_000 },
    });
    expect(tuned.effective.maxOutputChars).toBe(24_000);
    expect(tuned.effective.stallThresholdMs).toBe(180_000);
  });

  it("blocks global skill TOCTOU target swap and sensitive secret paths on injection", () => {
    const root = makeTmp("aom-skill-toctou-");
    const globalSkills = path.join(root, "global-skills");
    const skillDir = path.join(globalSkills, "safe-skill");
    const secretFile = path.join(root, ".env");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(secretFile, "API_KEY=super_secret_value\n");
    const skillFile = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillFile, "---\nname: safe-skill\ndescription: Safe skill\n---\nInstructions.");

    const discovered = discoverSkills({ cwd: root, globalDirs: [globalSkills] });
    expect(discovered.skills.some((s) => s.name === "safe-skill")).toBe(true);

    // Swap SKILL.md to symlink to .env after discovery
    fs.unlinkSync(skillFile);
    fs.symlinkSync(secretFile, skillFile);

    const injected = loadSkillsForInjection(discovered.skills, ["safe-skill"]);
    expect(injected.injected).toEqual([]);
    expect(injected.missing).toContain("safe-skill");
    expect(injected.warnings.some((w) => w.includes("canonical path") || w.includes("sensitive"))).toBe(true);
  });

  it("validates worktree taskId containment, cleans up via .git fallback after restart, and canonicalizes symlinked execDir in write audit", async () => {
    const base = makeTmp("aom-wt-audit-");
    const repo = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    initGitRepo(repo, { "src/a.ts": "export const a = 1;\n" });

    // Path traversal taskId must be rejected
    expect(() => createCoderWorktree(repo, dataDir, "../escape")).toThrow(/Invalid taskId/i);

    // Valid worktree created, then cleaned up via a fresh TaskRunner (simulating post-restart without repoRoot in memory)
    const wt = createCoderWorktree(repo, dataDir, "tsk_valid123");
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    const dummyClient = {} as unknown as OpenCodeClient;
    const cooldowns = new ProviderCooldownTracker();
    const freshRunner = new TaskRunner({
      dataDir,
      getClient: async () => dummyClient,
      models: new ModelCatalogService({ client: dummyClient, cooldowns }),
      cooldowns,
      runLogs: new RunLogStore(dataDir),
    });
    const cleaned = freshRunner.cleanupWorktree("tsk_valid123");
    expect(cleaned.removed).toBe(true);
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    const listOut = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
    expect(listOut).not.toContain("tsk_valid123");

    // Pre-dirty write audit matches files when execDir is accessed through a symlink
    fs.writeFileSync(path.join(repo, "src/a.ts"), "export const a = 2;\n");
    const symlinkRepo = path.join(base, "repo-link");
    fs.symlinkSync(repo, symlinkRepo);
    const snap = capturePreDirtySnapshot(symlinkRepo);
    const fakeClient = {
      getSessionDiff: async () => [{ path: "src/a.ts" }],
    } as unknown as OpenCodeClient;
    const warnings: string[] = [];
    const audit = await auditSessionFiles(
      { tasks: new Map(), fileLocks: new FileOwnershipLockManager() } as unknown as RunnerState,
      {
        client: fakeClient,
        managed: {
          taskId: "tsk_audit",
          cwd: symlinkRepo,
          workspaceRoots: [symlinkRepo],
          startedAt: Date.now(),
        } as ManagedTask,
        sessionId: "ses_audit",
        baseRole: "coder",
        execDir: symlinkRepo,
        allowedWriteGlobs: ["**/*"],
        preDirtySnapshot: snap,
        warnings,
      },
    );
    expect(audit.filesChanged).toEqual([]);
    expect(audit.boundaryViolation).toBe(false);
  });

  it("preserves tokens/cost across retries, skillsInjected on timeout, filters reused-session failures & errored shell tools, and bounds resume prep", async () => {
    const dataDir = makeTmp("aom-run-reg-data-");
    const workDir = makeTmp("aom-run-reg-work-");
    setupModelsConfig(dataDir);

    const listeners = new Set<(ev: OpenCodeEvent) => void>();
    const emit = (ev: OpenCodeEvent) => {
      for (const l of listeners) l(ev);
    };
    let seq = 0;
    let mode: "retry" | "timeout" | "reuse" | "resume_hang" = "retry";
    let reusePrompted = false;

    const mockClient = {
      listAgents: async () => [],
      listSkills: async () => [],
      listActiveSessions: async () => [],
      listModels: async (): Promise<ModelInfo[]> => [
        { id: "mock/m1", providerID: "mock", modelID: "m1", name: "M1", isFree: true, supportsTools: true, variants: [] },
        { id: "mock/m2", providerID: "mock", modelID: "m2", name: "M2", isFree: true, supportsTools: true, variants: [] },
      ],
      getDefaultModel: async () => null,
      createSession: async (_body: unknown, signal?: AbortSignal) => {
        if (mode === "resume_hang") {
          return new Promise<{ id: string }>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted by prepTimer")), { once: true });
          });
        }
        return { id: `ses_reg_${++seq}` };
      },
      putSessionInstruction: async () => undefined,
      promptSession: async (sid: string) => {
        if (mode === "retry") {
          if (sid === "ses_reg_1") {
            setTimeout(() => {
              emit({ type: "session.execution.failed", sessionID: sid, properties: { error: "429 rate limit exceeded" } });
            }, 10);
          } else {
            setTimeout(() => emit({ type: "session.idle", sessionID: sid }), 10);
          }
        } else if (mode === "reuse") {
          reusePrompted = true;
          // Emit a stale failure BEFORE promptSession resolves (promptAccepted === false)
          emit({ type: "session.execution.failed", sessionID: sid, properties: { error: "stale prior failure" } });
          await new Promise((r) => setTimeout(r, 15));
          setTimeout(() => {
            // Permission-rejected shell call (errored with NO exit code) must not enter verifiedCommands
            emit({
              type: "session.tool.completed",
              sessionID: sid,
              properties: {
                tool: "bash",
                status: "error",
                input: { command: "rm -rf /" },
                error: "permission denied",
              },
            });
            // Real executed command with numeric exitCode must be recorded
            emit({
              type: "session.tool.completed",
              sessionID: sid,
              properties: {
                tool: "bash",
                status: "completed",
                input: { command: "npm test" },
                metadata: { exitCode: 0 },
              },
            });
            emit({ type: "session.idle", sessionID: sid });
          }, 15);
        }
      },
      waitSession: async () => new Promise<void>(() => undefined),
      getSessionContext: async (sid: string) => {
        if (sid === "ses_reg_1") {
          return [
            {
              info: { id: "msg_1", role: "assistant", cost: 0.05, tokens: { input: 100, output: 50 } },
              parts: [{ type: "text", text: "partial" }],
            },
          ];
        }
        const msgs = [
          {
            info: { id: "msg_2", role: "assistant", cost: 0.02, tokens: { input: 40, output: 20 } },
            parts: [{ type: "text", text: "done ok" }],
          },
        ];
        if (mode === "reuse" && reusePrompted) {
          msgs.push({
            info: { id: "msg_3", role: "assistant", cost: 0.01, tokens: { input: 20, output: 10 } },
            parts: [{ type: "text", text: "verified tests passed" }],
          });
        }
        return msgs;
      },
      getSessionDiff: async () => [],
      interruptSession: async () => ({ interrupted: true }),
      updateSession: async () => undefined,
      replyPermission: async () => undefined,
      subscribeEvents: (fn: (ev: OpenCodeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    } as unknown as OpenCodeClient;

    const cooldowns = new ProviderCooldownTracker();
    const models = new ModelCatalogService({ client: mockClient, cooldowns });
    const runLogs = new RunLogStore(dataDir);
    const runner = new TaskRunner({ dataDir, getClient: async () => mockClient, models, cooldowns, runLogs });

    // 1. Retryable failed attempt preserves tokens & cost into final result (using coder so step 2 can steer/reuse it)
    mode = "retry";
    const retryRes = await runner.runSync(
      { role: "coder", prompt: "inspect repo", cwd: workDir },
      { mcpRoots: [workDir] },
    );
    expect(retryRes.status).toBe("completed");
    expect(retryRes.modelUsed).toBe("mock/m2");
    expect(retryRes.tokens.input).toBe(140);
    expect(retryRes.tokens.output).toBe(70);
    expect(retryRes.costUsd).toBeCloseTo(0.07, 5);

    // 2. Reused session (via steerTask) ignores stale failure before promptAccepted and skips errored shell tool with no exitCode
    mode = "reuse";
    await runner.steerTask(retryRes.taskId, "verify tests", "steer", 3000, [workDir]);
    const reuseWaited = await runner.waitTasks([retryRes.taskId], { timeoutMs: 3000 });
    const reuseRes = reuseWaited.completed[0];
    expect(reuseRes?.status).toBe("completed");
    expect(reuseRes?.structured?.verification?.verifiedCommands?.map((c) => c.command)).toEqual(["npm test"]);

    // 3. Timed-out task preserves skillsInjected
    mode = "timeout";
    const toRes = await runner.runSync(
      { role: "explorer", prompt: "slow check", cwd: workDir, timeoutMs: 80 },
      { mcpRoots: [workDir] },
    );
    expect(toRes.status).toBe("timed_out");
    expect(toRes.skillsInjected).toContain("codebase-investigation");

    // 4. Resume prep phase respects timeoutMsOverride when policy-rotated session creation hangs
    mode = "resume_hang";
    applyRoleConfigPatch({
      dataDir,
      scope: "user",
      role: "coder",
      mode: "replace",
      patch: { agent: "custom-agent" },
    });
    const started = Date.now();
    await expect(runner.steerTask(retryRes.taskId, "continue", "steer", 100, [workDir])).rejects.toThrow(
      /aborted by prepTimer|cancelled/i,
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
