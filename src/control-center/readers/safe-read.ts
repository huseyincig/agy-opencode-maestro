import fs from "node:fs";

// Small shared fail-closed synchronous reader for Control Center JSON/JSONL
// data files: lstat rejects symlinks, O_NOFOLLOW open closes the TOCTOU gap,
// and fstat enforces the caller's byte cap before allocation/decoding.

export type SafeReadFailure = "not_found" | "symlink" | "not_regular" | "too_large" | "changed" | "unreadable";

export interface SafeOpenOptions {
  maxBytes: number;
  allowOversize?: boolean;
}

export type SafeOpenResult =
  | { ok: true; fd: number; stat: fs.Stats }
  | { ok: false; reason: SafeReadFailure; size?: number };

export type SafeReadResult =
  | { ok: true; text: string; bytes: number; stat: fs.Stats }
  | { ok: false; reason: SafeReadFailure; size?: number };

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

export function statRegularFile(filePath: string, opts: SafeOpenOptions): { ok: true; stat: fs.Stats } | { ok: false; reason: SafeReadFailure; size?: number } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    const code = errnoCode(err);
    return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "unreadable" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (!stat.isFile()) return { ok: false, reason: "not_regular" };
  if (!opts.allowOversize && stat.size > opts.maxBytes) return { ok: false, reason: "too_large", size: stat.size };
  return { ok: true, stat };
}

export function openRegularFile(filePath: string, opts: SafeOpenOptions): SafeOpenResult {
  const checked = statRegularFile(filePath, opts);
  if (!checked.ok) return checked;
  let fd: number;
  try {
    const nofollow = fs.constants.O_NOFOLLOW ?? 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
  } catch (err) {
    const code = errnoCode(err);
    return {
      ok: false,
      reason: code === "ELOOP" ? "symlink" : code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "unreadable",
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) { fs.closeSync(fd); return { ok: false, reason: "not_regular" }; }
    if (!opts.allowOversize && stat.size > opts.maxBytes) {
      fs.closeSync(fd);
      return { ok: false, reason: "too_large", size: stat.size };
    }
    if (stat.ino !== checked.stat.ino || stat.dev !== checked.stat.dev) {
      fs.closeSync(fd);
      return { ok: false, reason: "changed" };
    }
    return { ok: true, fd, stat };
  } catch {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return { ok: false, reason: "unreadable" };
  }
}

export function readRegularFileFd(fd: number, size: number): Buffer {
  const safeSize = Math.max(0, Math.trunc(size));
  const buf = Buffer.allocUnsafe(safeSize);
  let read = 0;
  while (read < safeSize) {
    const n = fs.readSync(fd, buf, read, safeSize - read, read);
    if (n <= 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}

export function readRegularFileText(filePath: string, opts: SafeOpenOptions): SafeReadResult {
  const opened = openRegularFile(filePath, opts);
  if (!opened.ok) return opened;
  try {
    const buf = readRegularFileFd(opened.fd, opened.stat.size);
    return { ok: true, text: buf.toString("utf8"), bytes: buf.length, stat: opened.stat };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    try { fs.closeSync(opened.fd); } catch { /* ignore */ }
  }
}
