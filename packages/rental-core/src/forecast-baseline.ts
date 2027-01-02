/** 固定输入的可解释日基准与前向回测。只预测已观察预约创建，不重算库存或采用经营动作。 */
import { BadRequestException } from "@nestjs/common";
import { businessDateKeyFromIndex, businessDayIndex, businessInstantAt } from "./business-day";
import { roundMoney } from "./money";
import type { ForecastBacktestGap, ForecastBacktestPoint, ForecastEvaluation, ForecastMethod, ForecastMetric, ForecastOriginEstimate, ForecastSeries, ForecastSourceRun } from "./forecast";

interface Event { day: number; knownAt: number; value: number }
interface MetricEvents {
  metric: ForecastMetric; events: Event[]; unavailableDays: Set<number>; gaps: Set<string>;
  versions: Map<string, number>; unverifiedVersionAt?: number;
}
const average = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const six = (value: number) => Math.round(value * 1000000) / 1000000;
const midnight = (day: number, zone: string) => businessInstantAt(businessDateKeyFromIndex(day), 0, zone);
const keyOf = (metric: Omit<ForecastMetric, "key">) => JSON.stringify([metric.kind, metric.itemGroupId, metric.unit, metric.currency, metric.taxRate]);
function metricEvents(input: ForecastSourceRun["input"]) {
  const found = new Map<string, MetricEvents>();
  const get = (metric: Omit<ForecastMetric, "key">) => {
    const key = keyOf(metric);
    let result = found.get(key);
    if (!result) { result = { metric: { key, ...metric }, events: [], unavailableDays: new Set(), gaps: new Set(), versions: new Map() }; found.set(key, result); }
    return result;
  };
  const orders = get({ kind: "bookings", itemGroupId: null, unit: "order", currency: null, taxRate: null });
  const requested = new Set(input.itemGroupIds);
  const missingPrice = new Set<number>(), missingModel = new Set<number>();
  const missingUnits=new Map<string,Set<number>>(), missingTax=new Map<string,Set<number>>();
  const markUnknown=(target:Map<string,Set<number>>,key:string,day:number)=>{
    const days=target.get(key) ?? new Set<number>();
    days.add(day);target.set(key,days);
  };
  for (const row of input.orders) {
    const day = businessDayIndex(row.createdAt, input.timeZone), knownAt = row.knownAt ? Date.parse(row.knownAt) : NaN;
    if (!Number.isFinite(knownAt) || knownAt < Date.parse(row.createdAt) || knownAt > Date.parse(input.asOf)
      || !row.lines.length || row.gaps.includes("quote_scope_limited") || row.gaps.includes("original_quote_unverified")) {
      orders.unavailableDays.add(day); orders.gaps.add("original_booking_unverified"); continue;
    }
    orders.events.push({ day, knownAt, value: 1 });
    const quantities = new Map<string, { metric: MetricEvents; value: number }>();
    for (const line of row.lines) {
      if (!line.itemGroupId) missingModel.add(day);
      if (!line.itemGroupId || !requested.has(line.itemGroupId)) continue;
      const metric = get({ kind: "requested_quantity", itemGroupId: line.itemGroupId,
        unit: line.unit ?? "unknown", currency: null, taxRate: null });
      if (!line.unit || !line.inventoryMode) {
        metric.unavailableDays.add(day); metric.gaps.add("historical_unit_missing");
        markUnknown(missingUnits,line.itemGroupId,day);continue;
      }
      const sum = quantities.get(metric.metric.key) ?? { metric, value: 0 };
      sum.value += line.quantity; quantities.set(metric.metric.key, sum);
    }
    for (const { metric, value } of quantities.values()) metric.events.push({ day, knownAt, value });
    if (row.price) {
      const { currency, taxRate, rentalAmount } = row.price;
      const rent = get({ kind: "quoted_rent", itemGroupId: null, unit: "currency", currency, taxRate });
      // 同一计价方案可以引用不同的空间基础价。旧快照缺该证据时不猜版本，也不抹掉已知租金。
      const { pricingPlanVersion, ruleVersion, priceVersionId, priceVersion } = row.price;
      if (priceVersionId && priceVersion) {
        const version = JSON.stringify([pricingPlanVersion, ruleVersion, priceVersionId, priceVersion]);
        rent.versions.set(version, Math.min(knownAt, rent.versions.get(version) ?? Infinity));
      } else {
        rent.unverifiedVersionAt = Math.min(knownAt, rent.unverifiedVersionAt ?? Infinity);
        rent.gaps.add("original_price_version_missing");
      }
      if (taxRate === null) {
        rent.unavailableDays.add(day); rent.gaps.add("historical_tax_basis_missing");
        markUnknown(missingTax,currency,day);
      }
      else rent.events.push({ day, knownAt, value: rentalAmount });
    } else { missingPrice.add(day); orders.gaps.add("some_original_prices_missing"); }
  }
  for (const itemGroupId of input.itemGroupIds) if (![...found.values()].some(s => s.metric.itemGroupId === itemGroupId)) {
    const absent = get({ kind: "requested_quantity", itemGroupId, unit: "unknown", currency: null, taxRate: null });
    absent.gaps.add("model_history_missing");
  }
  // 一份缺模型或缺原报价的原单可能属于任一选中型号或币种，不能让它在其他序列变成零。
  const unknown = [...orders.unavailableDays];
  for (const series of found.values()) {
    for (const day of unknown) series.unavailableDays.add(day);
    if (unknown.length) series.gaps.add("original_booking_unverified");
    if (series.metric.kind === "quoted_rent") {
      for (const day of missingPrice) series.unavailableDays.add(day);
      if (missingPrice.size) series.gaps.add("original_price_missing");
      // 同币种的税依据未知时，不能在任一已知税口径序列中把该原报价算作零。
      const days=series.metric.currency ? missingTax.get(series.metric.currency) : undefined;
      if (days?.size) {
        for (const day of days) series.unavailableDays.add(day);
        series.gaps.add("historical_tax_basis_missing");
      }
    }
    if (series.metric.kind === "requested_quantity") {
      for (const day of missingModel) series.unavailableDays.add(day);
      if (missingModel.size) series.gaps.add("historical_model_missing");
      // 型号已知、单位缺失的数量仍可能属于它的任一单位，不能只隔离 unknown 分组。
      const days=series.metric.itemGroupId ? missingUnits.get(series.metric.itemGroupId) : undefined;
      if (days?.size) {
        for (const day of days) series.unavailableDays.add(day);
        series.gaps.add("historical_unit_missing");
      }
    }
    if (series.versions.size > 1) series.gaps.add("pricing_or_rule_version_changed");
  }
  return [...found.values()].sort((a, b) => a.metric.key.localeCompare(b.metric.key));
}
function trail(events: Event[], start: number, before: number, knownAt: number, unknown: Set<number>) {
  // 首笔收据可能在原订单发生数周后才齐全。即使那天已移出训练窗口，
  // 当时也得有一笔不晚于窗口起点的可知原件，才能把后续空白日判为零。
  if (!events.some(event => event.day <= start && event.knownAt <= knownAt)) return null;
  const values = new Array<number>(before - start).fill(0);
  if ([...unknown].some(day => start <= day && day < before)) return null;
  for (const event of events) if (event.day >= start && event.day < before) {
    // 固定输入中已能证实该日有迟到原件；在较早原点不能把未核全的日值当作零或部分总数。
    if (event.knownAt > knownAt) return null;
    values[event.day - start] += event.value;
  }
  return values;
}
function predictions(history: number[], targetOffset: number) {
  const n = history.length;
  if (n < 28) return null;
  const baseline = average(history.slice(-7));
  const weekday = [7, 14, 21, 28].map(offset => history[n + targetOffset - offset]);
  return { baseline, candidate: average(weekday) };
}
const maxOrigins = 35, minSamples = 7;
function residualWidth(values: number[]) {
  if (values.length < minSamples) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
}
type Fold = ForecastBacktestPoint & { assessment: NonNullable<ForecastBacktestPoint["assessment"]> };
interface Result { origin: number; knownAt: number; point: Fold }
const mae = (rows: Result[], key: "baseline" | "candidate") => average(rows.map(({ point }) => Math.abs(point[key] - point.actual)));

