import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { getProcessGroupId, isOpencodeServeArgv, isProcessGroupAlive, readProcessArgv } from "./process-helpers.js";

export function isPidRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readLinuxStartIdentity(pid: number): string | null {
  const statPath = `/proc/${pid}/stat`;
  if (!fs.existsSync(statPath)) return null;
  const raw = fs.readFileSync(statPath, "utf8");
  const rparen = raw.lastIndexOf(")");
  if (rparen === -1) return null;
  const fields = raw.slice(rparen + 2).trim().split(/\s+/);
  // Field 22 in /proc/[pid]/stat is starttime (index 19 after comm/state split).
  const startTicks = fields[19];
  return startTicks ? `linux:${startTicks}` : null;
}

function readBsdStartIdentity(pid: number): string | null {
  const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return out ? `bsd:${out}` : null;
}

/**
 * D039: Read an OS-specific process start identity (boot-relative starttime on Linux, lstart on macOS/BSD)
 * so recycled PIDs are never mistaken for a previously owned OpenCode daemon.
 */
export function getProcessStartIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === "linux") return readLinuxStartIdentity(pid);
    if (process.platform === "darwin" || process.platform === "freebsd") return readBsdStartIdentity(pid);
  } catch {
    return null;
  }
  return null;
}

/**
 * M17 + D039 + F71: Verify that a PID genuinely belongs to an OpenCode `serve` daemon.
 * Matches the executable identity and the exact `serve` argument token (not loose substrings),
 * and requires the recorded start identity when one is supplied.
 */
export function verifyOpencodeServeProcess(pid: number, expectedStartId?: string): boolean {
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

function ownsProcessGroup(child: ChildProcess): boolean {
  const pid = child.pid;
  if (!pid || process.platform === "win32") return false;
  const pgid = getProcessGroupId(pid);
  if (pgid !== null) return pgid === pid;
  // Child may already have exited (F70): a surviving group keyed by its PID
  // can only exist if this PID was the group leader.
  return isProcessGroupAlive(pid);
}

function signalPid(pid: number, sig: NodeJS.Signals, ownsGroup: boolean): void {
  if (ownsGroup) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // fall through to direct PID signal
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // ignore
  }
}

function signalProcessTree(child: ChildProcess, sig: NodeJS.Signals, ownsGroup: boolean): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32" && sig === "SIGKILL") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 3000 });
      return;
    } catch {
      // fall through to direct kill
    }
  }
  signalPid(pid, sig, ownsGroup);
}

function ownedTreeAlive(child: ChildProcess, ownsGroup: boolean): boolean {
  const pid = child.pid;
  if (!pid) return false;
  if (isPidRunning(pid)) return true;
  return ownsGroup && isProcessGroupAlive(pid);
}

function waitForExitCheck(alive: () => boolean, timeoutMs: number): Promise<boolean> {
  if (!alive()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (!alive()) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 25);
    };
    setTimeout(tick, 25);
  });
}

/**
 * D038 + F70: Escalate SIGTERM -> SIGKILL on an owned process tree and confirm that
 * both the direct child AND its owned process group have exited before reporting success.
 */
export async function terminateOwnedProcess(
  child: ChildProcess,
  opts: { termTimeoutMs?: number; killTimeoutMs?: number } = {},
): Promise<{ exited: boolean }> {
  const ownsGroup = ownsProcessGroup(child);
  const alive = () => ownedTreeAlive(child, ownsGroup);
  if (!alive()) return { exited: true };
  const termTimeoutMs = Math.max(100, opts.termTimeoutMs ?? 1500);
  const killTimeoutMs = Math.max(100, opts.killTimeoutMs ?? 1000);

  signalProcessTree(child, "SIGTERM", ownsGroup);
  if (await waitForExitCheck(alive, termTimeoutMs)) return { exited: true };

  signalProcessTree(child, "SIGKILL", ownsGroup);
  return { exited: await waitForExitCheck(alive, killTimeoutMs) };
}

/**
 * F12: Terminate a verified orphan daemon PID (and its owned group) before daemon
 * ownership state is deleted. Returns false when termination cannot be confirmed.
 */
export async function terminateOwnedPid(
  pid: number,
  opts: { termTimeoutMs?: number; killTimeoutMs?: number } = {},
): Promise<{ exited: boolean }> {
  if (!Number.isInteger(pid) || pid <= 1) return { exited: false };
  const ownsGroup =
    process.platform !== "win32" && (getProcessGroupId(pid) === pid || isProcessGroupAlive(pid));
  const alive = () => isPidRunning(pid) || (ownsGroup && isProcessGroupAlive(pid));
  if (!alive()) return { exited: true };
  const termTimeoutMs = Math.max(100, opts.termTimeoutMs ?? 1500);
  const killTimeoutMs = Math.max(100, opts.killTimeoutMs ?? 1000);

  signalPid(pid, "SIGTERM", ownsGroup);
  if (await waitForExitCheck(alive, termTimeoutMs)) return { exited: true };

  signalPid(pid, "SIGKILL", ownsGroup);
  return { exited: await waitForExitCheck(alive, killTimeoutMs) };
}
