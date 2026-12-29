import { describe, expect, it } from "vitest";
import { failingTargetsFor, targetCoveredBy } from "../src/runner/verification-repair.js";
import {
  attachFullVerifiedCommands, canonicalVerificationTarget, summarizeExitEvidence, supersedesPrevious,
} from "../src/structured-verification.js";
import { extractStructuredOutput, parseVerifierSummary } from "../src/structured.js";

const rerun = (first: string, second: string) => summarizeExitEvidence([
  { command: first, exitCode: 1 },
  { command: second, exitCode: 0 },
], true);

const PASSING = [{ command: "npx vitest run", exitCode: 0 }];
const verify = (lines: string[], commands = PASSING) =>
  extractStructuredOutput("coder", lines.join("\n"), commands)?.verification;

describe("vitest/jest prefix and directory filter supersession", () => {
  it.each([
    ["npx vitest run tests/doctor-media-extensions.test.ts", "npx vitest run tests/doctor"],
    ["npx vitest run tests/gui-media-playback-ux.test.ts", "npx vitest run tests/gui-"],
    ["npx jest tests/gui-media.test.ts", "npx jest tests/gui-"],
    ["npx vitest run tests/doctor/a.test.ts", "npx vitest run tests/doctor/"],
    ["pytest tests/doctor/test_a.py", "pytest tests/doctor"],
    ["uv run pytest tests/doctor/test_a.py", "uv run pytest tests/doctor"],
    ["go test ./pkg/a", "go test ./pkg/..."],
    ["mocha test/unit/a.spec.js", "mocha test/unit --recursive"],
  ])("%s is superseded by %s", (failing, passing) => {
    expect(rerun(failing, passing).anyFailed).toBe(false);
  });

  it("attaches the tool to test targets", () => {
    expect(canonicalVerificationTarget("npx vitest run tests/doctor")).toMatchObject({ tool: "vitest" });
    expect(canonicalVerificationTarget("npx vitest run")).toMatchObject({ tool: "vitest", isSuite: true });
    expect(canonicalVerificationTarget("npx vitest run tests/a.test.ts -t x")).toMatchObject({ tool: "vitest" });
  });

  it.each([
    ["npx vitest run tests/doctor-media.test.ts", "npx vitest run tests/gui-"],
    ["npx vitest run tests/a.test.ts.snap.test.ts", "npx vitest run tests/a.test.ts"],
    ["pytest tests/doctor_media.py", "pytest tests/doctor"],
    ["node --test tests/doctor-media.test.js", "node --test tests/doctor"],
    ["npx vitest run tests/doctor-media.test.ts", "npx vitest run tests/doctor -t one"],
    ["npx vitest run tests/doctor-media.test.ts", "npx vitest run tests/doctor --grep=one"],
    ["npx vitest run tests/doctor-media.test.ts", "npx vitest run tests/doctor --list"],
    ["npm test -w a -- tests/doctor/a.test.ts", "npm test -w b -- tests/doctor"],
    ["npm test -- tests/doctor/a.test.ts", "npm test -- tests/doctor"],
    // Exclusion, narrowing and sharding flags, in both forms.
    ...[
      "--exclude=tests/a.test.ts", "--exclude tests/a.test.ts", "--ignore=tests/a.test.ts", "--ignore tests/a.test.ts",
      "--ignore-glob=*a*", "--ignore-glob *a*", "--deselect=tests/a.test.ts", "--deselect tests/a.test.ts",
      "--testPathIgnorePatterns=a", "--testPathIgnorePatterns a", "--test-skip-pattern=a", "--test-skip-pattern a",
      "--shard=1/4", "--shard 1/4", "--changed", "--onlyChanged", "--related", "--lastCommit",
      "--failed-first", "--lf", "--last-failed",
    ].flatMap((flag): [string, string][] => [
      ["npx vitest run tests/a.test.ts", `npx vitest run tests/ ${flag}`],
      ["npx vitest run tests/a.test.ts", `npx vitest run ${flag}`],
    ]),
    ["npx vitest run tests/a.test.ts", "npx vitest run --exclude tests/a.test.ts"],
    ["pytest tests/api/test_a.py", "pytest tests/api --ignore=tests/api/test_a.py"],
    // Bare positional filters are not full suites.
    ["npx vitest run", "npx vitest run doctor"],
    ["npx vitest run tests/a.test.ts", "npx vitest run doctor"],
    ["npx jest tests/a.test.ts", "npx jest gui"],
    ["npm test", "npm test -- doctor"],
    ["npm run test:unit", "npm run test:unit -- doctor"],
    ["npx vitest run doctor tests/a.test.ts", "npx vitest run tests/a.test.ts"],
    // Root/dir/project isolation.
    ["npx vitest run", "npx vitest run --root=packages/b"],
    ["npx vitest run", "npx vitest run --root packages/b"],
    ["npx vitest run", "npx vitest run --dir packages/b"],
    ["npx vitest run", "npx vitest run --project unit"],
    ["npx vitest run", "npx vitest run -p unit"],
    ["npx vitest run tests/a.test.ts", "npx vitest run --project=unit"],
    ["npx vitest run --project e2e", "npx vitest run --project unit"],
    ["npm test", "npm test -- --project unit"],
    // Non-recursive and foreign runners.
    ["go test ./pkg/a", "go test ./pkg"],
    ["mocha test/unit/a.spec.js", "mocha test/unit"],
    ["node --test tests/unit/a.test.js", "node --test tests/unit/"],
    ["pytest tests/api/test_x.py", "npx vitest run tests/"],
    ["pytest tests/api/test_x.py", "npx vitest run"],
  ])("%s is NOT superseded by %s", (failing, passing) => {
    expect(rerun(failing, passing).anyFailed).toBe(true);
  });

  it("requires every previous file to be covered", () => {
    const prev = canonicalVerificationTarget("npx vitest run tests/doctor/a.test.ts tests/b.test.ts");
    expect(supersedesPrevious(prev, canonicalVerificationTarget("npx vitest run tests/doctor"))).toBe(false);
    expect(supersedesPrevious(prev, canonicalVerificationTarget("npx vitest run tests/doctor tests/b"))).toBe(true);
  });
});

