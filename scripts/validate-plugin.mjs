import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Portable ESM directory resolution.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const warnings = [];
let manifestVersion = null;

function fail(msg) {
  errors.push(msg);
}

function warn(msg) {
  warnings.push(msg);
}

function assertNoBom(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    fail(`UTF-8 BOM detected in ${path.relative(root, filePath)}`);
  }
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist"].includes(entry.name)) continue;
    if (entry.isDirectory() && entry.name.startsWith(".") && entry.name !== ".github") continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let target;
      try {
        target = fs.realpathSync(full);
      } catch {
        fail(`Broken symlink in plugin tree: ${path.relative(root, full)}`);
        continue;
      }
      const rel = path.relative(root, target);
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        fail(`Symlink escapes plugin root: ${path.relative(root, full)}`);
      }
      continue;
    }
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// 1. Validate plugin.json
const pluginJsonPath = path.join(root, "plugin.json");
if (!fs.existsSync(pluginJsonPath)) {
  fail("Missing plugin.json at plugin root");
} else {
  assertNoBom(pluginJsonPath);
  const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
  manifestVersion = typeof manifest.version === "string" ? manifest.version : null;
  if (manifest.name !== "agy-opencode-maestro") {
    fail(`Expected plugin.json name "agy-opencode-maestro", got "${manifest.name}"`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version ?? "")) {
    fail(`Invalid semver version in plugin.json: "${manifest.version}"`);
  }
  const pkgJsonPath = path.join(root, "package.json");
  const versionTsPath = path.join(root, "src", "version.ts");
  if (fs.existsSync(pkgJsonPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    if (pkg.version !== manifest.version) {
      fail(`Version mismatch: plugin.json="${manifest.version}" vs package.json="${pkg.version}"`);
    }
  }
  if (fs.existsSync(versionTsPath)) {
    const vText = fs.readFileSync(versionTsPath, "utf8");
    const m = vText.match(/PLUGIN_VERSION\s*=\s*"([^"]+)"/);
    if (!m || m[1] !== manifest.version) {
      fail(`Version mismatch: plugin.json="${manifest.version}" vs src/version.ts="${m?.[1] ?? "missing"}"`);
    }
  }
  if (!manifest.displayName || !manifest.description) {
    fail("plugin.json must define displayName and description");
  }
  if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length !== 3) {
    fail("plugin.json must define exactly 3 suggestedPrompts");
  }
  if (!manifest.logo || !fs.existsSync(path.join(root, manifest.logo))) {
    fail(`plugin.json logo missing on disk: "${manifest.logo}"`);
  }
  for (const urlField of ["homepage", "repository"]) {
    const val = typeof manifest[urlField] === "string" ? manifest[urlField] : manifest[urlField]?.url;
    if (val && !val.startsWith("https://")) {
      fail(`plugin.json ${urlField} must use https://: "${val}"`);
    }
  }
}

