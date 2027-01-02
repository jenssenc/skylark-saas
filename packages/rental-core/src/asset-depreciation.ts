/** 仅用于管理核算。起点日计入、退出当日停止。变更从新起点接续已有净值，历史政策不可重算。 */
import { ConflictException } from "@nestjs/common";
import type { AssetDepreciation, AssetDepreciationPolicy, AssetPayback, AssetPeriodEntry } from "./asset-accounting-period";
import { businessDateKey, businessInstantAt, isCalendarDateKey } from "./business-day";
import { cumulativeCents } from "./acquisition-cost-basis";
import { sumMoney } from "./money";

export function addAccountingMonths(month: string, by: number) {
  const year = Number(month.slice(0, 4)), index = Number(month.slice(5)) - 1 + by;
  const date = new Date(Date.UTC(year, index, 1));
  if (!(date.getUTCFullYear() >= 1000 && date.getUTCFullYear() <= 9999)) throw new ConflictException("经营期间超出可核算范围");
  return date.toISOString().slice(0, 7);
}
export const periodInstant = (month: string, zone: string) => new Date(businessInstantAt(month + "-01", 0, zone)).toISOString();
const nextDay = (day: string) => new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString().slice(0,10);
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
const cents = (amount: number) => BigInt(Math.round(sumMoney([amount]) * 100));

type Handover = { exitId: string; date: string; quantity: number; remainingQuantity: number };
interface DepreciationSource {
  quantity: number; restructuredAt: string | null; handovers: readonly Handover[];
}
export function openingCapital(amount: number, original: number, remaining: number) {
  const total = Number(cents(amount));
  return (total - cumulativeCents(total, original - remaining, original)) / 100;
}

/** 每版政策只计提其起点在册份额。若交接补录改变了已确认的期初净值，保留原版，实时口径留待复核。
 * opening 用于变更日开账，计入当日已经交接的数量，但不重复计提变更当天。 */
