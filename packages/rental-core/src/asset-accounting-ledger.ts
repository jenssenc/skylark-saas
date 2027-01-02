/** 转换已获权的原分摊、成本和资金为期间明细。临时投影不创建第二份订单或资金账。 */
import { ConflictException } from "@nestjs/common";
import type { AssetAccounting } from "./asset-accounting";
import { ASSET_PERIOD_METRICS, type AssetPeriodAmounts, type AssetPeriodCost, type AssetPeriodEntry, type AssetPeriodMetric,
  type AssetPeriodView } from "./asset-accounting-period";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { businessDateKey } from "./business-day";
import { cumulativeCents } from "./acquisition-cost-basis";
import type { ConfirmedRentCash } from "./confirmed-rent-cash";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { sumMoney } from "./money";

export const assetMonth = (time: string, zone: string) => businessDateKey(time, zone).slice(0,7);
export const costKey = (row: Pick<AssetPeriodCost,"kind"|"id"|"classification">) => JSON.stringify([row.kind, row.id, row.classification]);
export type Payment = AssetPeriodView["payments"][number];
/** 分录按 UTC 时刻投影，原请求及原件中的时区文字仍由原修订保管。 */
export function periodEntry(zone: string, source: AssetPeriodEntry["source"], sourceId: string, key: string, revision: string,
  metric: AssetPeriodMetric, amount: number, occurredAt: string, recordedAt: string, month = assetMonth(occurredAt,zone)): AssetPeriodEntry {
  const occurred = new Date(occurredAt).toISOString(), registered = new Date(recordedAt).toISOString();
  return { source, sourceId, key, revision, metric, amount: sumMoney([amount]), occurredAt: occurred, recordedAt: registered, month,
    recordedMonth: assetMonth(registered, zone) };
}

/** 费用按原完整服务期累计至每个边界再相减。资本化只在起点记录，不冲减贡献。 */
export function costEntries(row: AssetPeriodCost, zone: string) {
  const start = Date.parse(row.serviceFrom), end = Date.parse(row.serviceTo), cents = Math.round(row.amount * 100);
  const entries: AssetPeriodEntry[] = [];
  let at = start, before = 0;
  do {
    const instant = new Date(at).toISOString(), month = assetMonth(instant, zone);
    const until = row.classification === "capital" ? end : Math.min(end, Date.parse(periodInstant(addAccountingMonths(month, 1), zone)));
    if (until < at || until === at && end > start || entries.length >= 600) throw new ConflictException("成本服务期间无法完整核对");
    const value = until === end ? cents : cumulativeCents(cents, until-start, end-start);
    entries.push(periodEntry(zone, row.kind, row.id, costKey(row), String(row.revision), row.classification,
      (value - before) / 100, instant, row.recordedAt));
    before = value;
    at = until;
  } while (at < end);
  return entries;
}

const matchesPayment = (row: AssetPeriodEntry, cost: Pick<AssetPeriodCost,"kind"|"id"|"classification">) =>
  row.source === cost.kind && row.sourceId === cost.id && row.metric === (cost.classification === "capital" ? "capitalPaid" : "expensePaid");

/** 后补一笔支出时，后来的退回不能替它腾出当时不存在的额度。相同时点按净变动核对。 */
export function canSpendAt(cost: AssetPeriodCost, payments: Payment[], occurredAt: string, amount: number) {
  const at = Date.parse(occurredAt);
  const changes = new Map<number, number>([[at, amount]]);
  for (const payment of payments) {
    if (costKey(payment.source) !== costKey(cost)) continue;
    const time = Date.parse(payment.occurredAt);
    changes.set(time, sumMoney([changes.get(time) ?? 0, payment.action === "spend" ? payment.amount : -payment.amount]));
  }
  let balance = 0;
  for (const [time, change] of [...changes].sort(([a], [b]) => a - b)) {
    balance = sumMoney([balance, change]);
    if (time >= at && (balance < 0 || balance > cost.amount)) return false;
  }
  return true;
}

export function paymentEntries(costs: AssetPeriodCost[], payments: Payment[], zone: string, gaps: Set<string>, asOf: number) {
  const all = payments.map(payment => periodEntry(zone, payment.source.kind, payment.source.id, payment.id, String(payment.source.revision),
    payment.source.classification === "capital" ? "capitalPaid" : "expensePaid",
    payment.action === "spend" ? payment.amount : -payment.amount, payment.occurredAt, payment.recordedAt));
  const net = (rows: AssetPeriodEntry[]) => rows.length ? sumMoney(rows.map(row => row.amount)) : null;
  const effective = (row: AssetPeriodEntry) => Date.parse(row.occurredAt) <= asOf;
  for (const cost of costs) {
    const entries = all.filter(entry => matchesPayment(entry, cost));
    // 当下可办的余额必须包括全部实付。历史期间的完整性只看截至当时发生的款项。
    cost.paid = net(entries);
    cost.outstanding = sumMoney([cost.amount, -(cost.paid ?? 0)]);
    if (Date.parse(cost.serviceFrom) > asOf && !entries.some(effective)) continue;
    const paid = net(entries.filter(effective));
    if (paid !== null && (paid < 0 || paid > cost.amount)) gaps.add("payment_conflict");
    if (cost.amount > 0 && (paid === null || paid < cost.amount)) gaps.add("payment_incomplete");
  }
  if (all.some(row => effective(row) && !costs.some(cost => matchesPayment(row,cost)))) gaps.add("payment_source_changed");
  return all;
}

