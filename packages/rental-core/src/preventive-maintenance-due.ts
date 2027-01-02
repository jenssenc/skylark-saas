/** 仅根据已核原件观察单项目到期。计划修订和工单安排不推进基线，缺项与已证到期并列。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { businessDateKey, businessDateKeyFromIndex, businessDayIndex, isCalendarDateKey } from "./business-day";
import { addAccountingMonths } from "./asset-depreciation";
import { requestFingerprint } from "./postgres-idempotency";
import { preventiveCondition, type PreventiveBaseline, type PreventiveCondition, type PreventiveDue,
  type PreventiveGap, type PreventivePhase, type PreventiveProject, type PreventiveReading,
  type PreventiveSubject, type PreventiveTrigger } from "./preventive-maintenance";
import type { SystemRulesConfig } from "./tenant-bootstrap-contracts";

type Defaults = { version: number; fleet: SystemRulesConfig["fleet"] };

// 不四舍五入读数，也不把浮点尾差当成提前到期。计划和实测必须能由同一计量精度无损还原。
function scaled(value: number, precision: number) {
  const factor = 10 ** precision;
  const n = Math.round(value * factor);
  return Number.isSafeInteger(n) && n >= 0 && n / factor === value ? n : undefined;
}

export function preventiveConditions(project: PreventiveProject, category: string, defaults?: Defaults) {
  const { schedule } = project;
  const conditions: PreventiveCondition[] = [];
  if (schedule.source === "custom") conditions.push(...schedule.conditions);
  else {
    if (category !== "vehicle" || schedule.version !== defaults?.version)
      throw new ConflictException("车辆养护参数版本或当前品类已变化，请重新核对");
    if (schedule.source === "fleetMaintenance") {
      const row = defaults.fleet.maintenance;
      if (row.thresholdMonths > 0) conditions.push({ kind: "months", every: row.thresholdMonths, advance: row.advanceDays });
      if (row.thresholdMileage > 0) conditions.push({ kind: "meter", fieldCode: "usage_reading", unit: "km",
        precision: schedule.precision, every: row.thresholdMileage, advance: row.advanceKm, maxAgeDays: schedule.maxAgeDays });
    } else {
      if (project.workType !== "cleaning") throw new BadRequestException("车辆清洁参数只适用于清洁项目");
      const row = defaults.fleet.cleaning;
      if (row.thresholdDays > 0) conditions.push({ kind: "days", every: row.thresholdDays, advance: row.advanceDays });
      if (row.thresholdCount > 0) conditions.push({ kind: "rentals", every: row.thresholdCount, advance: row.advanceCount });
    }
  }
  const keys = new Set<string>();
  for (const row of conditions) {
    const key = row.kind === "meter" ? "meter:" + row.fieldCode : row.kind;
    if (keys.has(key) || !preventiveCondition.safeParse(row).success
      || row.kind === "meter" && (scaled(row.every, row.precision) === undefined || scaled(row.advance, row.precision) === undefined))
      throw new BadRequestException("同项目触发条件重复或周期、提前量和精度不匹配");
    keys.add(key);
  }
  if (!conditions.length) throw new BadRequestException("当前参数没有可核定的正周期，请明确设置养护条件");
  return conditions;
}

export interface PreventiveHistory {
  target: PreventiveSubject;
  registration?: PreventiveBaseline;
  inspections: Map<string, PreventiveBaseline>;
  readings: Map<string, PreventiveReading[]>;
  completed: Map<string, number>;
  rentalGap?: PreventiveGap;
  readingGap?: PreventiveGap;
  /** 同字段最后一次缺证。核定新基线之前的异常不跨周期覆盖后续原件。 */
  readingGaps?: Map<string, { at: number; reason: PreventiveGap }>;
}

function dueDate(at: string, zone: string, condition: Extract<PreventiveCondition, { kind: "months" | "days" }>) {
  if (condition.kind === "days") return businessDateKeyFromIndex(businessDayIndex(at, zone) + condition.every);
  // 每次以核定日为锚点。1 月 31 日加一个月落在 2 月末，不能滚到 3 月。
  const anchor = businessDateKey(at, zone);
  const month = addAccountingMonths(anchor.slice(0, 7), condition.every);
  const [year, number] = month.split("-").map(Number);
  const day = Math.min(Number(anchor.slice(8)), new Date(Date.UTC(year, number, 0)).getUTCDate());
  return month + "-" + String(day).padStart(2, "0");
}

function phase(remaining: number, advance: number): PreventivePhase {
  if (remaining < 0) return "overdue";
  if (!remaining) return "due";
  return remaining <= advance ? "upcoming" : "normal";
}

