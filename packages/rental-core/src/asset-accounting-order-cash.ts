/** 经营资金缺口只消费原收付和有效分配。能核到行和时刻才收窄，金额或来源冲突保留整单待核。 */
import { isDeepStrictEqual } from "node:util";
import type { AssetAccounting, AssetAccountingCash, AssetCashPortion } from "./asset-accounting";
import type { ConfirmedRentCash, RentCashEvent } from "./confirmed-rent-cash";
import { cashPartsByLine } from "./asset-cash-portions";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { accountingGapSource, type AccountingGapEvidence, type AccountingGapSource } from "./asset-accounting-gaps";
import { requestFingerprint } from "./postgres-idempotency";

export interface AccountingOrderCashGaps {
  global: Set<string>;
  shared: AccountingGapSource[];
  targets: Map<string, AccountingGapSource[]>;
  revision: string;
}
const cashMetrics = ["collected", "refunded", "voided"] as const;
const cents = (amount: number) => Number.isFinite(amount) && Math.round(amount * 100) / 100 === amount
  && Number.isSafeInteger(Math.round(amount * 100)) ? Math.round(amount * 100) : NaN;
const validTime = (value: string | null | undefined): value is string => !!value && Number.isFinite(Date.parse(value));
function sameEvent(a: RentCashEvent | undefined, b: RentCashEvent) {
  return !!a && a.id === b.id && a.action === b.action && a.amount === b.amount && a.at === b.at
    && isDeepStrictEqual(a.origin, b.origin) && isDeepStrictEqual(a.reversal, b.reversal);
}

/** 原收付登记与其后人工归属分别可核，系统归属不能把实际发生时间冒充原入账时间。 */
export function accountingCashRecordedAt(part: AssetCashPortion, event: RentCashEvent | undefined,
  recorded: ReadonlyMap<string, string | null>): string | null {
  const original = event && recorded.get(event.id);
  if (!event || !validTime(original) || !validTime(part.recordedAt) || !validTime(part.occurredAt)
    || Date.parse(original) < Date.parse(event.at)) return null;
  if (part.reversalId) {
    if (!event.origin || event.reversal?.id !== part.reversalId || part.metric !== "voided"
      || Date.parse(part.occurredAt) < Date.parse(event.at) || part.occurredAt !== event.reversal.at
      || Date.parse(part.recordedAt) < Date.parse(part.occurredAt)) return null;
    return new Date(Math.max(Date.parse(original), Date.parse(part.recordedAt))).toISOString();
  }
  if (part.metric !== (event.action === "refund" ? "refunded" : "received") || part.occurredAt !== event.at
    || part.allocationId !== null && Date.parse(part.recordedAt) < Date.parse(original)) return null;
  return new Date(Math.max(Date.parse(original), Date.parse(part.recordedAt))).toISOString();
}

