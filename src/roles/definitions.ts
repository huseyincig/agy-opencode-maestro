import type { EffortLevel, RoleName } from "../types.js";

export interface RoleDefinition {
  name: RoleName;
  description: string;
  defaultModel: string;
  defaultVariantsByEffort: Record<EffortLevel, string | null>;
  defaultFallbacks: string[];
  defaultSkills: string[];
  defaultWriteGlobs: string[];
  defaultShellPatterns: string[];
  defaultMcpAllows: string[];
}

export const NON_OVERRIDABLE_CODE_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "go", "rs", "java", "kt", "cs",
  "cpp", "c", "h", "hpp", "rb", "php",
  "swift", "sh", "bash", "zsh", "ps1",
  "sql", "yaml", "yml", "json", "toml",
] as const;

/** Source-code extensions permitted for read-only inspection inside secrets/ source directories (writes remain denied). */
export const READ_ALLOWED_SECRET_CODE_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "py", "go", "rs", "java", "kt", "cs",
  "cpp", "c", "h", "hpp", "rb", "php", "swift",
] as const;

export const FLOOR_SECRET_AND_GIT_PATTERNS = [
  ".git",
  ".git/**",
  "**/.git",
  "**/.git/**",
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "*.key",
  "**/*.key",
  "*.pem",
  "**/*.pem",
  "secrets/**",
  "**/secrets/**",
] as const;

export const DEFAULT_WRITER_GLOBS = [
  "*.md",
  "**/*.md",
  "*.mdx",
  "**/*.mdx",
  "*.txt",
  "**/*.txt",
];

export const DEFAULT_EXPLORER_MCPS = [
  "context7_*",
  "deepwiki_*",
  "gh_grep_*",
];

export const DEFAULT_SHELL_PATTERNS = [
  // Node / JS / TS package-manager verification scripts
  "npm test*",
  "npm run test*",
  "npm run build*",
  "npm run lint*",
  "npm run typecheck*",
  "npm run check*",
  "npm run validate*",
  "npm run format:check*",
  "pnpm test*",
  "pnpm run test*",
  "pnpm run build*",
  "pnpm run lint*",
  "pnpm run typecheck*",
  "pnpm run check*",
  "pnpm run validate*",
  "pnpm run format:check*",
  "yarn test*",
  "yarn build*",
  "yarn lint*",
  "yarn typecheck*",
  "yarn check*",
  "yarn validate*",
  "bun test*",
  "bun run test*",
  "bun run build*",
  "bun run lint*",
  "bun run typecheck*",
  "bun run check*",
  "bun run validate*",
  // Direct JS / TS test, syntax, typecheck & lint runners
  "node --test*",
  "node --check*",
  "/usr/bin/node --test*",
  "/usr/bin/node --check*",
  "/usr/local/bin/node --test*",
  "/usr/local/bin/node --check*",
  "node scripts/*test*",
  "node scripts/*check*",
  "node scripts/*gate*",
  "node scripts/*validate*",
  "node scripts/*verify*",
  "node scripts/*lint*",
  "tsc*",
  "npx tsc*",
  "vue-tsc*",
  "npx vue-tsc*",
  "svelte-check*",
  "npx svelte-check*",
  "vitest*",
  "npx vitest*",
  "jest*",
  "npx jest*",
  "mocha*",
  "npx mocha*",
  "playwright test*",
  "npx playwright test*",
  "oxlint*",
  "npx oxlint*",
  "eslint*",
  "npx eslint*",
  "biome*",
  "npx biome*",
  "prettier --check*",
  "npx prettier --check*",
  // Python
  "pytest*",
  "uv run pytest*",
  "python -m pytest*",
  "python3 -m pytest*",
  "python -m unittest*",
  "python3 -m unittest*",
  "python -m py_compile*",
  "python3 -m py_compile*",
  "ruff check*",
  "ruff format --check*",
  "uv run ruff*",
  "mypy*",
  "uv run mypy*",
  "pyright*",
  "uv run pyright*",
  "flake8*",
  // Go
  "go test*",
  "go vet*",
  "go build*",
  "golangci-lint run*",
  "staticcheck*",
  // Rust
  "cargo test*",
  "cargo check*",
  "cargo clippy*",
  "cargo build*",
  "cargo fmt --check*",
  // Shell syntax & static lint (read-only)
  "bash -n*",
  "sh -n*",
  "shellcheck*",
  // Polyglot build & test runners
  "make test*",
  "make check*",
  "make lint*",
  "make build*",
  "gradle test*",
  "./gradlew test*",
  "mvn test*",
  "dotnet test*",
  "dotnet build*",
  "bundle exec rspec*",
  "mix test*",
  "swift test*",
  "swift build*",
  "zig build test*",
  "phpunit*",
  "composer test*",
  // Plugin validation & read-only Git / search / line-count
  "agy plugin validate*",
  "git status*",
  "git diff*",
  "git log*",
  "git show*",
  "rg *",
  "wc -l*",
];

