import { sanitizeFeedbackText } from "../../feedback.js";
import { redactText } from "../../security.js";
import { assertNoForbiddenSecrets } from "../security/project.js";

// Static redacted JSON export (P03 §3.4 / §5.1): T3 and T4 fields are stripped
// unconditionally, T2 workspace paths are excluded by default and only kept
// (scrubbed through sanitizeFeedbackText) when includeT2 === true. The result
// is validated with the T4 structural tripwire before serialization.

export interface JsonExportOptions {
  includeT2?: boolean;
  scope?: string;
}

export interface JsonExportResult {
  filename: string;
  contentType: "application/json; charset=utf-8";
  body: string;
}

const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'`)\],;]*/g;
const POSIX_ABS_PATH_RE = /(?:^|(?<=[\s"'`(\[=:]))\/[^\s"'`)\],;]+/g;

// T4 secret-bearing key names (normalized: lowercase, separators removed).
const FORBIDDEN_T4_KEYS = new Set([
  "password",
  "passwd",
  "apikey",
  "secret",
  "secretkey",
  "token",
  "privatekey",
  "authorization",
  "instructions",
  "cookie",
  "credentials",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "valuekey",
  "authtoken",
  "bearertoken",
  "clientsecret",
  "apisecret",
  "sessionkey",
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}

function isT4Key(norm: string, parentNorm: string | null): boolean {
  if (FORBIDDEN_T4_KEYS.has(norm)) return true;
  if (parentNorm !== null && parentNorm === "value" && norm === "key") return true;
  if (parentNorm !== null && norm === "value" && (parentNorm.includes("credential") || parentNorm === "credentials")) {
    return true;
  }
  // accessToken / refreshToken style names end in a secret-bearing suffix,
  // while token *counts* (tokenCount, tokens) are operational metadata.
  if (
    norm.endsWith("password") ||
    norm.endsWith("apikey") ||
    norm.endsWith("token") ||
    norm.endsWith("secretkey")
  ) {
    return true;
  }
  return false;
}

// T3 restricted-content keys: raw messages, prompts, tool outputs, diffs.
const T3_EXACT_KEYS = new Set([
  "t3",
  "tier3",
  "content",
  "contents",
  "rawcontent",
  "raw",
  "rawtext",
  "body",
  "text",
  "output",
  "outputtext",
  "tooloutput",
  "tooloutputs",
  "stdout",
  "stderr",
  "transcript",
  "fulltranscript",
  "summaryexcerpt",
  "rawsummary",
  "patch",
  "patches",
]);

function isT3Key(norm: string): boolean {
  if (T3_EXACT_KEYS.has(norm)) return true;
  // Raw-content variants (sessionMessages, messageBody, promptText, rawDiff)
  // are dropped, while operational counts (messageCount, promptTokens,
  // diffCount) survive as T0/T1 metadata.
  if (
    norm.endsWith("message") ||
    norm.endsWith("messages") ||
    norm.includes("messagebody") ||
    norm.includes("messagecontent") ||
    norm.includes("messagetext")
  ) {
    return true;
  }
  if (
    norm.endsWith("prompt") ||
    norm.endsWith("prompts") ||
    norm.includes("prompttext") ||
    norm.includes("promptbody") ||
    norm.includes("promptcontent")
  ) {
    return true;
  }
  if (
    norm.endsWith("diff") ||
    norm.endsWith("diffs") ||
    norm.includes("difftext") ||
    norm.includes("diffcontent") ||
    norm.includes("patchtext")
  ) {
    return true;
  }
  if (norm.endsWith("transcript")) return true;
  return false;
}

// T2 confidential workspace metadata (P02 tier table): paths + identifiers.
const T2_KEYS = new Set([
  "t2",
  "tier2",
  "cwd",
  "lockroot",
  "canonicaldir",
  "worktreepath",
  "logpath",
  "filepath",
  "filepaths",
  "fileschanged",
  "changedfiles",
  "configpaths",
  "configpath",
  "workspaceroot",
  "sourceworkspace",
  "workspacepath",
  "workspacepaths",
  "rootpath",
  "path",
  "paths",
  "file",
  "files",
  "ownerinstanceid",
  "canonicalscopes",
  "writescope",
  "directory",
  "dir",
]);

const TIER_MARKER_KEYS = new Set([
  "tier",
  "securitytier",
  "tierlevel",
  "classification",
  "tierclassification",
  "sensitivity",
]);

function tierMarkerLevel(value: unknown): "T2" | "T3" | "T4" | null {
  if (typeof value !== "string") return null;
  const norm = value.trim().toUpperCase().replace(/[\s_-]/g, "");
  if (norm === "T2" || norm === "TIER2") return "T2";
  if (norm === "T3" || norm === "TIER3") return "T3";
  if (norm === "T4" || norm === "TIER4") return "T4";
  return null;
}

function scrubString(text: string, includeT2: boolean): string {
  if (includeT2) return sanitizeFeedbackText(text);
  let out = redactText(text);
  out = out.replace(WIN_ABS_PATH_RE, "<path>");
  out = out.replace(POSIX_ABS_PATH_RE, "<path>");
  return out;
}

const MAX_DEPTH = 64;

function processValue(
  value: unknown,
  parentNorm: string | null,
  includeT2: boolean,
  depth: number,
  seen: Set<object>,
): unknown {
  if (typeof value === "string") return scrubString(value, includeT2);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (depth > MAX_DEPTH) return null;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const processed = processValue(item, parentNorm, includeT2, depth + 1, seen);
        return processed === undefined ? null : processed;
      });
    }
    const record = value as Record<string, unknown>;
    // Explicit tier annotation on this object decides its fate wholesale.
    for (const [key, child] of Object.entries(record)) {
      if (!TIER_MARKER_KEYS.has(normalizeKey(key))) continue;
      const level = tierMarkerLevel(child);
      if (level === "T3" || level === "T4") return undefined;
      if (level === "T2" && !includeT2) return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      const norm = normalizeKey(key);
      if (isT4Key(norm, parentNorm)) continue;
      if (isT3Key(norm)) continue;
      if (!includeT2 && T2_KEYS.has(norm)) continue;
      const processed = processValue(child, norm, includeT2, depth + 1, seen);
      if (processed !== undefined) out[key] = processed;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produce the export-safe projection of `snapshot`: T3/T4 stripped always,
 * T2 paths stripped unless includeT2, remaining text scrubbed. Validated
 * with assertNoForbiddenSecrets fail-closed before returning.
 */
export function buildRedactedExportSnapshot(
  snapshot: unknown,
  opts: { includeT2?: boolean } = {},
): unknown {
  const includeT2 = opts.includeT2 === true;
  const processed = processValue(snapshot, null, includeT2, 0, new Set());
  const safe = processed === undefined ? null : processed;
  assertNoForbiddenSecrets(safe);
  return safe;
}

function exportFilename(scope: string | undefined, extension: string): string {
  const slug = (scope ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = "maestro-control-center-export";
  return slug ? `${base}-${slug}.${extension}` : `${base}.${extension}`;
}

export function buildJsonExport(snapshot: unknown, opts: JsonExportOptions = {}): JsonExportResult {
  const safe = buildRedactedExportSnapshot(snapshot, { includeT2: opts.includeT2 === true });
  const body = `${JSON.stringify(safe, null, 2)}\n`;
  return {
    filename: exportFilename(opts.scope, "json"),
    contentType: "application/json; charset=utf-8",
    body,
  };
}