// 2. Validate mcp_config.json
const REGISTERED_AOM_TOOLS = new Set([
  "aom_delegate_task", "aom_delegate_batch", "aom_start_task", "aom_wait_tasks",
  "aom_task_status", "aom_task_logs", "aom_steer_task", "aom_cancel_task", "aom_integrate_worktree",
  "aom_feedback", "aom_collab_publish", "aom_collab_read", "aom_team",
  "aom_doctor", "aom_list_roles", "aom_list_models", "aom_find_skills", "aom_configure_role",
]);
const REQUIRED_BACKGROUND_TOOLS = ["aom_delegate_task", "aom_delegate_batch", "aom_wait_tasks"];
const TOOL_CONFIG_KEYS = new Set(["background", "eager"]);
const mcpConfigPath = path.join(root, "mcp_config.json");
if (!fs.existsSync(mcpConfigPath)) {
  fail("Missing mcp_config.json at plugin root");
} else {
  assertNoBom(mcpConfigPath);
  const raw = fs.readFileSync(mcpConfigPath, "utf8");
  const mcp = JSON.parse(raw);
  const srv = mcp?.mcpServers?.["aom"];
  if (!srv) {
    fail('mcp_config.json must define mcpServers["aom"]');
  } else {
    if (srv.eager !== undefined && srv.eager !== false) {
      fail('mcp_config.json "eager" must be omitted or false (Antigravity drops eager tools)');
    }
    if (srv.command !== "node") {
      fail(`Expected mcp_config command "node", got "${srv.command}"`);
    }
    const args = Array.isArray(srv.args) ? srv.args : [];
    if (!args.includes("${PLUGIN_ROOT}/dist/server.mjs")) {
      fail('mcp_config.json args must include "${PLUGIN_ROOT}/dist/server.mjs"');
    }
    if (!args.some((a) => String(a).includes("${PLUGIN_DATA}"))) {
      fail('mcp_config.json args must pass "${PLUGIN_DATA}"');
    }
    if (srv.timeoutSeconds === undefined) {
      warn("mcp_config.json should set timeoutSeconds >= 60 (recommended 3660)");
    } else if (typeof srv.timeoutSeconds !== "number" || !Number.isFinite(srv.timeoutSeconds)) {
      fail('mcp_config.json "timeoutSeconds" must be a finite number');
    } else if (srv.timeoutSeconds < 60) {
      warn("mcp_config.json should set timeoutSeconds >= 60 (recommended 3660)");
    }
    if (!srv.tools || typeof srv.tools !== "object" || Array.isArray(srv.tools)) {
      fail('mcp_config.json "tools" must be a plain object configuring the required backgrounded tools');
    } else {
      for (const [toolName, toolCfg] of Object.entries(srv.tools)) {
        if (!REGISTERED_AOM_TOOLS.has(toolName)) {
          fail(`mcp_config.json tools["${toolName}"] is not a registered aom_* tool`);
        }
        if (!toolCfg || typeof toolCfg !== "object" || Array.isArray(toolCfg)) {
          fail(`mcp_config.json tools["${toolName}"] must be a plain object`);
          continue;
        }
        for (const key of Object.keys(toolCfg)) {
          if (!TOOL_CONFIG_KEYS.has(key)) {
            fail(`mcp_config.json tools["${toolName}"] has unknown key "${key}"`);
          }
        }
        if (toolCfg.background !== undefined && toolCfg.background !== "always" && toolCfg.background !== "off") {
          fail(`mcp_config.json tools["${toolName}"].background must be "always" or "off"`);
        }
        if (toolCfg.eager !== undefined) {
          if (typeof toolCfg.eager !== "boolean") {
            fail(`mcp_config.json tools["${toolName}"].eager must be a boolean`);
          } else if (toolCfg.eager !== false) {
            fail(`mcp_config.json tools["${toolName}"].eager must not be true (Antigravity drops eager tools)`);
          }
        }
      }
      for (const requiredTool of REQUIRED_BACKGROUND_TOOLS) {
        const cfg = srv.tools[requiredTool];
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
          fail(`mcp_config.json "tools" must configure required backgrounded tool "${requiredTool}"`);
        } else if (cfg.background !== "always") {
          fail(`mcp_config.json tools["${requiredTool}"].background must be "always"`);
        }
      }
    }
  }
}

// 3. Validate dist/server.mjs bundle (B15.6: verify version parity & source freshness)
const bundlePath = path.join(root, "dist", "server.mjs");
if (!fs.existsSync(bundlePath)) {
  fail("Missing dist/server.mjs (run npm run build)");
} else {
  const helpRes = spawnSync(process.execPath, [bundlePath, "--help"], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 5000,
  });
  if (helpRes.error || helpRes.status !== 0) {
    fail(`dist/server.mjs failed --help check: ${helpRes.error?.message ?? `exit ${helpRes.status}`}`);
  } else {
    const combinedHelp = `${helpRes.stdout ?? ""}\n${helpRes.stderr ?? ""}`;
    if (manifestVersion && !combinedHelp.includes(`v${manifestVersion}`)) {
      fail(`dist/server.mjs --help reported wrong version (expected v${manifestVersion}); re-run npm run build`);
    }
    const bundleMtime = fs.statSync(bundlePath).mtimeMs;
    const srcFiles = walkFiles(path.join(root, "src"));
    const newestSrc = srcFiles.reduce((max, f) => Math.max(max, fs.statSync(f).mtimeMs), 0);
    if (newestSrc > bundleMtime + 1000) {
      fail("dist/server.mjs is older than src/ files (re-run npm run build)");
    }
    if (fs.existsSync(path.join(root, "src", "mcp", "server.ts"))) {
      const bundleText = fs.readFileSync(bundlePath, "utf8");
      for (const toolName of REGISTERED_AOM_TOOLS) {
        if (!bundleText.includes(`"${toolName}"`)) {
          fail(`dist/server.mjs does not contain registered tool "${toolName}" (re-run npm run build)`);
        }
      }
    }
  }
}

