import { z } from "zod";
import { OUTPUT_CONTRACT_PRESET_NAMES } from "../output-contract-presets.js";
import { redactText } from "../security.js";

export const RoleEnum = z.enum(["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]);
export const RoleOptionSchema = z.string().min(1);
export const EffortOptionEnum = z.enum(["auto", "fast", "balanced", "deep"]);
export const OutputFormatEnum = z.enum(["summary", "structured", "bullets"]);

export const GitDiffScopeSchema = z.object({
  mode: z.enum(["working-tree", "branch"]),
  baseRef: z.string().optional(),
  excludeLockfiles: z
    .boolean()
    .optional()
    .describe("Apply default lockfile/build/path filters to the diff patch: common lockfiles, root and workspace-package dist/ and build/ outputs, .next/, coverage/, *.tsbuildinfo and minified/sourcemap files (default true)."),
  excludePaths: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe("Additional relative glob patterns to exclude from the diff patch (e.g. dist/**, *.snap)."),
  maxChars: z
    .number()
    .int()
    .min(4_000)
    .max(500_000)
    .optional()
    .describe("Max characters for the captured diff body (default from global.diffMaxChars, 256000)."),
});

export const TaskPayloadFields = {
  role: RoleOptionSchema.optional().describe(
    'Specialist worker role: "auto" (default), built-in (explorer, architect, sentinel, coder, designer, writer, vision), or any configured customRole name.',
  ),
  effort: EffortOptionEnum.optional().describe(
    'Reasoning effort tier: "auto" (default), "fast", "balanced", or "deep" (use "balanced" rather than "medium") — selects matching variant strictly within the role\'s configured model.',
  ),
  prompt: z.string().describe("Clear, self-contained task instruction for the worker."),
  cwd: z.string().optional().describe("Workspace root directory (defaults to MCP workspace root)."),
  model: z.string().optional().describe("Optional model in provider/model[#variant] format. While allowAdHocModelOverride is false, only the role's configured primary model (including explicit #variant) is allowed when primary is healthy; configured fallbacks are reserved for automatic runtime error, outage, or quota recovery."),
  strictExplicitModel: z
    .boolean()
    .optional()
    .describe("When true with explicit model, disables runtime fallback to other configured models (default false: keeps configured fallbacks on retryable errors)."),
  agent: z.string().optional().describe("Optional native OpenCode agent id/name (discovered via aom_doctor / aom_list_roles); Maestro permissions remain enforced."),
  skills: z.array(z.string()).optional().describe("Optional skill names from aom_find_skills to inject or recommend."),
  attachments: z
    .array(z.string().min(1))
    .max(8)
    .optional()
    .describe("Optional workspace-relative or authorized local image (.png/.jpg/.jpeg/.webp/.gif) or .pdf file paths to attach natively to the worker prompt (max 8 files, <=10 MB each, <=20 MB total)."),
  contextFiles: z.array(z.string()).optional().describe("Workspace-relative file path hints for the worker to read."),
  writeScope: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe("Optional workspace-relative file paths or globs this coder/designer/writer owns; enables parallel non-overlapping edits and enforces scope boundaries."),
  useWorktree: z
    .boolean()
    .optional()
    .describe("Coder/designer-only: run inside an isolated temporary git worktree for independent parallel refactors (default false)."),
  worktreeBase: z
    .enum(["head", "working-tree"])
    .optional()
    .describe('When useWorktree is true: "head" (default) branches from HEAD and warns if uncommitted changes exist; "working-tree" snapshots current uncommitted tracked and safe untracked changes into the isolated worktree.'),
  handoffFromTaskIds: z
    .array(z.string().min(1))
    .max(5)
    .optional()
    .describe("Optional prior taskIds (even from previous MCP sessions) whose redacted summaries are injected as handoff context."),
  dependsOnTaskIds: z
    .array(z.string().min(1))
    .max(10)
    .optional()
    .describe("Optional already-launched taskIds that must complete successfully before this task acquires any execution slot, file lock, session, or worktree."),
  collaborationGroupId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional collaboration group id; the task is enrolled and receives bounded shared group context while staying workspace-scoped."),
  outputFormat: OutputFormatEnum.optional().describe("Output style: summary, structured, or bullets."),
  maxOutputChars: z.number().int().min(500).max(200_000).optional().describe("Max summary chars (default 24000, from global.maxOutputChars)."),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(1_800_000)
    .optional()
    .describe(
      "Optional hard execution timeout in ms (1000–1800000). Omit to use the liveness/stall watchdog (aborts if stalled beyond stallThresholdMs, with a 1800s safety cap and bounded streaming finish grace); setting an explicit value enforces a strict wall-clock cap.",
    ),
  gitDiffScope: GitDiffScopeSchema.optional().describe("Architect/sentinel diff scope (working-tree or branch)."),
  outputContract: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional bounded JSON-Schema subset (root type=object) validated against the worker's final fenced ```json object. Allowed keywords: type, properties, required, additionalProperties (boolean), items, enum, const, minLength, maxLength, minimum, maximum, minItems, maxItems, description, title. Forbidden: pattern, format, anyOf, oneOf, allOf, $ref. Unsupported keywords (including nullable; use type \"null\" for null-only values), oversized/unbounded schemas, and contradictions are rejected at preflight."),
  outputContractPreset: z
    .enum(OUTPUT_CONTRACT_PRESET_NAMES)
    .optional()
    .describe("Optional built-in bounded outputContract preset (review_findings, investigation_report, verification_summary); cannot be combined with outputContract."),
};

export const BatchItemSchema = z.object({
  id: z.string().optional().describe("Unique item ID within this batch for dependsOn."),
  dependsOn: z.array(z.string()).optional().describe("Upstream item IDs that must finish before this item starts."),
  ...TaskPayloadFields,
});

function redactStringsOnly<T>(value: T, seen = new WeakSet<object>(), depth = 0): T {
  if (typeof value === "string") return redactText(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > 20) return "[REDACTED_DEPTH]" as T;
  if (value instanceof Date || ArrayBuffer.isView(value)) return value;
  if (seen.has(value as object)) return "[Circular]" as T;
  seen.add(value as object);
  try {
    if (Array.isArray(value)) return value.map((item) => redactStringsOnly(item, seen, depth + 1)) as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactStringsOnly(v, seen, depth + 1);
    }
    return out as T;
  } finally {
    seen.delete(value as object);
  }
}

export function jsonResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(redactStringsOnly(data ?? null), null, 2) ?? "null" }],
    ...(isError ? { isError: true } : {}),
  };
}

