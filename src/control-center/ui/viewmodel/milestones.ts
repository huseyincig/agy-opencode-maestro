// Pure completion-milestone projections (zero DOM, Node-safe). Truthful to
// role capabilities, worktree presence, file edits and recorded evidence.
import type { SnapshotTaskSummary, VerificationSnapshot } from "../../snapshot/types.js";

export interface MilestoneView {
  key: "execution" | "verification" | "integration" | "acceptance";
  label: string;
  state: string;
  detail: string;
  observed: boolean;
}

export const SHELL_CAPABLE_ROLES = new Set(["coder", "designer"]);
export const WRITE_ROLES = new Set(["coder", "designer", "writer"]);

function commandCount(verification: VerificationSnapshot | null | undefined): number {
  return Array.isArray(verification?.commands) ? verification.commands.length : 0;
}

export function buildVerificationMilestone(
  verification: VerificationSnapshot | null | undefined,
  baseRole?: string,
): MilestoneView {
  const ok = verification?.ok ?? null;
  if (ok === true) {
    const count = commandCount(verification);
    return {
      key: "verification",
      label: "Verification: verified",
      state: "verified",
      detail: `Verified${count > 0 ? `: ${count} cmd(s) exit 0` : ""}`,
      observed: true,
    };
  }
  if (ok === false) {
    return {
      key: "verification",
      label: "Verification: failed",
      state: "failed",
      detail: "Verification failed",
      observed: true,
    };
  }
  if (typeof baseRole === "string" && baseRole.length > 0) {
    if (SHELL_CAPABLE_ROLES.has(baseRole)) {
      if (verification != null && ok === null && commandCount(verification) > 0) {
        return {
          key: "verification",
          label: "Verification: Incomplete",
          state: "incomplete",
          detail: "Commands recorded without exit status",
          observed: true,
        };
      }
      return {
        key: "verification",
        label: "Verification: Not run",
        state: "not_run",
        detail: "No verification checks run",
        observed: false,
      };
    }
    return {
      key: "verification",
      label: "Verification: N/A (no shell)",
      state: "not_applicable",
      detail: "Not applicable — no shell tools",
      observed: false,
    };
  }
  return {
    key: "verification",
    label: "Verification: Not recorded",
    state: "unknown",
    detail: "No tool verification evidence",
    observed: false,
  };
}

export interface IntegrationMilestoneInput {
  integrationState: string | null | undefined;
  hasWorktree: boolean;
  baseRole: string;
  filesChangedCount: number;
}

export function buildIntegrationMilestone(opts: IntegrationMilestoneInput): MilestoneView {
  const state = typeof opts.integrationState === "string" ? opts.integrationState.trim() : "";
  if (state.length > 0 && state.toLowerCase() !== "unknown") {
    return {
      key: "integration",
      label: `Integration: ${state}`,
      state,
      detail: state,
      observed: true,
    };
  }
  if (opts.hasWorktree === true) {
    return {
      key: "integration",
      label: "Integration: unknown",
      state: "unknown",
      detail: "Worktree integration state unknown",
      observed: false,
    };
  }
  if (WRITE_ROLES.has(opts.baseRole) && opts.filesChangedCount > 0) {
    return {
      key: "integration",
      label: "Integration: Direct (working tree)",
      state: "direct",
      detail: "Direct working-tree edits (no worktree)",
      observed: true,
    };
  }
  return {
    key: "integration",
    label: "Integration: N/A (read-only)",
    state: "not_applicable",
    detail: "Not applicable — no worktree or file edits",
    observed: false,
  };
}

export function buildMilestones(task: SnapshotTaskSummary): MilestoneView[] {
  const integrationState = task.integrationState ?? task.worktreeStatus?.integrationState ?? null;
  const hasWorktree = task.hasWorktree === true || Boolean(integrationState);
  const filesChangedCount = typeof task.filesChangedCount === "number" && Number.isFinite(task.filesChangedCount)
    ? Math.max(0, Math.trunc(task.filesChangedCount))
    : (task.filesChanged?.length ?? 0);
  return [
    {
      key: "execution",
      label: `Execution: ${task.status}`,
      state: String(task.status),
      detail: String(task.status),
      observed: true,
    },
    buildVerificationMilestone(task.verification, task.baseRole),
    buildIntegrationMilestone({
      integrationState,
      hasWorktree,
      baseRole: task.baseRole,
      filesChangedCount,
    }),
    {
      key: "acceptance",
      label: "Acceptance: Unobservable",
      state: "unobservable",
      detail: "Acceptance: Unobservable — human only",
      observed: false,
    },
  ];
}
