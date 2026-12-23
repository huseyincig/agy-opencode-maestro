import { describe, expect, it } from "vitest";
import {
  buildRoleInstructions,
  compileRolePermissions,
  expandShellPatternVariants,
  intersectWriteScopes,
} from "../src/roles.js";
import { ROLE_NAMES } from "../src/types.js";

function wildcardMatches(value: string, pattern: string): boolean {
  const regex = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${regex}$`).test(value);
}

describe("Slice S2: Python safe pre-flag variants", () => {
  it("expands python -m verification patterns with safe isolation flags and never emits -c variants", () => {
    const unittestVariants = expandShellPatternVariants("python3 -m unittest*");
    expect(unittestVariants).toContain("python3 -I -m unittest*");
    expect(unittestVariants).toContain("python3 -B -m unittest*");
    expect(unittestVariants).toContain("python3 -I -B -m unittest*");
    expect(unittestVariants).toContain("python3 -B -I -m unittest*");

    const pytestVariants = expandShellPatternVariants("python3 -m pytest*");
    expect(pytestVariants).toContain("python3 -B -m pytest*");

    const pyCompileVariants = expandShellPatternVariants("python -m py_compile*");
    expect(pyCompileVariants).toContain("python -I -m py_compile*");

    const allPythonVariants = [
      ...unittestVariants,
      ...pytestVariants,
      ...pyCompileVariants,
    ];
    expect(allPythonVariants.some((v) => v.includes(" -c"))).toBe(false);
    expect(unittestVariants).not.toContain("python3 -O -m unittest*");
    expect(pytestVariants).not.toContain("python3 -O -m pytest*");
    expect(allPythonVariants.some((v) => /\s-O(?:\s|$)/.test(v))).toBe(false);
  });

  it("emits python safe-flag allow rules while keeping -c inline execution denied at the final floor", () => {
    const coder = compileRolePermissions("coder", {});
    const lastShellAllowIdx = coder.reduce(
      (acc, rule, index) =>
        rule.action === "shell" && rule.effect === "allow" ? index : acc,
      -1,
    );

    for (const allowed of [
      "python3 -I -m unittest*",
      "python3 -B -m pytest*",
      "python3 -I -B -m unittest*",
    ]) {
      const idx = coder.findIndex(
        (rule) =>
          rule.action === "shell" &&
          rule.resource === allowed &&
          rule.effect === "allow",
      );
      expect(idx, `expected allow rule for ${allowed}`).toBeGreaterThan(-1);
      expect(idx).toBeLessThanOrEqual(lastShellAllowIdx);
    }

    for (const denied of ["python3 * -c*", "python3 -c*", "*/python3 -c*", "*|python3 * -c*"]) {
      const idx = coder.findIndex(
        (rule) =>
          rule.action === "shell" &&
          rule.resource === denied &&
          rule.effect === "deny",
      );
      expect(idx, `expected deny rule for ${denied}`).toBeGreaterThan(lastShellAllowIdx);
    }

    expect(
      coder.some(
        (rule) =>
          rule.action === "shell" &&
          rule.effect === "allow" &&
          rule.resource !== undefined &&
          /(?:^|\s)-c/.test(rule.resource),
      ),
    ).toBe(false);
    expect(
      coder.some(
        (rule) =>
          rule.action === "shell" &&
          rule.effect === "allow" &&
          rule.resource !== undefined &&
          /(?:^|\s)-O(?:\s|$)/.test(rule.resource),
      ),
    ).toBe(false);
  });

  it("matches broad python inline -c vectors at the final floor while allowing safe verification flags", () => {
    const coder = compileRolePermissions("coder", {});
    const lastShellAllowIdx = coder.reduce(
      (acc, rule, index) =>
        rule.action === "shell" && rule.effect === "allow" ? index : acc,
      -1,
    );
    const lastMatchingShellRule = (command: string) => {
      let matched: { rule: (typeof coder)[number]; idx: number } | undefined;
      coder.forEach((rule, idx) => {
        if (rule.action !== "shell" || !rule.resource) return;
        if (wildcardMatches(command, rule.resource)) matched = { rule, idx };
      });
      return matched;
    };

    for (const command of [
      "python3 -I -B -u -c 'print(1)'",
      "python3 -IB -c 'print(1)'",
      "python3 -X utf8 -c 'print(1)'",
      "/usr/bin/python3 -c 'print(1)'",
      "python3 -I -m pytest tests/|python3 -I -c 'x'",
      "python3 -I -m pytest tests/&&python3 -B -c 'x'",
    ]) {
      const matched = lastMatchingShellRule(command);
      expect(matched, `expected deny floor match for ${command}`).toBeDefined();
      expect(matched!.rule.effect, `expected last match to deny ${command}`).toBe("deny");
      expect(matched!.idx, `expected final-floor deny for ${command}`).toBeGreaterThan(lastShellAllowIdx);
    }

    for (const allowed of [
      "python3 -I -m unittest*",
      "python3 -B -m pytest*",
      "python3 -I -B -m unittest*",
    ]) {
      const idx = coder.findIndex(
        (rule) =>
          rule.action === "shell" &&
          rule.resource === allowed &&
          rule.effect === "allow",
      );
      expect(idx, `expected allow rule for ${allowed}`).toBeGreaterThan(-1);
      expect(idx).toBeLessThanOrEqual(lastShellAllowIdx);
    }
  });
});

describe("Slice S2: explicit agent deny floor", () => {
  it("emits an agent deny rule at the final floor for every role", () => {
    for (const role of ROLE_NAMES) {
      const rules = compileRolePermissions(role, {});
      const lastAllowIdx = rules.reduce(
        (acc, rule, index) => (rule.effect === "allow" ? index : acc),
        -1,
      );
      const agentDenyIdx = rules.reduce(
        (acc, rule, index) =>
          rule.action === "agent" &&
          rule.resource === "*" &&
          rule.effect === "deny"
            ? index
            : acc,
        -1,
      );
      expect(
        agentDenyIdx,
        `expected final-floor agent deny for ${role}`,
      ).toBeGreaterThan(lastAllowIdx);
    }
  });

  it("blocks MCP extraMcpAllows escalation named agent", () => {
    const rules = compileRolePermissions("coder", {
      extraMcpAllows: ["agent", "AGENT"],
    });
    expect(
      rules.some(
        (rule) =>
          rule.action.toLowerCase() === "agent" && rule.effect === "allow",
      ),
    ).toBe(false);
    expect(
      rules.some(
        (rule) =>
          rule.action === "agent" &&
          rule.resource === "*" &&
          rule.effect === "deny",
      ),
    ).toBe(true);
  });
});

describe("Slice S2: writer writeScope hint and coder native-search guidance", () => {
  it("keeps writer rejection for /** while appending a Markdown narrowing hint", () => {
    expect(() =>
      intersectWriteScopes(["*.md", "**/*.md"], ["skills/foo/**"]),
    ).toThrow(/Task writeScope \[skills\/foo\/\*\*\] exceeds/);
    try {
      intersectWriteScopes(["*.md", "**/*.md"], ["skills/foo/**"]);
      expect.unreachable("expected writeScope rejection");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain(
        'Hint: for Markdown-only roles, narrow directory globs to "skills/foo/**/*.md".',
      );
    }

    expect(() =>
      intersectWriteScopes(["src/**"], ["skills/foo/**"]),
    ).toThrow(/Task writeScope \[skills\/foo\/\*\*\] exceeds/);
    try {
      intersectWriteScopes(["src/**"], ["skills/foo/**"]);
      expect.unreachable("expected writeScope rejection");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain("Hint:");
    }
  });

  it("includes native read/grep/glob/list and separate-command guidance in coder instructions", () => {
    const instr = buildRoleInstructions("coder", {
      outputFormat: "structured",
      allowedShellPatterns: ["npm test*"],
    });
    expect(instr).toContain("native");
    expect(instr).toContain("`read`");
    expect(instr).toContain("`grep`");
    expect(instr).toContain("`glob`");
    expect(instr).toContain("`list`");
    expect(instr).toContain("`rg`");
    expect(instr).toContain("`ls`");
    expect(instr).toContain("separate shell calls");
    expect(instr).toContain("`&&`");

    const defaultInstr = buildRoleInstructions("coder", {
      outputFormat: "structured",
    });
    expect(defaultInstr).toContain("`grep`");
    expect(defaultInstr).toContain("`glob`");
    expect(defaultInstr).toContain("separate shell calls");
    expect(defaultInstr).toContain("`&&`");
  });
});
