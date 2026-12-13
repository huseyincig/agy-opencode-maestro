import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StaticAsset, StaticAssetManifest } from "./server.js";

// Static UI assets are served exclusively from this explicit allowlist map.
// Request paths are never joined to the filesystem: the server looks up the
// logical key ("app.js" / "app.css") in the manifest loaded here from fixed
// sibling bundle filenames (`dist/control-center-ui.{js,css}`).
// F10: each bundle is also registered under a content-hashed immutable key
// (app.<12-char sha256>.js|css) so the HTML shell can reference a new URL on
// upgrade; the stable keys stay no-cache with an ETag.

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

export function contentHash(body: string | Buffer): string {
  return crypto.createHash("sha256").update(body).digest("hex").slice(0, 12);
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
  const bodies = new Map<string, { body: Buffer; contentType: string; stableKeys: string[] }>();
  for (const entry of CONTROL_CENTER_ASSET_ALLOWLIST) {
    const body = readFirstExisting(dirs, entry.fileName);
    if (body === null) continue;
    const slot = bodies.get(entry.fileName) ?? { body, contentType: entry.contentType, stableKeys: [] };
    if (!slot.stableKeys.includes(entry.key)) slot.stableKeys.push(entry.key);
    bodies.set(entry.fileName, slot);
  }
  const manifest: Record<string, StaticAsset> = {};
  for (const [fileName, slot] of bodies) {
    const hash = contentHash(slot.body);
    const ext = fileName.endsWith(".css") ? "css" : "js";
    const etag = `"${hash}"`;
    manifest[`app.${hash}.${ext}`] = { body: slot.body, contentType: slot.contentType, immutable: true, etag };
    for (const key of slot.stableKeys) {
      manifest[key] = { body: slot.body, contentType: slot.contentType, immutable: false, etag };
    }
  }
  return manifest;
}

export const getControlCenterAssets = loadControlCenterAssets;
export const createStaticAssetManifest = loadControlCenterAssets;
export const loadStaticAssets = loadControlCenterAssets;

function assetMap(manifest: StaticAssetManifest | undefined): Map<string, StaticAsset> {
  if (!manifest) return new Map();
  return manifest instanceof Map ? new Map(manifest) : new Map(Object.entries(manifest));
}

export function buildIndexHtml(assets?: StaticAssetManifest): string {
  const map = assetMap(assets);
  const pick = (pattern: RegExp, fallback: string, alt: string): string => {
    for (const key of map.keys()) if (pattern.test(key)) return `/assets/${key}`;
    return `/assets/${map.has(fallback) ? fallback : alt}`;
  };
  const js = pick(/^app\.[0-9a-f]{12}\.js$/, "app.js", "app.js");
  const css = pick(/^app\.[0-9a-f]{12}\.css$/, "app.css", "app.css");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Maestro Control Center</title><link rel="stylesheet" href="${css}"></head><body><div id="app"></div><script type="module" src="${js}"></script></body></html>`;
}

export default loadControlCenterAssets;
