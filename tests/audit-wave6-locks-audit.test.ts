import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileOwnershipLockManager, scopesConflict, validateWriteScope } from "../src/locks.js";
import type { OpenCodeClient } from "../src/opencode/client.js";
import { auditCoderDiff, auditWriterDiff } from "../src/roles.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import {
  auditSessionFiles,
  capturePreDirtySnapshot,
  normalizeRelRepoPath,
} from "../src/runner/write-audit.js";
import { captureReviewerGitDiff } from "../src/runner/reviewer-diff.js";

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "initial"]);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeManaged(cwd: string, overrides: Record<string, unknown> = {}): ManagedTask {
  return {
    taskId: "self",
    role: "coder",
    baseRole: "coder",
    cwd,
    writeScopeRecorded: true,
    modelUsed: "mock/model",
    stallThresholdMs: 1000,
    status: "running",
    phase: "executing",
    turnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(),
    startedAt: Date.now() - 2000,
    lastEventAt: Date.now(),
    toolCount: 0,
    recentBreadcrumbs: [],
    abortController: new AbortController(),
    promise: new Promise(() => undefined),
    ...overrides,
  } as unknown as ManagedTask;
}

function makeState(tasks: ManagedTask[] = []): RunnerState {
  return {
    fileLocks: new FileOwnershipLockManager(),
    tasks: new Map(tasks.map((task) => [task.taskId, task])),
  } as unknown as RunnerState;
}