/** 原调节以有效的原资金分录为准。cashGaps 仅接完整原单已核到本目标的现金缺口。 */
export function orderEntries(order: AssetAccounting, cash: ConfirmedRentCash, id: string, gaps: Set<string>, cashGaps?: ReadonlySet<string>) {
  const entries: AssetPeriodEntry[] = [], zone = order.timeZone;
  for (const issue of order.issues) {
    if (issue === "allocation_reversed" || cashGaps && (issue === "cash_unassigned" || issue === "cash_timing_unknown")) continue;
    gaps.add(issue);
  }
  for (const issue of cashGaps ?? []) gaps.add(issue);
  const sources = new Map(cash.sources.map(item => [item.id, item]));
  let found = false;
  for (const line of order.lines) {
    const asset = line.assets.find(row => row.assetId === id);
    if (!asset) continue;
    found = true;
    const key = line.reductionCode ? JSON.stringify(["reduction", line.reductionCode, line.quoteLine]) : rentCashTargetKey(line);
    for (const slice of asset.months) entries.push(periodEntry(zone, "order", order.orderId, key, line.recordedAt, "rent", slice.amount,
      new Date(Math.max(Date.parse(line.feeStartAt), Date.parse(periodInstant(slice.month,zone)))).toISOString(), line.recordedAt, slice.month));
    if (line.reductionCode || gaps.has("cash_conflict") || gaps.has("cash_unverified")) continue;
    if (!asset.cash) {
      if (!cashGaps && (!order.cash || order.cash.source.collected || order.cash.source.refunded)) gaps.add("cash_unassigned");
      continue;
    }
    if (!asset.cashEntries) {
      if (!cashGaps) gaps.add("cash_timing_unknown");
      continue;
    }
    for (const part of asset.cashEntries) {
      const event = sources.get(part.eventId);
      if (!event || part.amount > event.amount) throw new ConflictException("逐件归属超出原收付");
      // 沿用已关期来源键。冲销的原分配修订不随冲销时点改变。
      const original = part.reversalId ? asset.cashEntries.find(row => row.metric === "received"
        && row.eventId === part.eventId && row.allocationId === part.allocationId) : part;
      if (!original || original.amount !== part.amount) throw new ConflictException("企业冲销份额与原核销不一致");
      entries.push(periodEntry(zone, "order", order.orderId,
        JSON.stringify([key,event.id,part.allocationId ?? event.id,part.reversalId]), original.recordedAt,
        part.metric, part.amount, part.occurredAt, part.recordedAt));
    }
  }
  if (!found && !order.issues.length) gaps.add("line_unconfirmed");
  return entries;
}

export function periodTotals(entries: AssetPeriodEntry[], withDepreciation: boolean): AssetPeriodAmounts {
  const totals = {} as AssetPeriodAmounts;
  for (const metric of ASSET_PERIOD_METRICS) {
    const rows = entries.filter(row => row.metric === metric);
    totals[metric] = rows.length ? sumMoney(rows.map(row => row.amount)) : null;
  }
  // 已核贡献只合计已列原件。缺失项仍为 null，完整性另随快照返回。
  totals.contribution = totals.rent === null && totals.expense === null ? null : sumMoney([totals.rent ?? 0,-(totals.expense ?? 0)]);
  // 闲置月也承担已计提的折旧和减值。按原件逐项计算，避免跨月相加时漏掉无租金的月份。
  const recognized = entries.filter(row => ["rent", "expense", "depreciation", "impairment"].includes(row.metric));
  totals.afterDepreciation = withDepreciation && recognized.length
    ? sumMoney(recognized.map(row => row.metric === "rent" ? row.amount : -row.amount)) : null;
  // 处置实收只单列并参与回本。资本性实付是投入，两者均不进入经营净现金贡献。
  const cash = entries.filter(row => ["received","refunded","voided","expensePaid"].includes(row.metric));
  totals.netCash = cash.length ? sumMoney(cash.map(row => row.metric === "received" ? row.amount : -row.amount)) : null;
  return totals;
}

/** 已结原版不可重写。只比较上次已入调整版和当前可核来源，按来源逐项保留差额。 */
export function periodDifference(before: AssetPeriodEntry[], after: AssetPeriodEntry[]) {
  const key = (row: AssetPeriodEntry) => JSON.stringify([row.source,row.sourceId,row.key,row.metric,row.month]);
  const grouped = new Map<string, AssetPeriodEntry>();
  for (const [rows, sign] of [[before,-1],[after,1]] as const) for (const row of rows) {
    const prior = grouped.get(key(row));
    grouped.set(key(row), { ...row, amount: sumMoney([prior?.amount ?? 0, sign * row.amount]) });
  }
  return [...grouped.values()].filter(row => row.amount !== 0);
}
