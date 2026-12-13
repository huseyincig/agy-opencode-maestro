import {
  computeCacheHitRate, formatCostDisplay, formatSampleDenominator,
  formatReasoningNote, percentile, safePercent, safeRatio,
} from "./stats.js";
import type {
  AttemptModelAggregate, CostAggregate, ErrorCategoryRow, MetricStats, ModelPerformanceRow,
  PerformanceFilter, PerformanceReport, RolePerformanceRow, SkillFunnelRow,
  SkillStage, SkillsFunnelReport, SnapshotTaskSummary, TokenCacheReport, TokenFieldReport,
} from "../snapshot/types.js";

// Pure G08 performance aggregator: missing != 0, measured $0.00 != unknown,
// reasoning-0 caveat, cache strictly from reported tokens, 4 separate
// milestones, no composite score, explicit K/N denominators everywhere.

type AnyTask = SnapshotTaskSummary & Record<string, any>;

const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
type TokenFieldName = (typeof TOKEN_FIELDS)[number];
const SKILL_STAGES: SkillStage[] = ["requested", "injected", "recommended", "used"];
const EMPTY_TOKENS = { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, total: null };

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function omittedSet(task: AnyTask): Set<string> {
  const omitted = (task as AnyTask).tokenPresence?.omitted;
  return new Set(Array.isArray(omitted) ? omitted.filter((x: unknown) => typeof x === "string") : []);
}

function tokenValue(task: AnyTask, field: TokenFieldName): number | null {
  if (omittedSet(task).has(field)) return null;
  const tokens = (task as AnyTask).tokens;
  if (!tokens || typeof tokens !== "object") return null;
  return finiteNum((tokens as AnyRecord)[field]);
}

type AnyRecord = Record<string, any>;

function metricStats(values: readonly (number | null)[], total: number): MetricStats {
  const knownValues = values.filter((v): v is number => v !== null);
  const known = knownValues.length;
  const mean = known > 0
    ? Math.round((knownValues.reduce((s, v) => s + v, 0) / known) * 1000) / 1000
    : null;
  return {
    known,
    total,
    sampleDenominator: formatSampleDenominator(known, total),
    p50: percentile(knownValues, 50),
    p95: percentile(knownValues, 95),
    max: known > 0 ? Math.max(...knownValues) : null,
    mean,
  };
}

interface CostBuckets { measured: number; measuredZero: number; unknown: number; measuredTotal: number }

function costOf(task: AnyTask): CostBuckets {
  const display = formatCostDisplay(finiteNum(task.costUsd), task.costProvenance === "measured" ? "measured" : task.costProvenance === "unknown" ? "unknown" : undefined);
  if (display.kind === "measured_zero") return { measured: 1, measuredZero: 1, unknown: 0, measuredTotal: 0 };
  if (display.kind === "measured") return { measured: 1, measuredZero: 0, unknown: 0, measuredTotal: display.value ?? 0 };
  return { measured: 0, measuredZero: 0, unknown: 1, measuredTotal: 0 };
}

function toCostAggregate(tasks: readonly AnyTask[]): CostAggregate {
  let measured = 0;
  let measuredZero = 0;
  let unknown = 0;
  let total = 0;
  for (const t of tasks) {
    const c = costOf(t);
    measured += c.measured;
    measuredZero += c.measuredZero;
    unknown += c.unknown;
    total += c.measuredTotal;
  }
  const totalTasks = tasks.length;
  return {
    measuredCount: measured,
    measuredZeroCount: measuredZero,
    unknownCount: unknown,
    totalKnown: measured,
    total: totalTasks,
    sampleDenominator: formatSampleDenominator(measured, totalTasks),
    measuredTotalUsd: measured > 0 ? Math.round(total * 100) / 100 : null,
  };
}

