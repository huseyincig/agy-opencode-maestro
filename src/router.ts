import { getEffectiveRoleConfig, listAllEffectiveRoles, type EffectiveConfig } from "./config.js";
import { expandSkillQueryTerms, stripNegativeScope } from "./skill-search.js";
import { findSkills, foldUnicodeText, type SkillRecord } from "./skills.js";
import type {
  EffortLevel,
  EffortOption,
  GitDiffScope,
  RoleId,
  RoleName,
  RoleOption,
  RoutingDecision,
} from "./types.js";

const SELF_SKILL_NAME = "agy-opencode-maestro";
const AUTO_SKILL_MAX_COUNT = 2;

function foldForMatching(text: string): string {
  return foldUnicodeText(text).replace(/\s+/g, " ").trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesCustomKeyword(foldedPrompt: string, rawKeyword: string): boolean {
  const kw = foldForMatching(rawKeyword);
  if (!kw) return false;
  const escaped = escapeRegExp(kw);
  const startsWord = /^[a-z0-9]/.test(kw);
  const endsWord = /[a-z0-9]$/.test(kw);
  return new RegExp(`${startsWord ? "\\b" : ""}${escaped}${endsWord ? "\\b" : ""}`).test(foldedPrompt);
}

interface WeightedRule { re: RegExp; weight: number; label: string; }
const SENTINEL_RULES: WeightedRule[] = [
  { re: /\b(security\s+audit|security\s+review|security\s+assessment|threat\s+model|trust\s+boundar(?:y|ies)|vulnerabilit(?:y|ies)|privilege\s+escalation|prompt\s+injection|path\s+traversal|secret\s+leak|ssrf|xss|csrf|sql\s+injection|guvenlik\s+denetim|guvenlik\s+analiz|tehdit\s+model|zafiyet|acik\s+ara)\b/, weight: 4.5, label: "security assessment intent" },
  { re: /\b(security|exploit|authz|authn|permission\s+bypass|permissions?\s+audit|secrets?|redaction|guvenlik|yetkilendirme|denetle)\b/, weight: 2.3, label: "security signal" },
];

const ARCHITECT_RULES: WeightedRule[] = [
  { re: /\b(architecture\s+review|system\s+architecture|technical\s+design|code\s+review|blind\s+review|pr\s+review|diff\s+review|second\s+opinion|trade-?offs?|scalability|component\s+boundar(?:y|ies)|mimari\s+incele(?:me)?|mimari\s+tasarim|kod\s+incele(?:me)?|ikinci\s+goz)\b/, weight: 4.0, label: "architecture/review intent" },
  { re: /\b(architecture|design\s+decision|review|audit|edge\s+cases?|regressions?|invariants?|race\s+condition|deadlock|mimari|risk\s+analiz)\b/, weight: 2.2, label: "architecture/audit signal" },
];

const VISION_RULES: WeightedRule[] = [
  { re: /\b(screenshot|screen\s+capture|visual\s+(?:review|audit|inspection|defect|regression|diff)|rendered\s+(?:ui|page|interface)|inspect\s+(?:the\s+)?(?:screenshot|image|diagram|layout)|ekran\s+goruntusu|gorsel\s+(?:inceleme|analiz|hata|kontrol))\b/, weight: 4.5, label: "visual inspection intent" },
  { re: /\b(diagram|mockup|wireframe|visual\s+hierarchy|clipping|overflow|contrast|pixel|png|jpg|jpeg|svg\s+layout|diyagram|gorsel)\b/, weight: 2.1, label: "visual signal" },
];

const DESIGNER_RULES: WeightedRule[] = [
  { re: /\b(ui\/ux|ux\s+design|interface\s+design|design\s+(?:the\s+)?(?:ui|page|component|modal|dashboard|form|layout)|frontend\s+(?:ui|component|page|layout)|responsive\s+layout|accessibility|a11y|css|tailwind|styled-components|arayuz\s+tasar|tasarim\s+uygula|responsive|erisilebilirlik)\b/, weight: 4.0, label: "UI/UX design intent" },
  { re: /\b(frontend|styling|theme|dark\s+mode|typography|navigation\s+bar|sidebar|button\s+states|empty\s+state|loading\s+state|arayuz|gorunum|stil)\b/, weight: 2.2, label: "frontend/UI signal" },
];

const WRITER_DOC_TARGET_RE =
  /\b(readme(?:\.md)?|changelog(?:\.md)?|docs\/[^\s]*|[^\s]+\.(?:md|mdx|txt)|markdown|dokuman|rapor|kilavuz|spec|specification|guide|release\s+notes)\b/;
const WRITER_WRITE_VERB_RE =
  /\b(write|draft|create|update|generate|author|rewrite|document|produce|fix|correct|edit|improve|revise|polish|yaz|olustur|guncelle|hazirla|dokumante|duzelt|duzenle|iyilestir)\b/;

const WRITER_RULES: WeightedRule[] = [
  { re: /\b(write\s+(?:a\s+)?(?:readme|changelog|doc|docs|documentation|report|spec|guide)|update\s+(?:the\s+)?(?:readme|changelog|docs?)|draft\s+(?:a\s+)?(?:doc|report|spec|guide)|dokuman\s+(?:yaz|olustur|guncelle)|rapor\s+(?:yaz|olustur|hazirla)|readme\s+guncelle|spec\s+yaz)\b/, weight: 4.0, label: "documentation writing intent" },
];

const EXPLORER_RULES: WeightedRule[] = [
  { re: /(https?:\/\/|github\.com\/|\bweb\s+search\b|\bofficial\s+docs?\b|\blibrary\s+docs?\b|\bapi\s+docs?\b|\blatest\s+version\b|\bcodebase\s+map\b|\bmap\s+(?:the\s+)?repo\b|\bcall\s+graph\b|\bdependency\s+(?:graph|audit|map)\b|\btrace\s+(?:all|the)\b|\bfind\s+all\b|\bwhere\s+is\b|\binternetten\b|\bwebde\s+ara\b|\bresmi\s+dokuman\b|\bkod\s+tabani\b|\bdosyalari\s+tara\b|\bharitala\b)/, weight: 3.8, label: "codebase/web exploration signal" },
  { re: /\b(explore|investigate|research|scan|compare|benchmark|npm\s+package|external\s+repo|summarize|grep|search\s+(?:the\s+)?(?:repo|codebase|files)|symbol|log\s+analysis|arastir|karsilastir|kutuphane|ozetle|tara|izle)\b/, weight: 2.1, label: "exploration intent" },
];

const CODER_RULES: WeightedRule[] = [
  { re: /\b(implement|refactor|fix\s+(?:the\s+)?bug|add\s+(?:a\s+)?(?:feature|endpoint|function|method|handler|module|test)|edit\s+(?:the\s+)?code|modify\s+src\/|write\s+(?:the\s+)?(?:code|implementation|unit\s+tests?)|run\s+(?:the\s+)?(?:tests?|suite|build|lint|typecheck)|npm\s+test|vitest|pytest|kodla|kod\s+yaz|ozellik\s+ekle|hata\s+duzelt|refaktor|kod\s+degistir|uygula|testleri\s+calistir)\b/, weight: 4.0, label: "code implementation/verification intent" },
  { re: /\b(patch|debug|migrate\s+code|update\s+src\/|fix\s+type\s+error|typecheck|failing\s+tests?|duzelt|ekle)\b/, weight: 1.8, label: "code edit/debug signal" },
];

const UI_PATH_RE = /(?:^|\/)(?:ui|components|styles|pages|views|layouts)\/|\.(?:css|scss|sass|less|tsx|jsx|vue|svelte|html)$/i;

const DEEP_EFFORT_RE =
  /\b(deep|thorough|exhaustive|comprehensive|security|vulnerability|race\s+condition|concurrency|deadlock|architecture|root\s+cause|audit|critical|migration|derin|kapsamli|detayli|guvenlik|mimari|kok\s+neden|denetim|kritik)\b/;

const FAST_EFFORT_RE =
  /\b(quick|brief|short|simple|terse|list|check|status|hizli|kisa|basit|listele|kontrol\s+et)\b/;

const BASE_ROLE_TIE_RANK: Record<RoleName, number> = { sentinel: 0, architect: 1, vision: 2, explorer: 3, writer: 4, designer: 5, coder: 6 };

function scoreRules(folded: string, rules: WeightedRule[]): { score: number; matched: string[] } {
  let score = 0;
  const matched: string[] = [];
  for (const r of rules) {
    if (r.re.test(folded)) {
      score += r.weight;
      matched.push(r.label);
    }
  }
  return { score, matched };
}

function createEmptyScores(): Record<string, number> {
  // D025: Use null-prototype maps so inherited Object.prototype names cannot collide with role keys.
  return Object.assign(Object.create(null), {
    explorer: 0, architect: 0, sentinel: 0, coder: 0, designer: 0, writer: 0, vision: 0,
  });
}

function createEmptyReasons(): Record<string, string[]> {
  return Object.assign(Object.create(null), {
    explorer: [], architect: [], sentinel: [], coder: [], designer: [], writer: [], vision: [],
  });
}

function createBaseRoleMap(): Map<string, RoleName> {
  return new Map<string, RoleName>([
    ["explorer", "explorer"], ["architect", "architect"], ["sentinel", "sentinel"], ["coder", "coder"],
    ["designer", "designer"], ["writer", "writer"], ["vision", "vision"],
  ]);
}

function findBestCustomReviewer(
  config: EffectiveConfig,
  folded: string,
): { role: string; baseRole: RoleName; hits: string[] } | null {
  let best: { role: string; baseRole: RoleName; hits: string[] } | null = null;
  for (const rc of Object.values(config.customRoles)) {
    if ((rc.baseRole !== "architect" && rc.baseRole !== "sentinel") || rc.routingKeywords.length === 0) continue;
    const hits = rc.routingKeywords.filter((kw) => matchesCustomKeyword(folded, kw));
    if (hits.length > 0 && (!best || hits.length > best.hits.length)) {
      best = { role: rc.role, baseRole: rc.baseRole, hits };
    }
  }
  return best;
}

type ClassifiedRole = { role: RoleId; baseRole: RoleName; reason: string; scores: Record<string, number> };

function classifyGitDiffScope(
  opts: { prompt: string; gitDiffScope?: GitDiffScope; config?: EffectiveConfig },
  folded: string,
  scores: Record<string, number>,
): ClassifiedRole {
  // Allow a specialized custom architect/sentinel role to win when its routingKeywords explicitly match.
  if (opts.config) {
    const bestCustomReviewer = findBestCustomReviewer(opts.config, folded);
    if (bestCustomReviewer) {
      scores[bestCustomReviewer.role] = 10 + bestCustomReviewer.hits.length;
      return {
        role: bestCustomReviewer.role,
        baseRole: bestCustomReviewer.baseRole,
        reason: `Selected custom diff-review role "${bestCustomReviewer.role}" from gitDiffScope + custom keywords (${bestCustomReviewer.hits.join(", ")}).`,
        scores,
      };
    }
  }
  const sec = scoreRules(folded, SENTINEL_RULES);
  const diffRole: RoleName = sec.score >= 2.3 ? "sentinel" : "architect";
  scores[diffRole] = 10;
  return {
    role: diffRole,
    baseRole: diffRole,
    reason: `Selected ${diffRole} automatically because gitDiffScope (${opts.gitDiffScope!.mode}) was provided.`,
    scores,
  };
}

function addRuleScore(
  folded: string,
  rules: WeightedRule[],
  key: string,
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
): void {
  const result = scoreRules(folded, rules);
  scores[key] += result.score;
  reasons[key].push(...result.matched);
}

function applyBuiltinRoleScores(
  folded: string,
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
): void {
  addRuleScore(folded, SENTINEL_RULES, "sentinel", scores, reasons);
  addRuleScore(folded, ARCHITECT_RULES, "architect", scores, reasons);
  addRuleScore(folded, VISION_RULES, "vision", scores, reasons);
  addRuleScore(folded, DESIGNER_RULES, "designer", scores, reasons);
  addRuleScore(folded, WRITER_RULES, "writer", scores, reasons);
  if (WRITER_DOC_TARGET_RE.test(folded) && WRITER_WRITE_VERB_RE.test(folded)) {
    scores.writer += 3.5;
    reasons.writer.push("doc target + write verb");
  }
  addRuleScore(folded, EXPLORER_RULES, "explorer", scores, reasons);
  addRuleScore(folded, CODER_RULES, "coder", scores, reasons);
}

function applyWriteScopeBoost(
  writeScope: string[] | undefined,
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
): void {
  if (!writeScope || writeScope.length === 0) return;
  const allDocs = writeScope.every((p) => /\.(?:md|mdx|txt)$/i.test(p));
  const allUi = !allDocs && writeScope.every((p) => UI_PATH_RE.test(p));
  if (allDocs) {
    scores.writer += 3.5;
    reasons.writer.push("doc writeScope");
  } else if (allUi) {
    scores.designer += 3.5;
    reasons.designer.push("UI writeScope");
  } else {
    scores.coder += 3.5;
    reasons.coder.push("code writeScope");
  }
}

function applyContextFilesBoost(
  contextFiles: string[] | undefined,
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
): void {
  const count = contextFiles?.length ?? 0;
  if (count >= 3 && scores.writer === 0 && scores.coder === 0 && scores.designer === 0) {
    scores.explorer += 1.0;
    reasons.explorer.push("multiple contextFiles");
  }
}

function ensureRoleEntry(role: string, scores: Record<string, number>, reasons: Record<string, string[]>): void {
  if (!Object.prototype.hasOwnProperty.call(scores, role)) {
    scores[role] = 0;
    reasons[role] = [];
  }
}

function applyRoleKeywords(
  folded: string,
  rc: { role: string; routingKeywords: string[] },
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
  customKeywordBoosted: Set<string>,
): number {
  let added = 0;
  for (const kw of rc.routingKeywords) {
    if (!matchesCustomKeyword(folded, kw)) continue;
    const boost = Math.min(3.5, 10.5 - added);
    if (boost > 0) {
      scores[rc.role] += boost;
      added += boost;
    }
    reasons[rc.role].push(`custom keyword "${kw}"`);
    customKeywordBoosted.add(rc.role);
  }
  return added;
}

// Apply configured custom routingKeywords across built-in and custom roles.
function applyCustomRoleKeywords(
  config: EffectiveConfig | undefined,
  folded: string,
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
  baseRoleById: Map<string, RoleName>,
): Set<string> {
  const customKeywordBoosted = new Set<string>();
  if (!config) return customKeywordBoosted;
  for (const rc of listAllEffectiveRoles(config)) {
    baseRoleById.set(rc.role, rc.baseRole);
    ensureRoleEntry(rc.role, scores, reasons);
    if (rc.routingKeywords.length === 0) continue;
    const added = applyRoleKeywords(folded, rc, scores, reasons, customKeywordBoosted);
    // If a custom role matched its own keywords, inherit half of its baseRole signal so specialized roles beat generic parents.
    if (rc.isCustom && added > 0) {
      scores[rc.role] += (scores[rc.baseRole] ?? 0) * 0.5 + 0.25;
    }
  }
  return customKeywordBoosted;
}

function compareCandidates(
  a: string,
  b: string,
  scores: Record<string, number>,
  baseRoleById: Map<string, RoleName>,
  customKeywordBoosted: Set<string>,
): number {
  const scoreDiff = scores[b] - scores[a];
  if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
  const rankDiff = BASE_ROLE_TIE_RANK[baseRoleById.get(a)!] - BASE_ROLE_TIE_RANK[baseRoleById.get(b)!];
  if (rankDiff !== 0) return rankDiff;
  const kwDiff = Number(customKeywordBoosted.has(b)) - Number(customKeywordBoosted.has(a));
  if (kwDiff !== 0) return kwDiff;
  return a.localeCompare(b);
}

// Pick best candidate; tie-break favors read-only base roles first, then custom keyword matches.
function selectBestRole(
  scores: Record<string, number>,
  reasons: Record<string, string[]>,
  baseRoleById: Map<string, RoleName>,
  customKeywordBoosted: Set<string>,
): ClassifiedRole {
  const candidates = Object.keys(scores);
  candidates.sort((a, b) => compareCandidates(a, b, scores, baseRoleById, customKeywordBoosted));

  const bestRole = candidates[0] ?? "explorer";
  const bestScore = scores[bestRole] ?? 0;
  if (bestScore < 2.0) {
    return {
      role: "explorer",
      baseRole: "explorer",
      reason: "No strong specialized signal detected; defaulted safely to read-only explorer.",
      scores,
    };
  }

  const uniqueReasons = Array.from(new Set(reasons[bestRole] ?? []));
  return {
    role: bestRole,
    baseRole: baseRoleById.get(bestRole) ?? "explorer",
    reason: `Auto-selected "${bestRole}" from task signals (${uniqueReasons.join(", ")}).`,
    scores,
  };
}

export function classifyRole(opts: { prompt: string; gitDiffScope?: GitDiffScope; contextFiles?: string[]; writeScope?: string[]; config?: EffectiveConfig }): ClassifiedRole {
  const folded = foldForMatching(opts.prompt);
  const scores = createEmptyScores();
  const reasons = createEmptyReasons();
  const baseRoleById = createBaseRoleMap();

  if (opts.gitDiffScope) {
    return classifyGitDiffScope(opts, folded, scores);
  }

  applyBuiltinRoleScores(folded, scores, reasons);
  applyWriteScopeBoost(opts.writeScope, scores, reasons);
  applyContextFilesBoost(opts.contextFiles, scores, reasons);

  const customKeywordBoosted = applyCustomRoleKeywords(opts.config, folded, scores, reasons, baseRoleById);
  return selectBestRole(scores, reasons, baseRoleById, customKeywordBoosted);
}

export function classifyEffort(opts: { prompt: string; resolvedRole: RoleName; contextFiles?: string[]; gitDiffScope?: GitDiffScope }): { effort: EffortLevel; reason: string } {
  if (opts.gitDiffScope) {
    return { effort: "deep", reason: "gitDiffScope review uses deep effort." };
  }

  const folded = foldForMatching(opts.prompt);
  if (DEEP_EFFORT_RE.test(folded)) {
    return { effort: "deep", reason: "Deep analysis/security/architecture signals detected." };
  }

  if ((opts.contextFiles?.length ?? 0) >= 6) {
    return { effort: "deep", reason: `Broad file scope (${opts.contextFiles!.length} contextFiles).` };
  }

  if (FAST_EFFORT_RE.test(folded) && opts.prompt.length < 260 && (opts.contextFiles?.length ?? 0) <= 2) {
    return { effort: "fast", reason: "Short, targeted check/summary request." };
  }

  return { effort: "balanced", reason: "Standard task complexity." };
}

// Tokens too common to prove topical relevance on their own; a single incidental overlap
// (e.g. "plugin" or "security") must never inject an unrelated global skill.
const GENERIC_SKILL_QUERY_TOKENS = new Set([
  "a", "an", "the", "and", "or", "but", "for", "with", "without", "from", "into", "onto",
  "our", "your", "their", "this", "that", "these", "those", "when", "while", "where", "what",
  "how", "why", "use", "using", "used", "make", "add", "fix", "update", "run", "need", "want",
  "please", "can", "should", "must", "will", "not", "code", "codes", "task", "tasks", "agent",
  "agents", "skill", "skills", "plugin", "plugins", "project", "repo", "file", "files", "work",
  "working", "workflow", "opencode", "maestro", "security", "audit", "review", "test", "tests",
  "testing", "check", "improve", "design", "implement", "implementation", "documentation", "docs",
  "bug", "bugs", "issue", "issues", "error", "errors", "change", "changes", "support", "ae", "v2",
]);

function tokenizeForSkillMatch(text: string): string[] {
  // F10: Reuse the same fold + Turkish synonym expansion as BM25 search so Turkish prompts can
  // prove relevance against English skill names/descriptions without weakening the thresholds.
  return expandSkillQueryTerms(text);
}

function distinctiveSkillTokens(text: string): string[] {
  return tokenizeForSkillMatch(text).filter((t) => !GENERIC_SKILL_QUERY_TOKENS.has(t));
}

function sanitizeSkillPrompt(prompt: string): string {
  // Strip workspace file paths (e.g. src/runner/index.ts) so filename stems do not trigger unrelated skills.
  return prompt.replace(/(?:^|\s)[\w.-]+\/[\w./-]+(?:\.[a-z0-9]+)?/gi, " ");
}

function skillMatchThreshold(eligibleCount: number): number {
  return Math.max(2.0, Math.log(1 + eligibleCount) * 2.1);
}

function countTokenOverlap(queryTokens: Set<string>, skillTokens: Set<string>): number {
  let overlap = 0;
  for (const token of queryTokens) if (skillTokens.has(token)) overlap++;
  return overlap;
}

function isRelevantSkillMatch(
  match: { name: string; score: number },
  record: SkillRecord,
  queryTokens: Set<string>,
  minScore: number,
): boolean {
  if (match.name === SELF_SKILL_NAME || match.score < minScore) return false;
  const nameTokens = distinctiveSkillTokens(record.name);
  // When a skill name carries distinctive domain words (e.g. sqlite, mesh, gui, tui), require >=1 in prompt.
  if (nameTokens.length > 0 && !nameTokens.some((t) => queryTokens.has(t))) return false;
  const skillTokens = new Set(tokenizeForSkillMatch(`${record.name} ${stripNegativeScope(record.description)}`));
  return countTokenOverlap(queryTokens, skillTokens) >= 2;
}

export function autoSelectRelevantSkills(prompt: string, discovered: SkillRecord[]): string[] {
  // Built-in role skills are bound deterministically per role via defaultSkills; avoid cross-role auto-injection.
  const eligible = discovered.filter((s) => s.source !== "builtin");
  if (eligible.length === 0 || !prompt.trim()) return [];
  const cleanPrompt = sanitizeSkillPrompt(prompt);
  const matches = findSkills(eligible, { query: cleanPrompt, limit: 6 });
  const minScore = skillMatchThreshold(eligible.length);
  const recordsByName = new Map(eligible.map((s) => [s.name, s]));
  const queryTokens = new Set(distinctiveSkillTokens(cleanPrompt));
  const selected: string[] = [];
  for (const m of matches) {
    const record = recordsByName.get(m.name);
    if (!record || !isRelevantSkillMatch(m, record, queryTokens, minScore)) continue;
    selected.push(m.name);
    if (selected.length >= AUTO_SKILL_MAX_COUNT) break;
  }
  return selected;
}

export function analyzeTaskRouting(opts: { prompt: string; requestedRole?: RoleOption; requestedEffort?: EffortOption; contextFiles?: string[]; writeScope?: string[]; gitDiffScope?: GitDiffScope; config: EffectiveConfig; discoveredSkills?: SkillRecord[]; explicitSkills?: string[] }): RoutingDecision {
  const requestedRole: RoleOption = opts.requestedRole?.trim() || "auto";
  const requestedEffort: EffortOption = opts.requestedEffort ?? "auto";

  const roleResult =
    requestedRole === "auto"
      ? classifyRole({
          prompt: opts.prompt,
          gitDiffScope: opts.gitDiffScope,
          contextFiles: opts.contextFiles,
          writeScope: opts.writeScope,
          config: opts.config,
        })
      : (() => {
          const rc = getEffectiveRoleConfig(opts.config, requestedRole);
          return {
            role: rc.role,
            baseRole: rc.baseRole,
            reason: `Explicit role "${rc.role}"${rc.isCustom ? ` (extends ${rc.baseRole})` : ""} requested.`,
          };
        })();

  const effortResult =
    requestedEffort === "auto"
      ? classifyEffort({
          prompt: opts.prompt,
          resolvedRole: roleResult.baseRole,
          contextFiles: opts.contextFiles,
          gitDiffScope: opts.gitDiffScope,
        })
      : { effort: requestedEffort, reason: `Explicit effort "${requestedEffort}" requested.` };

  const roleCfg = getEffectiveRoleConfig(opts.config, roleResult.role);
  const shouldApplyEffortVariant = opts.config.autoRouting || requestedEffort !== "auto";
  const effortVariants = roleCfg.variantsByEffort;
  const mappedVariant = shouldApplyEffortVariant
    ? (effortVariants[effortResult.effort] ?? undefined)
    : undefined;
  const suppressedByEffort = shouldApplyEffortVariant
    && Object.prototype.hasOwnProperty.call(effortVariants, effortResult.effort)
    && effortVariants[effortResult.effort] === null;
  const preferredVariant = suppressedByEffort ? undefined : (mappedVariant ?? roleCfg.variant ?? undefined);

  const autoSelectedSkills =
    opts.config.autoSelectSkills && (!opts.explicitSkills || opts.explicitSkills.length === 0) && opts.discoveredSkills
      ? autoSelectRelevantSkills(opts.prompt, opts.discoveredSkills)
      : [];

  return {
    requestedRole,
    resolvedRole: roleResult.role,
    baseRole: roleResult.baseRole,
    requestedEffort,
    resolvedEffort: effortResult.effort,
    ...(preferredVariant ? { preferredVariant } : {}),
    autoSelectedSkills,
    reason: `${roleResult.reason} ${effortResult.reason}`.trim(),
  };
}
