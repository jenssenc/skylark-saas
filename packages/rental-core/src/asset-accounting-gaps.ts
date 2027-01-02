/** 缺口沿原服务、资金和登记时刻投影。月度与累计分别取交集，未知历史保持待核。 */
import { requestFingerprint } from "./postgres-idempotency";
import { businessDateKey } from "./business-day";

export interface AccountingGapEvidence {
  id: string;
  revision: string;
  from: string | null;
  until: string | null;
  recordedAt: string | null;
  registrations?: readonly string[];
}
type Range = { from: number; until: number };
export interface AccountingGapSource {
  code: string;
  basis: "service" | "cash";
  evidence: readonly AccountingGapEvidence[];
  ranges: readonly Range[];
  recordedPeriods: ReadonlyMap<string | null, readonly Range[]>;
  recordedThrough: number | null;
  revision: string;
}
interface GapFacts {
  gaps: ReadonlySet<string>;
  gapSources?: readonly AccountingGapSource[];
  gapLifetime?: { from: string | null; until: string | null };
}
const time = (value: string | null, fallback: number) => value === null ? fallback : Date.parse(value);
function mergeRanges(ranges: Range[]) {
  ranges.sort((a, b) => a.from - b.from || a.until - b.until);
  const merged: Range[] = [];
  for (const range of ranges) {
    const before = merged.at(-1);
    if (before && range.from <= before.until) before.until = Math.max(before.until, range.until);
    else merged.push({ ...range });
  }
  return merged;
}

/** 同池原件共用一份证据。相交区间只在内存并集一次，所有月份复用。 */
export function accountingGapSource(code: string, evidence: readonly AccountingGapEvidence[], zone: string,
  basis: AccountingGapSource["basis"] = "service"): AccountingGapSource {
  const ranges: Range[] = [];
  const recordedPeriods = new Map<string | null, Range[]>();
  let recordedThrough: number | null = evidence.length ? Number.NEGATIVE_INFINITY : null;
  for (const row of evidence) {
    const recorded = time(row.recordedAt, NaN);
    if (!Number.isFinite(recorded)) recordedThrough = null;
    else if (recordedThrough !== null) recordedThrough = Math.max(recordedThrough, recorded);
    let from = time(row.from, Number.NEGATIVE_INFINITY), until = time(row.until, Number.POSITIVE_INFINITY);
    if (Number.isNaN(from) || Number.isNaN(until) || until < from) {
      from = Number.NEGATIVE_INFINITY; until = Number.POSITIVE_INFINITY;
    }
    // 原服务允许零时长的一次性费用，按数据库毫秒精度保留该时点。
    if (from === until) until += 1;
    const range = { from, until };
    ranges.push(range);
    const months = new Set((row.registrations ?? (row.recordedAt ? [row.recordedAt] : []))
      .map(at => Number.isFinite(Date.parse(at)) ? businessDateKey(at, zone).slice(0, 7) : null));
    for (const month of months) {
      const period = recordedPeriods.get(month) ?? [];
      period.push(range);
      recordedPeriods.set(month, period);
    }
  }
  for (const [month, period] of recordedPeriods) recordedPeriods.set(month, mergeRanges(period));
  return { code, basis, evidence, ranges: mergeRanges(ranges), recordedPeriods, recordedThrough,
    revision: requestFingerprint({ code, basis, zone, evidence }) };
}

function lifetime(facts: GapFacts, source: AccountingGapSource) {
  // 退场后的收退款仍属于原经营对象，资金时点不受实物在册区间截断。
  if (source.basis === "cash") return { from: Number.NEGATIVE_INFINITY, until: Number.POSITIVE_INFINITY };
  const from = time(facts.gapLifetime?.from ?? null, Number.NEGATIVE_INFINITY);
  const until = time(facts.gapLifetime?.until ?? null, Number.POSITIVE_INFINITY);
  if (Number.isNaN(from) || Number.isNaN(until) || until < from)
    return { from: Number.NEGATIVE_INFINITY, until: Number.POSITIVE_INFINITY };
  return { from, until };
}
function knownRanges(source: AccountingGapSource, observedAt: string): readonly Range[] {
  if (!source.evidence.length) return [];
  if (!Number.isFinite(Date.parse(observedAt)) || source.recordedThrough === null || source.recordedThrough > Date.parse(observedAt))
    return [{ from: Number.NEGATIVE_INFINITY, until: Number.POSITIVE_INFINITY }];
  return source.ranges;
}

/** from/until 均为真实时刻，含起不含止。当前预览保留已登记的晚到原件，已结版本由期间快照保管。 */
export function accountingGapCodes(facts: GapFacts, from: number, until: number, observedAt: string) {
  const result = new Set(facts.gaps), sources = facts.gapSources ?? [];
  for (const source of sources) if (source.evidence.length) result.delete(source.code);
  for (const source of sources) {
    const effective = lifetime(facts, source), lo = Math.max(from, effective.from), hi = Math.min(until, effective.until);
    if (lo < hi && knownRanges(source, observedAt).some(range => range.from < hi && range.until > lo)) result.add(source.code);
  }
  return result;
}

/** 登记口径按原登记月列缺口，服务缺口同时核对该批真实生效区间。 */
export function accountingRecordedGapCodes(facts: GapFacts, month: string, observedAt: string) {
  const result = new Set(facts.gaps), sources = facts.gapSources ?? [];
  for (const source of sources) if (source.evidence.length) result.delete(source.code);
  for (const source of sources) {
    const effective = lifetime(facts, source);
    if (effective.from >= effective.until) continue;
    const ranges = !Number.isFinite(Date.parse(observedAt)) || source.recordedThrough === null || source.recordedThrough > Date.parse(observedAt)
      ? knownRanges(source, observedAt) : source.recordedPeriods.get(month) ?? [];
    if (ranges.some(range => range.from < effective.until && range.until > effective.from)) result.add(source.code);
  }
  return result;
}

/** 截至日累计仍有缺口时，原业务起点之前的可核回本可独立保留。未知起点返回负无穷。 */
export function firstAccountingGap(facts: GapFacts, until: number, observedAt: string) {
  let first = Number.POSITIVE_INFINITY;
  for (const source of facts.gapSources ?? []) {
    const effective = lifetime(facts, source), hi = Math.min(until, effective.until);
    for (const range of knownRanges(source, observedAt)) {
      const from = Math.max(range.from, effective.from);
      if (from < hi && range.until > effective.from) {
        if (!Number.isFinite(range.from)) return Number.NEGATIVE_INFINITY;
        first = Math.min(first, from);
      }
    }
  }
  return first;
}