function groupStats(tasks: readonly AnyTask[]) {
  const total = tasks.length;
  const statusCounts: Record<string, number> = {};
  let fallbackCount = 0;
  let fallbackKnown = 0;
  let verificationKnown = 0;
  let verificationOk = 0;
  let verifiedByToolEvents = 0;
  const integrationStates: Record<string, number> = {};
  let integrationKnown = 0;
  const errorCategories: Record<string, number> = {};
  for (const t of tasks) {
    const status = typeof t.status === "string" && t.status ? t.status : "unknown";
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    if (typeof t.fallbackUsed === "boolean") {
      fallbackKnown++;
      if (t.fallbackUsed) fallbackCount++;
    }
    if (t.verification && typeof t.verification === "object") {
      verificationKnown++;
      if (t.verification.ok === true) verificationOk++;
      if (t.verification.verifiedByToolEvents === true) verifiedByToolEvents++;
    }
    const integrationState = typeof t.worktreeStatus?.integrationState === "string"
      ? t.worktreeStatus.integrationState
      : typeof t.integrationState === "string" ? t.integrationState : null;
    if (integrationState) {
      integrationKnown++;
      integrationStates[integrationState] = (integrationStates[integrationState] ?? 0) + 1;
    }
    if (typeof t.errorCategory === "string" && t.errorCategory) {
      errorCategories[t.errorCategory] = (errorCategories[t.errorCategory] ?? 0) + 1;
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
    queueMs: metricStats(tasks.map((t) => finiteNum(t.queueMs)), total),
    executionMs: metricStats(tasks.map((t) => finiteNum(t.executionMs)), total),
    durationMs: metricStats(tasks.map((t) => finiteNum(t.durationMs)), total),
    dependencyWaitMs: metricStats(tasks.map((t) => finiteNum(t.dependencyWaitMs)), total),
    fallbackCount,
    fallbackKnown,
    fallbackRatio: safeRatio(fallbackCount, fallbackKnown),
    cost: toCostAggregate(tasks),
    verification: {
      okCount: verificationOk,
      verifiedByToolEventsCount: verifiedByToolEvents,
      known: verificationKnown,
      total,
      sampleDenominator: formatSampleDenominator(verificationKnown, total),
    },
    integration: {
      known: integrationKnown,
      total,
      sampleDenominator: formatSampleDenominator(integrationKnown, total),
      states: integrationStates,
    },
    acceptance: "unobservable" as const,
    errorCategories,
  };
}

function skillArray(task: AnyTask, stage: SkillStage): string[] | undefined {
  const key = stage === "requested" ? "requestedSkills"
    : stage === "injected" ? "skillsInjected"
    : stage === "recommended" ? "skillsRecommended" : "skillsUsed";
  const value = (task as AnyTask)[key];
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((s): s is string => typeof s === "string" && s.length > 0))];
}

function buildSkills(tasks: readonly AnyTask[]): SkillsFunnelReport {
  const total = tasks.length;
  const perStage = new Map<SkillStage, { known: number; tasksWith: number; assignments: number; distinct: Set<string> }>();
  for (const stage of SKILL_STAGES) perStage.set(stage, { known: 0, tasksWith: 0, assignments: 0, distinct: new Set() });
  const skillCounts = new Map<string, Record<SkillStage, number>>();
  const bump = (skill: string, stage: SkillStage) => {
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
      const bucket = perStage.get(stage) as { known: number; tasksWith: number; assignments: number; distinct: Set<string> };
      if (arr === undefined) continue;
      bucket.known++;
      if (arr.length > 0) bucket.tasksWith++;
      bucket.assignments += arr.length;
      for (const skill of arr) {
        bucket.distinct.add(skill);
        bump(skill, stage);
      }
    }
  }
  const stages = {} as Record<SkillStage, SkillsFunnelReport["stages"][SkillStage]>;
  for (const stage of SKILL_STAGES) {
    const b = perStage.get(stage) as { known: number; tasksWith: number; assignments: number; distinct: Set<string> };
    stages[stage] = {
      stage,
      knownCount: b.known,
      totalCount: total,
      sampleDenominator: formatSampleDenominator(b.known, total),
      taskCount: b.tasksWith,
      assignmentCount: b.assignments,
      distinctSkills: b.distinct.size,
    };
  }
  const rows: SkillFunnelRow[] = [...skillCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skill, c]) => ({
      skill,
      requestedCount: c.requested,
      injectedCount: c.injected,
      recommendedCount: c.recommended,
      usedCount: c.used,
      injectedFromRequested: safeRatio(c.injected, c.requested),
      recommendedFromRequested: safeRatio(c.recommended, c.requested),
      usedFromRequested: safeRatio(c.used, c.requested),
      usedFromInjected: safeRatio(c.used, c.injected),
    }));
  return {
    totalTasks: total,
    stages,
    funnel: SKILL_STAGES.map((s) => stages[s]),
    rows,
    perSkill: rows,
    conversions: {
      injectedTaskRatio: safeRatio(stages.injected.taskCount, stages.injected.knownCount),
      recommendedTaskRatio: safeRatio(stages.recommended.taskCount, stages.recommended.knownCount),
      usedTaskRatio: safeRatio(stages.used.taskCount, stages.used.knownCount),
      usedFromRequested: safeRatio(stages.used.taskCount, stages.requested.taskCount),
      usedFromInjected: safeRatio(stages.used.taskCount, stages.injected.taskCount),
    },
  };
}

