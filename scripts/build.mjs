import { build } from "esbuild";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const serverOut = path.join(distDir, "server.mjs");
const controlCenterOut = path.join(distDir, "control-center.mjs");
const uiJsOut = path.join(distDir, "control-center-ui.js");
const uiCssOut = path.join(distDir, "control-center-ui.css");
const uiEntry = path.join(root, "src", "control-center", "ui", "index.tsx");
const uiCssSrc = path.join(root, "src", "control-center", "ui", "styles.css");
fs.mkdirSync(distDir, { recursive: true });

const BANNER = [
  "#!/usr/bin/env node",
  'import { createRequire as __aomCreateRequire } from "node:module";',
  "const require = __aomCreateRequire(import.meta.url);",
].join("\n");

function chmodExecutable(file) {
  if (process.platform !== "win32") fs.chmodSync(file, 0o755);
}

function assertNoControlCenterInputs(metafile, outfile) {
  const inputs = Object.keys(metafile?.inputs ?? {});
  const offenders = inputs
    .map((name) => name.replace(/\\/g, "/"))
    .filter((name) => name.includes("src/control-center/"));
  if (offenders.length > 0) {
    throw new Error(
      `${path.relative(root, outfile)} must not import Control Center sources, found: ${offenders.join(", ")}`,
    );
  }
}

// 1. Optional Preact UI bundle + stylesheet (only when the UI entry exists;
//    once present, both outputs are always required).
if (fs.existsSync(uiEntry)) {
  await build({
    entryPoints: [uiEntry],
    outfile: uiJsOut,
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    jsxImportSource: "preact",
    target: "es2022",
    sourcemap: false,
    minify: true,
  });
  if (!fs.existsSync(uiCssSrc)) {
    throw new Error(`Missing UI stylesheet required by ${path.relative(root, uiEntry)}: ${path.relative(root, uiCssSrc)}`);
  }
  const css = fs.readFileSync(uiCssSrc);
  if (css.length === 0) throw new Error(`UI stylesheet is empty: ${path.relative(root, uiCssSrc)}`);
  fs.writeFileSync(uiCssOut, css);
  const cssHash = crypto.createHash("sha256").update(css).digest("hex").slice(0, 12);
  process.stdout.write(`Built ${path.relative(root, uiCssOut)} (sha256:${cssHash})\n`);
} else {
  // E1-10: Remove stale UI bundle outputs when the optional UI entry is absent.
  for (const stale of [uiJsOut, uiCssOut]) {
    try {
      fs.rmSync(stale, { force: true });
    } catch {
      // Best-effort cleanup; the bundle build below still validates the core dist outputs.
    }
  }
}

// 2. Standalone Control Center CLI bundle.
const ccResult = await build({
  entryPoints: [path.join(root, "src", "control-center", "main.ts")],
  outfile: controlCenterOut,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  minify: false,
  metafile: true,
  banner: { js: BANNER },
});
void ccResult;
chmodExecutable(controlCenterOut);

// 3. Antigravity lifecycle hook bundle (see hooks.json). Minified: it is spawned
//    on every hooked event, and imports Node built-ins only.
const hookOut = path.join(distDir, "hook.mjs");
const hookResult = await build({
  entryPoints: [path.join(root, "src", "hook", "main.ts")],
  outfile: hookOut,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  minify: true,
  metafile: true,
  banner: { js: "#!/usr/bin/env node" },
});
assertNoControlCenterInputs(hookResult.metafile, hookOut);
chmodExecutable(hookOut);

// 4. MCP server bundle LAST (preserves the mtime freshness invariant in
//    scripts/validate-plugin.mjs) with a metafile assertion proving zero
//    src/control-center/** inputs enter dist/server.mjs.
const serverResult = await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: serverOut,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  minify: false,
  metafile: true,
  banner: { js: BANNER },
});
assertNoControlCenterInputs(serverResult.metafile, serverOut);
chmodExecutable(serverOut);

for (const file of [controlCenterOut, hookOut, serverOut]) {
  const sizeKb = (fs.statSync(file).size / 1024).toFixed(1);
  process.stdout.write(`Built ${path.relative(root, file)} (${sizeKb} KiB)\n`);
}
