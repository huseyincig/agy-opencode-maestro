import { describe, expect, it } from "vitest";
import type { OpenCodeEvent } from "../src/opencode/client.js";
import { extractAssistantOutput } from "../src/runner/output.js";
import { mergeVerifiedCommandEvidence } from "../src/runner/resume-helpers.js";
import { extractStructuredOutput } from "../src/structured.js";
import { subscribeTurnEvents } from "../src/runner/session-events.js";
import { failingTargetsFor, targetCoveredBy } from "../src/runner/verification-repair.js";
import type { ManagedTask, RunnerState } from "../src/runner/types.js";
import {
  attachFullVerifiedCommands, canonicalVerificationTarget, compactVerifiedCommand,
  getFullVerifiedCommands, type RecordedCommand, recordedTarget, summarizeExitEvidence, supersedesPrevious,
} from "../src/structured-verification.js";

const rerun = (first: string, second: string) => summarizeExitEvidence([
  { command: first, exitCode: 1 },
  { command: second, exitCode: 0 },
], true);
const target = canonicalVerificationTarget;

describe("runner-scoped target identities", () => {
  it.each([
    ["pytest", "npx vitest run"],
    ["pytest tests/api", "npx vitest run tests/api"],
    ["cargo test", "npx vitest run"],
    ["npx vitest run", "cargo test"],
    ["npx vitest run tests/a.test.ts", "cargo test"],
    ["npx vitest run tests/a.test.ts", "node --test"],
    ["pytest tests/test_a.py", "python3 -m unittest tests/test_a.py"],
    ["python3 -m unittest", "pytest"],
    ["dotnet test", "swift test"],
    ["make test", "npx playwright test"],
    ["npx jest tests/a.test.ts", "npx vitest run tests/a.test.ts"],
  ])("%s is NOT cleared by %s", (failing, passing) => {
    expect(target(failing).key).not.toBe(target(passing).key);
    expect(supersedesPrevious(target(failing), target(passing))).toBe(false);
    expect(rerun(failing, passing).anyFailed).toBe(true);
  });

  it.each([
    ["npx vitest run", "vitest"], ["npx jest", "jest"], ["mocha", "mocha"], ["pytest", "pytest"],
    ["uv run pytest", "pytest"], ["python3 -m pytest", "pytest"], ["python -m unittest", "unittest"],
    ["phpunit", "phpunit"], ["npx playwright test", "playwright"], ["go test ./...", "go-test"],
    ["cargo test", "cargo-test"], ["dotnet test", "dotnet-test"], ["swift test", "swift-test"],
    ["make test", "make-test"], ["node --test", "node"], ["npm test", "pkg:test"],
  ])("%s carries tool %s in its suite key", (command, tool) => {
    expect(target(command)).toMatchObject({ tool, key: `verify:test:${tool}:suite`, isSuite: true });
  });

  it.each([
    ["npx vitest run tests/a.test.ts", "npm test"],
    ["npm test", "npx vitest run"],
    ["python3 -m pytest tests/test_a.py", "python3 -m pytest"],
    ["python3 -B -m pytest tests/test_a.py", "pytest"],
    ["python3 -m unittest tests/test_a.py", "python3 -m unittest discover"],
  ])("%s is still cleared by %s", (failing, passing) => {
    expect(rerun(failing, passing).anyFailed).toBe(false);
  });

  it("never reads python's -m as a marker filter", () => {
    expect(target("python3 -m pytest")).toMatchObject({ isSuite: true, tool: "pytest" });
    expect(target("python3 -m pytest -m slow")).toMatchObject({ isSuite: false });
  });
});

