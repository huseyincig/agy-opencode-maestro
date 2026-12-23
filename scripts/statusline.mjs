#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ANSI 16-color palette: no custom fonts, dependencies, or terminal probes.
const ANSI = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  header: "\x1b[1;30;106m", gray: "\x1b[90m",
  cyan: "\x1b[96m", green: "\x1b[92m", yellow: "\x1b[93m",
  magenta: "\x1b[95m", blue: "\x1b[94m",
};
const ROLE_COLORS = {
  explorer: "\x1b[96m", architect: "\x1b[94m", sentinel: "\x1b[91m",
  coder: "\x1b[92m", designer: "\x1b[95m", writer: "\x1b[93m", vision: "\x1b[35m",
};
const STALE_MS = 10 * 60 * 1000;
const LIVE_FILE_RE = /^live-.*\.json$/;
const ANSI_SEQUENCE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-_])/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err && err.code === "EPERM"; }
}
// A live owner with a pending question stays visible past the freshness cutoff.
function hasPendingInput(tasks) {
  return tasks.some(t => t && typeof t === "object" && t.status === "needs_input");
}
function readStdinSyncFast() {
  try { return process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8"); }
  catch { return ""; }
}
function resolveDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
  }
  if (process.env.AOM_DATA_DIR) return process.env.AOM_DATA_DIR;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro");
}
function normalizeDirPath(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  if (/^file:\/\//i.test(value)) {
    try { value = fileURLToPath(value); } catch { return null; }
  }
  const resolved = path.resolve(value);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}