function makeAuditClient(
  diff: Array<{ path?: string; file?: string }>,
  context: unknown[] = [],
): OpenCodeClient {
  return {
    getSessionDiff: async () => diff,
    getSessionContext: async () => context,
  } as unknown as OpenCodeClient;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("wave 6 file lock, write audit and reviewer diff fixes", () => {
  it("F19 keeps recursive wildcard union semantics while enforcing user globs and floors", () => {
    const cwd = makeTmp("aom-f19-");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(cwd, "other.txt"), "hello\n", "utf8");

    expect(auditCoderDiff(cwd, ["other.txt"], ["**/*", "src/a.ts"]).violations).toHaveLength(0);
    expect(auditCoderDiff(cwd, ["other.txt"], ["src/a.ts"]).violations).toHaveLength(1);
    expect(auditWriterDiff(cwd, ["other.txt"], ["**/*.txt"], ["**/*", "src/a.ts"]).violations).toHaveLength(0);

    const narrowed = auditCoderDiff(cwd, ["other.txt"], ["**/*"], ["src/*.ts"]);
    expect(narrowed.violations[0]?.reason).toContain("allowedWriteGlobs");

    const floor = auditCoderDiff(cwd, [".git/config"], ["**/*"]);
    expect(floor.violations[0]?.reason).toContain("floor");
  });

  it("F28 canonicalizes symlinked wildcard prefixes and treats them as overlapping", async () => {
    const ws = makeTmp("aom-f28-");
    fs.mkdirSync(path.join(ws, "real-dir"), { recursive: true });
    fs.writeFileSync(path.join(ws, "real-dir", "a.ts"), "export const a = 1;\n", "utf8");
    fs.symlinkSync(path.join(ws, "real-dir"), path.join(ws, "alias-dir"), "dir");

    expect(validateWriteScope(ws, ["alias-dir/**"])).toEqual(["real-dir/**"]);
    expect(scopesConflict(validateWriteScope(ws, ["alias-dir/**"]), validateWriteScope(ws, ["real-dir/**"]))).toBe(true);

    const locks = new FileOwnershipLockManager();
    const releaseAlias = await locks.acquire(ws, ["alias-dir/**"]);
    let realAcquired = false;
    const pendingReal = locks.acquire(ws, ["real-dir/**"]).then((release) => {
      realAcquired = true;
      return release;
    });
    await delay(30);
    expect(realAcquired).toBe(false);
    releaseAlias();
    const releaseReal = await pendingReal;
    expect(realAcquired).toBe(true);
    releaseReal();
  });

  it("F40 preserves significant leading/trailing whitespace in lock and repo paths", async () => {
    const ws = makeTmp("aom-f40-");
    fs.writeFileSync(path.join(ws, "keep.txt"), "keep\n", "utf8");

    expect(normalizeRelRepoPath(ws, " padded.txt ")).toBe(" padded.txt ");
    expect(normalizeRelRepoPath(ws, "a ")).not.toBe(normalizeRelRepoPath(ws, "a"));
    expect(validateWriteScope(ws, [" padded.txt "])).toEqual([" padded.txt "]);
    expect(scopesConflict(validateWriteScope(ws, ["a"]), validateWriteScope(ws, ["a "]))).toBe(false);

    const locks = new FileOwnershipLockManager();
    const releaseA = await locks.acquire(ws, ["a"]);
    const releaseSpaced = await locks.acquire(ws, ["a "]);
    releaseSpaced();
    releaseA();
  });

  it("F42 shares lock conflicts across changed workspace-root sets", async () => {
    const ws = makeTmp("aom-f42-");
    const sub = path.join(ws, "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "file.txt"), "one\n", "utf8");

    const locks = new FileOwnershipLockManager();
    const releaseFirst = await locks.acquire(sub, ["file.txt"], undefined, [ws]);
    let secondAcquired = false;
    const pendingSecond = locks.acquire(sub, ["file.txt"], undefined, [sub]).then((release) => {
      secondAcquired = true;
      return release;
    });
    await delay(30);
    expect(secondAcquired).toBe(false);
    releaseFirst();
    const releaseSecond = await pendingSecond;
    expect(secondAcquired).toBe(true);
    releaseSecond();
  });

  it("F45 falls back to entry.file when entry.path is empty", async () => {
    const cwd = makeTmp("aom-f45-");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "ok.ts"), "export const ok = 1;\n", "utf8");
    fs.writeFileSync(path.join(cwd, "unauthorized.txt"), "nope\n", "utf8");

    const state = makeState();
    const managed = makeManaged(cwd);
    const result = await auditSessionFiles(state, {
      client: makeAuditClient([{ path: "", file: "unauthorized.txt" }]),
      managed,
      sessionId: "ses_self",
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/**"],
      warnings: [],
    });
    expect(result.filesChanged).toContain("unauthorized.txt");
    expect(result.boundaryViolation).toBe(true);

    const nonEmpty = await auditSessionFiles(state, {
      client: makeAuditClient([{ path: "src/ok.ts", file: "unauthorized.txt" }]),
      managed,
      sessionId: "ses_self",
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/**"],
      warnings: [],
    });
    expect(nonEmpty.filesChanged).toEqual(["src/ok.ts"]);
    expect(nonEmpty.boundaryViolation).toBe(false);
  });

  it("F69 detects same-size, mtime-preserving edits to pre-dirty files over 2 MiB", async () => {
    const cwd = makeTmp("aom-f69-");
    initGitRepo(cwd);
    const bigPath = path.join(cwd, "big.bin");
    const size = 2 * 1024 * 1024 + 1024;
    fs.writeFileSync(bigPath, "seed\n", "utf8");
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-q", "-m", "add big"]);

    fs.writeFileSync(bigPath, "A".repeat(size), "utf8");
    const snapshot = capturePreDirtySnapshot(cwd);
    expect(snapshot.has("big.bin")).toBe(true);

    const before = fs.statSync(bigPath);
    fs.writeFileSync(bigPath, "B".repeat(size), "utf8");
    fs.utimesSync(bigPath, before.atime, before.mtime);
    const after = fs.statSync(bigPath);
    expect(after.size).toBe(before.size);

    const result = await auditSessionFiles(makeState(), {
      client: makeAuditClient([{ path: "big.bin" }]),
      managed: makeManaged(cwd),
      sessionId: "ses_big",
      baseRole: "coder",
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/**"],
      preDirtySnapshot: snapshot,
      warnings: [],
    });
    expect(result.filesChanged).toContain("big.bin");
    expect(result.boundaryViolation).toBe(true);
  });

  it("F49 ignores stale sibling/peer evidence from before the current turn window", async () => {
    const cwd = makeTmp("aom-f49-");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "src", "current.ts"), "export const c = 1;\n", "utf8");
    fs.writeFileSync(path.join(cwd, "target.ts"), "export const target = 1;\n", "utf8");

    const now = Date.now();
    const staleMs = now - 100_000;
    const recentMs = now - 500;
    const targetAbs = path.join(cwd, "target.ts");
    const context = [
      {
        info: { role: "assistant", time: { created: staleMs } },
        parts: [
          { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: targetAbs } } },
          { type: "text", text: "done" },
        ],
      },
    ];
    const peer = makeManaged(cwd, {
      taskId: "peer",
      writeScope: ["target.ts"],
      sessionId: "ses_peer",
      startedAt: now - 1000,
      finishedAt: now,
    });
    const state = makeState([peer]);
    const base = {
      client: makeAuditClient([{ path: "target.ts" }], context),
      managed: makeManaged(cwd, { taskId: "self", startedAt: now - 2000 }),
      sessionId: "ses_self",
      baseRole: "coder" as const,
      execDir: cwd,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["src/**"],
      warnings: [] as string[],
    };

    const unfiltered = await auditSessionFiles(state, base);
    expect(unfiltered.filesChanged).not.toContain("target.ts");

    const filtered = await auditSessionFiles(state, { ...base, turnStartedAtMs: recentMs });
    expect(filtered.filesChanged).toContain("target.ts");
    expect(filtered.boundaryViolation).toBe(true);

    const freshClaim = await auditSessionFiles(makeState(), {
      ...base,
      turnStartedAtMs: recentMs,
      peerClaims: [{ path: "target.ts", atMs: recentMs }],
    });
    expect(freshClaim.filesChanged).toEqual([]);

    const staleClaim = await auditSessionFiles(makeState(), {
      ...base,
      turnStartedAtMs: recentMs,
      peerClaims: [{ path: "target.ts", atMs: staleMs }],
    });
    expect(staleClaim.filesChanged).toContain("target.ts");
  });

  it("F16 preserves spaced untracked names and reports local caps without global truncation", () => {
    const repo = makeTmp("aom-f16-");
    initGitRepo(repo);

    fs.writeFileSync(path.join(repo, "  spaced name.txt  "), "hello\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "a-long.txt"),
      Array.from({ length: 405 }, (_, i) => `line-${i}`).join("\n"),
      "utf8",
    );
    for (let i = 0; i < 104; i++) {
      fs.writeFileSync(path.join(repo, `file-${String(i).padStart(2, "0")}.txt`), "x\n", "utf8");
    }

    const res = captureReviewerGitDiff(repo, { mode: "working-tree" });
    expect(res.warning).toBeUndefined();
    expect(res.fenced).toContain("  spaced name.txt  ");
    expect(res.fenced).toContain("+hello");
    expect(res.fenced).toContain("Local diff coverage limits");
    expect(res.fenced).toContain("untracked file(s) beyond the 40-file body cap");
    expect(res.fenced).toContain("line(s) beyond the 400-line body cap");
    expect(res.fenced).toContain("untracked filename(s) beyond the 100-name header cap");
    expect(res.fenced).toContain("line-399");
    expect(res.fenced).not.toContain("line-404");
  });
});
