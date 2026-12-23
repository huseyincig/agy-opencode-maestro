import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { boundContractResult } from "../output-contract.js";
import type { PersistedTaskRecord } from "../run-log.js";
import { isPathInsideDir, redactText, resolveCanonicalPath } from "../security.js";
import type {
  RoleId, StructuredFinding, StructuredContractResult, StructuredTaskOutput, StructuredVerification, TaskResult, TaskStatus,
} from "../types.js";
import {
  classifyEvidenceFreshness, formatFreshnessTag, normalizeEvidencePath, readShortGitHeadSync,
  type EvidenceFreshness,
} from "./handoff-freshness.js";
import type { ManagedTask, RunnerState } from "./types.js";

export const MAX_TOTAL_HANDOFF_CHARS = 16_000;
export const DEFAULT_PER_SOURCE_CHARS = 4_000;
const MAX_SOURCES = 5, FENCE_OVERHEAD = 168, MAX_WARNINGS = 8, MAX_COMMANDS = 8;
const MAX_FAILING_TESTS = 12, MAX_FINDINGS = 12, MAX_FILES = 30;

export interface EvidenceReference {
  path: string; line?: number; endLine?: number; symbol?: string; revision?: string;
  artifactScope?: "shared-workspace" | "isolated-worktree" | "unknown";
}
export interface HandoffSource {
  taskId: string; batchItemId?: string; role: RoleId; status: TaskStatus;
  sourceTurn?: number; sourceWorkspace?: string;
  sourceRevision?: string; currentRevision?: string;
  fileFingerprints?: Record<string, string>;
  freshnessByFile?: Record<string, EvidenceFreshness>;
  artifactScope?: "shared-workspace" | "isolated-worktree" | "unknown";
  summary: string; truncated: boolean; findings: StructuredFinding[];
  verification?: StructuredVerification; contract?: StructuredContractResult; filesChanged: string[]; warnings: string[];
  error?: string; boundaryViolation?: boolean; pendingQuestion?: string; references: EvidenceReference[];
}
export interface HandoffRenderResult {
  fenced?: string; sourceTaskIds: string[]; renderedChars: number; omittedCount: number;
}
export interface HandoffConsumer { cwd: string; workspaceRoots?: string[] }
export interface ProjectTaskResultOptions {
  sourceWorkspace: string; batchItemId?: string; sourceTurn?: number; isolatedWorktree?: boolean;
  sourceRevision?: string; fileFingerprints?: Record<string, string>;
}
type Scope = "shared-workspace" | "isolated-worktree" | "unknown";
function buildReferences(findings: StructuredFinding[], files: string[], scope: Scope, revision?: string): EvidenceReference[] {
  const refs: EvidenceReference[] = [], seen = new Set<string>();
  const push = (ref: EvidenceReference) => {
    const key = `${ref.path}\n${ref.line ?? ""}\n${ref.endLine ?? ""}\n${ref.symbol ?? ""}`;
    if (!seen.has(key)) { seen.add(key); refs.push(ref); }
  };
  for (const f of findings) {
    if (f.file) push({ path: f.file, ...(f.line !== undefined ? { line: f.line } : {}), ...(revision ? { revision } : {}), artifactScope: scope });
  }
  for (const file of files) {
    if (file) push({ path: file, ...(revision ? { revision } : {}), artifactScope: scope });
  }
  return refs;
}

