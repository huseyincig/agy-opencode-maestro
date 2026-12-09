import type { SkillRecord } from "./skills.js";

// B14: Prototype-safe Map prevents keys like "constructor" or "__proto__" from colliding with Object.prototype.
const QUERY_SYNONYM_MAP = new Map<string, string[]>([
  ["guvenlik", ["security"]],
  ["denetim", ["audit", "review"]],
  ["denetle", ["audit", "review"]],
  ["veritabani", ["database", "sqlite", "sql"]],
  ["mimari", ["architecture"]],
  ["dokuman", ["documentation", "docs"]],
  ["dokumantasyon", ["documentation", "docs"]],
  ["performans", ["performance", "profiling"]],
  ["esizamanli", ["concurrency", "concurrent"]],
  ["eszamanli", ["concurrency", "concurrent"]],
  ["hata", ["error", "failure", "debugging"]],
  ["testler", ["test", "testing"]],
  ["testleri", ["test", "testing"]],
  ["kodlama", ["coding", "implementation"]],
  ["profil", ["profiling"]],
  ["onbellek", ["cache"]],
  ["sozlesme", ["contract"]],
  ["dayaniklilik", ["durability", "resilience"]],
  ["kalicilik", ["durability"]],
  ["eklenti", ["plugin"]],
  ["arastir", ["research"]],
  ["tara", ["scan"]],
]);

export function foldUnicodeText(text: string): string {
  return text
    .replace(/İ/g, "i")
    .replace(/I/g, "i")
    .toLowerCase()
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

export function stripNegativeScope(text: string): string {
  return text.replace(/\bNot for\b[^.]*\.?/gi, " ");
}

function tokenize(text: string, expandSynonyms = false): string[] {
  const base = foldUnicodeText(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
  if (!expandSynonyms) return base;
  const out: string[] = [...base];
  for (const tok of base) {
    const syns = QUERY_SYNONYM_MAP.get(tok);
    if (syns) out.push(...syns);
  }
  return out;
}

/**
 * F10: Shared Turkish/Unicode normalization + synonym expansion used by both BM25 search and the
 * router's auto-skill relevance gate, so routing considers the same normalized/expanded terms.
 */
export function expandSkillQueryTerms(text: string): string[] {
  return tokenize(text, true);
}

export function findSkills(
  catalog: SkillRecord[],
  opts: { query?: string; limit?: number } = {},
): Array<Pick<SkillRecord, "name" | "description" | "source" | "path"> & { score: number }> {
  const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
  const q = opts.query?.trim() ?? "";

  if (!q) {
    return catalog.slice(0, limit).map((s) => ({
      name: s.name,
      description: s.description.slice(0, 240),
      source: s.source,
      path: s.path,
      score: 1,
    }));
  }

  const queryTerms = Array.from(new Set(expandSkillQueryTerms(q)));
  if (queryTerms.length === 0) return [];

  const N = Math.max(1, catalog.length);
  const k1 = 1.5;
  const b = 0.75;

  const docs = catalog.map((rec) => {
    const nameTokens = tokenize(rec.name);
    const descTokens = tokenize(stripNegativeScope(rec.description));
    const excerptTokens = tokenize(rec.excerpt);
    const weightedCounts = new Map<string, number>();
    const add = (tokens: string[], weight: number) => {
      for (const tok of tokens) {
        weightedCounts.set(tok, (weightedCounts.get(tok) ?? 0) + weight);
      }
    };
    add(nameTokens, 3);
    add(descTokens, 2);
    add(excerptTokens, 1);
    const len = nameTokens.length * 3 + descTokens.length * 2 + excerptTokens.length;
    return { rec, weightedCounts, len };
  });

  const avgLen = docs.reduce((acc, d) => acc + d.len, 0) / N || 1;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of docs) {
      if (d.weightedCounts.has(term)) count++;
    }
    df.set(term, count);
  }

  const scored = docs
    .map((d) => {
      let score = 0;
      for (const term of queryTerms) {
        const tf = d.weightedCounts.get(term) ?? 0;
        if (tf === 0) continue;
        const termDf = df.get(term) ?? 0;
        const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.len) / avgLen)));
      }
      if (d.rec.name.toLowerCase() === q.toLowerCase()) {
        score += 10;
      }
      return { rec: d.rec, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.rec.name.localeCompare(b.rec.name))
    .slice(0, limit);

  return scored.map(({ rec, score }) => ({
    name: rec.name,
    description: rec.description.slice(0, 240),
    source: rec.source,
    path: rec.path,
    score: Number(score.toFixed(4)),
  }));
}
