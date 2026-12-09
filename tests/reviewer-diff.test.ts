import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureReviewerGitDiff } from "../src/runner.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("captureReviewerGitDiff lockfile exclusion & stat summary", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-diff-"));
    git(repoDir, ["init", "-q"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    git(repoDir, ["config", "user.name", "Test User"]);

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "apps", "web"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "dist"), { recursive: true });

    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 1;\n");
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3}\n');
    fs.writeFileSync(path.join(repoDir, "apps", "web", "package-lock.json"), '{"lockfileVersion":3}\n');
    fs.writeFileSync(path.join(repoDir, "dist", "bundle.js"), "console.log('old');\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "initial"]);
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it("excludes root and nested lockfiles by default, preserving full source diff without truncation", () => {
    const bigLock = Array.from({ length: 1500 }, (_, i) => `  "pkg-${i}": "1.0.${i}"`).join(",\n");
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), `{\n${bigLock}\n}\n`);
    fs.writeFileSync(path.join(repoDir, "apps", "web", "package-lock.json"), `{\n${bigLock.slice(0, 8000)}\n}\n`);
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 2;\nexport const ok = true;\n");

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree" });
    expect(res.warning).toBeUndefined();
    expect(res.fenced).toContain("### Diff Summary (--stat)");
    expect(res.fenced).toContain("package-lock.json");
    expect(res.fenced).toContain("Excluded from patch body by lockfile/path filters (2)");
    expect(res.fenced).toContain("export const ok = true;");
    expect(res.fenced).not.toContain('"pkg-999"');
  });

  it("includes lockfiles when excludeLockfiles is false and adds read-tool guidance when truncated", () => {
    const bigLock = Array.from({ length: 1500 }, (_, i) => `  "pkg-${i}": "1.0.${i}"`).join(",\n");
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), `{\n${bigLock}\n}\n`);

    const res = captureReviewerGitDiff(repoDir, {
      mode: "working-tree",
      excludeLockfiles: false,
      maxChars: 5_000,
    });
    expect(res.warning).toContain("truncated at 5000 chars");
    expect(res.fenced).toContain("use your read tool to inspect omitted files");
    expect(res.fenced).toContain('"pkg-0"');
  });

  it("supports custom excludePaths safely and ignores invalid/traversal pathspecs", () => {
    fs.writeFileSync(path.join(repoDir, "dist", "bundle.js"), "console.log('new-generated-bundle');\n");
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 3;\n");

    const res = captureReviewerGitDiff(repoDir, {
      mode: "working-tree",
      excludePaths: ["dist/**", ":(icase)src/**", "../escape.ts"],
    });
    expect(res.warning).toBeUndefined();
    expect(res.fenced).toContain("export const version = 3;");
    expect(res.fenced).not.toContain("new-generated-bundle");
    expect(res.fenced).toContain("dist/bundle.js");
  });

  it("handles lockfile-only changes cleanly without falsely reporting no changes", () => {
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), '{"lockfileVersion":3,"updated":true}\n');

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree" });
    expect(res.warning).toContain("excluded by diff filters");
    expect(res.fenced).toContain("package-lock.json");
    expect(res.fenced).toContain("no non-excluded diff hunks");
  });

  it("applies lockfile exclusion on branch mode diffs too", () => {
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    const bigLock = Array.from({ length: 1200 }, (_, i) => `  "dep-${i}": "2.0.${i}"`).join(",\n");
    fs.writeFileSync(path.join(repoDir, "package-lock.json"), `{\n${bigLock}\n}\n`);
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const branchChange = true;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "feature update"]);

    const res = captureReviewerGitDiff(repoDir, { mode: "branch", baseRef: baseSha });
    expect(res.warning).toBeUndefined();
    expect(res.fenced).toContain("export const branchChange = true;");
    expect(res.fenced).not.toContain('"dep-500"');
  });
});