export function projectTaskResultToHandoffSource(res: TaskResult, opts: ProjectTaskResultOptions): HandoffSource {
  const findings = (res.structured?.findings ?? []).map((f) => ({ ...f }));
  const scope: Scope = opts.isolatedWorktree ? "isolated-worktree" : "shared-workspace";
  const filesChanged = [...(res.filesChanged ?? [])];
  return {
    taskId: res.taskId, ...(opts.batchItemId ? { batchItemId: opts.batchItemId } : {}),
    role: res.role, status: res.status,
    ...(opts.sourceTurn !== undefined ? { sourceTurn: opts.sourceTurn } : {}),
    sourceWorkspace: opts.sourceWorkspace,
    ...(opts.sourceRevision ? { sourceRevision: opts.sourceRevision } : {}),
    ...(opts.fileFingerprints ? { fileFingerprints: opts.fileFingerprints } : {}),
    artifactScope: scope, summary: res.summary ?? "",
    truncated: res.truncated === true, findings,
    ...(res.structured?.verification ? { verification: { ...res.structured.verification } } : {}),
    ...(res.structured?.contract ? { contract: boundContractResult(res.structured.contract) } : {}),
    filesChanged, warnings: [...(res.warnings ?? [])],
    ...(res.error ? { error: res.error } : {}), ...(res.boundaryViolation ? { boundaryViolation: true } : {}),
    ...(res.pendingQuestion ? { pendingQuestion: res.pendingQuestion } : {}),
    references: buildReferences(findings, filesChanged, scope, opts.sourceRevision),
  };
}
function structuredFromRecord(rec: PersistedTaskRecord): StructuredTaskOutput | undefined {
  const merged: StructuredTaskOutput = rec.structured ? { ...rec.structured } : {};
  const v = rec.verification;
  if (v) {
    const existing = merged.verification;
    // N07: Preserve richer typed verifiedCommands (with numeric exitCode/status); only synthesize from
    // legacy compact string commands when structured verifiedCommands is absent/empty.
    const hasRichCommands = Array.isArray(existing?.verifiedCommands) && existing.verifiedCommands.length > 0;
    merged.verification = {
      ...existing, ok: v.ok, failingTests: v.failedTests ?? existing?.failingTests ?? [],
      ...(v.verifiedByToolEvents !== undefined ? { verifiedByToolEvents: v.verifiedByToolEvents } : {}),
      ...(!hasRichCommands && v.commands ? { verifiedCommands: v.commands.map((command) => ({ command })) } : {}),
    };
  }
  return merged.findings || merged.verification || merged.contract ? merged : undefined;
}
function projectPersistedRecord(rec: PersistedTaskRecord): HandoffSource {
  const structured = structuredFromRecord(rec);
  const findings = (structured?.findings ?? []).map((f) => ({ ...f }));
  const scope: Scope = rec.worktreePath ? "isolated-worktree" : "shared-workspace";
  const filesChanged = [...(rec.filesChanged ?? [])];
  return {
    taskId: rec.taskId, role: rec.role, status: rec.status, sourceWorkspace: rec.cwd,
    ...(rec.sourceRevision ? { sourceRevision: rec.sourceRevision } : {}),
    ...(rec.fileFingerprints ? { fileFingerprints: rec.fileFingerprints } : {}),
    artifactScope: scope, summary: rec.summaryExcerpt ?? "", truncated: rec.truncated === true, findings,
    ...(structured?.verification ? { verification: { ...structured.verification } } : {}),
    ...(structured?.contract ? { contract: boundContractResult(structured.contract) } : {}),
    filesChanged, warnings: [...(rec.warnings ?? [])],
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.pendingQuestion ? { pendingQuestion: rec.pendingQuestion } : {}),
    references: buildReferences(findings, filesChanged, scope, rec.sourceRevision),
  };
}
function projectManagedTask(managed: ManagedTask): HandoffSource {
  const worktree = Boolean(managed.worktreePath ?? managed.result?.worktreePath);
  if (managed.result) {
    return projectTaskResultToHandoffSource(managed.result, {
      sourceWorkspace: managed.cwd, sourceTurn: managed.turnGeneration, isolatedWorktree: worktree,
      sourceRevision: managed.sourceRevision, fileFingerprints: managed.fileFingerprints,
    });
  }
  return {
    taskId: managed.taskId, role: managed.role, status: managed.status, sourceTurn: managed.turnGeneration,
    sourceWorkspace: managed.cwd,
    ...(managed.sourceRevision ? { sourceRevision: managed.sourceRevision } : {}),
    ...(managed.fileFingerprints ? { fileFingerprints: managed.fileFingerprints } : {}),
    artifactScope: worktree ? "isolated-worktree" : "shared-workspace",
    summary: "", truncated: false, findings: [], filesChanged: Array.from(managed.confirmedTouchedPaths),
    warnings: [], ...(managed.pendingQuestion ? { pendingQuestion: managed.pendingQuestion } : {}), references: [],
  };
}
export function normalizeWorkspaceRoot(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try { candidate = fileURLToPath(trimmed); } catch { return null; }
  }
  try { return resolveCanonicalPath(candidate); } catch { return null; }
}
function canonicalRoots(values: Array<string | undefined>): string[] {
  const roots: string[] = [];
  for (const raw of values) {
    const normalized = normalizeWorkspaceRoot(raw);
    if (normalized && !roots.includes(normalized)) roots.push(normalized);
  }
  return roots;
}
function narrowestRootContaining(target: string, roots: string[]): string | undefined {
  let best: string | undefined;
  for (const root of roots) {
    if (!isPathInsideDir(target, root)) continue;
    if (best === undefined || root.length > best.length) best = root;
  }
  return best;
}
function authorizeSource(sourceWorkspace: string | undefined, _sourceRoots: string[], consumer: HandoffConsumer): string | null {
  if (!sourceWorkspace || !sourceWorkspace.trim()) return "missing source workspace metadata";
  const canonicalSource = normalizeWorkspaceRoot(sourceWorkspace);
  if (!canonicalSource) return "source workspace could not be verified";
  const canonicalConsumer = normalizeWorkspaceRoot(consumer.cwd);
  if (!canonicalConsumer) return "consumer has no authorized workspace root";
  const authorizedRoots = canonicalRoots([consumer.cwd, ...(consumer.workspaceRoots ?? [])]);
  if (authorizedRoots.length === 0) return "consumer has no authorized workspace root";
  const sourceRoot = narrowestRootContaining(canonicalSource, authorizedRoots);
  if (!sourceRoot) return "source workspace is outside the consumer's authorized workspace boundary";
  const consumerRoot = narrowestRootContaining(canonicalConsumer, authorizedRoots);
  if (!consumerRoot) return "consumer has no authorized workspace root";
  if (sourceRoot === consumerRoot) return null;
  if (isPathInsideDir(sourceRoot, consumerRoot) || isPathInsideDir(consumerRoot, sourceRoot)) return null;
  return "source workspace is outside the consumer's authorized workspace boundary";
}
function recordRoots(rec: PersistedTaskRecord): string[] {
  if (rec.workspaceRoots && rec.workspaceRoots.length > 0) return rec.workspaceRoots;
  return rec.lockRoot ? [rec.lockRoot] : [];
}

