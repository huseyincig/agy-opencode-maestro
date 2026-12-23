import fs from "node:fs";
import path from "node:path";
import { redactText, resolveCanonicalPath } from "../../security.js";
import { buildWorkspaceId } from "../security/project.js";

// Lock-free, read-only batch manifest history reader. Enumerates
// runs/batches/<batchId>.json with strict filename/schema validation, a
// 64 KiB per-file cap, and workspace authorization filtering. Corrupt,
// oversized, traversal-named or wrong-version files are skipped fail-closed.

const BATCH_ID_RE = /^bat_[a-zA-Z0-9_-]{4,80}$/;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_MANIFESTS = 200;
const MAX_SCAN_ENTRIES = 2000;
const MAX_PLANNED_WAVES = 50;
const MAX_WAVE_ITEMS = 50;
const MAX_WORKSPACE_ID_CHARS = 4096;
const MAX_ERROR_EXCERPT = 240;
const MANIFEST_STATUSES = new Set(["running", "completed", "partial_failure", "failed", "cancelled"]);
const ITEM_STATUSES = new Set([
  "planned", "running", "completed", "failed", "timed_out", "cancelled", "skipped", "needs_input",
]);

export type SnapshotBatchStatus = "running" | "completed" | "partial_failure" | "failed" | "cancelled";
export type SnapshotBatchItemStatus =
  | "planned" | "running" | "completed" | "failed" | "timed_out"
  | "cancelled" | "skipped" | "needs_input";

export interface SnapshotBatchItem {
  itemId: string;
  role: string;
  dependsOn: string[];
  wave: number;
  taskId: string | null;
  status: SnapshotBatchItemStatus;
  workspaceId?: string | null;
  modelUsed?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  durationMs?: number | null;
  errorCategory?: string | null;
  errorExcerpt?: string | null;
  taskAvailable?: boolean;
}

export interface SnapshotBatchManifest {
  version: 1;
  batchId: string;
  workspaceId: string | null;
  instanceId: string;
  collaborationGroupId?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  status: SnapshotBatchStatus;
  plannedWaves: string[][];
  items: SnapshotBatchItem[];
}

export interface ReadBatchManifestsOptions {
  /** Canonical workspace roots and/or opaque ws_* ids; empty/invalid fails closed. */
  allowedWorkspaces?: ReadonlySet<string> | readonly string[] | null;
  maxManifests?: number;
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function cleanStr(value: string, max: number): string | null {
  const cleaned = redactText(value).slice(0, max);
  return cleaned.length > 0 ? cleaned : null;
}

function optionalString(value: unknown, max: number): { ok: boolean; value?: string | null } {
  if (value === undefined) return { ok: true };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  return { ok: true, value: cleanStr(value, max) };
}

function optionalNumber(value: unknown): { ok: boolean; value?: number | null } {
  if (value === undefined) return { ok: true };
  if (value === null) return { ok: true, value: null };
  const n = finiteNum(value);
  return n === null ? { ok: false } : { ok: true, value: n };
}

function parseItem(raw: unknown): SnapshotBatchItem | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.itemId !== "string" || !raw.itemId.trim()) return null;
  if (typeof raw.role !== "string") return null;
  if (!Array.isArray(raw.dependsOn) || !raw.dependsOn.every((d) => typeof d === "string")) return null;
  const wave = finiteNum(raw.wave);
  if (wave === null) return null;
  if (raw.taskId !== null && typeof raw.taskId !== "string") return null;
  if (typeof raw.status !== "string" || !ITEM_STATUSES.has(raw.status)) return null;
  const modelUsed = optionalString(raw.modelUsed, 200);
  const startedAt = optionalNumber(raw.startedAt);
  const finishedAt = optionalNumber(raw.finishedAt);
  const durationMs = optionalNumber(raw.durationMs);
  const errorCategory = optionalString(raw.errorCategory, 64);
  const errorExcerpt = optionalString(raw.errorExcerpt, MAX_ERROR_EXCERPT);
  if (!modelUsed.ok || !startedAt.ok || !finishedAt.ok || !durationMs.ok || !errorCategory.ok || !errorExcerpt.ok) {
    return null;
  }
  const taskId = raw.taskId === null ? null : cleanStr(raw.taskId as string, 200);
  if (raw.taskId !== null && taskId === null) return null;
  let workspaceId: string | null | undefined;
  if (raw.workspaceId !== undefined) {
    if (raw.workspaceId !== null) {
      if (typeof raw.workspaceId !== "string" || !raw.workspaceId.trim()) return null;
      if (raw.workspaceId.length > MAX_WORKSPACE_ID_CHARS) return null;
      workspaceId = raw.workspaceId;
    } else {
      workspaceId = null;
    }
  }
  return {
    itemId: cleanStr(raw.itemId.trim(), 200) ?? "task",
    role: cleanStr(raw.role, 100) ?? "auto",
    dependsOn: raw.dependsOn.slice(0, 50).map((d) => redactText(d as string).slice(0, 200)),
    wave: Math.max(1, Math.trunc(wave)),
    taskId,
    status: raw.status as SnapshotBatchItemStatus,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(modelUsed.value !== undefined ? { modelUsed: modelUsed.value } : {}),
    ...(startedAt.value !== undefined ? { startedAt: startedAt.value } : {}),
    ...(finishedAt.value !== undefined ? { finishedAt: finishedAt.value } : {}),
    ...(durationMs.value !== undefined ? { durationMs: durationMs.value } : {}),
    ...(errorCategory.value !== undefined ? { errorCategory: errorCategory.value } : {}),
    ...(errorExcerpt.value !== undefined ? { errorExcerpt: errorExcerpt.value } : {}),
  };
}

