import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ROLE_DEFINITIONS,
  compileRolePermissions,
  auditWriterDiff,
  buildRoleInstructions,
  matchesGlobPattern,
} from "../src/roles.js";
import { ROLE_NAMES } from "../src/types.js";

describe("roles & permission rulesets", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aom-roles-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defines all 7 specialist roles with expected default models and 1:1 built-in worker skills", () => {
    expect(ROLE_NAMES).toEqual(["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]);
    expect(ROLE_DEFINITIONS.explorer.defaultModel).toBe("opencode-go/beam-contributor#xhigh");
    expect(ROLE_DEFINITIONS.architect.defaultModel).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(ROLE_DEFINITIONS.sentinel.defaultModel).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(ROLE_DEFINITIONS.coder.defaultModel).toBe("opencode-go/deepseek-v4.1-flash#high");
    expect(ROLE_DEFINITIONS.designer.defaultModel).toBe("opencode-go/muse-spark-1.3-contributor#high");
    expect(ROLE_DEFINITIONS.writer.defaultModel).toBe("opencode-go/hy4-flash#high");
    expect(ROLE_DEFINITIONS.vision.defaultModel).toBe("opencode-go/mimo-v2.6-flash");

    expect(ROLE_DEFINITIONS.explorer.defaultSkills).toEqual(["codebase-investigation"]);
    expect(ROLE_DEFINITIONS.architect.defaultSkills).toEqual(["architecture-review"]);
    expect(ROLE_DEFINITIONS.sentinel.defaultSkills).toEqual(["security-assessment"]);
    expect(ROLE_DEFINITIONS.coder.defaultSkills).toEqual(["implementation-verification"]);
    expect(ROLE_DEFINITIONS.designer.defaultSkills).toEqual(["interface-design"]);
    expect(ROLE_DEFINITIONS.writer.defaultSkills).toEqual(["technical-writing"]);
    expect(ROLE_DEFINITIONS.vision.defaultSkills).toEqual(["interface-inspection"]);
  });

  it("compiles deny-by-default rulesets capped by the non-overridable security floor", () => {
    const explorer = compileRolePermissions("explorer", {});
    expect(explorer[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(explorer.some((r) => r.action === "read" && r.effect === "allow")).toBe(true);
    expect(explorer.some((r) => r.action === "websearch" && r.effect === "allow")).toBe(true);
    expect(explorer.some((r) => r.action === "write" && r.effect === "allow")).toBe(false);
    expect(explorer.at(-1)?.effect).toBe("deny");

    const sentinel = compileRolePermissions("sentinel", {});
    expect(sentinel.some((r) => r.action === "lsp" && r.effect === "allow")).toBe(true);
    expect(sentinel.some((r) => r.action === "write" && r.effect === "allow")).toBe(false);
    expect(sentinel.some((r) => r.action === "shell" && r.effect === "allow")).toBe(false);

    const designer = compileRolePermissions("designer", { writeScope: ["src/ui/**"] });
    expect(designer.some((r) => r.action === "write" && r.resource === "src/ui/**" && r.effect === "allow")).toBe(true);
    expect(designer.some((r) => r.action === "shell" && r.effect === "allow")).toBe(true);

    const vision = compileRolePermissions("vision", {});
    expect(vision.some((r) => r.action === "read" && r.effect === "allow")).toBe(true);
    expect(vision.some((r) => r.action === "write" && r.effect === "allow")).toBe(false);
    expect(vision.some((r) => r.action === "shell" && r.effect === "allow")).toBe(false);

    // Non-overridable floor must appear AFTER allow rules (last-match-wins)
    const writer = compileRolePermissions("writer", { allowedWriteGlobs: ["**/*.md", "**/*.ts"] });
    const allowWriteIdx = writer.findIndex((r) => r.action === "write" && r.effect === "allow");
    const denyTsIdx = writer.findIndex((r) => r.action === "write" && r.resource === "**/*.ts" && r.effect === "deny");
    const denyGitIdx = writer.findIndex((r) => r.resource === "**/.git/**" && r.effect === "deny");
    const denySubagentIdx = writer.findIndex((r) => r.action === "subagent" && r.effect === "deny");
    expect(allowWriteIdx).toBeGreaterThan(0);
    expect(denyTsIdx).toBeGreaterThan(allowWriteIdx);
    expect(denyGitIdx).toBeGreaterThan(allowWriteIdx);
    expect(denySubagentIdx).toBeGreaterThan(allowWriteIdx);
  });

  it("audits writer diff for code extensions, .git, secrets, and symlink escapes outside cwd", () => {
    const repo = path.join(tmpDir, "repo");
    const outside = path.join(tmpDir, "outside.md");
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs/guide.md"), "# ok");
    fs.writeFileSync(path.join(repo, "src.ts"), "export {};");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET=1");
    fs.writeFileSync(outside, "# outside");
    fs.symlinkSync(outside, path.join(repo, "docs/link.md"));

    const res = auditWriterDiff(
      repo,
      ["docs/guide.md", "src.ts", ".git/config", ".env", "docs/link.md"],
      ["*.md", "**/*.md"],
    );
    expect(res.allowed).toEqual(["docs/guide.md"]);
    expect(res.violations.map((v) => v.path)).toEqual(["src.ts", ".git/config", ".env", "docs/link.md"]);
  });

  it("matches glob patterns accurately and builds distilled role instructions", () => {
    expect(matchesGlobPattern("README.md", "*.md")).toBe(true);
    expect(matchesGlobPattern("docs/api/ref.md", "**/*.md")).toBe(true);
    expect(matchesGlobPattern("docs/api/ref.ts", "**/*.md")).toBe(false);

    const instr = buildRoleInstructions("architect", {
      outputFormat: "structured",
      contextFiles: ["src/roles.ts"],
      fencedDiff: "===== BEGIN UNTRUSTED GIT DIFF abc =====\ndiff\n===== END UNTRUSTED GIT DIFF abc =====",
    });
    expect(instr).toContain("src/roles.ts");
    expect(instr).toContain("BEGIN UNTRUSTED GIT DIFF abc");
    expect(instr).toMatch(/read-only/i);
    expect(instr).toContain("# Architect — Systems Architect");
    expect(instr).not.toContain("[NEEDS_INPUT]");
    expect(instr).toContain("Gaps/Risks");

    const coderInstr = buildRoleInstructions("coder", { outputFormat: "structured" });
    expect(coderInstr).toContain("never append `[NEEDS_INPUT]` to a completed report");
  });
});