export function resolveHandoffSourceById(
  state: RunnerState, rawId: string, consumer: HandoffConsumer, warnings: string[],
): HandoffSource | undefined {
  const id = rawId.trim();
  if (!id) return undefined;
  const managed = state.tasks.get(id);
  if (managed) {
    const rejected = authorizeSource(managed.cwd, managed.workspaceRoots ?? [], consumer);
    if (rejected) { warnings.push(`Handoff taskId "${id}" was rejected (${rejected}); no private task content was exposed.`); return undefined; }
    return projectManagedTask(managed);
  }
  const record = state.runLogs.getTaskRecord(id);
  if (!record) { warnings.push(`Handoff taskId "${id}" was not found in task history.`); return undefined; }
  const rejected = authorizeSource(record.cwd, recordRoots(record), consumer);
  if (rejected) { warnings.push(`Handoff taskId "${id}" was rejected (${rejected}); no private task content was exposed.`); return undefined; }
  return projectPersistedRecord(record);
}

interface Line { text: string; priority: number }
function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) continue;
    seen.add(value); out.push(value);
  }
  return out;
}
function truncateSafe(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const slice = text.slice(0, max), boundary = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  return boundary > max * 0.6 ? slice.slice(0, boundary) : slice;
}
function cap(text: string, max: number): string {
  const redacted = redactText(text ?? "");
  return redacted.length <= max ? redacted : `${truncateSafe(redacted, max)}…`;
}