export function errorResult(err: unknown) {
  const message = redactText(err instanceof Error ? err.message : String(err));
  return jsonResult({ error: message }, true);
}

const ACTIVE_STREAMING_PHASES = new Set(["receiving_reasoning", "streaming_output", "compacting"]);
const ACTIVE_CANCEL_GUARD_WINDOW_MS = 30_000;

export interface ActiveCancelGuardSnapshot {
  taskId: string;
  role?: string;
  modelUsed?: string;
  status: string;
  phase?: string;
  stale?: boolean;
  lastEventAgeMs?: number;
  reasoningChars?: number;
  outputChars?: number;
  permissionRejectionCount?: number;
}

/**
 * Deterministic guard preventing accidental panic-cancellation of a worker that is
 * actively streaming reasoning/output (stale=false, fresh event < 30s, zero permission rejections).
 */
export function assertActiveCancelAllowed(
  snapshot: ActiveCancelGuardSnapshot | null | undefined,
  confirmActiveCancel?: boolean,
): void {
  if (confirmActiveCancel === true || !snapshot) return;
  if (snapshot.status !== "running" || snapshot.stale === true) return;
  if (!snapshot.phase || !ACTIVE_STREAMING_PHASES.has(snapshot.phase)) return;
  if (typeof snapshot.lastEventAgeMs !== "number" || snapshot.lastEventAgeMs >= ACTIVE_CANCEL_GUARD_WINDOW_MS) return;
  if (typeof snapshot.permissionRejectionCount === "number" && snapshot.permissionRejectionCount > 0) return;
  const chars = snapshot.phase === "streaming_output"
    ? `outputChars=${snapshot.outputChars ?? 0}`
    : `reasoningChars=${snapshot.reasoningChars ?? 0}`;
  throw new Error(
    `Refused to cancel actively thinking/streaming task "${snapshot.taskId}" (${snapshot.role ?? "worker"}, model=${snapshot.modelUsed ?? "configured"}, phase=${snapshot.phase}, ${chars}, lastEventAgeMs=${snapshot.lastEventAgeMs}ms, stale=false). Active reasoning or streaming with stale=false is normal forward progress — even with 0 writes or 0 new tool calls across multiple wait windows. Continue waiting with aom_wait_tasks instead of cancelling, downgrading effort, or switching models. Pass confirmActiveCancel: true ONLY if the user explicitly requested cancellation or the task objective is obsolete.`,
  );
}
