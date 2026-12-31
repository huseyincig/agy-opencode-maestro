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
    expect(res.fenced).toContain("Excluded from patch body by lockfile/build/path filters (2)");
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

  it("excludes dist/ and build/ output by default and includes it when excludeLockfiles is false", () => {
    fs.mkdirSync(path.join(repoDir, "apps", "web", "build"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "apps", "web", "build", "out.js"), "console.log('generated-build');\n");
    fs.writeFileSync(path.join(repoDir, "dist", "bundle.js"), "console.log('generated-dist');\n");
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 4;\n");

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree" });
    expect(res.fenced).toContain("export const version = 4;");
    expect(res.fenced).not.toContain("generated-dist");
    expect(res.fenced).not.toContain("generated-build");
    expect(res.fenced).toContain("apps/web/build/out.js");

    const included = captureReviewerGitDiff(repoDir, { mode: "working-tree", excludeLockfiles: false });
    expect(included.fenced).toContain("generated-dist");
    expect(included.fenced).toContain("generated-build");
  });

  it("keeps source files ahead of bulky assets when the diff exceeds maxChars", () => {
    fs.mkdirSync(path.join(repoDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "assets", "big.svg"), "<svg/>\n");
    fs.writeFileSync(path.join(repoDir, "src", "logic.ts"), "export const logic = 0;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "assets"]);
    const paths = Array.from({ length: 400 }, (_, i) => `<path id="p${i}" d="M0 0L${i} ${i}"/>`).join("\n");
    fs.writeFileSync(path.join(repoDir, "assets", "big.svg"), `<svg>\n${paths}\n</svg>\n`);
    fs.writeFileSync(path.join(repoDir, "src", "logic.ts"), "export const logic = 1;\n");

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree", maxChars: 4_000 });
    expect(res.warning).toContain("truncated at 4000 chars");
    expect(res.fenced).toContain("+export const logic = 1;");
    expect(res.fenced).toContain("Omitted patch bodies (1 file(s)): assets/big.svg");
    expect(res.fenced).not.toContain('<path id="p0"');
  });

  it("keeps source files when the whole patch overflows the git capture buffer", () => {
    fs.mkdirSync(path.join(repoDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "assets", "huge.svg"), "<svg/>\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "asset"]);
    fs.writeFileSync(path.join(repoDir, "assets", "huge.svg"), `${"x".repeat(80)}\n`.repeat(70_000));
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 5;\n");

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree", maxChars: 8_000 });
    expect(res.warning).toContain("truncated");
    expect(res.fenced).toContain("+export const version = 5;");
  });

  it("keeps handwritten source under nested src/build/ while excluding root and package build output", () => {
    const write = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(repoDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, rel), content);
    };
    write("packages/cli/src/build/compiler.ts", "export const compiler = 'handwritten-source';\n");
    write("packages/app/dist/index.js", "console.log('generated-package-dist');\n");
    write("dist/bundle.js", "console.log('generated-root-dist');\n");

    const res = captureReviewerGitDiff(repoDir, { mode: "working-tree" });
    expect(res.fenced).toContain("handwritten-source");
    expect(res.fenced).not.toContain("generated-package-dist");
    expect(res.fenced).not.toContain("generated-root-dist");
    expect(res.fenced).toContain("Excluded untracked files by lockfile/build/path filters (1): packages/app/dist/index.js");
    expect(res.fenced).toContain("Excluded from patch body by lockfile/build/path filters (1): dist/bundle.js");
  });

  it.each(["file-to-directory", "directory-to-file"])(
    "never leaks config/.env through per-file overflow recapture on a %s transition",
    (transition) => {
      const secret = Array.from({ length: 20 }, (_, i) => `SETTING_${i}=floor-canary-${i}`).join("\n");
      const config = path.join(repoDir, "config");
      const writeSecretDir = () => {
        fs.mkdirSync(config);
        fs.writeFileSync(path.join(config, ".env"), `${secret}\n`);
      };
      const writePlainFile = () => fs.writeFileSync(config, `${secret.replaceAll("floor-canary", "public")}\nfloor-canary-0\n`);
      const [before, after] = transition === "file-to-directory" ? [writePlainFile, writeSecretDir] : [writeSecretDir, writePlainFile];

      before();
      fs.writeFileSync(path.join(repoDir, "zz-huge.svg"), "<svg/>\n");
      git(repoDir, ["add", "-f", "."]);
      git(repoDir, ["commit", "-q", "-m", "before"]);
      fs.rmSync(config, { recursive: true });
      after();
      fs.writeFileSync(path.join(repoDir, "zz-huge.svg"), `${"x".repeat(80)}\n`.repeat(70_000));
      git(repoDir, ["add", "-f", "-A", "config"]);

      const res = captureReviewerGitDiff(repoDir, { mode: "working-tree", maxChars: 8_000 });
      expect(res.warning).toContain("truncated");
      expect(res.fenced).toContain("diff --git a/config b/config\n");
      expect(res.fenced).not.toContain("diff --git a/config/.env");
      expect(res.fenced).not.toMatch(/SETTING_\d+=floor-canary/);
    },
  );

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
