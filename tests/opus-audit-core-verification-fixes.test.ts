import { describe, expect, it } from "vitest";
import { evaluateOutputContract } from "../src/output-contract.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import {
  canonicalVerificationTarget,
  isCliUsageProbeFailure,
  isReadOnlyInspectionCommand,
  summarizeExitEvidence,
  supersedesPrevious,
} from "../src/structured-verification.js";

const jsonBlock = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function assistantMessage(id: string, parts: unknown[], extraInfo: Record<string, unknown> = {}) {
  return {
    info: {
      id, role: "assistant", cost: 0.01,
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      ...extraInfo,
    },
    parts,
  };
}

describe("core verification: no-op and named test scripts cannot clear failures", () => {
  it("classifies test-runner no-op flags as family other", () => {
    for (const command of [
      "npx vitest --version", "npx vitest -V", "npx vitest --help", "npx vitest -h",
      "npx vitest --list", "npx vitest --list-tests", "npx vitest --show-config",
      "pytest --collect-only", "pytest --co", "jest --listTests", "node --test --help",
      "npm test -- --version",
    ]) {
      expect(canonicalVerificationTarget(command).family, command).toBe("other");
    }
    // Lowercase -v is a real verbose run flag, not a version no-op.
    expect(canonicalVerificationTarget("pytest -v tests/test_app.py").family).toBe("test");
  });

  it("classifies no-op flags on typecheck, lint, build, and quoted flag tokens as other", () => {
    for (const command of [
      "npx tsc --version", "npx tsc -V", "npx tsc -v", "npx vue-tsc -v",
      "npx eslint --help", "npx eslint -v", "npx oxlint -v", "npx biome -v", "npx prettier -v",
      "npx jest -v", "npx vitest -v", "npx jest --showConfig",
      "npm run typecheck -- --version", "npm run lint -- --help",
      "npm run build -- --help", "cargo build --help", "go build -h", "dotnet build --version",
      "npx jest '--version'", 'npx jest "--version"',
      "npx tsc '--version'", 'npx tsc "--version"', "npx eslint '--help'",
      "npx jest --vers'ion'", "npx jest --versio\\n", "npx jest $'--version'", "npx jest $'\\x2d\\x2dversion'",
      "npm test -- -v", "npm run test:unit -- -v", "npm run typecheck -- -v", "npm run format:check -- -v", "node --test -v",
    ]) {
      expect(canonicalVerificationTarget(command).family, command).toBe("other");
    }
    expect(canonicalVerificationTarget("npx vitest run tests/app.test.ts '--test-name-pattern=foo'")).toMatchObject({
      family: "test", isSuite: false,
    });
    expect(canonicalVerificationTarget("npx vitest run tests/app.test.ts '--test-name-pattern=foo'").key).toContain("filtered:");
  });

  it("treats go test -list as no-op while keeping -v verbose for non-version tools", () => {
    expect(canonicalVerificationTarget("go test -list .").family).toBe("other");
    expect(canonicalVerificationTarget("go test -list=TestFoo").family).toBe("other");
    for (const command of [
      "pytest -v tests/test_app.py", "go test -v", "cargo test -v",
      "mocha -v", "phpunit -v", "python3 -m unittest -v tests/test_app.py",
    ]) {
      expect(canonicalVerificationTarget(command).family, command).toBe("test");
    }
  });

  it("prevents typecheck, lint, and build no-op passes from superseding real failures", () => {
    const summaries = [
      summarizeExitEvidence([
        { command: "npx tsc --noEmit", exitCode: 1, outputExcerpt: "error TS2322" },
        { command: "npx tsc --version", exitCode: 0, outputExcerpt: "Version 5.8.0" },
      ], true),
      summarizeExitEvidence([
        { command: "npx eslint src/app.ts", exitCode: 1, outputExcerpt: "error" },
        { command: "npx eslint --help", exitCode: 0, outputExcerpt: "Usage" },
      ], true),
      summarizeExitEvidence([
        { command: "npm run build", exitCode: 1, outputExcerpt: "build failed" },
        { command: "npm run build -- --help", exitCode: 0, outputExcerpt: "Usage" },
      ], true),
    ];
    for (const summary of summaries) expect(summary.anyFailed).toBe(true);
  });

  it("keys named test:<name> package scripts separately, each a suite for its own script only", () => {
    for (const command of ["npm run test:unit", "pnpm test:unit", "yarn test:unit", "bun test:unit"]) {
      expect(canonicalVerificationTarget(command), command).toMatchObject({
        key: "verify:test:script:test:unit", family: "test", tool: "pkg:test:unit", isSuite: true,
      });
    }
    for (const command of ["npm run test:e2e", "pnpm run test:e2e"]) {
      expect(canonicalVerificationTarget(command), command).toMatchObject({
        key: "verify:test:script:test:e2e", family: "test", tool: "pkg:test:e2e", isSuite: true,
      });
    }
    expect(canonicalVerificationTarget("npm run test:unit -- tests/unit/a.test.ts")).toMatchObject({
      key: "verify:test:script:test:unit:files:tests/unit/a.test.ts", family: "test", files: ["tests/unit/a.test.ts"],
    });
    for (const command of ["npm test", "npm run test"]) {
      expect(canonicalVerificationTarget(command), command).toMatchObject({
        key: "verify:test:pkg:test:suite", family: "test", isSuite: true,
      });
    }
  });

  it("keeps a failed named script when only one of its files is rerun", () => {
    const summary = summarizeExitEvidence([
      { command: "npm run test:unit", exitCode: 1, outputExcerpt: "Tests 1 failed | 0 passed" },
      { command: "npm run test:unit -- tests/unit/a.test.ts", exitCode: 0, outputExcerpt: "Tests 1 passed" },
    ], true);
    expect(summary.anyFailed).toBe(true);
  });

  it("prevents no-op test invocations from superseding a failed suite", () => {
    const noops = [
      "npx vitest --version", "npx vitest --help", "pytest --collect-only", "pytest --co",
      "jest --listTests", "npx vitest --show-config", "node --test --help",
    ];
    for (const noop of noops) {
      const summary = summarizeExitEvidence([
        { command: "npm test", exitCode: 1, outputExcerpt: "Tests 1 failed | 0 passed\nFAIL tests/app.test.ts" },
        { command: noop, exitCode: 0, outputExcerpt: "ok" },
      ], true);
      expect(summary.anyFailed, noop).toBe(true);
      expect(summary.intermediateFailures, noop).toBe(0);
    }
  });

  it("prevents named test scripts from overwriting or superseding each other and the full suite", () => {
    const unit = canonicalVerificationTarget("npm run test:unit");
    const e2e = canonicalVerificationTarget("npm run test:e2e");
    const suite = canonicalVerificationTarget("npm test");
    expect(supersedesPrevious(unit, e2e)).toBe(false);
    expect(supersedesPrevious(e2e, unit)).toBe(false);
    expect(supersedesPrevious(suite, unit)).toBe(false);
    expect(supersedesPrevious(unit, suite)).toBe(true);

    for (const [failed, passed] of [
      ["npm test", "npm run test:unit"],
      ["npm test", "npm run test:e2e"],
      ["npm run test:e2e", "npm run test:unit"],
      ["pnpm test:e2e", "pnpm test:unit"],
    ]) {
      const summary = summarizeExitEvidence([
        { command: failed, exitCode: 1, outputExcerpt: "Tests 1 failed | 0 passed" },
        { command: passed, exitCode: 0, outputExcerpt: "Tests 5 passed" },
      ], true);
      expect(summary.anyFailed, `${failed} vs ${passed}`).toBe(true);
    }
  });
});

