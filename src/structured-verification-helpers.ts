/** Pure command-line flag and scope parsing for structured verification targets. */

export interface VerificationTarget {
  key: string;
  family: "typecheck" | "lint" | "build" | "test" | "other";
  tool?: string;
  isSuite?: boolean;
  files?: string[];
  workspace?: string;
  recursive?: boolean;
  /** Strictness, coverage and option-carrier settings; a rerun must carry all of them to clear a failure. */
  modifiers?: string[];
}

const TEST_FILE_TOKEN_RE = /(?:^|\/)[^\s"'`]+\.(?:test|spec)\.[a-z0-9]+$/i;
const GENERIC_FILE_TOKEN_RE = /^(?:\.\/)?[A-Za-z0-9_./-]+\.[a-z0-9]{1,8}$/i;

const flagSet = (flags: string): Set<string> => new Set(flags.split(" "));

const NOOP_LONG_FLAGS = flagSet("--version --help --list --list-tests --listtests --collect-only --co --show-config --showconfig");

const SHORT_VERSION_FLAG_TOOLS = flagSet(
  "tsc vue-tsc eslint jest vitest oxlint biome prettier node pkg:test pkg:typecheck pkg:lint pkg:format:check pkg:check pkg:build",
);

// Long flags are stored lowercase; see flagName().
const FLAGS_WITH_VALUE = flagSet(
  "--test-name-pattern --test-reporter --test-reporter-destination --import --require --loader --conditions " +
  "--tsconfig --project -t -g -k -p -c --config --reporter --filter --grep -m --testnamepattern --exclude --ignore " +
  "--ignore-glob --deselect --testpathignorepatterns --testpathpattern --testpathpatterns --test-skip-pattern " +
  "--shard --root --dir -run -skip -count -timeout --timeout --testtimeout --maxworkers --max-workers --pool " +
  "--environment --tb -n --selectprojects --rootdir --prefix --outputfile --durations --maxfail --retries --retry " +
  "--workers --reporters --logger --verbosity --test-concurrency --test-timeout --hooktimeout --test-threads " +
  "--cov-report -R -W -r -coverprofile -parallel -shuffle -cpu -coverpkg -covermode -vet",
);
const OPTIONAL_VALUE_FLAGS = flagSet("--bail --pretty --incremental --jobs -j -w");
const LINT_VALUE_FLAGS = flagSet(
  "--max-warnings --format -f --output-file --output-format -o --cache-location --cache-strategy " +
  "--ignore-pattern --ignore-path --rule --select --extend-select --extend-ignore -D -A",
);

const PROJECT_FLAGS = flagSet("-p --project --tsconfig -c --config");
const SCOPE_FLAGS = flagSet("--root --rootdir --dir --project --prefix --config -c -p");
/** `-p` is a plugin, package or parallelism selector for these runners, not a project. */
const NON_PROJECT_P_TOOLS = flagSet("pytest unittest go-test cargo-test");

const REPORTING = "--silent --verbose --color --no-color --reporter";
const JS_HARMLESS = `${REPORTING} --run --coverage --no-coverage --bail --pool --workers --maxworkers --no-file-parallelism --outputfile --no-cache --testtimeout`;
const JEST_HARMLESS = `${JS_HARMLESS} --colors --runinband -i -w --ci --json --reporters --forceexit --detectopenhandles`;

/** Flags known not to narrow a run. Anything unlisted makes the run unable to clear other failures. */
const HARMLESS_TEST_FLAGS: Record<string, Set<string>> = {
  vitest: flagSet(`${JS_HARMLESS} --minworkers --hooktimeout --logheapusage --no-watch`),
  jest: flagSet(JEST_HARMLESS),
  mocha: flagSet(`${REPORTING} --colors --recursive --bail -b -R --exit --timeout --jobs --parallel --require -r`),
  pytest: flagSet(`${REPORTING} --quiet --exitfirst --tb --no-header --durations --maxfail --showlocals --cov --cov-report --no-cov --cache-clear --disable-warnings --strict-markers -W -r -n`),
  unittest: flagSet("-v -q -b -f --verbose --quiet --buffer --failfast --locals"),
  phpunit: flagSet("--colors --verbose -v --testdox --no-coverage --stop-on-failure"),
  playwright: flagSet("--reporter --workers --retries --quiet --trace --forbid-only --fully-parallel"),
  "go-test": flagSet("-v -race -count -timeout -cover -coverprofile -coverpkg -covermode -failfast -shuffle -parallel -p -json -vet -x -cpu"),
  "cargo-test": flagSet("-q --quiet -v --verbose --color --nocapture --no-fail-fast --test-threads --locked --offline --frozen --workspace --all"),
  "dotnet-test": flagSet("--nologo --verbosity -v --no-restore --logger"),
  "swift-test": flagSet("-v --verbose --parallel"),
  "make-test": flagSet("-s --silent -j --jobs"),
  node: flagSet("--test --test-reporter --test-reporter-destination --import --require --loader --conditions --test-concurrency --test-timeout --test-force-exit --no-warnings --enable-source-maps --experimental-strip-types"),
};
const PKG_HARMLESS = flagSet(`${JEST_HARMLESS} --recursive --tb --no-header --durations -q -s`);

const HARMLESS_LINT_FLAGS = flagSet(
  "--noemit --pretty --incremental --max-warnings --format -f --output-format --output-file -o --color --no-color " +
  "--colors --quiet --verbose --silent --cache --cache-location --cache-strategy --check --write --fix -w " +
  "--list-different -l --strict --report-unused-disable-directives --error-on-unmatched-pattern --stats " +
  "--all-targets --all-features --workspace --all --show-error-codes --fail-on-warnings --recursive -D -W",
);

const LINT_SUBCOMMANDS: Record<string, string[]> = {
  ruff: ["check", "format"],
  biome: ["check", "lint", "ci", "format"],
  "golangci-lint": ["run"],
};

const STRICTNESS_FLAGS = flagSet(
  "-D --max-warnings --strict --fail-on-warnings -race --workspace --all --all-targets --all-features " +
  "-W --strict-markers --forbid-only --report-unused-disable-directives --error-on-unmatched-pattern --coverage --cov",
);
const OPTION_CARRIER_VARS = flagSet(
  "PYTEST_ADDOPTS GOFLAGS NODE_OPTIONS VITEST_OPTS JEST_OPTS MOCHA_OPTS RUSTFLAGS CARGO_BUILD_TARGET " +
  "PLAYWRIGHT_ARGS TS_NODE_COMPILER_OPTIONS",
);
const ENV_ASSIGNMENT_RE = /([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)/g;

/** Env assignments that hand extra options to a runner; empty values change nothing. */
export function optionCarrierModifiers(envPrefix: string): string[] {
  return Array.from(envPrefix.matchAll(ENV_ASSIGNMENT_RE))
    .filter(([, name, value]) =>
      (OPTION_CARRIER_VARS.has(name!) || /^npm_config_/i.test(name!)) && unquoteShellToken(value!) !== "")
    .map(([, name, value]) => `env:${name}=${value}`);
}

function strictnessModifiers(flags: { name: string; value?: string }[]): string[] {
  return uniqueSorted(flags
    .filter((f) => STRICTNESS_FLAGS.has(f.name))
    .map((f) => {
      const name = f.name === "--all" ? "--workspace" : f.name;
      return f.value === undefined ? name : `${name}=${f.value}`;
    }));
}

const modifierSuffix = (modifiers: string[]): string => (modifiers.length > 0 ? `:mods:${modifiers.join(",")}` : "");

export function flagName(token: string): string {
  const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
  return flag.startsWith("--") ? flag.toLowerCase() : flag;
}

export function unquoteShellToken(token: string): string {
  let out = "";
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    if (!quote && ch === "$" && token[i + 1] === "'") { quote = "'"; i++; continue; }
    if (!quote && (ch === "'" || ch === '"')) { quote = ch; continue; }
    if (quote && ch === quote) { quote = ""; continue; }
    if (ch === "\\" && quote !== "'" && i + 1 < token.length) { out += token[++i]!; continue; }
    out += ch;
  }
  return out;
}

/** Split on whitespace outside quotes, then unquote each token. */
export function tokenizeShellArgs(clean: string): string[] {
  const raw: string[] = [];
  let current = "";
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (ch === "\\" && quote !== "'") { current += ch + (clean[++i] ?? ""); continue; }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) raw.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) raw.push(current);
  return raw.map(unquoteShellToken);
}