/** 每个原点重新切分它自己的历史。较早的多日预测有可能覆盖验证期，
 * 只有在分界日之前已完整可知的目标日才能参与前段比较。 */
function decide(prior: Result[], origin: number, at: number, horizon: number, zone: string) {
  const known = prior.filter(row => row.origin >= origin - maxOrigins && row.knownAt <= at);
  const samples = Array.from({ length: horizon }, () => [] as number[]);
  for (const row of known) samples[row.point.horizonDay - 1].push(row.point.assessment.absoluteError);
  const unvalidated = samples.findIndex(values => values.length < minSamples);
  const validated = unvalidated < 0 ? horizon : unvalidated;
  const origins = [...new Set(known.map(r => r.origin))];
  const split = origins[Math.floor(origins.length / 2)] ?? origin;
  const boundary = midnight(split, zone);
  const selection = known.filter(r => r.origin < split && r.knownAt <= boundary);
  const validation = known.filter(r => r.origin >= split);
  const independent = selection.length > 0 && validation.length > 0;
  const improved = (rows: Result[]) => mae(rows, "candidate") < mae(rows, "baseline");
  const candidate = validated === horizon && independent && improved(selection) && improved(validation);
  const method: ForecastMethod = candidate ? "same_weekday_4_week_mean" : "trailing_7_day_mean";
  return { method, samples, validated, selection, validation, independent };
}