describe("core verification: compound read-only commands are not discarded", () => {
  it("rejects unquoted shell control operators and newlines for read-only inspection", () => {
    expect(isReadOnlyInspectionCommand("git status")).toBe(true);
    expect(isReadOnlyInspectionCommand("rg -n foo src/")).toBe(true);
    expect(isReadOnlyInspectionCommand('rg "a;b" src/')).toBe(true);
    expect(isReadOnlyInspectionCommand("git status && npm test")).toBe(false);
    expect(isReadOnlyInspectionCommand("git diff; echo done")).toBe(false);
    expect(isReadOnlyInspectionCommand("git log | head")).toBe(false);
    expect(isReadOnlyInspectionCommand("git log\necho node")).toBe(false);
    expect(isReadOnlyInspectionCommand("wc -l src/a.ts\r\nrm src/a.ts")).toBe(false);
  });

  it("treats unquoted redirects, backticks, and substitution as control operators while allowing $VAR and ${VAR}", () => {
    for (const command of [
      "git status < input.txt", "git status > output.txt", "git log 2> err.log",
      "rg foo `whoami`", "rg foo $(whoami)", "git log <(echo scope)",
      "npm test $(echo suite)", "npm test `echo suite`",
    ]) {
      expect(isReadOnlyInspectionCommand(command), command).toBe(false);
    }
    expect(canonicalVerificationTarget("npm test $(echo suite)").family).toBe("other");
    expect(canonicalVerificationTarget("npm test `echo suite`").family).toBe("other");
    expect(isReadOnlyInspectionCommand("rg $PATTERN src/")).toBe(true);
    expect(isReadOnlyInspectionCommand("rg ${PATTERN} src/")).toBe(true);
    expect(canonicalVerificationTarget("FOO=$BAR npm test")).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test", isSuite: true,
    });
    expect(canonicalVerificationTarget("FOO=${BAR} npm test")).toMatchObject({
      key: "verify:test:pkg:test:suite", family: "test", isSuite: true,
    });
    expect(canonicalVerificationTarget("FOO=$(echo hi) npm test").family).toBe("other");
    expect(canonicalVerificationTarget("FOO=`echo hi` npm test").family).toBe("other");
  });

  it("does not discard a failing compound command as read-only evidence", () => {
    const compound = summarizeExitEvidence([
      { command: "git status && npm test", exitCode: 1, outputExcerpt: "Tests 1 failed | 0 passed" },
    ], true);
    expect(compound.anyFailed).toBe(true);
    expect(compound.intermediateFailures).toBe(0);

    const multiline = summarizeExitEvidence([
      { command: "git status\necho second-command-failed", exitCode: 1 },
    ], true);
    expect(multiline.anyFailed).toBe(true);
  });
});