describe("named test scripts with file arguments", () => {
  it("keeps the whole script failure after a single-file pass", () => {
    const narrowed = "npm run test:unit -- tests/unit/a.test.ts";
    expect(rerun("npm run test:unit", narrowed).anyFailed).toBe(true);
    expect(target(narrowed)).toMatchObject({
      key: "verify:test:script:test:unit:files:tests/unit/a.test.ts", tool: "pkg:test:unit",
      files: ["tests/unit/a.test.ts"],
    });
    expect(target(narrowed).isSuite).not.toBe(true);
  });

  it("lets the unscoped script clear its own file run", () => {
    expect(target("npm run test:unit")).toMatchObject({ tool: "pkg:test:unit", isSuite: true });
    expect(rerun("npm run test:unit -- tests/unit/a.test.ts", "npm run test:unit").anyFailed).toBe(false);
  });

  it("does not let another script or runner clear it", () => {
    const failing = "npm run test:unit -- tests/unit/a.test.ts";
    for (const passing of ["npm run test:e2e", "npx vitest run", "npm test -- tests/unit/a.test.ts"]) {
      expect(rerun(failing, passing).anyFailed, passing).toBe(true);
    }
  });
});

describe("fail-closed suite allowlist, scopes and compile-only flags", () => {
  it.each([
    "npx vitest run --config other.config.ts", "npx vitest run -c other.config.ts", "npx jest --selectProjects unit",
    "npx jest --rootDir packages/b", "pytest -kfoo", "pytest -mfoo", "npx jest -tfoo", "mocha -gfoo",
    "npx vitest run --passWithNoTests", "npx vitest run --bogus", "npm test -- --prefix packages/b",
    "cargo test --lib", "cargo test --bin app", "cargo test --test it", "cargo test --doc",
    "cargo test --example demo", "cargo test -p core", "cargo test --package=core", "go test -short ./...",
    "python3 -m unittest discover -s tests/unit",
  ])("%s is not a full suite and cannot clear one", (command) => {
    expect(target(command).family).toBe("test");
    expect(target(command).isSuite).not.toBe(true);
    const full = command.startsWith("cargo") ? "cargo test"
      : command.startsWith("pytest") ? "pytest"
      : command.startsWith("mocha") ? "mocha"
      : command.startsWith("go ") ? "go test ./..."
      : command.startsWith("python3") ? "python3 -m unittest"
      : command.startsWith("npm") ? "npm test"
      : command.includes("jest") ? "npx jest" : "npx vitest run";
    expect(rerun(full, command).anyFailed).toBe(true);
  });

  it.each([
    "npx vitest run --watch=false --reporter verbose --coverage --bail 1 --no-color --pool forks --maxWorkers 2",
    "npx jest --runInBand --ci --json --outputFile out.json --no-cache",
    "pytest -s -q --tb short --no-header --durations 10", "mocha --recursive --reporter dot",
    "node --import tsx --test", "go test -v -race -count=1 ./...", "cargo test -- --nocapture",
    "npm test -- --silent",
  ])("%s stays a full suite", (command) => {
    expect(target(command).isSuite).toBe(true);
  });

  it.each([
    ["npx vitest run", "npx vitest run --config other.config.ts"],
    ["npx vitest run --config a.ts", "npx vitest run --config b.ts"],
    ["npx vitest run tests/a.test.ts --config a.ts", "npx vitest run tests/a.test.ts"],
    ["npx jest", "npx jest --rootDir packages/b"],
    ["npx jest --rootDir packages/a", "npx jest --rootDir packages/b"],
    ["npm test", "npm test --prefix=packages/b"],
    ["npm test --prefix=packages/a", "npm test --prefix packages/b"],
    ["npm run lint --prefix=packages/a", "npm run lint"],
    ["npx vitest run --root a", "npx vitest run --dir a"],
  ])("scope: %s is NOT cleared by %s", (failing, passing) => {
    expect(rerun(failing, passing).anyFailed).toBe(true);
  });

  it("clears an identical scoped rerun", () => {
    for (const command of ["npx vitest run --config a.ts", "npm test --prefix=packages/b", "pytest -kfoo"]) {
      expect(rerun(command, command).anyFailed, command).toBe(false);
    }
  });

  it("treats bare go test as package '.' and only ./... as the suite", () => {
    expect(target("go test")).toMatchObject({ files: ["."], isSuite: false });
    expect(target("go test ./...")).toMatchObject({ isSuite: true });
    expect(rerun("go test ./pkg/a", "go test").anyFailed).toBe(true);
    expect(rerun("go test", "go test ./pkg/a").anyFailed).toBe(true);
    expect(rerun("go test", "go test ./...").anyFailed).toBe(false);
    expect(rerun("go test ./pkg/a", "go test ./...").anyFailed).toBe(false);
  });

  it("treats compile-only runs as no-ops", () => {
    for (const command of ["go test -c", "go test -c ./...", "cargo test --no-run"]) {
      expect(target(command).family, command).toBe("other");
    }
    expect(rerun("go test ./...", "go test -c").anyFailed).toBe(true);
    expect(rerun("cargo test", "cargo test --no-run").anyFailed).toBe(true);
    expect(target("npx vitest run -c a.ts").family).toBe("test");
  });

  it("does not dismiss a failing whole-run invocation with unknown flags as a usage probe", () => {
    const summary = summarizeExitEvidence([
      { command: "npx vitest run --bogus", exitCode: 1, outputExcerpt: "unknown option --bogus" },
      { command: "npx vitest run tests/a.test.ts", exitCode: 0 },
    ], true);
    expect(summary.anyFailed).toBe(true);
  });
});