export function isNoopFlagToken(token: string, tool = ""): boolean {
  const unquoted = unquoteShellToken(token);
  const flag = unquoted.includes("=") ? unquoted.slice(0, unquoted.indexOf("=")) : unquoted;
  if (flag === "-V" || flag === "-h") return true;
  if (flag.startsWith("--") && NOOP_LONG_FLAGS.has(flag.toLowerCase())) return true;
  if (tool === "go-test" && (flag === "-list" || flag === "-c")) return true;
  if (tool === "cargo-test" && flag === "--no-run") return true;
  return flag === "-v" && (SHORT_VERSION_FLAG_TOOLS.has(tool) || /^pkg:(?:test|typecheck|lint|build):/.test(tool));
}

export const normalizeFileToken = (file: string): string => file.replace(/\\/g, "/").replace(/^\.\//, "");

const normalizeScopeValue = (value: string): string => normalizeFileToken(value).replace(/\/+$/, "");

const isFileToken = (tok: string): boolean =>
  TEST_FILE_TOKEN_RE.test(tok) || GENERIC_FILE_TOKEN_RE.test(tok) || (tok.includes("/") && !tok.startsWith("http"));

const uniqueSorted = (values: string[]): string[] => Array.from(new Set(values)).sort();

/** Split arguments into flags (consuming their values) and positional tokens. */
function scanArgs(tokens: string[], extraValueFlags?: ReadonlySet<string>) {
  const positionals: string[] = [];
  const flags: { name: string; value?: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "" || tok === "--") continue;
    if (!tok.startsWith("-")) { positionals.push(tok); continue; }
    const name = flagName(tok);
    const eq = tok.indexOf("=");
    const takesValue = FLAGS_WITH_VALUE.has(name) || extraValueFlags?.has(name) === true ||
      (OPTIONAL_VALUE_FLAGS.has(name) && /^(?:\d+|true|false)$/.test(tokens[i + 1] ?? ""));
    const value = eq >= 0 ? tok.slice(eq + 1) : takesValue ? tokens[++i] : undefined;
    flags.push({ name, value });
  }
  return { positionals, flags };
}