describe("core verification: real test failures are never dismissed as CLI usage probes", () => {
  const suite = canonicalVerificationTarget("npm test");
  const fileTarget = canonicalVerificationTarget("npx vitest run tests/app.test.ts");

  it("never exempts test suite targets or output indicating tests executed", () => {
    expect(isCliUsageProbeFailure(
      { command: "npm test", exitCode: 1, outputExcerpt: "unknown option" },
      suite,
      new Set(["test"]),
    )).toBe(false);

    for (const marker of [
      "FAIL tests/app.test.ts",
      "PASS tests/app.test.ts",
      "AssertionError: invalid option",
      "Tests 1 failed",
      "Test Files 1 failed",
      "3 passed",
      "1 failed",
      "✓ ok",
      "× fail",
      "❯ tests/app.test.ts",
    ]) {
      expect(
        isCliUsageProbeFailure(
          { command: "npx vitest run tests/app.test.ts", exitCode: 1, outputExcerpt: `unknown option\n${marker}` },
          fileTarget,
          new Set(["test"]),
        ),
        marker,
      ).toBe(false);
    }
  });

  it("recognizes pytest FAILED, mocha failing, and node:test failure/pass summaries as test execution", () => {
    for (const marker of [
      "FAILED tests/test_app.py::test_x",
      "1 failing",
      "# fail 1",
      "# pass 1",
      "not ok 1 - broken test",
    ]) {
      expect(
        isCliUsageProbeFailure(
          { command: "npx vitest run tests/app.test.ts", exitCode: 1, outputExcerpt: `unknown option\n${marker}` },
          fileTarget,
          new Set(["test"]),
        ),
        marker,
      ).toBe(false);
    }
  });

  it("never exempts a node --test suite target via the node exit-9 usage probe shortcut", () => {
    const nodeSuite = canonicalVerificationTarget("node --test --bogus");
    expect(nodeSuite).toMatchObject({ family: "test", isSuite: false });
    expect(isCliUsageProbeFailure(
      { command: "node --test --bogus", exitCode: 9, outputExcerpt: "bad option: --bogus" },
      nodeSuite,
      new Set(["test"]),
    )).toBe(false);
    expect(isCliUsageProbeFailure(
      { command: "node --test --eval '1'", exitCode: 9, outputExcerpt: "either --test or --eval" },
      canonicalVerificationTarget("node --test --eval '1'"),
      new Set(["test"]),
    )).toBe(true);
  });

  it("still recognizes a genuine non-test CLI usage probe", () => {
    const tsc = canonicalVerificationTarget("npx tsc --noEmit --unknown-opt");
    expect(isCliUsageProbeFailure(
      { command: "npx tsc --noEmit --unknown-opt", exitCode: 1, outputExcerpt: "error TS5023: Unknown compiler option" },
      tsc,
      new Set(["typecheck"]),
    )).toBe(true);
  });

  it("keeps a failing suite when its assertion text mentions an invalid option", () => {
    const summary = summarizeExitEvidence([
      {
        command: "npm test", exitCode: 1,
        outputExcerpt: "AssertionError: invalid option handling failed\nFAIL tests/app.test.ts\nTests 1 failed | 0 passed",
      },
      { command: "npx vitest run tests/app.test.ts", exitCode: 0, outputExcerpt: "Tests 5 passed" },
    ], true);
    expect(summary.anyFailed).toBe(true);
    expect(summary.intermediateFailures).toBe(0);
  });
});

describe("output contract scans long output tail for trailing JSON", () => {
  it("finds and validates a fenced JSON contract block at the end of output longer than 64,000 chars", () => {
    const schema = {
      type: "object",
      properties: { status: { type: "string", enum: ["ok"] } },
      required: ["status"], additionalProperties: false,
    };
    const longOutput = `${"A".repeat(70_000)}\n${jsonBlock({ status: "ok" })}`;
    expect(longOutput.length).toBeGreaterThan(64_000);
    expect(evaluateOutputContract(longOutput, schema)).toEqual({ ok: true, data: { status: "ok" } });
  });
});