describe("lint and typecheck directory and exclusion scoping", () => {
  it("keeps bare directories as file scope", () => {
    expect(target("npx eslint tests")).toMatchObject({ files: ["tests"], isSuite: false });
    expect(target("ruff check tests")).toMatchObject({ files: ["tests"], isSuite: false });
    expect(rerun("npx eslint tests", "npx eslint src/a.ts").anyFailed).toBe(true);
    expect(rerun("npx eslint src/a.ts", "npx eslint tests").anyFailed).toBe(true);
    expect(rerun("npx eslint tests", "npx eslint .").anyFailed).toBe(false);
  });

  it.each(["npx eslint", "npx eslint .", "ruff check", "ruff check .", "cargo clippy", "cargo fmt",
    "cargo clippy --all-targets -- -D warnings", "npx eslint --max-warnings 0 --format json .",
    "npx prettier --check .", "npx tsc --noEmit --pretty false"])("%s is a suite", (command) => {
    expect(target(command).isSuite).toBe(true);
  });

  it.each([
    "npx eslint --ignore-pattern src/a.ts", "npx eslint . --ignore-path .gitignore", "npx eslint . --rule no-var:off",
    "ruff check --select E", "ruff check . --ignore E501", "npx eslint --bogus",
  ])("%s is filtered and cannot clear", (command) => {
    const family = target(command).family;
    expect(target(command)).toMatchObject({ isSuite: false });
    expect(target(command).key).toBe(`verify:${family}:filtered:${command}`);
    const full = command.startsWith("ruff") ? "ruff check" : "npx eslint .";
    expect(rerun(full, command).anyFailed).toBe(true);
    expect(rerun(command.startsWith("ruff") ? "ruff check src/a.py" : "npx eslint src/a.ts", command).anyFailed).toBe(true);
  });

  it("does not let ruff format clear ruff check", () => {
    expect(rerun("ruff check", "ruff format --check").anyFailed).toBe(true);
  });

  it("does not collide different file sets under one config", () => {
    expect(rerun("npx eslint -c a.json src/a.ts", "npx eslint -c a.json src/b.ts").anyFailed).toBe(true);
  });
});

const pad = " ".repeat(320);
const viaMessages = (command: string, exit: number): RecordedCommand => extractAssistantOutput([{
  info: { role: "assistant" },
  parts: [{ type: "tool", tool: "shell", state: { status: "completed", input: { command }, metadata: { exit } } }],
}]).verifiedCommands[0]!;

