import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OpenCodeHttpError, type OpenCodeClient, type PromptFileAttachment, type PromptSkillAttachment } from "./opencode/client.js";
import { FLOOR_SECRET_AND_GIT_PATTERNS } from "./roles/definitions.js";
import { matchesGlobPattern } from "./roles/permissions.js";
import { formatModelRef, isPathInsideDir } from "./security.js";
import type { ModelInfo, ModelRef } from "./types.js";

export type AttachmentModality = "image" | "pdf";

export interface ValidatedAttachment {
  rawPath: string;
  canonicalPath: string;
  relName: string;
  modality: AttachmentModality;
  sizeBytes: number;
  fileAttachment: PromptFileAttachment;
}

export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const ATTACHMENT_MODALITY_BY_EXT: Record<string, AttachmentModality> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".gif": "image",
  ".pdf": "pdf",
};

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

function toPosixRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isFloorBlockedRelative(relPath: string): boolean {
  const normalized = toPosixRel(relPath);
  return FLOOR_SECRET_AND_GIT_PATTERNS.some((pat) => matchesGlobPattern(normalized, pat));
}

function isContainedInAnyRoot(candidate: string, roots: string[]): boolean {
  return roots.some((root) => isPathInsideDir(candidate, root));
}

function statRegularAttachment(canonicalPath: string, rawPath: string): fs.Stats {
  const nonBlock = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
  // canonicalPath is already realpath-resolved; O_NOFOLLOW blocks a post-resolution symlink swap on the final component.
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = fs.openSync(canonicalPath, fs.constants.O_RDONLY | nonBlock | noFollow);
  } catch (err) {
    throw new Error(`Attachment "${rawPath}" could not be opened: ${(err as Error).message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Attachment "${rawPath}" must be a regular file (directories, FIFOs, and device nodes are rejected).`);
    }
    return st;
  } finally {
    fs.closeSync(fd);
  }
}

export function validateTaskAttachments(
  cwd: string,
  rawPaths: string[],
  authorizedRoots?: string[],
): ValidatedAttachment[] {
  if (rawPaths.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments (${rawPaths.length}); maximum is ${MAX_ATTACHMENTS}.`);
  }
  const realCwd = fs.existsSync(cwd) ? fs.realpathSync(path.resolve(cwd)) : path.resolve(cwd);
  const normalizedRoots = (authorizedRoots ?? [])
    .map((r) => {
      try {
        return r.startsWith("file://") ? fileURLToPath(r) : r;
      } catch {
        return "";
      }
    })
    .filter((r) => r.length > 0)
    .map((r) => path.resolve(r));
  const roots = Array.from(new Set([realCwd, ...normalizedRoots]));
  const seenCanonical = new Set<string>();
  const validated: ValidatedAttachment[] = [];
  let totalBytes = 0;

  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new Error(`Invalid attachment path: "${raw}".`);
    }
    if (URL_SCHEME_RE.test(trimmed) || trimmed.startsWith("data:") || trimmed.startsWith("media:")) {
      throw new Error(`Attachment "${raw}" must be a local file path inside an authorized workspace root (URLs/data URIs are not allowed).`);
    }
    const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realCwd, trimmed);
    if (!fs.existsSync(candidate)) {
      throw new Error(`Attachment file does not exist: "${raw}".`);
    }
    const canonicalPath = fs.realpathSync(candidate);
    if (!isContainedInAnyRoot(candidate, roots) || !isContainedInAnyRoot(canonicalPath, roots)) {
      throw new Error(`Attachment "${raw}" resolves outside authorized workspace roots.`);
    }
    const relFromCwd = toPosixRel(path.relative(realCwd, canonicalPath));
    const displayRel = toPosixRel(path.relative(realCwd, candidate));
    if (isFloorBlockedRelative(relFromCwd) || isFloorBlockedRelative(displayRel) || isFloorBlockedRelative(path.basename(canonicalPath))) {
      throw new Error(`Attachment "${raw}" is blocked by secret/git floor rules.`);
    }
    const ext = path.extname(canonicalPath).toLowerCase();
    const modality = ATTACHMENT_MODALITY_BY_EXT[ext];
    if (!modality) {
      throw new Error(
        `Attachment "${raw}" has unsupported extension "${ext || "(none)"}". Supported extensions: ${Object.keys(ATTACHMENT_MODALITY_BY_EXT).join(", ")}.`,
      );
    }
    const st = statRegularAttachment(canonicalPath, raw);
    if (st.size <= 0) {
      throw new Error(`Attachment "${raw}" is empty (0 bytes).`);
    }
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment "${raw}" (${st.size} bytes) exceeds per-file limit of ${MAX_ATTACHMENT_BYTES} bytes.`);
    }
    if (seenCanonical.has(canonicalPath)) continue;
    seenCanonical.add(canonicalPath);
    totalBytes += st.size;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(`Total attachment size (${totalBytes} bytes) exceeds ${MAX_TOTAL_ATTACHMENT_BYTES} bytes limit.`);
    }
    const relName = !relFromCwd.startsWith("..") && !path.isAbsolute(relFromCwd) ? relFromCwd : path.basename(canonicalPath);
    validated.push({
      rawPath: raw,
      canonicalPath,
      relName,
      modality,
      sizeBytes: st.size,
      fileAttachment: { uri: pathToFileURL(canonicalPath).href, name: relName },
    });
  }
  return validated;
}