export function managementDepreciation(policies: AssetDepreciationPolicy[], asOfDate: string, selectedMonth: string,
  source: DepreciationSource, opening = false) {
  const versions = policies.filter(row => row.startDate <= asOfDate);
  if (!versions.length) return null;
  const schedule: AssetDepreciation["schedule"] = [];
  const releases = new Map<string, { bookValue: number; residual: number }>();
  const cuts = source.handovers.filter(row => row.date <= asOfDate);
  const end = opening ? asOfDate : nextDay(asOfDate);
  const stop = source.restructuredAt && businessDateKey(source.restructuredAt, versions[0].timeZone);
  const through = stop && stop < end ? stop : end;
  let active = source.quantity, cursor = 0, disposed = 0n, residual = 0n, remaining = 0n;
  const first = versions[0], initial = first.quantity ?? source.quantity;
  // 首次登记之前已交接的数量不套用后来的政策，也不按今天的政策补算当时的处置净值。
  while (active > initial) {
    const cut = cuts[cursor++];
    if (!cut || cut.date > first.startDate) return null;
    active = cut.remainingQuantity;
  }
  if (active !== initial || initial < 1 || openingCapital(first.sourceCapital ?? first.before, source.quantity, initial) !== first.before)
    return null;
  // 起点以前的交接没有可冻结的处置净值。此后每期的整批合计都缺这部分，但在册计提仍可独立复算。
  const missingExitValue = cursor > 0;
  const totalBookValue = () => missingExitValue ? null : Number(disposed + residual + remaining) / 100;
  for (const [index, policy] of versions.entries()) {
    const { startDate, impairment, before, basis, months, revision } = policy;
    const successor = versions[index + 1];
    const quantity = policy.quantity ?? source.quantity;
    if (!isCalendarDateKey(startDate) || policy.method !== "straight_line" || months < 1 || !Number.isInteger(months)
      || policy.residual < 0 || impairment < 0 || basis < policy.residual || sumMoney([before, -impairment]) !== basis
      || index > 0 && versions[index - 1].startDate >= startDate)
      throw new ConflictException("折旧起点、净值、期限或残值不相容，请重核政策");
    if (quantity !== active || quantity < 1 || index > 0 && cents(before) !== residual + remaining
      || cuts[cursor]?.date < startDate) return null;
    const until = successor && successor.startDate < through ? successor.startDate : through;
    const closingQuantity = successor ? successor.quantity ?? source.quantity : cuts.at(-1)?.remainingQuantity ?? source.quantity;
    const floor = cents(policy.residual), limit = cents(basis) - floor, start = startDate.slice(0, 7);
    remaining = limit;
    residual = floor;
    // 同一营业日连续交接按当日整份净值累计分摊再相减。残值与待摊余额分开，余分不会把在册净值降到残值以下。
    const releaseDay = () => {
      const date = cuts[cursor].date, openingCount = active, balance = remaining;
      while (active > closingQuantity && cuts[cursor]?.date === date) {
        const cut = cuts[cursor++];
        const next = cut.remainingQuantity;
        const left = balance - BigInt(cumulativeCents(Number(balance), openingCount - next, openingCount));
        const retained = floor - BigInt(cumulativeCents(Number(floor), quantity - next, quantity));
        const value = remaining - left + residual - retained;
        releases.set(cut.exitId, { bookValue: Number(value) / 100, residual: Number(residual - retained) / 100 });
        disposed += value;
        active = next;
        remaining = left;
        residual = retained;
      }
    };
    for (let i = 0; i <= months && active; ++i) {
      const month = addAccountingMonths(start, i), firstDay = month + "-01", next = addAccountingMonths(month, 1) + "-01";
      const from = i ? firstDay : startDate;
      if (from >= until || i > 0 && remaining === 0n) break;
      const calendarDays = days(firstDay, next);
      const anniversary = month + startDate.slice(7);
      const termEnd = i === months && isCalendarDateKey(anniversary) ? anniversary : next;
      const to = until < termEnd ? until : termEnd;
      if (to <= from) break;
      const divisor = BigInt(months * calendarDays * quantity);
      let at = from, quantityDays = 0, expense = 0n;
      // 按本月累计数量日取整。中途交接先结到交接日前一天，后续只对仍在册的数量继续计提。
      const accrue = (boundary: string) => {
        quantityDays += days(at, boundary) * active;
        const due = (limit * BigInt(quantityDays) + divisor / 2n) / divisor - expense;
        const charge = due < remaining ? due : remaining;
        remaining -= charge;
        expense += charge;
        at = boundary;
      };
      while (active > closingQuantity && cuts[cursor]?.date < to) {
        accrue(cuts[cursor].date);
        releaseDay();
      }
      if (active) accrue(to);
      // 仅自然期满时结清尾分。退出、政策变更和查询截止不能提早摊完剩余净值。
      if (to === termEnd && (i === months || i === months - 1 && startDate.endsWith("-01"))) {
        expense += remaining;
        remaining = 0n;
      }
      if (at > from || !i && impairment) schedule.push({ month, days: days(from, at), calendarDays, quantityDays,
        expense: Number(expense) / 100, impairment: i ? 0 : impairment, revision, bookValue: totalBookValue() });
    }
    // 已摊至残值后仍可能交接。变更日已核实的交接归前一版，之后新登记的同日交接由后继版消费。
    while (active > closingQuantity) {
      if (!cuts[cursor] || cuts[cursor].date > (successor?.startDate ?? asOfDate)) return null;
      releaseDay();
    }
    if (active !== closingQuantity) return null;
  }
  const selected = schedule.filter(row => row.month === selectedMonth);
  const depreciation: AssetDepreciation = { policies: versions, schedule, bookValue: totalBookValue(),
    remainingQuantity: active, remainingBookValue: Number(residual + remaining) / 100, remainingResidual: Number(residual) / 100,
    disposedBookValue: missingExitValue ? null : Number(disposed) / 100, accumulated: sumMoney(schedule.map(row => row.expense)),
    expense: sumMoney(selected.map(row => row.expense)), impairment: sumMoney(selected.map(row => row.impairment)) };
  return { depreciation, releases };
}

/** 将当时知道的投入与净回收分别累加。后来的冲销和追加投入不会清除首次覆盖日。 */
export function assetPayback(rows: readonly AssetPeriodEntry[], complete: boolean, zone: string): AssetPayback {
  if (!complete) return { status: "incomplete", investment: null, netReturned: null, firstCoveredAt: null, remaining: null };
  const events = new Map<number, { invested: number; returned: number }>();
  for (const row of rows) {
    const sign = row.metric === "received" || row.metric === "disposal" ? 1
      : ["refunded", "voided", "expensePaid"].includes(row.metric) ? -1 : 0;
    if (!sign && row.metric !== "capitalPaid") continue;
    const instant = Date.parse(row.occurredAt);
    if (!Number.isFinite(instant)) throw new ConflictException("回本原款时点无效");
    const totals = events.get(instant) ?? { invested: 0, returned: 0 };
    if (sign) totals.returned = sumMoney([totals.returned, sign * row.amount]);
    else totals.invested = sumMoney([totals.invested, row.amount]);
    events.set(instant, totals);
  }
  let investment = 0, netReturned = 0, firstCoveredAt: string | null = null;
  for (const [at, event] of [...events].sort(([a],[b]) => a - b)) {
    investment = sumMoney([investment, event.invested]);
    netReturned = sumMoney([netReturned, event.returned]);
    if (investment < 0) throw new ConflictException("历史资本冲回超过原投入");
    if (investment > 0 && netReturned >= investment && !firstCoveredAt) firstCoveredAt = businessDateKey(new Date(at).toISOString(), zone);
  }
  return { investment, netReturned, firstCoveredAt, remaining: investment ? sumMoney([investment, -netReturned]) : null,
    status: investment === 0 ? "not_applicable" : netReturned >= investment ? "covered" : firstCoveredAt ? "uncovered_again" : "uncovered" };
}