// 3b. Validate dist/control-center.mjs bundle (required when main.ts exists)
const ccMainPath = path.join(root, "src", "control-center", "main.ts");
const ccBundlePath = path.join(root, "dist", "control-center.mjs");
if (fs.existsSync(ccMainPath)) {
  if (!fs.existsSync(ccBundlePath)) {
    fail("Missing dist/control-center.mjs (run npm run build)");
  } else {
    const ccHelp = spawnSync(process.execPath, [ccBundlePath, "--help"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000,
    });
    if (ccHelp.error || ccHelp.status !== 0) {
      fail(`dist/control-center.mjs failed --help check: ${ccHelp.error?.message ?? `exit ${ccHelp.status}`}`);
    } else {
      const combined = `${ccHelp.stdout ?? ""}\n${ccHelp.stderr ?? ""}`;
      if (manifestVersion && !combined.includes(`v${manifestVersion}`)) {
        fail(`dist/control-center.mjs --help reported wrong version (expected v${manifestVersion}); re-run npm run build`);
      }
    }
  }
}

// 3c. Validate optional hooks.json (named hook entries, each mapping event names to handlers)
const HOOK_EVENTS = new Set(["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"]);
const FORBIDDEN_HOOK_KEYS = ["inherits", "entries", "exclude"];
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function hookCommands(node) {
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === "command" && typeof value === "string" ? [value] : hookCommands(value));
}
function validateHooks(hooksPath) {
  assertNoBom(hooksPath);
  let hooks;
  try {
    hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(`hooks.json is not valid JSON: ${err.message}`);
    return;
  }
  if (!isPlainObject(hooks)) {
    fail("hooks.json must be a JSON object");
    return;
  }
  for (const key of FORBIDDEN_HOOK_KEYS) {
    if (key in hooks) fail(`hooks.json has forbidden key "${key}"`);
  }
  for (const [name, entry] of Object.entries(hooks)) {
    if (FORBIDDEN_HOOK_KEYS.includes(name)) continue;
    if (!isPlainObject(entry)) {
      fail(`hooks.json entry "${name}" must be a plain object`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (FORBIDDEN_HOOK_KEYS.includes(key)) fail(`hooks.json entry "${name}" has forbidden key "${key}"`);
      else if (key !== "enabled" && !HOOK_EVENTS.has(key)) fail(`hooks.json entry "${name}" has unknown event "${key}"`);
    }
  }
  if (hookCommands(hooks).some((c) => c.includes("dist/hook.mjs")) && !fs.existsSync(path.join(root, "dist", "hook.mjs"))) {
    fail("hooks.json references dist/hook.mjs but it is missing (run npm run build)");
  }
}
const hooksJsonPath = path.join(root, "hooks.json");
if (fs.existsSync(hooksJsonPath)) validateHooks(hooksJsonPath);

// 4. Validate rules/AGENTS.md and rules/GEMINI.md (plain Markdown, NO frontmatter)
const RULE_FILE_TRUNCATION_BYTES = 24_000;
for (const ruleFile of ["AGENTS.md", "GEMINI.md"]) {
  const rulesPath = path.join(root, "rules", ruleFile);
  if (!fs.existsSync(rulesPath)) {
    fail(`Missing rules/${ruleFile}`);
  } else {
    assertNoBom(rulesPath);
    const rulesText = fs.readFileSync(rulesPath, "utf8");
    if (rulesText.startsWith("---")) {
      fail(`rules/${ruleFile} must be plain Markdown with NO YAML frontmatter`);
    }
    const ruleBytes = Buffer.byteLength(rulesText, "utf8");
    if (ruleBytes > RULE_FILE_TRUNCATION_BYTES) {
      warn(`rules/${ruleFile} is ${ruleBytes} bytes; AGY truncates rule files at 24,000 bytes`);
    }
  }
}

// 5. Validate skills/agy-opencode-maestro/SKILL.md and bundled worker-skills/
const skillPath = path.join(root, "skills", "agy-opencode-maestro", "SKILL.md");
if (!fs.existsSync(skillPath)) {
  fail("Missing skills/agy-opencode-maestro/SKILL.md");
} else {
  assertNoBom(skillPath);
  const skillText = fs.readFileSync(skillPath, "utf8");
  if (!skillText.startsWith("---\n") || !skillText.includes("name: agy-opencode-maestro") || !skillText.includes("description:")) {
    fail("skills/agy-opencode-maestro/SKILL.md must have valid frontmatter with name and description");
  }
}

const REQUIRED_WORKER_SKILLS = [
  "codebase-investigation",
  "architecture-review",
  "security-assessment",
  "implementation-verification",
  "interface-design",
  "technical-writing",
  "interface-inspection",
];
for (const ws of REQUIRED_WORKER_SKILLS) {
  const wsPath = path.join(root, "worker-skills", ws, "SKILL.md");
  if (!fs.existsSync(wsPath)) {
    fail(`Missing bundled worker skill: worker-skills/${ws}/SKILL.md`);
  } else {
    assertNoBom(wsPath);
    const wsText = fs.readFileSync(wsPath, "utf8");
    if (!wsText.startsWith("---\n") || !wsText.includes(`name: ${ws}`) || !wsText.includes("description:")) {
      fail(`worker-skills/${ws}/SKILL.md must have valid frontmatter with name: ${ws} and description`);
    }
  }
}

// 6. Scan tracked source/docs/assets for leaked host paths, console.log on stdout, and 500-line ceiling
const MAX_HANDWRITTEN_LINES = 500;
const leakedPathRe = /(?:(?:^|[\s"'(\[=:])(?:\/Users\/|\/root\/)|[A-Za-z]:\\Users\\|\$\{CLAUDE_PLUGIN_ROOT\})/;
for (const file of walkFiles(root)) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");
  if (
    (rel.startsWith("src/") && (rel.endsWith(".ts") || rel.endsWith(".tsx"))) ||
    (rel.startsWith("tests/") && (rel.endsWith(".ts") || rel.endsWith(".tsx"))) ||
    (rel.startsWith("scripts/") && rel.endsWith(".mjs"))
  ) {
    const lineCount = text.length === 0 ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
    if (lineCount > MAX_HANDWRITTEN_LINES) {
      fail(`File exceeds ${MAX_HANDWRITTEN_LINES}-line ceiling (${lineCount} lines): ${rel}`);
    }
  }
  if (rel === "scripts/validate-plugin.mjs") continue;
  assertNoBom(file);
  if (leakedPathRe.test(text)) {
    fail(`Leaked machine-specific path or legacy variable in ${rel}`);
  }
  if (rel.startsWith("src/") && (rel.endsWith(".ts") || rel.endsWith(".tsx")) && /\bconsole\.log\s*\(/.test(text)) {
    fail(`Forbidden console.log() in ${rel} (stdout is reserved for MCP stdio frames)`);
  }
  // UI XSS ban: Preact text escaping only — never raw HTML sinks in the UI tree.
  if (rel.startsWith("src/control-center/ui/")) {
    if (/dangerouslySetInnerHTML/.test(text)) {
      fail(`Forbidden dangerouslySetInnerHTML in ${rel} (use Preact text children)`);
    }
    if (/\.innerHTML\b/.test(text)) {
      fail(`Forbidden .innerHTML assignment/read in ${rel} (use Preact text children)`);
    }
    if (/\.outerHTML\b/.test(text)) {
      fail(`Forbidden .outerHTML assignment/read in ${rel} (use Preact text children)`);
    }
  }
}

for (const w of warnings) {
  process.stderr.write(`WARN: ${w}\n`);
}
if (errors.length > 0) {
  for (const e of errors) {
    process.stderr.write(`ERROR: ${e}\n`);
  }
  process.exit(1);
}

// B15.5: Report actual warning count instead of hardcoded 0.
const warnLabel = warnings.length === 1 ? "warning" : "warnings";
process.stdout.write(`Plugin validation passed with 0 errors and ${warnings.length} ${warnLabel}.\n`);
