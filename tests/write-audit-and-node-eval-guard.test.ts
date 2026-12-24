import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileRolePermissions } from "../src/roles/permissions.js";
import { auditSessionFiles } from "../src/runner/write-audit.js";
import type { PermissionRule } from "../src/types.js";

function wildcardMatches(value: string, pattern: string): boolean {
  const regex = pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${regex}$`).test(value);
}

function evalShell(rules: PermissionRule[], cmd: string): "allow" | "deny" | "ask" {
  let decision: "allow" | "deny" | "ask" = "deny";
  for (const r of rules) {
    if (r.action !== "*" && r.action !== "shell" && r.action !== "bash") continue;
    if (wildcardMatches(cmd, r.resource)) decision = r.effect;
  }
  return decision;
}

describe("node inline-eval deny floor & ephemeral tool-cache write-audit filtering", () => {
  const tmpDirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  it("blocks node --test -e / --eval / -p / --print bypasses while preserving legitimate node --test and --check", () => {
    const defaultRules = compileRolePermissions("coder");
    const wsSafeRules = compileRolePermissions("coder", { allowedShellPatterns: ["workspace-safe"] });

    for (const rules of [defaultRules, wsSafeRules]) {
      // Exact live bypass seen in production logs + variants
      expect(evalShell(rules, 'node --test -e "require(\'node:fs\').rmSync(\'foo\')"')).toBe("deny");
      expect(evalShell(rules, "/usr/bin/node --test -e 'console.log(1)'")).toBe("deny");
      expect(evalShell(rules, "node --test --eval='process.exit(0)'")).toBe("deny");
      expect(evalShell(rules, "node --test --eval 'process.exit(0)'")).toBe("deny");
      expect(evalShell(rules, "node --check -p '1+1'")).toBe("deny");
      expect(evalShell(rules, "node --test --print 'process.env'")).toBe("deny");
      expect(evalShell(rules, "node -pe 'process.env'")).toBe("deny");
      expect(evalShell(rules, "NODE_ENV=test node --test -e '1'")).toBe("deny");

      // Legitimate verification commands remain allowed
      expect(evalShell(rules, "node --test tests/sample.test.ts")).toBe("allow");
      expect(evalShell(rules, "node --import ./loader.mjs --test tests/sample.test.ts")).toBe("allow");
      expect(evalShell(rules, "node --check src/index.ts")).toBe("allow");
    }
  });

  it("ignores passive ephemeral tool-cache artifacts (__pycache__, .pytest_cache, *.tsbuildinfo) in git diff while still catching explicit writes", async () => {
    const repo = makeTmp("aom-cache-audit-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "mcps/oc-gimp/src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "mcps/oc-krita/pykrita/__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".pytest_cache"), { recursive: true });
    fs.writeFileSync(path.join(repo, "mcps/oc-gimp/src/index.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(repo, "mcps/oc-krita/pykrita/__pycache__/ops.cpython-314.pyc"), "bytecode");
    fs.writeFileSync(path.join(repo, ".pytest_cache/README.md"), "cache");
    fs.writeFileSync(path.join(repo, "tsconfig.tsbuildinfo"), "{}");

    const fakeState = {
      tasks: new Map(),
      fileLocks: { resolveLockRoot: (cwd: string) => cwd },
    };
    const managed = {
      taskId: "tsk_cache_1",
      baseRole: "coder",
      cwd: repo,
      workspaceRoots: [repo],
      startedAt: Date.now() - 1000,
      writeScope: ["mcps/oc-gimp/src/index.ts"],
      allowedWriteGlobs: ["**/*"],
      confirmedTouchedPaths: new Set<string>(),
    };
    const fakeClient = {
      getSessionDiff: async () => [
        { path: "mcps/oc-gimp/src/index.ts" },
        { path: "mcps/oc-krita/pykrita/__pycache__/ops.cpython-314.pyc" },
        { path: ".pytest_cache/README.md" },
        { path: "tsconfig.tsbuildinfo" },
      ],
    };

    const warnings: string[] = [];
    const cleanRes = await auditSessionFiles(fakeState as never, {
      client: fakeClient as never,
      managed: managed as never,
      sessionId: "ses_1",
      baseRole: "coder",
      execDir: repo,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["mcps/oc-gimp/src/index.ts"],
      sessionTouchedPaths: ["mcps/oc-gimp/src/index.ts"],
      warnings,
    });
    expect(cleanRes.boundaryViolation).toBe(false);
    expect(cleanRes.filesChanged).toEqual(["mcps/oc-gimp/src/index.ts"]);
    expect(warnings).toEqual([]);

    // Explicit direct write to a cache path outside scope MUST STILL fail boundary audit
    const directWarnings: string[] = [];
    const directRes = await auditSessionFiles(fakeState as never, {
      client: fakeClient as never,
      managed: managed as never,
      sessionId: "ses_1",
      baseRole: "coder",
      execDir: repo,
      allowedWriteGlobs: ["**/*"],
      writeScope: ["mcps/oc-gimp/src/index.ts"],
      sessionTouchedPaths: [
        "mcps/oc-gimp/src/index.ts",
        "mcps/oc-krita/pykrita/__pycache__/ops.cpython-314.pyc",
      ],
      warnings: directWarnings,
    });
    expect(directRes.boundaryViolation).toBe(true);
    expect(directWarnings.some((w) => w.includes("ops.cpython-314.pyc"))).toBe(true);
  });
});