function pushRoot(out, value) {
  const norm = normalizeDirPath(value);
  if (norm && !out.includes(norm)) out.push(norm);
}
function collectPayloadRoots(payload) {
  const roots = [];
  if (!payload || typeof payload !== "object") return roots;
  for (const list of [payload.workspace_roots, payload.workspaces]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") pushRoot(roots, item);
      else if (item && typeof item === "object") pushRoot(roots, item.path ?? item.uri ?? item.dir);
    }
  }
  if (payload.workspace && typeof payload.workspace === "object") {
    pushRoot(roots, payload.workspace.project_dir);
    pushRoot(roots, payload.workspace.current_dir);
  }
  pushRoot(roots, payload.project_dir);
  pushRoot(roots, payload.current_dir);
  pushRoot(roots, payload.cwd);
  return roots;
}
function resolveScopeRoots(argv, payload) {
  if (argv.includes("--all")) return null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cwd" && argv[i + 1]) {
      const explicit = normalizeDirPath(argv[i + 1]);
      if (explicit) return [explicit];
    }
    if (argv[i].startsWith("--cwd=")) {
      const explicit = normalizeDirPath(argv[i].slice("--cwd=".length));
      if (explicit) return [explicit];
    }
  }
  const fromPayload = collectPayloadRoots(payload);
  if (fromPayload.length > 0) return fromPayload;
  try {
    const fallback = normalizeDirPath(process.cwd());
    return fallback ? [fallback] : null;
  } catch {
    return null;
  }
}
function pathsOverlap(a, b) {
  const normA = process.platform === "win32" ? a.toLowerCase() : a;
  const normB = process.platform === "win32" ? b.toLowerCase() : b;
  if (normA === normB) return true;
  if (normA === path.parse(normA).root || normB === path.parse(normB).root) return false;
  const relAB = path.relative(normA, normB);
  const absFromA = relAB === ".." || relAB.startsWith(".." + path.sep);
  if (relAB && !absFromA && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(normB, normA);
  const absFromB = relBA === ".." || relBA.startsWith(".." + path.sep);
  return Boolean(relBA && !absFromB && !path.isAbsolute(relBA));
}
function taskMatchesScope(task, scopeRoots) {
  if (!scopeRoots || scopeRoots.length === 0) return true;
  const ownerRoots = [];
  if (Array.isArray(task.mcpRoots) && task.mcpRoots.length > 0) {
    for (const r of task.mcpRoots) pushRoot(ownerRoots, r);
  } else if (typeof task.cwd === "string") {
    pushRoot(ownerRoots, task.cwd);
  }
  if (ownerRoots.length === 0) return false;
  return ownerRoots.some(tr => scopeRoots.some(sr => pathsOverlap(tr, sr)));
}
function stripAnsi(s) { return s.replace(ANSI_SEQUENCE_RE, ""); }
function sanitizeUntrusted(value, maxLen = 120) {
  if (typeof value !== "string") return "";
  // Remove terminal controls (including C1) and directional overrides.
  return stripAnsi(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "").slice(0, maxLen);
}
function cellWidth(cluster) {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(cluster)) return 0;
  // Approximate conventional terminal widths, including emoji and CJK.
  const cp = cluster.codePointAt(0);
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3|\ufe0f/u.test(cluster) ||
    (cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3fffd))) ? 2 : 1;
}
function visibleWidth(text) {
  let width = 0;
  for (const { segment } of graphemes.segment(stripAnsi(text))) width += cellWidth(segment);
  return width;
}
function fitText(text, width) {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  if (width <= 1) return "…";
  let result = "", used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const n = cellWidth(segment);
    if (used + n > width - 1) break;
    result += segment; used += n;
  }
  return result + "…";
}
function shortModel(value, width = 26) {
  const clean = sanitizeUntrusted(value, 100);
  return fitText(clean.includes("/") ? clean.slice(clean.indexOf("/") + 1) : clean, width);
}
function formatDuration(startedAt, now) {
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h${String(Math.floor(sec % 3600 / 60)).padStart(2, "0")}m`;
  return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}
function positive(n) { return Number.isFinite(n) && n > 0 ? n : 0; }
function formatChars(n) { return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${Math.floor(n)}c`; }
function taskState(task) {
  if (task.status === "needs_input" || task.phase === "needs_input") return "input";
  if (task.status === "queued" || task.phase === "queued") return "queued";
  return "running";
}
function taskView(task, now) {
  const state = taskState(task);
  const roleKey = task.baseRole;
  const roleColor = typeof roleKey === "string" && Object.hasOwn(ROLE_COLORS, roleKey) ? ROLE_COLORS[roleKey] : ANSI.cyan;
  const role = sanitizeUntrusted(task.role, 32) || "task";
  const start = Number.isFinite(task.startedAt) ? task.startedAt : now;
  const elapsed = formatDuration(start, now);
  const model = shortModel(task.modelUsed);
  const count = Math.floor(positive(task.toolCount));
  const question = fitText(sanitizeUntrusted(task.pendingQuestion, 80), 36);
  let activity = "running", phaseColor = ANSI.green, glyph = "●";
  if (state === "input") {
    activity = `needs_input${question ? `: ${question}` : ""}`;
    phaseColor = ANSI.yellow; glyph = "?";
  } else if (state === "queued") {
    activity = "queued"; phaseColor = ANSI.gray; glyph = "○";
  } else if (task.phase === "compacting") {
    activity = "compacting"; phaseColor = ANSI.magenta;
  } else if (task.phase === "streaming_output") {
    activity = `writing${positive(task.outputChars) ? ` ${formatChars(task.outputChars)}` : ""}`;
    phaseColor = ANSI.green;
  } else if (task.phase === "receiving_reasoning") {
    activity = `thinking${positive(task.reasoningChars) ? ` ${formatChars(task.reasoningChars)}` : ""}`;
    phaseColor = ANSI.cyan;
  } else {
    const tool = sanitizeUntrusted(task.lastTool, 48);
    const jobs = Math.floor(positive(task.activeBackgroundJobs));
    activity = jobs > 0 ? (tool ? `${tool} (bg:${jobs})` : `bg:${jobs}`) : tool || "running";
    phaseColor = tool || jobs ? ANSI.blue : ANSI.green;
  }
  return { state, role, roleColor, elapsed, model, activity, phaseColor, glyph, count };
}