function buildTokens(tasks: readonly AnyTask[]): TokenCacheReport {
  const total = tasks.length;
  const fields = {} as Record<TokenFieldName, TokenFieldReport>;
  for (const field of TOKEN_FIELDS) {
    let known = 0;
    let omitted = 0;
    let sum: number | null = null;
    let zero = 0;
    for (const t of tasks) {
      if (omittedSet(t).has(field)) omitted++;
      const v = tokenValue(t, field);
      if (v !== null) {
        known++;
        sum = (sum ?? 0) + v;
        if (v === 0) zero++;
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
      reportedZeroCount: zero,
    };
  }
  let eligible = 0;
  let sumInput = 0;
  let sumCacheRead = 0;
  for (const t of tasks) {
    const input = tokenValue(t, "input");
    const cacheRead = tokenValue(t, "cacheRead");
    if (input === null || cacheRead === null) continue;
    eligible++;
    sumInput += input;
    sumCacheRead += cacheRead;
  }
  // Strictly from reported totals over eligible tasks — never session reuse.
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
    cost: toCostAggregate(tasks),
  };
}

function buildErrors(tasks: readonly AnyTask[]): { rows: ErrorCategoryRow[]; knownCategoryCount: number; boundaryViolationCount: number } {
  const total = tasks.length;
  const counts = new Map<string, number>();
  let known = 0;
  let boundary = 0;
  for (const t of tasks) {
    if (t.boundaryViolation === true) boundary++;
    const category = typeof t.errorCategory === "string" && t.errorCategory
      ? t.errorCategory
      : t.boundaryViolation === true
        ? "boundary_violation"
        : t.status === "failed" || t.status === "timed_out"
          ? "unknown"
          : null;
    if (!category) continue;
    known++;
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const rows: ErrorCategoryRow[] = [...counts.entries()]
    .map(([category, count]) => ({
      category,
      count,
      known,
      total,
      sampleDenominator: formatSampleDenominator(count, total),
      percent: safePercent(count, total),
      boundaryViolationCount: boundary,
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
  return { rows, knownCategoryCount: known, boundaryViolationCount: boundary };
}

function filterTasks(tasks: readonly SnapshotTaskSummary[], filter?: PerformanceFilter): AnyTask[] {
  const all = (tasks ?? []) as AnyTask[];
  if (!filter) return [...all];
  const nowMs = filter.nowMs ?? Date.now();
  return all.filter((t) => {
    if (filter.workspaceId !== undefined && t.workspaceId !== filter.workspaceId) return false;
    if (filter.instanceId !== undefined) {
      const inst = t.ownerInstanceId ?? t.instanceId;
      if (inst !== filter.instanceId) return false;
    }
    if (filter.rangeMs !== undefined && filter.rangeMs !== null && Number.isFinite(filter.rangeMs)) {
      const startedAt = finiteNum(t.startedAt) ?? finiteNum(t.executionStartedAt);
      if (startedAt === null) return false;
      if (startedAt < nowMs - filter.rangeMs) return false;
    }
    return true;
  });
}

function finalModelOf(t: AnyTask): string {
  return typeof t.actualModelUsed === "string" && t.actualModelUsed ? t.actualModelUsed
    : typeof t.modelUsed === "string" && t.modelUsed ? t.modelUsed : "unknown";
}
function multiModelTaskCount(tasks: readonly AnyTask[]): number {
  let count = 0;
  for (const t of tasks) {
    const attempts = Array.isArray(t.attempts) ? t.attempts : [];
    const models = new Set(attempts.map((a: AnyRecord) => a?.model).filter((m: unknown): m is string => typeof m === "string" && m.length > 0));
    if ([...models].some((m) => m !== finalModelOf(t))) count++;
  }
  return count;
}
function buildAttemptModels(tasks: readonly AnyTask[]): AttemptModelAggregate[] {
  interface Bucket { attemptCount: number; taskIds: Set<unknown>; completedCount: number; failedCount: number; timedOutCount: number; skippedCount: number; durations: number[] }
  const groups = new Map<string, Bucket>();
  for (const t of tasks) {
    for (const a of (Array.isArray(t.attempts) ? t.attempts : []) as AnyRecord[]) {
      const model = typeof a?.model === "string" && a.model ? a.model : "unknown";
      const b = groups.get(model) ?? { attemptCount: 0, taskIds: new Set(), completedCount: 0, failedCount: 0, timedOutCount: 0, skippedCount: 0, durations: [] };
      groups.set(model, b);
      b.attemptCount++; b.taskIds.add(t.taskId ?? t);
      if (a.status === "completed") b.completedCount++;
      else if (a.status === "failed") b.failedCount++;
      else if (a.status === "timed_out" || a.status === "timeout") b.timedOutCount++;
      else if (a.status === "skipped") b.skippedCount++;
      const d = finiteNum(a.durationMs); if (d !== null) b.durations.push(d);
    }
  }
  const totalAttempts = [...groups.values()].reduce((s, b) => s + b.attemptCount, 0);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([model, b]) => ({
    model, attemptCount: b.attemptCount, taskCount: b.taskIds.size,
    completedCount: b.completedCount, failedCount: b.failedCount, timedOutCount: b.timedOutCount, skippedCount: b.skippedCount,
    durationMsTotal: b.durations.length > 0 ? b.durations.reduce((s, v) => s + v, 0) : null,
    durationP50Ms: percentile(b.durations, 50),
    sampleDenominator: formatSampleDenominator(b.attemptCount, totalAttempts),
  }));
}

export function computePerformanceReport(
  tasks: SnapshotTaskSummary[],
  filter?: PerformanceFilter,
): PerformanceReport {
  const nowMs = filter?.nowMs ?? Date.now();
  const filtered = filterTasks(tasks, filter);
  const total = filtered.length;

  const modelGroups = new Map<string, AnyTask[]>();
  for (const t of filtered) {
    const model = finalModelOf(t);
    const group = modelGroups.get(model) ?? [];
    group.push(t);
    modelGroups.set(model, group);
  }
  const models: ModelPerformanceRow[] = [...modelGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, group]) => ({
      ...groupStats(group),
      model,
      multiModelTaskCount: multiModelTaskCount(group),
      taskCount: group.length,
      known: group.length,
      total,
      sampleDenominator: formatSampleDenominator(group.length, total),
    }));

  const roleGroups = new Map<string, AnyTask[]>();
  for (const t of filtered) {
    const role = typeof t.baseRole === "string" && t.baseRole
      ? t.baseRole
      : typeof t.role === "string" && t.role ? t.role : "unknown";
    const group = roleGroups.get(role) ?? [];
    group.push(t);
    roleGroups.set(role, group);
  }
  const roles: RolePerformanceRow[] = [...roleGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([baseRole, group]) => ({
      ...groupStats(group),
      role: baseRole,
      baseRole,
      multiModelTaskCount: multiModelTaskCount(group),
      taskCount: group.length,
      known: group.length,
      total,
      sampleDenominator: formatSampleDenominator(group.length, total),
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
    attemptModels: buildAttemptModels(filtered),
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
      totalErrors: errorCategories.reduce((s, r) => s + r.count, 0),
      boundaryViolationCount,
      knownCategoryCount,
      totalCount: total,
      sampleDenominator: formatSampleDenominator(knownCategoryCount, total),
    },
    timing: {
      queueMs: metricStats(filtered.map((t) => finiteNum(t.queueMs)), total),
      executionMs: metricStats(filtered.map((t) => finiteNum(t.executionMs)), total),
      durationMs: metricStats(filtered.map((t) => finiteNum(t.durationMs)), total),
      dependencyWaitMs: metricStats(filtered.map((t) => finiteNum(t.dependencyWaitMs)), total),
    },
    acceptance: "unobservable",
  };
}

export { EMPTY_TOKENS };