let calls = 0;
const viaEvents = (command: string, exit: number): RecordedCommand => {
  let emit: (event: OpenCodeEvent) => void = () => {};
  const client = { subscribeEvents: (fn: typeof emit) => { emit = fn; return () => {}; } };
  const managed = {
    taskId: "tsk_trunc", status: "running", turnGeneration: 1, activeTurnGeneration: 1,
    confirmedTouchedPaths: new Set<string>(), recentBreadcrumbs: [], toolCount: 0, abortController: new AbortController(),
  } as unknown as ManagedTask;
  const state = {
    runLogs: { appendEvent: () => {} }, liveStatus: { sync: () => {} }, tasks: new Map([[managed.taskId, managed]]),
  } as unknown as RunnerState;
  const tracker = subscribeTurnEvents(state, {
    client: client as never, managed, sessionId: "ses_trunc", baseRole: "coder", execDir: "/repo",
    waitAbort: new AbortController(), warnings: [],
  });
  const send = (type: string, data: Record<string, unknown>) => emit({ type, sessionID: "ses_trunc", data });
  const id = `c${++calls}`;
  send("session.tool.started", { id, tool: "shell", input: { command } });
  send("session.tool.completed", { id, tool: "shell", status: "completed", metadata: { exitCode: exit } });
  tracker.cleanup();
  return tracker.sseVerifiedCommands[0]!;
};