/** recorded 为原资金登记时刻。企业核销的发生时刻本身即原核销登记，人工分配另保留其修订时刻。 */
export function accountingOrderCashGaps(order: AssetAccounting, cash: ConfirmedRentCash,
  recorded: ReadonlyMap<string, string | null>): AccountingOrderCashGaps {
  const global = new Set<string>(), shared: AccountingGapSource[] = [], targets = new Map<string, AccountingGapSource[]>();
  const revision = requestFingerprint({ cash: { ...cash, observedAt: undefined }, recorded: [...recorded] });
  const result = { global, shared, targets, revision };
  if (!order.cash || !cash.totals) {
    global.add(order.issues.includes("cash_conflict") ? "cash_conflict" : "cash_unverified");
    return result;
  }
  if (order.issues.includes("cash_conflict") || order.issues.includes("cash_unverified")) return result;
  const actual = order.cash, expected = cash.totals;
  const assigned = order.lines.flatMap(line => line.reductionCode ? [] : line.assets.flatMap(asset => asset.cash ?? []));
  const events = new Map(cash.sources.map(event => [event.id, event]));
  const parts = cashPartsByLine(cash), allocated = new Map<string, number>();
  const registrations = new Map<string, string[]>();
  for (const entry of cash.reconciliation?.entries ?? []) {
    const values = registrations.get(entry.eventId) ?? [];
    values.push(entry.recordedAt);
    registrations.set(entry.eventId, values);
  }
  // 在完整原单上勾稽后才按目标切片。逐件现金与待归属共同回到同一份来源总额。
  let consistent = events.size === cash.sources.length && cashMetrics.every(metric => {
    const source = cents(actual.source[metric]), attributed = cents(actual.attributed[metric]);
    const pending = cents(actual.unassigned[metric]);
    const portions = assigned.reduce((sum, asset) => sum + cents(asset[metric]), 0);
    return [source, attributed, pending, portions].every(Number.isSafeInteger)
      && source === cents(metric === "voided" ? expected.voided ?? 0 : expected[metric])
      && attributed === portions && source === attributed + pending;
  }) && [actual.source, actual.attributed, actual.unassigned, ...assigned].every(row =>
    cents(row.net) === cents(row.collected) - cents(row.refunded) - cents(row.voided))
    && cents(actual.source.net) === cents(expected.net);
  for (const rows of parts.values()) for (const part of rows) {
    const amount = cents(part.amount);
    if (!sameEvent(events.get(part.event.id), part.event)
      || !Number.isSafeInteger(amount) || amount <= 0) consistent = false;
    allocated.set(part.event.id, (allocated.get(part.event.id) ?? 0) + amount);
  }
  const unknown = (key: string): AccountingGapEvidence => ({ id: JSON.stringify([order.orderId, key]),
    revision, from: null, until: null, recordedAt: null });
  const evidence = (event: RentCashEvent, dates: readonly string[]): AccountingGapEvidence[] => {
    const at = recorded.get(event.id), all = [at, ...dates];
    if (!validTime(event.at) || !all.every(validTime)) return [unknown(event.id)];
    const registered = all;
    const latest = new Date(Math.max(...registered.map(Date.parse))).toISOString();
    if (registered.some(value => Date.parse(event.at) > Date.parse(value))) return [unknown(event.id)];
    const rows: AccountingGapEvidence[] = [{ id: JSON.stringify([order.orderId, event.id]),
      revision: requestFingerprint({ event, registered }), from: event.at, until: event.at, recordedAt: latest,
      registrations: registered }];
    if (event.reversal) {
      if (!event.origin || !validTime(event.reversal.at) || Date.parse(event.reversal.at) < Date.parse(event.at)) return [unknown(event.id)];
      rows.push({ id: JSON.stringify([order.orderId, event.id, event.reversal.id]),
        revision: requestFingerprint(event), from: event.reversal.at, until: event.reversal.at,
        recordedAt: event.reversal.at, registrations: [event.reversal.at] });
    }
    return rows;
  };
  const source = (code: string, rows: readonly AccountingGapEvidence[]) =>
    accountingGapSource(code, rows.length ? rows : [unknown(code)], order.timeZone, "cash");
  const lineEvidence = (rows: readonly { event: RentCashEvent; recordedAt: string }[], confirmedAt: string) =>
    rows.flatMap(part => evidence(part.event, [part.recordedAt, confirmedAt]));
  const unassigned: AccountingGapEvidence[] = [];
  const missing = { collected: 0, refunded: 0, voided: 0 };
  for (const event of events.values()) {
    const amount = cents(event.amount), remainder = amount - (allocated.get(event.id) ?? 0);
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(remainder) || remainder < 0) consistent = false;
    if (remainder > 0) {
      missing[event.action === "refund" ? "refunded" : "collected"] += remainder;
      if (event.reversal) missing.voided += remainder;
      // 未分配的整单原款没有目标权威依据，保持在本单所有受影响对象上。
      unassigned.push(...evidence(event, registrations.get(event.id) ?? []));
    }
  }
  const missingLines = new Set<string>();
  for (const line of cash.reconciliation?.lines ?? []) {
    let incomplete = false;
    for (const metric of cashMetrics) {
      const value = cents(line[metric] ?? 0) - line.assets.reduce((sum, asset) => sum + cents(asset[metric] ?? 0), 0);
      if (!Number.isSafeInteger(value) || value < 0) consistent = false;
      missing[metric] += value;
      incomplete ||= value > 0;
    }
    if (incomplete) missingLines.add(rentCashTargetKey(line));
  }
  const agrees = (actual: AssetAccountingCash) => cashMetrics.every(metric =>
    Number.isSafeInteger(missing[metric]) && missing[metric] === cents(actual[metric]));
  if (!consistent || !agrees(order.cash.unassigned)) {
    global.add("cash_conflict");
    return result;
  }
  if (unassigned.length) shared.push(source("cash_unassigned", unassigned));
  const matched = new Set<string>();
  let hasTiming = false;
  for (const line of order.lines) {
    if (line.reductionCode) continue;
    const key = rentCashTargetKey(line), rows = parts.get(key) ?? [];
    const incomplete = missingLines.has(key);
    let timing: AccountingGapSource | undefined, allocation: AccountingGapSource | undefined;
    for (const asset of line.assets) {
      if (incomplete) matched.add(key);
      const positive = asset.cash && cashMetrics.some(metric => asset.cash![metric] !== 0);
      const missingDates = asset.cashEntries?.filter(part => accountingCashRecordedAt(part, events.get(part.eventId), recorded) === null) ?? [];
      // 当前总额为零也可能经历收退或余分变化，缺逐笔依据时不能证明历史各期均为零。
      const untimed = asset.cashEntries === null && (rows.length > 0 || positive);
      if (!incomplete && !missingDates.length && !untimed) continue;
      const pending = missingDates.length ? [unknown(JSON.stringify([key, asset.assetId]))] : lineEvidence(rows, line.recordedAt);
      if (!timing) timing = source("cash_timing_unknown", lineEvidence(rows, line.recordedAt));
      const scoped = missingDates.length ? source("cash_timing_unknown", pending) : timing;
      const values = targets.get(asset.assetId) ?? [];
      values.push(scoped);
      if (incomplete) {
        allocation ??= source("cash_unassigned", scoped.evidence);
        values.push(allocation);
      }
      targets.set(asset.assetId, values);
      hasTiming = true;
    }
  }
  // 有待归属行但无可核目标时，不能把未映射的那笔漏出整个经营核对。
  for (const key of missingLines) if (!matched.has(key)) {
    shared.push(source("cash_unassigned", lineEvidence(parts.get(key) ?? [], "")));
    shared.push(source("cash_timing_unknown", lineEvidence(parts.get(key) ?? [], "")));
  }
  if (order.issues.includes("cash_timing_unknown") && !hasTiming && !missingLines.size)
    shared.push(source("cash_timing_unknown", [unknown("cash_timing_unknown")]));
  if (order.issues.includes("cash_unassigned") && !unassigned.length && !missingLines.size)
    shared.push(source("cash_unassigned", [unknown("cash_unassigned")]));
  return result;
}