/** Flags that switch a check off: the run cannot stand in for a normal one. */
const isRelaxingFlag = ({ name, value }: { name: string; value?: string }): boolean =>
  name === "--no-cov" || name === "--no-coverage" || (name === "-vet" && value === "off");

function isHarmlessTestFlag(tool: string, { name, value }: { name: string; value?: string }): boolean {
  if (name === "--watch" || name === "--watchall") return value === "false";
  if (tool === "pytest") {
    if (/^-(?:[vqsxl]+|r[A-Za-z]+)$/.test(name)) return true;
    if (name === "-p") return value === "no:cacheprovider";
  }
  return (HARMLESS_TEST_FLAGS[tool] ?? PKG_HARMLESS).has(name);
}

export function buildTestTarget(clean: string, tokens: string[], tool: string, subcommands: string[] = []): VerificationTarget {
  if (tokens.some((tok) => isNoopFlagToken(tok, tool))) return { key: clean, family: "other" };
  const { positionals, flags } = scanArgs(tokens);
  if (subcommands.includes(positionals[0] ?? "")) positionals.shift();
  const isScope = (name: string) => SCOPE_FLAGS.has(name) && !(name === "-p" && NON_PROJECT_P_TOOLS.has(tool));
  const isGo = tool === "go-test";
  // -count=0 runs no tests.
  if (isGo && flags.some((f) => f.name === "-count" && !/^[1-9]\d*$/.test(f.value ?? ""))) return { key: clean, family: "other" };
  if (isGo && positionals.length === 0) positionals.push(".");
  // A bare word ("doctor") names no verifiable set of test files.
  const opaque = !positionals.every((p) => isFileToken(p) || (isGo && p === "."));
  const filtered = opaque ||
    flags.some((f) => isRelaxingFlag(f) || (!isScope(f.name) && !isHarmlessTestFlag(tool, f)));
  let files = opaque ? [] : uniqueSorted(positionals.map(normalizeFileToken));
  if (isGo && !filtered && files.length === 1 && files[0] === "...") files = [];
  const scope = uniqueSorted(flags
    .filter((f) => isScope(f.name))
    .map((f) => {
      const name = f.name === "-p" ? "--project" : f.name === "-c" ? "--config" : f.name;
      return `${name}=${normalizeScopeValue(f.value ?? "")}`;
    }))
    .join(",");
  const key = `verify:test:${tool}:` +
    (filtered ? `filtered:${clean}` : files.length > 0 ? `files:${files.join(",")}` : "suite");
  const isSuite = filtered || (files.length > 0 ? isGo : scope !== "") ? false : files.length === 0 ? true : undefined;
  const modifiers = strictnessModifiers(flags);
  return {
    family: "test",
    tool,
    key: `${key}${scope ? `:scope:${scope}` : ""}${modifierSuffix(modifiers)}`,
    ...(modifiers.length > 0 ? { modifiers } : {}),
    ...(isSuite !== undefined ? { isSuite } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(scope ? { workspace: scope } : {}),
    ...(flags.some((f) => f.name === "--recursive") ? { recursive: true } : {}),
  };
}

export function buildScopedToolTarget(clean: string, family: "typecheck" | "lint", tool: string, tokens: string[]): VerificationTarget {
  if (tokens.some((tok) => isNoopFlagToken(tok, tool))) return { key: clean, family: "other" };
  // Prettier's `-c` is --check, not a config selector.
  const args = tool === "prettier" ? tokens.map((tok) => (tok === "-c" ? "--check" : tok)) : tokens;
  const { positionals, flags } = scanArgs(args, LINT_VALUE_FLAGS);
  let identity = tool;
  if (LINT_SUBCOMMANDS[tool]?.includes(positionals[0] ?? "")) {
    const subcommand = positionals.shift()!;
    if (subcommand === "format" || (tool === "biome" && subcommand !== "check")) identity = `${tool}-${subcommand}`;
  }
  if (tool === "prettier") {
    const has = (...names: string[]) => flags.some((f) => names.includes(f.name));
    // Printing formatted output never fails on formatting.
    if (has("--write", "-w")) identity = "prettier-write";
    else if (!has("--check", "--list-different", "-l")) return { key: clean, family: "other" };
  }
  const isProject = (f: { name: string; value?: string }) => PROJECT_FLAGS.has(f.name) && f.value !== undefined;
  const narrowed = flags.some((f) => !isProject(f) && !HARMLESS_LINT_FLAGS.has(f.name) &&
    !((f.name === "--watch" || f.name === "--watchall") && f.value === "false"));
  if (narrowed) return { key: `verify:${family}:filtered:${clean}`, family, tool: identity, isSuite: false };
  // Like `go test`, `go vet` checks only package "." unless given ./...
  const isGoVet = tool === "go-vet";
  if (isGoVet && positionals.length === 0) positionals.push(".");
  const paths = uniqueSorted(positionals.map((p) => normalizeScopeValue(p) || "."));
  const wholeTree = isGoVet ? paths.length === 1 && paths[0] === "..." : paths.includes(".");
  const files = wholeTree ? [] : paths;
  const project = uniqueSorted(flags.filter(isProject).map((f) => normalizeFileToken(f.value!))).join(",");
  const prefix = `verify:${family}:${identity}`;
  const modifiers = strictnessModifiers(flags);
  const base = { family, tool: identity, ...(modifiers.length > 0 ? { modifiers } : {}) };
  const mods = modifierSuffix(modifiers);
  if (project) {
    const suffix = files.length > 0 ? `:files:${files.join(",")}` : "";
    return { ...base, key: `${prefix}:project:${project}${suffix}${mods}`, isSuite: false };
  }
  if (files.length > 0) {
    return { ...base, key: `${prefix}:files:${files.join(",")}${mods}`, files, isSuite: false };
  }
  return { ...base, key: `${prefix}:suite${mods}`, isSuite: true };
}

/** Package-manager workspace selectors; tokens after `--` belong to the script. */
export function splitWorkspaceSelectors(tokens: string[]): { rest: string[]; workspace?: string } {
  const rest: string[] = [];
  const selected = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--") { rest.push(...tokens.slice(i)); break; }
    if (tok === "--workspaces") { selected.add("*"); continue; }
    const match = tok.match(/^(-w|--workspace|--prefix)(?:=(.*))?$/);
    const next = tokens[i + 1];
    const value = match && (match[2] ?? (next && !next.startsWith("-") ? tokens[++i] : undefined));
    if (value) selected.add(`${match![1] === "--prefix" ? "prefix=" : ""}${normalizeScopeValue(value)}`);
    else rest.push(tok);
  }
  return { rest, ...(selected.size > 0 ? { workspace: Array.from(selected).sort().join(",") } : {}) };
}