describe.each([["messages", viaMessages], ["live events", viaEvents]])("truncated commands via %s", (_path, record) => {
  const failed = { command: "npx vitest run", exitCode: 1 };

  it("a late '|| true' grants and clears nothing", () => {
    const passed = record(`npx vitest run${pad}|| true`, 0);
    expect(passed.commandTruncated).toBe(true);
    expect(compactVerifiedCommand(passed)).toMatchObject({
      commandTruncated: true, commandHash: passed.commandHash, truncatedFamily: "other",
    });
    expect(recordedTarget(compactVerifiedCommand(passed)).family).toBe("other");
    expect(summarizeExitEvidence([passed], true)).toMatchObject({ hasVerificationCommand: false, passingFamilies: [] });
    expect(summarizeExitEvidence([failed, passed], true).anyFailed).toBe(true);
    expect(targetCoveredBy(target(failed.command), [passed])).toBe(false);
  });

  it("clears a long compound failure only by its identical rerun", () => {
    const compound = `npx vitest run${pad}&& npm run lint`;
    const broken = record(compound, 1);
    const passed = record(compound, 0);
    expect(broken.commandHash).toMatch(/^[0-9a-f]{16}$/);
    expect(broken.truncatedFamily).toBe("other");
    expect(summarizeExitEvidence([broken, passed], true)).toMatchObject({ anyFailed: false, hasVerificationCommand: false });
    const [failing] = failingTargetsFor(attachFullVerifiedCommands({} as never, [broken]));
    expect(targetCoveredBy(failing!, [passed])).toBe(true);
    const different = record(`npx vitest run${pad}|| true`, 0);
    expect(targetCoveredBy(failing!, [different])).toBe(false);
    expect(summarizeExitEvidence([broken, different], true).anyFailed).toBe(true);
  });

  it("counts a long passing file list as test evidence", () => {
    const files = Array.from({ length: 20 }, (_, i) => `tests/unit/module-${i}.test.ts`);
    const passed = record(`npx vitest run ${files.join(" ")}`, 0);
    expect(passed.commandTruncated).toBe(true);
    const commands = [{ command: "npx vitest run tests/unit/module-1.test.ts", exitCode: 1 }, passed];
    expect(summarizeExitEvidence(commands, true).passingFamilies).toEqual(["test"]);
    const rerunLong = [record(`npx vitest run ${files.join(" ")}`, 1), passed];
    expect(extractStructuredOutput("coder", "RED: 9 failed.", rerunLong)?.verification?.ok).toBe(true);
  });

  it("keeps distinct long commands with a shared prefix when merging evidence", () => {
    const first = record(`npx vitest run${pad}&& npm run lint`, 1);
    const second = record(`npx vitest run${pad}&& npx tsc --noEmit`, 1);
    expect(first.command).toBe(second.command);
    expect(mergeVerifiedCommandEvidence([first], [second])).toHaveLength(2);
    expect(mergeVerifiedCommandEvidence([first], [first])).toHaveLength(1);
  });

  it.each(["-t smoke", "--exclude=tests/slow"])("a late '%s' clears no other target", (tail) => {
    const passed = record(`npx vitest run${pad}${tail}`, 0);
    expect(passed.commandTruncated).toBe(true);
    expect(passed.truncatedTool).toBeUndefined();
    expect(summarizeExitEvidence([failed, passed], true).anyFailed).toBe(true);
    expect(targetCoveredBy(target(failed.command), [passed])).toBe(false);
  });

  it.each(["git status", "git diff"])("keeps a truncated failure that starts with '%s'", (head) => {
    const broken = record(`${head}${pad}&& npx vitest run`, 1);
    const summary = summarizeExitEvidence([broken, { command: "npx vitest run tests/a.test.ts", exitCode: 0 }], true);
    expect(summary.anyFailed).toBe(true);
  });

  it("still ignores a long pure inspection command", () => {
    const searched = record(`rg needle${pad}src`, 1);
    expect(searched.commandTruncated).toBeUndefined();
    expect(summarizeExitEvidence([searched], true).anyFailed).toBe(false);
  });

  const files = Array.from({ length: 20 }, (_, i) => `tests/unit/module-${i}.test.ts`);
  const long = `npx vitest run ${files.join(" ")}`;
  const gate = (broken: RecordedCommand, passing: RecordedCommand) => {
    const [failing] = failingTargetsFor(attachFullVerifiedCommands({} as never, [broken]));
    return targetCoveredBy(failing!, [passing]);
  };

  it("clears a long multi-file failure by its identical rerun", () => {
    const broken = record(long, 1);
    const passed = record(long.replace(" ", "   "), 0);
    expect(broken.commandHash).toMatch(/^[0-9a-f]{16}$/);
    expect(compactVerifiedCommand(broken)).toMatchObject({
      commandTruncated: true, commandHash: passed.commandHash, truncatedTool: "vitest",
    });
    expect(summarizeExitEvidence([broken, passed], true)).toMatchObject({ anyFailed: false, hasVerificationCommand: true });
    expect(getFullVerifiedCommands(attachFullVerifiedCommands({} as never, [passed]))).toEqual([passed]);
    expect(gate(broken, passed)).toBe(true);
  });

  it.each([
    ["its stored 300-char prefix", record(long, 1).command],
    ["a shorter file subset", `npx vitest run ${files.slice(0, 3).join(" ")}`],
    ["a different long file list", `${long}-other.test.ts`],
    ["npm test", "npm test"],
  ])("does not clear a long failure with %s", (_name, command) => {
    const broken = record(long, 1);
    const passed = record(command, 0);
    expect(summarizeExitEvidence([broken, passed], true).anyFailed).toBe(true);
    expect(gate(broken, passed)).toBe(false);
  });

  it("clears a long failure by the full suite of the same runner", () => {
    const broken = record(long, 1);
    const suite = record("npx vitest run", 0);
    expect(summarizeExitEvidence([broken, suite], true).anyFailed).toBe(false);
    expect(gate(broken, suite)).toBe(true);
  });

  it("never lets a long pass clear another failure", () => {
    const passed = record(long, 0);
    const other = { command: "npx vitest run tests/unit/module-1.test.ts", exitCode: 1 };
    expect(summarizeExitEvidence([other, passed], true).anyFailed).toBe(true);
  });

  it("keeps a truncated failure that a shorter pass cannot clear", () => {
    const broken = record(`npx vitest run${pad}&& npx tsc`, 1);
    expect(summarizeExitEvidence([broken], true).anyFailed).toBe(true);
    expect(summarizeExitEvidence([broken, { command: "npx vitest run", exitCode: 0 }], true).anyFailed).toBe(true);
  });

  it("leaves a harmless long command unflagged", () => {
    const passed = record(`npx vitest run${pad}--silent`, 0);
    expect(passed.commandTruncated).toBeUndefined();
    expect(summarizeExitEvidence([failed, passed], true).anyFailed).toBe(false);
  });
});