/** 验收也须从本周期起点核对整条读数链。初次登记没有读数时只核时序，不能把首个读数补成登记基线。 */
export function checkPreventiveReadings(condition: Extract<PreventiveCondition, { kind: "meter" }>,
  history: PreventiveHistory, baseline: PreventiveBaseline, at: string) {
  const start = Date.parse(baseline.at);
  const issue = history.readingGaps?.get(condition.fieldCode);
  const gap = history.readingGap ?? (issue && issue.at >= start ? issue.reason : undefined);
  if (gap) return { gap };
  let latest = baseline.readings.find(row => row.fieldCode === condition.fieldCode);
  let current = latest && scaled(latest.value, condition.precision);
  if (latest && (current === undefined || latest.unit !== condition.unit)) return { gap: "unit_mismatch" as const };
  const end = Date.parse(at);
  for (const row of history.readings.get(condition.fieldCode) ?? []) {
    const instant = Date.parse(row.collectedAt);
    if (instant < start) continue;
    if (instant > end || Date.parse(row.receivedAt) > end) return { gap: "history_missing" as const };
    const value = scaled(row.value, condition.precision);
    if (value === undefined || row.unit !== condition.unit) return { gap: "unit_mismatch" as const };
    if (latest && instant === Date.parse(latest.collectedAt) && value !== current) return { gap: "reading_ambiguous" as const };
    if (current !== undefined && value < current) return { gap: "reading_backwards" as const };
    latest = row;
    current = value;
  }
  if (!latest || current === undefined) return { gap: "reading_missing" as const };
  return { latest, current };
}

function trigger(condition: PreventiveCondition, history: PreventiveHistory, baseline: PreventiveBaseline | null,
  problem: PreventiveGap | undefined, at: string, zone: string): PreventiveTrigger {
  const result: PreventiveTrigger = { condition, phase: "insufficient", gap: null, dueDate: null, threshold: null,
    current: null, baselineReading: null, reading: null };
  const missing = (gap: PreventiveGap) => ({ ...result, gap });
  if (problem || !baseline) return missing(problem ?? "baseline_missing");
  if (condition.kind === "days" || condition.kind === "months") {
    const date = dueDate(baseline.at, zone, condition);
    if (!isCalendarDateKey(date)) return missing("history_missing");
    const remaining = Date.parse(date) / 86_400_000 - businessDayIndex(at, zone);
    return { ...result, dueDate: date, phase: phase(remaining, condition.advance) };
  }
  const start = Date.parse(baseline.at);
  if (condition.kind === "rentals") {
    if (history.rentalGap) return missing(history.rentalGap);
    let count = 0;
    for (const ended of history.completed.values()) if (ended > start && ended <= Date.parse(at)) count++;
    return { ...result, threshold: condition.every, current: count, phase: phase(condition.every - count, condition.advance) };
  }
  const chain = checkPreventiveReadings(condition, history, baseline, at);
  const initial = baseline.readings.find(row => row.fieldCode === condition.fieldCode);
  if (!initial) return missing(chain.gap ?? "reading_missing");
  const base = scaled(initial.value, condition.precision);
  const every = scaled(condition.every, condition.precision), lead = scaled(condition.advance, condition.precision);
  if (base === undefined || every === undefined || lead === undefined || !Number.isSafeInteger(base + every)
    || initial.unit !== condition.unit) return missing("unit_mismatch");
  result.baselineReading = initial;
  result.threshold = (base + every) / (10 ** condition.precision);
  if (chain.gap) return missing(chain.gap);
  const { current, latest } = chain;
  result.reading = latest;
  if (businessDayIndex(at, zone) - businessDayIndex(latest.collectedAt, zone) > condition.maxAgeDays) return missing("reading_stale");
  return { ...result, current: latest.value, phase: phase(base + every - current, lead) };
}

export function preventiveDue(scope: { tenantId: string; workspaceId: string }, planId: string, projectId: string,
  conditions: PreventiveCondition[], history: PreventiveHistory, baseline: PreventiveBaseline | null,
  problem: PreventiveGap | undefined, observedAt: string, zone: string, generation: number): PreventiveDue {
  const { target } = history;
  const triggers = conditions.map(row => trigger(row, history, baseline, problem, observedAt, zone));
  const gaps = [...new Set(triggers.flatMap(row => row.gap ? [row.gap] : []))];
  const states = new Set(triggers.map(row => row.phase));
  const phase = (["overdue", "due", "insufficient", "upcoming", "normal"] as const).find(item => states.has(item))!;
  // 草稿、发布修订与重扫均不形成新周期。后续周期只能由通过验收的项目原件推进。
  const cycleId = requestFingerprint([scope.tenantId, scope.workspaceId, planId, projectId, target.kind, target.id, generation]);
  return { target, projectId, cycleId, baseline, phase, gaps, triggers, generation, pendingRevision: null,
    executionRevision: 0, workOrderId: null, controlId: null, workStatus: null };
}