// Keep semantic fields intact when space permits; compact before hiding a worker.
function renderTask(v, paint, compact = false) {
  const mark = paint(v.state === "running" ? v.roleColor : v.phaseColor, v.glyph);
  const role = paint(ANSI.bold + v.roleColor, compact ? fitText(v.role, 14) : v.role);
  if (v.state === "input") return `${mark} ${role} ${paint(ANSI.bold + ANSI.yellow, compact ? "needs_input" : v.activity)}`;
  if (v.state === "queued") return `${mark} ${role} ${paint(ANSI.gray, `queued · ${v.elapsed}`)}`;
  const activity = compact ? fitText(v.activity, 16) : v.activity;
  const tools = v.count ? ` (${v.count}t)` : "";
  const parts = compact ? [paint(v.phaseColor, activity), paint(ANSI.dim, v.elapsed)] : [v.model, paint(ANSI.dim, v.elapsed), paint(v.phaseColor, activity) + paint(ANSI.dim, tools)];
  return `${mark} ${role} ${parts.filter(Boolean).join(paint(ANSI.gray, " · "))}`;
}
function renderLine(tasks, now, width, useColor) {
  const paint = (code, text) => useColor && text ? `${code}${text}${ANSI.reset}` : text;
  const sep = paint(ANSI.gray, " │ ");
  const views = tasks.map(t => taskView(t, now));
  const title = `Maestro${views.length > 1 ? ` [${views.length}]` : ""}`;
  const header = paint(ANSI.header, title);
  const totals = { running: 0, queued: 0, input: 0 };
  for (const v of views) totals[v.state]++;
  const summary = [totals.running && paint(ANSI.green, `${totals.running} run`), totals.queued && paint(ANSI.gray, `${totals.queued} queue`), totals.input && paint(ANSI.yellow, `${totals.input} input`)].filter(Boolean).join(paint(ANSI.gray, " · "));
  const full = views.map(v => renderTask(v, paint));
  const all = [header, ...full].join(sep);
  if (visibleWidth(all) <= width) {
    const enriched = [header, summary, ...full].join(sep);
    return views.length > 1 && visibleWidth(enriched) <= width ? enriched : all;
  }
  // A pending question takes priority when not every worker fits. Retain age order within each group.
  const ordered = [...views.filter(v => v.state === "input"), ...views.filter(v => v.state !== "input")];
  const compact = ordered.map(v => renderTask(v, paint, true));
  const details = ordered.map(v => renderTask(v, paint));
  const pieces = [header];
  let shown = 0;
  for (const segment of compact) {
    const remaining = ordered.length - shown - 1;
    const reserve = remaining ? visibleWidth(sep) + visibleWidth(`+${remaining} more`) : 0;
    const available = width - visibleWidth(pieces.join(sep)) - visibleWidth(sep) - reserve;
    if (visibleWidth(segment) <= available) pieces.push(segment);
    else if (shown === 0 && available > 0) {
      // Truncate only plain text, then apply styling; never cut an escape sequence.
      pieces.push(paint(ordered[0].roleColor, fitText(stripAnsi(segment), available)));
    } else break;
    shown++;
  }
  if (shown < ordered.length) pieces.push(paint(ANSI.dim, `+${ordered.length - shown} more`));
  // Maximize visible workers first, then spend remaining cells on detail.
  for (let i = 0; i < shown; i++) {
    const previous = pieces[i + 1];
    pieces[i + 1] = details[i];
    if (visibleWidth(pieces.join(sep)) > width) pieces[i + 1] = previous;
  }
  const line = pieces.join(sep);
  return visibleWidth(line) <= width ? line : paint(ANSI.cyan, fitText(stripAnsi(line), width));
}

/** Read current per-instance snapshots and the legacy shared status file. */
function readLiveRecords(dataDir) {
  const runsDir = path.join(dataDir, "runs");
  let names;
  try { names = fs.readdirSync(runsDir); } catch { return []; }
  const records = [];
  for (const name of names) {
    if (!LIVE_FILE_RE.test(name)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(runsDir, name), "utf8")); } catch { continue; }
    if (!data || typeof data !== "object") continue;
    if (data.instances && typeof data.instances === "object") {
      for (const rec of Object.values(data.instances)) if (rec && typeof rec === "object") records.push(rec);
    } else if (typeof data.pid === "number" && Array.isArray(data.tasks)) records.push(data);
  }
  return records;
}
function main() {
  const argv = process.argv.slice(2);
  const useColor = !argv.includes("--no-color") && !process.env.NO_COLOR;
  let payload = {};
  try { payload = JSON.parse(readStdinSyncFast()) ?? {}; } catch { /* absent or malformed host payload */ }
  const reported = payload.terminal_width;
  const width = Number.isFinite(reported) && reported > 0 ? Math.max(1, Math.floor(reported) - 2) : 140;
  const scopeRoots = resolveScopeRoots(argv, payload);
  const now = Date.now();
  const tasks = [], seenTaskIds = new Set();
  for (const rec of readLiveRecords(resolveDataDir(argv))) {
    if (!rec || typeof rec.pid !== "number" || !Array.isArray(rec.tasks)) continue;
    if (!isPidAlive(rec.pid)) continue;
    if (now - (typeof rec.updatedAt === "number" ? rec.updatedAt : 0) > STALE_MS && !hasPendingInput(rec.tasks)) continue;
    for (const t of rec.tasks) {
      if (!t || typeof t !== "object" || !["queued", "running", "needs_input"].includes(t.status)) continue;
      if (!taskMatchesScope(t, scopeRoots)) continue;
      const id = typeof t.taskId === "string" ? t.taskId : "";
      if (id && seenTaskIds.has(id)) continue;
      if (id) seenTaskIds.add(id);
      tasks.push(t);
    }
  }
  if (!tasks.length) return;
  tasks.sort((a, b) => (Number.isFinite(a.startedAt) ? a.startedAt : 0) - (Number.isFinite(b.startedAt) ? b.startedAt : 0));
  process.stdout.write(`${renderLine(tasks, now, width, useColor)}\n`);
}
main();