describe("pkg:test runner compatibility", () => {
  it.each(["pytest", "python -m unittest", "cargo test", "go test ./...", "phpunit", "make test", "dotnet test", "swift test"])(
    "npm test and %s never clear each other", (other) => {
      expect(rerun("npm test", other).anyFailed).toBe(true);
      expect(rerun(other, "npm test").anyFailed).toBe(true);
    });

  it.each(["npx jest", "mocha", "node --test"])("npm test and %s stay compatible", (other) => {
    expect(rerun("npm test", other).anyFailed).toBe(false);
    expect(rerun(other, "npm test").anyFailed).toBe(false);
  });
});

describe("option-carrier environment prefixes", () => {
  it.each([
    ['PYTEST_ADDOPTS="-k smoke"', "pytest"], ["GOFLAGS=-run=TestSmoke", "go test ./..."],
    ["NODE_OPTIONS=--test-only", "node --test"], ["VITEST_OPTS=-tsmoke", "npx vitest run"],
    ["JEST_OPTS=-tsmoke", "npx jest"], ["MOCHA_OPTS=-gsmoke", "mocha"], ["RUSTFLAGS=--cfg=x", "cargo test"],
    ["CARGO_BUILD_TARGET=wasm32", "cargo build"], ["PLAYWRIGHT_ARGS=--grep=a", "npx playwright test"],
    ["TS_NODE_COMPILER_OPTIONS='{}'", "npm test"], ["env CI=1 NODE_OPTIONS=--x", "npm run lint"],
  ])("%s %s never stands in for the plain command", (prefix, command) => {
    const carried = `${prefix} ${command}`;
    expect(target(carried)).toMatchObject({ isSuite: false });
    expect(target(carried).key).not.toBe(target(command).key);
    expect(rerun(command, carried).anyFailed).toBe(true);
    expect(rerun(carried, command).anyFailed).toBe(true);
    expect(rerun(carried, carried).anyFailed).toBe(false);
  });

  it.each(["CI=1", "NO_COLOR=1", "FORCE_COLOR=0", "OPENCODE_PASSWORD=", "FOO=a BAR=b", "PYTEST_ADDOPTS="])(
    "%s stays harmless", (prefix) => {
      expect(target(`${prefix} npm test`)).toMatchObject({ key: "verify:test:pkg:test:suite", isSuite: true });
    });
});

describe("narrowed build scripts", () => {
  it.each(["npm run build -- --filter=docs", "pnpm run build --filter docs", "npm run build:web -- a"])(
    "%s is not the full script", (command) => {
      const full = command.includes("build:web") ? "npm run build:web" : "npm run build";
      expect(target(command)).toMatchObject({ family: "build", isSuite: false });
      expect(rerun(full, command).anyFailed).toBe(true);
      expect(rerun(command, command).anyFailed).toBe(false);
    });

  it("keeps harmless flags on the full script", () => {
    expect(target("npm run build -- --silent")).toMatchObject({ key: "verify:build:pkg:build", isSuite: true });
  });
});