function parseManifest(rawText: string, fileBatchId: string): SnapshotBatchManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (parsed.batchId !== fileBatchId) return null;
  if (parsed.workspaceId !== null && (typeof parsed.workspaceId !== "string" || !parsed.workspaceId.trim())) return null;
  if (parsed.workspaceId !== null && (parsed.workspaceId as string).length > MAX_WORKSPACE_ID_CHARS) return null;
  if (typeof parsed.instanceId !== "string" || !parsed.instanceId) return null;
  if (parsed.collaborationGroupId !== undefined && typeof parsed.collaborationGroupId !== "string") return null;
  const createdAt = finiteNum(parsed.createdAt);
  const updatedAt = finiteNum(parsed.updatedAt);
  if (createdAt === null || updatedAt === null) return null;
  if (parsed.finishedAt !== null && finiteNum(parsed.finishedAt) === null) return null;
  if (typeof parsed.status !== "string" || !MANIFEST_STATUSES.has(parsed.status)) return null;
  if (!Array.isArray(parsed.plannedWaves)) return null;
  const plannedWaves: string[][] = [];
  for (const wave of parsed.plannedWaves.slice(0, MAX_PLANNED_WAVES)) {
    if (!Array.isArray(wave) || !wave.every((id) => typeof id === "string")) return null;
    plannedWaves.push(wave.slice(0, MAX_WAVE_ITEMS).map((id) => redactText(id as string).slice(0, 200)));
  }
  if (!Array.isArray(parsed.items) || parsed.items.length > 200) return null;
  const items: SnapshotBatchItem[] = [];
  for (const rawItem of parsed.items) {
    const item = parseItem(rawItem);
    if (!item) return null;
    items.push(item);
  }
  const groupId = parsed.collaborationGroupId !== undefined
    ? cleanStr(parsed.collaborationGroupId as string, 200)
    : undefined;
  return {
    version: 1,
    batchId: fileBatchId,
    workspaceId: parsed.workspaceId === null ? null : (parsed.workspaceId as string),
    instanceId: redactText(parsed.instanceId).slice(0, 200),
    ...(groupId ? { collaborationGroupId: groupId } : {}),
    createdAt,
    updatedAt,
    finishedAt: parsed.finishedAt === null ? null : finiteNum(parsed.finishedAt),
    status: parsed.status as SnapshotBatchStatus,
    plannedWaves,
    items,
  };
}

