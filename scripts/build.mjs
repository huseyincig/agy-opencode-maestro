import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFile = path.join(root, "dist", "server.mjs");
fs.mkdirSync(path.dirname(outFile), { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  minify: false,
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __aomCreateRequire } from "node:module";',
      "const require = __aomCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

if (process.platform !== "win32") {
  fs.chmodSync(outFile, 0o755);
}

const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
process.stdout.write(`Built ${path.relative(root, outFile)} (${sizeKb} KiB)\n`);
