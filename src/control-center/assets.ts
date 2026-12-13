import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StaticAsset, StaticAssetManifest } from "./server.js";

// Static UI assets are served exclusively from this explicit allowlist map.
// Request paths are never joined to the filesystem: the server looks up the
// logical key ("app.js" / "app.css") in the manifest loaded here from fixed
// sibling bundle filenames (`dist/control-center-ui.{js,css}`).

export interface ControlCenterAssetAllowlistEntry {
  key: string;
  fileName: string;
  contentType: string;
}

export const CONTROL_CENTER_ASSET_ALLOWLIST: readonly ControlCenterAssetAllowlistEntry[] = [
  { key: "app.js", fileName: "control-center-ui.js", contentType: "text/javascript; charset=utf-8" },
  { key: "app.css", fileName: "control-center-ui.css", contentType: "text/css; charset=utf-8" },
  { key: "control-center-ui.js", fileName: "control-center-ui.js", contentType: "text/javascript; charset=utf-8" },
  { key: "control-center-ui.css", fileName: "control-center-ui.css", contentType: "text/css; charset=utf-8" },
];

export interface LoadControlCenterAssetsOptions {
  /** Directory containing the fixed sibling bundle files (defaults to this module's directory). */
  dir?: string;
  bundleDir?: string;
  distDir?: string;
  baseDir?: string;
}

function candidateDirs(opts: LoadControlCenterAssetsOptions): string[] {
  const explicit = opts.dir ?? opts.bundleDir ?? opts.distDir ?? opts.baseDir;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit,
    moduleDir,
    // Development (unbundled) layout: src/control-center/ -> <root>/dist.
    path.join(moduleDir, "..", "..", "dist"),
    path.join(process.cwd(), "dist"),
  ].filter((d): d is string => typeof d === "string" && d.length > 0);
  return [...new Set(candidates.map((d) => path.resolve(d)))];
}

function readFirstExisting(dirs: readonly string[], fileName: string): Buffer | null {
  for (const dir of dirs) {
    const filePath = path.join(dir, fileName);
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return fs.readFileSync(filePath);
      }
    } catch {
      // try the next candidate directory
    }
  }
  return null;
}

/**
 * Load the static asset manifest from the sibling dist bundle using the
 * fixed allowlist above. Missing UI bundles (UI not built yet) simply yield
 * an empty manifest entry set — the server then 404s asset requests.
 */
export function loadControlCenterAssets(opts: LoadControlCenterAssetsOptions = {}): StaticAssetManifest {
  const dirs = candidateDirs(opts);
  const manifest: Record<string, StaticAsset> = {};
  for (const entry of CONTROL_CENTER_ASSET_ALLOWLIST) {
    const body = readFirstExisting(dirs, entry.fileName);
    if (body !== null) manifest[entry.key] = { body, contentType: entry.contentType };
  }
  return manifest;
}

export const getControlCenterAssets = loadControlCenterAssets;
export const createStaticAssetManifest = loadControlCenterAssets;
export const loadStaticAssets = loadControlCenterAssets;

export default loadControlCenterAssets;
