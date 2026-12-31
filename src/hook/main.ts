/**
 * Antigravity lifecycle hook (see hooks.json). Node built-ins only, and fail-open:
 * any unexpected error answers `{}` so a hook defect never blocks the host.
 * Output is strict protojson — never add keys the event does not define.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface HookPayload {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  lastUserInput?: string;
  cwd?: string;
  invocationNum?: number;
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
}

export type HookOutput =
  | Record<string, never>
  | { injectSteps: Array<{ systemMessage: { systemMessage: string } }> }
  | { decision: "allow" }
  | { decision: "deny"; reason: string };

interface ConversationState {
  id: string;
  directWrittenFiles: string[];
}

const MAX_CONVERSATIONS = 32;
const MAX_INDEX_BYTES = 8 * 1024 * 1024; // keep in step with src/run-log-compact.ts
const MAX_STATE_BYTES = 64 * 1024;
const STATE_FILE = ".aom-hook-state.json";

const SESSION_MESSAGE =
  "AOM Maestro specialists (explorer, coder, designer, writer, architect, sentinel, vision) are active via aom_* MCP tools. " +
  "Route multi-file code/docs, UI/GUI, broad investigation and review tasks to them automatically, without waiting for a user reminder. " +
  "Never use native invoke_subagent (self/research) or run_workflow for engineering work.";

const TURN_MESSAGE =
  "[Default-to-Maestro] Handle only a trivial single-file tweak or 1-2 quick lookups directly; send 2+ files, UI/GUI, broad research or review to aom_start_task. " +
  "Use useWorktree: true when builds emit tracked dist/.";

const SUBAGENT_REASON =
  "[Maestro Routing Gate] Route engineering investigation and execution to AOM OpenCode specialists via aom_start_task (explorer, coder, designer, writer, architect, sentinel) instead of native invoke_subagent.";

const WORKFLOW_REASON =
  "[Maestro Routing Gate] Use AOM multi-wave DAGs (aom_start_task with tasks[] and local id/dependsOn) instead of native run_workflow for engineering orchestration.";

const FILE_WRITE_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);
const PATH_ARGS = ["Path", "TargetFile", "path"];
const WRITE_ROLES = new Set(["coder", "designer", "writer"]);
const OPT_OUT_RE =
  /\b(?:aom\s+kullanma|maestro\s+kullanma|without\s+(?:aom|maestro)|skip\s+(?:aom|maestro)|direct\s+edit\s+only|kendin\s+(?:düzenle|duzenle|yap))\b/i;
const NEGATED_RE =
  /\b(?:not|never|don'?t|doesn'?t|shouldn'?t|mustn'?t|can'?t|cannot)\s+(?:\w+\s+){0,2}(?:skip|without|direct\s+edit)\b/i;
const QUESTION_RE = /\?\W*$|^\W*(?:why|how|what|neden|niye|nasil)\b/i;

const ALLOW: HookOutput = { decision: "allow" };

function deny(reason: string): HookOutput {
  return { decision: "deny", reason };
}

function inject(systemMessage: string): HookOutput {
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}

/** Judged per sentence, so a question or negation does not cancel a separate, explicit opt-out. */
function isOptOut(input: unknown): boolean {
  if (typeof input !== "string") return false;
  // Regex /i does not fold Turkish İ/ı to i.
  const text = input.replace(/[İı]/g, "i").replace(/’/g, "'");
  return text
    .split(/(?<=[.!?])\s+|[;\n]+/)
    .some((s) => OPT_OUT_RE.test(s) && !NEGATED_RE.test(s) && !QUESTION_RE.test(s));
}

function resolveDataDir(env: NodeJS.ProcessEnv): string {
  return (
    env.AOM_DATA_DIR ||
    env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro")
  );
}

