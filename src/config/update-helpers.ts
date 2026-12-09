import { parseModelString } from "../security.js";

export const MAX_ALLOWED_CONCURRENCY = 16;

export type RolePatchMode = "replace" | "add" | "remove";

export function getModelBaseKey(modelStr: string): string {
  const ref = parseModelString(modelStr);
  return `${ref.providerID}/${ref.modelID}`;
}

export function clampConcurrency(value: number): number {
  return Math.max(1, Math.min(MAX_ALLOWED_CONCURRENCY, Math.trunc(value)));
}

export function dedupeStrings(items: string[]): string[] {
  return Array.from(new Set(items.map((s) => s.trim()).filter((s) => s.length > 0)));
}

export function validateModelField(
  model: string | undefined,
  label: string,
  warnings: string[],
  strict = false,
): string | undefined {
  if (!model) return undefined;
  try {
    parseModelString(model);
    return model;
  } catch (err) {
    // F29: Under strict model policy a malformed configured model must fail closed
    // instead of being silently replaced by a built-in default.
    if (strict) throw new Error(`Invalid model "${model}" in ${label}: ${(err as Error).message}`);
    warnings.push(`Ignored invalid model "${model}" in ${label}`);
    return undefined;
  }
}

export function validateModelList(
  models: string[] | undefined,
  label: string,
  warnings: string[],
  strict = false,
): string[] | undefined {
  if (!models) return undefined;
  const out: string[] = [];
  for (const m of models) {
    const ok = validateModelField(m, label, warnings, strict);
    if (ok) out.push(ok);
  }
  return out;
}

export function applyArrayMutation(
  current: string[] | undefined,
  incoming: string[] | undefined,
  mode: RolePatchMode,
  inheritedDefaults: string[] = [],
): string[] | undefined {
  if (incoming === undefined) return current;
  if (mode === "replace") return dedupeStrings(incoming);
  const base = current !== undefined ? current : inheritedDefaults;
  if (mode === "add") return dedupeStrings([...base, ...incoming]);
  const toRemove = new Set(incoming);
  return base.filter((item) => !toRemove.has(item));
}

/**
 * F65: Collapse variant-qualified model keys (`provider/model#variant`) to the canonical
 * `provider/model` base key so stored caps and removals operate on the same identity.
 * Invalid legacy keys are preserved as-is so they can still be surfaced in resolve warnings.
 */
export function canonicalizeModelConcurrencyKeys(
  existing: Record<string, number> | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rawKey, value] of Object.entries(existing ?? {})) {
    let key = rawKey;
    try {
      key = getModelBaseKey(rawKey);
    } catch {
      // Keep malformed legacy key untouched; resolve() warns and ignores it.
    }
    out[key] = clampConcurrency(value);
  }
  return out;
}