describe("assistant output extraction recovers Step interrupted artifacts after clean completion", () => {
  it("clears a trailing Step interrupted after a final assistant text response with finish=stop", () => {
    const extracted = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "# Final Report\nAll findings verified." }], { finish: "stop" }),
      assistantMessage("m2", [], { error: { type: "aborted", message: "Step interrupted" } }),
    ]);
    expect(extracted.error).toBeUndefined();
    expect(extracted.text).toContain("# Final Report");
    expect(extracted.lastFinishReason).toBe("stop");
    expect(extracted.recoveredErrors).toHaveLength(1);
    expect(extracted.recoveredErrors?.[0]).toContain("Step interrupted");
  });

  it("ignores a trailing aborted tool step after a clean finish=stop response", () => {
    const extracted = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "# Final Report\nAll findings verified." }], { finish: "stop" }),
      assistantMessage("m2", [
        { type: "tool", tool: "read", id: "t1", state: { status: "completed", input: { filePath: "src/app.ts" } } },
      ], { error: { type: "aborted", message: "Step interrupted" } }),
    ]);
    expect(extracted.error).toBeUndefined();
    expect(extracted.text).toContain("# Final Report");
    expect(extracted.lastFinishReason).toBe("stop");
    expect(extracted.recoveredErrors).toHaveLength(1);
  });

  it("clears an earlier Step interrupted when a later final text response has finish=stop", () => {
    const extracted = extractAssistantOutput([
      assistantMessage("m1", [], { error: { type: "aborted", message: "Step interrupted" } }),
      assistantMessage("m2", [{ type: "text", text: "# Complete Report\nDone." }], { finish: "stop" }),
    ]);
    expect(extracted.error).toBeUndefined();
    expect(extracted.text).toContain("# Complete Report");
    expect(extracted.lastFinishReason).toBe("stop");
    expect(extracted.recoveredErrors).toHaveLength(1);
  });

  it("does not treat non-stop text after recovery as clean completion for a later Step interrupted", () => {
    const extracted = extractAssistantOutput([
      assistantMessage("m1", [], { error: { type: "aborted", message: "Step interrupted" } }),
      assistantMessage("m2", [{ type: "text", text: "Recovered report." }]),
      assistantMessage("m3", [], { error: { type: "aborted", message: "Step interrupted" } }),
    ]);
    expect(extracted.error).toContain("Step interrupted");
    expect(extracted.text).toBe("Recovered report.");
    expect(extracted.recoveredErrors).toHaveLength(1);
  });

  it("resets clean completion on later non-stop messages so subsequent Step interrupted is not falsely recovered", () => {
    for (const extraInfo of [{ finish: "tool-calls" }, { finish: "length" }, {}]) {
      const extracted = extractAssistantOutput([
        assistantMessage("m1", [{ type: "text", text: "Complete report" }], { finish: "stop" }),
        assistantMessage("m2", [{ type: "text", text: "Still working..." }], extraInfo),
        assistantMessage("m3", [], { error: { type: "aborted", message: "Step interrupted" } }),
      ]);
      expect(extracted.error, JSON.stringify(extraInfo)).toContain("Step interrupted");
    }
  });

  it("recovers a same-message Step interrupted when text completed with finish=stop", () => {
    const extracted = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "Complete Report" }], {
        finish: "stop", error: { type: "aborted", message: "Step interrupted" },
      }),
    ]);
    expect(extracted.error).toBeUndefined();
    expect(extracted.text).toContain("Complete Report");
    expect(extracted.lastFinishReason).toBe("stop");
    expect(extracted.recoveredErrors).toHaveLength(1);
  });

  it("does not mask genuine aborted or truncated turns (empty text or finish !== stop)", () => {
    const emptyText = extractAssistantOutput([
      assistantMessage("m1", [], { finish: "stop", error: { type: "aborted", message: "Step interrupted" } }),
    ]);
    expect(emptyText.error).toContain("Step interrupted");

    const truncated = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "Partial report" }], {
        finish: "length", error: { type: "aborted", message: "Step interrupted" },
      }),
    ]);
    expect(truncated.error).toContain("Step interrupted");

    const noStop = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "Partial report" }]),
      assistantMessage("m2", [], { error: { type: "aborted", message: "Step interrupted" } }),
    ]);
    expect(noStop.error).toContain("Step interrupted");

    const nonInterrupt = extractAssistantOutput([
      assistantMessage("m1", [{ type: "text", text: "Complete Report" }], { finish: "stop" }),
      assistantMessage("m2", [], { error: { type: "rate_limit", message: "HTTP 429" } }),
    ]);
    expect(nonInterrupt.error).toContain("429");
  });
});