export function isCodeWriteRole(role: RoleName): boolean {
  return role === "coder" || role === "designer";
}

export function isWriteRole(role: RoleName): boolean {
  return role === "writer" || role === "coder" || role === "designer";
}

export function isDiffReviewRole(role: RoleName): boolean {
  return role === "architect" || role === "sentinel";
}

export const ROLE_DEFINITIONS: Record<RoleName, RoleDefinition> = {
  explorer: {
    name: "explorer",
    description:
      "Read-only local and external research analyst for codebase exploration, dependency tracing, web research, official docs, and authorized research MCP lookups.",
    defaultModel: "opencode-go/beam-contributor#xhigh",
    defaultVariantsByEffort: { fast: "high", balanced: "xhigh", deep: "max" },
    defaultFallbacks: [
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/muse-spark-1.3-contributor#xhigh",
    ],
    defaultSkills: ["codebase-investigation"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: [...DEFAULT_EXPLORER_MCPS],
  },
  architect: {
    name: "architect",
    description:
      "Read-only systems architect for technical solution design, component boundaries, algorithms, performance, scalability, trade-offs, and blind diff reviews.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "high", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#xhigh",
      "opencode-go/mimo-v2.6-flash",
    ],
    defaultSkills: ["architecture-review"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: [],
  },
  sentinel: {
    name: "sentinel",
    description:
      "Read-only security specialist for threat modeling, trust boundary audits, vulnerability analysis, secret/permission checks, and security-focused diff reviews.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "high", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/mimo-v2.6-flash",
      "opencode-go/beam-contributor#max",
    ],
    defaultSkills: ["security-assessment"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: [],
  },
  coder: {
    name: "coder",
    description:
      "Scoped software engineering specialist authorized to implement, debug, refactor, and test code within assigned writeScope or isolated git worktree and run allowlisted verification commands.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "low", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#xhigh",
      "opencode-go/mimo-v2.6-flash",
    ],
    defaultSkills: ["implementation-verification"],
    defaultWriteGlobs: ["**/*"],
    defaultShellPatterns: [...DEFAULT_SHELL_PATTERNS],
    defaultMcpAllows: [],
  },
  designer: {
    name: "designer",
    description:
      "Scoped UI/UX and frontend engineering specialist authorized to design and implement interfaces, layouts, interactions, and accessibility within assigned writeScope or isolated git worktree.",
    defaultModel: "opencode-go/muse-spark-1.3-contributor#high",
    defaultVariantsByEffort: { fast: "medium", balanced: "high", deep: "xhigh" },
    defaultFallbacks: [
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/mimo-v2.6-flash",
    ],
    defaultSkills: ["interface-design"],
    defaultWriteGlobs: ["**/*"],
    defaultShellPatterns: [...DEFAULT_SHELL_PATTERNS],
    defaultMcpAllows: [],
  },
  writer: {
    name: "writer",
    description:
      "Technical documentation specialist authorized to author and update allowed Markdown and text files within workspace scope; cannot edit source code or run shell commands.",
    defaultModel: "opencode-go/hy4-flash#high",
    defaultVariantsByEffort: { fast: "none", balanced: "high", deep: "high" },
    defaultFallbacks: [
      "opencode-go/beam-contributor#high",
      "opencode-go/mimo-v2.6-flash",
    ],
    defaultSkills: ["technical-writing"],
    defaultWriteGlobs: [...DEFAULT_WRITER_GLOBS],
    defaultShellPatterns: [],
    defaultMcpAllows: [],
  },
  vision: {
    name: "vision",
    description:
      "Read-only visual analysis specialist for screenshots, rendered interfaces, diagrams, layouts, visual consistency, and accessibility defect inspection.",
    defaultModel: "opencode-go/mimo-v2.6-flash",
    defaultVariantsByEffort: { fast: null, balanced: null, deep: null },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#high",
      "opencode-go/hy4-flash#high",
    ],
    defaultSkills: ["interface-inspection"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: [],
  },
};
