import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readonlyGitEnv } from "../git-env.js";
import { isPathInsideDir } from "../security.js";

export type EvidenceFreshness = "valid" | "stale" | "missing" | "unverified" | "isolated";

export interface FileEvidenceSnapshot {
  revision?: string;
  fileFingerprints?: Record<string, string>;
}

const MAX_FINGERPRINT_FILES = 20;
const MAX_FINGERPRINT_BYTES = 2 * 1024 * 1024;

export function normalizeEvidencePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function readShortGitHeadSync(cwd: string): string | undefined {
  if (!cwd || !fs.existsSync(cwd)) return undefined;
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 400,
      stdio: ["ignore", "pipe", "ignore"],
      env: readonlyGitEnv(),
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function computeFileFingerprint(rootDir: string, relPath: string, maxMtimeMs?: number): string | null {
  const norm = normalizeEvidencePath(relPath);
  if (!norm || path.isAbsolute(norm)) return null;
  const abs = path.resolve(rootDir, norm);
  if (!isPathInsideDir(abs, rootDir)) return null;
  let fd: number | null = null;
  try {
    const nonBlock = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
    fd = fs.openSync(abs, fs.constants.O_RDONLY | nonBlock);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FINGERPRINT_BYTES) return null;
    if (maxMtimeMs !== undefined && st.mtimeMs >= maxMtimeMs) return null;
    const buf = fs.readFileSync(fd);
    return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function captureEvidenceSnapshot(
  cwd: string,
  referencedPaths: string[],
  maxFiles = MAX_FINGERPRINT_FILES,
  opts: { maxMtimeMs?: number } = {},
): FileEvidenceSnapshot {
  const revision = readShortGitHeadSync(cwd);
  const fileFingerprints: Record<string, string> = {};
  const seen = new Set<string>();
  for (const raw of referencedPaths) {
    if (seen.size >= maxFiles) break;
    const norm = normalizeEvidencePath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const fp = computeFileFingerprint(cwd, norm, opts.maxMtimeMs);
    if (fp) fileFingerprints[norm] = fp;
  }
  return {
    ...(revision ? { revision } : {}),
    ...(Object.keys(fileFingerprints).length > 0 ? { fileFingerprints } : {}),
  };
}

export interface ClassifyFreshnessOptions {
  filePath: string;
  artifactScope?: "shared-workspace" | "isolated-worktree" | "unknown";
  consumerCwd?: string;
  recordedFingerprint?: string;
  recordedRevision?: string;
  currentRevision?: string;
}

export function classifyEvidenceFreshness(opts: ClassifyFreshnessOptions): EvidenceFreshness {
  if (opts.artifactScope === "isolated-worktree") return "isolated";
  if (!opts.consumerCwd || opts.artifactScope === "unknown") return "unverified";
  const norm = normalizeEvidencePath(opts.filePath);
  if (!norm || path.isAbsolute(norm)) return "unverified";
  const abs = path.resolve(opts.consumerCwd, norm);
  if (!isPathInsideDir(abs, opts.consumerCwd)) return "unverified";
  if (!fs.existsSync(abs)) return "missing";

  if (opts.recordedFingerprint) {
    const currentFp = computeFileFingerprint(opts.consumerCwd, norm);
    if (!currentFp) return "unverified";
    return currentFp === opts.recordedFingerprint ? "valid" : "stale";
  }
  if (opts.recordedRevision && opts.currentRevision && opts.recordedRevision !== opts.currentRevision) {
    return "stale";
  }
  return "unverified";
}

export function formatFreshnessTag(freshness: EvidenceFreshness | undefined): string {
  if (!freshness) return "";
  if (freshness === "stale") return " [stale — re-read before relying on prior evidence]";
  return ` [${freshness}]`;
}
