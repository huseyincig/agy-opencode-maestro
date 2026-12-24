import type { ManagedTask } from "./types.js";

/**
 * New tasks always record an explicit requestedSkills array (possibly empty) so
 * resume can distinguish them from legacy records that never persisted the field.
 */
export function ensureRequestedSkillsTracked(managed: ManagedTask): void {
  if (managed.requestedSkills !== undefined) return;
  if (managed.hydratedFromDisk === true || managed.legacySkillsUntracked === true) return;
  managed.requestedSkills = [];
}
