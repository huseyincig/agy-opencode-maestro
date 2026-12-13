// Normalizes GET /api/tasks/:id into the flat shape the Task Detail screen
// renders. The endpoint nests the persisted summary under `task` (mirrored in
// `summary`/`persisted`) and adds `lineage`, `attempts`, `tokens`,
// `tokenPresence`, `verification` and `sessionId` at the top level. A flat
// payload (older shape / fixtures) is accepted unchanged.
import type { DetailTask } from "./detail-types.js";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
}

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function normalizeTaskDetail(raw: unknown): DetailTask {
  const top = rec(raw) ?? {};
  const base = rec(top.task) ?? rec(top.summary) ?? rec(top.persisted) ?? top;
  const merged: Rec = { ...base };
  const lineage = rec(top.lineage);
  if (lineage) {
    for (const [k, v] of Object.entries(lineage)) if (present(v)) merged[k] = v;
  }
  for (const key of ["attempts", "tokens", "tokenPresence", "verification", "sessionId", "acceptance", "workspaceId"]) {
    if (present(top[key])) merged[key] = top[key];
  }
  if (!present(merged.taskId) && typeof top.taskId === "string") merged.taskId = top.taskId;
  return merged as unknown as DetailTask;
}