function buildAllowedSet(input: unknown): Set<string> | null {
  if (input === undefined || input === null) return null;
  let raw: unknown[];
  if (input instanceof Set) raw = [...input];
  else if (Array.isArray(input)) raw = input;
  else return new Set();
  const allowed = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const trimmed = entry.trim();
    allowed.add(trimmed);
    if (/^ws_[0-9a-f]{24}$/.test(trimmed)) continue;
    try {
      const canonical = resolveCanonicalPath(trimmed);
      allowed.add(canonical);
      allowed.add(buildWorkspaceId(canonical));
    } catch {
      // Keep the literal entry; matching stays fail-closed.
    }
  }
  return allowed;
}

function workspaceAllowed(workspaceId: string | null, allowed: Set<string> | null): boolean {
  if (allowed === null) return true;
  if (!workspaceId) return false;
  if (allowed.has(workspaceId)) return true;
  try {
    const canonical = resolveCanonicalPath(workspaceId);
    return allowed.has(canonical) || allowed.has(buildWorkspaceId(canonical));
  } catch {
    return false;
  }
}

function authorizeManifestItems(
  manifest: SnapshotBatchManifest,
  allowed: Set<string> | null,
): SnapshotBatchManifest | null {
  if (allowed === null) return manifest;
  const items = manifest.items.filter((item) => workspaceAllowed(item.workspaceId ?? manifest.workspaceId, allowed));
  if (items.length === 0) return null;
  const allowedIds = new Set(items.map((item) => item.itemId));
  const filteredItems = items.map((item) => ({
    ...item,
    dependsOn: item.dependsOn.filter((dep) => allowedIds.has(dep)),
  }));
  const plannedWaves = manifest.plannedWaves
    .map((wave) => wave.filter((id) => allowedIds.has(id)))
    .filter((wave) => wave.length > 0);
  const manifestWorkspaceAllowed = workspaceAllowed(manifest.workspaceId, allowed);
  const workspaceId = manifestWorkspaceAllowed
    ? manifest.workspaceId
    : (filteredItems[0]?.workspaceId ?? manifest.workspaceId);
  return { ...manifest, workspaceId, plannedWaves, items: filteredItems };
}

function readBoundedFile(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const nofollow = fs.constants.O_NOFOLLOW ?? 0;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    if (read === 0) return null;
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readBatchManifests(
  dataDir: string,
  opts: ReadBatchManifestsOptions = {},
): SnapshotBatchManifest[] {
  if (typeof dataDir !== "string" || !dataDir.trim()) return [];
  const batchesDir = path.join(dataDir, "runs", "batches");
  let names: string[];
  try {
    names = fs.readdirSync(batchesDir).slice(0, MAX_SCAN_ENTRIES);
  } catch {
    return [];
  }
  const allowed = buildAllowedSet(opts?.allowedWorkspaces);
  const limit = Math.max(1, Math.min(MAX_MANIFESTS, Math.trunc(opts?.maxManifests ?? MAX_MANIFESTS) || MAX_MANIFESTS));
  const candidates: Array<{ name: string; batchId: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const batchId = name.slice(0, -".json".length);
    if (!BATCH_ID_RE.test(batchId)) continue;
    const filePath = path.join(batchesDir, name);
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      candidates.push({ name, batchId, mtimeMs: st.mtimeMs });
    } catch {
      // skip disappearing/unreadable entries
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const manifests: SnapshotBatchManifest[] = [];
  for (const candidate of candidates) {
    const rawText = readBoundedFile(path.join(batchesDir, candidate.name));
    if (rawText === null) continue;
    const manifest = parseManifest(rawText, candidate.batchId);
    if (!manifest) continue;
    const authorized = authorizeManifestItems(manifest, allowed);
    if (!authorized) continue;
    manifests.push(authorized);
    if (manifests.length >= limit) break;
  }
  return manifests.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.batchId.localeCompare(b.batchId));
}