const RANK: Record<StructuredFinding["severity"], number> = { critical: 0, important: 1, minor: 2, info: 3 };
function dedupeFindings(findings: StructuredFinding[]): StructuredFinding[] {
  const seen = new Set<string>(), out: StructuredFinding[] = [];
  for (const f of findings) {
    const key = `${f.severity}\n${f.file ?? ""}\n${f.line ?? ""}\n${f.message}`;
    if (!seen.has(key)) { seen.add(key); out.push(f); }
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}
function headerLines(src: HandoffSource): Line[] {
  const taskId = cap(src.taskId, 200);
  const role = cap(src.role, 64);
  const status = cap(src.status, 32);
  const bits = [`Source task: ${taskId}`, `role: ${role}`, `status: ${status}`];
  if (src.batchItemId) bits.push(`batchItem: ${cap(src.batchItemId, 200)}`);
  if (src.sourceTurn !== undefined) bits.push(`turn: ${src.sourceTurn}`);
  if (src.sourceRevision) {
    const sourceRevision = cap(src.sourceRevision, 128);
    const currentRevision = src.currentRevision ? cap(src.currentRevision, 128) : undefined;
    bits.push(currentRevision && currentRevision !== sourceRevision
      ? `revision: ${sourceRevision} (HEAD moved to ${currentRevision})`
      : `revision: ${sourceRevision}`);
  }
  if (src.artifactScope === "isolated-worktree") {
    bits.push("artifactScope: isolated-worktree (files live in an isolated worktree and are NOT automatically merged into the consumer workspace)");
  } else if (src.artifactScope) bits.push(`artifactScope: ${cap(src.artifactScope, 64)}`);
  return [
    { text: bits.join(" | "), priority: 0 },
    { text: `### Handoff from prior task "${taskId}" (role: ${role}, status: ${status})`, priority: 0 },
  ];
}
function safetyLines(src: HandoffSource): Line[] {
  const lines: Line[] = [];
  if (src.boundaryViolation) lines.push({ text: "Safety: boundaryViolation=true", priority: 1 });
  if (src.error) lines.push({ text: `Error: ${cap(src.error, 600)}`, priority: 1 });
  if (src.pendingQuestion) lines.push({ text: `Pending question (untrusted worker claim): ${cap(src.pendingQuestion, 400)}`, priority: 1 });
  if (src.contract) {
    const n = src.contract.errors?.length ?? 0;
    lines.push({ text: src.contract.ok ? "Contract: ok" : `Contract: failed (${n} error${n === 1 ? "" : "s"})`, priority: 1 });
  }
  const warnings = uniqueStrings(src.warnings ?? []);
  if (warnings.length > 0) {
    lines.push({ text: "Warnings:", priority: 2 });
    for (const w of warnings.slice(0, MAX_WARNINGS)) lines.push({ text: `- ${cap(w, 240)}`, priority: 2 });
    if (warnings.length > MAX_WARNINGS) lines.push({ text: `- (+${warnings.length - MAX_WARNINGS} more warnings omitted)`, priority: 3 });
  }
  return lines;
}
function verificationLines(src: HandoffSource): Line[] {
  const v = src.verification;
  if (!v) return [];
  const provenance = v.verifiedByToolEvents === true ? "tool-observed" : "text-inferred (unverified by tool events)";
  const counts = [`ok=${v.ok === undefined ? "unknown" : v.ok}`];
  if (v.passed !== undefined) counts.push(`passed=${v.passed}`);
  if (v.failed !== undefined) counts.push(`failed=${v.failed}`);
  if (v.skipped !== undefined) counts.push(`skipped=${v.skipped}`);
  const lines: Line[] = [{ text: `Verification (${provenance}): ${counts.join(", ")}`, priority: 1 }];
  const seen = new Set<string>();
  let omittedCommands = 0;
  for (const c of v.verifiedCommands ?? []) {
    const key = `${c.command}\n${c.exitCode ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > MAX_COMMANDS) { omittedCommands++; continue; }
    const exit = c.exitCode === undefined ? "exit unknown" : `exit ${c.exitCode}`;
    lines.push({ text: `- command: ${cap(c.command, 200)} -> ${exit}`, priority: 3 });
  }
  if (omittedCommands > 0) lines.push({ text: `- (+${omittedCommands} more verified commands omitted)`, priority: 3 });
  const failing = uniqueStrings(v.failingTests ?? []);
  if (failing.length > 0) {
    lines.push({ text: "Failing tests:", priority: 1 });
    for (const t of failing.slice(0, MAX_FAILING_TESTS)) lines.push({ text: `- ${cap(t, 220)}`, priority: 2 });
    if (failing.length > MAX_FAILING_TESTS) lines.push({ text: `- (+${failing.length - MAX_FAILING_TESTS} more failing tests omitted)`, priority: 3 });
  }
  return lines;
}
function findingLines(src: HandoffSource): Line[] {
  const findings = dedupeFindings(src.findings ?? []);
  if (findings.length === 0) return [];
  const lines: Line[] = [{ text: "Worker claims (untrusted evidence; verify before acting):", priority: 4 }];
  for (const f of findings.slice(0, MAX_FINDINGS)) {
    const file = f.file ? redactText(f.file) : "";
    const tag = f.file ? formatFreshnessTag(src.freshnessByFile?.[normalizeEvidencePath(f.file)]) : "";
    const loc = file ? ` @ ${file}${f.line !== undefined ? `:${f.line}` : ""}${tag}` : "";
    lines.push({ text: `- [${f.severity}] ${cap(f.message, 300)}${loc}`, priority: 4 });
  }
  if (findings.length > MAX_FINDINGS) lines.push({ text: `- (+${findings.length - MAX_FINDINGS} more findings omitted)`, priority: 4 });
  return lines;
}
function fileLines(src: HandoffSource): Line[] {
  const files = uniqueStrings((src.filesChanged ?? []).map((file) => redactText(file)));
  if (files.length === 0) return [];
  const lines: Line[] = [{ text: "Files changed (exact worker-reported paths):", priority: 5 }];
  for (const file of files.slice(0, MAX_FILES)) {
    const tag = formatFreshnessTag(src.freshnessByFile?.[normalizeEvidencePath(file)]);
    lines.push({ text: `- ${file}${tag}`, priority: 5 });
  }
  if (files.length > MAX_FILES) lines.push({ text: `- (+${files.length - MAX_FILES} more changed files omitted)`, priority: 5 });
  if (src.artifactScope === "isolated-worktree") {
    lines.push({ text: "Note: listed paths are relative to the isolated worktree and are not present in the consumer workspace unless intentionally merged.", priority: 5 });
  }
  return lines;
}
function joinLines(lines: Line[]): string { return lines.map((line) => line.text).join("\n"); }
function trimLinesToBudget(lines: Line[], budget: number): Line[] {
  const result = [...lines];
  while (joinLines(result).length > budget) {
    let removable = -1, highest = 1;
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].priority > highest) { highest = result[i].priority; removable = i; }
    }
    if (removable === -1) break;
    result.splice(removable, 1);
  }
  const text = joinLines(result);
  return text.length > budget ? [{ text: truncateSafe(text, budget), priority: 0 }] : result;
}
function buildSkeleton(src: HandoffSource, budget: number): string {
  return joinLines(trimLinesToBudget([
    ...headerLines(src), ...safetyLines(src), ...verificationLines(src), ...findingLines(src), ...fileLines(src),
  ], budget));
}
export function allocateSummaryBudgets(rooms: number[], total: number): number[] {
  const allocation = rooms.map(() => 0);
  let remaining = Math.max(0, total);
  while (remaining > 0) {
    const active = rooms.map((room, index) => ({ room: room - allocation[index], index })).filter((entry) => entry.room > 0);
    if (active.length === 0) break;
    const share = Math.max(1, Math.floor(remaining / active.length));
    let progressed = false;
    for (const entry of active) {
      if (remaining <= 0) break;
      const give = Math.min(share, entry.room, remaining);
      if (give > 0) { allocation[entry.index] += give; remaining -= give; progressed = true; }
    }
    if (!progressed) break;
  }
  return allocation;
}
function buildSummary(src: HandoffSource, budget: number): { text?: string; omitted: boolean } {
  const redacted = redactText(src.summary ?? "");
  if (redacted.length === 0) return { omitted: false };
  if (redacted.length <= budget) return { text: redacted, omitted: false };
  const omitted = Math.max(0, redacted.length - Math.max(0, budget));
  const marker = `\n...[handoff summary for task ${src.taskId} truncated: omitted ${omitted} chars]`;
  if (budget <= marker.length) return { text: `[handoff summary omitted for task ${src.taskId}]`, omitted: true };
  return { text: `${truncateSafe(redacted, budget - marker.length)}${marker}`, omitted: true };
}
function dedupeSources(sources: HandoffSource[]): HandoffSource[] {
  const byId = new Map<string, HandoffSource>(), order: string[] = [];
  for (const source of sources) {
    if (!source || typeof source.taskId !== "string" || source.taskId.length === 0) continue;
    const existing = byId.get(source.taskId);
    if (!existing) { byId.set(source.taskId, { ...source }); order.push(source.taskId); continue; }
    byId.set(source.taskId, {
      ...existing,
      ...(existing.batchItemId || !source.batchItemId ? {} : { batchItemId: source.batchItemId }),
      summary: existing.summary || source.summary,
      findings: existing.findings.length >= source.findings.length ? existing.findings : source.findings,
      filesChanged: existing.filesChanged.length >= source.filesChanged.length ? existing.filesChanged : source.filesChanged,
      warnings: existing.warnings.length >= source.warnings.length ? existing.warnings : source.warnings,
      ...(existing.error || !source.error ? {} : { error: source.error }),
      ...(existing.pendingQuestion || !source.pendingQuestion ? {} : { pendingQuestion: source.pendingQuestion }),
      ...(existing.verification || !source.verification ? {} : { verification: source.verification }),
      ...(existing.contract || !source.contract ? {} : { contract: source.contract }),
      ...(existing.boundaryViolation || !source.boundaryViolation ? {} : { boundaryViolation: true }),
    });
  }
  return order.map((id) => byId.get(id)!);
}

export function fenceHandoffContent(content: string): string {
  const nonce = crypto.randomBytes(12).toString("hex");
  return `<<<AOM_UNTRUSTED_HANDOFF_${nonce}>>>\n${content}\n<<<END_AOM_UNTRUSTED_HANDOFF_${nonce}>>>`;
}

export function fenceRawUpstreamContext(raw: string): string { return fenceHandoffContent(redactText(raw)); }

export function renderStructuredHandoff(
  sources: HandoffSource[], opts: { maxTotalChars?: number; maxPerSourceChars?: number } = {},
): HandoffRenderResult {
  const unique = dedupeSources(sources);
  if (unique.length === 0) return { sourceTaskIds: [], renderedChars: 0, omittedCount: 0 };
  const maxTotal = Math.max(256, Math.trunc(opts.maxTotalChars ?? MAX_TOTAL_HANDOFF_CHARS));
  const maxPerSource = Math.max(128, Math.trunc(opts.maxPerSourceChars ?? DEFAULT_PER_SOURCE_CHARS));
  const separators = 2 * (unique.length - 1);
  const contentBudget = Math.max(64, maxTotal - FENCE_OVERHEAD - separators);
  const skeletonBudget = Math.max(200, Math.min(maxPerSource, Math.floor(contentBudget / unique.length)));
  const skeletons = unique.map((source) => buildSkeleton(source, skeletonBudget));
  const skeletonTotal = skeletons.reduce((sum, text) => sum + text.length, 0);
  const rooms = unique.map((_s, i) => Math.max(0, maxPerSource - skeletons[i].length));
  const summaryBudgets = allocateSummaryBudgets(rooms, Math.max(0, contentBudget - skeletonTotal));
  let omittedCount = 0;
  const blocks = unique.map((source, i) => {
    const summary = buildSummary(source, summaryBudgets[i]);
    if (summary.omitted) omittedCount++;
    return summary.text ? `${skeletons[i]}\n${summary.text}` : skeletons[i];
  });
  let content = blocks.join("\n\n");
  if (content.length > contentBudget) {
    const marker = `\n...[handoff content truncated: ${content.length - contentBudget} chars omitted]`;
    content = contentBudget > marker.length
      ? `${truncateSafe(content, contentBudget - marker.length)}${marker}`
      : truncateSafe(content, contentBudget);
  }
  const fenced = fenceHandoffContent(content);
  return { fenced, sourceTaskIds: unique.map((s) => s.taskId), renderedChars: fenced.length, omittedCount };
}

function annotateSourcesFreshness(sources: HandoffSource[], consumerCwd?: string): HandoffSource[] {
  if (!consumerCwd || sources.length === 0) return sources;
  const currentRevision = readShortGitHeadSync(consumerCwd);
  return sources.map((src) => {
    const freshnessByFile: Record<string, EvidenceFreshness> = {};
    const paths = new Set<string>([
      ...(src.filesChanged ?? []),
      ...(src.findings ?? []).map((f) => f.file).filter((f): f is string => Boolean(f)),
      ...(src.references ?? []).map((r) => r.path),
    ]);
    for (const rawPath of paths) {
      const norm = normalizeEvidencePath(rawPath);
      if (!norm) continue;
      freshnessByFile[norm] = classifyEvidenceFreshness({
        filePath: norm,
        artifactScope: src.artifactScope,
        consumerCwd,
        recordedFingerprint: src.fileFingerprints?.[norm],
        recordedRevision: src.sourceRevision,
        currentRevision,
      });
    }
    return { ...src, ...(currentRevision ? { currentRevision } : {}), freshnessByFile };
  });
}

export function buildHandoffContext(
  state: RunnerState, handoffFromTaskIds: string[] | undefined, warnings: string[],
  consumer?: HandoffConsumer, upstreamSources?: HandoffSource[],
): string | undefined {
  const ids = (handoffFromTaskIds ?? []).slice(0, MAX_SOURCES);
  const sources: HandoffSource[] = [];
  // N03: Apply the same workspace authorization to internally supplied upstreamSources (e.g. static batch).
  for (const upstream of upstreamSources ?? []) {
    if (!consumer) {
      if (upstream.sourceWorkspace) {
        warnings.push(`Upstream handoff "${upstream.taskId}" skipped: no consumer workspace was provided.`);
        continue;
      }
      sources.push(upstream);
      continue;
    }
    const rejected = authorizeSource(upstream.sourceWorkspace, [], consumer);
    if (rejected) {
      warnings.push(`Upstream handoff "${upstream.taskId}" was rejected (${rejected}); no private task content was exposed.`);
      continue;
    }
    sources.push(upstream);
  }
  if (ids.length > 0 && !consumer) {
    warnings.push("Handoff request skipped: no consumer workspace was provided for same-workspace authorization.");
  } else if (consumer) {
    for (const rawId of ids) {
      const source = resolveHandoffSourceById(state, rawId, consumer, warnings);
      if (source) sources.push(source);
    }
  }
  return renderStructuredHandoff(annotateSourcesFreshness(sources, consumer?.cwd)).fenced;
}
