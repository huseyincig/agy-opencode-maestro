// Pure, framework-free statistical helpers for Maestro Control Center.
// G08 semantic invariants (P03-DATA-CONTRACTS §4): missing is not zero,
// measured $0.00 is not unknown cost, 0 reported reasoning tokens does not
// prove provider accounting, and cache hits are never inferred from reuse.

export type CostProvenance = "measured" | "unknown";

export interface CostDisplay {
  label: string;
  kind: "measured" | "measured_zero" | "unknown";
  value: number | null;
}

export interface ReasoningNote {
  label: string;
  kind: "reported" | "reported_zero" | "omitted";
}

const REASONING_ZERO_LABEL =
  "0 reported (provider accounting unknown — may be folded into output or omitted)";

/** Finite-number guard: null/undefined/NaN/±Infinity are all "missing". */
function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function round1(value: number): number {
  // One-decimal rounding that also cleans binary-float noise (e.g. 33.300000000004).
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

/**
 * Guarded ratio. Returns null when either operand is missing/non-finite
 * or denominator <= 0 — never NaN or Infinity.
 */
export function safeRatio(
  numerator: number | null | undefined,
  denominator: number | null | undefined,
): number | null {
  if (!isFiniteNumber(numerator) || !isFiniteNumber(denominator)) return null;
  if (denominator <= 0) return null;
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}

/** Percentage form of safeRatio, rounded to one decimal; null like safeRatio. */
export function safePercent(
  numerator: number | null | undefined,
  denominator: number | null | undefined,
): number | null {
  const ratio = safeRatio(numerator, denominator);
  if (ratio === null) return null;
  const percent = ratio * 100;
  return Number.isFinite(percent) ? round1(percent) : null;
}

/**
 * Linear-interpolated percentile over the sorted finite values
 * (same method as numpy's default "linear"). Null on empty/all-invalid,
 * or on a non-finite p. p is clamped to [0, 100]. Input is not mutated.
 */
export function percentile(values: number[], p: number): number | null {
  if (!isFiniteNumber(p)) return null;
  const sorted = values
    .filter((value) => isFiniteNumber(value))
    .slice()
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const clamped = Math.min(100, Math.max(0, p));
  if (sorted.length === 1) return sorted[0] ?? null;
  const rank = (clamped / 100) * (sorted.length - 1);
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const lower = sorted[lowerIndex];
  const upper = sorted[upperIndex];
  if (lower === undefined || upper === undefined) return null;
  if (lowerIndex === upperIndex) return lower;
  const fraction = rank - lowerIndex;
  const result = lower + fraction * (upper - lower);
  return Number.isFinite(result) ? result : null;
}

function formatCount(value: number): string {
  return Math.trunc(value).toLocaleString("en-US");
}

/**
 * Cost label honouring provenance:
 * measured 0 -> "Measured $0.00"; measured > 0 -> "Measured $X.XX";
 * anything else -> "Subscription / Unknown" (never "$0.00" or "Free").
 */
export function formatCostDisplay(
  costUsd: number | null | undefined,
  provenance: CostProvenance | undefined,
): CostDisplay {
  if (provenance === "measured" && isFiniteNumber(costUsd) && costUsd >= 0) {
    if (costUsd === 0) {
      return { label: "Measured $0.00", kind: "measured_zero", value: 0 };
    }
    return {
      label: `Measured $${costUsd.toFixed(2)}`,
      kind: "measured",
      value: costUsd,
    };
  }
  return { label: "Subscription / Unknown", kind: "unknown", value: null };
}

/**
 * Reasoning-token note. Omitted/missing -> "Not reported"; a reported 0
 * carries the explicit provider-accounting caveat (streamed reasoning
 * chars do not change the zero case); otherwise the formatted count.
 */
export function formatReasoningNote(
  reasoningTokens: number | null | undefined,
  reasoningOmitted: boolean,
  _reasoningChars?: number,
): ReasoningNote {
  if (reasoningOmitted || !isFiniteNumber(reasoningTokens) || reasoningTokens < 0) {
    return { label: "Not reported", kind: "omitted" };
  }
  if (reasoningTokens === 0) {
    return { label: REASONING_ZERO_LABEL, kind: "reported_zero" };
  }
  return { label: `${formatCount(reasoningTokens)} reported`, kind: "reported" };
}

/** Sample denominator such as "12/15". Non-finite/negative inputs become 0. */
export function formatSampleDenominator(known: number, total: number): string {
  const clean = (value: number): number =>
    isFiniteNumber(value) ? Math.max(0, Math.trunc(value)) : 0;
  return `${clean(known)}/${clean(total)}`;
}

/**
 * Cache hit percentage computed strictly from reported tokens:
 * cacheRead / (input + cacheRead) * 100, rounded to one decimal.
 * Null when input or cacheRead is missing/non-finite, listed in
 * omittedFields, negative, or the combined denominator is <= 0.
 * Session reuse / turn generation are never inputs here.
 */
export function computeCacheHitRate(
  input: number | null | undefined,
  cacheRead: number | null | undefined,
  omittedFields?: string[],
): number | null {
  if (
    omittedFields !== undefined &&
    (omittedFields.includes("input") || omittedFields.includes("cacheRead"))
  ) {
    return null;
  }
  if (!isFiniteNumber(input) || !isFiniteNumber(cacheRead)) return null;
  if (input < 0 || cacheRead < 0) return null;
  if (input + cacheRead <= 0) return null;
  return safePercent(cacheRead, input + cacheRead);
}
