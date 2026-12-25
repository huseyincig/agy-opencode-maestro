const DOUBLE_STAR_SEGMENT = "**";
const MAX_PATTERN_LENGTH = 1024;
const MAX_SEGMENT_LENGTH = 512;
const MAX_DP_CELLS = 65536;
const CONSERVATIVE_GLOB_SYNTAX = /[{}\[\]()]/;

function splitGlobSegments(pattern: string): string[] {
  if (!pattern) return [];
  const normalized = pattern.replace(/\\/g, "/");
  const absolute = normalized.startsWith("/");
  const parts = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  return absolute ? ["", ...parts] : parts;
}

function hasEmbeddedDoubleStar(segments: ReadonlyArray<string>): boolean {
  // `**` is only modeled as a whole path segment; embedded `**` can cross `/` in
  // the regex matcher, so treat it conservatively as potentially overlapping.
  return segments.some((segment) => segment !== DOUBLE_STAR_SEGMENT && segment.includes("**"));
}

export function hasConservativeGlobSyntax(pattern: string): boolean {
  if (CONSERVATIVE_GLOB_SYNTAX.test(pattern)) return true;
  return hasEmbeddedDoubleStar(splitGlobSegments(pattern));
}

function segmentPatternsOverlap(a: string, b: string): boolean {
  if (a.length > MAX_SEGMENT_LENGTH || b.length > MAX_SEGMENT_LENGTH || a.length * b.length > MAX_DP_CELLS) return true;
  const width = b.length + 1;
  let nextRow = new Uint8Array(width);
  for (let i = a.length; i >= 0; i--) {
    const row = new Uint8Array(width);
    for (let j = b.length; j >= 0; j--) {
      let ok = false;
      if (i === a.length && j === b.length) {
        ok = true;
      } else if (i < a.length && a[i] === "*") {
        ok = nextRow[j] === 1 || (j < b.length && row[j + 1] === 1);
      } else if (j < b.length && b[j] === "*") {
        ok = row[j + 1] === 1 || (i < a.length && nextRow[j] === 1);
      } else if (i < a.length && j < b.length) {
        const ca = a[i];
        const cb = b[j];
        ok = (ca === "?" || cb === "?" || ca === cb) && nextRow[j + 1] === 1;
      }
      row[j] = ok ? 1 : 0;
    }
    nextRow = row;
  }
  return nextRow[0] === 1;
}

/**
 * Pure sound overlap test for two normalized `/`-separated glob patterns.
 * `**` matches zero or more path segments; segment patterns with `*`/`?`
 * intersect through character-level DP; literal segments must match exactly.
 */
export function globPatternsOverlap(a: string, b: string): boolean {
  if (a.length > MAX_PATTERN_LENGTH || b.length > MAX_PATTERN_LENGTH) return true;
  if (CONSERVATIVE_GLOB_SYNTAX.test(a) || CONSERVATIVE_GLOB_SYNTAX.test(b)) return true;
  const segA = splitGlobSegments(a);
  const segB = splitGlobSegments(b);
  // Empty/root scopes are conservatively conflicting.
  if (segA.length === 0 || segB.length === 0) return true;
  if (hasEmbeddedDoubleStar(segA) || hasEmbeddedDoubleStar(segB)) return true;
  if (segA.length * segB.length > MAX_DP_CELLS) return true;
  if (segA.some((segment) => segment.length > MAX_SEGMENT_LENGTH) || segB.some((segment) => segment.length > MAX_SEGMENT_LENGTH)) {
    return true;
  }
  const width = segB.length + 1;
  let nextRow = new Uint8Array(width);
  for (let i = segA.length; i >= 0; i--) {
    const row = new Uint8Array(width);
    for (let j = segB.length; j >= 0; j--) {
      let ok = false;
      if (i === segA.length && j === segB.length) {
        ok = true;
      } else if (i < segA.length && segA[i] === DOUBLE_STAR_SEGMENT) {
        ok = nextRow[j] === 1 || (j < segB.length && row[j + 1] === 1);
      } else if (j < segB.length && segB[j] === DOUBLE_STAR_SEGMENT) {
        ok = row[j + 1] === 1 || (i < segA.length && nextRow[j] === 1);
      } else if (i < segA.length && j < segB.length) {
        ok = segmentPatternsOverlap(segA[i]!, segB[j]!) && nextRow[j + 1] === 1;
      }
      row[j] = ok ? 1 : 0;
    }
    nextRow = row;
  }
  return nextRow[0] === 1;
}