export function filterModelsForAttachments(
  candidates: ModelRef[],
  catalogMap: ReadonlyMap<string, ModelInfo>,
  attachments: ValidatedAttachment[],
  warnings: string[],
): ModelRef[] {
  if (attachments.length === 0) return candidates;
  const required = Array.from(new Set(attachments.map((a) => a.modality)));
  const compatible: ModelRef[] = [];
  const rejectedDetails: string[] = [];

  for (const ref of candidates) {
    const key = `${ref.providerID}/${ref.modelID}`;
    const info = catalogMap.get(key);
    const declared = info?.inputModalities;
    if (!declared) {
      warnings.push(
        `Model "${formatModelRef(ref)}" did not declare inputModalities; relying on host validation for attached ${required.join("+")} input(s).`,
      );
      compatible.push(ref);
      continue;
    }
    const missing = required.filter((mod) => !declared.includes(mod));
    if (missing.length === 0) {
      compatible.push(ref);
    } else {
      const detail = `${formatModelRef(ref)} lacks [${missing.join(", ")}] (supports [${declared.join(", ")}])`;
      rejectedDetails.push(detail);
      warnings.push(`Skipped candidate ${detail} for attached ${required.join("+")} input(s).`);
    }
  }
  if (compatible.length === 0) {
    throw new Error(
      `No configured model candidate supports required attachment modality [${required.join(", ")}]: ${rejectedDetails.join("; ")}.`,
    );
  }
  return compatible;
}

function isFieldValidationReject(err: unknown, field: "files" | "skills"): boolean {
  if (!(err instanceof OpenCodeHttpError)) return false;
  if (err.status !== 400 && err.status !== 422) return false;
  const text = `${err.message} ${err.body}`.toLowerCase();
  return text.includes(`'${field}'`) || text.includes(`"${field}"`) || new RegExp(`\\b${field}\\b`).test(text);
}

export async function dispatchPromptWithNativeAttachments(opts: {
  client: OpenCodeClient;
  sessionId: string;
  text: string;
  delivery?: "steer" | "queue";
  messageId: string;
  files?: PromptFileAttachment[];
  revalidateFiles?: () => PromptFileAttachment[];
  skills?: PromptSkillAttachment[];
  warnings: string[];
  signal: AbortSignal;
}): Promise<void> {
  const effectiveFiles = opts.revalidateFiles ? opts.revalidateFiles() : opts.files;
  const payload = {
    text: opts.text,
    id: opts.messageId,
    ...(opts.delivery ? { delivery: opts.delivery } : {}),
    ...(effectiveFiles && effectiveFiles.length > 0 ? { files: effectiveFiles } : {}),
    ...(opts.skills && opts.skills.length > 0 ? { skills: opts.skills } : {}),
  };
  try {
    await opts.client.promptSession(opts.sessionId, payload, opts.signal);
  } catch (err) {
    if (payload.files && isFieldValidationReject(err, "files")) {
      throw new Error(
        `OpenCode server rejected native file attachments (files[]) with HTTP ${(err as OpenCodeHttpError).status}. Upgrade OpenCode to >=2.5 or omit attachments; refusing to silently drop attached files.`,
      );
    }
    if (payload.skills && isFieldValidationReject(err, "skills") && !isFieldValidationReject(err, "files")) {
      opts.warnings.push(
        "OpenCode server rejected native prompt skills[] attachment (older server schema); retried prompt relying on instruction-level skill recommendations.",
      );
      const { skills: _omitted, ...rest } = payload;
      await opts.client.promptSession(opts.sessionId, { ...rest, id: `${opts.messageId}_ns` }, opts.signal);
      return;
    }
    throw err;
  }
}