describe("count, mode, subcommand and vet scoping", () => {
  it.each(["go test -count=0 ./...", "go test -count 0 ./...", "npx prettier .", "prettier src/a.ts"])(
    "%s verifies nothing", (command) => {
      expect(target(command).family).toBe("other");
    });

  it("accepts a positive -count", () => {
    expect(target("go test -count 2 ./...")).toMatchObject({ isSuite: true });
  });

  it.each([
    ["npx prettier --check .", "npx prettier ."], ["npx prettier --check .", "npx prettier --write ."],
    ["npx biome check .", "npx biome lint ."], ["npx biome check .", "npx biome format ."],
    ["go vet ./...", "go vet"], ["go vet ./pkg/a", "go vet"], ["go vet", "go vet ./pkg/a"],
  ])("%s is NOT cleared by %s", (failing, passing) => {
    expect(target(failing).key).not.toBe(target(passing).key);
    expect(rerun(failing, passing).anyFailed).toBe(true);
  });

  it("treats only go vet ./... as the suite", () => {
    expect(target("go vet")).toMatchObject({ files: ["."], isSuite: false });
    expect(target("go vet ./...")).toMatchObject({ isSuite: true });
    expect(rerun("go vet", "go vet ./...").anyFailed).toBe(false);
    expect(rerun("go vet ./pkg/a", "go vet ./...").anyFailed).toBe(false);
  });
});

describe("strictness and coverage modifiers", () => {
  it.each([
    ["cargo clippy -- -D warnings", "cargo clippy"], ["npx eslint --max-warnings 0 .", "npx eslint ."],
    ["npx eslint --max-warnings=0 src/a.ts", "npx eslint ."], ["npx tsc --noEmit --strict", "npx tsc --noEmit"],
    ["go test -race ./...", "go test ./..."], ["cargo test --workspace", "cargo test"],
    ["cargo clippy --all-targets", "cargo clippy"], ["cargo clippy --all-features", "cargo clippy"],
    ["ruff check --fail-on-warnings", "ruff check"], ["GOFLAGS=-race go test ./...", "go test ./..."],
  ])("%s is NOT cleared by the looser %s", (strict, loose) => {
    expect(target(strict).key).not.toBe(target(loose).key);
    expect(rerun(strict, loose).anyFailed).toBe(true);
    expect(rerun(strict, strict).anyFailed).toBe(false);
  });

  it.each([
    ["pytest -W error", "pytest"], ["pytest -W error", "pytest -W ignore"], ["pytest --strict-markers", "pytest"],
    ["npx playwright test --forbid-only", "npx playwright test"],
    ["npx eslint --report-unused-disable-directives --max-warnings 0 .", "npx eslint --max-warnings 0 ."],
    ["npx eslint --error-on-unmatched-pattern .", "npx eslint ."], ["npx vitest run --coverage", "npx vitest run"],
    ["pytest --cov=src", "pytest"], ["go test ./...", "go test -vet=off ./..."], ["go test ./...", "go test -vet off ./..."],
    ["pytest", "pytest --no-cov"], ["npx vitest run", "npx vitest run --no-coverage"],
    ["npm test", "npm_config_workspace=packages/b npm test"], ["npm test", "NPM_CONFIG_PREFIX=b npm test"],
    ["npm_config_workspace=packages/b npm test", "npm test"],
  ])("%s is NOT cleared by %s", (failing, passing) => {
    expect(target(failing).key).not.toBe(target(passing).key);
    expect(rerun(failing, passing).anyFailed).toBe(true);
    expect(rerun(failing, failing).anyFailed).toBe(false);
  });

  it.each([
    ["cargo test", "cargo test --workspace"], ["cargo test", "cargo test --all"], ["go test ./...", "go test -race ./..."],
    ["cargo clippy", "cargo clippy -- -D warnings"], ["npx tsc --noEmit", "npx tsc --noEmit --strict"],
  ])("%s is cleared by the stricter %s", (loose, strict) => {
    expect(rerun(loose, strict).anyFailed).toBe(false);
  });
});