function estimate(history: number[], offset: number, choice: ReturnType<typeof decide>, round: (n: number) => number) {
  const { baseline, candidate } = predictions(history, offset)!;
  const value = round(choice.method === "same_weekday_4_week_mean" ? candidate : baseline);
  const samples = choice.samples[offset], width = residualWidth(samples);
  const estimate: ForecastOriginEstimate = {
    method: choice.method, value, selectionSamples: choice.selection.length, validationSamples: choice.validation.length,
    intervalSamples: samples.length, lower: width === null ? null : round(Math.max(0, value - width)),
    upper: width === null ? null : round(value + width)
  };
  return { baseline: round(baseline), candidate: round(candidate), estimate };
}

function projectSeries(metric: MetricEvents, first: number, before: number, cutoff: number, horizon: number, zone: string): ForecastSeries {
  const { events, unavailableDays, gaps } = metric;
  const round = metric.metric.kind === "quoted_rent" ? roundMoney : six;
  const knownThrough = new Map<number, number>();
  for (const event of events) knownThrough.set(event.day, Math.max(knownThrough.get(event.day) ?? 0, event.knownAt));
  const actualKnownAt = (day: number) => Math.max(midnight(day + 1, zone), knownThrough.get(day) ?? 0);
  if (events.some(event => event.knownAt > midnight(event.day + 1, zone))) gaps.add("late_original_booking_evidence");
  // 不能让稍后才出现的计价版本改变先前原点的选模或校准。
  const changedAt = [...metric.versions.values()].sort((a, b) => a - b)[1] ?? Infinity;
  const versionGapAt = (instant: number) => changedAt <= instant ? "pricing_or_rule_version_changed" as const
    : (metric.unverifiedVersionAt ?? Infinity) <= instant ? "original_price_version_missing" as const : undefined;
  const missing: ForecastBacktestGap[] = [];
  const output: ForecastSeries = { metric: metric.metric, state: "insufficient", selected: "none", validatedHorizonDays: 0,
    observed: [], forecast: [], backtest: [], backtestGaps: missing, quality: { observations: 0, meanAbsoluteError: null, meanBias: null,
      baselineMeanAbsoluteError: null, candidateMeanAbsoluteError: null, empiricalCoverage: null, intervalObservations: 0, intervalHits: 0 }, gaps: [] };
  // 没有确证的开业或采集起点时，不把第一笔以前的空白天补成零。
  const start = Math.max(first, Math.min(...events.map(e => e.day)));
  const actuals = start < before ? trail(events, start, before, cutoff, new Set()) : null;
  for (let day = first; day < before; day++) output.observed.push({ date: businessDateKeyFromIndex(day),
    value: actuals && day >= start && !unavailableDays.has(day) ? round(actuals[day - start]) : null });
  if (start > first) gaps.add("history_before_first_observation_unknown");
  if (!actuals || before - start < 28 + minSamples) gaps.add("insufficient_rolling_history");
  if (!actuals || before - start <= 28) { output.gaps = [...gaps].sort(); return output; }

  // 先按时间生成当时点估计，再连接实际观察。每个原点只读取此前 35 个原点的已知结果。
  // 保留报告窗口之前的校准历史，避免仅延长报告结束日就改变同一历史原点。
  const reportFrom = before - maxOrigins;
  const prior: Result[] = [];
  for (let origin = start + 28; origin < before; origin++) {
    const originAt = midnight(origin, zone);
    const versionGap = versionGapAt(originAt);
    const history = versionGap ? null : trail(events, origin - 28, origin, originAt, unavailableDays);
    const choice = history && decide(prior, origin, originAt, horizon, zone);
    for (let offset = 0; offset < horizon && origin + offset < before; offset++) {
      const target = origin + offset;
      const keys = { origin: businessDateKeyFromIndex(origin), date: businessDateKeyFromIndex(target), horizonDay: offset + 1 };
      if (!history || !choice) {
        if (origin >= reportFrom) missing.push({ ...keys, reason: versionGap ?? "training_day_unverified" });
        continue;
      }
      const predicted = estimate(history, offset, choice, round);
      const actual = output.observed[target - first].value, knownAt = actualKnownAt(target);
      if (actual === null || knownAt > cutoff) {
        if (origin >= reportFrom) missing.push({ ...keys, reason: "target_day_unverified",
          baseline: predicted.baseline, candidate: predicted.candidate, estimate: predicted.estimate });
        continue;
      }
      const { lower, upper, value } = predicted.estimate;
      const bias = six(value - actual);
      const point: Fold = { ...keys, actual, baseline: predicted.baseline, candidate: predicted.candidate,
        assessment: { ...predicted.estimate, actualKnownAt: new Date(knownAt).toISOString(), bias, absoluteError: Math.abs(bias),
          covered: lower === null || upper === null ? null : lower <= actual && actual <= upper, includedInQuality: false } };
      prior.push({ origin, knownAt, point });
      if (origin >= reportFrom) output.backtest.push(point);
    }
    while (prior.length && prior[0].origin <= origin - maxOrigins) prior.shift();
  }
  const choice = decide(prior, before, cutoff, horizon, zone);
  output.validatedHorizonDays = choice.validated;
  if (choice.validated < horizon) gaps.add("requested_horizon_not_validated");
  if (!choice.independent) gaps.add("independent_validation_missing");
  if (choice.validated === horizon && choice.independent) {
    // 汇总验证段每个原点当时实际选用的预测，最终选择不能改写历史误差。
    const { validation } = choice;
    let intervalObservations = 0, intervalHits = 0;
    for (const { point } of validation) {
      point.assessment.includedInQuality = true;
      if (point.assessment.covered !== null) {
        intervalObservations++;
        if (point.assessment.covered) intervalHits++;
      }
    }
    output.quality = { observations: validation.length,
      meanAbsoluteError: six(average(validation.map(r => r.point.assessment.absoluteError))),
      meanBias: six(average(validation.map(r => r.point.assessment.bias))),
      baselineMeanAbsoluteError: six(mae(validation, "baseline")), candidateMeanAbsoluteError: six(mae(validation, "candidate")),
      intervalObservations, intervalHits, empiricalCoverage: intervalObservations ? six(intervalHits / intervalObservations) : null };
  }
  const current = trail(events, before - 28, before, cutoff, unavailableDays);
  if (!current) gaps.add("training_day_unverified");
  if (current && !versionGapAt(cutoff) && choice.validated === horizon && choice.independent) {
    output.selected = choice.method;
    output.state = choice.method === "same_weekday_4_week_mean" ? "forecast" : "baseline";
    if (output.state === "baseline") gaps.add("candidate_not_better_than_baseline");
    for (let offset = 0; offset < horizon; offset++) {
      const p = estimate(current, offset, choice, round);
      const { value, lower, upper, intervalSamples } = p.estimate;
      output.forecast.push({ date: businessDateKeyFromIndex(before + offset), value, baseline: p.baseline,
        lower, upper, intervalSamples, interval: lower === null ? "unavailable" : "empirical_absolute_residual" });
    }
  }
  output.gaps = [...gaps].sort(); return output;
}
export function evaluateForecast(run: ForecastSourceRun, horizonDays: number): ForecastEvaluation {
  if (!Number.isSafeInteger(horizonDays) || horizonDays < 1 || horizonDays > 7) throw new BadRequestException("首批验证窗口为1至7天");
  const input = run.input, zone = input.timeZone, first = businessDayIndex(input.from, zone), before = businessDayIndex(input.before, zone);
  if (midnight(first, zone) !== Date.parse(input.from) || midnight(before, zone) !== Date.parse(input.before))
    throw new BadRequestException("日预测输入必须覆盖完整营业日");
  if (midnight(before, zone) !== midnight(businessDayIndex(input.asOf, zone), zone))
    throw new BadRequestException("首批预测从固定截止的最近完整营业日开始，不跨空白历史外推");
  const metrics = metricEvents(input), series = metrics.map(m => projectSeries(m, first, before, Date.parse(input.asOf), horizonDays, zone));
  return { version: "rental-forecast-baseline-1", sourceRunId: run.runId, sourceInputSha256: run.inputSha256,
    cutoff: input.asOf, timeZone: zone, horizonDays, maxValidatedHorizonDays: Math.max(0, ...series.map(s => s.validatedHorizonDays)),
    parameters: { granularity: "business_day", trainingDays: 28, baselineDays: 7, weekdaySamples: 4,
      maxOrigins, minOriginsPerHorizon: minSamples, residualQuantile: 0.9, intervalGuarantee: "empirical_only", samplePolicy: "complete_known_day_3",
      evaluationPolicy: "rolling_origin_1", pricePolicy: "frozen_price_version_1" },
    target: "observed_visible_booking_creation", series,
    gaps: ["observed_bookings_are_not_total_demand", "no_automatic_business_action",
      ...(input.orders.some(o => o.lifecycle === null) ? ["some_historical_lifecycle_unavailable"] : [])] };
}
