// Pure Performance view-model (zero DOM, Node-safe). G08: missing values
// render "Not reported" (never 0), measured $0.00 differs from
// "Subscription / Unknown", zero reasoning carries its caveat, cache hits
// come only from reported tokens, and no composite metric is produced.
import {
  formatCostDisplay,
  formatReasoningNote,
  formatSampleDenominator,
} from "../../metrics/stats.js";
import { formatDuration, formatShortDate, formatTokens } from "../format.js";
import type {
  AttemptModelAggregate,
  CostAggregate,
  MetricStats,
  ModelPerformanceRow,
  PerformanceReport,
  RolePerformanceRow,
  SkillStage,
  TokenFieldReport,
} from "../../snapshot/types.js";

export interface MetricDisplayRow {
  label: string;
  p50: number | null;
  p50Label: string;
  p95: number | null;
  p95Label: string;
  max: number | null;
  mean: number | null;
  meanLabel: string;
  sampleDenominator: string;
}

function msLabel(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? formatDuration(value) : "Not reported";
}
function numLabel(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "Not reported";
}
function pctLabel(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value}%` : "Not reported";
}

function metricRow(label: string, stats: MetricStats | undefined): MetricDisplayRow {
  return {
    label,
    p50: stats?.p50 ?? null,
    p50Label: msLabel(stats?.p50),
    p95: stats?.p95 ?? null,
    p95Label: msLabel(stats?.p95),
    max: stats?.max ?? null,
    mean: stats?.mean ?? null,
    meanLabel: msLabel(stats?.mean),
    sampleDenominator: stats
      ? formatSampleDenominator(stats.known, stats.total)
      : "0/0",
  };
}

function costDisplayOf(cost: CostAggregate | undefined): { label: string; kind: string; value: number | null } {
  if (!cost) return formatCostDisplay(null, undefined);
  if (cost.measuredCount > 0) return formatCostDisplay(cost.measuredTotalUsd, "measured");
  return formatCostDisplay(null, undefined);
}

export interface PerformanceAttemptModelRow {
  model: string;
  attemptCount: number;
  taskCount: number;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  skippedCount: number;
  durationMsTotal: number | null;
  durationMsTotalLabel: string;
  durationP50Ms: number | null;
  durationP50Label: string;
  sampleDenominator: string;
}

export interface PerformanceModelRow {
  model: string;
  multiModelTaskCount: number;
  multiModelCaveatLabel: string | null;
  role?: string;
  baseRole?: string;
  taskCount: number;
  sampleDenominator: string;
  statusCounts: Record<string, number>;
  completedCount: number;
  failedCount: number;
  timedOutCount: number;
  cancelledCount: number;
  needsInputCount: number;
  queue: MetricDisplayRow;
  execution: MetricDisplayRow;
  duration: MetricDisplayRow;
  dependencyWait: MetricDisplayRow;
  fallbackCount: number;
  fallbackKnown: number;
  fallbackRatio: number | null;
  fallbackLabel: string;
  costLabel: string;
  costKind: string;
  costValue: number | null;
  costMeasuredCount: number;
  costUnknownCount: number;
  costSampleDenominator: string;
  verificationOkCount: number;
  verificationKnown: number;
  verificationSampleDenominator: string;
  integrationSampleDenominator: string;
  integrationStates: Record<string, number>;
  errorCategories: Record<string, number>;
  acceptance: "unobservable";
}

function toModelRow(row: ModelPerformanceRow): PerformanceModelRow {
  const cost = costDisplayOf(row.cost);
  return {
    model: row.model,
    multiModelTaskCount: row.multiModelTaskCount ?? 0,
    multiModelCaveatLabel: (row.multiModelTaskCount ?? 0) > 0
      ? `includes cumulative usage from prior fallback attempts on ${row.multiModelTaskCount} task(s)`
      : null,
    taskCount: row.taskCount,
    sampleDenominator: formatSampleDenominator(row.known, row.total),
    statusCounts: { ...row.statusCounts },
    completedCount: row.completedCount,
    failedCount: row.failedCount,
    timedOutCount: row.timedOutCount,
    cancelledCount: row.cancelledCount,
    needsInputCount: row.needsInputCount,
    queue: metricRow("Queue", row.queueMs),
    execution: metricRow("Execution", row.executionMs),
    duration: metricRow("Duration", row.durationMs),
    dependencyWait: metricRow("Dependency wait", row.dependencyWaitMs),
    fallbackCount: row.fallbackCount,
    fallbackKnown: row.fallbackKnown,
    fallbackRatio: row.fallbackRatio,
    fallbackLabel: pctLabel(row.fallbackRatio === null ? null : Math.round(row.fallbackRatio * 1000) / 10),
    costLabel: cost.label,
    costKind: cost.kind,
    costValue: cost.value,
    costMeasuredCount: row.cost.measuredCount,
    costUnknownCount: row.cost.unknownCount,
    costSampleDenominator: formatSampleDenominator(row.cost.totalKnown, row.cost.total),
    verificationOkCount: row.verification.okCount,
    verificationKnown: row.verification.known,
    verificationSampleDenominator: formatSampleDenominator(row.verification.known, row.verification.total),
    integrationSampleDenominator: formatSampleDenominator(row.integration.known, row.integration.total),
    integrationStates: { ...row.integration.states },
    errorCategories: { ...row.errorCategories },
    acceptance: "unobservable",
  };
}

function toRoleRow(row: RolePerformanceRow): PerformanceModelRow {
  return { ...toModelRow({ ...row, model: row.baseRole }), role: row.role, baseRole: row.baseRole };
}

function toAttemptRow(row: AttemptModelAggregate): PerformanceAttemptModelRow {
  return {
    model: row.model,
    attemptCount: row.attemptCount ?? 0,
    taskCount: row.taskCount ?? 0,
    completedCount: row.completedCount ?? 0,
    failedCount: row.failedCount ?? 0,
    timedOutCount: row.timedOutCount ?? 0,
    skippedCount: row.skippedCount ?? 0,
    durationMsTotal: row.durationMsTotal ?? null,
    durationMsTotalLabel: msLabel(row.durationMsTotal ?? null),
    durationP50Ms: row.durationP50Ms ?? null,
    durationP50Label: msLabel(row.durationP50Ms ?? null),
    sampleDenominator: row.sampleDenominator || formatSampleDenominator(row.attemptCount ?? 0, row.attemptCount ?? 0),
  };
}

export interface SkillStageRow {
  stage: SkillStage;
  label: string;
  knownCount: number | null;
  totalCount: number | null;
  knownLabel: string;
  sampleDenominator: string;
  taskCount: number | null;
  assignmentCount: number | null;
  distinctSkills: number | null;
}

export interface SkillFunnelDisplayRow {
  skill: string;
  requestedCount: number;
  injectedCount: number;
  recommendedCount: number;
  usedCount: number;
  injectedFromRequested: number | null;
  injectedFromRequestedLabel: string;
  recommendedFromRequested: number | null;
  recommendedFromRequestedLabel: string;
  usedFromRequested: number | null;
  usedFromRequestedLabel: string;
  usedFromInjected: number | null;
  usedFromInjectedLabel: string;
}

export interface TokenFieldDisplayRow {
  field: string;
  knownCount: number;
  omittedCount: number;
  missingCount: number;
  totalCount: number;
  sampleDenominator: string;
  total: number | null;
  totalLabel: string;
  reportedZeroCount: number;
}

export interface GoUsageWindowRow {
  status: string;
  percent: number;
  resetsAt: string | null;
  resetLabel: string;
}

export interface GoAccountRow {
  id: string;
  label: string;
  active: boolean;
  healthy: boolean;
  bottleneckPercent: number | null;
  bottleneckLabel: string;
  rolling: GoUsageWindowRow | null;
  weekly: GoUsageWindowRow | null;
  monthly: GoUsageWindowRow | null;
  usageAvailable: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function firstNonEmptyArray(...candidates: unknown[]): unknown[] {
  for (const candidate of candidates) {
    const items = asArray(candidate);
    if (items.length > 0) return items;
  }
  return [];
}
function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
const MAX_ACCOUNT_TEXT = 64;
function cappedText(value: unknown): string | null {
  const plain = str(value);
  return plain === null ? null : plain.slice(0, MAX_ACCOUNT_TEXT);
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toUsageWindow(value: unknown): GoUsageWindowRow | null {
  const rec = asRecord(value);
  if (rec === null) return null;
  const percent = num(rec.percent);
  if (percent === null) return null;
  const resetsAt = str(rec.resetsAt);
  return {
    status: str(rec.status) ?? "unknown",
    percent,
    resetsAt,
    resetLabel: formatShortDate(resetsAt),
  };
}

/** Whitelist projection of displayed Go accounts: credential material is never copied. */
export function toGoAccountRows(doctor: unknown): GoAccountRow[] {
  const rec = asRecord(doctor);
  if (rec === null) return [];
  const raw = firstNonEmptyArray(rec.opencodeGoAccounts, rec.goAccounts, rec.accounts);
  const rows: GoAccountRow[] = [];
  for (const entry of raw) {
    const account = asRecord(entry);
    if (account === null) continue;
    const id = cappedText(account.id);
    if (id === null) continue;
    const bottleneck = num(account.bottleneckPercent);
    const rolling = toUsageWindow(account.rolling);
    const weekly = toUsageWindow(account.weekly);
    const monthly = toUsageWindow(account.monthly);
    rows.push({
      id,
      label: cappedText(account.label) ?? "",
      active: account.active === true,
      healthy: account.healthy === true,
      bottleneckPercent: bottleneck,
      bottleneckLabel: bottleneck === null ? "Not reported" : `${bottleneck}%`,
      rolling,
      weekly,
      monthly,
      usageAvailable: rolling !== null || weekly !== null || monthly !== null || bottleneck !== null,
    });
  }
  return rows;
}

export interface PerformanceViewModel {
  available: boolean;
  asOf: number | null;
  totalTasks: number | null;
  totalTasksLabel: string;
  totalTokens: number | null;
  totalTokensLabel: string;
  costMeasuredCount: number;
  models: PerformanceModelRow[];
  attemptModels: PerformanceAttemptModelRow[];
  roles: PerformanceModelRow[];
  skillStages: SkillStageRow[];
  skillsStages: SkillStageRow[];
  skills: SkillStageRow[];
  skillFunnel: SkillFunnelDisplayRow[];
  funnel: SkillFunnelDisplayRow[];
  tokens: TokenFieldDisplayRow[];
  tokenFields: TokenFieldDisplayRow[];
  reasoningLabel: string;
  reasoningKind: string;
  reasoningZeroCount: number | null;
  reasoningOmittedCount: number | null;
  cacheHitRatePercent: number | null;
  cacheHitLabel: string;
  cacheSampleDenominator: string;
  cacheEligibleCount: number | null;
  costLabel: string;
  costKind: string;
  costValue: number | null;
  costSampleDenominator: string;
  errorCategories: Array<{ category: string; count: number; sampleDenominator: string; percent: number | null; percentLabel: string }>;
  accounts: GoAccountRow[];
  goAccounts: GoAccountRow[];
  accountsAvailable: boolean;
  acceptance: "unobservable";
}

const STAGE_ORDER: SkillStage[] = ["requested", "injected", "recommended", "used"];
const SKILL_STAGE_LABELS: Record<SkillStage, string> = {
  requested: "Requested",
  injected: "Injected (active in prompt)",
  recommended: "Recommended (native catalog)",
  used: "Native skill tool calls",
};

export function buildPerformanceViewModel(
  report: PerformanceReport | null,
  doctor: unknown | null,
): PerformanceViewModel {
  const accounts = toGoAccountRows(doctor ?? null);
  const stageRows: SkillStageRow[] = STAGE_ORDER.map((stage) => {
    const stats = report?.skills?.stages?.[stage];
    return {
      stage,
      label: SKILL_STAGE_LABELS[stage],
      knownCount: stats ? stats.knownCount : null,
      totalCount: stats ? stats.totalCount : null,
      knownLabel: numLabel(stats?.knownCount ?? null),
      sampleDenominator: stats
        ? formatSampleDenominator(stats.knownCount, stats.totalCount)
        : "Not reported",
      taskCount: stats ? stats.taskCount : null,
      assignmentCount: stats ? stats.assignmentCount : null,
      distinctSkills: stats ? stats.distinctSkills : null,
    };
  });
  const funnelRows: SkillFunnelDisplayRow[] = (report?.skills?.rows ?? report?.skills?.perSkill ?? []).map((row) => ({
    skill: row.skill,
    requestedCount: row.requestedCount,
    injectedCount: row.injectedCount,
    recommendedCount: row.recommendedCount,
    usedCount: row.usedCount,
    injectedFromRequested: row.injectedFromRequested,
    injectedFromRequestedLabel: pctLabel(row.injectedFromRequested === null ? null : Math.round(row.injectedFromRequested * 1000) / 10),
    recommendedFromRequested: row.recommendedFromRequested,
    recommendedFromRequestedLabel: pctLabel(row.recommendedFromRequested === null ? null : Math.round(row.recommendedFromRequested * 1000) / 10),
    usedFromRequested: row.usedFromRequested,
    usedFromRequestedLabel: pctLabel(row.usedFromRequested === null ? null : Math.round(row.usedFromRequested * 1000) / 10),
    usedFromInjected: row.usedFromInjected,
    usedFromInjectedLabel: pctLabel(row.usedFromInjected === null ? null : Math.round(row.usedFromInjected * 1000) / 10),
  }));

  const tokensReport = report?.tokens ?? null;
  const tokenRows: TokenFieldDisplayRow[] = tokensReport
    ? (Object.values(tokensReport.fields ?? {}) as TokenFieldReport[]).map((field) => ({
        field: String(field.field ?? ""),
        knownCount: field.knownCount ?? 0,
        omittedCount: field.omittedCount ?? 0,
        missingCount: field.missingCount ?? 0,
        totalCount: field.totalCount ?? 0,
        sampleDenominator: formatSampleDenominator(field.knownCount ?? 0, field.totalCount ?? 0),
        total: field.total ?? null,
        totalLabel: numLabel(field.total ?? null),
        reportedZeroCount: field.reportedZeroCount ?? 0,
      }))
    : [];
  // Token rows in canonical field order when present.
  const FIELD_ORDER = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
  tokenRows.sort((a, b) => FIELD_ORDER.indexOf(a.field) - FIELD_ORDER.indexOf(b.field));
  let totalTokens: number | null = null;
  for (const row of tokenRows) {
    if (row.total !== null) totalTokens = (totalTokens ?? 0) + row.total;
  }

  let reasoningLabel = "Not reported";
  let reasoningKind = "omitted";
  if (tokensReport) {
    if (typeof tokensReport.reasoningZeroLabel === "string" && tokensReport.reasoningZeroLabel.length > 0) {
      reasoningLabel = tokensReport.reasoningZeroLabel;
      reasoningKind = tokensReport.reasoningZeroCount > 0 ? "reported_zero" : "reported";
    } else {
      const note = formatReasoningNote(tokensReport.reasoning?.total ?? null, tokensReport.reasoning?.total === null);
      reasoningLabel = note.label;
      reasoningKind = note.kind;
    }
  }
  const cacheRate = tokensReport?.cacheHitRatePercent ?? tokensReport?.cacheHitPercent ?? null;
  const aggregateCost = tokensReport ? costDisplayOf(tokensReport.cost) : formatCostDisplay(null, undefined);

  return {
    available: report !== null,
    asOf: report?.asOf ?? null,
    totalTasks: report?.totalTasks ?? null,
    totalTasksLabel: numLabel(report?.totalTasks ?? null),
    totalTokens,
    totalTokensLabel: formatTokens(totalTokens),
    costMeasuredCount: tokensReport?.cost.measuredCount ?? 0,
    models: (report?.models ?? report?.byModel ?? []).map(toModelRow),
    attemptModels: (report?.attemptModels ?? []).map(toAttemptRow),
    roles: (report?.roles ?? report?.byRole ?? []).map(toRoleRow),
    skillStages: stageRows,
    skillsStages: stageRows,
    skills: stageRows,
    skillFunnel: funnelRows,
    funnel: funnelRows,
    tokens: tokenRows,
    tokenFields: tokenRows,
    reasoningLabel,
    reasoningKind,
    reasoningZeroCount: tokensReport?.reasoningZeroCount ?? null,
    reasoningOmittedCount: tokensReport?.reasoningOmittedCount ?? null,
    cacheHitRatePercent: cacheRate,
    cacheHitLabel: pctLabel(cacheRate),
    cacheSampleDenominator: tokensReport
      ? (tokensReport.cacheSampleDenominator || formatSampleDenominator(tokensReport.cacheEligibleCount, tokensReport.totalTasks))
      : "Not reported",
    cacheEligibleCount: tokensReport?.cacheEligibleCount ?? null,
    costLabel: aggregateCost.label,
    costKind: aggregateCost.kind,
    costValue: aggregateCost.value,
    costSampleDenominator: tokensReport
      ? formatSampleDenominator(tokensReport.cost.totalKnown, tokensReport.cost.total)
      : "Not reported",
    errorCategories: (report?.errorCategories ?? report?.errors ?? []).map((row) => ({
      category: row.category,
      count: row.count,
      sampleDenominator: formatSampleDenominator(row.known, row.total),
      percent: row.percent,
      percentLabel: pctLabel(row.percent),
    })),
    accounts,
    goAccounts: accounts,
    accountsAvailable: doctor !== null && doctor !== undefined,
    acceptance: "unobservable",
  };
}