function statePath(payload: HookPayload, env: NodeJS.ProcessEnv): string {
  if (payload.artifactDirectoryPath) return path.join(payload.artifactDirectoryPath, "scratch", STATE_FILE);
  const dataDir = resolveDataDir(env);
  if (fs.existsSync(dataDir)) return path.join(dataDir, STATE_FILE);
  const uid = process.getuid?.();
  const dir = path.join(os.tmpdir(), `aom-hook-${uid ?? "user"}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) throw new Error("untrusted state directory");
  return path.join(dir, "state.json");
}

function loadState(file: string): ConversationState[] {
  try {
    // lstat first: reading a planted FIFO would hang, and a symlink could point anywhere.
    const stat = fs.lstatSync(file);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES || (uid !== undefined && stat.uid !== uid)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return (parsed.conversations as ConversationState[]).filter(
      (c) => typeof c?.id === "string" && Array.isArray(c.directWrittenFiles),
    );
  } catch {
    return [];
  }
}

/** Most recently used conversation is kept last; the oldest are evicted. */
function saveConversation(file: string, conversation: ConversationState): void {
  const others = loadState(file).filter((c) => c.id !== conversation.id);
  const conversations = [...others, conversation].slice(-MAX_CONVERSATIONS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ conversations }), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Resolves symlinks of the deepest existing ancestor; the target itself may not exist yet. */
function canonical(target: string): string {
  let current = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isPathInside(target: string, dir: string): boolean {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** A crashed server can leave "running" records behind; those must not block edits forever. */
function ownerIsGone(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * `targets` and `hostDirs` must be canonical. A host (artifact/.gemini) file is ignored only when the
 * writer's root merely contains that directory, not when the writer is working inside it.
 */
function findSharedTreeWriter(
  targets: string[],
  hostDirs: string[],
  dataDir: string,
): { taskId: string; role: string } | undefined {
  try {
    const indexPath = path.join(dataDir, "runs", "index.json");
    if (fs.statSync(indexPath).size > MAX_INDEX_BYTES) return undefined;
    const records: unknown = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (!Array.isArray(records)) return undefined;
    for (const task of records) {
      if (task?.status !== "running" || task.worktreePath) continue;
      const scope: unknown = task.lockRoot ?? task.cwd;
      const role = [task.baseRole, task.role].find((r) => WRITE_ROLES.has(r));
      if (typeof scope !== "string" || !role || ownerIsGone(task.ownerPid)) continue;
      const root = canonical(scope);
      const hit = targets.some(
        (target) =>
          isPathInside(target, root) &&
          !hostDirs.some((dir) => isPathInside(target, dir) && !isPathInside(root, dir)),
      );
      if (hit) return { taskId: String(task.taskId), role };
    }
  } catch {
    // Missing or unreadable index: the safety check is advisory.
  }
  return undefined;
}

function checkSubagent(args: Record<string, unknown> | undefined): HookOutput {
  // invoke_subagent carries either one TypeName or a Subagents[] batch; every entry must be exempt.
  const entries: unknown[] = Array.isArray(args?.Subagents) && args.Subagents.length > 0 ? args.Subagents : [args];
  const allImages = entries.every((entry) => {
    const type = (entry as { TypeName?: unknown } | undefined)?.TypeName;
    return typeof type === "string" && type.toLowerCase() === "image-generator";
  });
  return allImages ? ALLOW : deny(SUBAGENT_REASON);
}

function checkFileWrite(payload: HookPayload, env: NodeJS.ProcessEnv): HookOutput {
  const args = payload.toolCall?.args;
  const base = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
  // Every path argument is checked: a harmless decoy must not hide the real target.
  const raw = PATH_ARGS.map((key) => args?.[key]).filter((v): v is string => typeof v === "string" && v !== "");
  const targets = [...new Set(raw.map((value) => path.resolve(base, value)))];
  if (targets.length === 0) return ALLOW;

  const hostDirs = [payload.artifactDirectoryPath, path.join(os.homedir(), ".gemini")]
    .filter((dir): dir is string => !!dir)
    .map(canonical);
  const writer = findSharedTreeWriter(targets.map(canonical), hostDirs, resolveDataDir(env));
  if (writer) {
    return deny(
      `[Maestro Safety] Active shared-tree AOM writer task (${writer.taskId}, ${writer.role}) is running in this workspace. ` +
        "Do not edit workspace files directly while non-worktree AOM writers run (causes false boundary violations); wait or steer/dispatch via AOM.",
    );
  }
  if (isOptOut(payload.lastUserInput)) return ALLOW;

  const roots = (payload.workspacePaths?.length ? payload.workspacePaths : [base]).map(canonical);
  const gated = targets.filter((target) => {
    const resolved = canonical(target);
    return !(
      hostDirs.some((dir) => isPathInside(resolved, dir)) ||
      roots.some(
        (root) => resolved === path.join(root, "MEMORY.md") || isPathInside(resolved, path.join(root, ".temp")),
      )
    );
  });
  if (gated.length === 0) return ALLOW;

  const file = statePath(payload, env);
  const id = payload.conversationId || "default";
  const written = loadState(file).find((c) => c.id === id)?.directWrittenFiles ?? [];
  const [first, second] = [...new Set([...written, ...gated])];
  if (second !== undefined) {
    return deny(
      `[Maestro Routing Gate] Direct edits are restricted to a single trivial file per turn (already edited: ${first}, now targeting: ${second}). ` +
        "Delegate multi-file work to AOM specialists via aom_start_task (coder/designer/writer with disjoint writeScope or useWorktree: true).",
    );
  }
  saveConversation(file, { id, directWrittenFiles: [first] });
  return ALLOW;
}

function dispatch(payload: HookPayload, env: NodeJS.ProcessEnv): HookOutput {
  switch (payload.hookEventName) {
    case "SessionStart":
      return inject(SESSION_MESSAGE);
    case "PreInvocation":
      if (typeof payload.invocationNum === "number" && payload.invocationNum > 0) return {};
      saveConversation(statePath(payload, env), { id: payload.conversationId || "default", directWrittenFiles: [] });
      return inject(TURN_MESSAGE);
    case "PreToolUse": {
      const name = payload.toolCall?.name ?? "";
      // File writes apply the opt-out themselves, after the shared-tree safety check.
      if (FILE_WRITE_TOOLS.has(name)) return checkFileWrite(payload, env);
      if (isOptOut(payload.lastUserInput)) return ALLOW;
      if (name === "invoke_subagent") return checkSubagent(payload.toolCall?.args);
      return name === "run_workflow" ? deny(WORKFLOW_REASON) : ALLOW;
    }
    default:
      return {};
  }
}

export function handleHookEvent(payload: HookPayload, env: NodeJS.ProcessEnv = process.env): HookOutput {
  try {
    return dispatch(payload, env);
  } catch {
    return {};
  }
}

export function runHook(input: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return JSON.stringify(handleHookEvent(JSON.parse(input), env));
  } catch {
    return "{}";
  }
}

function isMainEntry(): boolean {
  try {
    const entry = process.argv[1];
    return !!entry && fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  let output = "{}";
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    output = runHook(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Fail open.
  }
  process.stdout.on("error", () => {});
  process.stdout.write(output);
}

if (isMainEntry()) void main();
