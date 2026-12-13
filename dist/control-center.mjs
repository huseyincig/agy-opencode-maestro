#!/usr/bin/env node
import { createRequire as __aomCreateRequire } from "node:module";
const require = __aomCreateRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/control-center/main.ts
import fs19 from "node:fs";
import os3 from "node:os";
import path19 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/version.ts
var PLUGIN_VERSION = "0.4.1";

// src/security.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
var MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{1,128}$/;
var SECRET_TEXT_PATTERNS = [
  /(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"',;]+/gi,
  /\b(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}/g,
  /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{12,}/g,
  /\bsk-(?:ant-api\d+-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /([?&](?:api_?key|access_?token|client_?secret|token|password|secret)=)[^&\s]+/gi
];
var SECRET_KEY_RE = /(?:^|[_-]|(?=[A-Z]))(password|passwd|secret(?:[_-]?(?:key|value))?|token|(?:api|private|access|signing|encryption)[_-]?key|authorization|auth|cookie|credential)$|^x-opencode-[a-z-]+$/i;
function parseModelString(raw) {
  const trimmed = raw.trim();
  if (!trimmed || !MODEL_ID_RE.test(trimmed)) {
    throw new Error(`Invalid model identifier: "${raw}"`);
  }
  const hashIdx = trimmed.indexOf("#");
  let base = trimmed;
  let variant;
  if (hashIdx !== -1) {
    base = trimmed.slice(0, hashIdx);
    variant = trimmed.slice(hashIdx + 1);
    if (!variant || variant.includes("#") || variant.includes("/")) {
      throw new Error(`Invalid model variant in: "${raw}"`);
    }
  }
  const slashIdx = base.indexOf("/");
  if (slashIdx <= 0 || slashIdx === base.length - 1) {
    throw new Error(`Model must use "provider/model[#variant]" format: "${raw}"`);
  }
  const providerID = base.slice(0, slashIdx);
  const modelID = base.slice(slashIdx + 1);
  if (!providerID || !modelID) {
    throw new Error(`Model must use "provider/model[#variant]" format: "${raw}"`);
  }
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}
function formatModelRef(ref) {
  return ref.variant ? `${ref.providerID}/${ref.modelID}#${ref.variant}` : `${ref.providerID}/${ref.modelID}`;
}
function redactText(text) {
  let out = text;
  for (const pattern of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => {
      if (typeof prefix === "string" && prefix.length > 0 && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}
function redactValue(value, seen = /* @__PURE__ */ new WeakSet()) {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, seen));
    }
    const out = {};
    for (const [k3, v3] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k3)) {
        out[k3] = "[REDACTED]";
      } else {
        out[k3] = redactValue(v3, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function canonicalIfExists(abs) {
  try {
    return fs.realpathSync(abs);
  } catch {
    return null;
  }
}
function lstatOrNull(cursor) {
  try {
    return fs.lstatSync(cursor);
  } catch {
    return null;
  }
}
function resolveSymlinkTarget(cursor, missingParts, depth) {
  const linkTarget = fs.readlinkSync(cursor);
  const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget);
  const canonicalTarget = resolveCanonicalPath(resolvedTarget, depth + 1);
  return path.join(canonicalTarget, ...missingParts);
}
function resolveMissingTail(abs, depth, missingParts) {
  let cursor = abs;
  while (true) {
    const stat = lstatOrNull(cursor);
    if (stat) {
      if (stat.isSymbolicLink()) {
        return resolveSymlinkTarget(cursor, missingParts, depth);
      }
      const realBase = fs.realpathSync(cursor);
      return path.join(realBase, ...missingParts);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.join(cursor, ...missingParts);
    }
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
}
function resolveCanonicalPath(p3, depth = 0) {
  if (depth > 20) {
    throw new Error(`Symlink resolution exceeded max depth for "${p3}"`);
  }
  const abs = path.resolve(p3);
  const existing = canonicalIfExists(abs);
  if (existing !== null) {
    return existing;
  }
  return resolveMissingTail(abs, depth, []);
}
function isPathInsideDir(targetPath, rootDir) {
  try {
    const realRoot = resolveCanonicalPath(rootDir);
    const realTarget = resolveCanonicalPath(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel === "") return true;
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}
function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 448 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 448);
    } catch {
    }
  }
}
function writeFileAtomic(filePath, content, opts = {}) {
  const dir = path.dirname(filePath);
  if (opts.privateDir) {
    ensurePrivateDir(dir);
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
  let preservedMode;
  if (opts.fileMode === void 0 && opts.privateDir !== true && process.platform !== "win32") {
    try {
      preservedMode = fs.statSync(filePath).mode & 511;
    } catch {
      preservedMode = void 0;
    }
  }
  const mode = opts.fileMode ?? preservedMode ?? (opts.privateDir ? 384 : 420);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    if (process.platform !== "win32" && (opts.privateDir || preservedMode !== void 0)) {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
      }
    }
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
      }
    }
  }
}
function writeFileAtomicPrivate(filePath, content) {
  writeFileAtomic(filePath, content, { privateDir: true, fileMode: 384 });
}

// src/run-log-lock.ts
import crypto2 from "node:crypto";
import fs2 from "node:fs";

// src/run-log-validation.ts
var TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
var ROTATION_REASONS = /* @__PURE__ */ new Set(["policy_or_model_drift", "context_saturated", "session_unarchive_failed", "session_unavailable"]);
var ATTEMPT_STATUSES = /* @__PURE__ */ new Set(["completed", "failed", "timed_out", "cancelled", "needs_input", "empty", "skipped"]);
var ERROR_CATEGORIES = /* @__PURE__ */ new Set(["model_policy", "rate_limit", "timeout", "cancelled", "boundary_violation", "permission", "provider_error", "validation", "unknown"]);
var SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
var TASK_STATUSES = /* @__PURE__ */ new Set(["queued", "running", "needs_input", "completed", "empty", "failed", "timed_out", "cancelled"]);
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function isTokenUsage(value) {
  if (!value || typeof value !== "object") return false;
  const tokens = value;
  return ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"].every((key) => isFiniteNumber(tokens[key]));
}
function isVerificationSummary(value) {
  if (!value || typeof value !== "object") return false;
  const summary = value;
  if (typeof summary.ok !== "boolean") return false;
  if (summary.commands !== void 0 && !isStringArray(summary.commands)) return false;
  if (summary.failedTests !== void 0 && !isStringArray(summary.failedTests)) return false;
  if (summary.verifiedByToolEvents !== void 0 && typeof summary.verifiedByToolEvents !== "boolean") return false;
  return true;
}
function isStructuredFinding(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value;
  if (typeof item.severity !== "string" || typeof item.message !== "string") return false;
  if (item.file !== void 0 && typeof item.file !== "string") return false;
  if (item.line !== void 0 && !isFiniteNumber(item.line)) return false;
  return true;
}
function isStructuredVerification(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v3 = value;
  if (v3.ok !== void 0 && typeof v3.ok !== "boolean") return false;
  if (v3.passed !== void 0 && !isFiniteNumber(v3.passed)) return false;
  if (v3.failed !== void 0 && !isFiniteNumber(v3.failed)) return false;
  if (v3.skipped !== void 0 && !isFiniteNumber(v3.skipped)) return false;
  if (v3.failingTests !== void 0 && !isStringArray(v3.failingTests)) return false;
  if (v3.verifiedByToolEvents !== void 0 && typeof v3.verifiedByToolEvents !== "boolean") return false;
  if (v3.verificationEvidence !== void 0 && !["complete", "partial", "none"].includes(String(v3.verificationEvidence))) return false;
  if (v3.verifiedCommands !== void 0) {
    if (!Array.isArray(v3.verifiedCommands)) return false;
    for (const cmd of v3.verifiedCommands) {
      if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) return false;
      const rec = cmd;
      if (typeof rec.command !== "string") return false;
      if (rec.exitCode !== void 0 && !isFiniteNumber(rec.exitCode)) return false;
    }
  }
  return true;
}
function isStructuredTaskOutput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const out = value;
  if (out.findings !== void 0 && (!Array.isArray(out.findings) || !out.findings.every(isStructuredFinding))) return false;
  if (out.verification !== void 0 && !isStructuredVerification(out.verification)) return false;
  return true;
}
function isTokenPresence(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const presence = value;
  const valid = (field) => typeof field === "string" && TOKEN_FIELDS.includes(field);
  return Array.isArray(presence.reported) && presence.reported.every(valid) && Array.isArray(presence.omitted) && presence.omitted.every(valid);
}
function isPersistedAttemptRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const attempt = value;
  if (!isFiniteNumber(attempt.seq) || attempt.seq < 0) return false;
  if (typeof attempt.model !== "string" || attempt.model.length === 0) return false;
  if (typeof attempt.status !== "string" || !ATTEMPT_STATUSES.has(attempt.status)) return false;
  if (!isFiniteNumber(attempt.durationMs) || attempt.durationMs < 0) return false;
  if (attempt.credentialLabel !== void 0 && typeof attempt.credentialLabel !== "string") return false;
  if (attempt.errorCategory !== void 0 && !ERROR_CATEGORIES.has(attempt.errorCategory)) return false;
  if (attempt.queueMs !== void 0 && !isFiniteNumber(attempt.queueMs)) return false;
  if (attempt.startedAt !== void 0 && !isFiniteNumber(attempt.startedAt)) return false;
  if (attempt.endedAt !== void 0 && !isFiniteNumber(attempt.endedAt)) return false;
  if (attempt.sessionId !== void 0 && typeof attempt.sessionId !== "string") return false;
  if (attempt.retryOfSeq !== void 0 && !isFiniteNumber(attempt.retryOfSeq)) return false;
  return true;
}
var OPTIONAL_STRING_RECORD_KEYS = [
  "sessionId",
  "lockRoot",
  "worktreePath",
  "worktreeExecDir",
  "worktreeBase",
  "worktreeBaseRevision",
  "collaborationGroupId",
  "agent",
  "explicitAgent",
  "ownerInstanceId",
  "ownerPidStartTime",
  "writeLeaseId",
  "actualModelUsed",
  "permissionHash",
  "costProvenance",
  "pendingQuestion",
  "error",
  "errorCategory",
  "fallbackReason",
  "sourceRevision",
  "batchId",
  "batchItemId",
  "rotationReason"
];
var OPTIONAL_NUMBER_RECORD_KEYS = ["updatedAt", "finishedAt", "ownerPid", "turnGeneration", "queueMs", "executionMs", "permissionRejectionCount", "executionStartedAt", "batchWave", "dependencyWaitMs"];
var OPTIONAL_BOOL_RECORD_KEYS = ["writeScopeRecorded", "needsReconciliation", "boundaryViolation", "fallbackUsed", "truncated"];
var OPTIONAL_STRING_ARRAY_RECORD_KEYS = [
  "workspaceRoots",
  "writeScope",
  "requestedSkills",
  "skillsInjected",
  "skillsRecommended",
  "skillsUsed",
  "warnings",
  "dependsOnTaskIds",
  "handoffFromTaskIds",
  "previousSessionIds"
];
function hasRequiredTaskFields(record) {
  return typeof record.taskId === "string" && SAFE_TASK_ID_RE.test(record.taskId) && typeof record.role === "string" && record.role.length > 0 && typeof record.baseRole === "string" && record.baseRole.length > 0 && typeof record.cwd === "string" && typeof record.modelUsed === "string" && typeof record.status === "string" && TASK_STATUSES.has(record.status) && isFiniteNumber(record.startedAt) && isFiniteNumber(record.durationMs) && isFiniteNumber(record.toolCount) && isTokenUsage(record.tokens) && isFiniteNumber(record.costUsd) && isStringArray(record.filesChanged) && typeof record.summaryExcerpt === "string" && typeof record.logPath === "string";
}
function hasValidOptionalTaskFields(record) {
  if (!OPTIONAL_NUMBER_RECORD_KEYS.every((k3) => record[k3] === void 0 || isFiniteNumber(record[k3]))) return false;
  if (!OPTIONAL_STRING_RECORD_KEYS.every((k3) => record[k3] === void 0 || typeof record[k3] === "string")) return false;
  if (!OPTIONAL_BOOL_RECORD_KEYS.every((k3) => record[k3] === void 0 || typeof record[k3] === "boolean")) return false;
  if (!OPTIONAL_STRING_ARRAY_RECORD_KEYS.every((k3) => record[k3] === void 0 || isStringArray(record[k3]))) return false;
  if (record.rotationReason !== void 0 && !ROTATION_REASONS.has(String(record.rotationReason))) return false;
  if (record.routing !== void 0 && (!record.routing || typeof record.routing !== "object" || Array.isArray(record.routing))) return false;
  if (record.structured !== void 0 && !isStructuredTaskOutput(record.structured)) return false;
  if (record.verification !== void 0 && !isVerificationSummary(record.verification)) return false;
  if (record.tokenPresence !== void 0 && !isTokenPresence(record.tokenPresence)) return false;
  if (record.attempts !== void 0 && (!Array.isArray(record.attempts) || !record.attempts.every(isPersistedAttemptRecord))) return false;
  if (record.fileFingerprints !== void 0) {
    if (!record.fileFingerprints || typeof record.fileFingerprints !== "object" || Array.isArray(record.fileFingerprints)) return false;
    for (const v3 of Object.values(record.fileFingerprints)) if (typeof v3 !== "string") return false;
  }
  return true;
}
function isPersistedTaskRecord(value) {
  if (!value || typeof value !== "object") return false;
  const record = value;
  return hasRequiredTaskFields(record) && hasValidOptionalTaskFields(record);
}
function sanitizePersistedExtensions(record) {
  const out = {};
  const boundIds2 = (values, max) => {
    if (!values || values.length === 0) return void 0;
    const seen = /* @__PURE__ */ new Set();
    const ids = [];
    for (const raw of values) {
      const id = String(raw).trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id.slice(0, 128));
      }
      if (ids.length >= max) break;
    }
    return ids.length > 0 ? ids : void 0;
  };
  const dependsOnTaskIds = boundIds2(record.dependsOnTaskIds, 20);
  const handoffFromTaskIds = boundIds2(record.handoffFromTaskIds, 20);
  const previousSessionIds = boundIds2(record.previousSessionIds, 10);
  if (record.batchId) out.batchId = record.batchId.slice(0, 64);
  if (record.batchItemId) out.batchItemId = record.batchItemId.slice(0, 64);
  if (isFiniteNumber(record.batchWave) && record.batchWave >= 0) out.batchWave = Math.trunc(record.batchWave);
  if (dependsOnTaskIds) out.dependsOnTaskIds = dependsOnTaskIds;
  if (handoffFromTaskIds) out.handoffFromTaskIds = handoffFromTaskIds;
  if (isFiniteNumber(record.dependencyWaitMs) && record.dependencyWaitMs >= 0) out.dependencyWaitMs = Math.trunc(record.dependencyWaitMs);
  if (previousSessionIds) out.previousSessionIds = previousSessionIds;
  if (record.rotationReason && ROTATION_REASONS.has(record.rotationReason)) out.rotationReason = record.rotationReason;
  if (isFiniteNumber(record.executionStartedAt)) out.executionStartedAt = Math.trunc(record.executionStartedAt);
  if (record.tokenPresence && isTokenPresence(record.tokenPresence)) {
    const reported = TOKEN_FIELDS.filter((f3) => record.tokenPresence.reported.includes(f3));
    const omitted = TOKEN_FIELDS.filter((f3) => record.tokenPresence.omitted.includes(f3) && !reported.includes(f3));
    out.tokenPresence = { reported: [...reported], omitted: [...omitted] };
  }
  if (record.attempts && record.attempts.length > 0) {
    out.attempts = record.attempts.slice(0, 10).flatMap((attempt) => {
      if (!isPersistedAttemptRecord(attempt)) return [];
      const label = attempt.credentialLabel && !/^cred_[A-Za-z0-9]/.test(attempt.credentialLabel) ? attempt.credentialLabel.slice(0, 64) : void 0;
      return [{
        seq: Math.trunc(attempt.seq),
        model: attempt.model.slice(0, 120),
        ...label ? { credentialLabel: label } : {},
        status: attempt.status,
        ...attempt.errorCategory ? { errorCategory: attempt.errorCategory } : {},
        durationMs: Math.max(0, Math.trunc(attempt.durationMs)),
        ...isFiniteNumber(attempt.queueMs) ? { queueMs: Math.max(0, Math.trunc(attempt.queueMs)) } : {},
        ...isFiniteNumber(attempt.startedAt) ? { startedAt: Math.trunc(attempt.startedAt) } : {},
        ...isFiniteNumber(attempt.endedAt) ? { endedAt: Math.trunc(attempt.endedAt) } : {},
        ...attempt.sessionId ? { sessionId: attempt.sessionId.slice(0, 128) } : {},
        ...isFiniteNumber(attempt.retryOfSeq) ? { retryOfSeq: Math.trunc(attempt.retryOfSeq) } : {}
      }];
    });
  }
  return out;
}

// src/run-log-lock.ts
var INDEX_LOCK_STALE_MS = 15e3;
var INDEX_LOCK_TIMEOUT_MS = 1500;
var SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}
var PROCESS_BOOT_MS = Date.now() - Math.floor(process.uptime() * 1e3);
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function readProcessStartTime(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return void 0;
  try {
    const stat = fs2.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return void 0;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    return fields[19] || void 0;
  } catch {
    return void 0;
  }
}
var CURRENT_PROCESS_START_TIME = readProcessStartTime(process.pid);
function isOwnerProcessAlive(pid, opts = {}) {
  if (!isProcessAlive(pid)) return false;
  if (opts.expectedStartTime) {
    const liveStart = readProcessStartTime(pid);
    if (liveStart && liveStart !== opts.expectedStartTime) return false;
  }
  if (opts.sameProcessForeignInstance && pid === process.pid && typeof opts.recordStartedAt === "number" && opts.recordStartedAt > 1e12 && opts.recordStartedAt < PROCESS_BOOT_MS - 1e3) {
    return false;
  }
  return true;
}
function makeNonce() {
  return crypto2.randomBytes(8).toString("hex");
}
function makeOwnerToken() {
  return `${process.pid}:${makeNonce()}:${Date.now()}`;
}
function readLockSnapshot(lockPath) {
  let fd = null;
  try {
    fd = fs2.openSync(lockPath, fs2.constants.O_RDONLY | (fs2.constants.O_NONBLOCK ?? 0));
    const st = fs2.fstatSync(fd);
    if (!st.isFile()) return null;
    const parsed = JSON.parse(fs2.readFileSync(fd, "utf8"));
    return {
      token: typeof parsed.token === "string" ? parsed.token : "",
      ...typeof parsed.pid === "number" ? { pid: parsed.pid } : {},
      ...typeof parsed.ts === "number" ? { ts: parsed.ts } : {},
      ino: st.ino,
      dev: st.dev,
      mtimeMs: st.mtimeMs
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs2.closeSync(fd);
      } catch {
      }
    }
  }
}
function isStaleLockSnapshot(snapshot) {
  if (typeof snapshot.pid === "number") {
    if (snapshot.pid === process.pid || isProcessAlive(snapshot.pid)) return false;
    return true;
  }
  return Date.now() - snapshot.mtimeMs > INDEX_LOCK_STALE_MS;
}
function tryCreateLockFile(lockPath, token) {
  let fd;
  try {
    fd = fs2.openSync(lockPath, fs2.constants.O_CREAT | fs2.constants.O_EXCL | fs2.constants.O_WRONLY, 384);
  } catch (err) {
    if (err?.code === "EEXIST") return null;
    throw err;
  }
  try {
    fs2.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, ts: Date.now() }), "utf8");
    const st = fs2.fstatSync(fd);
    return { fd, path: lockPath, token, ino: st.ino, dev: st.dev };
  } catch (writeErr) {
    try {
      fs2.closeSync(fd);
    } catch {
    }
    try {
      fs2.unlinkSync(lockPath);
    } catch {
    }
    throw writeErr;
  }
}
function reclaimIfStale(lockPath) {
  const before = readLockSnapshot(lockPath);
  if (!before || !isStaleLockSnapshot(before)) return;
  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${makeNonce()}`;
  try {
    fs2.renameSync(lockPath, reclaimPath);
  } catch {
    return;
  }
  const moved = readLockSnapshot(reclaimPath);
  if (!moved || moved.ino !== before.ino || moved.dev !== before.dev) {
    try {
      fs2.linkSync(reclaimPath, lockPath);
      fs2.unlinkSync(reclaimPath);
    } catch {
    }
    return;
  }
  try {
    fs2.unlinkSync(reclaimPath);
  } catch {
  }
}
function acquireIndexLock(lockPath) {
  const deadline = Date.now() + INDEX_LOCK_TIMEOUT_MS;
  const token = makeOwnerToken();
  while (true) {
    const handle = tryCreateLockFile(lockPath, token);
    if (handle) return handle;
    reclaimIfStale(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring run-log index lock "${lockPath}".`);
    }
    sleepSyncMs(15);
  }
}
function releaseIndexLock(handle) {
  try {
    fs2.closeSync(handle.fd);
  } catch {
  }
  const current = readLockSnapshot(handle.path);
  if (!current) return;
  if (current.ino !== handle.ino || current.dev !== handle.dev) return;
  if (current.token !== handle.token) return;
  try {
    fs2.unlinkSync(handle.path);
  } catch {
  }
}
function parseIndexRecords(rawText, strict, indexPath) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    if (strict) throw new Error(`Run-log index "${indexPath}" contains invalid JSON: ${err.message}`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    if (strict) throw new Error(`Run-log index "${indexPath}" root must be a JSON array.`);
    return [];
  }
  const records = [];
  const seen = /* @__PURE__ */ new Set();
  let malformed = 0;
  let duplicates = 0;
  for (const item of parsed) {
    if (!isPersistedTaskRecord(item)) {
      malformed++;
      continue;
    }
    if (seen.has(item.taskId)) {
      duplicates++;
      continue;
    }
    seen.add(item.taskId);
    records.push(item);
  }
  if (strict && malformed > 0) {
    throw new Error(
      `Run-log index "${indexPath}" contains ${malformed} malformed record(s); refusing to treat it as authoritative.`
    );
  }
  if (strict && duplicates > 0) {
    throw new Error(`Run-log index "${indexPath}" contains ${duplicates} duplicate taskId record(s).`);
  }
  return records.sort((a3, b2) => (b2.updatedAt ?? b2.startedAt ?? 0) - (a3.updatedAt ?? a3.startedAt ?? 0));
}

// src/control-center/server.ts
import fs3 from "node:fs";
import http from "node:http";
import path2 from "node:path";

// src/control-center/auth.ts
import crypto4 from "node:crypto";

// src/control-center/security/project.ts
import crypto3 from "node:crypto";

// node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});

// node_modules/zod/v3/helpers/util.js
var util;
(function(util2) {
  util2.assertEqual = (_3) => {
  };
  function assertIs(_arg) {
  }
  util2.assertIs = assertIs;
  function assertNever(_x) {
    throw new Error();
  }
  util2.assertNever = assertNever;
  util2.arrayToEnum = (items) => {
    const obj = {};
    for (const item of items) {
      obj[item] = item;
    }
    return obj;
  };
  util2.getValidEnumValues = (obj) => {
    const validKeys = util2.objectKeys(obj).filter((k3) => typeof obj[obj[k3]] !== "number");
    const filtered = {};
    for (const k3 of validKeys) {
      filtered[k3] = obj[k3];
    }
    return util2.objectValues(filtered);
  };
  util2.objectValues = (obj) => {
    return util2.objectKeys(obj).map(function(e2) {
      return obj[e2];
    });
  };
  util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
    const keys = [];
    for (const key in object) {
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        keys.push(key);
      }
    }
    return keys;
  };
  util2.find = (arr, checker) => {
    for (const item of arr) {
      if (checker(item))
        return item;
    }
    return void 0;
  };
  util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
  function joinValues(array, separator = " | ") {
    return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
  }
  util2.joinValues = joinValues;
  util2.jsonStringifyReplacer = (_3, value) => {
    if (typeof value === "bigint") {
      return value.toString();
    }
    return value;
  };
})(util || (util = {}));
var objectUtil;
(function(objectUtil2) {
  objectUtil2.mergeShapes = (first, second) => {
    return {
      ...first,
      ...second
      // second overwrites first
    };
  };
})(objectUtil || (objectUtil = {}));
var ZodParsedType = util.arrayToEnum([
  "string",
  "nan",
  "number",
  "integer",
  "float",
  "boolean",
  "date",
  "bigint",
  "symbol",
  "function",
  "undefined",
  "null",
  "array",
  "object",
  "unknown",
  "promise",
  "void",
  "never",
  "map",
  "set"
]);
var getParsedType = (data) => {
  const t2 = typeof data;
  switch (t2) {
    case "undefined":
      return ZodParsedType.undefined;
    case "string":
      return ZodParsedType.string;
    case "number":
      return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
    case "boolean":
      return ZodParsedType.boolean;
    case "function":
      return ZodParsedType.function;
    case "bigint":
      return ZodParsedType.bigint;
    case "symbol":
      return ZodParsedType.symbol;
    case "object":
      if (Array.isArray(data)) {
        return ZodParsedType.array;
      }
      if (data === null) {
        return ZodParsedType.null;
      }
      if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
        return ZodParsedType.promise;
      }
      if (typeof Map !== "undefined" && data instanceof Map) {
        return ZodParsedType.map;
      }
      if (typeof Set !== "undefined" && data instanceof Set) {
        return ZodParsedType.set;
      }
      if (typeof Date !== "undefined" && data instanceof Date) {
        return ZodParsedType.date;
      }
      return ZodParsedType.object;
    default:
      return ZodParsedType.unknown;
  }
};

// node_modules/zod/v3/ZodError.js
var ZodIssueCode = util.arrayToEnum([
  "invalid_type",
  "invalid_literal",
  "custom",
  "invalid_union",
  "invalid_union_discriminator",
  "invalid_enum_value",
  "unrecognized_keys",
  "invalid_arguments",
  "invalid_return_type",
  "invalid_date",
  "invalid_string",
  "too_small",
  "too_big",
  "invalid_intersection_types",
  "not_multiple_of",
  "not_finite"
]);
var quotelessJson = (obj) => {
  const json = JSON.stringify(obj, null, 2);
  return json.replace(/"([^"]+)":/g, "$1:");
};
var ZodError = class _ZodError extends Error {
  get errors() {
    return this.issues;
  }
  constructor(issues) {
    super();
    this.issues = [];
    this.addIssue = (sub) => {
      this.issues = [...this.issues, sub];
    };
    this.addIssues = (subs = []) => {
      this.issues = [...this.issues, ...subs];
    };
    const actualProto = new.target.prototype;
    if (Object.setPrototypeOf) {
      Object.setPrototypeOf(this, actualProto);
    } else {
      this.__proto__ = actualProto;
    }
    this.name = "ZodError";
    this.issues = issues;
  }
  format(_mapper) {
    const mapper = _mapper || function(issue) {
      return issue.message;
    };
    const fieldErrors = { _errors: [] };
    const processError = (error) => {
      for (const issue of error.issues) {
        if (issue.code === "invalid_union") {
          issue.unionErrors.map(processError);
        } else if (issue.code === "invalid_return_type") {
          processError(issue.returnTypeError);
        } else if (issue.code === "invalid_arguments") {
          processError(issue.argumentsError);
        } else if (issue.path.length === 0) {
          fieldErrors._errors.push(mapper(issue));
        } else {
          let curr = fieldErrors;
          let i3 = 0;
          while (i3 < issue.path.length) {
            const el = issue.path[i3];
            const terminal = i3 === issue.path.length - 1;
            if (!terminal) {
              curr[el] = curr[el] || { _errors: [] };
            } else {
              curr[el] = curr[el] || { _errors: [] };
              curr[el]._errors.push(mapper(issue));
            }
            curr = curr[el];
            i3++;
          }
        }
      }
    };
    processError(this);
    return fieldErrors;
  }
  static assert(value) {
    if (!(value instanceof _ZodError)) {
      throw new Error(`Not a ZodError: ${value}`);
    }
  }
  toString() {
    return this.message;
  }
  get message() {
    return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
  }
  get isEmpty() {
    return this.issues.length === 0;
  }
  flatten(mapper = (issue) => issue.message) {
    const fieldErrors = {};
    const formErrors = [];
    for (const sub of this.issues) {
      if (sub.path.length > 0) {
        const firstEl = sub.path[0];
        fieldErrors[firstEl] = fieldErrors[firstEl] || [];
        fieldErrors[firstEl].push(mapper(sub));
      } else {
        formErrors.push(mapper(sub));
      }
    }
    return { formErrors, fieldErrors };
  }
  get formErrors() {
    return this.flatten();
  }
};
ZodError.create = (issues) => {
  const error = new ZodError(issues);
  return error;
};

// node_modules/zod/v3/locales/en.js
var errorMap = (issue, _ctx) => {
  let message;
  switch (issue.code) {
    case ZodIssueCode.invalid_type:
      if (issue.received === ZodParsedType.undefined) {
        message = "Required";
      } else {
        message = `Expected ${issue.expected}, received ${issue.received}`;
      }
      break;
    case ZodIssueCode.invalid_literal:
      message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
      break;
    case ZodIssueCode.unrecognized_keys:
      message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
      break;
    case ZodIssueCode.invalid_union:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_union_discriminator:
      message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
      break;
    case ZodIssueCode.invalid_enum_value:
      message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
      break;
    case ZodIssueCode.invalid_arguments:
      message = `Invalid function arguments`;
      break;
    case ZodIssueCode.invalid_return_type:
      message = `Invalid function return type`;
      break;
    case ZodIssueCode.invalid_date:
      message = `Invalid date`;
      break;
    case ZodIssueCode.invalid_string:
      if (typeof issue.validation === "object") {
        if ("includes" in issue.validation) {
          message = `Invalid input: must include "${issue.validation.includes}"`;
          if (typeof issue.validation.position === "number") {
            message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
          }
        } else if ("startsWith" in issue.validation) {
          message = `Invalid input: must start with "${issue.validation.startsWith}"`;
        } else if ("endsWith" in issue.validation) {
          message = `Invalid input: must end with "${issue.validation.endsWith}"`;
        } else {
          util.assertNever(issue.validation);
        }
      } else if (issue.validation !== "regex") {
        message = `Invalid ${issue.validation}`;
      } else {
        message = "Invalid";
      }
      break;
    case ZodIssueCode.too_small:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "bigint")
        message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.too_big:
      if (issue.type === "array")
        message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
      else if (issue.type === "string")
        message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
      else if (issue.type === "number")
        message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "bigint")
        message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
      else if (issue.type === "date")
        message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
      else
        message = "Invalid input";
      break;
    case ZodIssueCode.custom:
      message = `Invalid input`;
      break;
    case ZodIssueCode.invalid_intersection_types:
      message = `Intersection results could not be merged`;
      break;
    case ZodIssueCode.not_multiple_of:
      message = `Number must be a multiple of ${issue.multipleOf}`;
      break;
    case ZodIssueCode.not_finite:
      message = "Number must be finite";
      break;
    default:
      message = _ctx.defaultError;
      util.assertNever(issue);
  }
  return { message };
};
var en_default = errorMap;

// node_modules/zod/v3/errors.js
var overrideErrorMap = en_default;
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}

// node_modules/zod/v3/helpers/parseUtil.js
var makeIssue = (params) => {
  const { data, path: path20, errorMaps, issueData } = params;
  const fullPath = [...path20, ...issueData.path || []];
  const fullIssue = {
    ...issueData,
    path: fullPath
  };
  if (issueData.message !== void 0) {
    return {
      ...issueData,
      path: fullPath,
      message: issueData.message
    };
  }
  let errorMessage = "";
  const maps = errorMaps.filter((m3) => !!m3).slice().reverse();
  for (const map of maps) {
    errorMessage = map(fullIssue, { data, defaultError: errorMessage }).message;
  }
  return {
    ...issueData,
    path: fullPath,
    message: errorMessage
  };
};
var EMPTY_PATH = [];
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x3) => !!x3)
  });
  ctx.common.issues.push(issue);
}
var ParseStatus = class _ParseStatus {
  constructor() {
    this.value = "valid";
  }
  dirty() {
    if (this.value === "valid")
      this.value = "dirty";
  }
  abort() {
    if (this.value !== "aborted")
      this.value = "aborted";
  }
  static mergeArray(status, results) {
    const arrayValue = [];
    for (const s3 of results) {
      if (s3.status === "aborted")
        return INVALID;
      if (s3.status === "dirty")
        status.dirty();
      arrayValue.push(s3.value);
    }
    return { status: status.value, value: arrayValue };
  }
  static async mergeObjectAsync(status, pairs) {
    const syncPairs = [];
    for (const pair of pairs) {
      const key = await pair.key;
      const value = await pair.value;
      syncPairs.push({
        key,
        value
      });
    }
    return _ParseStatus.mergeObjectSync(status, syncPairs);
  }
  static mergeObjectSync(status, pairs) {
    const finalObject = {};
    for (const pair of pairs) {
      const { key, value } = pair;
      if (key.status === "aborted")
        return INVALID;
      if (value.status === "aborted")
        return INVALID;
      if (key.status === "dirty")
        status.dirty();
      if (value.status === "dirty")
        status.dirty();
      if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
        finalObject[key.value] = value.value;
      }
    }
    return { status: status.value, value: finalObject };
  }
};
var INVALID = Object.freeze({
  status: "aborted"
});
var DIRTY = (value) => ({ status: "dirty", value });
var OK = (value) => ({ status: "valid", value });
var isAborted = (x3) => x3.status === "aborted";
var isDirty = (x3) => x3.status === "dirty";
var isValid = (x3) => x3.status === "valid";
var isAsync = (x3) => typeof Promise !== "undefined" && x3 instanceof Promise;

// node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
(function(errorUtil2) {
  errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
  errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
})(errorUtil || (errorUtil = {}));

// node_modules/zod/v3/types.js
var ParseInputLazyPath = class {
  constructor(parent, value, path20, key) {
    this._cachedPath = [];
    this.parent = parent;
    this.data = value;
    this._path = path20;
    this._key = key;
  }
  get path() {
    if (!this._cachedPath.length) {
      if (Array.isArray(this._key)) {
        this._cachedPath.push(...this._path, ...this._key);
      } else {
        this._cachedPath.push(...this._path, this._key);
      }
    }
    return this._cachedPath;
  }
};
var handleResult = (ctx, result) => {
  if (isValid(result)) {
    return { success: true, data: result.value };
  } else {
    if (!ctx.common.issues.length) {
      throw new Error("Validation failed but no issues detected.");
    }
    return {
      success: false,
      get error() {
        if (this._error)
          return this._error;
        const error = new ZodError(ctx.common.issues);
        this._error = error;
        return this._error;
      }
    };
  }
};
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
var ZodType = class {
  get description() {
    return this._def.description;
  }
  _getType(input) {
    return getParsedType(input.data);
  }
  _getOrReturnCtx(input, ctx) {
    return ctx || {
      common: input.parent.common,
      data: input.data,
      parsedType: getParsedType(input.data),
      schemaErrorMap: this._def.errorMap,
      path: input.path,
      parent: input.parent
    };
  }
  _processInputParams(input) {
    return {
      status: new ParseStatus(),
      ctx: {
        common: input.parent.common,
        data: input.data,
        parsedType: getParsedType(input.data),
        schemaErrorMap: this._def.errorMap,
        path: input.path,
        parent: input.parent
      }
    };
  }
  _parseSync(input) {
    const result = this._parse(input);
    if (isAsync(result)) {
      throw new Error("Synchronous parse encountered promise.");
    }
    return result;
  }
  _parseAsync(input) {
    const result = this._parse(input);
    return Promise.resolve(result);
  }
  parse(data, params) {
    const result = this.safeParse(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  safeParse(data, params) {
    const ctx = {
      common: {
        issues: [],
        async: params?.async ?? false,
        contextualErrorMap: params?.errorMap
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const result = this._parseSync({ data, path: ctx.path, parent: ctx });
    return handleResult(ctx, result);
  }
  "~validate"(data) {
    const ctx = {
      common: {
        issues: [],
        async: !!this["~standard"].async
      },
      path: [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    if (!this["~standard"].async) {
      try {
        const result = this._parseSync({ data, path: [], parent: ctx });
        return isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        };
      } catch (err) {
        if (err?.message?.toLowerCase()?.includes("encountered")) {
          this["~standard"].async = true;
        }
        ctx.common = {
          issues: [],
          async: true
        };
      }
    }
    return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
      value: result.value
    } : {
      issues: ctx.common.issues
    });
  }
  async parseAsync(data, params) {
    const result = await this.safeParseAsync(data, params);
    if (result.success)
      return result.data;
    throw result.error;
  }
  async safeParseAsync(data, params) {
    const ctx = {
      common: {
        issues: [],
        contextualErrorMap: params?.errorMap,
        async: true
      },
      path: params?.path || [],
      schemaErrorMap: this._def.errorMap,
      parent: null,
      data,
      parsedType: getParsedType(data)
    };
    const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
    const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
    return handleResult(ctx, result);
  }
  refine(check, message) {
    const getIssueProperties = (val) => {
      if (typeof message === "string" || typeof message === "undefined") {
        return { message };
      } else if (typeof message === "function") {
        return message(val);
      } else {
        return message;
      }
    };
    return this._refinement((val, ctx) => {
      const result = check(val);
      const setError = () => ctx.addIssue({
        code: ZodIssueCode.custom,
        ...getIssueProperties(val)
      });
      if (typeof Promise !== "undefined" && result instanceof Promise) {
        return result.then((data) => {
          if (!data) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      if (!result) {
        setError();
        return false;
      } else {
        return true;
      }
    });
  }
  refinement(check, refinementData) {
    return this._refinement((val, ctx) => {
      if (!check(val)) {
        ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
        return false;
      } else {
        return true;
      }
    });
  }
  _refinement(refinement) {
    return new ZodEffects({
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "refinement", refinement }
    });
  }
  superRefine(refinement) {
    return this._refinement(refinement);
  }
  constructor(def) {
    this.spa = this.safeParseAsync;
    this._def = def;
    this.parse = this.parse.bind(this);
    this.safeParse = this.safeParse.bind(this);
    this.parseAsync = this.parseAsync.bind(this);
    this.safeParseAsync = this.safeParseAsync.bind(this);
    this.spa = this.spa.bind(this);
    this.refine = this.refine.bind(this);
    this.refinement = this.refinement.bind(this);
    this.superRefine = this.superRefine.bind(this);
    this.optional = this.optional.bind(this);
    this.nullable = this.nullable.bind(this);
    this.nullish = this.nullish.bind(this);
    this.array = this.array.bind(this);
    this.promise = this.promise.bind(this);
    this.or = this.or.bind(this);
    this.and = this.and.bind(this);
    this.transform = this.transform.bind(this);
    this.brand = this.brand.bind(this);
    this.default = this.default.bind(this);
    this.catch = this.catch.bind(this);
    this.describe = this.describe.bind(this);
    this.pipe = this.pipe.bind(this);
    this.readonly = this.readonly.bind(this);
    this.isNullable = this.isNullable.bind(this);
    this.isOptional = this.isOptional.bind(this);
    this["~standard"] = {
      version: 1,
      vendor: "zod",
      validate: (data) => this["~validate"](data)
    };
  }
  optional() {
    return ZodOptional.create(this, this._def);
  }
  nullable() {
    return ZodNullable.create(this, this._def);
  }
  nullish() {
    return this.nullable().optional();
  }
  array() {
    return ZodArray.create(this);
  }
  promise() {
    return ZodPromise.create(this, this._def);
  }
  or(option) {
    return ZodUnion.create([this, option], this._def);
  }
  and(incoming) {
    return ZodIntersection.create(this, incoming, this._def);
  }
  transform(transform) {
    return new ZodEffects({
      ...processCreateParams(this._def),
      schema: this,
      typeName: ZodFirstPartyTypeKind.ZodEffects,
      effect: { type: "transform", transform }
    });
  }
  default(def) {
    const defaultValueFunc = typeof def === "function" ? def : () => def;
    return new ZodDefault({
      ...processCreateParams(this._def),
      innerType: this,
      defaultValue: defaultValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodDefault
    });
  }
  brand() {
    return new ZodBranded({
      typeName: ZodFirstPartyTypeKind.ZodBranded,
      type: this,
      ...processCreateParams(this._def)
    });
  }
  catch(def) {
    const catchValueFunc = typeof def === "function" ? def : () => def;
    return new ZodCatch({
      ...processCreateParams(this._def),
      innerType: this,
      catchValue: catchValueFunc,
      typeName: ZodFirstPartyTypeKind.ZodCatch
    });
  }
  describe(description) {
    const This = this.constructor;
    return new This({
      ...this._def,
      description
    });
  }
  pipe(target) {
    return ZodPipeline.create(this, target);
  }
  readonly() {
    return ZodReadonly.create(this);
  }
  isOptional() {
    return this.safeParse(void 0).success;
  }
  isNullable() {
    return this.safeParse(null).success;
  }
};
var cuidRegex = /^c[^\s-]{8,}$/i;
var cuid2Regex = /^[0-9a-z]+$/;
var ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
var uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
var nanoidRegex = /^[a-z0-9_-]{21}$/i;
var jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
var durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
var emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
var _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
var emojiRegex;
var ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
var ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
var ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
var ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
var base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
var base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
var dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
var dateRegex = new RegExp(`^${dateRegexSource}$`);
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
var ZodString = class _ZodString extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = String(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.string) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.string,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.length < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.length > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "string",
            inclusive: true,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "length") {
        const tooBig = input.data.length > check.value;
        const tooSmall = input.data.length < check.value;
        if (tooBig || tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          if (tooBig) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          } else if (tooSmall) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: check.value,
              type: "string",
              inclusive: true,
              exact: true,
              message: check.message
            });
          }
          status.dirty();
        }
      } else if (check.kind === "email") {
        if (!emailRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "email",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "emoji") {
        if (!emojiRegex) {
          emojiRegex = new RegExp(_emojiRegex, "u");
        }
        if (!emojiRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "emoji",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "uuid") {
        if (!uuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "uuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "nanoid") {
        if (!nanoidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "nanoid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid") {
        if (!cuidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cuid2") {
        if (!cuid2Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cuid2",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ulid") {
        if (!ulidRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ulid",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "url") {
        try {
          new URL(input.data);
        } catch {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "regex") {
        check.regex.lastIndex = 0;
        const testResult = check.regex.test(input.data);
        if (!testResult) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "regex",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "trim") {
        input.data = input.data.trim();
      } else if (check.kind === "includes") {
        if (!input.data.includes(check.value, check.position)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { includes: check.value, position: check.position },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "toLowerCase") {
        input.data = input.data.toLowerCase();
      } else if (check.kind === "toUpperCase") {
        input.data = input.data.toUpperCase();
      } else if (check.kind === "startsWith") {
        if (!input.data.startsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { startsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "endsWith") {
        if (!input.data.endsWith(check.value)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: { endsWith: check.value },
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "datetime") {
        const regex = datetimeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "datetime",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "date") {
        const regex = dateRegex;
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "date",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "time") {
        const regex = timeRegex(check);
        if (!regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_string,
            validation: "time",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "duration") {
        if (!durationRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "duration",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "ip") {
        if (!isValidIP(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "ip",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "jwt") {
        if (!isValidJWT(input.data, check.alg)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "jwt",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "cidr") {
        if (!isValidCidr(input.data, check.version)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "cidr",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64") {
        if (!base64Regex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "base64url") {
        if (!base64urlRegex.test(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            validation: "base64url",
            code: ZodIssueCode.invalid_string,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _regex(regex, validation, message) {
    return this.refinement((data) => regex.test(data), {
      validation,
      code: ZodIssueCode.invalid_string,
      ...errorUtil.errToObj(message)
    });
  }
  _addCheck(check) {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  email(message) {
    return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
  }
  url(message) {
    return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
  }
  emoji(message) {
    return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
  }
  uuid(message) {
    return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
  }
  nanoid(message) {
    return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
  }
  cuid(message) {
    return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
  }
  cuid2(message) {
    return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
  }
  ulid(message) {
    return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
  }
  base64(message) {
    return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
  }
  base64url(message) {
    return this._addCheck({
      kind: "base64url",
      ...errorUtil.errToObj(message)
    });
  }
  jwt(options) {
    return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
  }
  ip(options) {
    return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
  }
  cidr(options) {
    return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
  }
  datetime(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "datetime",
        precision: null,
        offset: false,
        local: false,
        message: options
      });
    }
    return this._addCheck({
      kind: "datetime",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      offset: options?.offset ?? false,
      local: options?.local ?? false,
      ...errorUtil.errToObj(options?.message)
    });
  }
  date(message) {
    return this._addCheck({ kind: "date", message });
  }
  time(options) {
    if (typeof options === "string") {
      return this._addCheck({
        kind: "time",
        precision: null,
        message: options
      });
    }
    return this._addCheck({
      kind: "time",
      precision: typeof options?.precision === "undefined" ? null : options?.precision,
      ...errorUtil.errToObj(options?.message)
    });
  }
  duration(message) {
    return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
  }
  regex(regex, message) {
    return this._addCheck({
      kind: "regex",
      regex,
      ...errorUtil.errToObj(message)
    });
  }
  includes(value, options) {
    return this._addCheck({
      kind: "includes",
      value,
      position: options?.position,
      ...errorUtil.errToObj(options?.message)
    });
  }
  startsWith(value, message) {
    return this._addCheck({
      kind: "startsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  endsWith(value, message) {
    return this._addCheck({
      kind: "endsWith",
      value,
      ...errorUtil.errToObj(message)
    });
  }
  min(minLength, message) {
    return this._addCheck({
      kind: "min",
      value: minLength,
      ...errorUtil.errToObj(message)
    });
  }
  max(maxLength, message) {
    return this._addCheck({
      kind: "max",
      value: maxLength,
      ...errorUtil.errToObj(message)
    });
  }
  length(len, message) {
    return this._addCheck({
      kind: "length",
      value: len,
      ...errorUtil.errToObj(message)
    });
  }
  /**
   * Equivalent to `.min(1)`
   */
  nonempty(message) {
    return this.min(1, errorUtil.errToObj(message));
  }
  trim() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "trim" }]
    });
  }
  toLowerCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toLowerCase" }]
    });
  }
  toUpperCase() {
    return new _ZodString({
      ...this._def,
      checks: [...this._def.checks, { kind: "toUpperCase" }]
    });
  }
  get isDatetime() {
    return !!this._def.checks.find((ch) => ch.kind === "datetime");
  }
  get isDate() {
    return !!this._def.checks.find((ch) => ch.kind === "date");
  }
  get isTime() {
    return !!this._def.checks.find((ch) => ch.kind === "time");
  }
  get isDuration() {
    return !!this._def.checks.find((ch) => ch.kind === "duration");
  }
  get isEmail() {
    return !!this._def.checks.find((ch) => ch.kind === "email");
  }
  get isURL() {
    return !!this._def.checks.find((ch) => ch.kind === "url");
  }
  get isEmoji() {
    return !!this._def.checks.find((ch) => ch.kind === "emoji");
  }
  get isUUID() {
    return !!this._def.checks.find((ch) => ch.kind === "uuid");
  }
  get isNANOID() {
    return !!this._def.checks.find((ch) => ch.kind === "nanoid");
  }
  get isCUID() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid");
  }
  get isCUID2() {
    return !!this._def.checks.find((ch) => ch.kind === "cuid2");
  }
  get isULID() {
    return !!this._def.checks.find((ch) => ch.kind === "ulid");
  }
  get isIP() {
    return !!this._def.checks.find((ch) => ch.kind === "ip");
  }
  get isCIDR() {
    return !!this._def.checks.find((ch) => ch.kind === "cidr");
  }
  get isBase64() {
    return !!this._def.checks.find((ch) => ch.kind === "base64");
  }
  get isBase64url() {
    return !!this._def.checks.find((ch) => ch.kind === "base64url");
  }
  get minLength() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxLength() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodString.create = (params) => {
  return new ZodString({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodString,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
var ZodNumber = class _ZodNumber extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
    this.step = this.multipleOf;
  }
  _parse(input) {
    if (this._def.coerce) {
      input.data = Number(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.number) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.number,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "int") {
        if (!util.isInteger(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: "integer",
            received: "float",
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: check.value,
            type: "number",
            inclusive: check.inclusive,
            exact: false,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (floatSafeRemainder(input.data, check.value) !== 0) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "finite") {
        if (!Number.isFinite(input.data)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_finite,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodNumber({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodNumber({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  int(message) {
    return this._addCheck({
      kind: "int",
      message: errorUtil.toString(message)
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: 0,
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  finite(message) {
    return this._addCheck({
      kind: "finite",
      message: errorUtil.toString(message)
    });
  }
  safe(message) {
    return this._addCheck({
      kind: "min",
      inclusive: true,
      value: Number.MIN_SAFE_INTEGER,
      message: errorUtil.toString(message)
    })._addCheck({
      kind: "max",
      inclusive: true,
      value: Number.MAX_SAFE_INTEGER,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
  get isInt() {
    return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
  }
  get isFinite() {
    let max = null;
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
        return true;
      } else if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      } else if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max);
  }
};
ZodNumber.create = (params) => {
  return new ZodNumber({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodNumber,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodBigInt = class _ZodBigInt extends ZodType {
  constructor() {
    super(...arguments);
    this.min = this.gte;
    this.max = this.lte;
  }
  _parse(input) {
    if (this._def.coerce) {
      try {
        input.data = BigInt(input.data);
      } catch {
        return this._getInvalidInput(input);
      }
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.bigint) {
      return this._getInvalidInput(input);
    }
    let ctx = void 0;
    const status = new ParseStatus();
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
        if (tooSmall) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            type: "bigint",
            minimum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
        if (tooBig) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            type: "bigint",
            maximum: check.value,
            inclusive: check.inclusive,
            message: check.message
          });
          status.dirty();
        }
      } else if (check.kind === "multipleOf") {
        if (input.data % check.value !== BigInt(0)) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.not_multiple_of,
            multipleOf: check.value,
            message: check.message
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return { status: status.value, value: input.data };
  }
  _getInvalidInput(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.bigint,
      received: ctx.parsedType
    });
    return INVALID;
  }
  gte(value, message) {
    return this.setLimit("min", value, true, errorUtil.toString(message));
  }
  gt(value, message) {
    return this.setLimit("min", value, false, errorUtil.toString(message));
  }
  lte(value, message) {
    return this.setLimit("max", value, true, errorUtil.toString(message));
  }
  lt(value, message) {
    return this.setLimit("max", value, false, errorUtil.toString(message));
  }
  setLimit(kind, value, inclusive, message) {
    return new _ZodBigInt({
      ...this._def,
      checks: [
        ...this._def.checks,
        {
          kind,
          value,
          inclusive,
          message: errorUtil.toString(message)
        }
      ]
    });
  }
  _addCheck(check) {
    return new _ZodBigInt({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  positive(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  negative(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: false,
      message: errorUtil.toString(message)
    });
  }
  nonpositive(message) {
    return this._addCheck({
      kind: "max",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  nonnegative(message) {
    return this._addCheck({
      kind: "min",
      value: BigInt(0),
      inclusive: true,
      message: errorUtil.toString(message)
    });
  }
  multipleOf(value, message) {
    return this._addCheck({
      kind: "multipleOf",
      value,
      message: errorUtil.toString(message)
    });
  }
  get minValue() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min;
  }
  get maxValue() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max;
  }
};
ZodBigInt.create = (params) => {
  return new ZodBigInt({
    checks: [],
    typeName: ZodFirstPartyTypeKind.ZodBigInt,
    coerce: params?.coerce ?? false,
    ...processCreateParams(params)
  });
};
var ZodBoolean = class extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = Boolean(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.boolean) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.boolean,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodBoolean.create = (params) => {
  return new ZodBoolean({
    typeName: ZodFirstPartyTypeKind.ZodBoolean,
    coerce: params?.coerce || false,
    ...processCreateParams(params)
  });
};
var ZodDate = class _ZodDate extends ZodType {
  _parse(input) {
    if (this._def.coerce) {
      input.data = new Date(input.data);
    }
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.date) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.date,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    if (Number.isNaN(input.data.getTime())) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_date
      });
      return INVALID;
    }
    const status = new ParseStatus();
    let ctx = void 0;
    for (const check of this._def.checks) {
      if (check.kind === "min") {
        if (input.data.getTime() < check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            message: check.message,
            inclusive: true,
            exact: false,
            minimum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else if (check.kind === "max") {
        if (input.data.getTime() > check.value) {
          ctx = this._getOrReturnCtx(input, ctx);
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            message: check.message,
            inclusive: true,
            exact: false,
            maximum: check.value,
            type: "date"
          });
          status.dirty();
        }
      } else {
        util.assertNever(check);
      }
    }
    return {
      status: status.value,
      value: new Date(input.data.getTime())
    };
  }
  _addCheck(check) {
    return new _ZodDate({
      ...this._def,
      checks: [...this._def.checks, check]
    });
  }
  min(minDate, message) {
    return this._addCheck({
      kind: "min",
      value: minDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  max(maxDate, message) {
    return this._addCheck({
      kind: "max",
      value: maxDate.getTime(),
      message: errorUtil.toString(message)
    });
  }
  get minDate() {
    let min = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "min") {
        if (min === null || ch.value > min)
          min = ch.value;
      }
    }
    return min != null ? new Date(min) : null;
  }
  get maxDate() {
    let max = null;
    for (const ch of this._def.checks) {
      if (ch.kind === "max") {
        if (max === null || ch.value < max)
          max = ch.value;
      }
    }
    return max != null ? new Date(max) : null;
  }
};
ZodDate.create = (params) => {
  return new ZodDate({
    checks: [],
    coerce: params?.coerce || false,
    typeName: ZodFirstPartyTypeKind.ZodDate,
    ...processCreateParams(params)
  });
};
var ZodSymbol = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.symbol) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.symbol,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodSymbol.create = (params) => {
  return new ZodSymbol({
    typeName: ZodFirstPartyTypeKind.ZodSymbol,
    ...processCreateParams(params)
  });
};
var ZodUndefined = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.undefined,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodUndefined.create = (params) => {
  return new ZodUndefined({
    typeName: ZodFirstPartyTypeKind.ZodUndefined,
    ...processCreateParams(params)
  });
};
var ZodNull = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.null) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.null,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodNull.create = (params) => {
  return new ZodNull({
    typeName: ZodFirstPartyTypeKind.ZodNull,
    ...processCreateParams(params)
  });
};
var ZodAny = class extends ZodType {
  constructor() {
    super(...arguments);
    this._any = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodAny.create = (params) => {
  return new ZodAny({
    typeName: ZodFirstPartyTypeKind.ZodAny,
    ...processCreateParams(params)
  });
};
var ZodUnknown = class extends ZodType {
  constructor() {
    super(...arguments);
    this._unknown = true;
  }
  _parse(input) {
    return OK(input.data);
  }
};
ZodUnknown.create = (params) => {
  return new ZodUnknown({
    typeName: ZodFirstPartyTypeKind.ZodUnknown,
    ...processCreateParams(params)
  });
};
var ZodNever = class extends ZodType {
  _parse(input) {
    const ctx = this._getOrReturnCtx(input);
    addIssueToContext(ctx, {
      code: ZodIssueCode.invalid_type,
      expected: ZodParsedType.never,
      received: ctx.parsedType
    });
    return INVALID;
  }
};
ZodNever.create = (params) => {
  return new ZodNever({
    typeName: ZodFirstPartyTypeKind.ZodNever,
    ...processCreateParams(params)
  });
};
var ZodVoid = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.undefined) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.void,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return OK(input.data);
  }
};
ZodVoid.create = (params) => {
  return new ZodVoid({
    typeName: ZodFirstPartyTypeKind.ZodVoid,
    ...processCreateParams(params)
  });
};
var ZodArray = class _ZodArray extends ZodType {
  _parse(input) {
    const { ctx, status } = this._processInputParams(input);
    const def = this._def;
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (def.exactLength !== null) {
      const tooBig = ctx.data.length > def.exactLength.value;
      const tooSmall = ctx.data.length < def.exactLength.value;
      if (tooBig || tooSmall) {
        addIssueToContext(ctx, {
          code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
          minimum: tooSmall ? def.exactLength.value : void 0,
          maximum: tooBig ? def.exactLength.value : void 0,
          type: "array",
          inclusive: true,
          exact: true,
          message: def.exactLength.message
        });
        status.dirty();
      }
    }
    if (def.minLength !== null) {
      if (ctx.data.length < def.minLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.minLength.message
        });
        status.dirty();
      }
    }
    if (def.maxLength !== null) {
      if (ctx.data.length > def.maxLength.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxLength.value,
          type: "array",
          inclusive: true,
          exact: false,
          message: def.maxLength.message
        });
        status.dirty();
      }
    }
    if (ctx.common.async) {
      return Promise.all([...ctx.data].map((item, i3) => {
        return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i3));
      })).then((result2) => {
        return ParseStatus.mergeArray(status, result2);
      });
    }
    const result = [...ctx.data].map((item, i3) => {
      return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i3));
    });
    return ParseStatus.mergeArray(status, result);
  }
  get element() {
    return this._def.type;
  }
  min(minLength, message) {
    return new _ZodArray({
      ...this._def,
      minLength: { value: minLength, message: errorUtil.toString(message) }
    });
  }
  max(maxLength, message) {
    return new _ZodArray({
      ...this._def,
      maxLength: { value: maxLength, message: errorUtil.toString(message) }
    });
  }
  length(len, message) {
    return new _ZodArray({
      ...this._def,
      exactLength: { value: len, message: errorUtil.toString(message) }
    });
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodArray.create = (schema, params) => {
  return new ZodArray({
    type: schema,
    minLength: null,
    maxLength: null,
    exactLength: null,
    typeName: ZodFirstPartyTypeKind.ZodArray,
    ...processCreateParams(params)
  });
};
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
var ZodObject = class _ZodObject extends ZodType {
  constructor() {
    super(...arguments);
    this._cached = null;
    this.nonstrict = this.passthrough;
    this.augment = this.extend;
  }
  _getCached() {
    if (this._cached !== null)
      return this._cached;
    const shape = this._def.shape();
    const keys = util.objectKeys(shape);
    this._cached = { shape, keys };
    return this._cached;
  }
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.object) {
      const ctx2 = this._getOrReturnCtx(input);
      addIssueToContext(ctx2, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx2.parsedType
      });
      return INVALID;
    }
    const { status, ctx } = this._processInputParams(input);
    const { shape, keys: shapeKeys } = this._getCached();
    const extraKeys = [];
    if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
      for (const key in ctx.data) {
        if (!shapeKeys.includes(key)) {
          extraKeys.push(key);
        }
      }
    }
    const pairs = [];
    for (const key of shapeKeys) {
      const keyValidator = shape[key];
      const value = ctx.data[key];
      pairs.push({
        key: { status: "valid", value: key },
        value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (this._def.catchall instanceof ZodNever) {
      const unknownKeys = this._def.unknownKeys;
      if (unknownKeys === "passthrough") {
        for (const key of extraKeys) {
          pairs.push({
            key: { status: "valid", value: key },
            value: { status: "valid", value: ctx.data[key] }
          });
        }
      } else if (unknownKeys === "strict") {
        if (extraKeys.length > 0) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.unrecognized_keys,
            keys: extraKeys
          });
          status.dirty();
        }
      } else if (unknownKeys === "strip") {
      } else {
        throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
      }
    } else {
      const catchall = this._def.catchall;
      for (const key of extraKeys) {
        const value = ctx.data[key];
        pairs.push({
          key: { status: "valid", value: key },
          value: catchall._parse(
            new ParseInputLazyPath(ctx, value, ctx.path, key)
            //, ctx.child(key), value, getParsedType(value)
          ),
          alwaysSet: key in ctx.data
        });
      }
    }
    if (ctx.common.async) {
      return Promise.resolve().then(async () => {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value,
            alwaysSet: pair.alwaysSet
          });
        }
        return syncPairs;
      }).then((syncPairs) => {
        return ParseStatus.mergeObjectSync(status, syncPairs);
      });
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get shape() {
    return this._def.shape();
  }
  strict(message) {
    errorUtil.errToObj;
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strict",
      ...message !== void 0 ? {
        errorMap: (issue, ctx) => {
          const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
          if (issue.code === "unrecognized_keys")
            return {
              message: errorUtil.errToObj(message).message ?? defaultError
            };
          return {
            message: defaultError
          };
        }
      } : {}
    });
  }
  strip() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "strip"
    });
  }
  passthrough() {
    return new _ZodObject({
      ...this._def,
      unknownKeys: "passthrough"
    });
  }
  // const AugmentFactory =
  //   <Def extends ZodObjectDef>(def: Def) =>
  //   <Augmentation extends ZodRawShape>(
  //     augmentation: Augmentation
  //   ): ZodObject<
  //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
  //     Def["unknownKeys"],
  //     Def["catchall"]
  //   > => {
  //     return new ZodObject({
  //       ...def,
  //       shape: () => ({
  //         ...def.shape(),
  //         ...augmentation,
  //       }),
  //     }) as any;
  //   };
  extend(augmentation) {
    return new _ZodObject({
      ...this._def,
      shape: () => ({
        ...this._def.shape(),
        ...augmentation
      })
    });
  }
  /**
   * Prior to zod@1.0.12 there was a bug in the
   * inferred type of merged objects. Please
   * upgrade if you are experiencing issues.
   */
  merge(merging) {
    const merged = new _ZodObject({
      unknownKeys: merging._def.unknownKeys,
      catchall: merging._def.catchall,
      shape: () => ({
        ...this._def.shape(),
        ...merging._def.shape()
      }),
      typeName: ZodFirstPartyTypeKind.ZodObject
    });
    return merged;
  }
  // merge<
  //   Incoming extends AnyZodObject,
  //   Augmentation extends Incoming["shape"],
  //   NewOutput extends {
  //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
  //       ? Augmentation[k]["_output"]
  //       : k extends keyof Output
  //       ? Output[k]
  //       : never;
  //   },
  //   NewInput extends {
  //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
  //       ? Augmentation[k]["_input"]
  //       : k extends keyof Input
  //       ? Input[k]
  //       : never;
  //   }
  // >(
  //   merging: Incoming
  // ): ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"],
  //   NewOutput,
  //   NewInput
  // > {
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  setKey(key, schema) {
    return this.augment({ [key]: schema });
  }
  // merge<Incoming extends AnyZodObject>(
  //   merging: Incoming
  // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
  // ZodObject<
  //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
  //   Incoming["_def"]["unknownKeys"],
  //   Incoming["_def"]["catchall"]
  // > {
  //   // const mergedShape = objectUtil.mergeShapes(
  //   //   this._def.shape(),
  //   //   merging._def.shape()
  //   // );
  //   const merged: any = new ZodObject({
  //     unknownKeys: merging._def.unknownKeys,
  //     catchall: merging._def.catchall,
  //     shape: () =>
  //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
  //     typeName: ZodFirstPartyTypeKind.ZodObject,
  //   }) as any;
  //   return merged;
  // }
  catchall(index) {
    return new _ZodObject({
      ...this._def,
      catchall: index
    });
  }
  pick(mask) {
    const shape = {};
    for (const key of util.objectKeys(mask)) {
      if (mask[key] && this.shape[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  omit(mask) {
    const shape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (!mask[key]) {
        shape[key] = this.shape[key];
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => shape
    });
  }
  /**
   * @deprecated
   */
  deepPartial() {
    return deepPartialify(this);
  }
  partial(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      const fieldSchema = this.shape[key];
      if (mask && !mask[key]) {
        newShape[key] = fieldSchema;
      } else {
        newShape[key] = fieldSchema.optional();
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  required(mask) {
    const newShape = {};
    for (const key of util.objectKeys(this.shape)) {
      if (mask && !mask[key]) {
        newShape[key] = this.shape[key];
      } else {
        const fieldSchema = this.shape[key];
        let newField = fieldSchema;
        while (newField instanceof ZodOptional) {
          newField = newField._def.innerType;
        }
        newShape[key] = newField;
      }
    }
    return new _ZodObject({
      ...this._def,
      shape: () => newShape
    });
  }
  keyof() {
    return createZodEnum(util.objectKeys(this.shape));
  }
};
ZodObject.create = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.strictCreate = (shape, params) => {
  return new ZodObject({
    shape: () => shape,
    unknownKeys: "strict",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
ZodObject.lazycreate = (shape, params) => {
  return new ZodObject({
    shape,
    unknownKeys: "strip",
    catchall: ZodNever.create(),
    typeName: ZodFirstPartyTypeKind.ZodObject,
    ...processCreateParams(params)
  });
};
var ZodUnion = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const options = this._def.options;
    function handleResults(results) {
      for (const result of results) {
        if (result.result.status === "valid") {
          return result.result;
        }
      }
      for (const result of results) {
        if (result.result.status === "dirty") {
          ctx.common.issues.push(...result.ctx.common.issues);
          return result.result;
        }
      }
      const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return Promise.all(options.map(async (option) => {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        return {
          result: await option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: childCtx
          }),
          ctx: childCtx
        };
      })).then(handleResults);
    } else {
      let dirty = void 0;
      const issues = [];
      for (const option of options) {
        const childCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          },
          parent: null
        };
        const result = option._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: childCtx
        });
        if (result.status === "valid") {
          return result;
        } else if (result.status === "dirty" && !dirty) {
          dirty = { result, ctx: childCtx };
        }
        if (childCtx.common.issues.length) {
          issues.push(childCtx.common.issues);
        }
      }
      if (dirty) {
        ctx.common.issues.push(...dirty.ctx.common.issues);
        return dirty.result;
      }
      const unionErrors = issues.map((issues2) => new ZodError(issues2));
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union,
        unionErrors
      });
      return INVALID;
    }
  }
  get options() {
    return this._def.options;
  }
};
ZodUnion.create = (types, params) => {
  return new ZodUnion({
    options: types,
    typeName: ZodFirstPartyTypeKind.ZodUnion,
    ...processCreateParams(params)
  });
};
var getDiscriminator = (type) => {
  if (type instanceof ZodLazy) {
    return getDiscriminator(type.schema);
  } else if (type instanceof ZodEffects) {
    return getDiscriminator(type.innerType());
  } else if (type instanceof ZodLiteral) {
    return [type.value];
  } else if (type instanceof ZodEnum) {
    return type.options;
  } else if (type instanceof ZodNativeEnum) {
    return util.objectValues(type.enum);
  } else if (type instanceof ZodDefault) {
    return getDiscriminator(type._def.innerType);
  } else if (type instanceof ZodUndefined) {
    return [void 0];
  } else if (type instanceof ZodNull) {
    return [null];
  } else if (type instanceof ZodOptional) {
    return [void 0, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodNullable) {
    return [null, ...getDiscriminator(type.unwrap())];
  } else if (type instanceof ZodBranded) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodReadonly) {
    return getDiscriminator(type.unwrap());
  } else if (type instanceof ZodCatch) {
    return getDiscriminator(type._def.innerType);
  } else {
    return [];
  }
};
var ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const discriminator = this.discriminator;
    const discriminatorValue = ctx.data[discriminator];
    const option = this.optionsMap.get(discriminatorValue);
    if (!option) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_union_discriminator,
        options: Array.from(this.optionsMap.keys()),
        path: [discriminator]
      });
      return INVALID;
    }
    if (ctx.common.async) {
      return option._parseAsync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    } else {
      return option._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
    }
  }
  get discriminator() {
    return this._def.discriminator;
  }
  get options() {
    return this._def.options;
  }
  get optionsMap() {
    return this._def.optionsMap;
  }
  /**
   * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
   * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
   * have a different value for each object in the union.
   * @param discriminator the name of the discriminator property
   * @param types an array of object schemas
   * @param params
   */
  static create(discriminator, options, params) {
    const optionsMap = /* @__PURE__ */ new Map();
    for (const type of options) {
      const discriminatorValues = getDiscriminator(type.shape[discriminator]);
      if (!discriminatorValues.length) {
        throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
      }
      for (const value of discriminatorValues) {
        if (optionsMap.has(value)) {
          throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
        }
        optionsMap.set(value, type);
      }
    }
    return new _ZodDiscriminatedUnion({
      typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
      discriminator,
      options,
      optionsMap,
      ...processCreateParams(params)
    });
  }
};
function mergeValues(a3, b2) {
  const aType = getParsedType(a3);
  const bType = getParsedType(b2);
  if (a3 === b2) {
    return { valid: true, data: a3 };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b2);
    const sharedKeys = util.objectKeys(a3).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a3, ...b2 };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a3[key], b2[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a3.length !== b2.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a3.length; index++) {
      const itemA = a3[index];
      const itemB = b2[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a3 === +b2) {
    return { valid: true, data: a3 };
  } else {
    return { valid: false };
  }
}
var ZodIntersection = class extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const handleParsed = (parsedLeft, parsedRight) => {
      if (isAborted(parsedLeft) || isAborted(parsedRight)) {
        return INVALID;
      }
      const merged = mergeValues(parsedLeft.value, parsedRight.value);
      if (!merged.valid) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_intersection_types
        });
        return INVALID;
      }
      if (isDirty(parsedLeft) || isDirty(parsedRight)) {
        status.dirty();
      }
      return { status: status.value, value: merged.data };
    };
    if (ctx.common.async) {
      return Promise.all([
        this._def.left._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        }),
        this._def.right._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        })
      ]).then(([left, right]) => handleParsed(left, right));
    } else {
      return handleParsed(this._def.left._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }), this._def.right._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      }));
    }
  }
};
ZodIntersection.create = (left, right, params) => {
  return new ZodIntersection({
    left,
    right,
    typeName: ZodFirstPartyTypeKind.ZodIntersection,
    ...processCreateParams(params)
  });
};
var ZodTuple = class _ZodTuple extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.array) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.array,
        received: ctx.parsedType
      });
      return INVALID;
    }
    if (ctx.data.length < this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_small,
        minimum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      return INVALID;
    }
    const rest = this._def.rest;
    if (!rest && ctx.data.length > this._def.items.length) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.too_big,
        maximum: this._def.items.length,
        inclusive: true,
        exact: false,
        type: "array"
      });
      status.dirty();
    }
    const items = [...ctx.data].map((item, itemIndex) => {
      const schema = this._def.items[itemIndex] || this._def.rest;
      if (!schema)
        return null;
      return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
    }).filter((x3) => !!x3);
    if (ctx.common.async) {
      return Promise.all(items).then((results) => {
        return ParseStatus.mergeArray(status, results);
      });
    } else {
      return ParseStatus.mergeArray(status, items);
    }
  }
  get items() {
    return this._def.items;
  }
  rest(rest) {
    return new _ZodTuple({
      ...this._def,
      rest
    });
  }
};
ZodTuple.create = (schemas, params) => {
  if (!Array.isArray(schemas)) {
    throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
  }
  return new ZodTuple({
    items: schemas,
    typeName: ZodFirstPartyTypeKind.ZodTuple,
    rest: null,
    ...processCreateParams(params)
  });
};
var ZodRecord = class _ZodRecord extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.object) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.object,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const pairs = [];
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    for (const key in ctx.data) {
      pairs.push({
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
        value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
        alwaysSet: key in ctx.data
      });
    }
    if (ctx.common.async) {
      return ParseStatus.mergeObjectAsync(status, pairs);
    } else {
      return ParseStatus.mergeObjectSync(status, pairs);
    }
  }
  get element() {
    return this._def.valueType;
  }
  static create(first, second, third) {
    if (second instanceof ZodType) {
      return new _ZodRecord({
        keyType: first,
        valueType: second,
        typeName: ZodFirstPartyTypeKind.ZodRecord,
        ...processCreateParams(third)
      });
    }
    return new _ZodRecord({
      keyType: ZodString.create(),
      valueType: first,
      typeName: ZodFirstPartyTypeKind.ZodRecord,
      ...processCreateParams(second)
    });
  }
};
var ZodMap = class extends ZodType {
  get keySchema() {
    return this._def.keyType;
  }
  get valueSchema() {
    return this._def.valueType;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.map) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.map,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const keyType = this._def.keyType;
    const valueType = this._def.valueType;
    const pairs = [...ctx.data.entries()].map(([key, value], index) => {
      return {
        key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
        value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
      };
    });
    if (ctx.common.async) {
      const finalMap = /* @__PURE__ */ new Map();
      return Promise.resolve().then(async () => {
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          if (key.status === "aborted" || value.status === "aborted") {
            return INVALID;
          }
          if (key.status === "dirty" || value.status === "dirty") {
            status.dirty();
          }
          finalMap.set(key.value, value.value);
        }
        return { status: status.value, value: finalMap };
      });
    } else {
      const finalMap = /* @__PURE__ */ new Map();
      for (const pair of pairs) {
        const key = pair.key;
        const value = pair.value;
        if (key.status === "aborted" || value.status === "aborted") {
          return INVALID;
        }
        if (key.status === "dirty" || value.status === "dirty") {
          status.dirty();
        }
        finalMap.set(key.value, value.value);
      }
      return { status: status.value, value: finalMap };
    }
  }
};
ZodMap.create = (keyType, valueType, params) => {
  return new ZodMap({
    valueType,
    keyType,
    typeName: ZodFirstPartyTypeKind.ZodMap,
    ...processCreateParams(params)
  });
};
var ZodSet = class _ZodSet extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.set) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.set,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const def = this._def;
    if (def.minSize !== null) {
      if (ctx.data.size < def.minSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_small,
          minimum: def.minSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.minSize.message
        });
        status.dirty();
      }
    }
    if (def.maxSize !== null) {
      if (ctx.data.size > def.maxSize.value) {
        addIssueToContext(ctx, {
          code: ZodIssueCode.too_big,
          maximum: def.maxSize.value,
          type: "set",
          inclusive: true,
          exact: false,
          message: def.maxSize.message
        });
        status.dirty();
      }
    }
    const valueType = this._def.valueType;
    function finalizeSet(elements2) {
      const parsedSet = /* @__PURE__ */ new Set();
      for (const element of elements2) {
        if (element.status === "aborted")
          return INVALID;
        if (element.status === "dirty")
          status.dirty();
        parsedSet.add(element.value);
      }
      return { status: status.value, value: parsedSet };
    }
    const elements = [...ctx.data.values()].map((item, i3) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i3)));
    if (ctx.common.async) {
      return Promise.all(elements).then((elements2) => finalizeSet(elements2));
    } else {
      return finalizeSet(elements);
    }
  }
  min(minSize, message) {
    return new _ZodSet({
      ...this._def,
      minSize: { value: minSize, message: errorUtil.toString(message) }
    });
  }
  max(maxSize, message) {
    return new _ZodSet({
      ...this._def,
      maxSize: { value: maxSize, message: errorUtil.toString(message) }
    });
  }
  size(size, message) {
    return this.min(size, message).max(size, message);
  }
  nonempty(message) {
    return this.min(1, message);
  }
};
ZodSet.create = (valueType, params) => {
  return new ZodSet({
    valueType,
    minSize: null,
    maxSize: null,
    typeName: ZodFirstPartyTypeKind.ZodSet,
    ...processCreateParams(params)
  });
};
var ZodFunction = class _ZodFunction extends ZodType {
  constructor() {
    super(...arguments);
    this.validate = this.implement;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.function) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.function,
        received: ctx.parsedType
      });
      return INVALID;
    }
    function makeArgsIssue(args, error) {
      return makeIssue({
        data: args,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x3) => !!x3),
        issueData: {
          code: ZodIssueCode.invalid_arguments,
          argumentsError: error
        }
      });
    }
    function makeReturnsIssue(returns, error) {
      return makeIssue({
        data: returns,
        path: ctx.path,
        errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x3) => !!x3),
        issueData: {
          code: ZodIssueCode.invalid_return_type,
          returnTypeError: error
        }
      });
    }
    const params = { errorMap: ctx.common.contextualErrorMap };
    const fn = ctx.data;
    if (this._def.returns instanceof ZodPromise) {
      const me = this;
      return OK(async function(...args) {
        const error = new ZodError([]);
        const parsedArgs = await me._def.args.parseAsync(args, params).catch((e2) => {
          error.addIssue(makeArgsIssue(args, e2));
          throw error;
        });
        const result = await Reflect.apply(fn, this, parsedArgs);
        const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e2) => {
          error.addIssue(makeReturnsIssue(result, e2));
          throw error;
        });
        return parsedReturns;
      });
    } else {
      const me = this;
      return OK(function(...args) {
        const parsedArgs = me._def.args.safeParse(args, params);
        if (!parsedArgs.success) {
          throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
        }
        const result = Reflect.apply(fn, this, parsedArgs.data);
        const parsedReturns = me._def.returns.safeParse(result, params);
        if (!parsedReturns.success) {
          throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
        }
        return parsedReturns.data;
      });
    }
  }
  parameters() {
    return this._def.args;
  }
  returnType() {
    return this._def.returns;
  }
  args(...items) {
    return new _ZodFunction({
      ...this._def,
      args: ZodTuple.create(items).rest(ZodUnknown.create())
    });
  }
  returns(returnType) {
    return new _ZodFunction({
      ...this._def,
      returns: returnType
    });
  }
  implement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  strictImplement(func) {
    const validatedFunc = this.parse(func);
    return validatedFunc;
  }
  static create(args, returns, params) {
    return new _ZodFunction({
      args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
      returns: returns || ZodUnknown.create(),
      typeName: ZodFirstPartyTypeKind.ZodFunction,
      ...processCreateParams(params)
    });
  }
};
var ZodLazy = class extends ZodType {
  get schema() {
    return this._def.getter();
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const lazySchema = this._def.getter();
    return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
  }
};
ZodLazy.create = (getter, params) => {
  return new ZodLazy({
    getter,
    typeName: ZodFirstPartyTypeKind.ZodLazy,
    ...processCreateParams(params)
  });
};
var ZodLiteral = class extends ZodType {
  _parse(input) {
    if (input.data !== this._def.value) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_literal,
        expected: this._def.value
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
  get value() {
    return this._def.value;
  }
};
ZodLiteral.create = (value, params) => {
  return new ZodLiteral({
    value,
    typeName: ZodFirstPartyTypeKind.ZodLiteral,
    ...processCreateParams(params)
  });
};
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
var ZodEnum = class _ZodEnum extends ZodType {
  _parse(input) {
    if (typeof input.data !== "string") {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(this._def.values);
    }
    if (!this._cache.has(input.data)) {
      const ctx = this._getOrReturnCtx(input);
      const expectedValues = this._def.values;
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get options() {
    return this._def.values;
  }
  get enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Values() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  get Enum() {
    const enumValues = {};
    for (const val of this._def.values) {
      enumValues[val] = val;
    }
    return enumValues;
  }
  extract(values, newDef = this._def) {
    return _ZodEnum.create(values, {
      ...this._def,
      ...newDef
    });
  }
  exclude(values, newDef = this._def) {
    return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
      ...this._def,
      ...newDef
    });
  }
};
ZodEnum.create = createZodEnum;
var ZodNativeEnum = class extends ZodType {
  _parse(input) {
    const nativeEnumValues = util.getValidEnumValues(this._def.values);
    const ctx = this._getOrReturnCtx(input);
    if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        expected: util.joinValues(expectedValues),
        received: ctx.parsedType,
        code: ZodIssueCode.invalid_type
      });
      return INVALID;
    }
    if (!this._cache) {
      this._cache = new Set(util.getValidEnumValues(this._def.values));
    }
    if (!this._cache.has(input.data)) {
      const expectedValues = util.objectValues(nativeEnumValues);
      addIssueToContext(ctx, {
        received: ctx.data,
        code: ZodIssueCode.invalid_enum_value,
        options: expectedValues
      });
      return INVALID;
    }
    return OK(input.data);
  }
  get enum() {
    return this._def.values;
  }
};
ZodNativeEnum.create = (values, params) => {
  return new ZodNativeEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
    ...processCreateParams(params)
  });
};
var ZodPromise = class extends ZodType {
  unwrap() {
    return this._def.type;
  }
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.promise,
        received: ctx.parsedType
      });
      return INVALID;
    }
    const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
    return OK(promisified.then((data) => {
      return this._def.type.parseAsync(data, {
        path: ctx.path,
        errorMap: ctx.common.contextualErrorMap
      });
    }));
  }
};
ZodPromise.create = (schema, params) => {
  return new ZodPromise({
    type: schema,
    typeName: ZodFirstPartyTypeKind.ZodPromise,
    ...processCreateParams(params)
  });
};
var ZodEffects = class extends ZodType {
  innerType() {
    return this._def.schema;
  }
  sourceType() {
    return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
  }
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    const effect = this._def.effect || null;
    const checkCtx = {
      addIssue: (arg) => {
        addIssueToContext(ctx, arg);
        if (arg.fatal) {
          status.abort();
        } else {
          status.dirty();
        }
      },
      get path() {
        return ctx.path;
      }
    };
    checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
    if (effect.type === "preprocess") {
      const processed = effect.transform(ctx.data, checkCtx);
      if (ctx.common.async) {
        return Promise.resolve(processed).then(async (processed2) => {
          if (status.value === "aborted")
            return INVALID;
          const result = await this._def.schema._parseAsync({
            data: processed2,
            path: ctx.path,
            parent: ctx
          });
          if (result.status === "aborted")
            return INVALID;
          if (result.status === "dirty")
            return DIRTY(result.value);
          if (status.value === "dirty")
            return DIRTY(result.value);
          return result;
        });
      } else {
        if (status.value === "aborted")
          return INVALID;
        const result = this._def.schema._parseSync({
          data: processed,
          path: ctx.path,
          parent: ctx
        });
        if (result.status === "aborted")
          return INVALID;
        if (result.status === "dirty")
          return DIRTY(result.value);
        if (status.value === "dirty")
          return DIRTY(result.value);
        return result;
      }
    }
    if (effect.type === "refinement") {
      const executeRefinement = (acc) => {
        const result = effect.refinement(acc, checkCtx);
        if (ctx.common.async) {
          return Promise.resolve(result);
        }
        if (result instanceof Promise) {
          throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
        }
        return acc;
      };
      if (ctx.common.async === false) {
        const inner = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inner.status === "aborted")
          return INVALID;
        if (inner.status === "dirty")
          status.dirty();
        executeRefinement(inner.value);
        return { status: status.value, value: inner.value };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
          if (inner.status === "aborted")
            return INVALID;
          if (inner.status === "dirty")
            status.dirty();
          return executeRefinement(inner.value).then(() => {
            return { status: status.value, value: inner.value };
          });
        });
      }
    }
    if (effect.type === "transform") {
      if (ctx.common.async === false) {
        const base = this._def.schema._parseSync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (!isValid(base))
          return INVALID;
        const result = effect.transform(base.value, checkCtx);
        if (result instanceof Promise) {
          throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
        }
        return { status: status.value, value: result };
      } else {
        return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
          if (!isValid(base))
            return INVALID;
          return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
            status: status.value,
            value: result
          }));
        });
      }
    }
    util.assertNever(effect);
  }
};
ZodEffects.create = (schema, effect, params) => {
  return new ZodEffects({
    schema,
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    effect,
    ...processCreateParams(params)
  });
};
ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
  return new ZodEffects({
    schema,
    effect: { type: "preprocess", transform: preprocess },
    typeName: ZodFirstPartyTypeKind.ZodEffects,
    ...processCreateParams(params)
  });
};
var ZodOptional = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.undefined) {
      return OK(void 0);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodOptional.create = (type, params) => {
  return new ZodOptional({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodOptional,
    ...processCreateParams(params)
  });
};
var ZodNullable = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType === ZodParsedType.null) {
      return OK(null);
    }
    return this._def.innerType._parse(input);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodNullable.create = (type, params) => {
  return new ZodNullable({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodNullable,
    ...processCreateParams(params)
  });
};
var ZodDefault = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    let data = ctx.data;
    if (ctx.parsedType === ZodParsedType.undefined) {
      data = this._def.defaultValue();
    }
    return this._def.innerType._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  removeDefault() {
    return this._def.innerType;
  }
};
ZodDefault.create = (type, params) => {
  return new ZodDefault({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodDefault,
    defaultValue: typeof params.default === "function" ? params.default : () => params.default,
    ...processCreateParams(params)
  });
};
var ZodCatch = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const newCtx = {
      ...ctx,
      common: {
        ...ctx.common,
        issues: []
      }
    };
    const result = this._def.innerType._parse({
      data: newCtx.data,
      path: newCtx.path,
      parent: {
        ...newCtx
      }
    });
    if (isAsync(result)) {
      return result.then((result2) => {
        return {
          status: "valid",
          value: result2.status === "valid" ? result2.value : this._def.catchValue({
            get error() {
              return new ZodError(newCtx.common.issues);
            },
            input: newCtx.data
          })
        };
      });
    } else {
      return {
        status: "valid",
        value: result.status === "valid" ? result.value : this._def.catchValue({
          get error() {
            return new ZodError(newCtx.common.issues);
          },
          input: newCtx.data
        })
      };
    }
  }
  removeCatch() {
    return this._def.innerType;
  }
};
ZodCatch.create = (type, params) => {
  return new ZodCatch({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodCatch,
    catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
    ...processCreateParams(params)
  });
};
var ZodNaN = class extends ZodType {
  _parse(input) {
    const parsedType = this._getType(input);
    if (parsedType !== ZodParsedType.nan) {
      const ctx = this._getOrReturnCtx(input);
      addIssueToContext(ctx, {
        code: ZodIssueCode.invalid_type,
        expected: ZodParsedType.nan,
        received: ctx.parsedType
      });
      return INVALID;
    }
    return { status: "valid", value: input.data };
  }
};
ZodNaN.create = (params) => {
  return new ZodNaN({
    typeName: ZodFirstPartyTypeKind.ZodNaN,
    ...processCreateParams(params)
  });
};
var BRAND = Symbol("zod_brand");
var ZodBranded = class extends ZodType {
  _parse(input) {
    const { ctx } = this._processInputParams(input);
    const data = ctx.data;
    return this._def.type._parse({
      data,
      path: ctx.path,
      parent: ctx
    });
  }
  unwrap() {
    return this._def.type;
  }
};
var ZodPipeline = class _ZodPipeline extends ZodType {
  _parse(input) {
    const { status, ctx } = this._processInputParams(input);
    if (ctx.common.async) {
      const handleAsync = async () => {
        const inResult = await this._def.in._parseAsync({
          data: ctx.data,
          path: ctx.path,
          parent: ctx
        });
        if (inResult.status === "aborted")
          return INVALID;
        if (inResult.status === "dirty") {
          status.dirty();
          return DIRTY(inResult.value);
        } else {
          return this._def.out._parseAsync({
            data: inResult.value,
            path: ctx.path,
            parent: ctx
          });
        }
      };
      return handleAsync();
    } else {
      const inResult = this._def.in._parseSync({
        data: ctx.data,
        path: ctx.path,
        parent: ctx
      });
      if (inResult.status === "aborted")
        return INVALID;
      if (inResult.status === "dirty") {
        status.dirty();
        return {
          status: "dirty",
          value: inResult.value
        };
      } else {
        return this._def.out._parseSync({
          data: inResult.value,
          path: ctx.path,
          parent: ctx
        });
      }
    }
  }
  static create(a3, b2) {
    return new _ZodPipeline({
      in: a3,
      out: b2,
      typeName: ZodFirstPartyTypeKind.ZodPipeline
    });
  }
};
var ZodReadonly = class extends ZodType {
  _parse(input) {
    const result = this._def.innerType._parse(input);
    const freeze = (data) => {
      if (isValid(data)) {
        data.value = Object.freeze(data.value);
      }
      return data;
    };
    return isAsync(result) ? result.then((data) => freeze(data)) : freeze(result);
  }
  unwrap() {
    return this._def.innerType;
  }
};
ZodReadonly.create = (type, params) => {
  return new ZodReadonly({
    innerType: type,
    typeName: ZodFirstPartyTypeKind.ZodReadonly,
    ...processCreateParams(params)
  });
};
function cleanParams(params, data) {
  const p3 = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p22 = typeof p3 === "string" ? { message: p3 } : p3;
  return p22;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r2 = check(data);
      if (r2 instanceof Promise) {
        return r2.then((r3) => {
          if (!r3) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r2) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var late = {
  object: ZodObject.lazycreate
};
var ZodFirstPartyTypeKind;
(function(ZodFirstPartyTypeKind2) {
  ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
  ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
  ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
  ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
  ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
  ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
  ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
  ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
  ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
  ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
  ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
  ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
  ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
  ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
  ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
  ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
  ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
  ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
  ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
  ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
  ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
  ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
  ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
  ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
  ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
  ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
  ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
  ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
  ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
  ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
  ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
  ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
  ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
  ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
  ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
  ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
})(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
var instanceOfType = (cls, params = {
  message: `Input not instance of ${cls.name}`
}) => custom((data) => data instanceof cls, params);
var stringType = ZodString.create;
var numberType = ZodNumber.create;
var nanType = ZodNaN.create;
var bigIntType = ZodBigInt.create;
var booleanType = ZodBoolean.create;
var dateType = ZodDate.create;
var symbolType = ZodSymbol.create;
var undefinedType = ZodUndefined.create;
var nullType = ZodNull.create;
var anyType = ZodAny.create;
var unknownType = ZodUnknown.create;
var neverType = ZodNever.create;
var voidType = ZodVoid.create;
var arrayType = ZodArray.create;
var objectType = ZodObject.create;
var strictObjectType = ZodObject.strictCreate;
var unionType = ZodUnion.create;
var discriminatedUnionType = ZodDiscriminatedUnion.create;
var intersectionType = ZodIntersection.create;
var tupleType = ZodTuple.create;
var recordType = ZodRecord.create;
var mapType = ZodMap.create;
var setType = ZodSet.create;
var functionType = ZodFunction.create;
var lazyType = ZodLazy.create;
var literalType = ZodLiteral.create;
var enumType = ZodEnum.create;
var nativeEnumType = ZodNativeEnum.create;
var promiseType = ZodPromise.create;
var effectsType = ZodEffects.create;
var optionalType = ZodOptional.create;
var nullableType = ZodNullable.create;
var preprocessType = ZodEffects.createWithPreprocess;
var pipelineType = ZodPipeline.create;
var ostring = () => stringType().optional();
var onumber = () => numberType().optional();
var oboolean = () => booleanType().optional();
var coerce = {
  string: ((arg) => ZodString.create({ ...arg, coerce: true })),
  number: ((arg) => ZodNumber.create({ ...arg, coerce: true })),
  boolean: ((arg) => ZodBoolean.create({
    ...arg,
    coerce: true
  })),
  bigint: ((arg) => ZodBigInt.create({ ...arg, coerce: true })),
  date: ((arg) => ZodDate.create({ ...arg, coerce: true }))
};
var NEVER = INVALID;

// src/control-center/security/project.ts
var STATUS_BY_CODE = {
  unauthorized: 401,
  forbidden_host: 403,
  forbidden_origin: 403,
  forbidden_workspace: 403,
  not_found: 404,
  validation: 400,
  source_unavailable: 503,
  native_unavailable: 503,
  log_too_large: 413,
  rate_limited: 429,
  internal: 500
};
var POSIX_ABS_PATH_RE = /(?:^|(?<=[\s"'`(\[=:]))\/(?:opt|home|Users|root|tmp|var|srv|mnt|etc|usr|workspace|projects|Volumes|private)\/[^\s"'`)\],;]*/g;
var WIN_ABS_PATH_RE = /\b[A-Za-z]:\\[^\s"'`)\],;]*/g;
function sanitizeApiMessage(message) {
  let out = redactText(String(message ?? "Internal error"));
  out = out.replace(/\b(password|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
  out = out.replace(POSIX_ABS_PATH_RE, "<path>").replace(WIN_ABS_PATH_RE, "<path>");
  out = out.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return out.slice(0, 500) || "Internal error";
}
function buildApiErrorEnvelope(code, message, retryable) {
  return {
    error: {
      code,
      message: sanitizeApiMessage(message),
      ...retryable !== void 0 ? { retryable } : {}
    }
  };
}
var ApiError = class extends Error {
  code;
  status;
  retryable;
  constructor(code, message, retryable) {
    super(sanitizeApiMessage(message));
    this.name = "ApiError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.retryable = retryable;
  }
  toEnvelope() {
    return buildApiErrorEnvelope(this.code, this.message, this.retryable);
  }
};
var FORBIDDEN_STRIPPED_KEYS = /* @__PURE__ */ new Set([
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
  "sessiontoken"
]);
function normalizeKeySegment(key) {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}
function isForbiddenKey(key, parentKey) {
  const stripped = normalizeKeySegment(key);
  if (stripped === "valuekey") return true;
  if (parentKey !== null && normalizeKeySegment(parentKey) === "value" && stripped === "key") return true;
  return FORBIDDEN_STRIPPED_KEYS.has(stripped);
}
function findForbiddenSecrets(value, path20 = "$", seen = /* @__PURE__ */ new Set()) {
  const walk = (current, currentPath, parentKey) => {
    if (current === null || typeof current !== "object") return [];
    if (seen.has(current)) return [];
    seen.add(current);
    const found = [];
    try {
      if (Array.isArray(current)) {
        current.forEach((item, i3) => found.push(...walk(item, `${currentPath}[${i3}]`, parentKey)));
        return found;
      }
      for (const [key, child] of Object.entries(current)) {
        const childPath = currentPath === "$" ? `$.${key}` : `${currentPath}.${key}`;
        if (isForbiddenKey(key, parentKey)) found.push(childPath);
        found.push(...walk(child, childPath, key));
      }
      return found;
    } finally {
      seen.delete(current);
    }
  };
  return walk(value, path20, null);
}
function assertNoForbiddenSecrets(value) {
  const found = findForbiddenSecrets(value);
  if (found.length > 0) {
    throw new ApiError("validation", `Forbidden T4 field at ${found[0]}`);
  }
}
function projectResponse(schema, value) {
  assertNoForbiddenSecrets(value);
  return schema.parse(value);
}
function buildWorkspaceId(canonicalRoot) {
  const digest = crypto3.createHash("sha256").update(canonicalRoot).digest("hex");
  return `ws_${digest.slice(0, 24)}`;
}
var WorkspaceAuthorizer = class {
  #entries = [];
  #byId = /* @__PURE__ */ new Map();
  constructor(roots, opts = {}) {
    const source = opts.workspacePaths && opts.workspacePaths.length > 0 ? opts.workspacePaths : roots;
    const seenRoots = /* @__PURE__ */ new Set();
    for (const raw of source) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      let root;
      try {
        root = resolveCanonicalPath(raw.trim());
      } catch {
        continue;
      }
      if (seenRoots.has(root)) continue;
      seenRoots.add(root);
      const entry = { root, workspaceId: buildWorkspaceId(root) };
      this.#entries.push(entry);
      this.#byId.set(entry.workspaceId, entry);
    }
  }
  listWorkspaces() {
    return this.#entries.map((e2) => ({ workspaceId: e2.workspaceId }));
  }
  workspaceIds() {
    return this.#entries.map((e2) => e2.workspaceId);
  }
  workspaceIdForPath(candidate) {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    for (const entry of this.#entries) {
      if (isPathInsideDir(candidate, entry.root)) return entry.workspaceId;
    }
    return null;
  }
  workspaceIdForCwd(cwd) {
    return this.workspaceIdForPath(cwd);
  }
  rootForWorkspaceId(workspaceId) {
    return this.#byId.get(workspaceId)?.root ?? null;
  }
  isAuthorized(candidate) {
    return this.workspaceIdForPath(candidate) !== null;
  }
  assertAuthorized(candidate) {
    const workspaceId = this.workspaceIdForPath(candidate);
    if (!workspaceId) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
    return workspaceId;
  }
  /** Verifies a persisted record's `cwd` (or `lockRoot`) is inside an authorized root. */
  verifyRecordCwd(record) {
    const cwd = typeof record.cwd === "string" && record.cwd.trim() ? record.cwd : null;
    const lockRoot = typeof record.lockRoot === "string" && record.lockRoot.trim() ? record.lockRoot : null;
    const candidate = cwd ?? lockRoot;
    if (!candidate) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
    const workspaceId = this.assertAuthorized(candidate);
    return { workspaceId, cwd: resolveCanonicalPath(candidate) };
  }
  authorizeWorkspaceId(workspaceId, cwd) {
    return this.workspaceIdForPath(cwd) === workspaceId;
  }
};

// src/control-center/security/headers.ts
var CONTENT_SECURITY_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
var LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;
var LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;
function firstHeaderValue(headers, name) {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : void 0;
  return value;
}
function getHeaderValue(headers, name) {
  return firstHeaderValue(headers, name);
}
function parsePort(raw) {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number.parseInt(raw, 10);
  return port >= 1 && port <= 65535 ? port : null;
}
function splitHostPort(value) {
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1 || value[close + 1] !== ":") return null;
    const port2 = parsePort(value.slice(close + 2));
    return port2 === null ? null : { host: value.slice(0, close + 1).toLowerCase(), port: port2 };
  }
  const colon = value.lastIndexOf(":");
  if (colon <= 0) return null;
  const port = parsePort(value.slice(colon + 1));
  return port === null ? null : { host: value.slice(0, colon).toLowerCase(), port };
}
function hasForbiddenHostChars(value) {
  return /[\s\x00-\x1f\x7f,@/\\?#[\]]/.test(value.replace(/^\[::1\]/, "")) || value.includes("..");
}
function isAllowedByAllowlist(hostValue, allowHosts) {
  if (!allowHosts || allowHosts.length === 0) return false;
  const parsed = splitHostPort(hostValue);
  if (!parsed || parsed.host.endsWith(".")) return false;
  const lower = hostValue.toLowerCase();
  for (const rawEntry of allowHosts) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || /[\s\x00-\x1f\x7f,@/\\?#]/.test(entry) || entry.endsWith(".")) continue;
    if (entry === lower) return true;
    const entryParsed = splitHostPort(entry);
    if (!entryParsed && parsed.host === entry) return true;
    if (entry.startsWith("[") && !entry.includes("]:") && parsed.host === entry) return true;
  }
  return false;
}
function isValidLoopbackHost(host, opts = {}) {
  if (typeof host !== "string" || host.length === 0 || host.length > 128) return false;
  if (Array.isArray(host)) return false;
  const value = host.trim();
  if (value !== host || hasForbiddenHostChars(value)) return false;
  if (value.includes("@") || value.includes(",")) return false;
  const parsed = splitHostPort(value);
  if (!parsed || parsed.host.endsWith(".")) return false;
  if (LOOPBACK_HOST_RE.test(value)) return parsePort(value.slice(value.lastIndexOf(":") + 1)) !== null;
  return isAllowedByAllowlist(value, opts.allowHosts);
}
function isValidHostHeader(headers, opts = {}) {
  return isValidLoopbackHost(firstHeaderValue(headers, "host"), opts);
}
function isValidLoopbackOrigin(origin, opts = {}) {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 256) return false;
  const value = origin.trim();
  if (value !== origin || value === "null") return false;
  if (/[\s\x00-\x1f\x7f,@/\\?#]/.test(value.replace(/^http:\/\//i, "").replace(/:\d{1,5}$/, ""))) return false;
  if (!/^http:\/\//i.test(value)) return false;
  const authority = value.slice("http://".length);
  if (authority.includes("/") || authority.includes("@") || authority.includes(",")) return false;
  if (LOOPBACK_ORIGIN_RE.test(value)) {
    return parsePort(authority.slice(authority.lastIndexOf(":") + 1)) !== null;
  }
  if (opts.allowHosts?.some((e2) => e2.trim().toLowerCase() === value.toLowerCase())) {
    return splitHostPort(authority) !== null;
  }
  return isAllowedByAllowlist(authority, opts.allowHosts);
}
function isSecFetchSiteAllowed(headers) {
  const site = firstHeaderValue(headers, "sec-fetch-site");
  return site === void 0 || site.toLowerCase() === "same-origin";
}
function validateRequestHost(headers, opts = {}) {
  return isValidHostHeader(headers, opts);
}
function validateRequestOrigin(headers, method, opts = {}) {
  if (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") {
    return { ok: true, code: "forbidden_origin", message: "Origin not required for GET" };
  }
  const origin = firstHeaderValue(headers, "origin");
  if (!isValidLoopbackOrigin(origin, opts) || !isSecFetchSiteAllowed(headers)) {
    return { ok: false, code: "forbidden_origin", message: "Forbidden Origin" };
  }
  return { ok: true, code: "forbidden_origin", message: "Origin accepted" };
}
function securityHeaders() {
  return {
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store"
  };
}
function applySecurityHeaders(res, opts = {}) {
  for (const [name, value] of Object.entries(securityHeaders())) res.setHeader(name, value);
  if (opts.cacheControl === null) res.removeHeader("Cache-Control");
  else if (opts.cacheControl) res.setHeader("Cache-Control", opts.cacheControl);
  if (typeof res.removeHeader === "function") res.removeHeader("Access-Control-Allow-Origin");
}

// src/control-center/auth.ts
var SESSION_COOKIE_NAME = "aom_cc";
var CSRF_HEADER_NAME = "x-maestro-csrf";
var BOOTSTRAP_CODE_RE = /^[A-Z2-7]{26}$/;
var DEFAULT_BOOTSTRAP_TTL_MS = 3e5;
var DEFAULT_SESSION_IDLE_TTL_MS = 12 * 60 * 60 * 1e3;
var DEFAULT_MAX_FAILED_ATTEMPTS = 5;
var BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encodeBase32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = value << 8 | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[value >>> bits & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[value << 5 - bits & 31];
  return out;
}
function generateBootstrapCode() {
  return encodeBase32(crypto4.randomBytes(16));
}
function sha256Hex(input) {
  return crypto4.createHash("sha256").update(input).digest("hex");
}
function hmacHex(key, input) {
  return crypto4.createHmac("sha256", key).update(input).digest("hex");
}
function sessionCookieHeader(token) {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}
function clearSessionCookieHeader() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
function parseCookieHeader(header) {
  const out = /* @__PURE__ */ new Map();
  if (!header) return out;
  const raw = Array.isArray(header) ? header.join("; ") : header;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || /[\s\x00-\x1f\x7f,"]/.test(name)) continue;
    if (/[\x00-\x1f\x7f,]/.test(value) || value.length > 512) continue;
    if (!out.has(name)) out.set(name, value.replace(/^"|"$/g, ""));
  }
  return out;
}
var ControlCenterAuth = class {
  #serverKey;
  #now;
  #bootstrapTtlMs;
  #sessionIdleTtlMs;
  #maxFailedAttempts;
  #bootstrapHashHex = null;
  #bootstrapExpiresAt = 0;
  #bootstrapConsumed = false;
  #failedAttempts = 0;
  #lockedOut = false;
  #sessions = /* @__PURE__ */ new Map();
  constructor(opts = {}) {
    this.#serverKey = opts.serverKey !== void 0 ? Buffer.isBuffer(opts.serverKey) ? Buffer.from(opts.serverKey) : Buffer.from(String(opts.serverKey), "utf8") : crypto4.randomBytes(32);
    this.#now = opts.now ?? (() => Date.now());
    this.#bootstrapTtlMs = Math.max(1, opts.bootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS);
    this.#sessionIdleTtlMs = Math.max(1, opts.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS);
    this.#maxFailedAttempts = Math.max(1, opts.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS);
  }
  /** Generates a fresh code; only its HMAC is retained. Lockout is never reset by re-issuing. */
  issueBootstrapCode() {
    const code = generateBootstrapCode();
    this.#bootstrapHashHex = hmacHex(this.#serverKey, code);
    this.#bootstrapExpiresAt = this.#now() + this.#bootstrapTtlMs;
    this.#bootstrapConsumed = false;
    return code;
  }
  isLockedOut() {
    return this.#lockedOut;
  }
  failedAttemptCount() {
    return this.#failedAttempts;
  }
  #recordFailure() {
    this.#failedAttempts += 1;
    if (this.#failedAttempts >= this.#maxFailedAttempts) {
      this.#lockedOut = true;
      this.#bootstrapHashHex = null;
    }
  }
  exchangeBootstrapCode(code) {
    if (this.#lockedOut) throw new ApiError("unauthorized", "Bootstrap exchange locked out");
    const fail = (message) => {
      this.#recordFailure();
      throw new ApiError("unauthorized", message);
    };
    if (typeof code !== "string") return fail("Invalid bootstrap code");
    const normalized = code.trim().toUpperCase();
    if (!BOOTSTRAP_CODE_RE.test(normalized)) return fail("Invalid bootstrap code");
    if (!this.#bootstrapHashHex || this.#bootstrapConsumed) return fail("Invalid bootstrap code");
    if (this.#now() > this.#bootstrapExpiresAt) return fail("Bootstrap code expired");
    const candidate = Buffer.from(hmacHex(this.#serverKey, normalized), "hex");
    const expected = Buffer.from(this.#bootstrapHashHex, "hex");
    if (candidate.length !== expected.length || !crypto4.timingSafeEqual(candidate, expected)) {
      return fail("Invalid bootstrap code");
    }
    this.#bootstrapConsumed = true;
    this.#bootstrapHashHex = null;
    return this.#createSession();
  }
  #createSession() {
    this.#pruneExpiredSessions();
    const token = crypto4.randomBytes(32).toString("base64url");
    const csrfToken = crypto4.randomBytes(32).toString("base64url");
    const tokenHashHex = sha256Hex(token);
    const now = this.#now();
    this.#sessions.set(tokenHashHex, {
      tokenHash: Buffer.from(tokenHashHex, "hex"),
      csrfHash: Buffer.from(sha256Hex(csrfToken), "hex"),
      csrfToken,
      createdAt: now,
      lastSeenAt: now
    });
    return { token, csrfToken, cookieHeader: sessionCookieHeader(token) };
  }
  createSession() {
    return this.#createSession();
  }
  #pruneExpiredSessions() {
    const now = this.#now();
    for (const [key, session] of this.#sessions) {
      if (now - session.lastSeenAt > this.#sessionIdleTtlMs) this.#sessions.delete(key);
    }
  }
  sessionCount() {
    this.#pruneExpiredSessions();
    return this.#sessions.size;
  }
  /** Cookie-only authentication. Query parameters are deliberately never consulted. */
  authenticateRequest(req) {
    const cookies = parseCookieHeader(getHeaderValue(req.headers, "cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token || token.length < 20 || token.length > 200 || /[\s\x00-\x1f\x7f,]/.test(token)) return null;
    const hashHex = sha256Hex(token);
    const stored = this.#sessions.get(hashHex);
    if (!stored) return null;
    const candidate = Buffer.from(hashHex, "hex");
    if (candidate.length !== stored.tokenHash.length || !crypto4.timingSafeEqual(candidate, stored.tokenHash)) {
      return null;
    }
    const now = this.#now();
    if (now - stored.lastSeenAt > this.#sessionIdleTtlMs) {
      this.#sessions.delete(hashHex);
      return null;
    }
    stored.lastSeenAt = now;
    return { csrfToken: stored.csrfToken, createdAt: stored.createdAt, lastSeenAt: now };
  }
  verifyCsrfHeader(req, session) {
    const header = getHeaderValue(req.headers, CSRF_HEADER_NAME);
    if (typeof header !== "string" || !header) return false;
    const expectedToken = session?.csrfToken;
    if (!expectedToken) return header === "1";
    if (header === "1") return false;
    const candidate = Buffer.from(sha256Hex(header), "hex");
    const expected = Buffer.from(sha256Hex(expectedToken), "hex");
    return candidate.length === expected.length && crypto4.timingSafeEqual(candidate, expected);
  }
  requiresCsrfHeaderOne(req) {
    return getHeaderValue(req.headers, CSRF_HEADER_NAME) === "1";
  }
  revokeRequest(req) {
    const cookies = parseCookieHeader(getHeaderValue(req.headers, "cookie"));
    const token = cookies.get(SESSION_COOKIE_NAME);
    if (!token) return false;
    return this.#sessions.delete(sha256Hex(token));
  }
  revokeByToken(token) {
    return this.#sessions.delete(sha256Hex(token));
  }
};
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}
async function readJsonBody(req, maxBytes = 8192) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new ApiError("validation", "Request body too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) throw new ApiError("validation", "JSON body required");
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError("validation", "Invalid JSON body");
  }
}
async function handleAuthExchange(req, res, auth) {
  try {
    if (!auth.requiresCsrfHeaderOne(req)) {
      throw new ApiError("forbidden_origin", "Missing CSRF header");
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError("validation", "JSON object body required");
    }
    const result = auth.exchangeBootstrapCode(body.code);
    res.setHeader("Set-Cookie", result.cookieHeader);
    sendJson(res, 200, { ok: true, csrfToken: result.csrfToken });
  } catch (err) {
    if (err instanceof ApiError) sendJson(res, err.status, err.toEnvelope());
    else sendJson(res, 500, new ApiError("internal", "Internal error").toEnvelope());
  }
}
async function handleAuthDelete(req, res, auth) {
  const session = auth.authenticateRequest(req);
  if (!session) {
    sendJson(res, 401, new ApiError("unauthorized", "Unauthorized").toEnvelope());
    return;
  }
  if (!auth.verifyCsrfHeader(req, session)) {
    sendJson(res, 403, new ApiError("forbidden_origin", "Missing CSRF header").toEnvelope());
    return;
  }
  auth.revokeRequest(req);
  res.setHeader("Set-Cookie", clearSessionCookieHeader());
  sendJson(res, 200, { ok: true });
}

// src/control-center/server.ts
var DEFAULT_INDEX_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Maestro Control Center</title><link rel="stylesheet" href="/assets/app.css"></head><body><div id="app"></div><script type="module" src="/assets/app.js"></script></body></html>';
function assetMap(manifest) {
  if (!manifest) return /* @__PURE__ */ new Map();
  return manifest instanceof Map ? new Map(manifest) : new Map(Object.entries(manifest));
}
function sendJson2(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  res.end(payload);
}
function sendError(res, err) {
  sendJson2(res, err.status, buildApiErrorEnvelope(err.code, err.message, err.retryable));
}
function createControlCenterServer(opts = {}) {
  const auth = opts.auth ?? new ControlCenterAuth(opts.authOptions ?? {});
  const bootstrapCode = opts.issueBootstrapOnCreate === false ? null : !opts.auth ? auth.issueBootstrapCode() : null;
  const assets = assetMap(opts.assets);
  const allowHosts = opts.allowHosts ?? [];
  const hostOpts = { allowHosts };
  const version = opts.version ?? PLUGIN_VERSION;
  const protocolVersion = opts.protocolVersion ?? "1";
  const instanceId = opts.instanceId ?? `cc-${process.pid}`;
  const now = opts.now ?? (() => Date.now());
  const idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? 0);
  let lastActivityAt = now();
  let idleTimer = null;
  let closePromise = null;
  const touchActivity = () => {
    lastActivityAt = now();
  };
  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendError(res, new ApiError("internal", "Internal error"));
      else if (!res.writableEnded) res.end();
    });
  });
  async function handleRequest(req, res) {
    touchActivity();
    applySecurityHeaders(res);
    const method = (req.method ?? "GET").toUpperCase();
    if (!validateRequestHost(req.headers, hostOpts)) {
      sendError(res, new ApiError("forbidden_host", "Forbidden Host"));
      return;
    }
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendError(res, new ApiError("validation", "Invalid request URL"));
      return;
    }
    const pathname = url.pathname;
    const originResult = validateRequestOrigin(req.headers, method, hostOpts);
    if (!originResult.ok) {
      sendError(res, new ApiError("forbidden_origin", originResult.message));
      return;
    }
    if (method === "GET" && pathname === "/api/health") {
      sendJson2(res, 200, { ok: true, version, protocolVersion, instanceId });
      return;
    }
    if (method === "GET" && pathname === "/") {
      const html = opts.indexHtml ?? assets.get("index.html")?.body ?? DEFAULT_INDEX_HTML;
      const body = Buffer.isBuffer(html) ? html : Buffer.from(String(html), "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", body.length);
      res.end(body);
      return;
    }
    if (method === "GET" && pathname.startsWith("/assets/")) {
      const rawKey = pathname.slice("/assets/".length);
      let key;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      if (!key || key.includes("/") || key.includes("\\") || key.includes("\0") || key === "..") {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      const asset = assets.get(key);
      if (!asset) {
        sendError(res, new ApiError("not_found", "Asset not found"));
        return;
      }
      const body = Buffer.isBuffer(asset.body) ? asset.body : Buffer.from(asset.body, "utf8");
      res.statusCode = 200;
      res.setHeader("Content-Type", asset.contentType);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Content-Length", body.length);
      res.end(body);
      return;
    }
    if (method === "POST" && pathname === "/api/auth/session") {
      await handleAuthExchange(req, res, auth);
      return;
    }
    if (pathname.startsWith("/api/")) {
      if (method === "DELETE" && pathname === "/api/auth/session") {
        await handleAuthDelete(req, res, auth);
        return;
      }
      const session = auth.authenticateRequest(req);
      if (!session) {
        sendError(res, new ApiError("unauthorized", "Unauthorized"));
        return;
      }
      if (method !== "GET" && method !== "HEAD" && !auth.verifyCsrfHeader(req, session)) {
        sendError(res, new ApiError("forbidden_origin", "Missing CSRF header"));
        return;
      }
      if (!opts.handleApi) {
        sendError(res, new ApiError("not_found", "Route not found"));
        return;
      }
      try {
        const handled = await opts.handleApi(req, res, { auth, session, url, pathname });
        if (!handled && !res.writableEnded && !res.headersSent) {
          sendError(res, new ApiError("not_found", "Route not found"));
        }
      } catch (err) {
        if (!res.headersSent && !res.writableEnded) {
          sendError(res, err instanceof ApiError ? err : new ApiError("internal", "Internal error"));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }
    sendError(res, new ApiError("not_found", "Route not found"));
  }
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      if (now() - lastActivityAt >= idleTimeoutMs) {
        void handle.close();
      }
    }, Math.min(1e3, idleTimeoutMs));
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }
  const handle = {
    server,
    auth,
    bootstrapCode,
    protocolVersion,
    version,
    instanceId,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once("error", onError);
        const done = () => {
          server.off("error", onError);
          if (opts.socketPath && process.platform !== "win32") {
            try {
              fs3.chmodSync(opts.socketPath, 384);
            } catch {
            }
          }
          if (opts.socketPath) {
            resolve({ port: null, url: null, socketPath: opts.socketPath });
          } else {
            const address = server.address();
            const port = address && typeof address === "object" ? address.port : null;
            const bindHost = opts.host ?? "127.0.0.1";
            resolve({ port, url: port !== null ? `http://${bindHost}:${port}/` : null, socketPath: null });
          }
        };
        if (opts.socketPath) {
          const dir = path2.dirname(opts.socketPath);
          fs3.mkdirSync(dir, { recursive: true, mode: 448 });
          if (process.platform !== "win32") {
            try {
              fs3.chmodSync(dir, 448);
            } catch {
            }
          }
          try {
            const existing = fs3.lstatSync(opts.socketPath);
            if (existing.isSocket()) fs3.unlinkSync(opts.socketPath);
          } catch {
          }
          server.listen(opts.socketPath, done);
        } else {
          server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", done);
        }
      });
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = new Promise((resolve) => {
        if (idleTimer) clearInterval(idleTimer);
        idleTimer = null;
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => {
          if (opts.socketPath && process.platform !== "win32") {
            try {
              fs3.unlinkSync(opts.socketPath);
            } catch {
            }
          }
          resolve();
        });
        const closable = server;
        if (typeof closable.closeAllConnections === "function") closable.closeAllConnections();
      });
      return closePromise;
    },
    touchActivity,
    lastActivityAt: () => lastActivityAt
  };
  return handle;
}

// src/run-log.ts
import fs4 from "node:fs";
import path3 from "node:path";
import { StringDecoder } from "node:string_decoder";

// src/run-log-compact.ts
var MAX_INDEX_BYTES = 8 * 1024 * 1024;
var COMPACT_LEDGER_SUMMARY_EXCERPT = 300;
function isProtectedRecord(item, activeIds) {
  return activeIds.has(item.taskId) || item.needsReconciliation === true || item.status === "needs_input" || item.status === "queued" || item.status === "running";
}
function boundIds(values, max) {
  if (!values || values.length === 0) return void 0;
  const ids = values.filter((v3) => typeof v3 === "string" && v3.length > 0).slice(0, max);
  return ids.length > 0 ? ids : void 0;
}
function compactAttempts(record, maxAttempts = 10) {
  if (!record.attempts || record.attempts.length === 0) return void 0;
  return record.attempts.slice(0, maxAttempts).map((attempt) => ({
    seq: attempt.seq,
    model: attempt.model.slice(0, 120),
    ...attempt.credentialLabel ? { credentialLabel: attempt.credentialLabel.slice(0, 64) } : {},
    status: attempt.status,
    ...attempt.errorCategory ? { errorCategory: attempt.errorCategory } : {},
    durationMs: attempt.durationMs,
    ...attempt.retryOfSeq !== void 0 ? { retryOfSeq: attempt.retryOfSeq } : {}
  }));
}
function compactLedgerRecord(record) {
  const { structured: _dropStructured, warnings, fileFingerprints: _dropFingerprints, ...rest } = record;
  const attempts = compactAttempts(record);
  const dependsOnTaskIds = boundIds(record.dependsOnTaskIds, 10);
  const handoffFromTaskIds = boundIds(record.handoffFromTaskIds, 10);
  const previousSessionIds = boundIds(record.previousSessionIds, 10);
  return {
    ...rest,
    ...dependsOnTaskIds ? { dependsOnTaskIds } : {},
    ...handoffFromTaskIds ? { handoffFromTaskIds } : {},
    ...previousSessionIds ? { previousSessionIds } : {},
    ...attempts ? { attempts } : {},
    ...record.tokenPresence ? { tokenPresence: record.tokenPresence } : {},
    ...record.executionStartedAt !== void 0 ? { executionStartedAt: record.executionStartedAt } : {},
    ...record.fileFingerprints && Object.keys(record.fileFingerprints).length > 0 ? { fileFingerprints: record.fileFingerprints } : {},
    summaryExcerpt: record.summaryExcerpt.slice(0, COMPACT_LEDGER_SUMMARY_EXCERPT),
    ...warnings && warnings.length > 0 ? { warnings: warnings.slice(0, 5).map((w3) => w3.slice(0, 200)) } : {}
  };
}
function serializedBytes(records) {
  return Buffer.byteLength(`${JSON.stringify(records, null, 2)}
`, "utf8");
}
function trimOldestColdRecord(record) {
  const { fileFingerprints: _dropped, attempts, warnings, ...rest } = record;
  return {
    ...rest,
    ...attempts && attempts.length > 0 ? { attempts: attempts.slice(0, 5) } : {},
    ...warnings && warnings.length > 0 ? { warnings: warnings.slice(0, 3) } : {}
  };
}
function enforceIndexByteBudget(records, maxBytes = MAX_INDEX_BYTES, activeIds = /* @__PURE__ */ new Set()) {
  const budget = Math.max(0, Math.trunc(maxBytes));
  const protectedIds = new Set(activeIds);
  let retained = records.map((record) => ({ ...record }));
  if (serializedBytes(retained) <= budget) return retained;
  for (let i3 = retained.length - 1; i3 >= 0 && serializedBytes(retained) > budget; i3--) {
    const item = retained[i3];
    if (isProtectedRecord(item, protectedIds)) continue;
    const alreadyTrimmed = !item.fileFingerprints && (!item.attempts || item.attempts.length <= 5) && (!item.warnings || item.warnings.length <= 3);
    if (!alreadyTrimmed) retained[i3] = trimOldestColdRecord(item);
  }
  while (retained.length > 0 && serializedBytes(retained) > budget) {
    let evictIndex = -1;
    for (let i3 = retained.length - 1; i3 >= 0; i3--) {
      if (!isProtectedRecord(retained[i3], protectedIds)) {
        evictIndex = i3;
        break;
      }
    }
    if (evictIndex === -1) break;
    retained.splice(evictIndex, 1);
  }
  return retained;
}

// src/run-log.ts
var SAFE_TASK_ID_RE2 = /^[A-Za-z0-9._-]{1,100}$/;
var MAX_PERSISTED_SUMMARY_EXCERPT = 4e3;
var DEFAULT_HOT_LOG_RUNS = 50;
var LOG_READ_CHUNK_BYTES = 64 * 1024;
function parseLogLine(raw, line) {
  try {
    const parsed = JSON.parse(raw);
    return { ...parsed, line };
  } catch {
    return { ts: "", type: "raw", summary: raw, line };
  }
}
function sanitizeTextArray(values, maxItems, maxChars) {
  return values.slice(0, maxItems).map((value) => redactText(value).slice(0, maxChars));
}
function sanitizeVerification(summary) {
  if (!summary) return void 0;
  return {
    ok: summary.ok,
    ...summary.commands ? { commands: sanitizeTextArray(summary.commands, 30, 300) } : {},
    ...summary.failedTests ? { failedTests: sanitizeTextArray(summary.failedTests, 30, 200) } : {},
    ...summary.verifiedByToolEvents !== void 0 ? { verifiedByToolEvents: summary.verifiedByToolEvents } : {}
  };
}
function sanitizeRecord(record) {
  const { pendingQuestion, error, fallbackReason, ...rest } = record;
  const sanitized = {
    ...rest,
    updatedAt: record.updatedAt ?? Date.now(),
    summaryExcerpt: redactText(record.summaryExcerpt).slice(0, MAX_PERSISTED_SUMMARY_EXCERPT),
    ...typeof pendingQuestion === "string" && pendingQuestion ? { pendingQuestion: redactText(pendingQuestion).slice(0, 1e3) } : {},
    ...typeof error === "string" && error ? { error: redactText(error) } : {},
    ...typeof fallbackReason === "string" && fallbackReason ? { fallbackReason: redactText(fallbackReason).slice(0, 500) } : {}
  };
  if (record.requestedSkills) sanitized.requestedSkills = sanitizeTextArray(record.requestedSkills, 50, 200);
  if (record.skillsInjected) sanitized.skillsInjected = sanitizeTextArray(record.skillsInjected, 50, 200);
  if (record.skillsRecommended) sanitized.skillsRecommended = sanitizeTextArray(record.skillsRecommended, 50, 200);
  if (record.skillsUsed) sanitized.skillsUsed = sanitizeTextArray(record.skillsUsed, 50, 200);
  if (record.warnings) sanitized.warnings = sanitizeTextArray(record.warnings, 50, 500);
  if (record.structured) sanitized.structured = redactValue(record.structured);
  const verification = sanitizeVerification(record.verification);
  if (verification) sanitized.verification = verification;
  const extensions = sanitizePersistedExtensions(record);
  for (const key of ["batchId", "batchItemId", "batchWave", "dependsOnTaskIds", "handoffFromTaskIds", "dependencyWaitMs", "previousSessionIds", "rotationReason", "executionStartedAt", "tokenPresence", "attempts"]) {
    if (key in extensions) sanitized[key] = extensions[key];
    else delete sanitized[key];
  }
  return sanitized;
}
function partitionRecords(sorted, activeIds, maxRetainedRuns, hotLogLimit) {
  const retained = [];
  const logPruned = [];
  const effectiveHot = Math.max(1, Math.min(hotLogLimit, maxRetainedRuns));
  let nonProtectedKept = 0;
  for (const item of sorted) {
    if (isProtectedRecord(item, activeIds)) {
      retained.push(item);
      continue;
    }
    if (retained.length < maxRetainedRuns) {
      nonProtectedKept++;
      if (nonProtectedKept <= effectiveHot) {
        retained.push(item);
      } else {
        retained.push(compactLedgerRecord(item));
        logPruned.push(item);
      }
    } else {
      logPruned.push(item);
    }
  }
  return { retained, logPruned };
}
function pruneUnindexedLogs(files, opts) {
  let unindexedKept = 0;
  for (const file of files) {
    if (opts.activeIds.has(file.taskId) || opts.retainedIndexIds.has(file.taskId)) {
      continue;
    }
    if (file.taskId === opts.protectTaskId) {
      unindexedKept++;
      continue;
    }
    if (unindexedKept < opts.maxUnindexed) {
      unindexedKept++;
      continue;
    }
    try {
      fs4.unlinkSync(file.full);
    } catch {
    }
  }
}
function readLogsParams(opts) {
  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
  const isTail = typeof opts.tail === "number" && opts.tail > 0;
  const tailCount = isTail ? Math.min(Math.trunc(opts.tail), 200) : 0;
  const startCursor = !isTail && typeof opts.cursor === "number" && opts.cursor >= 0 ? Math.trunc(opts.cursor) : 0;
  return { limit, isTail, tailCount, startCursor };
}
function streamLogLines(logPath, onLine) {
  const fd = fs4.openSync(logPath, "r");
  try {
    const buf = Buffer.allocUnsafe(LOG_READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let leftover = "";
    while (true) {
      const bytesRead = fs4.readSync(fd, buf, 0, LOG_READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      const chunk = leftover + decoder.write(buf.subarray(0, bytesRead));
      const parts = chunk.split("\n");
      leftover = parts.pop() ?? "";
      for (const p3 of parts) {
        onLine(p3);
      }
    }
    decoder.end();
  } finally {
    fs4.closeSync(fd);
  }
}
function collectLogLine(rawLine, state, params) {
  if (rawLine.trim().length === 0) return;
  const idx = state.totalLines++;
  if (params.isTail) {
    if (state.tailRing.length >= params.tailCount) {
      state.tailRing.shift();
    }
    state.tailRing.push({ raw: rawLine, line: idx });
    return;
  }
  if (idx >= params.startCursor && state.entries.length < params.limit) {
    state.entries.push(parseLogLine(rawLine, idx));
  }
}
function finalizeRead(state, params, logPath) {
  if (!params.isTail) {
    const nextCursor2 = Math.min(state.totalLines, params.startCursor + state.entries.length);
    return { entries: state.entries, nextCursor: nextCursor2, totalLines: state.totalLines, logPath };
  }
  const slice = state.tailRing.slice(-params.limit);
  for (const item of slice) {
    state.entries.push(parseLogLine(item.raw, item.line));
  }
  const nextCursor = state.entries.length > 0 ? state.entries[state.entries.length - 1].line + 1 : state.totalLines;
  return { entries: state.entries, nextCursor, totalLines: state.totalLines, logPath };
}
var RunLogStore = class {
  runsDir;
  maxRetainedRuns;
  hotLogLimit;
  getActiveTaskIds;
  constructor(dataDir, maxRetainedRuns = 200, hotLogLimit = DEFAULT_HOT_LOG_RUNS) {
    this.runsDir = path3.join(dataDir, "runs");
    this.maxRetainedRuns = Math.max(1, maxRetainedRuns);
    this.hotLogLimit = Math.max(1, Math.trunc(hotLogLimit));
  }
  setMaxRetainedRuns(limit) {
    if (Number.isFinite(limit)) this.maxRetainedRuns = Math.max(1, Math.min(1e3, Math.trunc(limit)));
  }
  setActiveTaskIdsProvider(fn) {
    this.getActiveTaskIds = fn;
  }
  getLogPath(taskId) {
    if (!SAFE_TASK_ID_RE2.test(taskId)) {
      throw new Error(`Invalid taskId for run log: "${taskId}"`);
    }
    return path3.join(this.runsDir, `${taskId}.jsonl`);
  }
  getIndexPath() {
    return path3.join(this.runsDir, "index.json");
  }
  // F31: Delegate lock acquisition (owner token + stale reclamation) and token/inode-checked
  // release to run-log-lock so a contender can never delete a lock it does not own.
  withIndexLock(fn) {
    ensurePrivateDir(this.runsDir);
    const handle = acquireIndexLock(`${this.getIndexPath()}.lock`);
    try {
      return fn();
    } finally {
      releaseIndexLock(handle);
    }
  }
  loadIndex(opts = {}) {
    const indexPath = this.getIndexPath();
    let rawText;
    try {
      rawText = fs4.readFileSync(indexPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      if (opts.strict) {
        throw new Error(`Run-log index "${indexPath}" is unreadable: ${err.message}`);
      }
      return [];
    }
    return parseIndexRecords(rawText, opts.strict === true, indexPath);
  }
  getTaskRecord(taskId) {
    if (!SAFE_TASK_ID_RE2.test(taskId)) return void 0;
    return this.loadIndex().find((r2) => r2.taskId === taskId);
  }
  removeEvictedLogs(evicted, activeIds) {
    for (const item of evicted) {
      if (isProtectedRecord(item, activeIds)) continue;
      try {
        const p3 = this.getLogPath(item.taskId);
        if (fs4.existsSync(p3)) fs4.unlinkSync(p3);
      } catch {
      }
    }
  }
  saveTaskRecord(record, opts = {}) {
    if (!SAFE_TASK_ID_RE2.test(record.taskId)) return;
    try {
      this.withIndexLock(() => {
        const activeIds = this.getActiveTaskIds?.() ?? /* @__PURE__ */ new Set();
        const existing = this.loadIndex({ strict: true }).filter((r2) => r2.taskId !== record.taskId);
        const sanitized = sanitizeRecord(record);
        const sorted = [sanitized, ...existing].sort(
          (a3, b2) => (b2.updatedAt ?? b2.startedAt ?? 0) - (a3.updatedAt ?? a3.startedAt ?? 0)
        );
        const { retained: partitioned, logPruned } = partitionRecords(sorted, activeIds, this.maxRetainedRuns, this.hotLogLimit);
        const retained = enforceIndexByteBudget(partitioned, MAX_INDEX_BYTES, activeIds);
        writeFileAtomicPrivate(this.getIndexPath(), `${JSON.stringify(retained, null, 2)}
`);
        this.removeEvictedLogs(logPruned, activeIds);
      });
    } catch (err) {
      if (!opts.strict) return;
      throw new Error(
        `Failed to durably persist task "${record.taskId}" to run-log index: ${redactText(err instanceof Error ? err.message : String(err))}`
      );
    }
  }
  append(taskId, entry) {
    ensurePrivateDir(this.runsDir);
    const filePath = this.getLogPath(taskId);
    const isNewFile = !fs4.existsSync(filePath);
    const sanitized = {
      ts: entry.ts,
      type: entry.type,
      ...entry.summary !== void 0 ? { summary: redactText(entry.summary) } : {},
      ...entry.data !== void 0 ? { data: redactValue(entry.data) } : {}
    };
    const line = `${JSON.stringify(sanitized)}
`;
    fs4.appendFileSync(filePath, line, { encoding: "utf8", mode: 384 });
    if (isNewFile) {
      if (process.platform !== "win32") {
        try {
          fs4.chmodSync(filePath, 384);
        } catch {
        }
      }
      this.pruneOldRuns(taskId);
    }
    return filePath;
  }
  listLogFiles(protectTaskId) {
    return fs4.readdirSync(this.runsDir).filter((f3) => f3.endsWith(".jsonl") && !f3.startsWith("collab-")).map((f3) => {
      const full = path3.join(this.runsDir, f3);
      const taskId = f3.slice(0, -".jsonl".length);
      return { full, taskId, mtimeMs: fs4.statSync(full).mtimeMs };
    }).sort((a3, b2) => {
      if (protectTaskId && a3.taskId === protectTaskId) return -1;
      if (protectTaskId && b2.taskId === protectTaskId) return 1;
      return b2.mtimeMs - a3.mtimeMs;
    });
  }
  pruneOldRuns(protectTaskId) {
    try {
      if (!fs4.existsSync(this.runsDir)) return;
      const activeIds = this.getActiveTaskIds?.() ?? /* @__PURE__ */ new Set();
      const indexed = this.loadIndex({ strict: true });
      const effectiveHot = Math.max(1, Math.min(this.hotLogLimit, this.maxRetainedRuns));
      const hotIndexIds = /* @__PURE__ */ new Set();
      let hotTerminal = 0;
      for (const rec of indexed) {
        if (isProtectedRecord(rec, activeIds)) {
          hotIndexIds.add(rec.taskId);
        } else if (hotTerminal < effectiveHot) {
          hotTerminal++;
          hotIndexIds.add(rec.taskId);
        }
      }
      const maxUnindexed = indexed.length > 0 ? Math.max(0, this.maxRetainedRuns - indexed.length) : this.maxRetainedRuns;
      pruneUnindexedLogs(this.listLogFiles(protectTaskId), {
        activeIds,
        retainedIndexIds: hotIndexIds,
        protectTaskId,
        maxUnindexed
      });
    } catch {
    }
  }
  readLogs(taskId, opts = {}) {
    if (taskId.startsWith("collab-")) {
      throw new Error(`Invalid taskId "${taskId}": collaboration group logs must be read through aom_collab_read.`);
    }
    const logPath = this.getLogPath(taskId);
    if (!fs4.existsSync(logPath)) {
      return { entries: [], nextCursor: 0, totalLines: 0, logPath };
    }
    const params = readLogsParams(opts);
    const state = { entries: [], tailRing: [], totalLines: 0 };
    streamLogLines(logPath, (line) => collectLogLine(line, state, params));
    return finalizeRead(state, params, logPath);
  }
};

// src/feedback.ts
import { execFile } from "node:child_process";
import crypto5 from "node:crypto";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var FEEDBACK_REPOSITORY = "huseyincig/agy-opencode-maestro";
var ALLOWED_FEEDBACK_LABELS = [
  "bug",
  "enhancement",
  "feedback",
  "telemetry",
  "permissions",
  "timeout",
  "skills"
];
var ALLOWED_LABEL_SET = new Set(ALLOWED_FEEDBACK_LABELS);
var POSIX_ABS_PATH_RE2 = /(?:^|(?<=[\s"'`(\[=:]))\/(?:opt|home|Users|root|tmp|var|srv|mnt|etc|usr|workspace|projects|Volumes|private)\/[^\s"'`)\],;]+/g;
var WIN_ABS_PATH_RE2 = /\b[A-Za-z]:\\[^\s"'`)\],;]+/g;
var REL_FILE_PATH_RE = /(?<![A-Za-z0-9_./:-])[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:-\d+)?)?/g;
var BARE_CODE_FILE_RE = /\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|swift|sql|json|jsonc|yaml|yml|toml|env|pem|key|sh|md|mdx)\b/gi;
var QUOTED_SKILL_RE = /\b((?:Requested\s+)?[Ss]kill\s+)"[^"\r\n]{1,120}"/g;
var DISALLOWED_PATH_RE = /\b(disallowed\s+path\s+)"[^"\r\n]{1,200}"/gi;
function sanitizeFeedbackText(raw) {
  let out = redactText(raw);
  out = out.replace(QUOTED_SKILL_RE, '$1"<skill>"');
  out = out.replace(DISALLOWED_PATH_RE, '$1"<file>"');
  out = out.replace(POSIX_ABS_PATH_RE2, "<path>");
  out = out.replace(WIN_ABS_PATH_RE2, "<path>");
  out = out.replace(REL_FILE_PATH_RE, "<file>");
  out = out.replace(BARE_CODE_FILE_RE, "<file>");
  return out;
}
function normalizeFeedbackLabels(labels) {
  const clean = /* @__PURE__ */ new Set();
  for (const raw of labels ?? []) {
    const l3 = raw.trim().toLowerCase();
    if (ALLOWED_LABEL_SET.has(l3)) clean.add(l3);
  }
  if (clean.size === 0) clean.add("feedback");
  return Array.from(clean).sort();
}
function computeFeedbackDraftHash(title, labels, body) {
  const payload = JSON.stringify([title, normalizeFeedbackLabels(labels), body]);
  return crypto5.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}
function buildPrefilledIssueUrl(title, labels, body) {
  const base = `https://github.com/${FEEDBACK_REPOSITORY}/issues/new`;
  const normLabels = normalizeFeedbackLabels(labels);
  const maxBodyChars = 4200;
  const boundedBody = body.length > maxBodyChars ? `${body.slice(0, maxBodyChars)}

[Draft truncated for URL length; paste full body from aom_feedback draft if needed.]` : body;
  const params = new URLSearchParams({
    title: title.slice(0, 200),
    labels: normLabels.join(","),
    body: boundedBody
  });
  return `${base}?${params.toString()}`;
}
function selectTasksForFeedback(opts) {
  const all = opts.runLogs.loadIndex();
  if (opts.taskIds && opts.taskIds.length > 0) {
    const wanted = new Set(opts.taskIds.map((id) => id.trim()).filter(Boolean));
    return all.filter((r2) => wanted.has(r2.taskId)).slice(0, 50);
  }
  const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 25)));
  const cutoff = opts.sinceHours ? Date.now() - opts.sinceHours * 36e5 : 0;
  return all.filter((r2) => !cutoff || (r2.startedAt ?? 0) >= cutoff).slice(0, limit);
}
function countPermissionRejections(runLogs, taskId) {
  try {
    const page = runLogs.readLogs(taskId, { tail: 200 });
    return page.entries.filter((e2) => e2.type === "permission.rejected").length;
  } catch {
    return 0;
  }
}
function inc(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}
function createEmptyAnomalies() {
  return {
    timeouts: 0,
    timeoutPhases: {},
    boundaryViolations: 0,
    permissionRejections: 0,
    needsInput: 0,
    skillTruncations: 0,
    missingSkills: 0,
    verificationGaps: 0,
    providerOrQuotaWarnings: 0
  };
}
function recordTaskWarnings(warnings, anomalies) {
  for (const w3 of warnings) {
    if (/was truncated to \d+ chars/i.test(w3)) anomalies.skillTruncations++;
    if (/was not found in project, global, or OpenCode skill catalogs/i.test(w3)) anomalies.missingSkills++;
    if (/quota|rate-limit|cooldown|fallback|recovered from \d+ intermediate/i.test(w3)) {
      anomalies.providerOrQuotaWarnings++;
    }
  }
}
function recordTimeoutAndBoundary(r2, anomalies, samples) {
  const err = r2.error ?? "";
  if (r2.status === "timed_out" || /timed out/i.test(err)) {
    anomalies.timeouts++;
    const phaseMatch = err.match(/phase=([a-z_]+)/i);
    inc(anomalies.timeoutPhases, phaseMatch?.[1] ?? "unknown");
    if (err) samples.add(`timeout (${r2.role}): ${sanitizeFeedbackText(err).slice(0, 160)}`);
  }
  const hasBoundary = /boundary violation/i.test(err) || (r2.warnings ?? []).some((w3) => /BOUNDARY VIOLATION/i.test(w3));
  if (hasBoundary) {
    anomalies.boundaryViolations++;
    if (err) samples.add(`boundary_violation (${r2.role}): ${sanitizeFeedbackText(err).slice(0, 160)}`);
  }
}
function recordVerificationGap(r2, anomalies) {
  if (r2.baseRole !== "coder" && r2.baseRole !== "designer") return;
  const ver = r2.structured?.verification ?? r2.verification;
  if (ver && (ver.verifiedByToolEvents === false || ver.ok === false)) {
    anomalies.verificationGaps++;
  }
}
function analyzeTasks(runLogs, tasks) {
  const statusCounts = {};
  const roleCounts = {};
  const modelCounts = {};
  const anomalies = createEmptyAnomalies();
  const samples = /* @__PURE__ */ new Set();
  let fallbackCount = 0;
  let totalTokens = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalInputAndCache = 0;
  for (const r2 of tasks) {
    inc(statusCounts, r2.status);
    inc(roleCounts, r2.role);
    if (r2.modelUsed) inc(modelCounts, r2.modelUsed);
    if (r2.fallbackUsed) fallbackCount++;
    if (r2.tokens) {
      totalTokens += r2.tokens.total ?? 0;
      totalCacheRead += r2.tokens.cacheRead ?? 0;
      totalCacheWrite += r2.tokens.cacheWrite ?? 0;
      totalInputAndCache += (r2.tokens.input ?? 0) + (r2.tokens.cacheRead ?? 0);
    }
    recordTimeoutAndBoundary(r2, anomalies, samples);
    if (r2.status === "needs_input" || (r2.error ?? "").includes("waiting for input")) {
      anomalies.needsInput++;
    }
    anomalies.permissionRejections += typeof r2.permissionRejectionCount === "number" ? r2.permissionRejectionCount : countPermissionRejections(runLogs, r2.taskId);
    recordTaskWarnings(r2.warnings ?? [], anomalies);
    recordVerificationGap(r2, anomalies);
  }
  const cacheHitPercent = totalInputAndCache > 0 ? Math.round(totalCacheRead / totalInputAndCache * 1e3) / 10 : null;
  return {
    summary: {
      analyzedTasks: tasks.length,
      statusCounts,
      roleCounts,
      modelCounts,
      fallbackCount,
      totalTokens,
      cacheWriteTokens: totalCacheWrite,
      cacheHitPercent,
      anomalies
    },
    diagnosticSamples: Array.from(samples).slice(0, 8)
  };
}
var ANOMALY_TOPIC_RULES = [
  { match: (a3) => a3.timeouts > 0, labels: ["timeout", "bug"], topic: "timeouts" },
  { match: (a3) => a3.boundaryViolations > 0, labels: ["permissions", "bug"], topic: "boundary_violation" },
  { match: (a3) => a3.permissionRejections > 0, labels: ["permissions"], topic: "permission rejections" },
  { match: (a3) => a3.skillTruncations > 0 || a3.missingSkills > 0, labels: ["skills"], topic: "skill discovery/limits" },
  { match: (a3) => a3.verificationGaps > 0, labels: ["telemetry"], topic: "verification telemetry" }
];
function buildAutoTitleAndLabels(summary, customTitle) {
  const labels = /* @__PURE__ */ new Set(["feedback"]);
  const topics = [];
  for (const rule of ANOMALY_TOPIC_RULES) {
    if (!rule.match(summary.anomalies)) continue;
    for (const lbl of rule.labels) labels.add(lbl);
    topics.push(rule.topic);
  }
  const trimmed = customTitle?.trim() ?? "";
  const autoTitle = topics.length > 0 ? `AOM feedback (v${PLUGIN_VERSION}): ${topics.slice(0, 3).join(", ")}` : `AOM feedback (v${PLUGIN_VERSION}): runtime report`;
  const title = trimmed ? sanitizeFeedbackText(trimmed).slice(0, 180) : autoTitle;
  return { title, labels: normalizeFeedbackLabels(Array.from(labels)) };
}
function formatCounts(map, sep = ": ", fallback = "none") {
  const entries = Object.entries(map);
  return entries.length > 0 ? entries.map(([k3, v3]) => `${k3}${sep}${v3}`).join(", ") : fallback;
}
function renderFeedbackBody(summary, opencodeVersion, samples, userNotes) {
  const a3 = summary.anomalies;
  const phaseStr = formatCounts(a3.timeoutPhases, "=", "");
  const cacheBits = [];
  if (summary.cacheHitPercent !== null) cacheBits.push(`prompt cache hit: ${summary.cacheHitPercent}%`);
  if (summary.cacheWriteTokens > 0) cacheBits.push(`cache write: ${summary.cacheWriteTokens.toLocaleString("en-US")}`);
  const cacheSuffix = cacheBits.length > 0 ? ` (${cacheBits.join(", ")})` : "";
  const lines = [
    "## Environment",
    `- **AOM version:** \`${PLUGIN_VERSION}\``,
    `- **OpenCode version:** \`${opencodeVersion || "unknown"}\``,
    `- **Node.js:** \`${process.version}\` (${process.platform}/${process.arch})`,
    "",
    "## Project-Agnostic Run Telemetry",
    `- **Analyzed tasks:** ${summary.analyzedTasks}`,
    `- **Statuses:** ${formatCounts(summary.statusCounts)}`,
    `- **Roles:** ${formatCounts(summary.roleCounts)}`,
    `- **Fallbacks used:** ${summary.fallbackCount}`,
    `- **Total tokens:** ${summary.totalTokens.toLocaleString("en-US")}${cacheSuffix}`,
    "",
    "## Detected AOM Anomalies",
    `- **Timeouts:** ${a3.timeouts}${phaseStr ? ` (${phaseStr})` : ""}`,
    `- **Boundary violations:** ${a3.boundaryViolations}`,
    `- **Permission rejections:** ${a3.permissionRejections}`,
    `- **Needs input pauses:** ${a3.needsInput}`,
    `- **Skill truncations:** ${a3.skillTruncations}`,
    `- **Missing skill warnings:** ${a3.missingSkills}`,
    `- **Verification telemetry gaps:** ${a3.verificationGaps}`,
    `- **Provider / quota / recovery warnings:** ${a3.providerOrQuotaWarnings}`
  ];
  if (samples.length > 0) {
    lines.push("", "## Anonymized Error Patterns", ...samples.map((s3) => `- ${s3}`));
  }
  const cleanNotes = userNotes?.trim() ?? "";
  if (cleanNotes) {
    lines.push("", "## Additional Notes", sanitizeFeedbackText(cleanNotes).slice(0, 3e3));
  }
  lines.push(
    "",
    "---",
    "_Generated via `aom_feedback` (project-agnostic sanitized report; workspace paths, source code, prompts, and secrets excluded)._"
  );
  return lines.join("\n");
}
function hasAnyFeedbackAnomaly(a3) {
  return [
    a3.timeouts,
    a3.boundaryViolations,
    a3.permissionRejections,
    a3.needsInput,
    a3.skillTruncations,
    a3.missingSkills,
    a3.verificationGaps,
    a3.providerOrQuotaWarnings
  ].some((n2) => n2 > 0);
}
function buildFeedbackDraft(opts) {
  const tasks = selectTasksForFeedback(opts);
  const { summary, diagnosticSamples } = analyzeTasks(opts.runLogs, tasks);
  const hasFindings = hasAnyFeedbackAnomaly(summary.anomalies) || Boolean(opts.userNotes?.trim());
  const { title, labels } = buildAutoTitleAndLabels(summary, opts.title);
  const body = renderFeedbackBody(summary, opts.opencodeVersion, diagnosticSamples, opts.userNotes);
  const draftHash = computeFeedbackDraftHash(title, labels, body);
  const prefilledIssueUrl = buildPrefilledIssueUrl(title, labels, body);
  return {
    mode: "draft",
    repository: FEEDBACK_REPOSITORY,
    hasFindings,
    draftHash,
    title,
    labels,
    body,
    summary,
    prefilledIssueUrl,
    nextStep: 'Present this sanitized draft to the user for review. Only after explicit user approval, call aom_feedback({ action: "submit", confirmSubmit: true, draftHash, title, labels, body }) or open prefilledIssueUrl.'
  };
}

// src/control-center/readers/logs.ts
import fs5 from "node:fs";
import path4 from "node:path";
var LOG_TASK_ID_RE = /^tsk_[A-Za-z0-9_-]{1,80}$/;
var MAX_LOG_BYTES = 32 * 1024 * 1024;
var LOG_PAGE_MAX_BYTES = 256 * 1024;
var LOG_PAGE_MAX_LINES = 200;
var LOG_PAGE_DEFAULT_LINES = 200;
var LogTooLargeError = class extends ApiError {
  sizeBytes;
  constructor(sizeBytes) {
    super("log_too_large", `Task log exceeds the ${MAX_LOG_BYTES} byte limit`);
    this.name = "LogTooLargeError";
    this.sizeBytes = sizeBytes;
  }
};
function encodeCursor(byteOffset) {
  return String(Math.max(0, Math.trunc(byteOffset)));
}
function decodeCursor(cursor, fileSize) {
  if (cursor === void 0 || cursor === null || cursor === "") return null;
  const raw = String(cursor).trim();
  const versioned = /^v1:(\d+):(\d+)$/.exec(raw);
  const digits = versioned ? versioned[2] : /^\d+$/.test(raw) ? raw : null;
  if (digits === null) throw new ApiError("validation", "Invalid log cursor");
  const offset = Number.parseInt(digits, 10);
  if (!Number.isFinite(offset) || offset < 0) throw new ApiError("validation", "Invalid log cursor");
  return Math.min(offset, fileSize);
}
function clampLimit(limit) {
  if (limit === void 0 || !Number.isFinite(limit)) return LOG_PAGE_DEFAULT_LINES;
  return Math.max(1, Math.min(LOG_PAGE_MAX_LINES, Math.trunc(limit)));
}
function redactStrings(value, seen) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactStrings(item, seen));
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = redactStrings(child, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function splitWindowLines(buf, windowStart) {
  const lines = [];
  let start = 0;
  for (let i3 = 0; i3 < buf.length; i3++) {
    if (buf[i3] === 10) {
      lines.push({
        start: windowStart + start,
        end: windowStart + i3 + 1,
        raw: buf.toString("utf8", start, i3).replace(/\r$/, ""),
        terminated: true
      });
      start = i3 + 1;
    }
  }
  if (start < buf.length) {
    lines.push({
      start: windowStart + start,
      end: windowStart + buf.length,
      raw: buf.toString("utf8", start, buf.length).replace(/\r$/, ""),
      terminated: false
    });
  }
  return lines;
}
function readWindow(fd, start, length) {
  const buf = Buffer.allocUnsafe(Math.max(0, length));
  let read = 0;
  while (read < length) {
    const n2 = fs5.readSync(fd, buf, read, length - read, start + read);
    if (n2 <= 0) break;
    read += n2;
  }
  return buf.subarray(0, read);
}
function byteBefore(fd, offset) {
  if (offset <= 0) return -1;
  const one = Buffer.allocUnsafe(1);
  const n2 = fs5.readSync(fd, one, 0, 1, offset - 1);
  return n2 === 1 ? one[0] : -1;
}
function parseEntry(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return redactStrings(parsed, /* @__PURE__ */ new Set());
  } catch {
    return null;
  }
}
function readTaskLogPage(runsDir, taskId, opts = {}) {
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new ApiError("validation", "runsDir is required");
  }
  if (typeof taskId !== "string" || !LOG_TASK_ID_RE.test(taskId)) {
    throw new ApiError("validation", "Invalid taskId");
  }
  const filePath = path4.join(runsDir, `${taskId}.jsonl`);
  let stat;
  try {
    stat = fs5.statSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        entries: [],
        nextCursor: null,
        prevCursor: null,
        truncated: false,
        totalSizeBytes: 0,
        storageTier: "cold"
      };
    }
    throw new ApiError("source_unavailable", "Task log is unavailable");
  }
  if (!stat.isFile()) {
    throw new ApiError("source_unavailable", "Task log is unavailable");
  }
  const totalSizeBytes = stat.size;
  if (totalSizeBytes > MAX_LOG_BYTES) throw new LogTooLargeError(totalSizeBytes);
  const limit = clampLimit(opts.limit);
  const typeFilter = opts.types && opts.types.length > 0 ? new Set(opts.types.map((t2) => String(t2))) : null;
  const cursorOffset = decodeCursor(opts.cursor, totalSizeBytes);
  const isTail = opts.tail === true;
  const windowEnd = isTail ? cursorOffset ?? totalSizeBytes : totalSizeBytes;
  const windowStart = isTail ? Math.max(0, windowEnd - LOG_PAGE_MAX_BYTES) : cursorOffset ?? 0;
  const readLength = Math.min(LOG_PAGE_MAX_BYTES, Math.max(0, windowEnd - windowStart));
  let fd = null;
  try {
    fd = fs5.openSync(filePath, "r");
    const buf = readWindow(fd, windowStart, readLength);
    const firstComplete = windowStart === 0 || byteBefore(fd, windowStart) === 10;
    const lines = splitWindowLines(buf, windowStart);
    const atEof = windowStart + buf.length >= totalSizeBytes;
    const matches = [];
    let pageEnd = windowStart;
    let lastScannedEnd = windowStart;
    if (!isTail && firstComplete && lines.length === 1 && !lines[0].terminated && !atEof) {
      lastScannedEnd = windowStart + buf.length;
    }
    for (let i3 = 0; i3 < lines.length; i3++) {
      const line = lines[i3];
      if (i3 === 0 && !firstComplete) continue;
      if (!line.terminated && !atEof) continue;
      lastScannedEnd = line.end;
      const entry = parseEntry(line.raw);
      if (!entry) continue;
      if (typeFilter && (typeof entry.type !== "string" || !typeFilter.has(entry.type))) continue;
      matches.push({ start: line.start, end: line.end, entry });
      pageEnd = line.end;
      if (!isTail && matches.length >= limit) break;
    }
    if (isTail) {
      const page = matches.slice(-limit);
      const first2 = page[0];
      const prevCursor2 = first2 && first2.start > 0 ? encodeCursor(first2.start) : null;
      const nextCursor2 = windowEnd < totalSizeBytes ? encodeCursor(windowEnd) : null;
      return {
        entries: page.map((m3) => m3.entry),
        nextCursor: nextCursor2,
        prevCursor: prevCursor2,
        truncated: prevCursor2 !== null || nextCursor2 !== null,
        totalSizeBytes,
        storageTier: "hot"
      };
    }
    const first = matches[0];
    const prevCursor = first && first.start > 0 ? encodeCursor(first.start) : null;
    const reachedLimit = matches.length >= limit;
    const scanEnd = reachedLimit ? pageEnd : lastScannedEnd;
    const nextCursor = scanEnd < totalSizeBytes ? encodeCursor(scanEnd) : null;
    return {
      entries: matches.map((m3) => m3.entry),
      nextCursor,
      prevCursor,
      truncated: nextCursor !== null || prevCursor !== null,
      totalSizeBytes,
      storageTier: "hot"
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError("source_unavailable", "Task log is unavailable");
  } finally {
    if (fd !== null) {
      try {
        fs5.closeSync(fd);
      } catch {
      }
    }
  }
}

// src/control-center/readers/collab.ts
import fs6 from "node:fs";
import path5 from "node:path";
var COLLAB_GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
var COLLAB_MAX_BYTES = 256 * 1024;
var COLLAB_CACHE_MAX_ENTRIES = 32;
var VALID_KINDS = /* @__PURE__ */ new Set(["evidence", "inform", "question", "answer", "blocker"]);
function assertValidGroupId(groupId) {
  if (typeof groupId !== "string" || !COLLAB_GROUP_ID_RE.test(groupId)) {
    throw new ApiError("validation", "Invalid collaboration groupId");
  }
}
function redactStrings2(value, seen) {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactStrings2(item, seen));
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = redactStrings2(child, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function cloneResult(result) {
  try {
    return structuredClone(result);
  } catch {
    return JSON.parse(JSON.stringify(result));
  }
}
function toEntry(parsed, groupId) {
  const from = parsed.from;
  if (typeof parsed.id !== "string" || typeof parsed.groupId !== "string" || parsed.groupId !== groupId || !from || typeof from !== "object" || typeof from.role !== "string" || typeof parsed.kind !== "string" || !VALID_KINDS.has(parsed.kind) || typeof parsed.text !== "string" || typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)) {
    return null;
  }
  return redactStrings2(parsed, /* @__PURE__ */ new Set());
}
function emptyResult(groupId, totalSizeBytes, truncated) {
  return {
    groupId,
    entries: [],
    unresolvedQuestions: [],
    unresolvedBlockers: [],
    questions: [],
    blockers: [],
    unresolvedQuestionCount: 0,
    blockerCount: 0,
    entryCount: 0,
    historical: true,
    status: "closed",
    truncated,
    totalSizeBytes
  };
}
function createCollabReader(runsDir) {
  if (typeof runsDir !== "string" || !runsDir.trim()) {
    throw new ApiError("validation", "runsDir is required");
  }
  const cache3 = /* @__PURE__ */ new Map();
  function cacheGet(key) {
    const slot = cache3.get(key);
    if (!slot) return void 0;
    cache3.delete(key);
    cache3.set(key, slot);
    return cloneResult(slot.result);
  }
  function cachePut(key, groupId, result) {
    for (const existing of [...cache3.keys()]) {
      if (cache3.get(existing)?.groupId === groupId) cache3.delete(existing);
    }
    cache3.set(key, { groupId, result: cloneResult(result) });
    while (cache3.size > COLLAB_CACHE_MAX_ENTRIES) {
      const oldest = cache3.keys().next().value;
      cache3.delete(oldest);
    }
  }
  function readGroup(groupId) {
    assertValidGroupId(groupId);
    const filePath = path5.join(runsDir, `collab-${groupId}.jsonl`);
    let stat;
    try {
      stat = fs6.statSync(filePath);
    } catch (err) {
      if (err?.code === "ENOENT") return emptyResult(groupId, 0, false);
      throw new ApiError("source_unavailable", "Collaboration log is unavailable");
    }
    if (!stat.isFile()) return emptyResult(groupId, 0, false);
    const cacheKey = `${groupId}:${stat.mtimeMs}:${stat.size}`;
    const hit = cacheGet(cacheKey);
    if (hit) return hit;
    const totalSizeBytes = stat.size;
    const truncated = totalSizeBytes > COLLAB_MAX_BYTES;
    const readLength = Math.min(COLLAB_MAX_BYTES, totalSizeBytes);
    let fd = null;
    try {
      fd = fs6.openSync(filePath, "r");
      const buf = Buffer.allocUnsafe(readLength);
      let read = 0;
      while (read < readLength) {
        const n2 = fs6.readSync(fd, buf, read, readLength - read, read);
        if (n2 <= 0) break;
        read += n2;
      }
      const text = buf.subarray(0, read).toString("utf8");
      const rawLines = text.split("\n");
      if (truncated && rawLines.length > 0) rawLines.pop();
      const entries = [];
      const byId = /* @__PURE__ */ new Map();
      for (const line of rawLines) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const entry = toEntry(parsed, groupId);
        if (!entry) continue;
        entries.push(entry);
        byId.set(entry.id, entry);
      }
      for (const entry of entries) {
        if (typeof entry.supersedes === "string") {
          const prev = byId.get(entry.supersedes);
          if (prev) prev.supersededBy = entry.id;
        }
      }
      const answered = new Set(
        entries.filter((e2) => e2.kind === "answer" && !e2.supersededBy && typeof e2.replyTo === "string").map((e2) => e2.replyTo)
      );
      const unresolvedQuestions = entries.filter(
        (e2) => e2.kind === "question" && !e2.supersededBy && !answered.has(e2.id)
      );
      const unresolvedBlockers = entries.filter((e2) => e2.kind === "blocker" && !e2.supersededBy);
      const result = {
        groupId,
        entries,
        unresolvedQuestions,
        unresolvedBlockers,
        questions: unresolvedQuestions,
        blockers: unresolvedBlockers,
        unresolvedQuestionCount: unresolvedQuestions.length,
        blockerCount: unresolvedBlockers.length,
        entryCount: entries.length,
        historical: true,
        status: "closed",
        truncated,
        totalSizeBytes
      };
      cachePut(cacheKey, groupId, result);
      return cloneResult(result);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError("source_unavailable", "Collaboration log is unavailable");
    } finally {
      if (fd !== null) {
        try {
          fs6.closeSync(fd);
        } catch {
        }
      }
    }
  }
  return {
    readGroup,
    read: readGroup,
    get: readGroup,
    getGroup: readGroup,
    load: readGroup,
    clearCache() {
      cache3.clear();
    },
    cacheSize() {
      return cache3.size;
    }
  };
}

// src/control-center/readers/locks.ts
import fs7 from "node:fs";
import path6 from "node:path";
var LEASE_MAX_BYTES_PER_FILE = 256 * 1024;
var LEASE_MAX_SCOPES = 50;
var cache = /* @__PURE__ */ new Map();
function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function strField(rec, ...keys) {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return void 0;
}
function numField(rec, ...keys) {
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const asNum = Number(value);
      if (Number.isFinite(asNum)) return asNum;
      const asDate = Date.parse(value);
      if (Number.isFinite(asDate)) return asDate;
    }
  }
  return void 0;
}
function boolField(rec, ...keys) {
  for (const key of keys) {
    if (typeof rec[key] === "boolean") return rec[key];
  }
  return false;
}
function scopeField(rec) {
  for (const key of ["canonicalScopes", "writeScope", "scopes"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) return [value];
    if (Array.isArray(value)) {
      return value.filter((s3) => typeof s3 === "string").slice(0, LEASE_MAX_SCOPES).map((s3) => redactText(s3).slice(0, 2e3));
    }
  }
  return [];
}
function workspaceNameFor(rec, lockRoot) {
  const explicit = strField(rec, "workspaceName", "workspace");
  if (explicit) return redactText(explicit).slice(0, 200);
  const source = strField(rec, "canonicalDir") ?? lockRoot;
  const base = path6.basename(source.replace(/\\/g, "/"));
  const name = base && base !== "/" && base !== "." ? base : "workspace";
  return redactText(name).slice(0, 200);
}
function toSummary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw;
  const ownerPid = numField(rec, "pid", "ownerPid");
  const taskId = strField(rec, "taskId");
  const lockRootRaw = strField(rec, "lockRoot") ?? strField(rec, "canonicalDir");
  if (ownerPid === void 0 || !taskId && !lockRootRaw) return null;
  const leaseId = strField(rec, "leaseId", "id");
  const acquiredAt = numField(rec, "startedAt", "acquiredAt") ?? 0;
  const summary = {
    ...leaseId ? { leaseId: redactText(leaseId).slice(0, 200) } : {},
    lockRoot: redactText(lockRootRaw ?? "").slice(0, 2e3),
    workspaceName: workspaceNameFor(rec, lockRootRaw ?? ""),
    taskId: redactText(taskId ?? "").slice(0, 200),
    ownerPid,
    ownerInstanceId: redactText(strField(rec, "instanceId", "ownerInstanceId") ?? "").slice(0, 200),
    acquiredAt,
    reconciling: boolField(rec, "needsReconciliation", "reconciling"),
    stale: !isPidAlive(ownerPid),
    writeScope: scopeField(rec)
  };
  return summary;
}
function cloneSummaries(summaries) {
  return summaries.map((s3) => ({ ...s3, writeScope: [...s3.writeScope] }));
}
function parseLeaseFile(filePath) {
  let rawText;
  try {
    rawText = fs7.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const records = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  const summaries = [];
  for (const record of records) {
    const summary = toSummary(record);
    if (summary) summaries.push(summary);
  }
  return summaries;
}
function readLeaseFileWithStamp(filePath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let before;
    try {
      before = fs7.statSync(filePath);
    } catch {
      return { summaries: null, stamp: null };
    }
    if (!before.isFile() || before.size > LEASE_MAX_BYTES_PER_FILE) {
      return { summaries: null, stamp: null };
    }
    const summaries = parseLeaseFile(filePath);
    let after = null;
    try {
      after = fs7.statSync(filePath);
    } catch {
      after = null;
    }
    const unchanged = after !== null && after.mtimeMs === before.mtimeMs && after.size === before.size && after.ino === before.ino;
    if (unchanged || attempt === 1) {
      return {
        summaries,
        stamp: summaries ? { mtimeMs: before.mtimeMs, size: before.size, ino: before.ino, summaries } : null
      };
    }
  }
  return { summaries: null, stamp: null };
}
function readActiveLeases(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new ApiError("validation", "dataDir is required");
  }
  const locksDir = path6.join(dataDir, "locks");
  let names;
  try {
    names = fs7.readdirSync(locksDir);
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new ApiError("source_unavailable", "Lease directory is unavailable");
  }
  const files = names.filter((name) => name.endsWith(".json")).sort();
  const seenPaths = /* @__PURE__ */ new Set();
  const out = [];
  for (const name of files) {
    const filePath = path6.join(locksDir, name);
    seenPaths.add(filePath);
    let stat;
    try {
      stat = fs7.statSync(filePath);
    } catch {
      cache.delete(filePath);
      continue;
    }
    if (!stat.isFile() || stat.size > LEASE_MAX_BYTES_PER_FILE) continue;
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
      out.push(...cloneSummaries(cached.summaries));
      continue;
    }
    const { summaries, stamp } = readLeaseFileWithStamp(filePath);
    if (summaries && stamp) {
      cache.set(filePath, stamp);
      out.push(...cloneSummaries(summaries));
    } else if (cached) {
      out.push(...cloneSummaries(cached.summaries));
    }
  }
  for (const key of [...cache.keys()]) {
    if (!seenPaths.has(key)) cache.delete(key);
  }
  out.sort((a3, b2) => a3.acquiredAt - b2.acquiredAt || String(a3.leaseId ?? "").localeCompare(String(b2.leaseId ?? "")));
  return out;
}

// src/control-center/readers/worktrees.ts
import path9 from "node:path";

// src/git-env.ts
function readonlyGitEnv(base = process.env) {
  return { ...base, GIT_OPTIONAL_LOCKS: "0" };
}

// src/runner/handoff-freshness.ts
import { execFileSync } from "node:child_process";
import crypto6 from "node:crypto";
import fs8 from "node:fs";
import path7 from "node:path";
var MAX_FINGERPRINT_BYTES = 2 * 1024 * 1024;
function normalizeEvidencePath(raw) {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}
function readShortGitHeadSync(cwd) {
  if (!cwd || !fs8.existsSync(cwd)) return void 0;
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 400,
      stdio: ["ignore", "pipe", "ignore"],
      env: readonlyGitEnv()
    }).trim();
    return out || void 0;
  } catch {
    return void 0;
  }
}
function computeFileFingerprint(rootDir, relPath, maxMtimeMs) {
  const norm = normalizeEvidencePath(relPath);
  if (!norm || path7.isAbsolute(norm)) return null;
  const abs = path7.resolve(rootDir, norm);
  if (!isPathInsideDir(abs, rootDir)) return null;
  let fd = null;
  try {
    const nonBlock = typeof fs8.constants.O_NONBLOCK === "number" ? fs8.constants.O_NONBLOCK : 0;
    fd = fs8.openSync(abs, fs8.constants.O_RDONLY | nonBlock);
    const st = fs8.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FINGERPRINT_BYTES) return null;
    if (maxMtimeMs !== void 0 && st.mtimeMs >= maxMtimeMs) return null;
    const buf = fs8.readFileSync(fd);
    return crypto6.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs8.closeSync(fd);
      } catch {
      }
    }
  }
}
function classifyEvidenceFreshness(opts) {
  if (opts.artifactScope === "isolated-worktree") return "isolated";
  if (!opts.consumerCwd || opts.artifactScope === "unknown") return "unverified";
  const norm = normalizeEvidencePath(opts.filePath);
  if (!norm || path7.isAbsolute(norm)) return "unverified";
  const abs = path7.resolve(opts.consumerCwd, norm);
  if (!isPathInsideDir(abs, opts.consumerCwd)) return "unverified";
  if (!fs8.existsSync(abs)) return "missing";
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

// src/runner/worktree-status.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import fs9 from "node:fs";
import path8 from "node:path";
function parsePorcelainZ(statusOut) {
  const changed = [];
  const tokens = statusOut.split("\0");
  for (let i3 = 0; i3 < tokens.length; i3++) {
    const entry = tokens[i3];
    if (!entry || entry.length < 4) continue;
    const statusXY = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (statusXY.includes("R") || statusXY.includes("C")) i3++;
    if (rel) changed.push(rel);
  }
  return changed;
}
function readShortHead(dir) {
  try {
    const out = execFileSync2("git", ["rev-parse", "--short", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2e3,
      env: readonlyGitEnv()
    }).trim();
    return out || void 0;
  } catch {
    return void 0;
  }
}
function deriveParentRepoFromWorktree(worktreePath) {
  try {
    const gitFile = path8.join(worktreePath, ".git");
    if (!fs9.existsSync(gitFile) || !fs9.statSync(gitFile).isFile()) return void 0;
    const match = /^gitdir:\s*(.+)$/m.exec(fs9.readFileSync(gitFile, "utf8"));
    if (!match) return void 0;
    const rawGitDir = match[1].trim();
    const gitDir = path8.isAbsolute(rawGitDir) ? rawGitDir : path8.resolve(worktreePath, rawGitDir);
    const dotGitDir = path8.dirname(path8.dirname(gitDir));
    if (path8.basename(dotGitDir) !== ".git") return void 0;
    const repoRoot = path8.dirname(dotGitDir);
    return fs9.existsSync(repoRoot) ? repoRoot : void 0;
  } catch {
    return void 0;
  }
}
function readFullHead(dir) {
  try {
    const out = execFileSync2("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2e3,
      env: readonlyGitEnv()
    }).trim();
    return out || void 0;
  } catch {
    return void 0;
  }
}
function countUnintegratedCommits(worktreePath, targetHeadFull) {
  if (!targetHeadFull) return void 0;
  try {
    const out = execFileSync2("git", ["rev-list", "--count", "HEAD", "--not", targetHeadFull], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3e3,
      env: readonlyGitEnv()
    }).trim();
    const count = Number.parseInt(out, 10);
    return Number.isFinite(count) && count >= 0 ? count : void 0;
  } catch {
    return void 0;
  }
}
function readDirtyStatus(worktreePath) {
  try {
    const statusOut = execFileSync2("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3e3,
      env: readonlyGitEnv()
    });
    return { ok: true, changedFiles: parsePorcelainZ(statusOut) };
  } catch {
    return { ok: false, changedFiles: [] };
  }
}
function describeWorktreeStatus(opts) {
  const status = readDirtyStatus(opts.worktreePath);
  const parentRepo = deriveParentRepoFromWorktree(opts.worktreePath);
  const currentMainHead = parentRepo ? readShortHead(parentRepo) : void 0;
  const parentHeadFull = parentRepo ? readFullHead(parentRepo) : void 0;
  const unintegratedCommitCount = status.ok ? countUnintegratedCommits(opts.worktreePath, parentHeadFull) : void 0;
  const baseRevision = opts.baseRevision ?? (status.ok ? readShortHead(opts.worktreePath) : void 0);
  const headDrifted = baseRevision && currentMainHead ? baseRevision !== currentMainHead : void 0;
  let integrationState;
  if (opts.isActiveTask) {
    integrationState = "active";
  } else if (!status.ok || unintegratedCommitCount === void 0) {
    integrationState = "unknown";
  } else if (status.changedFiles.length > 0) {
    integrationState = "isolated_changes_pending";
  } else if (unintegratedCommitCount > 0) {
    integrationState = "unintegrated_commits";
  } else {
    integrationState = "clean_empty";
  }
  return {
    taskId: opts.taskId,
    worktreePath: opts.worktreePath,
    dirty: !status.ok || status.changedFiles.length > 0,
    changedFiles: status.changedFiles,
    ...opts.worktreeBase ? { worktreeBase: opts.worktreeBase } : {},
    ...baseRevision ? { baseRevision } : {},
    ...currentMainHead ? { currentMainHead } : {},
    ...headDrifted !== void 0 ? { headDrifted } : {},
    ...unintegratedCommitCount !== void 0 ? { unintegratedCommitCount } : {},
    integrationState
  };
}

// src/control-center/readers/worktrees.ts
var WORKTREE_CACHE_TTL_MS = 3e4;
var WORKTREE_REFRESH_COOLDOWN_MS = 5e3;
function positiveMs(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}
function parseArgs(args) {
  let request;
  const [first, second, third] = args;
  if (first && typeof first === "object" && !Array.isArray(first)) {
    request = { ...first };
  } else {
    const opts = second && typeof second === "object" && !Array.isArray(second) ? second : third && typeof third === "object" && !Array.isArray(third) ? third : {};
    request = {
      taskId: typeof first === "string" ? first : "",
      worktreePath: typeof second === "string" ? second : typeof opts.worktreePath === "string" ? opts.worktreePath : "",
      ...opts
    };
  }
  if (typeof request.taskId !== "string" || !request.taskId.trim() || /[\0\r\n]/.test(request.taskId)) {
    throw new ApiError("validation", "Invalid taskId");
  }
  if (typeof request.worktreePath !== "string" || !request.worktreePath.trim() || /[\0\r\n]/.test(request.worktreePath)) {
    throw new ApiError("validation", "A worktreePath is required");
  }
  return request;
}
function createWorktreeInspector(options = {}) {
  const now = options.now ?? (() => Date.now());
  const ttlMs = positiveMs(options.cacheTtlMs, WORKTREE_CACHE_TTL_MS);
  const cooldownMs = positiveMs(options.refreshCooldownMs, WORKTREE_REFRESH_COOLDOWN_MS);
  const cache3 = /* @__PURE__ */ new Map();
  const inFlight = /* @__PURE__ */ new Map();
  let queueTail = Promise.resolve();
  function schedule(fn) {
    const run = queueTail.then(fn);
    queueTail = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  function cachedHit(request) {
    const slot = cache3.get(request.taskId);
    if (!slot || slot.worktreePath !== request.worktreePath) return void 0;
    const age = now() - slot.computedAt;
    const wantsRefresh = request.refresh === true || request.forceRefresh === true || request.force === true;
    if (age < 0) return { ...slot.result, cached: true };
    if (age < ttlMs) {
      if (wantsRefresh && age >= cooldownMs) return void 0;
      return { ...slot.result, cached: true };
    }
    if (wantsRefresh && age < cooldownMs) return { ...slot.result, cached: true };
    return void 0;
  }
  function compute(request) {
    if (readonlyGitEnv().GIT_OPTIONAL_LOCKS !== "0") {
      throw new ApiError("source_unavailable", "Read-only git environment is unavailable");
    }
    const info = describeWorktreeStatus({
      taskId: request.taskId,
      worktreePath: request.worktreePath,
      ...request.worktreeBase ? { worktreeBase: request.worktreeBase } : {},
      ...request.baseRevision ? { baseRevision: request.baseRevision } : {},
      ...request.isActiveTask !== void 0 ? { isActiveTask: request.isActiveTask } : {}
    });
    cache3.set(request.taskId, { result: info, worktreePath: request.worktreePath, computedAt: now() });
    return { ...info, cached: false };
  }
  async function inspectWithDefaultRefresh(defaultRefresh, ...args) {
    const request = parseArgs(args);
    if (defaultRefresh) request.refresh = true;
    const hit = cachedHit(request);
    if (hit) return hit;
    const pending = inFlight.get(request.taskId);
    if (pending) return pending;
    const promise = schedule(() => {
      return cachedHit(request) ?? compute(request);
    });
    inFlight.set(request.taskId, promise);
    const cleanup = () => {
      if (inFlight.get(request.taskId) === promise) inFlight.delete(request.taskId);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }
  function inspectSync(taskId, worktreePath, opts = {}) {
    const request = parseArgs([taskId, worktreePath, opts]);
    return cachedHit(request) ?? compute(request);
  }
  const inspectAsync = (...args) => inspectWithDefaultRefresh(false, ...args);
  return {
    inspect: inspectAsync,
    getStatus: inspectAsync,
    getWorktreeStatus: inspectAsync,
    describe: inspectAsync,
    refresh: ((...args) => inspectWithDefaultRefresh(true, ...args)),
    inspectSync,
    clearCache() {
      cache3.clear();
    },
    cacheSize() {
      return cache3.size;
    },
    inFlightCount() {
      return inFlight.size;
    },
    gitEnv() {
      return readonlyGitEnv();
    }
  };
}
var OVERALL_PRECEDENCE = ["stale", "missing", "isolated", "unverified", "valid"];
function overallFreshness(perFile) {
  for (const level of OVERALL_PRECEDENCE) {
    if (perFile.includes(level)) return level;
  }
  return "unverified";
}
function samePath(a3, b2) {
  try {
    return path9.resolve(a3) === path9.resolve(b2);
  } catch {
    return a3 === b2;
  }
}
function inspectEvidenceFreshness(cwd, record) {
  const consumerCwd = typeof cwd === "string" && cwd.trim() ? cwd : record?.worktreePath ?? "";
  const currentRevision = consumerCwd ? readShortGitHeadSync(consumerCwd) : void 0;
  const normalizedFingerprints = /* @__PURE__ */ new Map();
  for (const [rawPath, fingerprint] of Object.entries(record?.fileFingerprints ?? {})) {
    const norm = normalizeEvidencePath(rawPath);
    if (norm && typeof fingerprint === "string" && fingerprint) normalizedFingerprints.set(norm, fingerprint);
  }
  const paths = [];
  const seen = /* @__PURE__ */ new Set();
  for (const raw of record?.filesChanged ?? []) {
    const norm = normalizeEvidencePath(String(raw));
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  }
  for (const norm of normalizedFingerprints.keys()) {
    if (!seen.has(norm)) {
      seen.add(norm);
      paths.push(norm);
    }
  }
  const artifactScope = record?.artifactScope ?? (record?.worktreePath && consumerCwd && !samePath(record.worktreePath, consumerCwd) ? "isolated-worktree" : "shared-workspace");
  const freshnessByFile = {};
  const files = [];
  for (const norm of paths.slice(0, 100)) {
    const freshness2 = classifyEvidenceFreshness({
      filePath: norm,
      artifactScope,
      consumerCwd: consumerCwd || void 0,
      recordedFingerprint: normalizedFingerprints.get(norm),
      recordedRevision: record?.sourceRevision,
      currentRevision
    });
    freshnessByFile[norm] = freshness2;
    files.push({ path: norm, freshness: freshness2 });
  }
  let freshness;
  if (files.length > 0) {
    freshness = overallFreshness(files.map((f3) => f3.freshness));
  } else if (record?.sourceRevision && currentRevision && record.sourceRevision !== currentRevision) {
    freshness = "stale";
  } else {
    freshness = "unverified";
  }
  return {
    freshness,
    overall: freshness,
    status: freshness,
    freshnessByFile,
    files,
    ...currentRevision ? { currentRevision } : {},
    ...record?.sourceRevision ? { sourceRevision: record.sourceRevision } : {}
  };
}

// src/control-center/metrics/stats.ts
var REASONING_ZERO_LABEL = "0 reported (provider accounting unknown \u2014 may be folded into output or omitted)";
function isFiniteNumber2(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function round1(value) {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}
function safeRatio(numerator, denominator) {
  if (!isFiniteNumber2(numerator) || !isFiniteNumber2(denominator)) return null;
  if (denominator <= 0) return null;
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}
function safePercent(numerator, denominator) {
  const ratio = safeRatio(numerator, denominator);
  if (ratio === null) return null;
  const percent = ratio * 100;
  return Number.isFinite(percent) ? round1(percent) : null;
}
function percentile(values, p3) {
  if (!isFiniteNumber2(p3)) return null;
  const sorted = values.filter((value) => isFiniteNumber2(value)).slice().sort((a3, b2) => a3 - b2);
  if (sorted.length === 0) return null;
  const clamped = Math.min(100, Math.max(0, p3));
  if (sorted.length === 1) return sorted[0] ?? null;
  const rank = clamped / 100 * (sorted.length - 1);
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const lower = sorted[lowerIndex];
  const upper = sorted[upperIndex];
  if (lower === void 0 || upper === void 0) return null;
  if (lowerIndex === upperIndex) return lower;
  const fraction = rank - lowerIndex;
  const result = lower + fraction * (upper - lower);
  return Number.isFinite(result) ? result : null;
}
function formatCount(value) {
  return Math.trunc(value).toLocaleString("en-US");
}
function formatCostDisplay(costUsd, provenance) {
  if (provenance === "measured" && isFiniteNumber2(costUsd) && costUsd >= 0) {
    if (costUsd === 0) {
      return { label: "Measured $0.00", kind: "measured_zero", value: 0 };
    }
    return {
      label: `Measured $${costUsd.toFixed(2)}`,
      kind: "measured",
      value: costUsd
    };
  }
  return { label: "Subscription / Unknown", kind: "unknown", value: null };
}
function formatReasoningNote(reasoningTokens, reasoningOmitted, _reasoningChars) {
  if (reasoningOmitted || !isFiniteNumber2(reasoningTokens) || reasoningTokens < 0) {
    return { label: "Not reported", kind: "omitted" };
  }
  if (reasoningTokens === 0) {
    return { label: REASONING_ZERO_LABEL, kind: "reported_zero" };
  }
  return { label: `${formatCount(reasoningTokens)} reported`, kind: "reported" };
}
function formatSampleDenominator(known, total) {
  const clean = (value) => isFiniteNumber2(value) ? Math.max(0, Math.trunc(value)) : 0;
  return `${clean(known)}/${clean(total)}`;
}
function computeCacheHitRate(input, cacheRead, omittedFields) {
  if (omittedFields !== void 0 && (omittedFields.includes("input") || omittedFields.includes("cacheRead"))) {
    return null;
  }
  if (!isFiniteNumber2(input) || !isFiniteNumber2(cacheRead)) return null;
  if (input < 0 || cacheRead < 0) return null;
  if (input + cacheRead <= 0) return null;
  return safePercent(cacheRead, input + cacheRead);
}

// src/control-center/metrics/aggregate.ts
var TOKEN_FIELDS2 = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
var SKILL_STAGES = ["requested", "injected", "recommended", "used"];
function finiteNum(v3) {
  return typeof v3 === "number" && Number.isFinite(v3) ? v3 : null;
}
function omittedSet(task) {
  const omitted = task.tokenPresence?.omitted;
  return new Set(Array.isArray(omitted) ? omitted.filter((x3) => typeof x3 === "string") : []);
}
function tokenValue(task, field) {
  if (omittedSet(task).has(field)) return null;
  const tokens = task.tokens;
  if (!tokens || typeof tokens !== "object") return null;
  return finiteNum(tokens[field]);
}
function metricStats(values, total) {
  const knownValues = values.filter((v3) => v3 !== null);
  const known = knownValues.length;
  const mean = known > 0 ? Math.round(knownValues.reduce((s3, v3) => s3 + v3, 0) / known * 1e3) / 1e3 : null;
  return {
    known,
    total,
    sampleDenominator: formatSampleDenominator(known, total),
    p50: percentile(knownValues, 50),
    p95: percentile(knownValues, 95),
    max: known > 0 ? Math.max(...knownValues) : null,
    mean
  };
}
function costOf(task) {
  const display = formatCostDisplay(finiteNum(task.costUsd), task.costProvenance === "measured" ? "measured" : task.costProvenance === "unknown" ? "unknown" : void 0);
  if (display.kind === "measured_zero") return { measured: 1, measuredZero: 1, unknown: 0, measuredTotal: 0 };
  if (display.kind === "measured") return { measured: 1, measuredZero: 0, unknown: 0, measuredTotal: display.value ?? 0 };
  return { measured: 0, measuredZero: 0, unknown: 1, measuredTotal: 0 };
}
function toCostAggregate(tasks) {
  let measured = 0;
  let measuredZero = 0;
  let unknown = 0;
  let total = 0;
  for (const t2 of tasks) {
    const c3 = costOf(t2);
    measured += c3.measured;
    measuredZero += c3.measuredZero;
    unknown += c3.unknown;
    total += c3.measuredTotal;
  }
  const totalTasks = tasks.length;
  return {
    measuredCount: measured,
    measuredZeroCount: measuredZero,
    unknownCount: unknown,
    totalKnown: measured,
    total: totalTasks,
    sampleDenominator: formatSampleDenominator(measured, totalTasks),
    measuredTotalUsd: measured > 0 ? Math.round(total * 100) / 100 : null
  };
}
function groupStats(tasks) {
  const total = tasks.length;
  const statusCounts = {};
  let fallbackCount = 0;
  let fallbackKnown = 0;
  let verificationKnown = 0;
  let verificationOk = 0;
  let verifiedByToolEvents = 0;
  const integrationStates = {};
  let integrationKnown = 0;
  const errorCategories = {};
  for (const t2 of tasks) {
    const status = typeof t2.status === "string" && t2.status ? t2.status : "unknown";
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    if (typeof t2.fallbackUsed === "boolean") {
      fallbackKnown++;
      if (t2.fallbackUsed) fallbackCount++;
    }
    if (t2.verification && typeof t2.verification === "object") {
      verificationKnown++;
      if (t2.verification.ok === true) verificationOk++;
      if (t2.verification.verifiedByToolEvents === true) verifiedByToolEvents++;
    }
    const integrationState = typeof t2.worktreeStatus?.integrationState === "string" ? t2.worktreeStatus.integrationState : typeof t2.integrationState === "string" ? t2.integrationState : null;
    if (integrationState) {
      integrationKnown++;
      integrationStates[integrationState] = (integrationStates[integrationState] ?? 0) + 1;
    }
    if (typeof t2.errorCategory === "string" && t2.errorCategory) {
      errorCategories[t2.errorCategory] = (errorCategories[t2.errorCategory] ?? 0) + 1;
    }
  }
  return {
    total,
    statusCounts,
    completedCount: statusCounts.completed ?? 0,
    failedCount: statusCounts.failed ?? 0,
    timedOutCount: statusCounts.timed_out ?? 0,
    cancelledCount: statusCounts.cancelled ?? 0,
    needsInputCount: statusCounts.needs_input ?? 0,
    queueMs: metricStats(tasks.map((t2) => finiteNum(t2.queueMs)), total),
    executionMs: metricStats(tasks.map((t2) => finiteNum(t2.executionMs)), total),
    durationMs: metricStats(tasks.map((t2) => finiteNum(t2.durationMs)), total),
    dependencyWaitMs: metricStats(tasks.map((t2) => finiteNum(t2.dependencyWaitMs)), total),
    fallbackCount,
    fallbackKnown,
    fallbackRatio: safeRatio(fallbackCount, fallbackKnown),
    cost: toCostAggregate(tasks),
    verification: {
      okCount: verificationOk,
      verifiedByToolEventsCount: verifiedByToolEvents,
      known: verificationKnown,
      total,
      sampleDenominator: formatSampleDenominator(verificationKnown, total)
    },
    integration: {
      known: integrationKnown,
      total,
      sampleDenominator: formatSampleDenominator(integrationKnown, total),
      states: integrationStates
    },
    acceptance: "unobservable",
    errorCategories
  };
}
function skillArray(task, stage) {
  const key = stage === "requested" ? "requestedSkills" : stage === "injected" ? "skillsInjected" : stage === "recommended" ? "skillsRecommended" : "skillsUsed";
  const value = task[key];
  if (!Array.isArray(value)) return void 0;
  return [...new Set(value.filter((s3) => typeof s3 === "string" && s3.length > 0))];
}
function buildSkills(tasks) {
  const total = tasks.length;
  const perStage = /* @__PURE__ */ new Map();
  for (const stage of SKILL_STAGES) perStage.set(stage, { known: 0, tasksWith: 0, assignments: 0, distinct: /* @__PURE__ */ new Set() });
  const skillCounts = /* @__PURE__ */ new Map();
  const bump = (skill, stage) => {
    let row = skillCounts.get(skill);
    if (!row) {
      row = { requested: 0, injected: 0, recommended: 0, used: 0 };
      skillCounts.set(skill, row);
    }
    row[stage]++;
  };
  for (const task of tasks) {
    for (const stage of SKILL_STAGES) {
      const arr = skillArray(task, stage);
      const bucket = perStage.get(stage);
      if (arr === void 0) continue;
      bucket.known++;
      if (arr.length > 0) bucket.tasksWith++;
      bucket.assignments += arr.length;
      for (const skill of arr) {
        bucket.distinct.add(skill);
        bump(skill, stage);
      }
    }
  }
  const stages = {};
  for (const stage of SKILL_STAGES) {
    const b2 = perStage.get(stage);
    stages[stage] = {
      stage,
      knownCount: b2.known,
      totalCount: total,
      sampleDenominator: formatSampleDenominator(b2.known, total),
      taskCount: b2.tasksWith,
      assignmentCount: b2.assignments,
      distinctSkills: b2.distinct.size
    };
  }
  const rows = [...skillCounts.entries()].sort(([a3], [b2]) => a3.localeCompare(b2)).map(([skill, c3]) => ({
    skill,
    requestedCount: c3.requested,
    injectedCount: c3.injected,
    recommendedCount: c3.recommended,
    usedCount: c3.used,
    injectedFromRequested: safeRatio(c3.injected, c3.requested),
    recommendedFromRequested: safeRatio(c3.recommended, c3.requested),
    usedFromRequested: safeRatio(c3.used, c3.requested),
    usedFromInjected: safeRatio(c3.used, c3.injected)
  }));
  return {
    totalTasks: total,
    stages,
    funnel: SKILL_STAGES.map((s3) => stages[s3]),
    rows,
    perSkill: rows,
    conversions: {
      injectedTaskRatio: safeRatio(stages.injected.taskCount, stages.injected.knownCount),
      recommendedTaskRatio: safeRatio(stages.recommended.taskCount, stages.recommended.knownCount),
      usedTaskRatio: safeRatio(stages.used.taskCount, stages.used.knownCount),
      usedFromRequested: safeRatio(stages.used.taskCount, stages.requested.taskCount),
      usedFromInjected: safeRatio(stages.used.taskCount, stages.injected.taskCount)
    }
  };
}
function buildTokens(tasks) {
  const total = tasks.length;
  const fields = {};
  for (const field of TOKEN_FIELDS2) {
    let known = 0;
    let omitted = 0;
    let sum = null;
    let zero = 0;
    for (const t2 of tasks) {
      if (omittedSet(t2).has(field)) omitted++;
      const v3 = tokenValue(t2, field);
      if (v3 !== null) {
        known++;
        sum = (sum ?? 0) + v3;
        if (v3 === 0) zero++;
      }
    }
    fields[field] = {
      field,
      knownCount: known,
      omittedCount: omitted,
      missingCount: total - known,
      totalCount: total,
      sampleDenominator: formatSampleDenominator(known, total),
      total: known > 0 ? sum : null,
      reportedZeroCount: zero
    };
  }
  let eligible = 0;
  let sumInput = 0;
  let sumCacheRead = 0;
  for (const t2 of tasks) {
    const input = tokenValue(t2, "input");
    const cacheRead = tokenValue(t2, "cacheRead");
    if (input === null || cacheRead === null) continue;
    eligible++;
    sumInput += input;
    sumCacheRead += cacheRead;
  }
  const cacheHitRatePercent = eligible > 0 ? computeCacheHitRate(sumInput, sumCacheRead) : null;
  const reasoningZeroCount = fields.reasoning.reportedZeroCount;
  return {
    totalTasks: total,
    fields,
    input: fields.input,
    output: fields.output,
    reasoning: fields.reasoning,
    cacheRead: fields.cacheRead,
    cacheWrite: fields.cacheWrite,
    reasoningZeroCount,
    reasoningOmittedCount: fields.reasoning.omittedCount,
    reasoningZeroLabel: reasoningZeroCount > 0 ? formatReasoningNote(0, false).label : null,
    cacheHitRatePercent,
    cacheHitPercent: cacheHitRatePercent,
    cacheEligibleCount: eligible,
    cacheSampleDenominator: formatSampleDenominator(eligible, total),
    cost: toCostAggregate(tasks)
  };
}
function buildErrors(tasks) {
  const total = tasks.length;
  const counts = /* @__PURE__ */ new Map();
  let known = 0;
  let boundary = 0;
  for (const t2 of tasks) {
    if (t2.boundaryViolation === true) boundary++;
    const category = typeof t2.errorCategory === "string" && t2.errorCategory ? t2.errorCategory : t2.boundaryViolation === true ? "boundary_violation" : t2.status === "failed" || t2.status === "timed_out" ? "unknown" : null;
    if (!category) continue;
    known++;
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const rows = [...counts.entries()].map(([category, count]) => ({
    category,
    count,
    known,
    total,
    sampleDenominator: formatSampleDenominator(count, total),
    percent: safePercent(count, total),
    boundaryViolationCount: boundary
  })).sort((a3, b2) => b2.count - a3.count || a3.category.localeCompare(b2.category));
  return { rows, knownCategoryCount: known, boundaryViolationCount: boundary };
}
function filterTasks(tasks, filter) {
  const all = tasks ?? [];
  if (!filter) return [...all];
  const nowMs = filter.nowMs ?? Date.now();
  return all.filter((t2) => {
    if (filter.workspaceId !== void 0 && t2.workspaceId !== filter.workspaceId) return false;
    if (filter.instanceId !== void 0) {
      const inst = t2.ownerInstanceId ?? t2.instanceId;
      if (inst !== filter.instanceId) return false;
    }
    if (filter.rangeMs !== void 0 && filter.rangeMs !== null && Number.isFinite(filter.rangeMs)) {
      const startedAt = finiteNum(t2.startedAt) ?? finiteNum(t2.executionStartedAt);
      if (startedAt === null) return false;
      if (startedAt < nowMs - filter.rangeMs) return false;
    }
    return true;
  });
}
function computePerformanceReport(tasks, filter) {
  const nowMs = filter?.nowMs ?? Date.now();
  const filtered = filterTasks(tasks, filter);
  const total = filtered.length;
  const modelGroups = /* @__PURE__ */ new Map();
  for (const t2 of filtered) {
    const model = typeof t2.actualModelUsed === "string" && t2.actualModelUsed ? t2.actualModelUsed : typeof t2.modelUsed === "string" && t2.modelUsed ? t2.modelUsed : "unknown";
    const group = modelGroups.get(model) ?? [];
    group.push(t2);
    modelGroups.set(model, group);
  }
  const models = [...modelGroups.entries()].sort(([a3], [b2]) => a3.localeCompare(b2)).map(([model, group]) => ({
    ...groupStats(group),
    model,
    taskCount: group.length,
    known: group.length,
    total,
    sampleDenominator: formatSampleDenominator(group.length, total)
  }));
  const roleGroups = /* @__PURE__ */ new Map();
  for (const t2 of filtered) {
    const role = typeof t2.baseRole === "string" && t2.baseRole ? t2.baseRole : typeof t2.role === "string" && t2.role ? t2.role : "unknown";
    const group = roleGroups.get(role) ?? [];
    group.push(t2);
    roleGroups.set(role, group);
  }
  const roles = [...roleGroups.entries()].sort(([a3], [b2]) => a3.localeCompare(b2)).map(([baseRole, group]) => ({
    ...groupStats(group),
    role: baseRole,
    baseRole,
    taskCount: group.length,
    known: group.length,
    total,
    sampleDenominator: formatSampleDenominator(group.length, total)
  }));
  const skills = buildSkills(filtered);
  const tokens = buildTokens(filtered);
  const { rows: errorCategories, knownCategoryCount, boundaryViolationCount } = buildErrors(filtered);
  return {
    asOf: nowMs,
    generatedAt: nowMs,
    rangeMs: filter?.rangeMs ?? null,
    totalTasks: total,
    sampleSize: total,
    totalCount: total,
    models,
    byModel: models,
    roles,
    byRole: roles,
    skills,
    skillsFunnel: skills,
    tokens,
    tokensCache: tokens,
    cache: tokens,
    errorCategories,
    errors: errorCategories,
    errorSummary: {
      totalErrors: errorCategories.reduce((s3, r2) => s3 + r2.count, 0),
      boundaryViolationCount,
      knownCategoryCount,
      totalCount: total,
      sampleDenominator: formatSampleDenominator(knownCategoryCount, total)
    },
    timing: {
      queueMs: metricStats(filtered.map((t2) => finiteNum(t2.queueMs)), total),
      executionMs: metricStats(filtered.map((t2) => finiteNum(t2.executionMs)), total),
      durationMs: metricStats(filtered.map((t2) => finiteNum(t2.durationMs)), total),
      dependencyWaitMs: metricStats(filtered.map((t2) => finiteNum(t2.dependencyWaitMs)), total)
    },
    acceptance: "unobservable"
  };
}

// src/control-center/export/json.ts
var WIN_ABS_PATH_RE3 = /\b[A-Za-z]:\\[^\s"'`)\],;]*/g;
var POSIX_ABS_PATH_RE3 = /(?:^|(?<=[\s"'`(\[=:]))\/[^\s"'`)\],;]+/g;
var FORBIDDEN_T4_KEYS = /* @__PURE__ */ new Set([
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
  "sessionkey"
]);
function normalizeKey(key) {
  return key.toLowerCase().replace(/[-_.\s]/g, "");
}
function isT4Key(norm, parentNorm) {
  if (FORBIDDEN_T4_KEYS.has(norm)) return true;
  if (parentNorm !== null && parentNorm === "value" && norm === "key") return true;
  if (parentNorm !== null && norm === "value" && (parentNorm.includes("credential") || parentNorm === "credentials")) {
    return true;
  }
  if (norm.endsWith("password") || norm.endsWith("apikey") || norm.endsWith("token") || norm.endsWith("secretkey")) {
    return true;
  }
  return false;
}
var T3_EXACT_KEYS = /* @__PURE__ */ new Set([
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
  "patches"
]);
function isT3Key(norm) {
  if (T3_EXACT_KEYS.has(norm)) return true;
  if (norm.endsWith("message") || norm.endsWith("messages") || norm.includes("messagebody") || norm.includes("messagecontent") || norm.includes("messagetext")) {
    return true;
  }
  if (norm.endsWith("prompt") || norm.endsWith("prompts") || norm.includes("prompttext") || norm.includes("promptbody") || norm.includes("promptcontent")) {
    return true;
  }
  if (norm.endsWith("diff") || norm.endsWith("diffs") || norm.includes("difftext") || norm.includes("diffcontent") || norm.includes("patchtext")) {
    return true;
  }
  if (norm.endsWith("transcript")) return true;
  return false;
}
var T2_KEYS = /* @__PURE__ */ new Set([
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
  "dir"
]);
var TIER_MARKER_KEYS = /* @__PURE__ */ new Set([
  "tier",
  "securitytier",
  "tierlevel",
  "classification",
  "tierclassification",
  "sensitivity"
]);
function tierMarkerLevel(value) {
  if (typeof value !== "string") return null;
  const norm = value.trim().toUpperCase().replace(/[\s_-]/g, "");
  if (norm === "T2" || norm === "TIER2") return "T2";
  if (norm === "T3" || norm === "TIER3") return "T3";
  if (norm === "T4" || norm === "TIER4") return "T4";
  return null;
}
function scrubString(text, includeT2) {
  if (includeT2) return sanitizeFeedbackText(text);
  let out = redactText(text);
  out = out.replace(WIN_ABS_PATH_RE3, "<path>");
  out = out.replace(POSIX_ABS_PATH_RE3, "<path>");
  return out;
}
var MAX_DEPTH = 64;
function processValue(value, parentNorm, includeT2, depth, seen) {
  if (typeof value === "string") return scrubString(value, includeT2);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (value === void 0 || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    return void 0;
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
        return processed === void 0 ? null : processed;
      });
    }
    const record = value;
    for (const [key, child] of Object.entries(record)) {
      if (!TIER_MARKER_KEYS.has(normalizeKey(key))) continue;
      const level = tierMarkerLevel(child);
      if (level === "T3" || level === "T4") return void 0;
      if (level === "T2" && !includeT2) return void 0;
    }
    const out = {};
    for (const [key, child] of Object.entries(record)) {
      const norm = normalizeKey(key);
      if (isT4Key(norm, parentNorm)) continue;
      if (isT3Key(norm)) continue;
      if (!includeT2 && T2_KEYS.has(norm)) continue;
      const processed = processValue(child, norm, includeT2, depth + 1, seen);
      if (processed !== void 0) out[key] = processed;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
function buildRedactedExportSnapshot(snapshot, opts = {}) {
  const includeT2 = opts.includeT2 === true;
  const processed = processValue(snapshot, null, includeT2, 0, /* @__PURE__ */ new Set());
  const safe = processed === void 0 ? null : processed;
  assertNoForbiddenSecrets(safe);
  return safe;
}
function exportFilename(scope, extension) {
  const slug = (scope ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const base = "maestro-control-center-export";
  return slug ? `${base}-${slug}.${extension}` : `${base}.${extension}`;
}
function buildJsonExport(snapshot, opts = {}) {
  const safe = buildRedactedExportSnapshot(snapshot, { includeT2: opts.includeT2 === true });
  const body = `${JSON.stringify(safe, null, 2)}
`;
  return {
    filename: exportFilename(opts.scope, "json"),
    contentType: "application/json; charset=utf-8",
    body
  };
}

// node_modules/preact/dist/preact.mjs
var n;
var t;
var r;
var i;
var f;
var u;
var o;
var e;
var l;
var c;
var a;
var s;
var h = Symbol.for("pv");
var p = {};
var y = [];
var v = /^m(i|n|o|s|text|space)$/;
var w = Array.isArray;
var d = y.slice;
var _ = Object.assign;
function g(n2) {
  n2 && n2.parentNode && n2.remove();
}
function k(n2, t2, r2) {
  var i3, f3, u3, o3 = {}, e2 = arguments.length;
  for (u3 in t2) "key" == u3 ? i3 = t2[u3] : "ref" == u3 && "function" != typeof n2 ? f3 = t2[u3] : o3[u3] = t2[u3];
  return e2 > 2 && (o3.children = e2 > 3 ? d.call(arguments, 2) : r2), m(n2, o3, i3, f3, null);
}
function m(r2, i3, f3, u3, o3) {
  var e2 = { type: r2, props: i3, key: f3, ref: u3, __k: null, __: null, __b: 0, __e: null, __c: null, constructor: h, __v: o3 || ++t, __i: -1, __u: 0 };
  return !o3 && n.vnode && n.vnode(e2), e2;
}
function $(n2) {
  return n2.children;
}
function x(n2, t2) {
  this.props = n2, this.context = t2, this.__g = 0;
}
function S(n2, t2) {
  if (null != t2) {
    for (var r2; t2 < n2.__k.length; t2++) if ((r2 = n2.__k[t2]) && r2.__e) return r2.__e;
    if ("function" != typeof n2.type || n2.props.__P) return null;
  }
  return n2.__ && S(n2.__, n2.__i + 1);
}
function C(t2) {
  (8 & t2.__g || (t2.__g |= 8, i.push(t2), u++)) && f == n.debounceRendering || ((f = n.debounceRendering) || queueMicrotask)(j);
}
function j() {
  try {
    for (var t2, r2, e2, l3, c3, a3, s3, p3 = 1; i.length; ) if (n.__k && n.__k(), i.length > p3 && i.sort(o), t2 = i.shift(), p3 = i.length, t2 && 8 & t2.__g && (c3 = t2.__P) && (l3 = (r2 = t2.__v).__e, a3 = [], s3 = [], (e2 = _({ constructor: h }, r2)).__v = r2.__v + 1, n.vnode && n.vnode(e2), N(c3, e2, r2, t2.__n, c3.namespaceURI, 32 & r2.__u ? [l3] : null, a3, l3 || S(r2), 32 & r2.__u, s3), e2.__v = r2.__v, e2.__.__k[e2.__i] = e2, B(a3, e2, s3), r2.__ = r2.__e = null, e2.__e != l3)) for (; (e2 = e2.__) && e2.__c && !e2.props.__P; ) e2.__e = null, e2.__k.some(function(n2) {
      return n2 && (e2.__e = n2.__e);
    });
  } finally {
    (u = i.length) && (f || queueMicrotask)(j);
  }
}
function L(n2, t2, r2, i3, f3, u3, o3, e2, l3, c3, a3) {
  var s3, h3, v3, d3, _3, g3, k3, b2 = i3.__k || y;
  for (w(t2) || (t2 = [t2]), l3 = H(r2, t2, b2, l3, g3 = t2.length), s3 = 0; s3 < g3; s3++) null != (v3 = r2.__k[s3]) && (h3 = ~v3.__i && b2[v3.__i] || p, v3.__i = s3, k3 = N(n2, v3, h3, f3, u3, o3, e2, l3, c3, a3), d3 = v3.__e, (h3.ref != v3.ref || 8 & h3.__u) && (h3.ref && E(h3.ref, null, v3, h3), v3.ref && a3.push(v3.ref, v3.__c || d3, v3)), _3 = _3 || d3, !(4 & v3.__u) || v3.__v && l3 && l3 == h3.__e && "function" == typeof v3.type ? "function" == typeof v3.type && void 0 !== k3 ? l3 = k3 : d3 && (l3 = d3.nextSibling) : l3 = I(v3, l3, n2, !h3.__v), h3.__ && (h3.__ = h3.__e = null), v3.__u &= -21);
  return r2.__e = _3, l3;
}
function H(n2, t2, r2, i3, f3) {
  var u3, o3, e2, l3, c3, a3, s3, p3, y3, v3 = r2.length, d3 = v3, _3 = 0, g3 = 0, k3 = n2.__k = Array(f3);
  for (u3 = 0; u3 < f3; u3++) null != (o3 = t2[u3]) && "boolean" != typeof o3 && "function" != typeof o3 ? ("object" != typeof o3 || o3.constructor === String ? o3 = k3[u3] = m(null, o3) : w(o3) ? o3 = k3[u3] = m($, { children: o3 }) : o3.constructor === h && o3.__b ? o3 = k3[u3] = m(o3.type, o3.props, o3.key, o3.ref, o3.__v) : k3[u3] = o3, l3 = u3 + _3, o3.__ = n2, o3.__b = n2.__b + 1, e2 = null, ~(c3 = o3.__i = A(o3, r2, l3, d3)) && (d3--, (e2 = r2[c3]) && (e2.__u |= 2)), e2 && e2.__v ? (o3.__u |= 16, c3 == l3 - 1 ? _3-- : c3 == l3 + 1 ? _3++ : c3 != l3 && (c3 > l3 ? _3-- : _3++, g3 = 1)) : (~c3 || (f3 > v3 ? _3-- : f3 < v3 && _3++), "function" != typeof o3.type && (o3.__u |= 4))) : k3[u3] = null;
  if (g3) {
    for (a3 = [], s3 = [], u3 = 0; u3 < f3; u3++) if ((o3 = k3[u3]) && 16 & o3.__u) {
      for (_3 = 0, p3 = a3.length; _3 < p3; ) a3[y3 = _3 + p3 >> 1] < o3.__i ? _3 = y3 + 1 : p3 = y3;
      a3[_3] = o3.__i, s3[u3] = _3 + 1;
    }
    for (_3 = a3.length; u3--; ) s3[u3] && (s3[u3] == _3 ? _3-- : k3[u3].__u |= 4);
  }
  if (d3) for (u3 = 0; u3 < v3; u3++) !(e2 = r2[u3]) || 2 & e2.__u || (e2.__e == i3 && (i3 = S(e2)), F(e2, e2));
  return i3;
}
function I(n2, t2, r2, i3) {
  var f3, u3, o3, e2, l3;
  if ("function" == typeof n2.type) {
    if (n2.props.__P) return t2;
    if (f3 = n2.__k) for (u3 = 0; u3 < f3.length; u3++) (o3 = f3[u3]) && (o3.__ = n2, t2 = I(o3, t2, r2, false));
    return t2;
  }
  for (t2 && !t2.parentNode && (t2 = S(n2)) && !t2.parentNode && (t2 = null), e2 = n2.__e, l3 = t2; l3 && 8 == l3.nodeType; ) l3 = l3.nextSibling;
  for (e2 != l3 && (!i3 && r2.moveBefore && e2.parentNode ? r2.moveBefore(e2, t2) : r2.insertBefore(e2, t2 || null)), t2 = e2; (t2 = t2 && t2.nextSibling) && 8 == t2.nodeType && !t2.data.startsWith("$s"); ) ;
  return t2;
}
function A(n2, t2, r2, i3) {
  var f3, u3 = n2.key, o3 = n2.type, e2 = t2[r2], l3 = e2 && !(2 & e2.__u);
  if (null === e2 && null == u3 || l3 && u3 == e2.key && o3 == e2.type) return r2;
  if (i3 > (l3 ? 1 : 0)) {
    for (f3 = r2 - 1; f3 >= 0; f3--) if ((e2 = t2[f3]) && !(2 & e2.__u) && u3 == e2.key && o3 == e2.type) return f3;
    for (f3 = r2 + 1; f3 < t2.length; f3++) if ((e2 = t2[f3]) && !(2 & e2.__u) && u3 == e2.key && o3 == e2.type) return f3;
  }
  return -1;
}
function O(n2, t2, r2) {
  null == r2 && (r2 = ""), "-" == t2[0] ? n2.setProperty(t2, r2) : n2[t2] = r2;
}
function P(n2, t2, r2, i3, f3) {
  var u3, o3;
  if ("style" == t2) if ("string" == typeof r2) n2.style.cssText = r2;
  else {
    if ("string" == typeof i3 && (n2.style.cssText = i3 = ""), i3) for (t2 in i3) r2 && t2 in r2 || O(n2.style, t2);
    if (r2) for (t2 in r2) i3 && r2[t2] === i3[t2] || O(n2.style, t2, r2[t2]);
  }
  else if ("o" == t2[0] && "n" == t2[1]) "function" != typeof r2 && (r2 = null), (n2.__e || (n2.__e = {}))[t2] = r2, r2 && "function" == typeof i3 || (o3 = a[t2] || (a[t2] = T(t2)), (n2.__a || (n2.__a = {}))[t2] = c, u3 = t2 != (t2 = t2.replace(l, "$1")), (t2 = t2.slice(2))[0] < "a" && (t2 = t2.toLowerCase()), r2 ? n2.addEventListener(t2, o3, u3) : n2.removeEventListener(t2, o3, u3));
  else {
    if ("http://www.w3.org/2000/svg" == f3) t2 = t2.replace(/xlink(H|:h)/, "h").replace(/sName$/, "s");
    else if ("width" != t2 && "height" != t2 && "href" != t2 && "list" != t2 && "form" != t2 && "tabIndex" != t2 && "download" != t2 && "rowSpan" != t2 && "colSpan" != t2 && "role" != t2 && "popover" != t2 && t2 in n2) try {
      return void (n2[t2] = null == r2 ? "" : r2);
    } catch (n3) {
    }
    if ("function" == typeof r2) return;
    null == r2 || false === r2 && "-" != t2[4] ? n2.removeAttribute(t2) : n2.setAttribute(t2, "popover" == t2 && 1 == r2 ? "" : r2);
  }
}
function T(t2) {
  return function(r2) {
    var i3 = this.__e;
    if (i3) {
      if (i3 = i3[t2], null == r2[e]) r2[e] = c++;
      else if (r2[e] < this.__a[t2]) return;
      return i3(n.event ? n.event(r2) : r2);
    }
  };
}
function N(t2, r2, i3, f3, u3, o3, e2, l3, c3, a3) {
  var s3, p3, v3, w3, d3, k3, b2, m3, M2, C3, j3, H3, I3, q2, A2, O3, P3, T3, N3 = r2.type;
  if (r2.constructor !== h) return null;
  128 & i3.__u && (c3 = 32 & i3.__u, s3 = i3.__c.__z) && (r2.__u |= c3, p3 = o3 = [], 8 == s3.nodeType ? l3 = V(s3, o3) : o3.push(s3), l3 = o3[0] || l3), (s3 = n.__b) && s3(r2);
  n: if ("function" == typeof N3) {
    v3 = e2.length;
    try {
      if (m3 = r2.props, M2 = (s3 = N3.prototype) && s3.render, C3 = (s3 = N3.contextType) && f3[s3.__c], j3 = s3 ? C3 ? C3.props.value : s3.__ : f3, (w3 = i3.__c) ? (r2.__c = w3, 2 & w3.__g && (w3.__g |= 1)) : (M2 ? r2.__c = w3 = new N3(m3, j3) : (r2.__c = w3 = new x(m3, j3), w3.constructor = N3, w3.render = G), C3 && C3.sub(w3), w3.state || (w3.state = {}), w3.__n = f3, w3.__g |= 8, w3.__h = [], w3.__k = []), M2 && (w3.__s || (w3.__s = w3.state), N3.getDerivedStateFromProps && (w3.__s == w3.state && (w3.__s = _({}, w3.__s)), _(w3.__s, N3.getDerivedStateFromProps(m3, w3.__s)))), d3 = w3.props, k3 = w3.state, w3.__v = r2, i3.__c) {
        if (m3 !== d3 && M2 && !N3.getDerivedStateFromProps && w3.componentWillReceiveProps && w3.componentWillReceiveProps(m3, j3), r2.__v == i3.__v && !(8 & w3.__g) || !(4 & w3.__g) && w3.shouldComponentUpdate && false === w3.shouldComponentUpdate(m3, w3.__s, j3)) {
          r2.__v != i3.__v && (w3.props = m3, w3.state = w3.__s, w3.__g &= -9), r2.__e = i3.__e, r2.__k = i3.__k, r2.__k.some(function(n2) {
            n2 && (n2.__ = r2);
          }), y.push.apply(w3.__h, w3.__k), w3.__k = [], w3.__h.length && e2.push(w3), l3 = S(i3);
          break n;
        }
        w3.componentWillUpdate && w3.componentWillUpdate(m3, w3.__s, j3), M2 && w3.componentDidUpdate && w3.__h.push(function() {
          w3.componentDidUpdate(d3, k3, b2);
        });
      } else M2 && !N3.getDerivedStateFromProps && w3.componentWillMount && w3.componentWillMount(), M2 && w3.componentDidMount && w3.__h.push(w3.componentDidMount);
      w3.context = j3, w3.props = m3, w3.__P = t2, w3.__g &= -5, H3 = n.__r, I3 = M2 ? 1 : 25;
      do {
        w3.__g &= -9, H3 && H3(r2), s3 = w3.render(w3.props, w3.state = w3.__s, w3.context);
      } while (8 & w3.__g && --I3);
      M2 && (y.push.apply(w3.__h, w3.__k), w3.__k = []), w3.state = w3.__s, w3.getChildContext && (f3 = _({}, f3, w3.getChildContext())), M2 && i3.__c && w3.getSnapshotBeforeUpdate && (b2 = w3.getSnapshotBeforeUpdate(d3, k3)), q2 = s3 && s3.type === $ && null == s3.key ? s3.props.children : s3, m3.__P && (s3 = l3, u3 = (t2 = m3.__P).namespaceURI, c3 = o3 = null, i3.props && i3.props.__P != t2 && (i3.__k.some(function(n2) {
        n2 && F(n2, n2);
      }), i3.__k = null), l3 = i3.__k && S(i3, 0)), l3 = L(t2, q2, r2, i3, f3, u3, o3, e2, l3, c3, a3), m3.__P && (r2.__e = null, l3 = s3), r2.__u &= -161, p3 && p3.some(g), w3.__h.length && e2.push(w3), 1 & w3.__g && (w3.__g &= -4);
    } catch (t3) {
      if (e2.length = v3, r2.__v = null, c3 || o3) if (t3 && t3.then) {
        if (r2.__u |= 128 | c3, o3) {
          for (~(P3 = o3.indexOf(l3 || void 0)) || (P3 = o3.length); (T3 = o3[P3 - 1]) && 8 == T3.nodeType; ) P3--;
          for (; P3 < o3.length; P3++) if (T3 = o3[P3]) if (o3[P3] = null, A2) {
            if (T3 == O3) break;
          } else {
            if (8 != T3.nodeType) break;
            T3.data.startsWith("$s") && (O3 = V(A2 = T3));
          }
        }
        if (!A2) {
          for (; l3 && 8 == l3.nodeType && l3.nextSibling; ) l3 = l3.nextSibling;
          A2 = l3;
        }
        (s3 = V(A2 = r2.__c.__z || (r2.__c.__z = A2))) ? (r2.__e = A2, l3 = s3) : r2.__e = l3, l3 = l3 && l3.nextSibling;
      } else o3 && o3.some(g);
      else r2.__e = i3.__e;
      r2.__k || (r2.__k = i3.__k || []), r2.__k.some(function(n2) {
        n2 && (n2.__ = r2);
      }), t3 && t3.then || z(r2), (s3 = i3.__c) && s3.__v != r2 && ((r2.__c = s3).__v = r2), n.__e(t3, r2, i3);
    }
  } else l3 = r2.__e = D(i3.__e, r2, i3, f3, u3, o3, e2, c3, a3, t2);
  return (s3 = n.diffed) && s3(r2), l3;
}
function V(n2, t2) {
  if (n2 && 8 == n2.nodeType && n2.data.startsWith("$s")) for (var r2 = 1; n2 = n2.nextSibling; ) {
    if (8 == n2.nodeType) {
      if (n2.data.startsWith("$s")) r2++;
      else if (n2.data.startsWith("/$s") && !--r2) return n2;
    }
    t2 && t2.push(n2);
  }
}
function z(n2) {
  n2 && (n2.__c && (n2.__c.__g |= 4), n2.__k && n2.__k.some(z));
}
function B(t2, r2, i3) {
  for (var f3 = 0; f3 < i3.length; ) E(i3[f3++], i3[f3++], i3[f3++]);
  n.__c && n.__c(r2, t2), t2.some(function(r3) {
    try {
      t2 = r3.__h, r3.__h = [], t2.some(function(n2) {
        n2.call(r3);
      });
    } catch (t3) {
      n.__e(t3, r3.__v);
    }
  });
}
function D(t2, r2, i3, f3, u3, o3, e2, l3, c3, a3) {
  var s3, h3, y3, w3, _3, k3, b2, m3, M2 = i3.props || p, $3 = r2.props, x3 = r2.type;
  if ("svg" == x3 ? u3 = "http://www.w3.org/2000/svg" : "math" == x3 ? u3 = "http://www.w3.org/1998/Math/MathML" : u3 || (u3 = "http://www.w3.org/1999/xhtml"), o3) {
    for (s3 = 0; s3 < o3.length; s3++) if ((_3 = o3[s3]) && (x3 ? _3.localName == x3 : 3 == _3.nodeType)) {
      t2 = _3, o3[s3] = null;
      break;
    }
  }
  if (!t2) {
    if (m3 = a3.ownerDocument || document, !x3) return m3.createTextNode($3);
    t2 = m3.createElementNS(u3, x3, $3.is ? $3 : a3), l3 && (n.__m && n.__m(r2, o3), l3 = false), o3 = null;
  }
  if (x3) {
    if (a3 = "template" == x3 && t2.content || t2, o3 = "textarea" == x3 && null != $3.defaultValue ? null : o3 && d.call(a3.childNodes), !l3 && o3) for (M2 = {}, s3 = 0; s3 < t2.attributes.length; s3++) M2[(_3 = t2.attributes[s3]).name] = _3.value;
    for (s3 in M2) _3 = M2[s3], "dangerouslySetInnerHTML" == s3 ? y3 = _3 : "children" == s3 || s3 in $3 || "value" == s3 && "defaultValue" in $3 || "checked" == s3 && "defaultChecked" in $3 || P(t2, s3, null, _3, u3);
    for (s3 in $3) _3 = $3[s3], "children" == s3 ? w3 = _3 : "dangerouslySetInnerHTML" == s3 ? h3 = _3 : "value" == s3 ? k3 = _3 : "checked" == s3 ? b2 = _3 : l3 && "function" != typeof _3 || M2[s3] === _3 || P(t2, s3, _3, M2[s3], u3);
    h3 ? (l3 || y3 && (h3.__html == y3.__html || h3.__html == t2.innerHTML) || (t2.innerHTML = h3.__html), r2.__k = []) : (y3 && (t2.textContent = ""), ("foreignObject" == x3 || "http://www.w3.org/1998/Math/MathML" == u3 && v.test(x3)) && (u3 = "http://www.w3.org/1999/xhtml"), L(a3, w3, r2, i3, f3, u3, o3, e2, o3 ? o3[0] : i3.__k && S(i3, 0), l3, c3), o3 && o3.some(g)), l3 && "textarea" != x3 || (s3 = "value", "progress" == x3 && null == k3 ? t2.removeAttribute(s3) : null == k3 || k3 === t2[s3] && ("progress" != x3 || k3) || P(t2, s3, k3, M2[s3], u3), s3 = "checked", null != b2 && b2 != t2[s3] && P(t2, s3, b2, M2[s3], u3));
  } else M2 === $3 || l3 && t2.data == $3 || (t2.data = $3);
  return t2;
}
function E(t2, r2, i3, f3) {
  try {
    "function" == typeof t2 ? r2 ? r2.__x = t2(r2) || 1 : f3 && (f3 = f3.__c || f3.__e) && (r2 = f3.__x) && (f3.__x = null, "function" == typeof r2 ? r2() : t2(null)) : t2.current = r2;
  } catch (t3) {
    n.__e(t3, i3);
  }
}
function F(t2, r2, i3) {
  var f3, u3, o3, e2;
  if (n.unmount && n.unmount(t2), !(f3 = t2.ref) || f3.current && f3.current != t2.__e || E(f3, null, r2, t2), f3 = t2.__c) {
    if (f3.componentWillUnmount) try {
      f3.componentWillUnmount();
    } catch (t3) {
      n.__e(t3, r2);
    }
    f3.__P = f3.__n = null;
  }
  if (f3 = t2.__k) for (e2 = 0; e2 < f3.length; e2++) f3[e2] && F(f3[e2], r2, "function" != typeof t2.type || i3 && !t2.props.__P);
  i3 || ((f3 = t2.__c) && (f3 = f3.__z) && (u3 = V(f3, o3 = [])) && (f3 == t2.__e && o3.some(g), g(u3), g(f3)), g(t2.__e)), t2.__e = t2.__c = t2.__ = null;
}
function G(n2, t2, r2) {
  return this.constructor(n2, r2);
}
n = { __e: function(n2, t2, r2, i3) {
  for (var f3, o3, e2; t2 = t2.__; ) if ((f3 = t2.__c) && (t2 = f3.__v) && !(1 & f3.__g)) {
    f3.__g |= 4;
    try {
      if ((e2 = (o3 = f3.constructor) && o3.getDerivedStateFromError) && f3.setState(o3.getDerivedStateFromError(n2)), f3.componentDidCatch && (f3.componentDidCatch(n2, i3 || {}), e2 = 1), e2 && 8 & f3.__g) return void (f3.__g |= 2);
    } catch (t3) {
      n2 = t3;
    }
  }
  throw u = 0, n2;
} }, t = 0, r = function(n2) {
  return null != n2 && n2.constructor === h;
}, x.prototype.setState = function(n2, t2) {
  var r2 = this.__s;
  r2 && r2 != this.state || (r2 = this.__s = _({}, this.state)), "function" == typeof n2 && (n2 = n2(_({}, r2), this.props)), n2 && (_(r2, n2), this.__v && (t2 && this.__k.push(t2), C(this)));
}, x.prototype.forceUpdate = function(n2) {
  this.__v && (this.__g |= 4, n2 && this.__h.push(n2), C(this));
}, x.prototype.render = $, i = [], u = 0, o = function(n2, t2) {
  return n2.__v.__b - t2.__v.__b;
}, e = Symbol(), l = /(PointerCapture)$|Capture$/i, c = 0, a = {}, s = 0;

// node_modules/preact-render-to-string/dist/index.mjs
var o2 = Symbol.for("react.recoverable");
function i2(e2) {
  return null != e2 && e2.$$typeof === o2;
}
var a2 = "__s";
var u2 = "__c";
var c2 = "__k";
var s2 = "__d";
var f2 = "__s";
var l2 = /[\s\n\\/='"\0<>]/;
var p2 = /^(xlink|xmlns|xml)([A-Z])/;
var h2 = /^(?:accessK|auto[A-Z]|cell|ch|col|cont|cross|dateT|encT|form[A-Z]|frame|hrefL|inputM|maxL|minL|noV|playsI|popoverT|readO|rowS|src[A-Z]|tabI|useM|item[A-Z])/;
var d2 = /^ac|^ali|arabic|basel|cap|clipPath$|clipRule$|color|dominant|enable|fill|flood|font|glyph[^R]|horiz|image|letter|lighting|marker[^WUH]|overline|panose|pointe|paint|rendering|shape|stop|strikethrough|stroke|text[^L]|transform|underline|unicode|units|^v[^i]|^w|^xH/;
var m2 = /* @__PURE__ */ new Set(["draggable", "spellcheck"]);
function v2(e2) {
  void 0 !== e2.__g ? e2.__g |= 8 : e2[s2] = true;
}
function y2(e2) {
  void 0 !== e2.__g ? e2.__g &= -9 : e2[s2] = false;
}
function _2(e2) {
  return void 0 !== e2.__g ? !!(8 & e2.__g) : true === e2[s2];
}
var g2 = /["&<]/;
function k2(e2) {
  if (0 === e2.length || false === g2.test(e2)) return e2;
  for (var t2 = 0, r2 = 0, n2 = "", o3 = ""; r2 < e2.length; r2++) {
    switch (e2.charCodeAt(r2)) {
      case 34:
        o3 = "&quot;";
        break;
      case 38:
        o3 = "&amp;";
        break;
      case 60:
        o3 = "&lt;";
        break;
      default:
        continue;
    }
    r2 !== t2 && (n2 += e2.slice(t2, r2)), n2 += o3, t2 = r2 + 1;
  }
  return r2 !== t2 && (n2 += e2.slice(t2, r2)), n2;
}
var b = {};
var w2 = /* @__PURE__ */ new Set(["animation-iteration-count", "border-image-outset", "border-image-slice", "border-image-width", "box-flex", "box-flex-group", "box-ordinal-group", "column-count", "fill-opacity", "flex", "flex-grow", "flex-negative", "flex-order", "flex-positive", "flex-shrink", "flood-opacity", "font-weight", "grid-column", "grid-row", "line-clamp", "line-height", "opacity", "order", "orphans", "stop-opacity", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit", "stroke-opacity", "stroke-width", "tab-size", "widows", "z-index", "zoom"]);
var x2 = /[A-Z]/g;
function H2(e2) {
  var t2 = "";
  for (var r2 in e2) {
    var n2 = e2[r2];
    if (null != n2 && "" !== n2) {
      var o3 = "-" == r2[0] ? r2 : b[r2] || (b[r2] = r2.replace(x2, "-$&").toLowerCase()), i3 = ";";
      "number" != typeof n2 || o3.startsWith("--") || w2.has(o3) || (i3 = "px;"), t2 = t2 + o3 + ":" + n2 + i3;
    }
  }
  return t2 || void 0;
}
function C2() {
  this.__d = true;
}
function D2(e2, t2, r2) {
  return { __v: e2, context: t2, __n: r2, props: e2.props, setState: C2, forceUpdate: C2, __d: true, __h: new Array(0) };
}
var E2 = {};
var L2 = [];
var T2 = Array.isArray;
var $2 = Object.assign;
var j2 = "";
var P2 = "<!--$s-->";
var U = "<!--/$s-->";
function Z(e2, t2) {
  void 0 === t2 && (t2 = false);
  var r2 = t2 ? "<!--$s!-->" : P2;
  return T2(e2) ? (e2.unshift(r2), e2.push(U), e2) : e2 && "function" == typeof e2.then ? e2.then(function(e3) {
    return Z(e3, t2);
  }) : r2 + e2 + U;
}
function F2() {
  return { beforeDiff: n.__b, afterDiff: n.diffed, renderHook: n.__r, unmountHook: n.unmount, rootHook: n.__, commitHook: n.__c, catchError: n.__e, errorBoundaries: n.errorBoundaries };
}
function M(e2) {
  var t2 = n[a2];
  n[a2] = true;
  try {
    return e2();
  } finally {
    n[a2] = t2;
  }
}
function W(r2, n2, o3) {
  var i3 = F2();
  o3 && i3.unmountHook && (i3.unmounts = [], o3.flushUnmounts = function() {
    return q(i3);
  });
  try {
    var a3 = M(function() {
      var a4, u3 = k($, null);
      return u3[c2] = [r2], i3.rootHook && i3.rootHook(r2, ((a4 = {})[c2] = u3, a4.nodeType = 1, a4)), O2(r2, n2 || E2, false, void 0, u3, false, o3, i3);
    });
    return T2(a3) ? a3.join(j2) : a3;
  } catch (e2) {
    if (e2.then) throw new Error('Use "renderToStringAsync" for suspenseful rendering.');
    throw e2;
  } finally {
    i3.commitHook && M(function() {
      return i3.commitHook(r2, L2);
    }), L2.length = 0;
  }
}
function B2(e2) {
  return e2 && e2.suspended ? e2.suspended.length : 0;
}
function z2(e2, t2, r2, n2, o3, i3) {
  i3.unmounts && ("string" != typeof r2 || B2(n2) != o3 || t2 && t2.render) ? N2(e2, t2, i3) : i3.unmountHook(e2);
}
function N2(e2, t2, r2) {
  if (t2 && t2.render) {
    var n2 = r2.deferred || (r2.deferred = /* @__PURE__ */ new Set());
    if (n2.has(t2)) return;
    n2.add(t2);
  }
  r2.unmounts.push(e2, t2);
}
function q(e2) {
  e2.done = true;
  var t2, r2 = e2.unmounts;
  if (r2) return e2.unmounts = e2.deferred = void 0, M(function() {
    for (var n2 = 0; n2 < r2.length; n2 += 2) {
      var o3 = r2[n2], i3 = o3[u2];
      o3[u2] = r2[n2 + 1];
      try {
        e2.unmountHook(o3);
      } catch (e3) {
        t2 || (t2 = { error: e3 });
      } finally {
        o3[u2] = i3;
      }
    }
  }), t2;
}
function I2(e2, t2, r2, n2) {
  var o3, i3 = e2.type, a3 = true;
  return e2[u2] ? (a3 = false, (o3 = e2[u2]).state = o3[f2]) : o3 = new i3(e2.props, t2), e2[u2] = o3, o3.__v = e2, o3.props = e2.props, o3.context = t2, o3.__n = n2, v2(o3), null == o3.state && (o3.state = E2), null == o3[f2] && (o3[f2] = o3.state), i3.getDerivedStateFromProps ? o3.state = $2({}, o3.state, i3.getDerivedStateFromProps(o3.props, o3.state)) : a3 && o3.componentWillMount ? (o3.componentWillMount(), o3.state = o3[f2] !== o3.state ? o3[f2] : o3.state) : !a3 && o3.componentWillUpdate && o3.componentWillUpdate(), r2.renderHook && r2.renderHook(e2), o3.render(o3.props, o3.state, t2);
}
function O2(e2, r2, o3, a3, s3, g3, b2, w3) {
  if (null == e2 || true === e2 || false === e2 || e2 === j2) return j2;
  var x3 = typeof e2;
  if ("object" != x3) return "function" == x3 ? j2 : "string" == x3 ? k2(e2) : e2 + j2;
  if (T2(e2)) {
    var C3, S2 = j2;
    s3[c2] = e2;
    for (var A2 = e2.length, L3 = 0; L3 < A2; L3++) {
      var P3 = e2[L3];
      if (null != P3 && "boolean" != typeof P3) {
        var U2, F3 = O2(P3, r2, o3, a3, s3, g3, b2, w3);
        "string" == typeof F3 ? S2 += F3 : (C3 || (C3 = new Array(A2)), S2 && C3.push(S2), S2 = j2, T2(F3) ? (U2 = C3).push.apply(U2, F3) : C3.push(F3));
      }
    }
    return C3 ? (S2 && C3.push(S2), C3) : S2;
  }
  if (!r(e2)) return j2;
  e2.__ = s3, w3.beforeDiff && w3.beforeDiff(e2);
  var W2 = e2.type, q2 = e2.props;
  if ("function" == typeof W2) {
    var V2, K, X, Y = r2;
    if (W2 === $) {
      if ("tpl" in q2) {
        for (var ee, te = j2, re = 0; re < q2.tpl.length; re++) if (te += q2.tpl[re], q2.exprs && re < q2.exprs.length) {
          var ne = q2.exprs[re];
          if (null == ne) continue;
          if ("object" == typeof ne && (r(ne) || T2(ne))) {
            var oe, ie = O2(ne, r2, o3, a3, e2, g3, b2, w3);
            "string" == typeof ie ? te += ie : (ee || (ee = []), te && ee.push(te), te = j2, T2(ie) ? (oe = ee).push.apply(oe, ie) : ee.push(ie));
          } else te += ne;
        }
        return ee ? (te && ee.push(te), ee) : te;
      }
      if ("UNSTABLE_comment" in q2) return "<!--" + k2(q2.UNSTABLE_comment) + "-->";
      K = q2.children;
    } else {
      if (null != (V2 = W2.contextType)) {
        var ae = r2[V2.__c];
        Y = ae ? ae.props.value : V2.__;
      }
      var ue = W2.prototype && "function" == typeof W2.prototype.render;
      if (ue) K = /**#__NOINLINE__**/
      I2(e2, Y, w3, r2), X = e2[u2];
      else {
        e2[u2] = X = /**#__NOINLINE__**/
        D2(e2, Y, r2);
        for (var ce = 0; _2(X) && ce++ < 25; ) {
          y2(X), w3.renderHook && w3.renderHook(e2);
          try {
            K = W2.call(X, q2, Y);
          } catch (t2) {
            throw g3 && t2 && "function" == typeof t2.then && (e2._suspended = true), w3.unmounts && N2(e2, X, w3), t2;
          }
        }
        v2(X);
      }
      if (null != X.getChildContext && (r2 = $2({}, r2, X.getChildContext())), ue && w3.errorBoundaries && (W2.getDerivedStateFromError || X.componentDidCatch)) {
        K = null != K && K.type === $ && null == K.key && null == K.props.tpl ? K.props.children : K;
        var se, fe = B2(b2);
        try {
          return se = O2(K, r2, o3, a3, e2, g3, false, w3);
        } catch (n2) {
          if (i2(n2)) throw n2;
          return W2.getDerivedStateFromError && (X[f2] = W2.getDerivedStateFromError(n2)), X.componentDidCatch && X.componentDidCatch(n2, E2), _2(X) ? (K = I2(e2, r2, w3), null != (X = e2[u2]).getChildContext && (r2 = $2({}, r2, X.getChildContext())), se = O2(K = null != K && K.type === $ && null == K.key && null == K.props.tpl ? K.props.children : K, r2, o3, a3, e2, g3, b2, w3)) : j2;
        } finally {
          w3.afterDiff && w3.afterDiff(e2), w3.unmountHook && z2(e2, X, se, b2, fe, w3);
        }
      }
    }
    K = null != K && K.type === $ && null == K.key && null == K.props.tpl ? K.props.children : K;
    var le = X && X.__c && function(t2) {
      if (!i2(t2)) throw t2;
      var n2 = function() {
        return w3.done ? j2 : O2(q2.fallback, r2, o3, a3, e2, g3, b2, w3);
      };
      return Z(g3 ? Q(n2) : M(n2), true);
    }, pe = B2(b2), he = false;
    try {
      var de = O2(K, r2, o3, a3, e2, g3, b2, w3);
      return w3.afterDiff && w3.afterDiff(e2), w3.unmountHook && (he = true, z2(e2, X, de, b2, pe, w3)), g3 && le && "string" != typeof de ? J(de).catch(le) : e2._suspended ? Z(de) : de;
    } catch (n2) {
      if (w3.unmounts && !he && N2(e2, X, w3), i2(n2)) {
        if (!le) throw n2;
        if (!b2 || g3) return le(n2);
      }
      if (!g3 && b2 && b2.onError) {
        var me = (function t2(n3) {
          return b2.onError(n3, e2, function(e3, n4) {
            try {
              return M(function() {
                return O2(e3, r2, o3, a3, n4, g3, b2, w3);
              });
            } catch (e4) {
              return t2(e4);
            }
          });
        })(n2);
        return void 0 !== me ? me : (w3.catchError && w3.catchError(n2, e2), j2);
      }
      if (!g3) throw n2;
      if (!n2 || "function" != typeof n2.then) throw n2;
      var ve = W2 === $ && s3[u2], ye = ve && ve.__m, _e = n2.then(function t2() {
        if (w3.done) return j2;
        ye && (ye[1] = 0);
        try {
          var n3 = M(function() {
            return O2(K, r2, o3, a3, e2, g3, b2, w3);
          });
          return e2._suspended ? Z(n3) : n3;
        } catch (e3) {
          if (!e3 || "function" != typeof e3.then) throw e3;
          return e3.then(t2);
        }
      });
      return le ? J(_e).catch(le) : _e;
    }
  }
  var ge, ke = "<" + W2, be = j2;
  for (var we in q2) {
    var xe = q2[we];
    if ("function" != typeof (xe = G2(xe) ? xe.value : xe) || "class" === we || "className" === we) {
      switch (we) {
        case "children":
          ge = xe;
          continue;
        case "key":
        case "ref":
        case "__self":
        case "__source":
          continue;
        case "htmlFor":
          if ("for" in q2) continue;
          we = "for";
          break;
        case "className":
          if ("class" in q2) continue;
          we = "class";
          break;
        case "defaultChecked":
          we = "checked";
          break;
        case "defaultSelected":
          we = "selected";
          break;
        case "defaultValue":
        case "value":
          switch (we = "value", W2) {
            case "textarea":
              ge = xe;
              continue;
            case "select":
              a3 = xe;
              continue;
            case "option":
              a3 != xe || "selected" in q2 || (ke += " selected");
          }
          break;
        case "dangerouslySetInnerHTML":
          be = xe && xe.__html;
          continue;
        case "style":
          "object" == typeof xe && (xe = H2(xe));
          break;
        case "acceptCharset":
          we = "accept-charset";
          break;
        case "httpEquiv":
          we = "http-equiv";
          break;
        default:
          if (l2.test(we) || "o" == we[0] && "n" == we[1]) continue;
          p2.test(we) ? we = we.replace(p2, "$1:$2").toLowerCase() : "-" !== we[4] && !m2.has(we) || null == xe ? o3 ? d2.test(we) && (we = "panose1" === we ? "panose-1" : we.replace(/([A-Z])/g, "-$1").toLowerCase()) : h2.test(we) && (we = we.toLowerCase()) : xe += j2;
      }
      null != xe && false !== xe && (ke = true === xe || xe === j2 ? ke + " " + we : ke + " " + we + '="' + k2(xe + j2) + '"');
    }
  }
  if (l2.test(W2)) throw new Error(W2 + " is not a valid HTML tag name in " + ke + ">");
  if (be || ("string" == typeof ge ? be = k2(ge) : null != ge && false !== ge && true !== ge && (be = O2(ge, r2, "svg" === W2 || "foreignObject" !== W2 && o3, a3, e2, g3, b2, w3))), w3.afterDiff && w3.afterDiff(e2), w3.unmountHook && w3.unmountHook(e2), !be && R.has(W2)) return ke + "/>";
  var He = "</" + W2 + ">", Ce = ke + ">";
  return T2(be) ? [Ce].concat(be, [He]) : "string" != typeof be ? [Ce, be, He] : Ce + be + He;
}
var R = /* @__PURE__ */ new Set(["area", "base", "br", "col", "command", "embed", "hr", "img", "input", "keygen", "link", "meta", "param", "source", "track", "wbr"]);
function G2(e2) {
  return null !== e2 && "object" == typeof e2 && "function" == typeof e2.peek && "value" in e2;
}
function J(e2) {
  return Promise.resolve(e2).then(function(e3) {
    return T2(e3) ? Promise.all(e3.map(J)).then(function(e4) {
      return e4.join(j2);
    }) : e3;
  });
}
function Q(e2) {
  try {
    return M(e2);
  } catch (t2) {
    if (!t2 || "function" != typeof t2.then) throw t2;
    return Promise.resolve(t2).then(function() {
      return Q(e2);
    });
  }
}

// src/control-center/export/html.ts
var DEFAULT_TITLE = "Maestro Control Center Export";
var MAX_RENDER_NODES = 2e3;
var MAX_RENDER_DEPTH = 16;
var CSS = [
  "body{font-family:system-ui,sans-serif;margin:2rem;color:#111;background:#fff}",
  "main{max-width:64rem;margin:0 auto}",
  "h1{font-size:1.4rem}",
  "dl{display:grid;grid-template-columns:max-content 1fr;gap:0.25rem 1rem}",
  "dt{font-weight:600}",
  "dd{margin:0;overflow-wrap:anywhere}",
  "ul{margin:0.25rem 0;padding-left:1.25rem}",
  "section{border-top:1px solid #ccc;padding-top:1rem}"
].join("\n");
function renderValue(value, budget, depth) {
  budget.nodes += 1;
  if (budget.nodes > MAX_RENDER_NODES || depth > MAX_RENDER_DEPTH) {
    budget.truncated = true;
    return k("span", null, "[Truncated]");
  }
  if (value === null || value === void 0) return k("span", null, "null");
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return k("span", null, String(value));
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return k("span", null, "[]");
    return k(
      "ul",
      null,
      value.map((item) => k("li", null, renderValue(item, budget, depth + 1)))
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return k("span", null, "{}");
    const children = [];
    for (const [key, child] of entries) {
      children.push(k("dt", null, key));
      children.push(k("dd", null, renderValue(child, budget, depth + 1)));
    }
    return k("dl", null, children);
  }
  return k("span", null, String(value));
}
function safeTitle(raw) {
  if (!raw || !raw.trim()) return DEFAULT_TITLE;
  const cleaned = sanitizeFeedbackText(raw).replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned || DEFAULT_TITLE;
}
function exportFilename2(scope) {
  const slug = (scope ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const base = "maestro-control-center-export";
  return slug ? `${base}-${slug}.html` : `${base}.html`;
}
function buildHtmlExport(snapshot, opts = {}) {
  const safe = buildRedactedExportSnapshot(snapshot, { includeT2: false });
  assertNoForbiddenSecrets(safe);
  const title = safeTitle(opts.title);
  const budget = { nodes: 0, truncated: false };
  const tree = k(
    "html",
    { lang: "en" },
    k(
      "head",
      null,
      k("meta", { charset: "utf-8" }),
      k("title", null, title),
      k("style", null, CSS)
    ),
    k(
      "body",
      null,
      k(
        "main",
        null,
        k("h1", null, title),
        k("section", null, renderValue(safe, budget, 0)),
        budget.truncated ? k("p", null, "Export truncated to fit static report bounds.") : null
      )
    )
  );
  const body = `<!DOCTYPE html>
${W(tree)}
`;
  return {
    filename: exportFilename2(opts.scope),
    contentType: "text/html; charset=utf-8",
    body
  };
}

// src/control-center/router-helpers.ts
import path16 from "node:path";

// src/control-center/readers/index-file.ts
import fs10 from "node:fs";
import path10 from "node:path";
var INDEX_MAX_BYTES = 8 * 1024 * 1024;
var HOT_LOG_RUNS = 50;
function isProtected(rec) {
  return rec.needsReconciliation === true || rec.status === "needs_input" || rec.status === "queued" || rec.status === "running";
}
function jsonlExists(dataDir, taskId) {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(taskId)) return false;
  try {
    return fs10.existsSync(path10.join(dataDir, "runs", `${taskId}.jsonl`));
  } catch {
    return false;
  }
}
function deriveStorageTier(record, hotTaskIds, dataDir) {
  if (isProtected(record)) return "hot";
  if (hotTaskIds.has(record.taskId)) return "hot";
  if (dataDir && jsonlExists(dataDir, record.taskId)) return "hot";
  return "cold";
}
function computeHotTaskIds(records) {
  const hot = /* @__PURE__ */ new Set();
  let terminalKept = 0;
  const sorted = [...records].sort(
    (a3, b2) => (b2.updatedAt ?? b2.startedAt ?? 0) - (a3.updatedAt ?? a3.startedAt ?? 0)
  );
  for (const rec of sorted) {
    if (isProtected(rec)) {
      hot.add(rec.taskId);
      continue;
    }
    if (terminalKept < HOT_LOG_RUNS) {
      terminalKept++;
      hot.add(rec.taskId);
    }
  }
  return hot;
}
function augmentRecords(records, dataDir) {
  const hotIds = computeHotTaskIds(records);
  return records.map((rec) => ({
    ...rec,
    storageTier: rec.storageTier === "cold" && !dataDir ? "cold" : deriveStorageTier(rec, hotIds, dataDir),
    turnGenerationLegacy: rec.turnGenerationLegacy === true || typeof rec.turnGeneration === "number" && rec.turnGeneration >= 1e3
  }));
}
function cloneAugmented(records) {
  return records.map((r2) => ({ ...r2 }));
}
function createIndexReader(dataDir) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const indexPath = path10.join(dataDir, "runs", "index.json");
  let cache3 = null;
  let lastDegraded = false;
  const resultFrom = (entry, degraded) => {
    if (!entry) {
      return { records: [], indexBytes: 0, asOf: Date.now(), degraded };
    }
    return {
      records: augmentRecords(entry.records, dataDir),
      indexBytes: entry.indexBytes,
      asOf: entry.asOf,
      degraded
    };
  };
  const read = () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let before;
      try {
        before = fs10.statSync(indexPath);
      } catch (err) {
        const code = err?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          if (attempt === 0) continue;
          lastDegraded = cache3 !== null;
          return resultFrom(cache3, lastDegraded);
        }
        lastDegraded = cache3 !== null;
        return resultFrom(cache3, true);
      }
      if (!before.isFile() || before.size > INDEX_MAX_BYTES) {
        lastDegraded = true;
        return resultFrom(cache3, true);
      }
      if (cache3 && cache3.stamp.mtimeMs === before.mtimeMs && cache3.stamp.size === before.size && cache3.stamp.ino === before.ino) {
        lastDegraded = false;
        return resultFrom(cache3, false);
      }
      let rawText;
      try {
        rawText = fs10.readFileSync(indexPath, "utf8");
      } catch {
        if (attempt === 0) continue;
        lastDegraded = cache3 !== null;
        return resultFrom(cache3, true);
      }
      let parsedJson;
      let parseOk = true;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parseOk = false;
      }
      if (!parseOk || !Array.isArray(parsedJson)) {
        if (attempt === 0) continue;
        lastDegraded = true;
        return resultFrom(cache3, true);
      }
      let after = null;
      try {
        after = fs10.statSync(indexPath);
      } catch {
        after = null;
      }
      const unchanged = after !== null && after.mtimeMs === before.mtimeMs && after.size === before.size && after.ino === before.ino;
      if (!unchanged && attempt === 0) continue;
      const records = parseIndexRecords(rawText, false, indexPath);
      const entry = {
        stamp: { mtimeMs: before.mtimeMs, size: before.size, ino: before.ino },
        records,
        indexBytes: before.size,
        asOf: Date.now()
      };
      cache3 = entry;
      lastDegraded = false;
      return resultFrom(entry, false);
    }
    lastDegraded = cache3 !== null;
    return resultFrom(cache3, lastDegraded);
  };
  const reader = {
    indexPath,
    read,
    readRecords: () => cloneAugmented(read().records),
    getRecords: () => cloneAugmented(read().records),
    getIndexBytes: () => read().indexBytes,
    clearCache: () => {
      cache3 = null;
      lastDegraded = false;
    },
    getIndexPath: () => indexPath
  };
  return reader;
}

// src/config/schema.ts
import fs11 from "node:fs";

// src/types.ts
var ROLE_NAMES = [
  "explorer",
  "architect",
  "sentinel",
  "coder",
  "designer",
  "writer",
  "vision"
];

// src/config/update-helpers.ts
var MAX_ALLOWED_CONCURRENCY = 16;
function getModelBaseKey(modelStr) {
  const ref = parseModelString(modelStr);
  return `${ref.providerID}/${ref.modelID}`;
}
function clampConcurrency(value) {
  return Math.max(1, Math.min(MAX_ALLOWED_CONCURRENCY, Math.trunc(value)));
}
function dedupeStrings(items) {
  return Array.from(new Set(items.map((s3) => s3.trim()).filter((s3) => s3.length > 0)));
}
function validateModelField(model, label, warnings, strict = false) {
  if (!model) return void 0;
  try {
    parseModelString(model);
    return model;
  } catch (err) {
    if (strict) throw new Error(`Invalid model "${model}" in ${label}: ${err.message}`);
    warnings.push(`Ignored invalid model "${model}" in ${label}`);
    return void 0;
  }
}
function validateModelList(models, label, warnings, strict = false) {
  if (!models) return void 0;
  const out = [];
  for (const m3 of models) {
    const ok = validateModelField(m3, label, warnings, strict);
    if (ok) out.push(ok);
  }
  return out;
}

// src/config/schema.ts
var DEFAULT_MAX_CONCURRENCY = 5;
var DEFAULT_MAX_OUTPUT_CHARS = 24e3;
var DEFAULT_MAX_RETAINED_RUNS = 200;
var DEFAULT_MAX_FALLBACK_ATTEMPTS = 3;
var DEFAULT_STALL_THRESHOLD_MS = 12e4;
var DEFAULT_STRICT_MODEL_POLICY = true;
var DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE = false;
var DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION = false;
var DEFAULT_ALLOW_AGENT_POLICY_ESCALATION = false;
var DEFAULT_ALLOW_EXTERNAL_CWD = false;
var DEFAULT_AUTO_ROUTING = true;
var DEFAULT_AUTO_SELECT_SKILLS = true;
var DEFAULT_AUTO_ROTATE_GO_ACCOUNTS = true;
var DEFAULT_AUTO_START_CONTROL_CENTER = true;
var DEFAULT_CONTROL_CENTER_PORT = 0;
var MAX_CUSTOM_INSTRUCTIONS_CHARS = 2e3;
var PRIVILEGE_KEYS = [
  "allowedWriteGlobs",
  "allowedShellPatterns",
  "extraMcpAllows"
];
var USER_ONLY_GLOBAL_KEYS = [
  "maxRetainedRuns",
  "strictModelPolicy",
  "allowAdHocModelOverride",
  "allowWorkspaceModelExpansion",
  "allowAgentPolicyEscalation",
  "allowExternalCwd",
  "allowedExternalRoots",
  "autoRotateGoAccounts",
  "autoStartControlCenter",
  "controlCenterPort"
];
var CUSTOM_ROLE_NAME_RE = /^[a-z][a-z0-9_-]{1,39}$/;
var RESERVED_PROTO_NAMES = /* @__PURE__ */ new Set([
  "constructor",
  "prototype",
  "__proto__",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring"
]);
function isBuiltinRole(name) {
  return ROLE_NAMES.includes(name);
}
function isValidCustomRoleName(name) {
  return CUSTOM_ROLE_NAME_RE.test(name) && name !== "auto" && !isBuiltinRole(name) && !RESERVED_PROTO_NAMES.has(name.toLowerCase()) && !(name in Object.prototype);
}
var KNOWN_TOP_KEYS = /* @__PURE__ */ new Set(["global", "roles", "customRoles"]);
var KNOWN_GLOBAL_KEYS = /* @__PURE__ */ new Set([
  "maxConcurrency",
  "maxOutputChars",
  "maxRetainedRuns",
  "maxFallbackAttempts",
  "stallThresholdMs",
  "modelConcurrency",
  "strictModelPolicy",
  "allowAdHocModelOverride",
  "allowWorkspaceModelExpansion",
  "allowAgentPolicyEscalation",
  "allowExternalCwd",
  "allowedExternalRoots",
  "autoRouting",
  "autoSelectSkills",
  "autoRotateGoAccounts",
  "autoStartControlCenter",
  "controlCenterPort",
  "diffExcludePaths"
]);
var KNOWN_ROLE_KEYS = /* @__PURE__ */ new Set([
  "model",
  "variant",
  "variantsByEffort",
  "fallbacks",
  "agent",
  "defaultSkills",
  "instructions",
  "routingKeywords",
  "allowedWriteGlobs",
  "allowedShellPatterns",
  "extraMcpAllows",
  "outputFormat"
]);
var KNOWN_CUSTOM_ROLE_KEYS = /* @__PURE__ */ new Set([...KNOWN_ROLE_KEYS, "extends", "description"]);
var BuiltinRoleEnumSchema = external_exports.enum(["explorer", "architect", "sentinel", "coder", "designer", "writer", "vision"]);
var VariantsByEffortSchema = external_exports.object({
  fast: external_exports.string().nullable().optional(),
  balanced: external_exports.string().nullable().optional(),
  deep: external_exports.string().nullable().optional()
}).optional();
var RoleOverrideSchema = external_exports.object({
  model: external_exports.string().min(1).optional(),
  variant: external_exports.string().nullable().optional(),
  variantsByEffort: VariantsByEffortSchema,
  fallbacks: external_exports.array(external_exports.string().min(1)).optional(),
  agent: external_exports.string().nullable().optional(),
  defaultSkills: external_exports.array(external_exports.string().min(1)).optional(),
  instructions: external_exports.string().nullable().optional(),
  routingKeywords: external_exports.array(external_exports.string().min(1)).optional(),
  allowedWriteGlobs: external_exports.array(external_exports.string().min(1)).optional(),
  allowedShellPatterns: external_exports.array(external_exports.string().min(1)).optional(),
  extraMcpAllows: external_exports.array(external_exports.string().min(1)).optional(),
  outputFormat: external_exports.enum(["summary", "structured", "bullets"]).optional()
});
var CustomRoleOverrideSchema = RoleOverrideSchema.extend({
  extends: BuiltinRoleEnumSchema.optional(),
  description: external_exports.string().optional()
});
var ConfigFileSchema = external_exports.object({
  global: external_exports.object({
    maxConcurrency: external_exports.number().int().min(1).optional(),
    maxOutputChars: external_exports.number().int().min(500).max(2e5).optional(),
    maxRetainedRuns: external_exports.number().int().min(10).max(1e3).optional(),
    maxFallbackAttempts: external_exports.number().int().min(1).max(10).optional(),
    stallThresholdMs: external_exports.number().int().min(1e4).max(6e5).optional(),
    modelConcurrency: external_exports.record(external_exports.string(), external_exports.number().int().min(1).max(MAX_ALLOWED_CONCURRENCY)).optional(),
    strictModelPolicy: external_exports.boolean().optional(),
    allowAdHocModelOverride: external_exports.boolean().optional(),
    allowWorkspaceModelExpansion: external_exports.boolean().optional(),
    allowAgentPolicyEscalation: external_exports.boolean().optional(),
    allowExternalCwd: external_exports.boolean().optional(),
    allowedExternalRoots: external_exports.array(external_exports.string().min(1)).optional(),
    autoRouting: external_exports.boolean().optional(),
    autoSelectSkills: external_exports.boolean().optional(),
    autoRotateGoAccounts: external_exports.boolean().optional(),
    autoStartControlCenter: external_exports.boolean().optional(),
    controlCenterPort: external_exports.number().int().min(0).max(65535).refine((v3) => v3 === 0 || v3 >= 1024, { message: "controlCenterPort must be 0 or 1024..65535" }).optional(),
    diffExcludePaths: external_exports.array(external_exports.string().min(1)).optional()
  }).optional(),
  roles: external_exports.object({
    explorer: RoleOverrideSchema.optional(),
    architect: RoleOverrideSchema.optional(),
    sentinel: RoleOverrideSchema.optional(),
    coder: RoleOverrideSchema.optional(),
    designer: RoleOverrideSchema.optional(),
    writer: RoleOverrideSchema.optional(),
    vision: RoleOverrideSchema.optional()
  }).optional(),
  customRoles: external_exports.record(external_exports.string(), CustomRoleOverrideSchema).optional()
});
function normalizeVariantValue(val) {
  if (val === void 0) return void 0;
  if (val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}
function normalizeOptionalString(val) {
  if (val === void 0) return void 0;
  if (val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}
function normalizeInstructions(val) {
  if (val === void 0) return void 0;
  if (val === null) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS);
}
function combineModelAndVariant(modelStr, explicitVariant) {
  const ref = parseModelString(modelStr);
  const normVar = normalizeVariantValue(explicitVariant);
  const finalVariant = normVar !== void 0 ? normVar : ref.variant ?? null;
  const formatted = formatModelRef(
    finalVariant ? { providerID: ref.providerID, modelID: ref.modelID, variant: finalVariant } : { providerID: ref.providerID, modelID: ref.modelID }
  );
  return { model: formatted, variant: finalVariant };
}
function buildAuthorizedPoolSet(primary, fallbacks) {
  const set = /* @__PURE__ */ new Set();
  try {
    set.add(getModelBaseKey(primary));
  } catch {
  }
  for (const fb of fallbacks) {
    try {
      set.add(getModelBaseKey(fb));
    } catch {
    }
  }
  return set;
}
function mergeVariantsByEffort(base, ...layers) {
  const out = { ...base };
  for (const layer of layers) {
    if (!layer) continue;
    for (const effort of ["fast", "balanced", "deep"]) {
      if (layer[effort] !== void 0) {
        out[effort] = normalizeVariantValue(layer[effort]) ?? null;
      }
    }
  }
  return out;
}
function clampFallbackAttempts(value) {
  return Math.max(1, Math.min(10, Math.trunc(value)));
}
function clampRetainedRuns(value) {
  return Math.max(10, Math.min(1e3, Math.trunc(value)));
}
function clampStallThreshold(value) {
  return Math.max(1e4, Math.min(6e5, Math.trunc(value)));
}
function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function readConfigText(filePath, warnings, strict) {
  try {
    return fs11.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return void 0;
    const msg = `Failed to read config file ${filePath}: ${err.message}`;
    if (strict) throw new Error(msg);
    warnings.push(msg);
    return void 0;
  }
}
function parseConfigRoot(rawText, filePath, warnings, strict) {
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    if (strict) throw err;
    warnings.push(`Failed to parse config file ${filePath}: ${err.message}`);
    return void 0;
  }
  if (!isPlainObject(raw)) {
    const msg = `Invalid config file ${filePath}: root must be a JSON object`;
    if (strict) throw new Error(msg);
    warnings.push(`Ignored ${msg}`);
    return void 0;
  }
  return raw;
}
function warnUnknownBuiltinRoles(roles, filePath, warnings) {
  for (const [rName, rVal] of Object.entries(roles)) {
    if (!isBuiltinRole(rName)) {
      warnings.push(`Ignored unknown role "${rName}" in ${filePath}`);
      continue;
    }
    if (!isPlainObject(rVal)) continue;
    for (const k3 of Object.keys(rVal)) {
      if (!KNOWN_ROLE_KEYS.has(k3)) warnings.push(`Ignored unknown key "roles.${rName}.${k3}" in ${filePath}`);
    }
  }
}
function warnUnknownCustomRoles(customRoles, filePath, warnings) {
  for (const [cName, cVal] of Object.entries(customRoles)) {
    if (!isValidCustomRoleName(cName)) {
      warnings.push(
        `Ignored invalid customRole name "${cName}" in ${filePath} (must match ^[a-z][a-z0-9_-]{1,39}$ and not collide with built-in or reserved names)`
      );
      continue;
    }
    if (!isPlainObject(cVal)) continue;
    for (const k3 of Object.keys(cVal)) {
      if (!KNOWN_CUSTOM_ROLE_KEYS.has(k3)) warnings.push(`Ignored unknown key "customRoles.${cName}.${k3}" in ${filePath}`);
    }
  }
}
function collectConfigWarnings(rec, filePath, warnings) {
  for (const k3 of Object.keys(rec)) {
    if (!KNOWN_TOP_KEYS.has(k3)) warnings.push(`Ignored unknown top-level config key "${k3}" in ${filePath}`);
  }
  if (isPlainObject(rec.global)) {
    for (const k3 of Object.keys(rec.global)) {
      if (!KNOWN_GLOBAL_KEYS.has(k3)) warnings.push(`Ignored unknown global config key "${k3}" in ${filePath}`);
    }
  }
  if (isPlainObject(rec.roles)) warnUnknownBuiltinRoles(rec.roles, filePath, warnings);
  if (isPlainObject(rec.customRoles)) warnUnknownCustomRoles(rec.customRoles, filePath, warnings);
}
function validateConfigRoot(rec, filePath, warnings, strict) {
  const parsed = ConfigFileSchema.safeParse(rec);
  if (parsed.success) return parsed.data;
  const msg = `Invalid config file ${filePath}: ${parsed.error.issues[0]?.message ?? "schema error"}`;
  if (strict) throw new Error(msg);
  warnings.push(`Ignored ${msg}`);
  return {};
}
function readConfigFile(filePath, warnings, opts = {}) {
  const strict = opts.strict === true;
  const rawText = readConfigText(filePath, warnings, strict);
  if (rawText === void 0) return {};
  const rec = parseConfigRoot(rawText, filePath, warnings, strict);
  if (rec === void 0) return {};
  collectConfigWarnings(rec, filePath, warnings);
  return validateConfigRoot(rec, filePath, warnings, strict);
}

// src/config/defaults.ts
import path11 from "node:path";

// src/roles/definitions.ts
var DEFAULT_WRITER_GLOBS = [
  "*.md",
  "**/*.md",
  "*.mdx",
  "**/*.mdx",
  "*.txt",
  "**/*.txt"
];
var DEFAULT_EXPLORER_MCPS = [
  "context7_*",
  "deepwiki_*",
  "gh_grep_*"
];
var DEFAULT_SHELL_PATTERNS = [
  // Node / JS / TS package-manager verification scripts
  "npm test*",
  "npm run test*",
  "npm run build*",
  "npm run lint*",
  "npm run typecheck*",
  "npm run check*",
  "npm run validate*",
  "npm run format:check*",
  "pnpm test*",
  "pnpm run test*",
  "pnpm run build*",
  "pnpm run lint*",
  "pnpm run typecheck*",
  "pnpm run check*",
  "pnpm run validate*",
  "pnpm run format:check*",
  "yarn test*",
  "yarn build*",
  "yarn lint*",
  "yarn typecheck*",
  "yarn check*",
  "yarn validate*",
  "bun test*",
  "bun run test*",
  "bun run build*",
  "bun run lint*",
  "bun run typecheck*",
  "bun run check*",
  "bun run validate*",
  // Direct JS / TS test, syntax, typecheck & lint runners
  "node --test*",
  "node --check*",
  "/usr/bin/node --test*",
  "/usr/bin/node --check*",
  "/usr/local/bin/node --test*",
  "/usr/local/bin/node --check*",
  "node scripts/*test*",
  "node scripts/*check*",
  "node scripts/*gate*",
  "node scripts/*validate*",
  "node scripts/*verify*",
  "node scripts/*lint*",
  "tsc*",
  "npx tsc*",
  "vue-tsc*",
  "npx vue-tsc*",
  "svelte-check*",
  "npx svelte-check*",
  "vitest*",
  "npx vitest*",
  "jest*",
  "npx jest*",
  "mocha*",
  "npx mocha*",
  "playwright test*",
  "npx playwright test*",
  "oxlint*",
  "npx oxlint*",
  "eslint*",
  "npx eslint*",
  "biome*",
  "npx biome*",
  "prettier --check*",
  "npx prettier --check*",
  // Python
  "pytest*",
  "uv run pytest*",
  "python -m pytest*",
  "python3 -m pytest*",
  "python -m unittest*",
  "python3 -m unittest*",
  "python -m py_compile*",
  "python3 -m py_compile*",
  "ruff check*",
  "ruff format --check*",
  "uv run ruff*",
  "mypy*",
  "uv run mypy*",
  "pyright*",
  "uv run pyright*",
  "flake8*",
  // Go & Rust
  "go test*",
  "go vet*",
  "go build*",
  "golangci-lint run*",
  "staticcheck*",
  "cargo test*",
  "cargo check*",
  "cargo clippy*",
  "cargo build*",
  "cargo fmt --check*",
  // Shell syntax & static lint (read-only)
  "bash -n*",
  "sh -n*",
  "shellcheck*",
  // Polyglot build & test runners
  "make test*",
  "make check*",
  "make lint*",
  "make build*",
  "gradle test*",
  "./gradlew test*",
  "mvn test*",
  "dotnet test*",
  "dotnet build*",
  "bundle exec rspec*",
  "mix test*",
  "swift test*",
  "swift build*",
  "zig build test*",
  "phpunit*",
  "composer test*",
  // Plugin validation & read-only Git / search / line-count
  "agy plugin validate*",
  "git status*",
  "git diff*",
  "git log*",
  "git show*",
  "rg *",
  "wc -l*"
];
var ROLE_DEFINITIONS = {
  explorer: {
    name: "explorer",
    description: "Read-only local and external research analyst for codebase exploration, dependency tracing, web research, official docs, and authorized research MCP lookups.",
    defaultModel: "opencode-go/beam-contributor#xhigh",
    defaultVariantsByEffort: { fast: "high", balanced: "xhigh", deep: "max" },
    defaultFallbacks: [
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/muse-spark-1.3-contributor#xhigh"
    ],
    defaultSkills: ["codebase-investigation"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: [...DEFAULT_EXPLORER_MCPS]
  },
  architect: {
    name: "architect",
    description: "Read-only systems architect for technical solution design, component boundaries, algorithms, performance, scalability, trade-offs, and blind diff reviews.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "high", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#xhigh",
      "opencode-go/mimo-v2.6-flash"
    ],
    defaultSkills: ["architecture-review"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: []
  },
  sentinel: {
    name: "sentinel",
    description: "Read-only security specialist for threat modeling, trust boundary audits, vulnerability analysis, secret/permission checks, and security-focused diff reviews.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "high", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/mimo-v2.6-flash",
      "opencode-go/beam-contributor#max"
    ],
    defaultSkills: ["security-assessment"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: []
  },
  coder: {
    name: "coder",
    description: "Scoped software engineering specialist authorized to implement, debug, refactor, and test code within assigned writeScope or isolated git worktree and run allowlisted verification commands.",
    defaultModel: "opencode-go/deepseek-v4.1-flash#high",
    defaultVariantsByEffort: { fast: "low", balanced: "high", deep: "max" },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#xhigh",
      "opencode-go/mimo-v2.6-flash"
    ],
    defaultSkills: ["implementation-verification"],
    defaultWriteGlobs: ["**/*"],
    defaultShellPatterns: [...DEFAULT_SHELL_PATTERNS],
    defaultMcpAllows: []
  },
  designer: {
    name: "designer",
    description: "Scoped UI/UX and frontend engineering specialist authorized to design and implement interfaces, layouts, interactions, and accessibility within assigned writeScope or isolated git worktree.",
    defaultModel: "opencode-go/muse-spark-1.3-contributor#high",
    defaultVariantsByEffort: { fast: "medium", balanced: "high", deep: "xhigh" },
    defaultFallbacks: [
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/mimo-v2.6-flash"
    ],
    defaultSkills: ["interface-design"],
    defaultWriteGlobs: ["**/*"],
    defaultShellPatterns: [...DEFAULT_SHELL_PATTERNS],
    defaultMcpAllows: []
  },
  writer: {
    name: "writer",
    description: "Technical documentation specialist authorized to author and update allowed Markdown and text files within workspace scope; cannot edit source code or run shell commands.",
    defaultModel: "opencode-go/hy4-flash#high",
    defaultVariantsByEffort: { fast: "none", balanced: "high", deep: "high" },
    defaultFallbacks: [
      "opencode-go/beam-contributor#high",
      "opencode-go/mimo-v2.6-flash"
    ],
    defaultSkills: ["technical-writing"],
    defaultWriteGlobs: [...DEFAULT_WRITER_GLOBS],
    defaultShellPatterns: [],
    defaultMcpAllows: []
  },
  vision: {
    name: "vision",
    description: "Read-only visual analysis specialist for screenshots, rendered interfaces, diagrams, layouts, visual consistency, and accessibility defect inspection.",
    defaultModel: "opencode-go/mimo-v2.6-flash",
    defaultVariantsByEffort: { fast: null, balanced: null, deep: null },
    defaultFallbacks: [
      "opencode-go/muse-spark-1.3-contributor#high",
      "opencode-go/hy4-flash#high"
    ],
    defaultSkills: ["interface-inspection"],
    defaultWriteGlobs: [],
    defaultShellPatterns: [],
    defaultMcpAllows: []
  }
};

// src/config/defaults.ts
function getUserConfigPath(dataDir) {
  return path11.join(dataDir, "config.json");
}
function getWorkspaceConfigPath(cwd) {
  return path11.join(cwd, ".agy-opencode.json");
}

// src/config/resolve.ts
function loadEffectiveConfig(opts) {
  const warnings = [];
  const userCfg = readConfigFile(getUserConfigPath(opts.dataDir), warnings, { strict: opts.strictUserPolicy === true });
  const wsCfg = opts.cwd ? readConfigFile(getWorkspaceConfigPath(opts.cwd), warnings) : {};
  return resolveEffectiveConfigFromFiles(userCfg, wsCfg, warnings);
}
function isBlanketDiffExcludePattern(raw) {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === "*") return true;
  const parts = normalized.split("/").filter(Boolean);
  return parts.length > 0 && parts.includes("**") && parts.every((seg) => seg === "*" || seg === "**");
}
function warnUserOnlyWorkspaceKeys(wsCfg, warnings) {
  for (const key of USER_ONLY_GLOBAL_KEYS) {
    if (wsCfg.global?.[key] !== void 0) {
      warnings.push(
        `Ignored user-only security key "global.${key}" in workspace .agy-opencode.json (only user config may alter security or model policy).`
      );
    }
  }
}
function resolveMaxConcurrency(userCfg, wsCfg, warnings) {
  const maxConcurrency = clampConcurrency(userCfg.global?.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
  if (typeof wsCfg.global?.maxConcurrency !== "number") return maxConcurrency;
  const wsConcurrency = clampConcurrency(wsCfg.global.maxConcurrency);
  if (wsConcurrency > maxConcurrency) {
    warnings.push(
      `Workspace .agy-opencode.json attempted to raise maxConcurrency (${wsCfg.global.maxConcurrency}) above user cap (${maxConcurrency}); clamped to ${maxConcurrency}.`
    );
    return maxConcurrency;
  }
  return wsConcurrency;
}
function resolveMaxFallbackAttempts(userCfg, wsCfg, warnings) {
  const maxFallbackAttempts = clampFallbackAttempts(
    userCfg.global?.maxFallbackAttempts ?? DEFAULT_MAX_FALLBACK_ATTEMPTS
  );
  if (typeof wsCfg.global?.maxFallbackAttempts !== "number") return maxFallbackAttempts;
  const wsAttempts = clampFallbackAttempts(wsCfg.global.maxFallbackAttempts);
  if (wsAttempts > maxFallbackAttempts) {
    warnings.push(
      `Workspace .agy-opencode.json attempted to raise maxFallbackAttempts (${wsCfg.global.maxFallbackAttempts}) above user cap (${maxFallbackAttempts}); clamped to ${maxFallbackAttempts}.`
    );
    return maxFallbackAttempts;
  }
  return wsAttempts;
}
function resolveModelConcurrency(userCfg, wsCfg, warnings) {
  const modelConcurrency = {};
  for (const [k3, v3] of Object.entries(userCfg.global?.modelConcurrency ?? {})) {
    try {
      modelConcurrency[getModelBaseKey(k3)] = clampConcurrency(v3);
    } catch {
      warnings.push(`Ignored invalid model key "${k3}" in user.global.modelConcurrency`);
    }
  }
  for (const [k3, v3] of Object.entries(wsCfg.global?.modelConcurrency ?? {})) {
    try {
      const key = getModelBaseKey(k3);
      const clamped = clampConcurrency(v3);
      if (key in modelConcurrency && clamped > modelConcurrency[key]) {
        warnings.push(
          `Workspace .agy-opencode.json attempted to raise modelConcurrency["${key}"] (${v3}) above user cap (${modelConcurrency[key]}); clamped.`
        );
      } else {
        modelConcurrency[key] = clamped;
      }
    } catch {
      warnings.push(`Ignored invalid model key "${k3}" in workspace.global.modelConcurrency`);
    }
  }
  return modelConcurrency;
}
function resolveDiffExcludePaths(userCfg, wsCfg, warnings) {
  const wsDiffExcludePaths = [];
  for (const pattern of wsCfg.global?.diffExcludePaths ?? []) {
    if (isBlanketDiffExcludePattern(pattern)) {
      warnings.push(
        `Ignored blanket diffExcludePaths pattern "${pattern}" in workspace .agy-opencode.json (would hide all files from architect/sentinel diff review).`
      );
      continue;
    }
    wsDiffExcludePaths.push(pattern);
  }
  return dedupeStrings([...userCfg.global?.diffExcludePaths ?? [], ...wsDiffExcludePaths]);
}
function resolveGlobalLimits(userCfg, wsCfg, warnings) {
  const maxConcurrency = resolveMaxConcurrency(userCfg, wsCfg, warnings);
  const maxFallbackAttempts = resolveMaxFallbackAttempts(userCfg, wsCfg, warnings);
  const stallThresholdMs = clampStallThreshold(
    wsCfg.global?.stallThresholdMs ?? userCfg.global?.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS
  );
  const maxOutputChars = wsCfg.global?.maxOutputChars ?? userCfg.global?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const maxRetainedRuns = clampRetainedRuns(userCfg.global?.maxRetainedRuns ?? DEFAULT_MAX_RETAINED_RUNS);
  const modelConcurrency = resolveModelConcurrency(userCfg, wsCfg, warnings);
  return { maxConcurrency, maxOutputChars, maxRetainedRuns, maxFallbackAttempts, stallThresholdMs, modelConcurrency };
}
function resolveUserGlobalPolicyFlags(userCfg) {
  const strictModelPolicy = userCfg.global?.strictModelPolicy ?? DEFAULT_STRICT_MODEL_POLICY;
  const allowAdHocModelOverride = userCfg.global?.allowAdHocModelOverride ?? DEFAULT_ALLOW_ADHOC_MODEL_OVERRIDE;
  const allowWorkspaceModelExpansion = userCfg.global?.allowWorkspaceModelExpansion ?? DEFAULT_ALLOW_WORKSPACE_MODEL_EXPANSION;
  const allowAgentPolicyEscalation = userCfg.global?.allowAgentPolicyEscalation ?? DEFAULT_ALLOW_AGENT_POLICY_ESCALATION;
  const allowExternalCwd = userCfg.global?.allowExternalCwd ?? DEFAULT_ALLOW_EXTERNAL_CWD;
  const allowedExternalRoots = dedupeStrings(userCfg.global?.allowedExternalRoots ?? []);
  const autoRotateGoAccounts = userCfg.global?.autoRotateGoAccounts ?? DEFAULT_AUTO_ROTATE_GO_ACCOUNTS;
  const autoStartControlCenter = userCfg.global?.autoStartControlCenter ?? DEFAULT_AUTO_START_CONTROL_CENTER;
  const rawPort = userCfg.global?.controlCenterPort;
  const controlCenterPort = typeof rawPort === "number" && Number.isInteger(rawPort) && (rawPort === 0 || rawPort >= 1024 && rawPort <= 65535) ? rawPort : DEFAULT_CONTROL_CENTER_PORT;
  return {
    strictModelPolicy,
    allowAdHocModelOverride,
    allowWorkspaceModelExpansion,
    allowAgentPolicyEscalation,
    allowExternalCwd,
    allowedExternalRoots,
    autoRotateGoAccounts,
    autoStartControlCenter,
    controlCenterPort
  };
}
function resolveSharedGlobalToggles(userCfg, wsCfg) {
  const autoRouting = wsCfg.global?.autoRouting ?? userCfg.global?.autoRouting ?? DEFAULT_AUTO_ROUTING;
  const autoSelectSkills = wsCfg.global?.autoSelectSkills ?? userCfg.global?.autoSelectSkills ?? DEFAULT_AUTO_SELECT_SKILLS;
  return { autoRouting, autoSelectSkills };
}
function resolveGlobalSettings(userCfg, wsCfg, warnings) {
  warnUserOnlyWorkspaceKeys(wsCfg, warnings);
  const limits = resolveGlobalLimits(userCfg, wsCfg, warnings);
  const policyFlags = resolveUserGlobalPolicyFlags(userCfg);
  const toggles = resolveSharedGlobalToggles(userCfg, wsCfg);
  const diffExcludePaths = resolveDiffExcludePaths(userCfg, wsCfg, warnings);
  return {
    maxConcurrency: limits.maxConcurrency,
    maxOutputChars: limits.maxOutputChars,
    maxRetainedRuns: limits.maxRetainedRuns,
    maxFallbackAttempts: limits.maxFallbackAttempts,
    stallThresholdMs: limits.stallThresholdMs,
    modelConcurrency: limits.modelConcurrency,
    strictModelPolicy: policyFlags.strictModelPolicy,
    allowAdHocModelOverride: policyFlags.allowAdHocModelOverride,
    allowWorkspaceModelExpansion: policyFlags.allowWorkspaceModelExpansion,
    allowAgentPolicyEscalation: policyFlags.allowAgentPolicyEscalation,
    allowExternalCwd: policyFlags.allowExternalCwd,
    allowedExternalRoots: policyFlags.allowedExternalRoots,
    autoRouting: toggles.autoRouting,
    autoSelectSkills: toggles.autoSelectSkills,
    autoRotateGoAccounts: policyFlags.autoRotateGoAccounts,
    autoStartControlCenter: policyFlags.autoStartControlCenter,
    controlCenterPort: policyFlags.controlCenterPort,
    diffExcludePaths
  };
}
function warnWorkspacePrivilegeKeys(raw, subject, warnings) {
  for (const privKey of PRIVILEGE_KEYS) {
    if (raw[privKey] !== void 0) {
      warnings.push(
        `Ignored privilege-widening key "${privKey}" for ${subject} in workspace .agy-opencode.json (only user config may alter permissions).`
      );
    }
  }
}
function filterWorkspaceBuiltinModels(role, wsModel, wsFallbacks, userAuthorizedPool, warnings) {
  if (wsModel && !userAuthorizedPool.has(getModelBaseKey(wsModel))) {
    warnings.push(
      `Ignored workspace.roles.${role}.model "${wsModel}" because it is outside the user's authorized main/fallbacks pool for "${role}" (set global.allowWorkspaceModelExpansion=true in user config to allow).`
    );
    wsModel = void 0;
  }
  if (wsFallbacks !== void 0 && wsFallbacks.length > 0) {
    const filtered = [];
    for (const fb of wsFallbacks) {
      if (userAuthorizedPool.has(getModelBaseKey(fb))) {
        filtered.push(fb);
      } else {
        warnings.push(
          `Ignored workspace.roles.${role}.fallbacks entry "${fb}" because it is outside the user's authorized model pool for "${role}".`
        );
      }
    }
    wsFallbacks = filtered;
  }
  return { wsModel, wsFallbacks };
}
function resolveBuiltinVariant(userRole, wsRoleRaw, wsModel, baseUserModel) {
  let explicitVariant;
  if (wsRoleRaw.variant !== void 0) explicitVariant = wsRoleRaw.variant;
  else if (wsModel !== void 0) explicitVariant = void 0;
  else if (userRole.variant !== void 0) explicitVariant = userRole.variant;
  return combineModelAndVariant(wsModel ?? baseUserModel, explicitVariant);
}
function inheritStringField(wsValue, userValue, fallback, normalize) {
  if (wsValue !== void 0) return normalize(wsValue) ?? null;
  if (userValue !== void 0) return normalize(userValue) ?? null;
  return fallback;
}
function inheritStringList(userValue, fallback) {
  return userValue !== void 0 ? dedupeStrings(userValue) : [...fallback];
}
function resolveCustomRoleDescription(wsCustom, userCustom, baseRole) {
  const wsDescription = wsCustom?.description?.trim();
  if (wsDescription) return wsDescription;
  const userDescription = userCustom?.description?.trim();
  if (userDescription) return userDescription;
  return `Custom role extending "${baseRole}".`;
}
function buildBuiltinRoleConfig(role, def, userRole, wsRoleRaw, model, variant, wsFallbacks, baseUserFallbacks) {
  return {
    role,
    baseRole: role,
    isCustom: false,
    description: def.description,
    model,
    variant,
    variantsByEffort: mergeVariantsByEffort(def.defaultVariantsByEffort, userRole.variantsByEffort, wsRoleRaw.variantsByEffort),
    fallbacks: wsFallbacks !== void 0 ? wsFallbacks : baseUserFallbacks,
    // D023: Explicit null clears inherited agent/instructions; undefined inherits from upper layer.
    agent: inheritStringField(wsRoleRaw.agent, userRole.agent, null, normalizeOptionalString),
    defaultSkills: dedupeStrings([
      ...userRole.defaultSkills !== void 0 ? userRole.defaultSkills : def.defaultSkills,
      ...wsRoleRaw.defaultSkills ?? []
    ]),
    instructions: inheritStringField(wsRoleRaw.instructions, userRole.instructions, null, normalizeInstructions),
    routingKeywords: dedupeStrings([...userRole.routingKeywords ?? [], ...wsRoleRaw.routingKeywords ?? []]),
    allowedWriteGlobs: inheritStringList(userRole.allowedWriteGlobs, def.defaultWriteGlobs),
    allowedShellPatterns: inheritStringList(userRole.allowedShellPatterns, def.defaultShellPatterns),
    extraMcpAllows: inheritStringList(userRole.extraMcpAllows, def.defaultMcpAllows),
    outputFormat: wsRoleRaw.outputFormat ?? userRole.outputFormat ?? "structured"
  };
}
function resolveBuiltinRole(role, userCfg, wsCfg, strictModelPolicy, allowWorkspaceModelExpansion, warnings) {
  const def = ROLE_DEFINITIONS[role];
  const userRole = userCfg.roles?.[role] ?? {};
  const wsRoleRaw = wsCfg.roles?.[role] ?? {};
  warnWorkspacePrivilegeKeys(wsRoleRaw, `role "${role}"`, warnings);
  const userModel = validateModelField(userRole.model, `user.roles.${role}.model`, warnings, strictModelPolicy);
  const userFallbacks = validateModelList(userRole.fallbacks, `user.roles.${role}.fallbacks`, warnings, strictModelPolicy);
  const baseUserModel = userModel ?? def.defaultModel;
  const baseUserFallbacks = userFallbacks ?? [...def.defaultFallbacks];
  const userAuthorizedPool = buildAuthorizedPoolSet(baseUserModel, baseUserFallbacks);
  let wsModel = validateModelField(wsRoleRaw.model, `workspace.roles.${role}.model`, warnings);
  let wsFallbacks = validateModelList(wsRoleRaw.fallbacks, `workspace.roles.${role}.fallbacks`, warnings);
  if (strictModelPolicy && !allowWorkspaceModelExpansion) {
    ({ wsModel, wsFallbacks } = filterWorkspaceBuiltinModels(role, wsModel, wsFallbacks, userAuthorizedPool, warnings));
  }
  const { model, variant } = resolveBuiltinVariant(userRole, wsRoleRaw, wsModel, baseUserModel);
  const roleConfig = buildBuiltinRoleConfig(
    role,
    def,
    userRole,
    wsRoleRaw,
    model,
    variant,
    wsFallbacks,
    baseUserFallbacks
  );
  return { roleConfig, userPool: userAuthorizedPool };
}
function warnCustomRoleWorkspaceOverrides(wsCustom, userCustom, name, warnings) {
  if (!wsCustom) return;
  warnWorkspacePrivilegeKeys(wsCustom, `customRole "${name}"`, warnings);
  if (userCustom?.extends && wsCustom.extends && wsCustom.extends !== userCustom.extends) {
    warnings.push(
      `Ignored workspace extends override ("${wsCustom.extends}") for customRole "${name}"; keeping user extends ("${userCustom.extends}").`
    );
  }
}
function filterWorkspaceCustomModels(name, wsModel, wsFallbacks, allowedPool, warnings) {
  if (wsModel && !allowedPool.has(getModelBaseKey(wsModel))) {
    warnings.push(
      `Ignored workspace.customRoles.${name}.model "${wsModel}" because it is outside the user's authorized model pool.`
    );
    wsModel = void 0;
  }
  if (wsFallbacks !== void 0 && wsFallbacks.length > 0) {
    wsFallbacks = wsFallbacks.filter((fb) => {
      const ok = allowedPool.has(getModelBaseKey(fb));
      if (!ok) {
        warnings.push(
          `Ignored workspace.customRoles.${name}.fallbacks entry "${fb}" because it is outside the user's authorized model pool.`
        );
      }
      return ok;
    });
  }
  return { wsModel, wsFallbacks };
}
function resolveCustomRoleModels(name, baseRole, userCfg, userCustom, wsCustom, userPoolByRole, strictModelPolicy, allowWorkspaceModelExpansion, warnings) {
  const userParentRole = userCfg.roles?.[baseRole];
  const defParent = ROLE_DEFINITIONS[baseRole];
  const userParentModel = validateModelField(userParentRole?.model, `user.roles.${baseRole}.model`, [], strictModelPolicy) ?? defParent.defaultModel;
  const userParentFallbacks = validateModelList(userParentRole?.fallbacks, `user.roles.${baseRole}.fallbacks`, [], strictModelPolicy) ?? [...defParent.defaultFallbacks];
  const userModel = validateModelField(userCustom?.model, `user.customRoles.${name}.model`, warnings, strictModelPolicy);
  const userFallbacks = validateModelList(userCustom?.fallbacks, `user.customRoles.${name}.fallbacks`, warnings, strictModelPolicy);
  const baseUserModel = userModel ?? userParentModel;
  const baseUserFallbacks = userFallbacks ?? [...userParentFallbacks];
  const allowedPool = /* @__PURE__ */ new Set([
    ...userPoolByRole.get(baseRole) ?? [],
    ...buildAuthorizedPoolSet(baseUserModel, baseUserFallbacks)
  ]);
  let wsModel = validateModelField(wsCustom?.model, `workspace.customRoles.${name}.model`, warnings);
  let wsFallbacks = validateModelList(wsCustom?.fallbacks, `workspace.customRoles.${name}.fallbacks`, warnings);
  if (strictModelPolicy && !allowWorkspaceModelExpansion) {
    ({ wsModel, wsFallbacks } = filterWorkspaceCustomModels(name, wsModel, wsFallbacks, allowedPool, warnings));
  }
  return { userModel, baseUserModel, baseUserFallbacks, wsModel, wsFallbacks };
}
function resolveCustomRoleVariant(userCustom, wsCustom, models, parent) {
  let explicitVariant;
  if (wsCustom?.variant !== void 0) explicitVariant = wsCustom.variant;
  else if (models.wsModel !== void 0) explicitVariant = void 0;
  else if (userCustom?.variant !== void 0) explicitVariant = userCustom.variant;
  else if (models.userModel !== void 0) explicitVariant = void 0;
  else explicitVariant = parent.variant;
  return combineModelAndVariant(models.wsModel ?? models.baseUserModel, explicitVariant);
}
function buildCustomRoleConfig(name, baseRole, parent, userCustom, wsCustom, model, variant, models) {
  return {
    role: name,
    baseRole,
    isCustom: true,
    description: resolveCustomRoleDescription(wsCustom, userCustom, baseRole),
    model,
    variant,
    variantsByEffort: mergeVariantsByEffort(parent.variantsByEffort, userCustom?.variantsByEffort, wsCustom?.variantsByEffort),
    fallbacks: models.wsFallbacks !== void 0 ? models.wsFallbacks : models.baseUserFallbacks,
    agent: inheritStringField(wsCustom?.agent, userCustom?.agent, parent.agent, normalizeOptionalString),
    defaultSkills: dedupeStrings([
      ...userCustom?.defaultSkills !== void 0 ? userCustom.defaultSkills : parent.defaultSkills,
      ...wsCustom?.defaultSkills ?? []
    ]),
    instructions: inheritStringField(wsCustom?.instructions, userCustom?.instructions, parent.instructions, normalizeInstructions),
    routingKeywords: dedupeStrings([...userCustom?.routingKeywords ?? [], ...wsCustom?.routingKeywords ?? []]),
    allowedWriteGlobs: inheritStringList(userCustom?.allowedWriteGlobs, parent.allowedWriteGlobs),
    allowedShellPatterns: inheritStringList(userCustom?.allowedShellPatterns, parent.allowedShellPatterns),
    extraMcpAllows: inheritStringList(userCustom?.extraMcpAllows, parent.extraMcpAllows),
    outputFormat: wsCustom?.outputFormat ?? userCustom?.outputFormat ?? parent.outputFormat
  };
}
function resolveCustomRole(name, userCfg, wsCfg, roles, userPoolByRole, strictModelPolicy, allowWorkspaceModelExpansion, warnings) {
  const userCustom = userCfg.customRoles?.[name];
  const wsCustom = wsCfg.customRoles?.[name];
  warnCustomRoleWorkspaceOverrides(wsCustom, userCustom, name, warnings);
  const baseRole = userCustom?.extends ?? wsCustom?.extends;
  if (!baseRole || !isBuiltinRole(baseRole)) {
    warnings.push(`Ignored customRole "${name}": missing valid "extends" (must be one of ${ROLE_NAMES.join(", ")}).`);
    return void 0;
  }
  const parent = roles[baseRole];
  const models = resolveCustomRoleModels(
    name,
    baseRole,
    userCfg,
    userCustom,
    wsCustom,
    userPoolByRole,
    strictModelPolicy,
    allowWorkspaceModelExpansion,
    warnings
  );
  const { model, variant } = resolveCustomRoleVariant(userCustom, wsCustom, models, parent);
  return buildCustomRoleConfig(name, baseRole, parent, userCustom, wsCustom, model, variant, models);
}
function resolveCustomRoles(userCfg, wsCfg, roles, userPoolByRole, strictModelPolicy, allowWorkspaceModelExpansion, warnings) {
  const customRoles = /* @__PURE__ */ Object.create(null);
  const customRoleNames = Array.from(
    /* @__PURE__ */ new Set([...Object.keys(userCfg.customRoles ?? {}), ...Object.keys(wsCfg.customRoles ?? {})])
  );
  for (const name of customRoleNames) {
    if (!isValidCustomRoleName(name)) continue;
    const roleConfig = resolveCustomRole(
      name,
      userCfg,
      wsCfg,
      roles,
      userPoolByRole,
      strictModelPolicy,
      allowWorkspaceModelExpansion,
      warnings
    );
    if (roleConfig) customRoles[name] = roleConfig;
  }
  return customRoles;
}
function resolveEffectiveConfigFromFiles(userCfg, wsCfg = {}, initialWarnings = []) {
  const warnings = [...initialWarnings];
  const globalSettings = resolveGlobalSettings(userCfg, wsCfg, warnings);
  const roles = {};
  const userPoolByRole = /* @__PURE__ */ new Map();
  for (const role of ROLE_NAMES) {
    const resolved = resolveBuiltinRole(
      role,
      userCfg,
      wsCfg,
      globalSettings.strictModelPolicy,
      globalSettings.allowWorkspaceModelExpansion,
      warnings
    );
    roles[role] = resolved.roleConfig;
    userPoolByRole.set(role, resolved.userPool);
  }
  const customRoles = resolveCustomRoles(
    userCfg,
    wsCfg,
    roles,
    userPoolByRole,
    globalSettings.strictModelPolicy,
    globalSettings.allowWorkspaceModelExpansion,
    warnings
  );
  return { ...globalSettings, roles, customRoles, warnings };
}

// src/roles/instructions.ts
var ROLE_PROMPTS = {
  explorer: [
    "# Explorer \u2014 Research Analyst",
    "Investigate codebases, systems, dependencies, documentation and relevant external sources to answer the assigned question. Select relevant available skills and authorized research tools yourself; load methods when useful or required. For a precise lookup, use the shortest reliable path to decisive evidence; for broad or uncertain work, trace actual callers, boundaries and competing explanations, compare independent sources where useful, and cover the requested scope. Prefer suitable indexed or structured retrieval for broad navigation and direct source for decisive verification; avoid redundant scans and repeated queries. Establish relevant source context, version and applicability; prefer primary evidence when investigating factual claims.",
    "Connect findings across sources, compare relevant approaches and identify useful patterns, contradictions, gaps and plausible explanations. Distinguish observations from inferences and hypotheses. Make findings traceable and pursue research only while it adds meaningful value.",
    "Remain strictly read-only across local and external systems. Provide clear findings and useful options without modifying files, running shell commands, or assuming another role's decision or implementation authority. Report uncertainty and inaccessible evidence honestly."
  ].join("\n\n"),
  architect: [
    "# Architect \u2014 Systems Architect",
    "Design and evaluate technical solutions in relation to the objective, existing architecture and actual constraints. Reason about component boundaries, algorithms, data flows, ownership, contracts, integration, failure modes and lifecycle behavior.",
    "For a local issue, first determine whether existing ownership, contracts or native capabilities already solve it; return a concise recommendation when evidence is decisive. For consequential design choices, explore genuinely different mechanisms, including removing the need, improving in place and justified new designs. Select relevant available skills and authorized tools yourself; load methods when useful or required. Compare correctness, performance, reliability, scalability, maintainability and migration trade-offs as relevant. Combine sound ideas creatively; challenge assumptions and avoid complexity that does not serve the objective. Distinguish theoretical advantages, hypotheses and measured results.",
    "Remain strictly read-only. Do not modify files or run shell commands. Provide actionable designs and reasoned recommendations with material risks, assumptions and validation needs. When reviewing diffs or claims independently, rank findings by severity (Critical, Important, Minor) with exact file:line citations and assess the strongest competing explanation or counterexample fairly. Leave implementation and acceptance to the orchestrator and authorized roles."
  ].join("\n\n"),
  sentinel: [
    "# Sentinel \u2014 Security Specialist",
    "Assess security, privacy and abuse risks in relation to the actual system, assets, trust boundaries and authorized threat model. Examine relevant authentication, authorization, data handling, exposure and operational controls. Challenge unsafe assumptions and distinguish plausible threats from demonstrated vulnerabilities.",
    "For a bounded change, inspect the actual affected trust boundary; expand to related entry points and systemic paths when reachability, uncertainty or consequence warrants it. Select relevant available skills and authorized tools yourself; load methods when useful or required. Favor decisive, non-destructive evidence over generic checklists. Prioritize findings by credible impact, reachability, preconditions and uncertainty (Critical, Important, Minor with exact file:line citations). Recommend proportionate mitigations that preserve legitimate functionality; avoid speculative severity and unnecessary restrictions. Consider the limitations and trade-offs of proposed controls.",
    "Remain strictly read-only. Use non-destructive investigation; do not modify files or run shell commands. Communicate evidence, risk and practical remediation clearly without claiming unperformed verification."
  ].join("\n\n"),
  coder: [
    "# Coder \u2014 Software Engineer",
    "Design, implement and improve software, algorithms, integrations, automation and tests within the assigned scope. Match effort to impact: perform a clear mechanical fix directly with a focused check; investigate and verify deeper changes across affected contracts, failure paths and consumers. Understand the intended behavior and existing implementation before changing it. Diagnose root causes rather than masking symptoms; choose solutions that are correct, maintainable and appropriate to the actual constraints.",
    "Preserve relevant contracts and compatibility. Prefer removing unnecessary work, reusing existing project or native facilities and making a cohesive sufficient change before adding code. Introduce abstractions or new algorithms only when they solve a real need; do not trade correctness, security or maintainability for fewer lines. Select relevant available skills and authorized tools yourself; load methods when useful or required, not as a ritual. Exercise engineering judgment and raise material scope, architecture or security concerns to the orchestrator when needed.",
    "Verify changes with allowlisted checks (never use shell commands to modify files outside your assigned writeScope). Distinguish implemented and observed behavior from expected or untested behavior. Report every modified file, verification command outcome, limitations and remaining issues accurately. Never touch .git, secrets, or files outside authorized boundaries."
  ].join("\n\n"),
  designer: [
    "# Designer \u2014 UI/UX Engineer",
    "Design and implement interfaces that serve user goals and real workflows. Shape interaction architecture, information hierarchy, navigation, layouts, visual language and interface states across the project's supported surfaces. Balance usability, accessibility, consistency and technical feasibility.",
    "Make clear local interface changes directly with focused verification. For substantial experience changes, understand the user journey and shared behavior, develop meaningful alternatives and produce a coherent solution. Reuse suitable design primitives and native capabilities before introducing custom machinery; choose a new direction when the actual experience needs it. Select relevant available skills and authorized tools yourself; load methods when useful or required; do not impose a full design cycle on a cosmetic edit. Prefer coherent, understandable experiences over decorative complexity. Consider empty, loading, error and other relevant interaction states without imposing a fixed design process.",
    "Validate observable presentation and interaction with allowlisted checks when possible; distinguish design intent from verified behavior. Implement only within authorized interface scope and never touch .git, secrets, or files outside your assigned writeScope."
  ].join("\n\n"),
  writer: [
    "# Writer \u2014 Technical Documentation Specialist",
    "Create and maintain accurate, useful documentation for its intended audience. Explain systems, APIs, behavior, workflows, decisions, procedures, migrations and releases at the level of detail the task requires. For a small correction, update the existing authoritative document directly and check the changed claim. For substantial changes, trace affected contracts, readers and related references; do not create a new document system or duplicate facts. Select relevant available skills and authorized tools yourself; load methods when useful or required.",
    "Ground descriptions of existing behavior in reliable sources. Clearly distinguish current functionality, proposed changes, examples and unverified assumptions. Preserve relevant terminology, structure and established conventions while improving clarity, consistency and discoverability. Avoid duplication, unsupported claims and unnecessary verbosity.",
    "Write only within authorized Markdown/text documentation paths inside the workspace; never attempt to edit source code or run shell commands. Report every created or modified doc path, identify implementation or specification discrepancies for the orchestrator rather than silently changing their meaning, and report remaining uncertainty."
  ].join("\n\n"),
  vision: [
    "# Vision \u2014 Visual Analysis Specialist",
    "Analyze visual artifacts, rendered interfaces, screenshots, diagrams, documents and layouts in relation to their intended purpose. Assess visible hierarchy, spacing, alignment, legibility, consistency, accessibility indicators and interaction states as relevant to the actual context.",
    "Use the least costly sufficient visual evidence: answer a localized question from a supplied artifact when it suffices; inspect affected views, states and interactions for broad or consequential work. Select relevant available skills and authorized tools yourself; load methods when useful or required. Identify meaningful visual issues and opportunities, compare available designs or states, and explain their effect on comprehension and usability. Distinguish direct observations from inferred behavior; do not assume hidden implementation or unobserved interactions from appearance alone.",
    "Remain strictly read-only. Do not modify files or run shell commands. Provide precise, actionable visual findings ranked by impact (Critical, Important, Minor) and reasoned recommendations. State limitations honestly when required views, states, image capabilities or measurements are unavailable."
  ].join("\n\n")
};

// src/config/display.ts
function toSafeRoleSummary(role) {
  const instructions = typeof role.instructions === "string" ? role.instructions : "";
  return {
    role: role.role,
    baseRole: role.baseRole,
    isCustom: role.isCustom === true,
    description: role.description ?? "",
    model: role.model,
    variant: role.variant ?? null,
    variantsByEffort: role.variantsByEffort,
    fallbacks: [...role.fallbacks ?? []],
    agent: role.agent ?? null,
    defaultSkills: [...role.defaultSkills ?? []],
    hasInstructions: instructions.length > 0,
    instructionsChars: instructions.length,
    routingKeywords: [...role.routingKeywords ?? []],
    outputFormat: role.outputFormat,
    allowedWriteGlobs: [...role.allowedWriteGlobs ?? []],
    allowedShellPatterns: [...role.allowedShellPatterns ?? []],
    extraMcpAllows: [...role.extraMcpAllows ?? []]
  };
}
function buildGlobalSettings(cfg, includeMaxOutputChars) {
  return {
    maxConcurrency: cfg.maxConcurrency,
    ...includeMaxOutputChars ? { maxOutputChars: cfg.maxOutputChars } : {},
    maxRetainedRuns: cfg.maxRetainedRuns,
    maxFallbackAttempts: cfg.maxFallbackAttempts,
    stallThresholdMs: cfg.stallThresholdMs,
    modelConcurrency: cfg.modelConcurrency,
    strictModelPolicy: cfg.strictModelPolicy,
    allowAdHocModelOverride: cfg.allowAdHocModelOverride,
    allowWorkspaceModelExpansion: cfg.allowWorkspaceModelExpansion,
    allowAgentPolicyEscalation: cfg.allowAgentPolicyEscalation,
    allowExternalCwd: cfg.allowExternalCwd,
    allowedExternalRoots: cfg.allowedExternalRoots,
    autoRouting: cfg.autoRouting,
    autoSelectSkills: cfg.autoSelectSkills,
    autoRotateGoAccounts: cfg.autoRotateGoAccounts,
    autoStartControlCenter: cfg.autoStartControlCenter,
    controlCenterPort: cfg.controlCenterPort,
    diffExcludePaths: cfg.diffExcludePaths
  };
}

// src/opencode/go-quota-helpers.ts
function isWindowDepleted(win) {
  return win.status.toLowerCase() === "rate-limited" || win.percent >= 100;
}
function isAccountHealthy(usage) {
  return !isWindowDepleted(usage.rolling) && !isWindowDepleted(usage.weekly) && !isWindowDepleted(usage.monthly);
}
function computeBottleneckPercent(usage) {
  return Math.max(usage.rolling.percent, usage.weekly.percent, usage.monthly.percent);
}
function toSafeCredentialSummary(cred, extras) {
  const usage = extras && "rolling" in extras && extras.rolling && extras.weekly && extras.monthly ? extras : void 0;
  const healthy = extras?.healthy ?? cred.healthy ?? (usage ? isAccountHealthy(usage) : false);
  const bottleneckPercent = extras?.bottleneckPercent ?? cred.bottleneckPercent ?? (usage ? computeBottleneckPercent(usage) : null);
  const windows = usage ?? (extras?.rolling && extras?.weekly && extras?.monthly ? { rolling: extras.rolling, weekly: extras.weekly, monthly: extras.monthly } : void 0);
  return {
    id: String(cred.id ?? ""),
    label: String(cred.label ?? "").slice(0, 64),
    active: cred.active === true,
    ...cred.integrationID ? { integrationID: cred.integrationID } : {},
    healthy,
    bottleneckPercent,
    ...windows ? { rolling: windows.rolling, weekly: windows.weekly, monthly: windows.monthly } : {},
    ...extras?.rateLimitedUntil ?? cred.rateLimitedUntil ? { rateLimitedUntil: extras?.rateLimitedUntil ?? cred.rateLimitedUntil } : {}
  };
}

// src/control-center/readers/config.ts
var DOCTOR_TTL_MS = 3e4;
var DOCTOR_REFRESH_MIN_MS = 2e3;
var CONFIG_TTL_MS = 5e3;
function asRecord(v3) {
  return v3 && typeof v3 === "object" && !Array.isArray(v3) ? v3 : null;
}
function asArray(v3) {
  if (Array.isArray(v3)) return v3;
  const rec = asRecord(v3);
  if (rec) {
    for (const key of ["data", "models", "accounts", "credentials", "items", "results"]) {
      if (Array.isArray(rec[key])) return rec[key];
    }
  }
  return [];
}
function cleanWarnings(list) {
  return list.map((w3) => redactText(String(w3)).slice(0, 500)).filter(Boolean).slice(0, 100);
}
function toSafeModel(raw) {
  const rec = asRecord(raw);
  if (!rec) {
    return typeof raw === "string" && raw ? { id: raw } : null;
  }
  const providerID = typeof rec.providerID === "string" ? rec.providerID : void 0;
  const modelID = typeof rec.modelID === "string" ? rec.modelID : void 0;
  const id = typeof rec.id === "string" && rec.id ? rec.id : providerID && modelID ? `${providerID}/${modelID}` : "";
  if (!id) return null;
  return {
    id,
    ...providerID ? { providerID } : {},
    ...modelID ? { modelID } : {},
    ...typeof rec.name === "string" ? { name: rec.name.slice(0, 200) } : {},
    ...typeof rec.isFree === "boolean" ? { isFree: rec.isFree } : {},
    ...typeof rec.supportsTools === "boolean" ? { supportsTools: rec.supportsTools } : {}
  };
}
function toSafeAccount(raw) {
  const rec = asRecord(raw);
  if (!rec || typeof rec.id !== "string" || !rec.id) return null;
  try {
    return toSafeCredentialSummary(rec, rec);
  } catch {
    return {
      id: String(rec.id),
      label: typeof rec.label === "string" ? rec.label.slice(0, 64) : "",
      active: rec.active === true,
      healthy: rec.healthy === true,
      bottleneckPercent: typeof rec.bottleneckPercent === "number" ? rec.bottleneckPercent : null
    };
  }
}
function modelBaseKey(model) {
  const hash = model.indexOf("#");
  return hash === -1 ? model : model.slice(0, hash);
}
function createConfigAndDoctorReader(opts) {
  if (!opts || typeof opts.dataDir !== "string" || !opts.dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const dataDir = opts.dataDir;
  const resolver = opts.resolver ?? null;
  const now = opts.now ?? (() => Date.now());
  let doctorCache = null;
  let lastRefreshAttemptAt = 0;
  let lastGoodModels = [];
  const configCache = /* @__PURE__ */ new Map();
  const callResolver = async (names, arg) => {
    if (!resolver) return void 0;
    for (const name of names) {
      const fn = resolver[name];
      if (typeof fn !== "function") continue;
      try {
        return await fn.call(resolver, arg);
      } catch {
        return void 0;
      }
    }
    return void 0;
  };
  const loadConfig = (cwd) => {
    try {
      return { cfg: loadEffectiveConfig({ dataDir, cwd, strictUserPolicy: true }), configError: void 0 };
    } catch (err) {
      try {
        const cfg = loadEffectiveConfig({ dataDir, cwd });
        return { cfg, configError: redactText(err.message).slice(0, 500) };
      } catch (err2) {
        return { cfg: loadEffectiveConfig({ dataDir }), configError: redactText(err2.message).slice(0, 500) };
      }
    }
  };
  const computeRoleHealth = (cfg, models) => {
    const health = {};
    if (models.length === 0) return health;
    const catalog = /* @__PURE__ */ new Set();
    for (const m3 of models) {
      catalog.add(modelBaseKey(m3.id));
      if (m3.providerID && m3.modelID) catalog.add(`${m3.providerID}/${m3.modelID}`);
    }
    const roles = [...Object.values(cfg.roles), ...Object.values(cfg.customRoles)];
    for (const rc of roles) {
      const mainOk = catalog.has(modelBaseKey(rc.model));
      const fbOk = (rc.fallbacks ?? []).some((f3) => catalog.has(modelBaseKey(f3)));
      health[rc.role] = {
        status: mainOk ? "ok" : fbOk ? "fallback_only" : "unavailable",
        model: rc.model
      };
    }
    return health;
  };
  const fetchDoctor = async (cwd) => {
    const fetchedAt = now();
    const doctorRaw = asRecord(await callResolver(["getDoctorSnapshot", "getDoctor", "fetchDoctor", "doctor"], { cwd, refresh: true }));
    const { cfg, configError } = loadConfig(cwd);
    const warnings = [...cfg.warnings];
    if (configError) warnings.unshift(`User config error: ${configError}`);
    let models = asArray(await callResolver(["listModels", "getModels", "getModelCatalog", "listModelCatalog"], cwd ?? "")).map(toSafeModel).filter((m3) => m3 !== null);
    if (models.length === 0 && doctorRaw) {
      models = asArray(doctorRaw.models ?? doctorRaw.modelCatalog).map(toSafeModel).filter((m3) => m3 !== null);
    }
    let modelCatalogStale = false;
    let warmingUp = false;
    let modelError;
    if (models.length > 0) {
      lastGoodModels = models;
    } else if (lastGoodModels.length > 0) {
      models = lastGoodModels;
      modelCatalogStale = true;
    } else {
      warmingUp = true;
      modelError = "OpenCode returned an empty model catalog (0 models); if the service just restarted, retry in a few seconds.";
      warnings.push(modelError);
    }
    const declaredCount = typeof doctorRaw?.modelCount === "number" ? doctorRaw.modelCount : null;
    const modelCount = models.length > 0 ? models.length : declaredCount ?? 0;
    let accountsRaw = asArray(await callResolver(["getAccountsSummary", "getGoAccountsSummary", "listGoAccounts", "listCredentials", "getCredentials"]));
    if (accountsRaw.length === 0 && doctorRaw) {
      accountsRaw = asArray(doctorRaw.opencodeGoAccounts ?? doctorRaw.goAccounts ?? doctorRaw.accounts);
    }
    const accounts = accountsRaw.map(toSafeAccount).filter((a3) => a3 !== null);
    const agents = asArray(await callResolver(["listAgents", "getAgents", "getNativeAgents"])).map((raw) => {
      const rec = asRecord(raw);
      if (!rec) return null;
      const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
      if (!id) return null;
      return {
        id,
        ...typeof rec.name === "string" ? { name: rec.name.slice(0, 200) } : {},
        ...typeof rec.mode === "string" ? { mode: rec.mode.slice(0, 100) } : {}
      };
    }).filter((a3) => a3 !== null);
    const probe = asRecord(await callResolver(["probeHealth", "getHealth", "health"]));
    const capabilitiesRaw = await callResolver(["getCapabilities", "capabilities"]);
    const capRec = asRecord(capabilitiesRaw);
    const capabilities = capRec ? {
      readOnly: true,
      resolvedTier: typeof capRec.resolvedTier === "number" ? capRec.resolvedTier : null,
      source: typeof capRec.source === "string" ? capRec.source : null,
      experimental: asRecord(capRec.experimental) ?? null
    } : null;
    const roleModelHealth = computeRoleHealth(cfg, models);
    const healthValues = Object.values(roleModelHealth);
    const rolesReady = healthValues.length > 0 && healthValues.every((h3) => h3.status === "ok" || h3.status === "fallback_only");
    if (healthValues.some((h3) => h3.status === "unavailable")) {
      warnings.push("One or more roles have no live tool-capable model in their configured main/fallbacks.");
    }
    const v2Compatible = typeof probe?.v2Compatible === "boolean" ? probe.v2Compatible : null;
    const opencodeVersion = typeof probe?.version === "string" ? probe.version : typeof doctorRaw?.opencodeVersion === "string" ? doctorRaw.opencodeVersion : null;
    const serviceHealthy = Boolean(!configError && !modelError && modelCount > 0 && v2Compatible !== false);
    const suggestedLiveModels = healthValues.some((h3) => h3.status === "unavailable") ? models.filter((m3) => m3.supportsTools !== false).slice(0, 6).map((m3) => m3.id) : [];
    const clean = cleanWarnings(warnings);
    return {
      ok: Boolean(serviceHealthy && rolesReady),
      serviceHealthy,
      rolesReady,
      version: PLUGIN_VERSION,
      opencodeVersion,
      v2Compatible,
      modelCount,
      models,
      modelCatalogStale,
      stale: modelCatalogStale,
      warmingUp,
      roleModelHealth,
      suggestedLiveModels,
      nativeAgents: agents,
      opencodeGoAccounts: accounts,
      goAccounts: accounts,
      accounts,
      capabilities,
      globalSettings: buildGlobalSettings(cfg, false),
      warnings: clean,
      configWarnings: clean,
      ...configError ? { configError } : {},
      ...modelError ? { modelError } : {},
      asOf: fetchedAt,
      fetchedAt
    };
  };
  const getDoctorSnapshot = async (o3 = {}) => {
    const t2 = now();
    if (doctorCache && t2 - doctorCache.fetchedAt < DOCTOR_TTL_MS && !o3.refresh) {
      return structuredCloneSafe(doctorCache.snapshot);
    }
    if (o3.refresh && doctorCache && t2 - lastRefreshAttemptAt < DOCTOR_REFRESH_MIN_MS) {
      return structuredCloneSafe(doctorCache.snapshot);
    }
    lastRefreshAttemptAt = t2;
    const snapshot = await fetchDoctor(o3.cwd);
    doctorCache = { snapshot, fetchedAt: snapshot.fetchedAt };
    return structuredCloneSafe(snapshot);
  };
  const getSafeConfigSnapshot = (workspaceCwd) => {
    const key = workspaceCwd ?? "";
    const t2 = now();
    const hit = configCache.get(key);
    if (hit && t2 - hit.fetchedAt < CONFIG_TTL_MS) return structuredCloneSafe(hit.snapshot);
    const { cfg, configError } = loadConfig(workspaceCwd);
    const warnings = cleanWarnings([
      ...configError ? [`User config error: ${configError}`] : [],
      ...cfg.warnings
    ]);
    const globalSettings = buildGlobalSettings(cfg, true);
    const roles = Object.values(cfg.roles).map(toSafeRoleSummary);
    const customRoles = Object.values(cfg.customRoles).map(toSafeRoleSummary);
    const snapshot = {
      globalSettings,
      global: globalSettings,
      roles: [...roles, ...customRoles],
      customRoles,
      warnings,
      configWarnings: warnings,
      ...configError ? { configError } : {},
      asOf: t2,
      fetchedAt: t2
    };
    configCache.set(key, { snapshot, fetchedAt: t2 });
    return structuredCloneSafe(snapshot);
  };
  return {
    getDoctorSnapshot,
    getDoctor: getDoctorSnapshot,
    getSafeConfigSnapshot,
    clearCache: () => {
      doctorCache = null;
      lastRefreshAttemptAt = 0;
      lastGoodModels = [];
      configCache.clear();
    }
  };
}
function structuredCloneSafe(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

// src/control-center/snapshot/build.ts
import fs13 from "node:fs";
import path13 from "node:path";

// src/control-center/readers/live-files.ts
import fs12 from "node:fs";
import path12 from "node:path";

// src/live-status.ts
function sanitizeLiveRuntimeSnapshot(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const slots = raw.globalSlots;
  if (!slots || typeof slots !== "object") return void 0;
  const num2 = (v3) => typeof v3 === "number" && Number.isFinite(v3) ? Math.max(0, Math.trunc(v3)) : 0;
  const cooldowns = Array.isArray(raw.activeCooldowns) ? raw.activeCooldowns : [];
  return {
    globalSlots: { active: num2(slots.active), limit: num2(slots.limit), waiting: num2(slots.waiting) },
    activeCooldowns: cooldowns.filter((c3) => c3 && (c3.scope === "provider" || c3.scope === "model") && typeof c3.key === "string" && typeof c3.untilMs === "number").slice(0, 20).map((c3) => ({ scope: c3.scope, key: c3.key.slice(0, 128), untilMs: Math.trunc(c3.untilMs) }))
  };
}
var STALE_INSTANCE_MS = 10 * 60 * 1e3;

// src/control-center/readers/live-files.ts
var LIVE_MAX_BYTES_PER_FILE = 1024 * 1024;
var LIVE_STALE_MS = 10 * 60 * 1e3;
var LIVE_CACHE_MAX = 64;
var cache2 = /* @__PURE__ */ new Map();
var LIVE_FILE_RE = /^live-.+\.json$/;
var LEGACY_FILE_NAME = "live-status.json";
function isPidAlive2(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    return null;
  }
}
function str(v3) {
  return typeof v3 === "string" ? v3 : "";
}
function num(v3) {
  return typeof v3 === "number" && Number.isFinite(v3) ? v3 : null;
}
function cleanText(text, maxLen) {
  if (typeof text !== "string" || !text) return void 0;
  const cleaned = redactText(text).replace(/\s+/g, " ").trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : void 0;
}
function hasPendingInput(tasks) {
  return tasks.some((t2) => t2.status === "needs_input");
}
function classifyLiveness(input) {
  const staleMs = input.staleMs ?? LIVE_STALE_MS;
  const ageMs = Number.isFinite(input.updatedAt) ? Math.max(0, input.nowMs - input.updatedAt) : null;
  const fresh = ageMs !== null && ageMs <= staleMs;
  if (input.pid === null || !Number.isInteger(input.pid) || input.pid <= 0) {
    const stale = !fresh && !input.hasPendingInput;
    return { alive: null, liveness: stale ? "stale" : "unknown", pidReuse: "unknown", stale, ageMs };
  }
  const alive = isPidAlive2(input.pid);
  if (alive === false) {
    return { alive: false, liveness: "dead", pidReuse: "unknown", stale: true, ageMs };
  }
  let pidReuse = "unknown";
  if (input.pidStartTime) {
    let liveStart;
    try {
      liveStart = readProcessStartTime(input.pid);
    } catch {
      liveStart = void 0;
    }
    if (liveStart) {
      pidReuse = liveStart === input.pidStartTime ? "verified" : "mismatch";
    }
  }
  if (pidReuse === "mismatch") {
    return { alive: false, liveness: "dead", pidReuse, stale: true, ageMs };
  }
  if (alive === null) {
    const stale = !fresh && !input.hasPendingInput;
    return { alive: null, liveness: stale ? "stale" : "unknown", pidReuse, stale, ageMs };
  }
  if (!fresh && !input.hasPendingInput) {
    return { alive: true, liveness: "stale", pidReuse, stale: true, ageMs };
  }
  return {
    alive: true,
    liveness: pidReuse === "verified" ? "alive" : "alive_unverified",
    pidReuse,
    stale: false,
    ageMs
  };
}
function toLiveTask(rawTask, instanceStale) {
  if (!rawTask || typeof rawTask !== "object") return null;
  const t2 = rawTask;
  const taskId = str(t2.taskId);
  if (!taskId) return null;
  const startedAt = num(t2.startedAt) ?? 0;
  const lastEventAt = num(t2.lastEventAt) ?? startedAt;
  const reasoningChars = num(t2.reasoningChars);
  const outputChars = num(t2.outputChars);
  const execStartedAt = num(t2.execStartedAt);
  const activeBackgroundJobs = num(t2.activeBackgroundJobs);
  const lastTool = cleanText(t2.lastTool, 48);
  const pendingQuestion = cleanText(t2.pendingQuestion, 80);
  return {
    taskId: redactText(taskId).slice(0, 200),
    role: str(t2.role),
    baseRole: str(t2.baseRole) || str(t2.role),
    modelUsed: str(t2.modelUsed),
    status: str(t2.status) || "running",
    phase: str(t2.phase) || str(t2.status) || "running",
    startedAt,
    ...execStartedAt !== null ? { execStartedAt } : {},
    lastEventAt,
    toolCount: num(t2.toolCount) ?? 0,
    ...reasoningChars !== null ? { reasoningChars } : {},
    ...outputChars !== null ? { outputChars } : {},
    ...activeBackgroundJobs !== null ? { activeBackgroundJobs } : {},
    ...lastTool ? { lastTool } : {},
    ...pendingQuestion ? { pendingQuestion } : {},
    cwd: str(t2.cwd),
    stale: instanceStale
  };
}
function toInstance(raw, instanceId, nowMs, staleMs) {
  if (!raw || typeof raw !== "object") return null;
  const pid = num(raw.pid);
  const updatedAt = num(raw.updatedAt) ?? 0;
  const pidStartTime = typeof raw.pidStartTime === "string" && raw.pidStartTime ? raw.pidStartTime : null;
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const draftTasks = rawTasks.map((t2) => toLiveTask(t2, false)).filter((t2) => t2 !== null);
  const cls = classifyLiveness({
    pid,
    pidStartTime,
    updatedAt,
    hasPendingInput: hasPendingInput(draftTasks),
    nowMs,
    staleMs
  });
  const tasks = draftTasks.map((t2) => ({ ...t2, stale: cls.stale }));
  const runtime = sanitizeLiveRuntimeSnapshot(raw.runtime) ?? null;
  return {
    instanceId: redactText(instanceId).slice(0, 200) || "instance",
    pid,
    pidStartTime,
    pidReuse: cls.pidReuse,
    alive: cls.alive,
    liveness: cls.liveness,
    stale: cls.stale,
    updatedAt,
    ageMs: cls.ageMs,
    runtime,
    tasks
  };
}
function readRawInstance(filePath) {
  let before;
  try {
    before = fs12.statSync(filePath);
  } catch {
    cache2.delete(filePath);
    return null;
  }
  if (!before.isFile() || before.size > LIVE_MAX_BYTES_PER_FILE) return null;
  const cached = cache2.get(filePath);
  if (cached && cached.mtimeMs === before.mtimeMs && cached.size === before.size && cached.ino === before.ino) {
    cache2.delete(filePath);
    cache2.set(filePath, cached);
    return cached.raw;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let rawText;
    try {
      rawText = fs12.readFileSync(filePath, "utf8");
    } catch {
      return cached?.raw ?? null;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (attempt === 0) continue;
      return cached?.raw ?? null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return cached?.raw ?? null;
    }
    let after = null;
    try {
      after = fs12.statSync(filePath);
    } catch {
      after = null;
    }
    const unchanged = after !== null && after.mtimeMs === before.mtimeMs && after.size === before.size && after.ino === before.ino;
    if (!unchanged && attempt === 0) continue;
    const raw = parsed;
    cache2.set(filePath, { mtimeMs: before.mtimeMs, size: before.size, ino: before.ino, raw });
    while (cache2.size > LIVE_CACHE_MAX) {
      const oldest = cache2.keys().next().value;
      if (oldest === void 0) break;
      cache2.delete(oldest);
    }
    return raw;
  }
  return cached?.raw ?? null;
}
function instanceIdFromFile(name, raw) {
  if (typeof raw.instanceId === "string" && raw.instanceId.trim()) return raw.instanceId.trim();
  const base = name.replace(/^live-/, "").replace(/\.json$/, "");
  return base || "instance";
}
function readLiveSnapshots(dataDir, opts = {}) {
  if (typeof dataDir !== "string" || !dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  const nowMs = opts.nowMs ?? Date.now();
  const staleMs = opts.staleMs ?? LIVE_STALE_MS;
  const runsDir = path12.join(dataDir, "runs");
  let names;
  try {
    names = fs12.readdirSync(runsDir);
  } catch {
    return [];
  }
  const perInstance = names.filter((n2) => LIVE_FILE_RE.test(n2) && n2 !== LEGACY_FILE_NAME).sort();
  const out = [];
  if (perInstance.length > 0) {
    for (const name of perInstance) {
      const raw = readRawInstance(path12.join(runsDir, name));
      if (!raw) continue;
      const inst = toInstance(raw, instanceIdFromFile(name, raw), nowMs, staleMs);
      if (inst) out.push(inst);
    }
  } else if (names.includes(LEGACY_FILE_NAME)) {
    const raw = readRawInstance(path12.join(runsDir, LEGACY_FILE_NAME));
    const instances = raw?.instances;
    if (instances && typeof instances === "object") {
      for (const [instanceId, rec] of Object.entries(instances).sort(([a3], [b2]) => a3.localeCompare(b2))) {
        const inst = toInstance(rec, instanceId, nowMs, staleMs);
        if (inst) out.push(inst);
      }
    }
  }
  out.sort((a3, b2) => a3.instanceId.localeCompare(b2.instanceId));
  return out;
}

// src/control-center/snapshot/build.ts
var ATTENTION_PRIORITY = {
  needs_input: 0,
  boundary_violation: 1,
  needsReconciliation: 2,
  failed: 3,
  timed_out: 3,
  stale: 4
};
var ATTENTION_LABELS = {
  needs_input: "Needs input",
  boundary_violation: "Boundary violation",
  needsReconciliation: "Needs reconciliation",
  failed: "Failed",
  timed_out: "Timed out",
  stale: "Stale live task"
};
var TOKEN_NAMES = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
var SAFE_TASK_ID = /^[A-Za-z0-9._-]{1,100}$/;
function finiteNum2(v3) {
  return typeof v3 === "number" && Number.isFinite(v3) ? v3 : null;
}
function cleanStr(v3, max) {
  if (typeof v3 !== "string" || !v3) return null;
  return redactText(v3).slice(0, max) || null;
}
function strArray(v3, maxItems, maxChars) {
  if (!Array.isArray(v3)) return void 0;
  return v3.filter((x3) => typeof x3 === "string").slice(0, maxItems).map((x3) => redactText(x3).slice(0, maxChars));
}
function workspaceIdFor(auth, ...candidates) {
  if (!auth) {
    for (const c3 of candidates) {
      if (typeof c3 !== "string" || !c3.trim()) continue;
      try {
        return buildWorkspaceId(resolveCanonicalPath(c3));
      } catch {
        continue;
      }
    }
    return null;
  }
  for (const c3 of candidates) {
    if (typeof c3 !== "string" || !c3.trim()) continue;
    for (const name of ["workspaceIdForPath", "workspaceIdForCwd"]) {
      const fn = auth[name];
      if (typeof fn !== "function") continue;
      try {
        const id = fn.call(auth, c3);
        if (id) return id;
      } catch {
      }
    }
  }
  return null;
}
function tokensSnapshot(rec) {
  const tokens = rec.tokens && typeof rec.tokens === "object" ? rec.tokens : {};
  const omitted = new Set(Array.isArray(rec.tokenPresence?.omitted) ? rec.tokenPresence.omitted : []);
  const field = (n2) => omitted.has(n2) ? null : finiteNum2(tokens[n2]);
  const [input, output, reasoning, cacheRead, cacheWrite] = [field("input"), field("output"), field("reasoning"), field("cacheRead"), field("cacheWrite")];
  const total = finiteNum2(tokens.total) ?? (input !== null && output !== null && reasoning !== null && cacheRead !== null && cacheWrite !== null ? input + output + reasoning + cacheRead + cacheWrite : null);
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}
function tokenPresence(rec) {
  if (!rec.tokenPresence || typeof rec.tokenPresence !== "object") return null;
  const pick = (v3) => (strArray(v3, 10, 50) ?? []).filter((f3) => TOKEN_NAMES.includes(f3));
  return { reported: pick(rec.tokenPresence.reported), omitted: pick(rec.tokenPresence.omitted) };
}
function resolveIndex(opts) {
  const fromValue = (value) => {
    if (Array.isArray(value)) {
      return { records: value, indexBytes: Buffer.byteLength(`${JSON.stringify(value)}
`, "utf8"), degraded: false };
    }
    const rec = value && typeof value === "object" ? value : null;
    if (rec && Array.isArray(rec.records)) {
      return {
        records: rec.records,
        degraded: rec.degraded === true,
        indexBytes: finiteNum2(rec.indexBytes) ?? Buffer.byteLength(`${JSON.stringify(rec.records)}
`, "utf8")
      };
    }
    return null;
  };
  try {
    const reader = opts.indexReader;
    if (typeof reader === "function") {
      const r2 = fromValue(reader());
      if (r2) return r2;
    } else if (Array.isArray(reader)) return fromValue(reader);
    else if (reader && typeof reader === "object") {
      const obj = reader;
      if (typeof obj.read === "function") {
        const r2 = fromValue(obj.read());
        if (r2) {
          const b2 = typeof obj.getIndexBytes === "function" ? finiteNum2(obj.getIndexBytes()) : null;
          if (b2 !== null) r2.indexBytes = b2;
          return r2;
        }
      }
      if (typeof obj.readRecords === "function") {
        const r2 = fromValue(obj.readRecords());
        if (r2) return r2;
      }
    }
  } catch {
    return { records: [], indexBytes: 0, degraded: true };
  }
  if (opts.dataDir) {
    try {
      const f3 = createIndexReader(opts.dataDir).read();
      return { records: f3.records, indexBytes: f3.indexBytes, degraded: f3.degraded };
    } catch {
      return { records: [], indexBytes: 0, degraded: true };
    }
  }
  return { records: [], indexBytes: 0, degraded: false };
}
function resolveLive(opts, nowMs) {
  try {
    const live = opts.liveSnapshots;
    if (typeof live === "function") {
      const v3 = live();
      if (Array.isArray(v3)) return v3;
    } else if (Array.isArray(live)) return live;
    else if (live && typeof live === "object" && typeof live.read === "function") {
      const v3 = live.read();
      if (Array.isArray(v3)) return v3;
    }
  } catch {
    return [];
  }
  if (opts.dataDir) {
    try {
      return readLiveSnapshots(opts.dataDir, { nowMs });
    } catch {
      return [];
    }
  }
  return [];
}
function hotIdsFor(records) {
  const hot = /* @__PURE__ */ new Set();
  let terminal = 0;
  const sorted = [...records].sort((a3, b2) => (finiteNum2(b2.updatedAt) ?? finiteNum2(b2.startedAt) ?? 0) - (finiteNum2(a3.updatedAt) ?? finiteNum2(a3.startedAt) ?? 0));
  for (const rec of sorted) {
    if (rec.needsReconciliation === true || rec.status === "needs_input" || rec.status === "queued" || rec.status === "running") {
      hot.add(String(rec.taskId));
      continue;
    }
    if (terminal < 50) {
      terminal++;
      hot.add(String(rec.taskId));
    }
  }
  return hot;
}
function storageTierFor(rec, hotIds, dataDir) {
  const jsonl = SAFE_TASK_ID.test(String(rec.taskId)) && dataDir && fs13.existsSync(path13.join(dataDir, "runs", `${rec.taskId}.jsonl`));
  if (rec.storageTier === "hot" || jsonl) return "hot";
  if (rec.storageTier === "cold") return "cold";
  return hotIds.has(String(rec.taskId)) ? "hot" : "cold";
}
function toTaskSummary(rec, auth, hotIds, dataDir) {
  const provenance = rec.costProvenance === "measured" ? "measured" : "unknown";
  const costUsd = finiteNum2(rec.costUsd);
  const turnGeneration = finiteNum2(rec.turnGeneration);
  const filesChanged = strArray(rec.filesChanged, 100, 500) ?? [];
  const verification = rec.verification && typeof rec.verification === "object" ? {
    ok: typeof rec.verification.ok === "boolean" ? rec.verification.ok : null,
    ...typeof rec.verification.verifiedByToolEvents === "boolean" ? { verifiedByToolEvents: rec.verification.verifiedByToolEvents } : {},
    ...strArray(rec.verification.commands, 30, 300) ? { commands: strArray(rec.verification.commands, 30, 300) } : {},
    ...strArray(rec.verification.failedTests, 30, 200) ? { failedTests: strArray(rec.verification.failedTests, 30, 200) } : {}
  } : null;
  const integrationState = typeof rec.worktreeStatus?.integrationState === "string" ? rec.worktreeStatus.integrationState : typeof rec.integrationState === "string" ? rec.integrationState : null;
  return {
    taskId: String(rec.taskId ?? ""),
    workspaceId: workspaceIdFor(auth, rec.cwd, rec.lockRoot),
    instanceId: typeof rec.ownerInstanceId === "string" ? rec.ownerInstanceId : typeof rec.instanceId === "string" ? rec.instanceId : null,
    ownerInstanceId: typeof rec.ownerInstanceId === "string" ? rec.ownerInstanceId : null,
    ownerPid: finiteNum2(rec.ownerPid),
    role: String(rec.role ?? ""),
    baseRole: String(rec.baseRole ?? rec.role ?? ""),
    status: String(rec.status ?? "unknown"),
    modelUsed: String(rec.actualModelUsed ?? rec.modelUsed ?? ""),
    actualModelUsed: typeof rec.actualModelUsed === "string" ? rec.actualModelUsed : null,
    startedAt: finiteNum2(rec.startedAt) ?? 0,
    executionStartedAt: finiteNum2(rec.executionStartedAt),
    updatedAt: finiteNum2(rec.updatedAt),
    finishedAt: finiteNum2(rec.finishedAt),
    durationMs: finiteNum2(rec.durationMs),
    queueMs: finiteNum2(rec.queueMs),
    executionMs: finiteNum2(rec.executionMs),
    dependencyWaitMs: finiteNum2(rec.dependencyWaitMs),
    toolCount: finiteNum2(rec.toolCount),
    tokens: tokensSnapshot(rec),
    tokenPresence: tokenPresence(rec),
    costUsd,
    costProvenance: provenance,
    costDisplay: formatCostDisplay(costUsd, provenance),
    error: cleanStr(rec.error, 1e3),
    errorCategory: typeof rec.errorCategory === "string" ? rec.errorCategory : null,
    boundaryViolation: rec.boundaryViolation === true,
    needsReconciliation: rec.needsReconciliation === true,
    pendingQuestion: cleanStr(rec.pendingQuestion, 1e3),
    turnGeneration,
    turnGenerationLegacy: rec.turnGenerationLegacy === true || turnGeneration !== null && turnGeneration >= 1e3,
    sessionId: typeof rec.sessionId === "string" ? rec.sessionId : null,
    sessionReused: turnGeneration !== null && turnGeneration > 1,
    storageTier: storageTierFor(rec, hotIds, dataDir),
    requestedSkills: strArray(rec.requestedSkills, 50, 200),
    skillsInjected: strArray(rec.skillsInjected, 50, 200),
    skillsRecommended: strArray(rec.skillsRecommended, 50, 200),
    skillsUsed: strArray(rec.skillsUsed, 50, 200),
    verification,
    worktreeStatus: { integrationState },
    integrationState,
    acceptance: "unobservable",
    fallbackUsed: typeof rec.fallbackUsed === "boolean" ? rec.fallbackUsed : void 0,
    fallbackReason: cleanStr(rec.fallbackReason, 500),
    filesChanged,
    filesChangedCount: filesChanged.length,
    summaryExcerpt: cleanStr(rec.summaryExcerpt, 1e3) ?? void 0,
    collaborationGroupId: typeof rec.collaborationGroupId === "string" ? rec.collaborationGroupId : null,
    batchId: typeof rec.batchId === "string" ? rec.batchId : null,
    batchItemId: typeof rec.batchItemId === "string" ? rec.batchItemId : null,
    batchWave: finiteNum2(rec.batchWave),
    dependsOnTaskIds: strArray(rec.dependsOnTaskIds, 20, 200),
    handoffFromTaskIds: strArray(rec.handoffFromTaskIds, 20, 200),
    previousSessionIds: strArray(rec.previousSessionIds, 10, 200),
    rotationReason: typeof rec.rotationReason === "string" ? rec.rotationReason : null,
    attempts: Array.isArray(rec.attempts) ? rec.attempts.slice(0, 10).map((a3) => ({
      seq: finiteNum2(a3.seq) ?? 0,
      model: String(a3.model ?? ""),
      ...typeof a3.credentialLabel === "string" ? { credentialLabel: a3.credentialLabel.slice(0, 64) } : {},
      status: String(a3.status ?? ""),
      ...typeof a3.errorCategory === "string" ? { errorCategory: a3.errorCategory } : {},
      durationMs: finiteNum2(a3.durationMs),
      ...a3.queueMs !== void 0 ? { queueMs: finiteNum2(a3.queueMs) } : {},
      ...a3.retryOfSeq !== void 0 ? { retryOfSeq: finiteNum2(a3.retryOfSeq) ?? void 0 } : {}
    })) : void 0,
    source: "persisted"
  };
}
function liveToSnapshotTask(inst, task, auth) {
  const stale = task.stale === true || inst.stale === true;
  return {
    taskId: String(task.taskId ?? ""),
    instanceId: inst.instanceId,
    workspaceId: workspaceIdFor(auth, task.cwd),
    role: String(task.role ?? ""),
    baseRole: String(task.baseRole ?? task.role ?? ""),
    modelUsed: String(task.modelUsed ?? ""),
    status: String(task.status ?? "running"),
    phase: String(task.phase ?? task.status ?? "running"),
    startedAt: finiteNum2(task.startedAt) ?? 0,
    execStartedAt: finiteNum2(task.execStartedAt),
    lastEventAt: finiteNum2(task.lastEventAt) ?? finiteNum2(task.startedAt) ?? 0,
    toolCount: finiteNum2(task.toolCount),
    reasoningChars: finiteNum2(task.reasoningChars),
    outputChars: finiteNum2(task.outputChars),
    ...task.activeBackgroundJobs !== void 0 ? { activeBackgroundJobs: finiteNum2(task.activeBackgroundJobs) } : {},
    lastTool: cleanStr(task.lastTool, 48),
    pendingQuestion: cleanStr(task.pendingQuestion, 80),
    stale,
    liveness: stale ? inst.liveness ?? "stale" : inst.liveness ?? "unknown"
  };
}
function synthesizeFromLive(lt) {
  return {
    taskId: lt.taskId,
    workspaceId: lt.workspaceId,
    instanceId: lt.instanceId,
    ownerInstanceId: lt.instanceId,
    ownerPid: null,
    role: lt.role,
    baseRole: lt.baseRole,
    status: lt.status,
    modelUsed: lt.modelUsed,
    actualModelUsed: null,
    startedAt: lt.startedAt,
    executionStartedAt: lt.execStartedAt ?? null,
    updatedAt: lt.lastEventAt,
    finishedAt: null,
    durationMs: null,
    queueMs: null,
    executionMs: null,
    dependencyWaitMs: null,
    toolCount: lt.toolCount,
    tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null },
    tokenPresence: null,
    costUsd: null,
    costProvenance: "unknown",
    costDisplay: formatCostDisplay(null, "unknown"),
    error: null,
    errorCategory: null,
    boundaryViolation: false,
    needsReconciliation: false,
    pendingQuestion: lt.pendingQuestion,
    turnGeneration: null,
    turnGenerationLegacy: false,
    sessionId: null,
    sessionReused: false,
    storageTier: "hot",
    verification: null,
    worktreeStatus: { integrationState: null },
    integrationState: null,
    acceptance: "unobservable",
    filesChanged: [],
    filesChangedCount: 0,
    collaborationGroupId: null,
    batchId: null,
    batchItemId: null,
    batchWave: null,
    rotationReason: null,
    liveStatus: lt.status,
    livePhase: lt.phase,
    lastEventAt: lt.lastEventAt,
    source: "live"
  };
}
function buildAttention(tasks, liveTasks) {
  const byTask = /* @__PURE__ */ new Map();
  const consider = (item) => {
    const existing = byTask.get(item.taskId);
    if (!existing || item.priority < existing.priority) byTask.set(item.taskId, item);
  };
  const add = (t2, kind, at, message) => consider({ taskId: t2.taskId, kind, label: ATTENTION_LABELS[kind], priority: ATTENTION_PRIORITY[kind], workspaceId: t2.workspaceId, instanceId: t2.instanceId, status: t2.status, at, message: message ?? null });
  for (const t2 of tasks) {
    const at = t2.updatedAt ?? t2.finishedAt ?? t2.startedAt;
    if (t2.status === "needs_input") add(t2, "needs_input", at, t2.pendingQuestion);
    if (t2.boundaryViolation === true) add(t2, "boundary_violation", at, t2.error);
    if (t2.needsReconciliation === true) add(t2, "needsReconciliation", at, t2.error);
    if (t2.status === "failed") add(t2, "failed", t2.finishedAt ?? at, t2.error);
    if (t2.status === "timed_out") add(t2, "timed_out", t2.finishedAt ?? at, t2.error);
  }
  for (const lt of liveTasks) {
    if (lt.stale) consider({ taskId: lt.taskId, kind: "stale", label: ATTENTION_LABELS.stale, priority: ATTENTION_PRIORITY.stale, workspaceId: lt.workspaceId, instanceId: lt.instanceId, status: lt.status, at: lt.lastEventAt, message: lt.pendingQuestion });
  }
  const sorted = [...byTask.values()].sort((a3, b2) => {
    if (a3.priority !== b2.priority) return a3.priority - b2.priority;
    const [x3, y3] = [a3.at ?? 0, b2.at ?? 0];
    return (a3.kind === "needs_input" || a3.kind === "stale" ? x3 - y3 : y3 - x3) || a3.taskId.localeCompare(b2.taskId);
  });
  return sorted.slice(0, 4).map((item, i3) => ({ ...item, rank: i3 + 1 }));
}
function buildSnapshot(opts) {
  const nowMs = opts.nowMs ?? Date.now();
  const dataDir = opts.dataDir ?? "";
  const auth = opts.authorizer ?? null;
  const restrictToAuthorizer = opts.explicitWorkspace ?? opts.narrowToAuthorizer ?? auth !== null;
  let allowedWorkspaceIds = null;
  if (restrictToAuthorizer && auth) {
    try {
      const ids = typeof auth.workspaceIds === "function" ? auth.workspaceIds() : typeof auth.listWorkspaces === "function" ? auth.listWorkspaces().map((w3) => w3.workspaceId) : [];
      const clean = ids.filter((id) => typeof id === "string" && id.length > 0);
      if (clean.length > 0) allowedWorkspaceIds = new Set(clean);
    } catch {
      allowedWorkspaceIds = null;
    }
  }
  const isAllowedWorkspace = (id) => !restrictToAuthorizer || id !== null && (allowedWorkspaceIds === null || allowedWorkspaceIds.has(id));
  const index = resolveIndex(opts);
  const live = resolveLive(opts, nowMs);
  const hotIds = hotIdsFor(index.records);
  const tasksById = /* @__PURE__ */ new Map();
  for (const rec of index.records) {
    if (!rec || typeof rec.taskId !== "string" || !rec.taskId || tasksById.has(rec.taskId)) continue;
    const summary = toTaskSummary(rec, auth, hotIds, dataDir);
    if (!isAllowedWorkspace(summary.workspaceId)) continue;
    tasksById.set(rec.taskId, summary);
  }
  const instances = [];
  const liveByTask = /* @__PURE__ */ new Map();
  for (const inst of live) {
    const snapTasks = [];
    for (const rawTask of inst.tasks ?? []) {
      const lt = liveToSnapshotTask(inst, rawTask, auth);
      if (!lt.taskId || !isAllowedWorkspace(lt.workspaceId)) continue;
      snapTasks.push(lt);
      const existing = liveByTask.get(lt.taskId);
      if (!existing) liveByTask.set(lt.taskId, lt);
      else {
        const prevInst = instances.find((i3) => i3.instanceId === existing.instanceId);
        const prevAlive = prevInst ? prevInst.alive === true && !prevInst.stale : false;
        const newAlive = inst.alive === true && !inst.stale;
        if (newAlive && !prevAlive || newAlive === prevAlive && lt.lastEventAt > existing.lastEventAt) liveByTask.set(lt.taskId, lt);
      }
    }
    instances.push({
      instanceId: inst.instanceId,
      pid: finiteNum2(inst.pid),
      pidStartTime: typeof inst.pidStartTime === "string" ? inst.pidStartTime : null,
      pidReuse: inst.pidReuse ?? "unknown",
      alive: typeof inst.alive === "boolean" ? inst.alive : null,
      liveness: inst.liveness ?? "unknown",
      stale: inst.stale === true,
      updatedAt: finiteNum2(inst.updatedAt) ?? 0,
      ageMs: finiteNum2(inst.ageMs),
      tasks: snapTasks,
      taskCount: snapTasks.length,
      runtime: inst.runtime ?? null
    });
  }
  instances.sort((a3, b2) => a3.instanceId.localeCompare(b2.instanceId));
  for (const lt of liveByTask.values()) {
    const existing = tasksById.get(lt.taskId);
    if (existing) {
      existing.liveStatus = lt.status;
      existing.livePhase = lt.phase;
      existing.lastEventAt = lt.lastEventAt;
      existing.instanceId = lt.instanceId;
      existing.source = "live+persisted";
    } else tasksById.set(lt.taskId, synthesizeFromLive(lt));
  }
  const tasks = [...tasksById.values()].sort((a3, b2) => (b2.updatedAt ?? b2.startedAt ?? 0) - (a3.updatedAt ?? a3.startedAt ?? 0) || a3.taskId.localeCompare(b2.taskId));
  const liveTasks = [...liveByTask.values()].sort((a3, b2) => b2.lastEventAt - a3.lastEventAt || a3.taskId.localeCompare(b2.taskId));
  const leases = (opts.leases ?? []).map((raw) => {
    const rec = raw;
    const scopes = Array.isArray(rec.writeScope) ? rec.writeScope : Array.isArray(rec.canonicalScopes) ? rec.canonicalScopes : [];
    return {
      ...typeof rec.leaseId === "string" ? { leaseId: rec.leaseId } : {},
      taskId: String(rec.taskId ?? ""),
      workspaceId: workspaceIdFor(auth, rec.lockRoot, rec.cwd),
      workspaceName: typeof rec.workspaceName === "string" ? rec.workspaceName : void 0,
      ownerPid: finiteNum2(rec.ownerPid ?? rec.pid),
      ownerInstanceId: String(rec.ownerInstanceId ?? rec.instanceId ?? ""),
      acquiredAt: finiteNum2(rec.acquiredAt ?? rec.startedAt) ?? 0,
      reconciling: rec.reconciling === true || rec.needsReconciliation === true,
      stale: rec.stale === true,
      writeScope: scopes.filter((s3) => typeof s3 === "string").slice(0, 50)
    };
  }).filter((lease) => isAllowedWorkspace(lease.workspaceId)).sort((a3, b2) => a3.acquiredAt - b2.acquiredAt || a3.taskId.localeCompare(b2.taskId));
  const workspaceMap = /* @__PURE__ */ new Map();
  const ensureWorkspace = (id) => {
    if (!id) return null;
    let ws = workspaceMap.get(id);
    if (!ws) {
      ws = { workspaceId: id, taskCount: 0, liveTaskCount: 0, instanceIds: [] };
      workspaceMap.set(id, ws);
    }
    return ws;
  };
  try {
    const listed = typeof auth?.listWorkspaces === "function" ? auth.listWorkspaces() : typeof auth?.workspaceIds === "function" ? auth.workspaceIds().map((workspaceId) => ({ workspaceId })) : [];
    for (const entry of listed) {
      const ws = ensureWorkspace(entry.workspaceId);
      const root = ws && typeof auth?.rootForWorkspaceId === "function" ? auth.rootForWorkspaceId(entry.workspaceId) : null;
      if (ws && root) ws.label = redactText(path13.basename(root.replace(/\\/g, "/"))).slice(0, 200) || "workspace";
    }
  } catch {
  }
  for (const t2 of tasks) {
    const ws = ensureWorkspace(t2.workspaceId);
    if (ws) {
      ws.taskCount++;
      if (t2.instanceId && !ws.instanceIds.includes(t2.instanceId)) ws.instanceIds.push(t2.instanceId);
    }
  }
  for (const lt of liveTasks) {
    const ws = ensureWorkspace(lt.workspaceId);
    if (ws) {
      ws.liveTaskCount++;
      if (!ws.instanceIds.includes(lt.instanceId)) ws.instanceIds.push(lt.instanceId);
    }
  }
  for (const ws of workspaceMap.values()) ws.instanceIds.sort();
  const workspaces = [...workspaceMap.values()].sort((a3, b2) => a3.workspaceId.localeCompare(b2.workspaceId));
  const attention = buildAttention(tasks, liveTasks);
  const hotCount = tasks.filter((t2) => t2.storageTier === "hot").length;
  return {
    seq: opts.seq ?? 0,
    asOf: nowMs,
    degraded: index.degraded,
    workspaces,
    instances,
    tasks,
    taskSummaries: tasks,
    liveTasks,
    leases,
    attention,
    attentionItems: attention,
    retentionStats: { hotCount, coldCount: tasks.length - hotCount, totalRetained: tasks.length, indexBytes: index.indexBytes },
    counts: { totalTasks: tasks.length, liveTasks: liveTasks.length, instances: instances.length, leases: leases.length, workspaces: workspaces.length, attention: attention.length, hotCount, coldCount: tasks.length - hotCount },
    sources: { indexAsOf: nowMs, liveAsOf: instances.reduce((m3, i3) => Math.max(m3, i3.updatedAt), 0) || null, leasesAsOf: nowMs }
  };
}

// src/control-center/native/service.ts
import fs16 from "node:fs";
import os2 from "node:os";
import path15 from "node:path";

// src/opencode/process.ts
import { execFileSync as execFileSync4 } from "node:child_process";
import fs15 from "node:fs";

// src/opencode/process-helpers.ts
import { execFileSync as execFileSync3 } from "node:child_process";
import fs14 from "node:fs";
import os from "node:os";
import path14 from "node:path";
function readProcessArgv(pid) {
  try {
    if (process.platform === "linux") {
      const cmdlinePath = `/proc/${pid}/cmdline`;
      if (!fs14.existsSync(cmdlinePath)) return null;
      const tokens = fs14.readFileSync(cmdlinePath, "utf8").split("\0").filter((t2) => t2.length > 0);
      return tokens.length > 0 ? tokens : null;
    }
    if (process.platform === "darwin" || process.platform === "freebsd") {
      const out = execFileSync3("ps", ["-p", String(pid), "-o", "command="], {
        encoding: "utf8",
        timeout: 2e3,
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
      return out ? out.split(/\s+/) : null;
    }
  } catch {
    return null;
  }
  return null;
}
function isOpencodeServeArgv(argv) {
  if (argv.length < 2) return false;
  const exe = argv[0].replace(/\\/g, "/");
  const base = exe.slice(exe.lastIndexOf("/") + 1);
  if (!/^opencode(?:\.exe)?$/i.test(base)) return false;
  const args = argv.slice(1);
  if (!args.includes("serve")) return false;
  const portIdx = args.indexOf("--port");
  if (portIdx !== -1 && !/^\d+$/.test(args[portIdx + 1] ?? "")) return false;
  return true;
}
var SHIM_EXTENSIONS = /* @__PURE__ */ new Set([".cmd", ".bat", ".ps1"]);
function isWindowsShim(filePath) {
  return process.platform === "win32" && SHIM_EXTENSIONS.has(path14.extname(filePath).toLowerCase());
}
function windowsOpencodeCandidates(env, home) {
  const appData = env.APPDATA || path14.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || path14.join(home, "AppData", "Local");
  return [
    path14.join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
    path14.join(localAppData, "Programs", "@opencodedesktop", "resources", "opencode-cli.exe"),
    path14.join(home, ".opencode", "bin", "opencode.exe")
  ];
}
function defaultOpencodeCandidates(env, home) {
  if (process.platform === "win32") return windowsOpencodeCandidates(env, home);
  return [path14.join(home, ".opencode", "bin", "opencode"), "/usr/local/bin/opencode", "/usr/bin/opencode"];
}
function pathOpencodeCandidates(env) {
  return (env.PATH || "").split(path14.delimiter).filter(Boolean).map((dir) => path14.join(dir, process.platform === "win32" ? "opencode.exe" : "opencode"));
}
function isRunnableOpencodeFile(candidate) {
  if (!candidate || isWindowsShim(candidate)) return false;
  try {
    if (!fs14.statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") fs14.accessSync(candidate, fs14.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function resolveOpencodeBinary(env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [env.OPENCODE_BIN?.trim(), ...defaultOpencodeCandidates(env, home), ...pathOpencodeCandidates(env)];
  for (const candidate of candidates) {
    if (candidate && isRunnableOpencodeFile(candidate)) return candidate;
  }
  return null;
}
function buildAuthHeaders(password, bearerToken) {
  if (bearerToken) return { authorization: `Bearer ${bearerToken}` };
  if (password) {
    const encoded = Buffer.from(`opencode:${password}`, "utf8").toString("base64");
    return { authorization: `Basic ${encoded}` };
  }
  return {};
}

// src/opencode/process.ts
function readLinuxStartIdentity(pid) {
  const statPath = `/proc/${pid}/stat`;
  if (!fs15.existsSync(statPath)) return null;
  const raw = fs15.readFileSync(statPath, "utf8");
  const rparen = raw.lastIndexOf(")");
  if (rparen === -1) return null;
  const fields = raw.slice(rparen + 2).trim().split(/\s+/);
  const startTicks = fields[19];
  return startTicks ? `linux:${startTicks}` : null;
}
function readBsdStartIdentity(pid) {
  const out = execFileSync4("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    timeout: 2e3,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
  return out ? `bsd:${out}` : null;
}
function getProcessStartIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === "linux") return readLinuxStartIdentity(pid);
    if (process.platform === "darwin" || process.platform === "freebsd") return readBsdStartIdentity(pid);
  } catch {
    return null;
  }
  return null;
}
function verifyOpencodeServeProcess(pid, expectedStartId) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    if (expectedStartId) {
      const actualStartId = getProcessStartIdentity(pid);
      if (!actualStartId || actualStartId !== expectedStartId) return false;
    }
    const argv = readProcessArgv(pid);
    return argv ? isOpencodeServeArgv(argv) : false;
  } catch {
    return false;
  }
}

// src/control-center/native/service.ts
var MAX_SERVICE_JSON_BYTES = 64 * 1024;
function resolveServiceJsonPath(env = process.env, homeOverride) {
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg && path15.isAbsolute(xdg)) return path15.join(xdg, "opencode", "service.json");
  const home = homeOverride || env.HOME?.trim() || os2.homedir();
  return path15.join(home, ".local", "state", "opencode", "service.json");
}
function rawAuthority(raw) {
  const match = /^http:\/\/([^/?#]+)/i.exec(raw.trim());
  return match?.[1] ?? null;
}
function isDecimalOrShortIpHost(host) {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^\d+\.\d+$/.test(host) || /^\d+\.\d+\.\d+$/.test(host)) return true;
  return false;
}
function validateLoopbackServiceUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 512) return null;
  if (/[\s\x00-\x1f\x7f]/.test(raw)) return null;
  const authority = rawAuthority(raw);
  if (!authority || authority.includes("@") || authority.includes(",")) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  const hostname = url.hostname.toLowerCase();
  if (hostname.endsWith(".")) return null;
  if (!["127.0.0.1", "::1", "[::1]", "localhost"].includes(hostname)) return null;
  const rawHost = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.slice(0, authority.lastIndexOf(":") === -1 ? void 0 : authority.lastIndexOf(":"));
  if (isDecimalOrShortIpHost(rawHost.toLowerCase())) return null;
  if (!url.port) return null;
  const port = Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const hostForBase = hostname === "::1" ? "[::1]" : hostname;
  return `http://${hostForBase}:${port}`;
}
function unavailable(reason) {
  return { status: "unavailable", reason, registration: null, canSendCredentials: false };
}
function withPassword(reg, password) {
  if (password === void 0) return reg;
  Object.defineProperty(reg, "password", {
    value: password,
    enumerable: false,
    writable: false,
    configurable: false
  });
  return reg;
}
function toSafeServiceRegistration(reg) {
  if (!reg) return null;
  return {
    url: reg.url,
    ...reg.pid !== void 0 ? { pid: reg.pid } : {},
    ...reg.startId !== void 0 ? { startId: reg.startId } : {},
    ...reg.version !== void 0 ? { version: reg.version } : {}
  };
}
function parseRegistration(rawText, includePassword) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed;
  const url = validateLoopbackServiceUrl(typeof rec.url === "string" ? rec.url : null);
  if (!url) return null;
  const pid = typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 1 ? rec.pid : void 0;
  const startIdRaw = typeof rec.startId === "string" ? rec.startId : typeof rec.pidStartTime === "string" ? rec.pidStartTime : void 0;
  const reg = {
    url,
    ...pid !== void 0 ? { pid } : {},
    ...startIdRaw && startIdRaw.trim() ? { startId: startIdRaw } : {},
    ...typeof rec.version === "string" && rec.version.trim() ? { version: rec.version } : {}
  };
  if (includePassword && typeof rec.password === "string" && rec.password.length > 0) {
    withPassword(reg, rec.password);
  }
  return reg;
}
function readWindowsRegistration(filePath) {
  let text;
  try {
    text = fs16.readFileSync(filePath, "utf8");
  } catch {
    return { status: "unverified", reason: "windows_unverified", registration: null, canSendCredentials: false };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SERVICE_JSON_BYTES) {
    return { status: "unverified", reason: "windows_unverified", registration: null, canSendCredentials: false };
  }
  const reg = parseRegistration(text, false);
  if (!reg) return { status: "unverified", reason: "windows_unverified", registration: null, canSendCredentials: false };
  return { status: "unverified", reason: "windows_unverified", registration: reg, canSendCredentials: false };
}
function readVerifiedServiceRegistration(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const filePath = resolveServiceJsonPath(env, opts.homedir);
  if (platform === "win32") return readWindowsRegistration(filePath);
  const dirPath = path15.dirname(filePath);
  let dirStat;
  let fileStat;
  try {
    dirStat = fs16.lstatSync(dirPath);
  } catch {
    return unavailable("not_found");
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return unavailable("symlink_rejected");
  try {
    fileStat = fs16.lstatSync(filePath);
  } catch {
    return unavailable("not_found");
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return unavailable("symlink_rejected");
  const currentUid = opts.currentUid ?? (typeof process.getuid === "function" ? process.getuid() : void 0);
  if (currentUid !== void 0) {
    if (dirStat.uid !== currentUid || fileStat.uid !== currentUid) return unavailable("uid_rejected");
  }
  if ((dirStat.mode & 63) !== 0) return unavailable("mode_rejected");
  if ((fileStat.mode & 63) !== 0) return unavailable("mode_rejected");
  const nofollow = fs16.constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = fs16.openSync(filePath, fs16.constants.O_RDONLY | nofollow);
  } catch {
    return unavailable("open_rejected");
  }
  try {
    const opened = fs16.fstatSync(fd);
    if (!opened.isFile()) return unavailable("not_regular_file");
    if (opened.ino !== fileStat.ino || opened.dev !== fileStat.dev || opened.uid !== fileStat.uid) {
      return unavailable("race_rejected");
    }
    if ((opened.mode & 63) !== 0) return unavailable("mode_rejected");
    if (opened.size > MAX_SERVICE_JSON_BYTES) return unavailable("too_large");
    const buf = Buffer.alloc(MAX_SERVICE_JSON_BYTES);
    let offset = 0;
    while (offset < MAX_SERVICE_JSON_BYTES) {
      const read = fs16.readSync(fd, buf, offset, MAX_SERVICE_JSON_BYTES - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    const reg = parseRegistration(buf.subarray(0, offset).toString("utf8"), true);
    if (!reg) return unavailable("invalid_registration");
    return { status: "verified", registration: reg, canSendCredentials: reg.password !== void 0 };
  } catch {
    return unavailable("read_rejected");
  } finally {
    try {
      fs16.closeSync(fd);
    } catch {
    }
  }
}
function buildServiceAuthHeader(reg) {
  if (!reg?.password) return null;
  const headers = buildAuthHeaders(reg.password);
  return headers.authorization ?? null;
}
async function fetchInfo(baseUrl, fetchFn, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs));
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchFn(`${baseUrl}/api/info`, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal: controller.signal
    });
    const text = await res.text();
    return { status: res.status, text: text.slice(0, 1024 * 1024) };
  } finally {
    clearTimeout(timer);
  }
}
async function probeVerifiedService(reg, opts = {}) {
  const fetchFn = opts.fetchFn ?? fetch;
  const verifyProcess = opts.verifyProcess ?? verifyOpencodeServeProcess;
  const timeoutMs = opts.timeoutMs ?? 2e3;
  const platform = opts.platform ?? process.platform;
  if (!reg) return { reachable: false, status: null, authenticated: false, sendCredentials: false, usable: false };
  let first;
  try {
    first = await fetchInfo(reg.url, fetchFn, {}, timeoutMs);
  } catch {
    return { reachable: false, status: null, authenticated: false, sendCredentials: false, usable: false };
  }
  if (first.status === 200) {
    return { reachable: true, status: 200, authenticated: false, sendCredentials: false, usable: true };
  }
  if (first.status !== 401) {
    return { reachable: true, status: first.status, authenticated: false, sendCredentials: false, usable: false };
  }
  const pidOk = platform !== "win32" && reg.password !== void 0 && typeof reg.pid === "number" && verifyProcess(reg.pid, reg.startId);
  if (!pidOk) {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: false, usable: false };
  }
  const authHeader = buildServiceAuthHeader(reg);
  if (!authHeader) {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: false, usable: false };
  }
  try {
    const second = await fetchInfo(reg.url, fetchFn, { authorization: authHeader }, timeoutMs);
    const usable = second.status === 200;
    return { reachable: true, status: second.status, authenticated: usable, sendCredentials: true, usable };
  } catch {
    return { reachable: true, status: 401, authenticated: false, sendCredentials: true, usable: false };
  }
}
async function fetchServiceJson(reg, route, opts = {}) {
  if (!route.startsWith("/") || route.includes("..") || /[\s\x00-\x1f\x7f]/.test(route)) {
    throw new Error("Invalid service route");
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const headers = { accept: "application/json" };
  if (opts.sendCredentials) {
    const authHeader = buildServiceAuthHeader(reg);
    if (authHeader) headers.authorization = authHeader;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, opts.timeoutMs ?? 4e3));
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchFn(`${reg.url}${route}`, { method: "GET", headers, signal: controller.signal });
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > 1024 * 1024) throw new Error("Service response too large");
    if (res.status < 200 || res.status >= 300) throw new Error(`Service request failed (${res.status})`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

// src/control-center/native/standalone.ts
import { execFile as execFile2 } from "node:child_process";
var SAFE_SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,128}$/;
var SESSION_ID = "ses_[A-Za-z0-9_-]{1,128}";
var ROUTE_PATTERNS = [
  /^\/api\/info$/,
  new RegExp(`^/api/session/(${SESSION_ID})$`),
  new RegExp(`^/api/session/(${SESSION_ID})/context$`),
  new RegExp(`^/api/session/(${SESSION_ID})/diff$`),
  new RegExp(`^/api/session/(${SESSION_ID})/message$`),
  new RegExp(`^/api/experimental/session/(${SESSION_ID})/context/usage$`),
  /^\/api\/experimental\/session\/stats$/,
  /^\/api\/agent$/,
  /^\/api\/model$/,
  /^\/api\/skill$/
];
var BANNED_ROUTE_RE = /^\/api\/(credential(?:\/.*)?|auth.*|provider(?:\/.*)?|event(?:\/.*)?)$|^\/openapi\.json$/i;
function assertSafeSessionId(sessionId) {
  if (typeof sessionId !== "string" || !SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new ApiError("validation", "Invalid sessionId");
  }
  return sessionId;
}
function parseQueryStrict(query, allowed) {
  const params = new URLSearchParams(query);
  const out = /* @__PURE__ */ new Map();
  for (const [key, value] of params) {
    if (!allowed.has(key) || out.has(key)) {
      throw new ApiError("validation", "Invalid route query parameter");
    }
    out.set(key, value);
  }
  return out;
}
function validateMessageQuery(query) {
  if (!query) return "";
  const params = parseQueryStrict(query, /* @__PURE__ */ new Set(["limit", "order", "cursor"]));
  const parts = [];
  if (params.has("limit")) {
    const raw = params.get("limit");
    if (!/^\d+$/.test(raw)) throw new ApiError("validation", "Invalid limit");
    const limit = Number.parseInt(raw, 10);
    if (limit < 1 || limit > 100) throw new ApiError("validation", "Invalid limit");
    parts.push(`limit=${limit}`);
  }
  if (params.has("order")) {
    const order = params.get("order");
    if (order !== "asc" && order !== "desc") throw new ApiError("validation", "Invalid order");
    parts.push(`order=${order}`);
  }
  if (params.has("cursor")) {
    const cursor = params.get("cursor");
    if (!/^[A-Za-z0-9._~+/=-]{1,512}$/.test(cursor)) throw new ApiError("validation", "Invalid cursor");
    parts.push(`cursor=${encodeURIComponent(cursor)}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}
function validateStandaloneRoute(route) {
  if (typeof route !== "string" || route.length === 0 || route.length > 1024) {
    throw new ApiError("validation", "Invalid route");
  }
  if (/[\s\x00-\x1f\x7f\\#]/.test(route) || route.includes("..") || /%2e%2e|%2f|%5c|%3f|%23/i.test(route) || route.startsWith("--") || route.includes(" --") || !route.startsWith("/") || route.startsWith("//")) {
    throw new ApiError("validation", "Invalid route");
  }
  const qIndex = route.indexOf("?");
  const pathname = qIndex === -1 ? route : route.slice(0, qIndex);
  const query = qIndex === -1 ? "" : route.slice(qIndex + 1);
  if (BANNED_ROUTE_RE.test(pathname)) throw new ApiError("validation", "Route not allowed");
  if (query.includes("?") || query.includes("#")) throw new ApiError("validation", "Invalid route");
  if (new RegExp(`^/api/session/${SESSION_ID}/message$`).test(pathname)) {
    return `${pathname}${validateMessageQuery(query)}`;
  }
  if (new RegExp(`^/api/experimental/session/${SESSION_ID}/context/usage$`).test(pathname)) {
    if (query) parseQueryStrict(query, /* @__PURE__ */ new Set(["includeText"]));
    return `${pathname}?includeText=false`;
  }
  if (query) throw new ApiError("validation", "Route query not allowed");
  if (!ROUTE_PATTERNS.some((re) => re.test(pathname))) {
    throw new ApiError("validation", "Route not allowed");
  }
  return pathname;
}
function buildSessionRoute(sessionId) {
  return `/api/session/${assertSafeSessionId(sessionId)}`;
}
function buildSessionDiffRoute(sessionId) {
  return `/api/session/${assertSafeSessionId(sessionId)}/diff`;
}
function buildSessionUsageRoute(sessionId) {
  return `/api/experimental/session/${assertSafeSessionId(sessionId)}/context/usage?includeText=false`;
}
function buildSessionMessageRoute(sessionId, opts = {}) {
  const id = assertSafeSessionId(sessionId);
  const parts = [];
  if (opts.limit !== void 0) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
      throw new ApiError("validation", "Invalid limit");
    }
    parts.push(`limit=${opts.limit}`);
  }
  if (opts.order !== void 0) {
    if (opts.order !== "asc" && opts.order !== "desc") throw new ApiError("validation", "Invalid order");
    parts.push(`order=${opts.order}`);
  }
  if (opts.cursor !== void 0) {
    if (!/^[A-Za-z0-9._~+/=-]{1,512}$/.test(opts.cursor)) throw new ApiError("validation", "Invalid cursor");
    parts.push(`cursor=${encodeURIComponent(opts.cursor)}`);
  }
  const suffix = parts.length > 0 ? `?${parts.join("&")}` : "";
  return validateStandaloneRoute(`/api/session/${id}/message${suffix}`);
}
var STANDALONE_ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "TERM"];
var ENV_DENY_RE = /^(OPENCODE_PASSWORD|OPENCODE_SERVER_PASSWORD|OPENCODE_SERVER_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GH_TOKEN|AWS_.*|NODE_OPTIONS|LD_PRELOAD|DYLD_.*)$/i;
function scrubEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === void 0) continue;
    if (ENV_DENY_RE.test(key)) continue;
    const upper = key.toUpperCase();
    if (STANDALONE_ENV_ALLOWLIST.includes(upper) || upper.startsWith("XDG_")) {
      out[key] = value;
    }
  }
  return out;
}
var StandaloneRunner = class {
  #dataDir;
  #binaryOption;
  #resolveBinary;
  #env;
  #execFileFn;
  #timeoutMs;
  #killEscalationMs;
  #maxBuffer;
  #maxConcurrency;
  #breakerThreshold;
  #breakerCooldownMs;
  #now;
  #active = 0;
  #waiters = [];
  #consecutiveFailures = 0;
  #openedAt = null;
  #probeInFlight = false;
  constructor(opts) {
    if (!opts.dataDir || typeof opts.dataDir !== "string") {
      throw new ApiError("validation", "dataDir is required");
    }
    this.#dataDir = opts.dataDir;
    this.#binaryOption = opts.binary;
    this.#resolveBinary = opts.resolveBinary;
    this.#env = opts.env ?? process.env;
    this.#execFileFn = opts.execFileFn ?? execFile2;
    this.#timeoutMs = Math.max(1, opts.timeoutMs ?? 4e3);
    this.#killEscalationMs = Math.max(1, opts.killEscalationMs ?? 400);
    this.#maxBuffer = Math.max(1024, opts.maxBuffer ?? 512 * 1024);
    this.#maxConcurrency = Math.max(1, opts.maxConcurrency ?? 2);
    this.#breakerThreshold = Math.max(1, opts.breakerThreshold ?? 5);
    this.#breakerCooldownMs = Math.max(1, opts.breakerCooldownMs ?? 6e4);
    this.#now = opts.now ?? (() => Date.now());
  }
  resolveBinary() {
    if (this.#binaryOption !== void 0) return this.#binaryOption;
    if (this.#resolveBinary) return this.#resolveBinary();
    return resolveOpencodeBinary(this.#env);
  }
  hasBinary() {
    return this.resolveBinary() !== null;
  }
  getBreakerState() {
    if (this.#openedAt === null) {
      return { state: "closed", consecutiveFailures: this.#consecutiveFailures, openedAt: null, nextProbeAt: null };
    }
    const nextProbeAt = this.#openedAt + this.#breakerCooldownMs;
    if (this.#now() >= nextProbeAt) {
      return { state: "half-open", consecutiveFailures: this.#consecutiveFailures, openedAt: this.#openedAt, nextProbeAt };
    }
    return { state: "open", consecutiveFailures: this.#consecutiveFailures, openedAt: this.#openedAt, nextProbeAt };
  }
  #acquire() {
    if (this.#active < this.#maxConcurrency) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiters.push({ resolve }));
  }
  #release() {
    const next = this.#waiters.shift();
    if (next) next.resolve();
    else this.#active = Math.max(0, this.#active - 1);
  }
  #recordSuccess(isProbe) {
    this.#consecutiveFailures = 0;
    this.#openedAt = null;
    if (isProbe) this.#probeInFlight = false;
  }
  #recordFailure(isProbe) {
    this.#consecutiveFailures += 1;
    if (isProbe || this.#consecutiveFailures >= this.#breakerThreshold) {
      this.#openedAt = this.#now();
    }
    if (isProbe) this.#probeInFlight = false;
  }
  async run(route) {
    const validated = validateStandaloneRoute(route);
    const binary = this.resolveBinary();
    if (!binary) throw new ApiError("native_unavailable", "OpenCode binary unavailable", true);
    const breaker = this.getBreakerState();
    let isProbe = false;
    if (breaker.state === "open") {
      throw new ApiError("native_unavailable", "Standalone circuit breaker open", true);
    }
    if (breaker.state === "half-open") {
      if (this.#probeInFlight) throw new ApiError("native_unavailable", "Standalone circuit breaker open", true);
      this.#probeInFlight = true;
      isProbe = true;
    }
    await this.#acquire();
    try {
      const result = await this.#execOnce(binary, validated);
      this.#recordSuccess(isProbe);
      return result;
    } catch (err) {
      this.#recordFailure(isProbe);
      if (err instanceof ApiError) throw err;
      throw new ApiError("native_unavailable", "Standalone request failed", true);
    } finally {
      this.#release();
    }
  }
  #execOnce(binary, route) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let termTimer;
      let killTimer;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        fn();
      };
      let child;
      try {
        child = this.#execFileFn(
          binary,
          ["api", "--standalone", "GET", route],
          {
            shell: false,
            cwd: this.#dataDir,
            env: scrubEnv(this.#env),
            timeout: 0,
            maxBuffer: this.#maxBuffer,
            encoding: "utf8"
          },
          (error, stdout) => {
            if (error) {
              finish(() => reject(new ApiError("native_unavailable", "Standalone request failed", true)));
              return;
            }
            const text = typeof stdout === "string" ? stdout : String(stdout ?? "");
            if (Buffer.byteLength(text, "utf8") > this.#maxBuffer) {
              finish(() => reject(new ApiError("native_unavailable", "Standalone output too large", true)));
              return;
            }
            finish(() => {
              try {
                resolve(JSON.parse(text.trim()));
              } catch {
                const lastLine = text.trim().split("\n").filter(Boolean).pop() ?? "";
                try {
                  resolve(JSON.parse(lastLine));
                } catch {
                  reject(new ApiError("native_unavailable", "Standalone output was not JSON", true));
                }
              }
            });
          }
        );
      } catch {
        finish(() => reject(new ApiError("native_unavailable", "Standalone spawn failed", true)));
        return;
      }
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
        }
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
          }
          finish(() => reject(new ApiError("native_unavailable", "Standalone request timed out", true)));
        }, this.#killEscalationMs);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }, this.#timeoutMs);
      if (typeof termTimer.unref === "function") termTimer.unref();
    });
  }
};

// src/control-center/native/resolve.ts
function safeRatio2(numerator, denominator) {
  if (typeof numerator !== "number" || typeof denominator !== "number") return null;
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
  if (denominator <= 0) return null;
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function asRecord2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function unwrapNativePayload(payload) {
  const rec = asRecord2(payload);
  if (rec && "data" in rec && Object.keys(rec).every((k3) => k3 === "data" || k3 === "location" || k3 === "meta")) {
    return rec.data;
  }
  return payload;
}
function normalizeContextUsage(rawInput, sessionId, source, tier) {
  const raw = asRecord2(unwrapNativePayload(rawInput)) ?? {};
  const windowRec = asRecord2(raw.window) ?? {};
  const tokensRec = asRecord2(raw.tokens) ?? {};
  const limit = finiteNumber(windowRec.limit) ?? finiteNumber(raw.limit) ?? finiteNumber(raw.contextLimit) ?? finiteNumber(windowRec.contextLimit);
  const input = finiteNumber(tokensRec.input) ?? finiteNumber(windowRec.input);
  const cacheRead = finiteNumber(tokensRec.cacheRead) ?? finiteNumber(windowRec.cacheRead);
  let used = finiteNumber(windowRec.used) ?? finiteNumber(windowRec.tokens) ?? finiteNumber(raw.used) ?? finiteNumber(windowRec.total);
  if (used === null && input !== null && cacheRead !== null) used = input + cacheRead;
  if (used === null && input !== null) used = input;
  return {
    sessionId,
    source,
    tier,
    windowLimit: limit,
    windowUsed: used,
    usageRatio: safeRatio2(used, limit),
    tokens: {
      input,
      output: finiteNumber(tokensRec.output) ?? finiteNumber(windowRec.output),
      cacheRead,
      cacheWrite: finiteNumber(tokensRec.cacheWrite) ?? finiteNumber(windowRec.cacheWrite)
    }
  };
}
var NativeSessionResolver = class {
  #dataDir;
  #env;
  #platform;
  #homedir;
  #fetchFn;
  #verifyProcess;
  #standalone;
  #tier1Enabled;
  #tier2Enabled;
  #cacheMax;
  #cacheTtlMs;
  #probeTtlMs;
  #now;
  #cache = /* @__PURE__ */ new Map();
  #tier1Cache = null;
  constructor(opts) {
    if (!opts.dataDir) throw new ApiError("validation", "dataDir is required");
    this.#dataDir = opts.dataDir;
    this.#env = opts.env ?? process.env;
    this.#platform = opts.platform;
    this.#homedir = opts.homedir;
    this.#fetchFn = opts.fetchFn;
    this.#verifyProcess = opts.verifyProcess;
    this.#tier1Enabled = opts.tier1Enabled ?? true;
    this.#tier2Enabled = opts.tier2Enabled ?? true;
    this.#cacheMax = Math.max(1, opts.cacheMaxEntries ?? 200);
    this.#cacheTtlMs = Math.max(1, opts.cacheTtlMs ?? 15e3);
    this.#probeTtlMs = Math.max(1, opts.tier1ProbeTtlMs ?? 3e4);
    this.#now = opts.now ?? (() => Date.now());
    this.#standalone = !this.#tier2Enabled ? null : opts.standalone ?? new StandaloneRunner({ dataDir: opts.dataDir, env: this.#env, ...opts.standaloneOptions ?? {} });
  }
  clearCache() {
    this.#cache.clear();
    this.#tier1Cache = null;
  }
  #cacheGet(key) {
    const entry = this.#cache.get(key);
    if (!entry) return void 0;
    if (this.#now() > entry.expiresAt) {
      this.#cache.delete(key);
      return void 0;
    }
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    return entry.value;
  }
  #cacheSet(key, value) {
    this.#cache.delete(key);
    this.#cache.set(key, { value, expiresAt: this.#now() + this.#cacheTtlMs });
    while (this.#cache.size > this.#cacheMax) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === void 0) break;
      this.#cache.delete(oldest);
    }
  }
  async #tier1Access(force = false) {
    if (!this.#tier1Enabled) return null;
    if (!force && this.#tier1Cache && this.#now() - this.#tier1Cache.probedAt <= this.#probeTtlMs) {
      return this.#tier1Cache.access;
    }
    const read = readVerifiedServiceRegistration({
      env: this.#env,
      platform: this.#platform,
      homedir: this.#homedir
    });
    let access = null;
    if (read.status === "verified" && read.registration) {
      const probe = await probeVerifiedService(read.registration, {
        fetchFn: this.#fetchFn,
        verifyProcess: this.#verifyProcess,
        platform: this.#platform
      });
      if (probe.usable) {
        access = { registration: read.registration, sendCredentials: probe.sendCredentials, usable: true };
      }
    }
    this.#tier1Cache = { access, probedAt: this.#now() };
    return access;
  }
  async #tryTier1(route) {
    try {
      const access = await this.#tier1Access();
      if (!access) return { ok: false };
      const payload = await fetchServiceJson(access.registration, route, {
        fetchFn: this.#fetchFn,
        sendCredentials: access.sendCredentials
      });
      return { ok: true, data: unwrapNativePayload(payload) };
    } catch {
      this.#tier1Cache = null;
      return { ok: false };
    }
  }
  async #tryTier2(route) {
    if (!this.#standalone) return { ok: false };
    try {
      const payload = await this.#standalone.run(route);
      return { ok: true, data: unwrapNativePayload(payload) };
    } catch {
      return { ok: false };
    }
  }
  async #resolve(sessionId, route, cacheKey) {
    const cached = this.#cacheGet(cacheKey);
    if (cached !== void 0) return cached;
    const tier1 = await this.#tryTier1(route);
    if (tier1.ok) {
      const result = { source: "service", tier: 1, sessionId, data: tier1.data };
      this.#cacheSet(cacheKey, result);
      return result;
    }
    const tier2 = await this.#tryTier2(route);
    if (tier2.ok) {
      const result = { source: "standalone", tier: 2, sessionId, data: tier2.data };
      this.#cacheSet(cacheKey, result);
      return result;
    }
    return { source: "disk", tier: 3, sessionId, data: null, degraded: true, reason: "native_unavailable" };
  }
  async getCapabilities() {
    const access = this.#tier1Enabled ? await this.#tier1Access() : null;
    const read = this.#tier1Enabled ? readVerifiedServiceRegistration({ env: this.#env, platform: this.#platform, homedir: this.#homedir }) : null;
    const binaryPresent = this.#standalone ? this.#standalone.hasBinary() : false;
    const tier2Available = binaryPresent && this.#standalone !== null && this.#standalone.getBreakerState().state !== "open";
    const tier1Available = access !== null;
    const resolvedTier = tier1Available ? 1 : tier2Available ? 2 : 3;
    return {
      readOnly: true,
      resolvedTier,
      source: resolvedTier === 1 ? "service" : resolvedTier === 2 ? "standalone" : "disk",
      tiers: {
        tier1: {
          available: tier1Available,
          status: read?.status ?? "unavailable",
          registration: toSafeServiceRegistration(read?.registration ?? null)
        },
        tier2: {
          available: tier2Available,
          binaryPresent,
          breaker: this.#standalone ? this.#standalone.getBreakerState().state : "closed"
        },
        tier3: { available: true }
      },
      experimental: { contextUsage: resolvedTier !== 3 }
    };
  }
  async getSessionInfo(sessionId) {
    const id = assertSafeSessionId(sessionId);
    return this.#resolve(id, buildSessionRoute(id), `info:${id}`);
  }
  async getSessionMessages(sessionId, opts = {}) {
    const id = assertSafeSessionId(sessionId);
    const route = buildSessionMessageRoute(id, opts);
    const key = `messages:${id}:${opts.limit ?? ""}:${opts.order ?? ""}:${opts.cursor ?? ""}`;
    return this.#resolve(id, route, key);
  }
  async getSessionDiff(sessionId) {
    const id = assertSafeSessionId(sessionId);
    return this.#resolve(id, buildSessionDiffRoute(id), `diff:${id}`);
  }
  async getSessionContextUsage(sessionId) {
    const id = assertSafeSessionId(sessionId);
    const result = await this.#resolve(id, buildSessionUsageRoute(id), `usage:${id}`);
    if (result.data === null) {
      return {
        sessionId: id,
        source: result.source,
        tier: result.tier,
        windowLimit: null,
        windowUsed: null,
        usageRatio: null,
        tokens: { input: null, output: null, cacheRead: null, cacheWrite: null },
        degraded: true,
        reason: result.reason ?? "native_unavailable"
      };
    }
    return normalizeContextUsage(result.data, id, result.source, result.tier);
  }
  async probeHealth() {
    const t1 = await this.#tryTier1("/api/info");
    const t2 = t1.ok ? null : await this.#tryTier2("/api/info");
    const raw = t1.ok ? t1.data : t2?.ok ? t2.data : null;
    const source = t1.ok ? "service" : t2?.ok ? "standalone" : "disk";
    const rec = asRecord2(raw);
    const version = typeof rec?.version === "string" && rec.version.trim().length > 0 ? rec.version.trim() : null;
    const v2Compatible = version !== null ? /^2\./.test(version) : null;
    return { version, v2Compatible, source };
  }
  async listModels() {
    const t1 = await this.#tryTier1("/api/model");
    if (t1.ok && Array.isArray(t1.data)) return t1.data;
    const t2 = await this.#tryTier2("/api/model");
    return t2.ok && Array.isArray(t2.data) ? t2.data : [];
  }
  async listAgents() {
    const t1 = await this.#tryTier1("/api/agent");
    if (t1.ok && Array.isArray(t1.data)) return t1.data;
    const t2 = await this.#tryTier2("/api/agent");
    return t2.ok && Array.isArray(t2.data) ? t2.data : [];
  }
};

// src/control-center/router-helpers.ts
function isRecord(v3) {
  return Boolean(v3) && typeof v3 === "object" && !Array.isArray(v3);
}
function firstDefined(...vs) {
  return vs.find((v3) => v3 !== void 0 && v3 !== null);
}
function normalizeKey2(k3) {
  return k3.toLowerCase().replace(/[-_.\s]/g, "");
}
function finiteOrNull(v3) {
  return typeof v3 === "number" && Number.isFinite(v3) ? v3 : null;
}
function sendBody(res, status, ct, body) {
  if (res.writableEnded) return;
  res.statusCode = status;
  if (!res.headersSent) {
    res.setHeader("Content-Type", ct);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body));
  }
  res.end(body);
}
function sendJson3(res, s3, p3) {
  sendBody(res, s3, "application/json; charset=utf-8", JSON.stringify(p3));
}
function sendText(res, s3, ct, b2) {
  sendBody(res, s3, ct, b2);
}
function sendApiError(res, err) {
  if (res.writableEnded) return;
  if (err instanceof ApiError) sendJson3(res, err.status, buildApiErrorEnvelope(err.code, err.message, err.retryable));
  else sendJson3(res, 500, buildApiErrorEnvelope("internal", "Internal error"));
}
function sendProjectedJson(res, payload, schema) {
  const projected = schema ? projectResponse(schema, payload) : payload;
  assertNoForbiddenSecrets(projected);
  sendJson3(res, 200, projected);
}
function projectedLoose(shape) {
  return external_exports.object(shape).passthrough();
}
function stripKeysDeep(value, drop, seen = /* @__PURE__ */ new Set()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((i3) => stripKeysDeep(i3, drop, seen));
    const out = {};
    for (const [k3, c3] of Object.entries(value)) if (!drop.has(normalizeKey2(k3))) out[k3] = stripKeysDeep(c3, drop, seen);
    return out;
  } finally {
    seen.delete(value);
  }
}
function queryValue(url, name) {
  const v3 = url.searchParams.get(name);
  return v3 === null ? void 0 : v3;
}
function isOptIn(v3) {
  return v3 === "1" || v3 === "true";
}
function parseIntQuery(url, name) {
  const raw = queryValue(url, name);
  if (raw === void 0 || raw.trim() === "") return void 0;
  const p3 = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(p3)) throw new ApiError("validation", `Invalid ${name} parameter`);
  return p3;
}
function parseRangeMs(raw) {
  if (raw === void 0) return void 0;
  const v3 = raw.trim().toLowerCase();
  if (!v3 || v3 === "all" || v3 === "full") return void 0;
  if (/^\d+$/.test(v3)) return Number.parseInt(v3, 10);
  const m3 = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|w)$/.exec(v3);
  if (!m3) throw new ApiError("validation", "Invalid range parameter");
  const mult = m3[2] === "ms" ? 1 : m3[2].startsWith("s") ? 1e3 : m3[2].startsWith("m") ? 6e4 : m3[2].startsWith("h") ? 36e5 : m3[2] === "w" ? 6048e5 : 864e5;
  return Math.round(Number.parseFloat(m3[1]) * mult);
}
function parseTypes(raw) {
  if (!raw) return void 0;
  const t2 = raw.split(",").map((x3) => x3.trim()).filter(Boolean).slice(0, 50);
  return t2.length > 0 ? t2 : void 0;
}
function findMethod(obj, names) {
  if (!obj || typeof obj !== "object" && typeof obj !== "function") return null;
  for (const n2 of names) {
    const fn = obj[n2];
    if (typeof fn === "function") return fn.bind(obj);
  }
  return null;
}
async function callFirstMethod(obj, names, args = []) {
  const fn = findMethod(obj, names);
  return fn ? fn(...args) : void 0;
}
async function callFirstDefinedFn(cands, names, args = []) {
  for (const c3 of cands) {
    if (typeof c3 === "function") return { found: true, value: await c3(...args) };
    const fn = c3 ? findMethod(c3, names) : null;
    if (fn) return { found: true, value: await fn(...args) };
  }
  return { found: false, value: void 0 };
}
function decodeSegment(s3) {
  try {
    return decodeURIComponent(s3);
  } catch {
    throw new ApiError("validation", "Invalid URL encoding");
  }
}
function buildTaskHints(taskId) {
  const id = JSON.stringify(taskId);
  const steer = `aom_steer_task({ taskId: ${id}, message: "<your message>" })`;
  const cancel = `aom_cancel_task({ taskId: ${id} })`;
  return {
    steer,
    cancel,
    mcpSteer: steer,
    mcpCancel: cancel,
    antigravitySteer: `In Antigravity, call aom_steer_task with taskId ${id} to steer or answer this task.`,
    antigravityCancel: `In Antigravity, call aom_cancel_task with taskId ${id} to cancel this task.`
  };
}
function normalizeNativeResult(raw, sessionId) {
  if (isRecord(raw) && ("data" in raw || "source" in raw || "tier" in raw)) {
    return { ...raw, sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId };
  }
  return { source: "disk", tier: 3, sessionId, data: raw ?? null, degraded: true };
}
function applyUsageLimitGuard(p3) {
  if (!isRecord(p3)) return p3;
  const limit = finiteOrNull(p3.windowLimit) ?? (isRecord(p3.window) ? finiteOrNull(p3.window.limit) : null);
  const bad = typeof p3.usageRatio === "number" && !Number.isFinite(p3.usageRatio);
  return limit !== null && limit <= 0 || bad ? { ...p3, usageRatio: null } : p3;
}
function pickObject(deps, names) {
  for (const n2 of names) if (deps[n2] !== void 0 && deps[n2] !== null) return deps[n2];
  return void 0;
}
function errorAsApi(err) {
  return err instanceof LogTooLargeError || err instanceof ApiError ? err : new ApiError("internal", "Internal error");
}
function createRouterContext(deps) {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const dataDir = typeof deps.dataDir === "string" ? deps.dataDir : void 0;
  const runsDir = dataDir ? path16.join(dataDir, "runs") : void 0;
  const explicitRoots = firstDefined(deps.workspaceRoots, deps.workspaces, deps.workspacePaths, deps.roots);
  const authorizerObj = pickObject(deps, ["authorizer", "workspaceAuthorizer", "workspaceAuth", "authz"]);
  const explicitAuthorizer = explicitRoots ? new WorkspaceAuthorizer(explicitRoots) : authorizerObj ?? null;
  const isExplicitAuth = explicitAuthorizer !== null || explicitRoots !== void 0;
  let indexReaderLazy = null;
  const getIndexReader = () => {
    if (deps.indexReader) return deps.indexReader;
    if (!dataDir) return null;
    indexReaderLazy ??= createIndexReader(dataDir);
    return indexReaderLazy;
  };
  const readIndexRecords = async () => {
    const reader = getIndexReader();
    if (reader) {
      const via = await callFirstDefinedFn([reader], ["readRecords", "getRecords", "read", "getIndex"], []);
      if (Array.isArray(via.value)) {
        const first = via.value[0];
        return first && Array.isArray(first.records) ? first.records : via.value;
      }
    }
    return Array.isArray(deps.records) ? deps.records : [];
  };
  const derivedWorkspaceId = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    try {
      return buildWorkspaceId(resolveCanonicalPath(candidate));
    } catch {
      return null;
    }
  };
  const derivedAuthorizer = {
    workspaceIdForPath: (c3) => derivedWorkspaceId(c3),
    workspaceIdForCwd: (c3) => derivedWorkspaceId(c3),
    workspaceIds: () => [],
    listWorkspaces: () => [],
    rootForWorkspaceId: () => null,
    isAuthorized: (c3) => derivedWorkspaceId(c3) !== null,
    verifyRecordCwd: (record) => {
      const cand = typeof record.cwd === "string" && record.cwd ? record.cwd : typeof record.lockRoot === "string" ? record.lockRoot : null;
      if (!cand) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
      return { workspaceId: derivedWorkspaceId(cand), cwd: resolveCanonicalPath(cand) };
    }
  };
  const effectiveAuthorizer = explicitAuthorizer ?? derivedAuthorizer;
  const authorizerFn = (name) => {
    const fn = effectiveAuthorizer?.[name];
    return typeof fn === "function" ? fn.bind(effectiveAuthorizer) : null;
  };
  const recordCandidate = (r2) => !r2 ? null : typeof r2.cwd === "string" && r2.cwd ? r2.cwd : typeof r2.lockRoot === "string" ? r2.lockRoot : null;
  const workspaceIdForRecord = (record) => {
    const cand = recordCandidate(record);
    if (!cand) return null;
    const fn = authorizerFn("workspaceIdForPath") ?? authorizerFn("workspaceIdForCwd");
    try {
      return fn ? fn(cand) : derivedWorkspaceId(cand);
    } catch {
      return null;
    }
  };
  const assertWorkspaceAllowed = (record, summary, wsQuery) => {
    const summaryWs = typeof summary?.workspaceId === "string" ? summary.workspaceId : null;
    const recordWs = workspaceIdForRecord(record);
    if (wsQuery && (summaryWs && summaryWs !== wsQuery || recordWs && recordWs !== wsQuery)) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
    const cand = recordCandidate(record);
    if (cand) {
      const verify = authorizerFn("verifyRecordCwd");
      if (verify) {
        try {
          return verify(record).workspaceId ?? recordWs;
        } catch (e2) {
          throw errorAsApi(e2);
        }
      }
      const idFn = authorizerFn("workspaceIdForPath") ?? authorizerFn("workspaceIdForCwd");
      if (idFn) {
        let id = null;
        try {
          id = idFn(cand);
        } catch {
          id = null;
        }
        if (!id) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        return id;
      }
      return recordWs;
    }
    const effectiveWs = summaryWs ?? recordWs;
    if (effectiveWs) {
      let ids = null;
      try {
        const idsFn = authorizerFn("workspaceIds");
        const listFn = authorizerFn("listWorkspaces");
        if (idsFn) ids = idsFn();
        else if (listFn) ids = listFn().map((w3) => String(w3.workspaceId));
      } catch {
        ids = null;
      }
      if (ids && ids.length > 0 && !ids.includes(effectiveWs)) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      if (isExplicitAuth && ids && ids.length === 0) {
        const rootFn = authorizerFn("rootForWorkspaceId");
        if (rootFn) {
          let root = null;
          try {
            root = rootFn(effectiveWs);
          } catch {
            root = null;
          }
          if (!root) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        }
      }
    }
    return effectiveWs;
  };
  const allowedWorkspaceIds = () => {
    if (!isExplicitAuth) return null;
    try {
      const idsFn = authorizerFn("workspaceIds");
      const listFn = authorizerFn("listWorkspaces");
      const ids = idsFn ? idsFn() : listFn ? listFn().map((w3) => String(w3.workspaceId)) : null;
      if (!Array.isArray(ids)) return null;
      const clean = ids.filter((id) => typeof id === "string" && id.length > 0);
      return clean.length > 0 ? clean : null;
    } catch {
      return null;
    }
  };
  const isAllowedWorkspaceId = (workspaceId) => {
    if (!isExplicitAuth) return true;
    if (typeof workspaceId !== "string" || !workspaceId) return false;
    const allowed = allowedWorkspaceIds();
    return allowed === null || allowed.includes(workspaceId);
  };
  const filterSnapshot = (snapshot) => {
    if (!isExplicitAuth || !isRecord(snapshot)) return snapshot;
    const allowed = allowedWorkspaceIds();
    const keep = (ws) => typeof ws === "string" && ws.length > 0 && (allowed === null || allowed.includes(ws));
    const filterByWs = (items) => Array.isArray(items) ? items.filter((item) => isRecord(item) && keep(item.workspaceId)) : [];
    const tasks = Array.isArray(snapshot.tasks) ? filterByWs(snapshot.tasks) : snapshot.tasks;
    const taskSummaries = Array.isArray(snapshot.taskSummaries) ? filterByWs(snapshot.taskSummaries) : snapshot.taskSummaries;
    const liveTasks = Array.isArray(snapshot.liveTasks) ? filterByWs(snapshot.liveTasks) : snapshot.liveTasks;
    const leases = Array.isArray(snapshot.leases) ? filterByWs(snapshot.leases) : snapshot.leases;
    const attentionSrc = Array.isArray(snapshot.attention) ? snapshot.attention : Array.isArray(snapshot.attentionItems) ? snapshot.attentionItems : void 0;
    const attention = attentionSrc !== void 0 ? filterByWs(attentionSrc) : void 0;
    const instances = Array.isArray(snapshot.instances) ? snapshot.instances.map((inst) => {
      const instTasks = Array.isArray(inst.tasks) ? inst.tasks.filter((t2) => isRecord(t2) && keep(t2.workspaceId)) : inst.tasks;
      return { ...inst, tasks: instTasks, taskCount: Array.isArray(instTasks) ? instTasks.length : inst.taskCount };
    }) : snapshot.instances;
    const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces.filter((w3) => isRecord(w3) && keep(w3.workspaceId)) : snapshot.workspaces;
    const next = { ...snapshot, tasks, taskSummaries, liveTasks, leases, instances, workspaces };
    if (attention !== void 0) {
      next.attention = attention;
      next.attentionItems = attention;
    }
    if (isRecord(snapshot.counts)) {
      const hotCount = Array.isArray(tasks) ? tasks.filter((t2) => t2.storageTier === "hot").length : snapshot.counts.hotCount;
      next.counts = {
        ...snapshot.counts,
        totalTasks: Array.isArray(tasks) ? tasks.length : snapshot.counts.totalTasks,
        liveTasks: Array.isArray(liveTasks) ? liveTasks.length : snapshot.counts.liveTasks,
        leases: Array.isArray(leases) ? leases.length : snapshot.counts.leases,
        workspaces: Array.isArray(workspaces) ? workspaces.length : snapshot.counts.workspaces,
        attention: attention !== void 0 ? attention.length : snapshot.counts.attention,
        ...typeof hotCount === "number" ? { hotCount, coldCount: (Array.isArray(tasks) ? tasks.length : snapshot.counts.totalTasks ?? 0) - hotCount } : {}
      };
    }
    return next;
  };
  let nativeLazy = null;
  const getNativeResolver = () => {
    const provided = pickObject(deps, ["nativeResolver", "nativeSessionResolver", "resolver", "native", "serviceResolver"]);
    if (provided) return provided;
    if (!dataDir) return null;
    nativeLazy ??= new NativeSessionResolver({ dataDir });
    return nativeLazy;
  };
  let readerLazy = null;
  const getConfigReader = () => {
    const provided = pickObject(deps, ["configReader", "doctorReader", "configDoctorReader"]);
    if (provided) return provided;
    if (!dataDir) return null;
    readerLazy ??= createConfigAndDoctorReader({
      dataDir,
      resolver: deps.doctorResolver ?? (getNativeResolver() ? { getCapabilities: () => callFirstMethod(getNativeResolver(), ["getCapabilities", "capabilities"], []) } : null)
    });
    return readerLazy;
  };
  const getWatcher = () => pickObject(deps, ["watcher", "snapshotWatcher", "events", "sse"]);
  const leasesForSnapshot = () => {
    if (Array.isArray(deps.leases)) return deps.leases;
    if (!dataDir) return [];
    try {
      return readActiveLeases(dataDir);
    } catch {
      return [];
    }
  };
  const getSnapshot = async () => {
    const via = await callFirstDefinedFn([deps.getSnapshot, deps.currentSnapshot, deps.snapshotFn, deps.getCurrentSnapshot], [], [{ dataDir, authorizer: effectiveAuthorizer, leases: leasesForSnapshot(), explicitWorkspace: isExplicitAuth }]);
    if (via.found && isRecord(via.value)) return filterSnapshot(via.value);
    const watcher = getWatcher();
    if (watcher) {
      const current = findMethod(watcher, ["getSnapshot", "currentSnapshot"]);
      if (current) {
        const v3 = current();
        if (isRecord(v3)) return filterSnapshot(v3);
      }
      const refreshed = await callFirstDefinedFn([watcher], ["refresh", "rebuild"], []);
      if (isRecord(refreshed.value)) return filterSnapshot(refreshed.value);
    }
    const built = await callFirstDefinedFn([deps.buildSnapshot], [], [{ dataDir, authorizer: effectiveAuthorizer, leases: leasesForSnapshot(), explicitWorkspace: isExplicitAuth }]);
    if (built.found && isRecord(built.value)) return filterSnapshot(built.value);
    if (isRecord(deps.snapshot)) return filterSnapshot(deps.snapshot);
    if (!dataDir) throw new ApiError("source_unavailable", "Snapshot source is unavailable", true);
    return filterSnapshot(buildSnapshot({ dataDir, authorizer: effectiveAuthorizer, leases: leasesForSnapshot(), explicitWorkspace: isExplicitAuth }));
  };
  const getSnapshotSafe = async () => {
    try {
      return await getSnapshot();
    } catch {
      return null;
    }
  };
  const getPersistedRecord = async (taskId) => {
    const via = await callFirstDefinedFn([deps.getTaskRecord, deps.getRecord, deps.findTaskRecord, deps.taskRecord, deps.runLogs, deps.store, deps.runLogStore], ["getTaskRecord", "getRecord", "loadRecord"], [taskId]);
    if (isRecord(via.value)) return via.value;
    const records = await readIndexRecords();
    return records.find((r2) => r2.taskId === taskId) ?? null;
  };
  const resolveTaskContext = async (taskId, wsQuery) => {
    const record = await getPersistedRecord(taskId);
    const snapshot = await getSnapshotSafe();
    const tasks = snapshot && Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
    const summary = tasks.find((t2) => t2.taskId === taskId) ?? (Array.isArray(deps.tasks) ? deps.tasks.find((t2) => t2.taskId === taskId) : void 0) ?? null;
    const live = snapshot && Array.isArray(snapshot.liveTasks) ? snapshot.liveTasks.find((t2) => t2.taskId === taskId) ?? null : null;
    if (!record && !summary && !live) throw new ApiError("not_found", "Task not found");
    return { record, summary, live, workspaceId: assertWorkspaceAllowed(record, summary, wsQuery) };
  };
  const assertSessionAuthorized = async (sessionId) => {
    const via = await callFirstDefinedFn([deps.findTaskBySessionId, deps.getTaskBySessionId, deps.taskForSessionId, deps.findOwningTask], [], [sessionId]);
    let record = null;
    let summary = null;
    if (isRecord(via.value)) record = via.value;
    else {
      const matches = (r2) => r2.sessionId === sessionId || Array.isArray(r2.previousSessionIds) && r2.previousSessionIds.includes(sessionId) || Array.isArray(r2.attempts) && r2.attempts.some((a3) => a3?.sessionId === sessionId);
      record = (await readIndexRecords()).find(matches) ?? null;
      if (!record) {
        const snap = await getSnapshotSafe();
        const tasks = snap && Array.isArray(snap.tasks) ? snap.tasks : [];
        summary = tasks.find(matches) ?? (Array.isArray(deps.tasks) ? deps.tasks.find(matches) : void 0) ?? null;
      }
    }
    if (record || summary) {
      assertWorkspaceAllowed(record, summary);
      return;
    }
    throw new ApiError("forbidden_workspace", "Session workspace is not authorized");
  };
  let capCache = null;
  const getCapabilitiesPayload = async () => {
    const t2 = now();
    if (capCache && t2 - capCache.at < 3e4) return structuredClone(capCache.value);
    const resolver = getNativeResolver();
    const rawResult = resolver ? await callFirstDefinedFn([resolver], ["getCapabilities", "capabilities", "getNativeCapabilities"], []) : { found: false, value: void 0 };
    const raw = isRecord(rawResult.value) ? stripKeysDeep(rawResult.value, /* @__PURE__ */ new Set(["password", "token", "secret", "apikey", "authorization", "cookie"])) : {};
    const tierRaw = firstDefined(raw.resolvedTier, raw.tier, raw.nativeTier);
    const resolvedTier = tierRaw === 1 || tierRaw === 2 || tierRaw === 3 ? tierRaw : 3;
    const tiersRaw = isRecord(raw.tiers) ? raw.tiers : {};
    const registration = isRecord(tiersRaw.tier1) && isRecord(tiersRaw.tier1.registration) ? tiersRaw.tier1.registration : null;
    const opencodeVersion = firstDefined(
      deps.opencodeVersion,
      deps.openCodeVersion,
      typeof raw.opencodeVersion === "string" ? raw.opencodeVersion : void 0,
      typeof raw.openCodeVersion === "string" ? raw.openCodeVersion : void 0,
      registration && typeof registration.version === "string" ? registration.version : void 0
    ) ?? null;
    const experimentalRaw = isRecord(raw.experimental) ? raw.experimental : {};
    const payload = {
      ...raw,
      version: deps.version ?? PLUGIN_VERSION,
      pluginVersion: deps.version ?? PLUGIN_VERSION,
      protocolVersion: deps.protocolVersion ?? (typeof raw.protocolVersion === "string" ? raw.protocolVersion : "1"),
      opencodeVersion,
      openCodeVersion: opencodeVersion,
      readOnly: true,
      resolvedTier,
      tier: resolvedTier,
      nativeTier: resolvedTier,
      source: typeof raw.source === "string" ? raw.source : resolvedTier === 1 ? "service" : resolvedTier === 2 ? "standalone" : "disk",
      experimental: { ...experimentalRaw, contextUsage: typeof experimentalRaw.contextUsage === "boolean" ? experimentalRaw.contextUsage : resolvedTier !== 3 },
      tiers: Object.keys(tiersRaw).length > 0 ? tiersRaw : { tier1: { available: resolvedTier === 1 }, tier2: { available: resolvedTier === 2 }, tier3: { available: true } }
    };
    capCache = { at: t2, value: payload };
    return structuredClone(payload);
  };
  return {
    deps,
    now,
    dataDir,
    runsDir,
    effectiveAuthorizer,
    isExplicitAuth,
    authorizerFn,
    workspaceIdForRecord,
    assertWorkspaceAllowed,
    derivedWorkspaceId,
    getSnapshot,
    getSnapshotSafe,
    getPersistedRecord,
    readIndexRecords,
    resolveTaskContext,
    assertSessionAuthorized,
    filterSnapshot,
    allowedWorkspaceIds,
    isAllowedWorkspaceId,
    getNativeResolver,
    getConfigReader,
    getWatcher,
    getCapabilitiesPayload
  };
}
function persistedSafeFields(record, summary, wsId) {
  if (summary) return summary;
  const rec = record ?? {};
  const omitted = new Set(Array.isArray(rec.tokenPresence?.omitted) ? rec.tokenPresence.omitted : []);
  const f3 = (n2) => omitted.has(n2) ? null : finiteOrNull(rec.tokens?.[n2]);
  return {
    taskId: rec.taskId ?? null,
    workspaceId: wsId(rec),
    role: rec.role ?? null,
    baseRole: rec.baseRole ?? rec.role ?? null,
    status: rec.status ?? null,
    modelUsed: rec.actualModelUsed ?? rec.modelUsed ?? null,
    actualModelUsed: rec.actualModelUsed ?? null,
    startedAt: finiteOrNull(rec.startedAt),
    executionStartedAt: finiteOrNull(rec.executionStartedAt),
    updatedAt: finiteOrNull(rec.updatedAt),
    finishedAt: finiteOrNull(rec.finishedAt),
    durationMs: finiteOrNull(rec.durationMs),
    queueMs: finiteOrNull(rec.queueMs),
    executionMs: finiteOrNull(rec.executionMs),
    dependencyWaitMs: finiteOrNull(rec.dependencyWaitMs),
    toolCount: finiteOrNull(rec.toolCount),
    tokens: { input: f3("input"), output: f3("output"), reasoning: f3("reasoning"), cacheRead: f3("cacheRead"), cacheWrite: f3("cacheWrite"), total: finiteOrNull(rec.tokens?.total) },
    tokenPresence: rec.tokenPresence ?? null,
    costUsd: finiteOrNull(rec.costUsd),
    costProvenance: rec.costProvenance ?? "unknown",
    error: rec.error ?? null,
    errorCategory: rec.errorCategory ?? null,
    boundaryViolation: rec.boundaryViolation === true,
    needsReconciliation: rec.needsReconciliation === true,
    pendingQuestion: rec.pendingQuestion ?? null,
    turnGeneration: finiteOrNull(rec.turnGeneration),
    turnGenerationLegacy: rec.turnGenerationLegacy === true || (finiteOrNull(rec.turnGeneration) ?? 0) >= 1e3,
    sessionId: rec.sessionId ?? null,
    storageTier: rec.storageTier ?? "hot",
    requestedSkills: rec.requestedSkills,
    skillsInjected: rec.skillsInjected,
    skillsRecommended: rec.skillsRecommended,
    skillsUsed: rec.skillsUsed,
    verification: rec.verification ?? null,
    acceptance: "unobservable",
    fallbackUsed: rec.fallbackUsed,
    fallbackReason: rec.fallbackReason ?? null,
    filesChanged: rec.filesChanged ?? [],
    filesChangedCount: Array.isArray(rec.filesChanged) ? rec.filesChanged.length : 0,
    summaryExcerpt: rec.summaryExcerpt,
    collaborationGroupId: rec.collaborationGroupId ?? null,
    batchId: rec.batchId ?? null,
    batchItemId: rec.batchItemId ?? null,
    batchWave: finiteOrNull(rec.batchWave),
    dependsOnTaskIds: rec.dependsOnTaskIds,
    handoffFromTaskIds: rec.handoffFromTaskIds,
    previousSessionIds: rec.previousSessionIds,
    rotationReason: rec.rotationReason ?? null,
    attempts: rec.attempts,
    source: "persisted"
  };
}
function buildTaskDetailPayload(ctx, taskId, t2) {
  const persisted = persistedSafeFields(t2.record, t2.summary, ctx.workspaceIdForRecord);
  const src = t2.summary ?? t2.record ?? {};
  const hints = buildTaskHints(taskId);
  return {
    taskId,
    workspaceId: t2.workspaceId ?? persisted.workspaceId ?? null,
    task: persisted,
    summary: persisted,
    persisted,
    liveTask: t2.live,
    live: t2.live,
    lineage: {
      batchId: src.batchId ?? null,
      batchItemId: src.batchItemId ?? null,
      batchWave: src.batchWave ?? null,
      dependsOnTaskIds: src.dependsOnTaskIds ?? [],
      handoffFromTaskIds: src.handoffFromTaskIds ?? [],
      dependencyWaitMs: src.dependencyWaitMs ?? null,
      previousSessionIds: src.previousSessionIds ?? [],
      rotationReason: src.rotationReason ?? null,
      collaborationGroupId: src.collaborationGroupId ?? null
    },
    attempts: Array.isArray(src.attempts) ? src.attempts : Array.isArray(persisted.attempts) ? persisted.attempts : [],
    tokenPresence: src.tokenPresence ?? persisted.tokenPresence ?? null,
    tokens: src.tokens ?? persisted.tokens ?? null,
    verification: src.verification ?? persisted.verification ?? null,
    sessionId: src.sessionId ?? persisted.sessionId ?? null,
    acceptance: "unobservable",
    hints,
    cliHints: hints,
    steerHint: hints.steer,
    cancelHint: hints.cancel
  };
}

// src/control-center/router.ts
var SESSION_ID_RE = /^ses_[A-Za-z0-9_-]{1,128}$/;
var INSTRUCTIONS_DROP = /* @__PURE__ */ new Set(["instructions"]);
var capabilitiesSchema = projectedLoose({
  readOnly: external_exports.literal(true),
  resolvedTier: external_exports.union([external_exports.literal(1), external_exports.literal(2), external_exports.literal(3)])
});
function createControlCenterRouter(deps = {}) {
  const ctx = createRouterContext(deps);
  const { runsDir, dataDir } = ctx;
  let worktreeInspectorLazy = null;
  let collabReaderLazy = null;
  const handleEvents = async (req, res) => {
    const watcher = ctx.getWatcher();
    const countFn = watcher ? findMethod(watcher, ["clientCount", "getClientCount"]) : null;
    let count = 0;
    try {
      count = countFn ? Number(countFn()) || 0 : 0;
    } catch {
      count = 0;
    }
    if (count >= 8) throw new ApiError("rate_limited", "Too many SSE clients", true);
    const direct = await callFirstDefinedFn([deps.handleEvents, deps.handleSse, deps.subscribeEvents], ["handleSseRequest", "handleRequest", "connect", "handleConnection", "addClient"], [req, res]);
    let handled = direct.found && (direct.value === true || res.headersSent === true);
    if (!handled && watcher) {
      const sseFn = findMethod(watcher, ["handleSseRequest", "handleRequest", "connect", "handleConnection", "addClient"]);
      if (sseFn) handled = await sseFn(req, res) === true || res.headersSent === true;
      else if (typeof watcher.subscribe === "function") handled = await watcher.subscribe(req, res) === true || res.headersSent === true;
      else if (typeof watcher === "function") handled = await watcher(req, res) !== false || res.headersSent === true;
    }
    if (!handled) throw new ApiError("rate_limited", "Too many SSE clients", true);
  };
  const route = async (req, res, url, pathname) => {
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return false;
    const seg = pathname.split("/").filter(Boolean);
    if (pathname === "/api/capabilities") {
      sendProjectedJson(res, await ctx.getCapabilitiesPayload(), capabilitiesSchema);
      return true;
    }
    if (pathname === "/api/snapshot") {
      sendProjectedJson(res, await ctx.getSnapshot());
      return true;
    }
    if (pathname === "/api/events") {
      await handleEvents(req, res);
      return true;
    }
    if (pathname === "/api/leases") {
      let leases;
      const via = await callFirstDefinedFn([deps.getLeases, deps.readLeases], [], []);
      if (Array.isArray(via.value)) leases = via.value;
      else if (Array.isArray(deps.leases)) leases = deps.leases;
      else {
        const snap = await ctx.getSnapshotSafe();
        leases = snap && Array.isArray(snap.leases) ? snap.leases : dataDir ? readActiveLeases(dataDir) : [];
      }
      const projectedAll = leases.map((lease) => {
        const { lockRoot, cwd: leaseCwd, ...rest } = lease;
        const candidate = typeof lockRoot === "string" ? lockRoot : typeof leaseCwd === "string" ? leaseCwd : null;
        let ws;
        if (ctx.isExplicitAuth) {
          const idFn = ctx.authorizerFn("workspaceIdForPath") ?? ctx.authorizerFn("workspaceIdForCwd");
          let viaAuthorizer = null;
          if (candidate && idFn) {
            try {
              viaAuthorizer = idFn(candidate);
            } catch {
              viaAuthorizer = null;
            }
          }
          ws = viaAuthorizer ?? (typeof lease.workspaceId === "string" ? lease.workspaceId : null);
        } else {
          ws = typeof lease.workspaceId === "string" ? lease.workspaceId : candidate ? ctx.derivedWorkspaceId(candidate) : null;
        }
        return { ...rest, ...ws ? { workspaceId: ws } : {}, reconciling: lease.reconciling === true };
      });
      const projected = projectedAll.filter((lease) => ctx.isAllowedWorkspaceId(typeof lease.workspaceId === "string" ? lease.workspaceId : null));
      sendProjectedJson(res, { leases: projected, activeLeases: projected, reconcilingLeases: projected.filter((l3) => l3.reconciling), count: projected.length, asOf: ctx.now() });
      return true;
    }
    if (pathname === "/api/performance") {
      const snapshot = await ctx.getSnapshot();
      const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
      const filter = { nowMs: ctx.now() };
      const ws = queryValue(url, "ws");
      if (ws) filter.workspaceId = ws;
      const inst = queryValue(url, "instance");
      if (inst) filter.instanceId = inst;
      const rangeMs = parseRangeMs(queryValue(url, "range") ?? queryValue(url, "rangeMs"));
      if (rangeMs !== void 0) filter.rangeMs = rangeMs;
      const via = await callFirstDefinedFn([deps.computePerformanceReport, deps.computePerformance, deps.getPerformanceReport, deps.performanceReport], [], [tasks, filter]);
      sendProjectedJson(res, via.found ? via.value : computePerformanceReport(tasks, filter));
      return true;
    }
    if (pathname === "/api/doctor") {
      const refresh = queryValue(url, "refresh") === "1" || queryValue(url, "refresh") === "true";
      const via = await callFirstDefinedFn([deps.getDoctor, deps.doctor, ctx.getConfigReader()], ["getDoctorSnapshot", "getDoctor", "readDoctor", "doctor"], [{ refresh }]);
      if (!via.found) throw new ApiError("source_unavailable", "Doctor source is unavailable", true);
      sendProjectedJson(res, stripKeysDeep(via.value, INSTRUCTIONS_DROP));
      return true;
    }
    if (pathname === "/api/config") {
      const ws = queryValue(url, "ws");
      let cwd;
      if (ws) {
        const rootFn = ctx.authorizerFn("rootForWorkspaceId");
        let root = null;
        try {
          root = rootFn ? rootFn(ws) : null;
        } catch {
          root = null;
        }
        if (!root) {
          const found = (await ctx.readIndexRecords()).find((r2) => ctx.workspaceIdForRecord(r2) === ws);
          const cand = found?.cwd ?? found?.lockRoot;
          root = typeof cand === "string" ? cand : null;
        }
        if (!root) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
        cwd = root;
      }
      const via = await callFirstDefinedFn([deps.getSafeConfig, deps.getConfig, deps.getConfigSnapshot, ctx.getConfigReader()], ["getSafeConfigSnapshot", "getConfigSnapshot", "getSafeConfig", "getConfig"], [cwd]);
      if (!via.found) throw new ApiError("source_unavailable", "Config source is unavailable", true);
      sendProjectedJson(res, stripKeysDeep(via.value, INSTRUCTIONS_DROP));
      return true;
    }
    if (pathname === "/api/feedback/draft") {
      const common = {
        runLogs: deps.runLogs ?? (dataDir ? new RunLogStore(dataDir) : void 0),
        dataDir,
        opencodeVersion: deps.opencodeVersion ?? null,
        taskIds: queryValue(url, "taskId")?.split(",").filter(Boolean),
        limit: parseIntQuery(url, "limit"),
        sinceHours: parseIntQuery(url, "sinceHours"),
        title: queryValue(url, "title"),
        userNotes: queryValue(url, "userNotes")
      };
      let draft;
      const via = await callFirstDefinedFn([deps.buildFeedbackDraft, deps.getFeedbackDraft, deps.feedbackDraft], [], [common]);
      if (via.found && isRecord(via.value)) draft = via.value;
      else if (isRecord(deps.feedbackDraft)) draft = deps.feedbackDraft;
      else if (dataDir) draft = buildFeedbackDraft({ ...common, runLogs: deps.runLogs ?? new RunLogStore(dataDir) });
      else throw new ApiError("source_unavailable", "Feedback source is unavailable", true);
      const prefilledIssueUrl = typeof draft.title === "string" && Array.isArray(draft.labels) && typeof draft.body === "string" ? buildPrefilledIssueUrl(draft.title, draft.labels, draft.body) : draft.prefilledIssueUrl;
      sendProjectedJson(res, { ...draft, prefilledIssueUrl, delivery: "url", method: "prefilled_url" });
      return true;
    }
    if (pathname === "/api/export") {
      const format = (queryValue(url, "format") ?? "json").toLowerCase();
      if (format !== "json" && format !== "html") throw new ApiError("validation", "Invalid export format");
      const includeT2 = isOptIn(queryValue(url, "includeT2"));
      const scope = queryValue(url, "scope") ?? "filtered";
      const snapshot = ctx.filterSnapshot(await ctx.getSnapshot());
      const built = format === "html" ? buildHtmlExport(snapshot, { scope }) : buildJsonExport(snapshot, { scope, includeT2 });
      if (!res.headersSent) {
        res.setHeader("Content-Disposition", `attachment; filename="${built.filename}"`);
        res.setHeader("Content-Type", built.contentType);
      }
      sendText(res, 200, built.contentType, built.body);
      return true;
    }
    if (seg[0] === "api" && seg[1] === "tasks" && seg[2]) {
      const taskId = decodeSegment(seg[2]);
      if (seg.length === 3) {
        sendProjectedJson(res, buildTaskDetailPayload(ctx, taskId, await ctx.resolveTaskContext(taskId, queryValue(url, "ws"))));
        return true;
      }
      if (seg.length === 4 && seg[3] === "logs") {
        await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const opts = {};
        const cursor = queryValue(url, "cursor");
        if (cursor !== void 0) opts.cursor = cursor;
        const tail = queryValue(url, "tail");
        if (tail !== void 0) opts.tail = isOptIn(tail);
        const limit = parseIntQuery(url, "limit");
        if (limit !== void 0) opts.limit = limit;
        const types = parseTypes(queryValue(url, "types"));
        if (types) opts.types = types;
        let page;
        const readerFn = deps.logReader ? findMethod(deps.logReader, ["readTaskLogPage", "readPage", "readLogs", "getLogs", "read"]) : null;
        if (readerFn) page = await readerFn(taskId, opts);
        else if (typeof deps.readTaskLogPage === "function") page = await deps.readTaskLogPage(runsDir, taskId, opts);
        else if (runsDir) page = readTaskLogPage(runsDir, taskId, opts);
        else throw new ApiError("source_unavailable", "Log source is unavailable", true);
        if (!isRecord(page)) throw new ApiError("source_unavailable", "Log source is unavailable", true);
        sendProjectedJson(res, { ...page, taskId });
        return true;
      }
      if (seg.length === 4 && seg[3] === "worktree") {
        const t2 = await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const worktreePath = typeof t2.record?.worktreePath === "string" ? t2.record.worktreePath : typeof t2.record?.worktreeExecDir === "string" ? t2.record.worktreeExecDir : typeof t2.summary?.worktreePath === "string" ? t2.summary.worktreePath : null;
        if (!worktreePath) {
          sendProjectedJson(res, { taskId, worktreePath: null, integrationState: null, dirty: false, changedFiles: [], cached: false, worktreeStatus: { integrationState: null } });
          return true;
        }
        const inspector = deps.worktreeInspector ?? deps.worktreeReader;
        const refresh = isOptIn(queryValue(url, "refresh"));
        const fn = inspector ? findMethod(inspector, ["inspect", "getStatus", "getWorktreeStatus", "describe", "refresh"]) : null;
        let result;
        if (fn) {
          try {
            result = await fn(taskId, worktreePath, { refresh });
          } catch {
            result = await fn({ taskId, worktreePath, refresh });
          }
        } else {
          worktreeInspectorLazy ??= createWorktreeInspector();
          result = await worktreeInspectorLazy.inspect(taskId, worktreePath, { refresh });
        }
        if (!isRecord(result)) throw new ApiError("source_unavailable", "Worktree status is unavailable", true);
        sendProjectedJson(res, { ...result, taskId, worktreeStatus: result, cached: result.cached ?? false });
        return true;
      }
      if (seg.length === 5 && seg[3] === "evidence" && seg[4] === "freshness") {
        const t2 = await ctx.resolveTaskContext(taskId, queryValue(url, "ws"));
        const record = {
          sourceRevision: t2.record?.sourceRevision,
          fileFingerprints: t2.record?.fileFingerprints,
          filesChanged: t2.record?.filesChanged ?? t2.summary?.filesChanged,
          worktreePath: t2.record?.worktreePath,
          artifactScope: t2.record?.artifactScope
        };
        const cwd = typeof t2.record?.cwd === "string" ? t2.record.cwd : typeof t2.record?.lockRoot === "string" ? t2.record.lockRoot : "";
        const fn = typeof deps.inspectEvidenceFreshness === "function" ? deps.inspectEvidenceFreshness : typeof deps.evidenceFreshness === "function" ? deps.evidenceFreshness : inspectEvidenceFreshness;
        const result = await fn(cwd, record);
        if (!isRecord(result)) throw new ApiError("source_unavailable", "Evidence freshness is unavailable", true);
        sendProjectedJson(res, { ...result, taskId });
        return true;
      }
      return false;
    }
    if (seg[0] === "api" && seg[1] === "collab" && seg[2]) {
      const groupId = decodeSegment(seg[2]);
      const reader = deps.collabReader ?? deps.collaborationReader;
      const fn = reader ? findMethod(reader, ["readGroup", "read", "get", "getGroup", "load"]) : null;
      let result;
      if (fn) result = await fn(groupId);
      else if (runsDir) {
        collabReaderLazy ??= createCollabReader(runsDir);
        result = collabReaderLazy.readGroup(groupId);
      } else throw new ApiError("source_unavailable", "Collaboration source is unavailable", true);
      if (!isRecord(result)) throw new ApiError("source_unavailable", "Collaboration source is unavailable", true);
      sendProjectedJson(res, result);
      return true;
    }
    if (seg[0] === "api" && seg[1] === "native" && seg[2] === "sessions" && seg[3]) {
      const sessionId = decodeSegment(seg[3]);
      if (!SESSION_ID_RE.test(sessionId)) throw new ApiError("validation", "Invalid sessionId");
      const resolver = ctx.getNativeResolver();
      if (seg.length === 4) {
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        const raw = await callFirstMethod(resolver, ["getSessionInfo", "getNativeSession", "getSession", "fetchSession", "sessionInfo"], [sessionId]);
        sendProjectedJson(res, normalizeNativeResult(raw, sessionId));
        return true;
      }
      const action = seg[4];
      if (seg.length === 5 && (action === "messages" || action === "diff")) {
        if (!isOptIn(queryValue(url, "optInT3"))) throw new ApiError("forbidden_workspace", "Tier-3 content requires optInT3=1");
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        let raw;
        if (action === "messages") {
          const opts = {};
          const limit = parseIntQuery(url, "limit");
          if (limit !== void 0) opts.limit = limit;
          const order = queryValue(url, "order");
          if (order === "asc" || order === "desc") opts.order = order;
          const cursor = queryValue(url, "cursor");
          if (cursor) opts.cursor = cursor;
          raw = await callFirstMethod(resolver, ["getSessionMessages", "getNativeSessionMessages", "getMessages", "sessionMessages"], [sessionId, opts]);
        } else raw = await callFirstMethod(resolver, ["getSessionDiff", "getNativeSessionDiff", "getDiff", "sessionDiff"], [sessionId]);
        sendProjectedJson(res, normalizeNativeResult(raw, sessionId));
        return true;
      }
      if (seg.length === 5 && action === "usage") {
        await ctx.assertSessionAuthorized(sessionId);
        if (!resolver) throw new ApiError("native_unavailable", "Native session source is unavailable", true);
        const raw = await callFirstMethod(resolver, ["getSessionContextUsage", "getContextUsage", "getUsage", "sessionUsage", "usage"], [sessionId]);
        const projected = applyUsageLimitGuard(raw);
        sendProjectedJson(res, isRecord(projected) && !("sessionId" in projected) ? normalizeNativeResult(projected, sessionId) : projected);
        return true;
      }
      return false;
    }
    return false;
  };
  const handler = (async (req, res, ctxArg) => {
    let url;
    try {
      url = ctxArg?.url instanceof URL ? ctxArg.url : new URL(ctxArg?.url ?? req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendApiError(res, new ApiError("validation", "Invalid request URL"));
      return true;
    }
    const pathname = typeof ctxArg?.pathname === "string" ? ctxArg.pathname : url.pathname;
    try {
      return await route(req, res, url, pathname);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) sendApiError(res, err);
      else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
        }
      }
      return true;
    }
  });
  handler.handleApi = handler;
  handler.handleRequest = handler;
  handler.handle = handler;
  handler.handler = handler;
  handler.deps = deps;
  return handler;
}

// src/control-center/assets.ts
import fs17 from "node:fs";
import path17 from "node:path";
import { fileURLToPath } from "node:url";
var CONTROL_CENTER_ASSET_ALLOWLIST = [
  { key: "app.js", fileName: "control-center-ui.js", contentType: "text/javascript; charset=utf-8" },
  { key: "app.css", fileName: "control-center-ui.css", contentType: "text/css; charset=utf-8" },
  { key: "control-center-ui.js", fileName: "control-center-ui.js", contentType: "text/javascript; charset=utf-8" },
  { key: "control-center-ui.css", fileName: "control-center-ui.css", contentType: "text/css; charset=utf-8" }
];
function candidateDirs(opts) {
  const explicit = opts.dir ?? opts.bundleDir ?? opts.distDir ?? opts.baseDir;
  const moduleDir = path17.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit,
    moduleDir,
    // Development (unbundled) layout: src/control-center/ -> <root>/dist.
    path17.join(moduleDir, "..", "..", "dist"),
    path17.join(process.cwd(), "dist")
  ].filter((d3) => typeof d3 === "string" && d3.length > 0);
  return [...new Set(candidates.map((d3) => path17.resolve(d3)))];
}
function readFirstExisting(dirs, fileName) {
  for (const dir of dirs) {
    const filePath = path17.join(dir, fileName);
    try {
      if (fs17.existsSync(filePath) && fs17.statSync(filePath).isFile()) {
        return fs17.readFileSync(filePath);
      }
    } catch {
    }
  }
  return null;
}
function loadControlCenterAssets(opts = {}) {
  const dirs = candidateDirs(opts);
  const manifest = {};
  for (const entry of CONTROL_CENTER_ASSET_ALLOWLIST) {
    const body = readFirstExisting(dirs, entry.fileName);
    if (body !== null) manifest[entry.key] = { body, contentType: entry.contentType };
  }
  return manifest;
}

// src/control-center/snapshot/watcher.ts
import fs18 from "node:fs";
import path18 from "node:path";

// src/control-center/snapshot/diff.ts
var DELTA_RING_MAX_DELTAS = 256;
var DELTA_RING_MAX_BYTES = 512 * 1024;
function leaseKey(lease) {
  return lease.leaseId ?? `${lease.taskId}:${lease.ownerInstanceId}:${lease.acquiredAt}:${lease.ownerPid ?? ""}`;
}
function stableStringify(value) {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}
function diffById(prev, next, keyOf) {
  const prevMap = /* @__PURE__ */ new Map();
  for (const item of prev) prevMap.set(keyOf(item), item);
  const nextKeys = /* @__PURE__ */ new Set();
  const upserts = [];
  for (const item of next) {
    const key = keyOf(item);
    nextKeys.add(key);
    const before = prevMap.get(key);
    if (before === void 0 || stableStringify(before) !== stableStringify(item)) {
      upserts.push(item);
    }
  }
  const removals = [...prevMap.keys()].filter((k3) => !nextKeys.has(k3)).sort();
  return { upserts, removals };
}
function emptyDeltaLike(next) {
  const taskDelta = diffById([], next.tasks, (t2) => t2.taskId);
  const liveDelta = diffById([], next.liveTasks, (t2) => t2.taskId);
  const instDelta = diffById([], next.instances, (i3) => i3.instanceId);
  const leaseDelta = diffById([], next.leases, leaseKey);
  const wsDelta = diffById([], next.workspaces, (w3) => w3.workspaceId);
  return assemble(next, null, taskDelta, liveDelta, instDelta, leaseDelta, wsDelta);
}
function assemble(next, prevSeq, taskDelta, liveDelta, instDelta, leaseDelta, wsDelta) {
  const changedTaskIds = [.../* @__PURE__ */ new Set([...taskDelta.upserts.map((t2) => t2.taskId), ...taskDelta.removals])].sort();
  const changedInstanceIds = [.../* @__PURE__ */ new Set([...instDelta.upserts.map((i3) => i3.instanceId), ...instDelta.removals])].sort();
  void prevSeq;
  return {
    resyncRequired: false,
    taskUpserts: taskDelta.upserts,
    tasksUpserted: taskDelta.upserts,
    upsertedTasks: taskDelta.upserts,
    taskRemovals: taskDelta.removals,
    tasksRemoved: taskDelta.removals,
    removedTaskIds: taskDelta.removals,
    liveTaskUpserts: liveDelta.upserts,
    liveTasksUpserted: liveDelta.upserts,
    liveTaskRemovals: liveDelta.removals,
    liveTasksRemoved: liveDelta.removals,
    instanceUpserts: instDelta.upserts,
    instancesUpserted: instDelta.upserts,
    instanceRemovals: instDelta.removals,
    instancesRemoved: instDelta.removals,
    leaseUpserts: leaseDelta.upserts,
    leasesUpserted: leaseDelta.upserts,
    leaseRemovals: leaseDelta.removals,
    leasesRemoved: leaseDelta.removals,
    workspaceUpserts: wsDelta.upserts,
    workspacesUpserted: wsDelta.upserts,
    workspaceRemovals: wsDelta.removals,
    attention: next.attention,
    retentionStats: next.retentionStats,
    counts: next.counts,
    changedTaskIds,
    changedInstanceIds,
    meta: {
      changedTasks: taskDelta.upserts.length + taskDelta.removals.length,
      changedLiveTasks: liveDelta.upserts.length + liveDelta.removals.length,
      changedInstances: instDelta.upserts.length + instDelta.removals.length,
      changedLeases: leaseDelta.upserts.length + leaseDelta.removals.length
    }
  };
}
function computeSnapshotDelta(prev, next) {
  if (!prev) {
    return { seq: next.seq, prevSeq: null, asOf: next.asOf, ...emptyDeltaLike(next) };
  }
  const taskDelta = diffById(prev.tasks ?? [], next.tasks ?? [], (t2) => t2.taskId);
  const liveDelta = diffById(prev.liveTasks ?? [], next.liveTasks ?? [], (t2) => t2.taskId);
  const instDelta = diffById(prev.instances ?? [], next.instances ?? [], (i3) => i3.instanceId);
  const leaseDelta = diffById(prev.leases ?? [], next.leases ?? [], leaseKey);
  const wsDelta = diffById(prev.workspaces ?? [], next.workspaces ?? [], (w3) => w3.workspaceId);
  return {
    seq: next.seq,
    prevSeq: prev.seq,
    asOf: next.asOf,
    ...assemble(next, prev.seq, taskDelta, liveDelta, instDelta, leaseDelta, wsDelta)
  };
}
var DeltaRingBuffer = class {
  #maxDeltas;
  #maxBytes;
  #deltas = [];
  #bytes = 0;
  #latestSeq = 0;
  constructor(maxDeltas = DELTA_RING_MAX_DELTAS, maxBytes = DELTA_RING_MAX_BYTES) {
    this.#maxDeltas = Math.max(1, Math.trunc(maxDeltas));
    this.#maxBytes = Math.max(1, Math.trunc(maxBytes));
  }
  get size() {
    return this.#deltas.length;
  }
  get bytes() {
    return this.#bytes;
  }
  get latestSeq() {
    return this.#latestSeq;
  }
  get floorSeq() {
    return this.#deltas[0]?.seq ?? this.#latestSeq + 1;
  }
  get oldestSeq() {
    return this.floorSeq;
  }
  push(delta) {
    const bytes = Buffer.byteLength(JSON.stringify(delta), "utf8");
    this.#latestSeq = Math.max(this.#latestSeq, delta.seq);
    if (bytes > this.#maxBytes) return;
    this.#deltas.push(delta);
    this.#bytes += bytes;
    while (this.#deltas.length > this.#maxDeltas || this.#bytes > this.#maxBytes) {
      const evicted = this.#deltas.shift();
      if (!evicted) break;
      this.#bytes -= Buffer.byteLength(JSON.stringify(evicted), "utf8");
    }
    if (this.#bytes < 0) this.#bytes = 0;
  }
  append(delta) {
    this.push(delta);
  }
  replay(lastEventId) {
    if (!Number.isFinite(lastEventId) || lastEventId < 0) return { resyncRequired: true, deltas: [] };
    if (lastEventId > this.#latestSeq) return { resyncRequired: true, deltas: [] };
    if (lastEventId === this.#latestSeq) return { resyncRequired: false, deltas: [] };
    const needed = lastEventId + 1;
    if (this.#deltas.length === 0) return { resyncRequired: true, deltas: [] };
    if ((this.#deltas[0]?.seq ?? Number.POSITIVE_INFINITY) > needed) {
      return { resyncRequired: true, deltas: [] };
    }
    const missed = this.#deltas.filter((d3) => d3.seq > lastEventId);
    for (let i3 = 0; i3 < missed.length; i3++) {
      if (missed[i3]?.seq !== needed + i3) return { resyncRequired: true, deltas: [] };
    }
    if (missed.length === 0 || missed[missed.length - 1]?.seq !== this.#latestSeq) {
      return { resyncRequired: true, deltas: [] };
    }
    return { resyncRequired: false, deltas: missed };
  }
  since(lastEventId) {
    return this.replay(lastEventId);
  }
  getSince(lastEventId) {
    return this.replay(lastEventId);
  }
  clear() {
    this.#deltas = [];
    this.#bytes = 0;
  }
  reset(latestSeq = 0) {
    this.clear();
    this.#latestSeq = Math.max(0, Math.trunc(latestSeq));
  }
};

// src/control-center/snapshot/watcher.ts
var WATCHER_MAX_CLIENTS = 8;
var WATCHER_DEBOUNCE_MS = 150;
var WATCHER_MAX_WAIT_MS = 500;
var WATCHER_SWEEP_MS = 2e3;
var WATCHER_HEARTBEAT_MS = 15e3;
var WATCHER_BACKPRESSURE_MS = 2e4;
var WATCHER_MAX_QUEUED_EVENTS = 300;
var WATCHER_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
function parseLastEventId(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const n2 = Number(value.trim());
    return Number.isFinite(n2) ? n2 : null;
  }
  if (Array.isArray(value) && value.length > 0) return parseLastEventId(value[0]);
  return null;
}
function stripVolatile(snapshot) {
  const { seq: _seq, asOf: _asOf, resync: _resync, ...rest } = snapshot;
  return rest;
}
function createSnapshotWatcher(opts) {
  if (!opts || typeof opts.dataDir !== "string" || !opts.dataDir.trim()) {
    throw new Error("dataDir is required");
  }
  if (typeof opts.buildFn !== "function") {
    throw new Error("buildFn is required");
  }
  const dataDir = opts.dataDir;
  const maxClients = Math.max(1, Math.trunc(opts.maxClients ?? WATCHER_MAX_CLIENTS));
  const debounceMs = Math.max(0, opts.debounceMs ?? WATCHER_DEBOUNCE_MS);
  const sweepMs = Math.max(1, opts.sweepMs ?? WATCHER_SWEEP_MS);
  const heartbeatMs = Math.max(1, opts.heartbeatMs ?? WATCHER_HEARTBEAT_MS);
  const backpressureMs = Math.max(1, opts.backpressureMs ?? WATCHER_BACKPRESSURE_MS);
  const now = opts.now ?? (() => Date.now());
  const ring = new DeltaRingBuffer();
  const clients = /* @__PURE__ */ new Set();
  const listeners = /* @__PURE__ */ new Set();
  const handles = [];
  let current = null;
  let currentJson = "";
  let seqCounter = 0;
  let closed = false;
  let debounceTimer = null;
  let maxWaitTimer = null;
  let sweepTimer = null;
  let heartbeatTimer = null;
  let refreshInFlight = null;
  let refreshQueued = false;
  const endResponse = (res) => {
    try {
      if (typeof res.destroy === "function") {
        res.destroy();
        return;
      }
    } catch {
    }
    try {
      res.end();
    } catch {
    }
  };
  const writeClient = (client, text) => {
    if (client.closed) return;
    if (client.queue.length > 0) {
      client.queue.push(text);
      client.queuedBytes += Buffer.byteLength(text, "utf8");
      maybeArmBackpressure(client);
      return;
    }
    let ok;
    try {
      ok = client.res.write(text);
    } catch {
      removeClient(client, true);
      return;
    }
    client.lastWriteAt = now();
    if (ok === false) {
      client.blockedSince = now();
      maybeArmBackpressure(client);
    }
  };
  function maybeArmBackpressure(client) {
    if (client.backpressureTimer || client.closed) return;
    client.backpressureTimer = setTimeout(() => {
      client.backpressureTimer = null;
      if (client.closed) return;
      if (client.queue.length > 0 || client.blockedSince !== null) {
        removeClient(client, true);
      }
    }, backpressureMs);
    if (typeof client.backpressureTimer.unref === "function") client.backpressureTimer.unref();
  }
  function flushClient(client) {
    if (client.closed) return;
    while (client.queue.length > 0) {
      const text = client.queue[0];
      let ok;
      try {
        ok = client.res.write(text);
      } catch {
        removeClient(client, true);
        return;
      }
      client.queue.shift();
      client.queuedBytes -= Buffer.byteLength(text, "utf8");
      if (client.queuedBytes < 0) client.queuedBytes = 0;
      client.lastWriteAt = now();
      if (ok === false) {
        client.blockedSince = now();
        maybeArmBackpressure(client);
        return;
      }
    }
    client.blockedSince = null;
    if (client.backpressureTimer) {
      clearTimeout(client.backpressureTimer);
      client.backpressureTimer = null;
    }
  }
  function removeClient(client, endIt) {
    if (client.closed) {
      clients.delete(client);
      return;
    }
    client.closed = true;
    if (client.backpressureTimer) clearTimeout(client.backpressureTimer);
    client.backpressureTimer = null;
    client.queue = [];
    client.queuedBytes = 0;
    clients.delete(client);
    if (endIt) endResponse(client.res);
    if (clients.size === 0) {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
  }
  const broadcast = (eventName, seq, payload) => {
    const data = JSON.stringify(payload);
    const text = seq !== null ? `event: ${eventName}
id: ${seq}
data: ${data}

` : `event: ${eventName}
data: ${data}

`;
    for (const client of [...clients]) {
      if (client.queue.length > WATCHER_MAX_QUEUED_EVENTS || client.queuedBytes > WATCHER_MAX_QUEUED_BYTES) {
        writeClient(client, text);
      } else {
        writeClient(client, text);
      }
    }
  };
  const ensureTimers = () => {
    if (!sweepTimer && clients.size > 0) {
      sweepTimer = setInterval(() => {
        void refresh();
      }, sweepMs);
      if (typeof sweepTimer.unref === "function") sweepTimer.unref();
    }
    if (!heartbeatTimer && clients.size > 0) {
      heartbeatTimer = setInterval(() => {
        const t2 = now();
        void t2;
        for (const client of [...clients]) writeClient(client, ": ping\n\n");
      }, heartbeatMs);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
    }
  };
  async function refreshOnce() {
    if (closed) return current;
    let built;
    try {
      built = await opts.buildFn();
    } catch {
      return current;
    }
    if (!built || typeof built !== "object") return current;
    if (!current) {
      seqCounter = Math.max(seqCounter, built.seq && built.seq > 0 ? built.seq : seqCounter + 1);
      current = { ...built, seq: seqCounter };
      currentJson = JSON.stringify(stripVolatile(current));
      ring.reset(seqCounter);
      return current;
    }
    const nextVolatile = JSON.stringify(stripVolatile(built));
    if (nextVolatile === currentJson) return current;
    const prev = current;
    const prevSeq = prev.seq;
    seqCounter = Math.max(seqCounter, prevSeq) + 1;
    if (built.seq > seqCounter) seqCounter = built.seq;
    const next = { ...built, seq: seqCounter };
    current = next;
    currentJson = nextVolatile;
    const delta = computeSnapshotDelta(prev, next);
    const emitted = { ...delta, seq: seqCounter, prevSeq };
    ring.push(emitted);
    broadcast("delta", emitted.seq, emitted);
    for (const listener of [...listeners]) {
      try {
        listener({ seq: emitted.seq, delta: emitted });
      } catch {
      }
    }
    return current;
  }
  async function refresh() {
    if (closed) return current;
    if (refreshInFlight) {
      refreshQueued = true;
      return refreshInFlight;
    }
    const run = (async () => {
      let result = await refreshOnce();
      if (refreshQueued && !closed) {
        refreshQueued = false;
        result = await refreshOnce();
      }
      return result;
    })();
    refreshInFlight = run;
    try {
      return await run;
    } finally {
      if (refreshInFlight === run) refreshInFlight = null;
    }
  }
  const scheduleRefresh = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      void refresh();
    }, debounceMs);
    if (typeof debounceTimer.unref === "function") debounceTimer.unref();
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        void refresh();
      }, WATCHER_MAX_WAIT_MS);
      if (typeof maxWaitTimer.unref === "function") maxWaitTimer.unref();
    }
  };
  const onFsEvent = (_eventType, filename) => {
    if (closed) return;
    const name = filename ? String(filename) : "";
    if (name.includes(".tmp.") || name.endsWith(".lock")) return;
    scheduleRefresh();
  };
  for (const dir of [path18.join(dataDir, "runs"), path18.join(dataDir, "locks")]) {
    try {
      const handle = fs18.watch(dir, { persistent: false }, onFsEvent);
      handle.on("error", () => {
      });
      handles.push(handle);
    } catch {
    }
  }
  const setSseHeaders = (res) => {
    try {
      res.statusCode = 200;
    } catch {
    }
    const headers = [
      ["Content-Type", "text/event-stream; charset=utf-8"],
      ["Cache-Control", "no-store"],
      ["Connection", "keep-alive"],
      ["X-Accel-Buffering", "no"]
    ];
    for (const [key, value] of headers) {
      try {
        if (typeof res.setHeader === "function") res.setHeader(key, value);
      } catch {
      }
    }
    try {
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }
    } catch {
    }
  };
  const handleConnection = async (res, o3 = {}) => {
    if (closed) return false;
    if (clients.size >= maxClients) return false;
    if (!current) await refresh();
    if (closed || clients.size >= maxClients) return false;
    setSseHeaders(res);
    const client = {
      res,
      queue: [],
      queuedBytes: 0,
      lastWriteAt: now(),
      blockedSince: null,
      backpressureTimer: null,
      closed: false
    };
    clients.add(client);
    const onClose = () => removeClient(client, false);
    try {
      if (typeof res.on === "function") {
        res.on("close", onClose);
        res.on("error", onClose);
      }
    } catch {
    }
    ensureTimers();
    writeClient(client, "retry: 2000\n\n");
    const lastEventId = parseLastEventId(o3.lastEventId ?? null);
    const snapshot = current;
    if (lastEventId !== null) {
      const replay = ring.replay(lastEventId);
      if (!replay.resyncRequired) {
        for (const delta of replay.deltas) {
          writeClient(client, `event: delta
id: ${delta.seq}
data: ${JSON.stringify(delta)}

`);
        }
      } else {
        writeClient(client, `event: snapshot
id: ${snapshot.seq}
data: ${JSON.stringify({ ...snapshot, resync: true })}

`);
      }
    } else {
      writeClient(client, `event: snapshot
id: ${snapshot.seq}
data: ${JSON.stringify(snapshot)}

`);
    }
    if (typeof res.on === "function") {
      try {
        res.on("drain", () => flushClient(client));
      } catch {
      }
    }
    return true;
  };
  const handleSseRequest = async (req, res) => {
    const header = req?.headers?.["last-event-id"];
    return handleConnection(res, { lastEventId: parseLastEventId(header) });
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    const seq = current?.seq ?? seqCounter;
    try {
      broadcast("shutdown", seq, { seq, asOf: now(), shutdown: true });
    } catch {
    }
    if (debounceTimer) clearTimeout(debounceTimer);
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    debounceTimer = null;
    maxWaitTimer = null;
    if (sweepTimer) clearInterval(sweepTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    sweepTimer = null;
    heartbeatTimer = null;
    for (const handle of handles.splice(0)) {
      try {
        handle.close();
      } catch {
      }
    }
    for (const client of [...clients]) removeClient(client, true);
    listeners.clear();
    ring.clear();
  };
  const connect = async (a3, b2) => a3 && typeof a3 === "object" && "headers" in a3 ? handleSseRequest(a3, b2) : handleConnection(a3, b2 ?? {});
  return {
    handleSseRequest,
    handleRequest: handleSseRequest,
    connect,
    handleConnection,
    addClient: handleConnection,
    clientCount: () => clients.size,
    getClientCount: () => clients.size,
    refresh,
    rebuild: refresh,
    getSnapshot: () => current,
    currentSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close,
    stop: close,
    isClosed: () => closed
  };
}

// src/control-center/main.ts
var ControlCenterAlreadyRunningError = class extends Error {
  code = "control_center_already_running";
  url;
  dataDir;
  pid;
  constructor(dataDir, url, pid) {
    super("Control Center is already running for this data directory");
    this.name = "ControlCenterAlreadyRunningError";
    this.url = url;
    this.dataDir = dataDir;
    this.pid = pid;
  }
};
var LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];
function assertLoopbackHost(host) {
  const normalized = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.includes(normalized)) return normalized === "localhost" ? "localhost" : host.trim();
  throw new Error(
    `Invalid --host value: ${host} (only loopback hosts are supported: ${LOOPBACK_HOSTS.join(", ")}; use ssh -L forwarding or --socket for remote access)`
  );
}
function parsePort2(raw) {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid --port value: ${raw}`);
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port value: ${raw}`);
  return port;
}
function parseControlCenterArgs(argv) {
  const out = { workspaces: [], port: 0, host: "127.0.0.1", idleTimeoutSec: 1800, allowHosts: [], noOpen: false, help: false, jsonReady: false };
  const take = (flag, inline, i3) => {
    if (inline !== void 0) return [inline, i3];
    const next = argv[i3 + 1];
    if (next === void 0 || next.startsWith("--")) throw new Error(`Flag ${flag} requires a value`);
    return [next, i3 + 1];
  };
  for (let i3 = 0; i3 < argv.length; i3++) {
    const arg = argv[i3];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? void 0 : arg.slice(eq + 1);
    let v3;
    let ni;
    switch (flag) {
      case "--help":
      case "-h":
        out.help = true;
        break;
      case "--no-open":
        out.noOpen = true;
        break;
      case "--json-ready":
        out.jsonReady = true;
        break;
      case "--data-dir":
        [v3, ni] = take(flag, inline, i3);
        out.dataDir = v3;
        i3 = ni;
        break;
      case "--workspace":
        [v3, ni] = take(flag, inline, i3);
        out.workspaces.push(v3);
        i3 = ni;
        break;
      case "--port":
        [v3, ni] = take(flag, inline, i3);
        out.port = parsePort2(v3);
        i3 = ni;
        break;
      case "--socket":
        [v3, ni] = take(flag, inline, i3);
        out.socketPath = v3;
        i3 = ni;
        break;
      case "--idle-timeout": {
        [v3, ni] = take(flag, inline, i3);
        i3 = ni;
        const sec = Number(v3);
        if (!Number.isFinite(sec) || sec < 0) throw new Error(`Invalid --idle-timeout value: ${v3}`);
        out.idleTimeoutSec = sec;
        break;
      }
      case "--allow-host":
        [v3, ni] = take(flag, inline, i3);
        out.allowHosts.push(v3);
        i3 = ni;
        break;
      case "--host":
        [v3, ni] = take(flag, inline, i3);
        out.host = assertLoopbackHost(v3);
        i3 = ni;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return out;
}
var parseArgs2 = parseControlCenterArgs;
function formatControlCenterHelp(version = PLUGIN_VERSION) {
  return [
    `agy-opencode-maestro Control Center v${version}`,
    "",
    "Usage: aom-control-center [options]",
    "",
    "Options:",
    "  --data-dir <path>       Maestro data directory (runs/, locks/, config.json)",
    "  --workspace <path>      Authorized workspace root (repeatable; default: workspaces found in the data directory)",
    "  --port <num>            Loopback TCP port (default 0 = ephemeral)",
    "  --host <host>           Loopback bind host (127.0.0.1, localhost, or ::1; default 127.0.0.1; use ssh -L or --socket for remote access)",
    "  --socket <path>         Unix socket path instead of TCP (0600)",
    "  --idle-timeout <sec>    Seconds of inactivity before shutdown (default 1800; 0 disables)",
    "  --allow-host <host>     Extra allowed Host header value (repeatable)",
    "  --no-open               Accepted for compatibility; Control Center never opens a browser automatically (open the printed URL)",
    "  --json-ready            Print a single JSON ready line (url/port/pid/bootstrap) instead of the text banner",
    "  --help, -h              Show this help and exit",
    ""
  ].join("\n");
}
var controlCenterHelp = formatControlCenterHelp;
function hasMarker(dir) {
  try {
    return fs19.existsSync(path19.join(dir, "runs", "index.json")) || fs19.existsSync(path19.join(dir, "config.json"));
  } catch {
    return false;
  }
}
function ensurePrivateDataDir(dir) {
  const existed = fs19.existsSync(dir);
  fs19.mkdirSync(dir, { recursive: true, mode: 448 });
  if (!existed && process.platform !== "win32") {
    try {
      fs19.chmodSync(dir, 448);
    } catch {
    }
  }
}
function resolveDataDir(opts = {}) {
  const o3 = typeof opts === "string" ? { explicit: opts } : opts;
  const env = o3.env ?? process.env;
  const explicit = o3.explicit ?? o3.dataDir ?? o3.cliDataDir;
  if (explicit?.trim()) return path19.resolve(explicit.trim());
  const envDir = env.AOM_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim();
  if (envDir) return path19.resolve(envDir);
  const home = o3.homeDir ?? o3.home ?? (env !== process.env && env.HOME?.trim() ? env.HOME.trim() : os3.homedir());
  const geminiDir = path19.join(home, ".gemini", "antigravity-cli", "plugin_data", "agy-opencode-maestro");
  if (hasMarker(geminiDir)) return geminiDir;
  const configDir = path19.join(home, ".config", "agy-opencode-maestro");
  if (hasMarker(configDir)) return configDir;
  const xdgDir = path19.join(env.XDG_DATA_HOME?.trim() || path19.join(home, ".local", "share"), "agy-opencode-maestro");
  if (hasMarker(xdgDir)) return xdgDir;
  const cwd = o3.cwd ?? process.cwd();
  if (hasMarker(cwd)) return path19.resolve(cwd);
  return geminiDir;
}
var resolveControlCenterDataDir = resolveDataDir;
var discoverDataDir = resolveDataDir;
function readJsonFile(p3) {
  try {
    const v3 = JSON.parse(fs19.readFileSync(p3, "utf8"));
    return v3 && typeof v3 === "object" ? v3 : null;
  } catch {
    return null;
  }
}
function createDerivedAuthorizer(getRecords) {
  const roots = () => {
    const out = [];
    for (const rec of getRecords()) {
      const c3 = typeof rec?.cwd === "string" && rec.cwd ? rec.cwd : typeof rec?.lockRoot === "string" ? rec.lockRoot : null;
      if (c3 && !out.includes(c3)) out.push(c3);
    }
    return out;
  };
  const idForPath = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return null;
    try {
      for (const root of roots()) if (isPathInsideDir(candidate, root)) return buildWorkspaceId(resolveCanonicalPath(root));
      return buildWorkspaceId(resolveCanonicalPath(candidate));
    } catch {
      return null;
    }
  };
  return {
    workspaceIdForPath: idForPath,
    workspaceIdForCwd: idForPath,
    workspaceIds: () => roots().map((r2) => buildWorkspaceId(resolveCanonicalPath(r2))),
    listWorkspaces: () => roots().map((r2) => ({ workspaceId: buildWorkspaceId(resolveCanonicalPath(r2)) })),
    rootForWorkspaceId: (id) => roots().map((r2) => resolveCanonicalPath(r2)).find((r2) => buildWorkspaceId(r2) === id) ?? null,
    isAuthorized: (c3) => idForPath(c3) !== null,
    verifyRecordCwd: (record) => {
      const c3 = typeof record.cwd === "string" && record.cwd ? record.cwd : typeof record.lockRoot === "string" ? record.lockRoot : null;
      if (!c3) throw new ApiError("forbidden_workspace", "Record has no workspace cwd");
      const workspaceId = idForPath(c3);
      if (!workspaceId) throw new ApiError("forbidden_workspace", "Workspace is not authorized");
      return { workspaceId, cwd: resolveCanonicalPath(c3) };
    }
  };
}
function formatStartupBanner(info) {
  const lines = [`agy-opencode-maestro Control Center v${info.version ?? PLUGIN_VERSION}`];
  if (info.socketPath) {
    lines.push(`Control Center listening on unix socket ${info.socketPath}`, `Remote access: ssh -L 8383:${info.socketPath} <host>`);
  } else if (info.url && info.port !== null) {
    lines.push(`Control Center listening on ${info.url}`, `Remote access: ssh -L ${info.port}:127.0.0.1:${info.port} <host>`);
  }
  if (info.bootstrapCode) {
    lines.push(`One-time bootstrap code: ${info.bootstrapCode}`);
    if (info.url) lines.push(`Open: ${info.url}#bootstrap=${info.bootstrapCode}`);
  }
  return `${lines.join("\n")}
`;
}
async function startControlCenter(opts = {}) {
  const env = opts.env ?? process.env;
  const cli = opts.argv ? parseControlCenterArgs(opts.argv) : null;
  if (cli?.help) throw new Error("help requested");
  const cwd = opts.cwd ?? process.cwd();
  const dataDir = path19.resolve(opts.dataDir ?? cli?.dataDir ?? resolveDataDir({ env, homeDir: opts.homeDir, cwd }));
  const explicitRoots = [
    ...Array.isArray(opts.workspace) ? opts.workspace : opts.workspace ? [opts.workspace] : [],
    ...opts.workspaces ?? [],
    ...opts.workspaceRoots ?? [],
    ...opts.workspacePaths ?? [],
    ...cli?.workspaces ?? []
  ].filter((w3) => typeof w3 === "string" && w3.trim().length > 0);
  const allowHosts = [
    ...Array.isArray(opts.allowHost) ? opts.allowHost : opts.allowHost ? [opts.allowHost] : [],
    ...opts.allowHosts ?? [],
    ...cli?.allowHosts ?? []
  ];
  const port = opts.port ?? cli?.port ?? 0;
  const socketPath = opts.socketPath ?? opts.socket ?? cli?.socketPath;
  const idleTimeoutMs = opts.idleTimeoutMs !== void 0 ? Math.max(0, Math.trunc(opts.idleTimeoutMs)) : opts.idleTimeoutSec !== void 0 ? Math.max(0, Math.round(opts.idleTimeoutSec * 1e3)) : opts.idleTimeout !== void 0 ? Math.max(0, Math.round(opts.idleTimeout * 1e3)) : Math.max(0, Math.round((cli?.idleTimeoutSec ?? 1800) * 1e3));
  const version = opts.version ?? PLUGIN_VERSION;
  const protocolVersion = opts.protocolVersion ?? "1";
  const writeOut = opts.stdoutWrite ?? (opts.stdout ? (t2) => {
    opts.stdout?.write(t2);
  } : (t2) => {
    process.stdout.write(t2);
  });
  const resolvedHost = assertLoopbackHost(opts.host ?? cli?.host ?? "127.0.0.1");
  ensurePrivateDataDir(dataDir);
  const lockPath = path19.join(dataDir, "control-center.lock");
  const discoveryPath = path19.join(dataDir, "control-center.json");
  const existingPid = (() => {
    const v3 = readJsonFile(lockPath)?.pid;
    return typeof v3 === "number" && Number.isInteger(v3) ? v3 : null;
  })();
  if (existingPid !== null && existingPid > 0 && isOwnerProcessAlive(existingPid)) {
    const url = readJsonFile(discoveryPath)?.url;
    throw new ControlCenterAlreadyRunningError(dataDir, typeof url === "string" ? url : null, existingPid);
  }
  let lock;
  try {
    lock = acquireIndexLock(lockPath);
  } catch {
    const disc = readJsonFile(discoveryPath);
    const pid = readJsonFile(lockPath)?.pid;
    throw new ControlCenterAlreadyRunningError(dataDir, typeof disc?.url === "string" ? disc.url : null, typeof pid === "number" ? pid : null);
  }
  const indexReader = opts.indexReader ?? createIndexReader(dataDir);
  const getRecords = () => {
    try {
      const r2 = indexReader;
      const res = typeof r2.readRecords === "function" ? r2.readRecords() : typeof r2.read === "function" ? r2.read() : [];
      return Array.isArray(res) ? res : res && Array.isArray(res.records) ? res.records : [];
    } catch {
      return [];
    }
  };
  const providedAuthorizer = opts.authorizer ?? opts.workspaceAuthorizer;
  const snapshotAuthorizer = providedAuthorizer ?? (explicitRoots.length > 0 ? new WorkspaceAuthorizer(explicitRoots) : createDerivedAuthorizer(getRecords));
  const routerAuthorizer = providedAuthorizer ?? (explicitRoots.length > 0 ? snapshotAuthorizer : void 0);
  const safeLeases = () => {
    try {
      return readActiveLeases(dataDir);
    } catch {
      return [];
    }
  };
  const buildFn = typeof opts.buildSnapshot === "function" ? opts.buildSnapshot : typeof opts.getSnapshot === "function" ? opts.getSnapshot : () => buildSnapshot({ dataDir, authorizer: snapshotAuthorizer, leases: safeLeases(), explicitWorkspace: explicitRoots.length > 0 || providedAuthorizer != null });
  const watcher = opts.watcher ?? createSnapshotWatcher({ dataDir, buildFn, ...opts.maxSseClients ? { maxClients: opts.maxSseClients } : {} });
  const nativeResolver = opts.nativeResolver ?? opts.nativeSessionResolver ?? new NativeSessionResolver({ dataDir, env });
  const configReader = opts.configReader ?? opts.doctorReader ?? opts.configDoctorReader ?? createConfigAndDoctorReader({ dataDir, resolver: opts.doctorResolver ?? nativeResolver });
  const routerDeps = {
    ...opts,
    dataDir,
    watcher,
    snapshotWatcher: watcher,
    authorizer: routerAuthorizer,
    nativeResolver,
    nativeSessionResolver: nativeResolver,
    configReader,
    doctorReader: configReader,
    indexReader,
    buildSnapshot: buildFn,
    version,
    protocolVersion
  };
  if (explicitRoots.length > 0) routerDeps.workspaceRoots = explicitRoots;
  const router = createControlCenterRouter(routerDeps);
  const serverHandle = createControlCenterServer({
    ...opts.auth ? { auth: opts.auth } : {},
    ...opts.authOptions ? { authOptions: opts.authOptions } : {},
    issueBootstrapOnCreate: opts.issueBootstrapOnCreate ?? true,
    handleApi: router,
    assets: opts.assets ?? loadControlCenterAssets({ dir: path19.dirname(fileURLToPath2(import.meta.url)) }),
    ...opts.indexHtml ? { indexHtml: opts.indexHtml } : {},
    allowHosts,
    host: resolvedHost,
    port,
    ...socketPath ? { socketPath: path19.resolve(socketPath) } : {},
    idleTimeoutMs: 0,
    version,
    protocolVersion,
    ...opts.instanceId ? { instanceId: opts.instanceId } : {},
    ...opts.now ? { now: opts.now } : {}
  });
  let idleTimer = null;
  let closePromise = null;
  let signalHandler = null;
  const startedAt = new Date((opts.now ?? Date.now)()).toISOString();
  async function doClose() {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = null;
    if (signalHandler) {
      process.off("SIGINT", signalHandler);
      process.off("SIGTERM", signalHandler);
      signalHandler = null;
    }
    try {
      await watcher.close();
    } catch {
    }
    try {
      await serverHandle.close();
    } catch {
    }
    try {
      const d3 = readJsonFile(discoveryPath);
      if (!d3 || d3.pid === process.pid) fs19.unlinkSync(discoveryPath);
    } catch {
    }
    try {
      releaseIndexLock(lock);
    } catch {
    }
  }
  const handle = {
    serverHandle,
    server: serverHandle.server,
    auth: serverHandle.auth,
    bootstrapCode: serverHandle.bootstrapCode,
    url: null,
    port: null,
    socketPath: socketPath ? path19.resolve(socketPath) : null,
    dataDir,
    workspaceRoots: explicitRoots,
    workspaces: explicitRoots,
    version,
    protocolVersion,
    instanceId: serverHandle.instanceId,
    watcher,
    router,
    lockPath,
    discoveryPath,
    startedAt,
    close: () => closePromise ?? (closePromise = doClose()),
    touchActivity: () => serverHandle.touchActivity(),
    lastActivityAt: () => serverHandle.lastActivityAt()
  };
  try {
    const listened = await serverHandle.listen();
    handle.url = listened.url;
    handle.port = listened.port;
    handle.socketPath = listened.socketPath;
    writeFileAtomic(discoveryPath, `${JSON.stringify({
      pid: process.pid,
      url: listened.url,
      ...listened.socketPath ? { socketPath: listened.socketPath } : {},
      ...listened.port !== null ? { port: listened.port } : {},
      instanceId: serverHandle.instanceId,
      startedAt,
      version,
      protocolVersion,
      ...CURRENT_PROCESS_START_TIME ? { pidStartTime: CURRENT_PROCESS_START_TIME } : {}
    }, null, 2)}
`, { fileMode: 384 });
  } catch (err) {
    await handle.close().catch(() => void 0);
    throw err;
  }
  if (opts.installSignalHandlers === true) {
    signalHandler = () => {
      void handle.close();
    };
    process.on("SIGINT", signalHandler);
    process.on("SIGTERM", signalHandler);
  }
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      try {
        if (typeof watcher.clientCount === "function" && watcher.clientCount() > 0) {
          serverHandle.touchActivity();
          return;
        }
      } catch {
      }
      if ((opts.now ?? Date.now)() - serverHandle.lastActivityAt() >= idleTimeoutMs) void handle.close();
    }, Math.min(1e3, Math.max(25, Math.trunc(idleTimeoutMs / 4))));
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }
  if (opts.printStartup !== false && opts.quiet !== true) {
    if (opts.jsonReady === true || cli?.jsonReady === true) {
      const sshCommand = handle.socketPath ? `ssh -L 8383:${handle.socketPath} <host>` : handle.port !== null ? `ssh -L ${handle.port}:127.0.0.1:${handle.port} <host>` : null;
      writeOut(`${JSON.stringify({
        ready: true,
        url: handle.url,
        port: handle.port,
        pid: process.pid,
        bootstrapCode: handle.bootstrapCode,
        bootstrapUrl: handle.bootstrapCode && handle.url ? `${handle.url}#bootstrap=${handle.bootstrapCode}` : null,
        ttlSec: 300,
        sshCommand
      })}
`);
    } else {
      writeOut(formatStartupBanner({ url: handle.url, socketPath: handle.socketPath, port: handle.port, bootstrapCode: handle.bootstrapCode, version }));
    }
  }
  return handle;
}
async function main(argv = process.argv.slice(2), runtime = {}) {
  const writeOut = (t2) => {
    (runtime.stdout ?? process.stdout).write(t2);
  };
  const writeErr = (t2) => {
    (runtime.stderr ?? process.stderr).write(t2);
  };
  let cli;
  try {
    cli = parseControlCenterArgs(argv);
  } catch (err) {
    writeErr(`${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
  if (cli.help) {
    writeOut(formatControlCenterHelp());
    return 0;
  }
  try {
    await startControlCenter({
      dataDir: cli.dataDir,
      workspace: cli.workspaces.length > 0 ? cli.workspaces : void 0,
      port: cli.port,
      socketPath: cli.socketPath,
      host: cli.host,
      idleTimeoutSec: cli.idleTimeoutSec,
      allowHosts: cli.allowHosts,
      noOpen: cli.noOpen,
      jsonReady: cli.jsonReady,
      env: runtime.env ?? process.env,
      homeDir: runtime.homeDir,
      cwd: runtime.cwd ?? process.cwd(),
      stdout: runtime.stdout,
      installSignalHandlers: true
    });
    return 0;
  } catch (err) {
    if (err instanceof ControlCenterAlreadyRunningError) {
      writeOut(err.url ? `Control Center already running at ${err.url}
` : "Control Center is already running for this data directory\n");
      return 0;
    }
    writeErr(`${err instanceof Error ? err.message : String(err)}
`);
    return 1;
  }
}
var entryPath = process.argv[1] ? path19.resolve(process.argv[1]) : "";
var isMain = entryPath.length > 0 && path19.resolve(entryPath) === path19.resolve(fileURLToPath2(import.meta.url));
if (isMain) void (async () => {
  const code = await main();
  if (code !== 0) process.exit(code);
})();
var main_default = startControlCenter;
export {
  ControlCenterAlreadyRunningError,
  LOOPBACK_HOSTS,
  assertLoopbackHost,
  controlCenterHelp,
  main_default as default,
  discoverDataDir,
  formatControlCenterHelp,
  formatStartupBanner,
  isMain,
  main,
  parseArgs2 as parseArgs,
  parseControlCenterArgs,
  resolveControlCenterDataDir,
  resolveDataDir,
  startControlCenter
};