describe("TDD and repair-turn prose", () => {
  it.each<[string, string[]]>([
    ["intentional failing-test step", [
      "## Verification",
      "The only non-zero exit was the intentional failing-test step before I implemented the change (2 failed).",
      "The final run exited 0 with 74 of 74 tests passing.",
    ]],
    ["intentional step on one line", [
      "## Verification",
      "The 1 failed exit was the intentional failing-test step before I implemented it; the rerun exited 0 with 74 of 74 tests passing.",
    ]],
    ["first run after the fix", [
      "## Verification",
      "First run after the fix: 1 failed, 114 passed.",
      "I fixed the test.",
      "Final: 115 passed, 0 failed",
    ]],
    ["failed before the edits", [
      "## Verification",
      "The new tests failed before the edits (3 failed, 67 passed) and pass now.",
      "Full run: 395/395 tests pass",
    ]],
    ["updated first and failed", [
      "## Verification",
      "Tests were updated first and failed (10 passed, 2 failed), then passed after the edits.",
    ]],
    ["bold before", [
      "## Verification",
      "The 9 failed result matches my test run **before** the fix.",
      "All 40 passed.",
    ]],
    ["markdown table", [
      "| Stage | Result |",
      "|---|---|",
      "| **RED:** | 9 failed, 3 passed |",
      "| **GREEN:** | 12 passed |",
    ]],
    ["RED marker with test exit 0", ["## Outcome", "**RED:** 9 failed.", "The test rerun exited 0."]],
    ["earlier run then clean final", [
      "Run 1: 2 failed, 5 passed",
      "I fixed the assertion.",
      "Run 2: 7 passed, 0 failed",
    ]],
  ])("accepts %s", (_name, lines) => {
    const result = verify(lines);
    expect(result?.ok).toBe(true);
    expect(result?.failed ?? 0).toBe(0);
  });

  it("accepts a single-line recap that carries its own pass claim, but not a bare RED line", () => {
    const recap = "The intentional failing-test step before I implemented it had 2 failed; " +
      "the rerun exited 0 with 74 of 74 tests passing.";
    expect(verify([recap])?.ok).toBe(true);
    expect(verify(["RED: 9 failed."])?.ok).toBe(false);
  });

  it("needs positive evidence before dropping historical counts", () => {
    const lines = ["## Outcome", "Implemented it.", "**RED:** 9 failed."];
    expect(verify(lines)?.ok).toBe(false);
    const result = verify(lines, [{ command: "npx vitest run", exitCode: 1 }, ...PASSING]);
    expect(result?.ok).toBe(true);
    expect(result?.failed).toBeUndefined();
  });

  it("counts only full ratios as passes", () => {
    expect(parseVerifierSummary("395/395 tests pass")?.passed).toBe(395);
    expect(parseVerifierSummary("74 of 74 tests passing")?.passed).toBe(74);
  });

  it.each(["876/877 tests passed", "876 of 877 passed", "876/877 tests pass", "**876/877** tests passing"])(
    "treats the partial ratio %s as a failure",
    (line) => {
      expect(parseVerifierSummary(line)).toMatchObject({ ok: false, passed: 876, failed: 1 });
      expect(verify([line])?.ok).toBe(false);
    },
  );

  it("accepts a ratio whose remainder is reported as skipped", () => {
    expect(verify(["876/877 tests passed, 1 skipped"])?.ok).toBe(true);
  });

  it.each<[string, string[]]>([
    ["partial ratio", ["876 of 877 tests pass and one fails"]],
    ["one GUI test", ["One GUI test still fails"]],
    ["one test", ["All lint checks pass but one test still fails."]],
    ["bare still fails", ["The export path still fails."]],
    ["not green", ["The verification is not green yet."]],
    ["emphasised", ["One test **still** fails."]],
    ["unremediated count", ["## Verification", "2 failed, 3 passed"]],
    ["earlier suite failure without remediation", ["Unit: 2 failed, 3 passed", "Integration: 5 passed, 0 failed"]],
    ["active failure after RED", ["RED: 9 failed.", "2 tests still failing.", "GREEN: 12 passed"]],
    ["first run without remediation", ["First run after the fix: 1 failed, 114 passed."]],
    ["unmarked trailing failure", ["RED: 9 failed.", "GREEN: 12 passed", "Lint: 2 errors"]],
  ])("rejects %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(false);
  });

  it("does not treat fail-closed descriptions as active failures", () => {
    expect(verify(["Unattributed files still fail closed.", "12 passed"])?.ok).toBe(true);
  });

  it("requires passing test evidence to override historical failures", () => {
    expect(verify(["RED: 9 failed."], [{ command: "npm run lint", exitCode: 0 }])?.ok).toBe(false);
  });

  it.each<[string, string[]]>([
    ["two counts on one line", ["9 failed before the fix, 2 failed after it."]],
    ["two counts beside other prose", ["## Verification", "9 failed before the fix, 2 failed after it."]],
    ["mid-sentence red", ["CI is red: 3 failed", "Docs updated."]],
    ["forward-looking before", ["3 failed; more is needed before the changes can work.", "Docs updated."]],
    ["negated exit", ["RED: 4 failed.", "The test run did not exit 0."]],
    ["negated typecheck exit", ["RED: 4 failed.", "Typecheck did not exit 0"]],
    ["never exited", ["RED: 4 failed.", "The test run never exited 0."]],
    ["lint exit", ["RED: 4 failed.", "Lint exited 0."]],
    ["build exit", ["RED: 4 failed.", "The build exited 0."]],
    ["different suites", ["Unit: 2 failed", "Fixed typo", "Integration: 5 passed, 0 failed"]],
    ["remediation before the failure", ["Fixed a typo.", "2 failed, 3 passed", "5 passed, 0 failed"]],
    ["one old test", ["one old test still fails"]],
    ["the check", ["The check still fails"]],
    ["confirmed test", ["Confirmed that one test still fails.", "12 passed"]],
  ])("rejects %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(false);
  });

  it.each(["Lint exited 0.", "Tests exited 0."])("keeps RED failing with only a lint command: %s", (line) => {
    expect(verify(["RED: 4 failed.", line], [{ command: "npm run lint", exitCode: 0 }])?.ok).toBe(false);
  });

  it("accepts expected rejection behaviour described with still fails", () => {
    expect(verify(["Confirmed that an expired token still fails validation.", "12 passed"])?.ok).toBe(true);
  });

  it.each<[string, string[], number]>([
    ["a later line after a clean first line", ["Unit: 5 passed, 0 failed", "Integration: 2 failed, 3 passed"], 2],
    ["a line outside the Tests summary", ["Tests: 5 passed", "Integration: 3 failed"], 3],
    ["every count on one line", ["Unit 1 failed, API 2 failed, 4 errors"], 7],
    ["a label-after-count layout", ["Passed: 5 Failed: 2"], 2],
    ["a count naming tests", ["3 tests failed"], 3],
  ])("aggregates failures from %s", (_name, lines, failed) => {
    expect(parseVerifierSummary(lines.join("\n"))).toMatchObject({ ok: false, failed });
    expect(verify(lines)?.ok).toBe(false);
  });

  it.each([
    "876 out of 877 passed",
    "876 out of 877 tests passed",
    "Passed: 876/877",
    "876/877 unit tests passed",
    "876/877 passed",
    "passed 876 of 877",
    "876 out of 877 GUI tests are passing",
  ])("detects the partial ratio %s", (line) => {
    expect(parseVerifierSummary(line)).toMatchObject({ ok: false, passed: 876, failed: 1 });
    expect(verify([line])?.ok).toBe(false);
  });

  it.each<[string, string[]]>([
    ["generic was broken", ["The latest build was broken: 2 failed.", "12 passed"]],
    ["was broken without an earlier marker", ["The upload path was broken, 2 failed.", "12 passed"]],
    ["current red run", ["The current red run has 2 failed.", "12 passed"]],
    ["labelled typecheck between markers", ["RED: 1 failed", "Typecheck: 4 errors", "GREEN: 12 passed"]],
    ["labelled suite between markers", ["RED: 1 failed", "Integration: 4 failed", "Unit: 12 passed"]],
    ["another suite green", ["E2E RED phase: 4 failed", "Unit: 12 passed"]],
    ["another suite RED below marker", ["RED: Integration: 4 failed", "Unit: 12 passed"]],
    ["unlabelled count before the marker", ["4 errors", "RED: 1 failed", "GREEN: 12 passed"]],
    ["path labels", ["packages/a: 2 failed", "I fixed a typo.", "packages/b: 5 passed, 0 failed"]],
    ["package labels", ["pkg-a: 2 failed", "Fixed a typo.", "pkg-b: 5 passed, 0 failed"]],
    ["one-sided label", ["pkg-a: 2 failed", "Fixed a typo.", "5 passed, 0 failed"]],
    ["run labels of different suites", ["Unit run 1: 2 failed", "Fixed it.", "API run 2: 5 passed, 0 failed"]],
    ["confirmed endpoint failure", ["Confirmed that the upload endpoint still fails.", "12 passed"]],
    ["still fails on input", ["The parser still fails on unicode.", "12 passed"]],
  ])("keeps failing: %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(false);
  });

  it.each<[string, string[]]>([
    ["same label", ["pkg-a: 2 failed", "Fixed a typo.", "pkg-a: 5 passed, 0 failed"]],
    ["chronological labels", ["Initial: 2 failed", "Fixed a typo.", "Rerun: 5 passed, 0 failed"]],
    ["explicit earlier breakage", ["The tests were previously broken (2 failed).", "12 passed"]],
    ["unlabelled marker detail", ["RED: 2 failed", "FAIL tests/a.test.ts", "GREEN: 12 passed"]],
    ["same-suite green", ["E2E RED phase: 4 failed", "E2E: 12 passed"]],
  ])("still accepts %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(true);
  });

  it.each<[string, string[]]>([
    ["plural still fail", ["Two tests still fail."]],
    ["plural still fail beside passes", ["Two tests still fail.", "12 passed"]],
    ["failures noun", ["Integration: 2 failures", "Unit: 12 passed"]],
    ["words before failed", ["12 passed", "2 unit tests failed"]],
    ["words before failed inline", ["40 passed, 2 unit tests failed"]],
    ["errors key", ["12 passed", "Typecheck errors: 4"]],
    ["bare errors key", ["12 passed", "Errors: 4"]],
    ["failures key", ["12 passed", "failures: 2"]],
    ["failing", ["12 passed, 2 failing"]],
    ["failures", ["12 passed, 3 failures"]],
    ["mocha", ["12 passing", "2 failing"]],
    ["key-value errors", ["Passed: 5 Errors: 2"]],
    ["tool line under RED", ["RED: 9 failed.", "tsc reported 4 errors.", "GREEN: 12 passed"]],
    ["tool FAIL line under RED", ["RED: 9 failed.", "× eslint: 2 errors", "GREEN: 12 passed"]],
    ["unnamed count under RED", ["RED: 9 failed.", "4 errors", "GREEN: 12 passed"]],
    ["same as before", ["3 failed, same as before the changes.", "12 passed"]],
    ["as before", ["3 failed as before.", "12 passed"]],
    ["also failed before", ["3 tests also failed before the change.", "12 passed"]],
    ["pre-existing", ["3 failed before the changes (pre-existing).", "12 passed"]],
    ["unchanged", ["RED: 3 failed, unchanged.", "GREEN: 12 passed"]],
    ["comparison on the next line", ["RED: 3 failed.", "These are pre-existing.", "GREEN: 12 passed"]],
    ["different trailing scope", ["2 failed in auth", "Fixed a typo.", "5 passed, 0 failed in billing"]],
    ["scope only on failure", ["2 failed in auth", "Fixed a typo.", "5 passed, 0 failed"]],
    ["scope only on clean run", ["2 failed", "Fixed a typo.", "5 passed, 0 failed in billing"]],
  ])("third round rejects %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(false);
  });

  it.each<[string, string[]]>([
    ["zero counts", ["12 passed, 0 failed, 0 failures, 0 errors, 0 failing"]],
    ["zero keys", ["12 passed", "failures: 0", "Errors: 0"]],
    ["mocha clean", ["12 passing", "0 failing"]],
    ["same trailing scope", ["2 failed in auth", "Fixed a typo.", "5 passed, 0 failed in auth"]],
    ["durations are not scopes", ["2 failed in 1.2s", "Fixed a typo.", "5 passed, 0 failed in 0.9s"]],
    ["unrelated unchanged", ["Run 1: 2 failed", "Fixed it.", "The public API is unchanged.", "Run 2: 5 passed, 0 failed"]],
  ])("third round accepts %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(true);
  });

  it.each<[string, string[]]>([
    ["another count after a repair phrase", ["Fixed 3 failing tests, 2 failed", "12 passed"]],
    ["another count joined to a repair phrase", ["Fixed 3 failing tests and 2 errors remain.", "12 passed"]],
    ["negated repair", ["I have not fixed 2 failures.", "12 passed"]],
    ["plural still fail", ["Two tests still fail.", "12 passed"]],
    ["unit test failures", ["12 passed, 2 unit test failures"]],
    ["type errors", ["12 passed, 3 type errors"]],
    ["bare fail", ["12 passed, 2 fail"]],
    ["tests fail", ["10 tests pass, 2 tests fail"]],
    ["for scopes", ["2 failed for auth", "Fixed a typo.", "5 passed, 0 failed for billing"]],
    ["parenthesized scopes", ["2 failed (auth)", "Fixed a typo.", "5 passed, 0 failed (billing)"]],
    ["on scopes", ["2 failed on linux", "Fixed a typo.", "5 passed, 0 failed on windows"]],
    ["under scopes", ["2 failed under node", "Fixed a typo.", "5 passed, 0 failed under bun"]],
    ["from scopes", ["2 failed from api", "Fixed a typo.", "5 passed, 0 failed from cli"]],
    ["at scopes", ["2 failed at root", "Fixed a typo.", "5 passed, 0 failed at packages/a"]],
  ])("fourth round rejects %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(false);
  });

  it.each<[string, string[]]>([
    ["fixed failing tests", ["Fixed 3 failing tests.", "12 passed"]],
    ["fixed failures", ["Fixed 2 failures.", "12 passed"]],
    ["resolved the failures", ["Resolved the 2 failures.", "12 passed"]],
    ["repaired failing checks", ["Repaired 2 failing checks", "12 passed"]],
    ["emphasised repair verb", ["**Fixed** 3 failing unit tests.", "12 passed"]],
    ["fail-closed checks", ["Permission checks still fail closed.", "12 passed"]],
    ["fail-closed subject", ["The guard still fails closed.", "12 passed"]],
    ["counted fail-closed checks", ["All 3 permission checks fail closed.", "12 passed"]],
    ["zero type errors", ["12 passed, 0 type errors"]],
    ["error-handling tests", ["Added 3 tests for error handling.", "12 passed"]],
    ["new error cases", ["Added 2 new error cases.", "12 passed"]],
    ["same for scope", ["2 failed for auth", "Fixed a typo.", "5 passed, 0 failed for auth"]],
    ["same parenthesized scope", ["2 failed (auth)", "Fixed a typo.", "5 passed, 0 failed (auth)"]],
  ])("fourth round accepts %s", (_name, lines) => {
    expect(verify(lines)?.ok).toBe(true);
  });

  it("keeps a truncated command that looks read-only among the displayed commands", () => {
    const truncated = { command: "git status", exitCode: 1, commandTruncated: true };
    expect(verify(["12 passed"], [truncated, ...PASSING])?.verifiedCommands?.map((c) => c.command))
      .toEqual(["git status", "npx vitest run"]);
  });

  it.each([
    "The client now retries on 500 errors.",
    "404 errors",
    "Requests are retried after 503 errors.",
    "Removed 2 lint errors.",
    "Eliminated all 3 type errors.",
    "Cleared 2 failures.",
    "Cleaned up 4 build errors.",
  ])("does not let prose override passing tools: %s", (line) => {
    expect(verify([line])?.ok).toBe(true);
  });

  it.each([
    "4 errors", "3 type errors", "2 lint errors", "Errors: 3", "tsc reported 404 errors.",
    "Typecheck: 500 errors", "12 passed, 500 errors", "There are 400 errors.",
    "Not removed 2 lint errors.", "Never cleared 2 failures.",
  ])("still rejects the failure count: %s", (line) => {
    expect(verify([line])?.ok).toBe(false);
  });

  it("pins a failing compound command until its identical rerun passes", () => {
    const compound = "npm test && npm run lint";
    const failing = (commands: { command: string; exitCode: number }[]) =>
      failingTargetsFor(attachFullVerifiedCommands({} as never, commands));
    const [pinned] = failing([{ command: compound, exitCode: 1 }]);
    expect(pinned).toMatchObject({ key: compound, family: "other" });
    expect(targetCoveredBy(pinned!, [{ command: "npx tsc --noEmit", exitCode: 0 }])).toBe(false);
    expect(targetCoveredBy(pinned!, [{ command: compound, exitCode: 0 }])).toBe(true);
    expect(failing([{ command: compound, exitCode: 1 }, { command: compound, exitCode: 0 }])).toEqual([]);
    expect(failing([{ command: 'grep "a|b" file', exitCode: 1 }])).toEqual([]);
  });

  it("counts mocha totals", () => {
    expect(parseVerifierSummary("12 passing\n2 failing")).toMatchObject({ ok: false, passed: 12, failed: 2 });
  });

  it("does not double count suite and Tests summary lines", () => {
    expect(parseVerifierSummary("Test Files 1 failed | 3 passed\nTests 2 failed | 10 passed"))
      .toMatchObject({ ok: false, passed: 10, failed: 2 });
  });

  it("strips large historical reports in linear time", () => {
    const lines = [...Array<string>(20_000).fill("RED: 1 failed"), ...Array<string>(20_000).fill("note"), "12 passed"];
    const started = performance.now();
    verify(lines);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
