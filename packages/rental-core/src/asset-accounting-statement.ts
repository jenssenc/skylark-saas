/** 从原来源与追加事件投影指定期间。原版和含调整版分别取快照，差额只在开放期登记。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { addAccountingMonths, assetPayback, managementDepreciation, openingCapital, periodInstant } from "./asset-depreciation";
import { assetMonth, canSpendAt, costKey, paymentEntries, periodDifference, periodEntry, periodTotals, type Payment } from "./asset-accounting-ledger";
import { type AssetDepreciationPolicy, type AssetPeriodAction, type AssetPeriodCommand, type AssetPeriodEntry,
  type AssetPeriodHandover, type AssetPeriodSnapshot, type AssetPeriodView } from "./asset-accounting-period";
import type { accountingSources, AccountingScope } from "./postgres-asset-accounting-sources";
import { requestFingerprint } from "./postgres-idempotency";
import { businessDateKey, businessInstantAt, isCalendarDateKey } from "./business-day";
import { sumMoney } from "./money";
import { accountingGapCodes, accountingRecordedGapCodes, firstAccountingGap } from "./asset-accounting-gaps";
import { operatingCompensations, periodCompensations, visibleCompensationSnapshot } from "./asset-accounting-compensation-projection";

type Sources = Awaited<ReturnType<typeof accountingSources>>;
export interface PeriodEvent {
  id: string; revision: number; recordedAt: string; recordedBy: string; currency: string; zone: string;
  input: AssetPeriodCommand; sourceRevisions: string[];
  policy?: AssetDepreciationPolicy; snapshot?: AssetPeriodSnapshot; differences?: AssetPeriodEntry[];
}
export type PeriodAccess = { actions: AssetPeriodAction[]; exportable: boolean; depreciation: boolean };
export function paymentOf(event: PeriodEvent): Payment | null {
  const { id, recordedAt, input } = event;
  if (!("source" in input)) return null;
  const { source, amount, reference, evidence, occurredAt, action } = input;
  return { id, action, originalId: "originalId" in input ? input.originalId : null, source, amount, reference, evidence, occurredAt, recordedAt };
}
function activePolicy(events: PeriodEvent[], month: string) {
  for (let i = events.length-1; i >= 0; --i) {
    const { input, revision, zone } = events[i];
    if (input.action === "policy" && input.month <= month)
      return { closeEnabled: input.closeEnabled, allowPartial: input.allowPartial, revision, timeZone: zone };
  }
  return null;
}
const capitalAt = (facts: Sources, date: string, zone: string) => sumMoney(facts.costs.filter(row =>
  row.classification === "capital" && businessDateKey(row.serviceFrom, zone) <= date).map(row => row.amount));
const snapshotOf = (snapshot: AssetPeriodSnapshot | undefined, visible: boolean) => {
  if (!snapshot) return null;
  if (visible) return snapshot;
  const entries = snapshot.entries.filter(row => row.source !== "depreciation");
  return { ...snapshot, entries, amounts: periodTotals(entries, false),
    gaps: snapshot.gaps.filter(code => !code.startsWith("depreciation_")) };
};

/** 按当前可读的服务期核对最后已入账版本，资料完整性的变化独立于可办动作和金额分录数。 */
const compensationBasis = (rows: AssetPeriodSnapshot["compensations"]) => (rows ?? [])
  .map(({ sourceVersion: _source, caseSourceVersion: _case, ...row }) => row);
export function periodAdjustmentPending(view: Pick<AssetPeriodView, "closed" | "adjusted" | "current" | "pendingAdjustment">,
  serviceGaps: readonly string[] = view.current.gaps) {
  const previous = view.adjusted ?? view.closed;
  return !!view.closed && !!previous && (view.pendingAdjustment.length > 0
    || !isDeepStrictEqual([...previous.gaps].sort(), [...serviceGaps].sort())
    || view.current.compensations !== undefined
      && !isDeepStrictEqual(compensationBasis(previous.compensations), compensationBasis(view.current.compensations)));
}

export function statement(scope: AccountingScope, facts: Sources, events: PeriodEvent[], month: string, observedAt: string,
  access: PeriodAccess, sourceGapBasis: "service" | "recorded" = "service"): AssetPeriodView {
  return projectStatement(scope, facts, events, month, observedAt, access, sourceGapBasis).view;
}

/** 合作账已按目标、原行、确认和付款修订去重。在经营读口汇入，原租金及工单仍独立供合作方计费。 */
export function operatingEntries(facts: Sources, observedAt: string) {
  if (!facts.partnerCosts) return facts.entries;
  const cutoff = Date.parse(observedAt);
  return facts.entries.concat(facts.partnerCosts.entries.filter(entry => Date.parse(entry.recordedAt) <= cutoff));
}

/** 同次投影返回展示口径、当前可见服务期缺口及差异事实，HTTP 视图由 statement 读取。 */
export function projectStatement(scope: AccountingScope, facts: Sources, events: PeriodEvent[], month: string, observedAt: string,
  access: PeriodAccess, sourceGapBasis: "service" | "recorded" = "service"): { view: AssetPeriodView; adjustmentPending: boolean; serviceGaps: readonly string[] } {
  const { target, zone: timeZone } = scope;
  const { label, itemGroupId, locationId, unit, quantity, currency, activatedAt, exitedAt } = facts;
  const costs = facts.costs.map(row => ({ ...row }));
  const revision = events.length;
  const payments = facts.inheritedPayments.concat(events.flatMap(row => paymentOf(row) ?? []));
  const startAt = periodInstant(month, timeZone), endAt = periodInstant(addAccountingMonths(month, 1), timeZone);
  const asOf = new Date(Math.min(Date.parse(endAt)-1, Date.parse(observedAt))).toISOString();
  const day = businessDateKey(asOf, timeZone);
  const cutoff = Date.parse(asOf);
  const serviceGaps = accountingGapCodes(facts, Date.parse(startAt), cutoff + 1, observedAt);
  const gaps = sourceGapBasis === "recorded" ? accountingRecordedGapCodes(facts, month, observedAt) : serviceGaps;
  const addGap = (code: string) => { gaps.add(code); serviceGaps.add(code); };
  const cumulativeGaps = accountingGapCodes(facts, Number.NEGATIVE_INFINITY, cutoff + 1, observedAt);
  const paymentGaps = new Set<string>();
  const sources = operatingEntries(facts, observedAt);
  const entries = [...sources, ...paymentEntries(costs, payments, timeZone, paymentGaps, cutoff)];
  for (const code of paymentGaps) { addGap(code); cumulativeGaps.add(code); }
  const policies = events.flatMap(row => row.policy ?? []);
  const valuation = access.depreciation ? managementDepreciation(policies, day, month, facts) : null;
  const depreciation = valuation?.depreciation ?? null;
  if (access.depreciation && !depreciation && (facts.owner !== "external" || policies.length))
    addGap(policies.some(row => row.startDate <= day) ? "depreciation_handover_changed" : "depreciation_missing");
  if (depreciation) {
    if (depreciation.disposedBookValue === null) addGap("depreciation_unvalued_exit");
    const first = policies[0];
    const capital = first.sourceCapital ?? first.before;
    if (capital !== capitalAt(facts, first.startDate, timeZone) || capitalAt(facts, day, timeZone) !== capital)
      addGap("depreciation_cost_changed");
    for (const slice of depreciation.schedule) {
      const policy = policies.find(item => item.revision === slice.revision)!;
      const at = new Date(businessInstantAt([slice.month+"-01",policy.startDate].sort()[1], 0, timeZone)).toISOString();
      const key = String(slice.revision);
      for (const metric of ["depreciation","impairment"] as const) {
        const value = metric === "depreciation" ? slice.expense : slice.impairment;
        // 补登的历史折旧归入政策登记月。其后每月的折旧不能倒记到政策设定当天。
        const recordedAt = at > policy.recordedAt ? at : policy.recordedAt;
        if (value || metric === "depreciation") entries.push(periodEntry(timeZone, "depreciation", target.id, key, key, metric, value, at, recordedAt));
      }
    }
  }
  const handovers: AssetPeriodHandover[] = facts.handovers.filter(row => Date.parse(row.handedOverAt) <= cutoff)
    .map(({ exitId, revision, type, handedOverAt, recordedAt, quantity, remainingQuantity, sale, payments }) => {
      const released = valuation?.releases.get(exitId);
      const netReceived = sale ? sumMoney(payments.filter(row => Date.parse(row.occurredAt) <= cutoff).map(row => row.amount)) : null;
      return { exitId, revision, type, handedOverAt, recordedAt, quantity, remainingQuantity,
        bookValue: released?.bookValue ?? null, residual: released?.residual ?? null,
        saleAmount: sale?.amount ?? null, saleTaxBasis: sale?.taxBasis ?? null,
        saleDifference: sale && released && !gaps.has("depreciation_cost_changed") ? sumMoney([sale.amount, -released.bookValue]) : null,
        netReceived, outstanding: sale && netReceived !== null ? sumMoney([sale.amount, -netReceived]) : null };
    });
  const period = entries.filter(row => row.month === month);
  const compensations = operatingCompensations(facts.compensations, facts.partnerCosts?.responsibilities);
  const currentCompensations = periodCompensations(compensations, month, timeZone, observedAt, "service");
  const current: AssetPeriodSnapshot = { version: revision, observedAt, entries: period, amounts: periodTotals(period, !!depreciation),
    gaps: [...gaps].sort(), ...(currentCompensations === undefined ? {} : { compensations: currentCompensations }) };
  const history = events.filter(row => row.input.month === month);
  const closed = visibleCompensationSnapshot(snapshotOf(history.find(row => row.input.action === "close")?.snapshot, access.depreciation), compensations);
  const adjusted = visibleCompensationSnapshot(snapshotOf(history.filter(row => row.input.action === "adjust").at(-1)?.snapshot, access.depreciation), compensations);
  const previous = adjusted ?? closed;
  const pendingAdjustment = previous ? periodDifference(previous.entries, current.entries) : [];
  const visibleServiceGaps = [...serviceGaps].sort();
  const adjustmentPending = periodAdjustmentPending({ closed, adjusted, current, pendingAdjustment }, visibleServiceGaps);
  const adjustments = events.flatMap(({ input, differences, revision, recordedAt }) => input.action === "adjust" && differences
    && (month === input.month || month === input.adjustmentMonth) ? [{ month: input.month, adjustmentMonth: input.adjustmentMonth,
      revision, recordedAt, entries: differences.filter(row => access.depreciation || row.source !== "depreciation") }] : []);
  const policy = activePolicy(events, month);
  const actions = access.actions.filter(action => {
    if (serviceGaps.has("lot_restructured") || serviceGaps.has("lot_payment_unassigned") || serviceGaps.has("lot_history_pending")) return false;
    if (action === "depreciation") return facts.owner === "tenant" && !!activatedAt && !exitedAt
      && !serviceGaps.has("depreciation_handover_changed") && !serviceGaps.has("depreciation_cost_changed");
    if (action === "close") return !closed && !!policy?.closeEnabled && endAt <= observedAt && (!serviceGaps.size || policy.allowPartial);
    if (action === "adjust") return adjustmentPending && !serviceGaps.has("depreciation_handover_changed");
    return true;
  });
  // 原件已按当前权限复核。历史快照中的旧来源若已不可见，不得借原版绕回旧权限。
  const origin = (row: AssetPeriodEntry) => JSON.stringify([row.source, row.sourceId, row.source === "partner" ? row.key : null]);
  const visible = new Set(sources.map(origin));
  // 已核原运输撤销或重分摊后仍可查看原关期并登记差额，读权凭据不能伪装成零金额分录。
  for (const id of facts.transportCosts?.visibleSourceIds ?? []) visible.add(JSON.stringify(["transport", id, null]));
  for (const row of [...(closed?.entries ?? []), ...(adjusted?.entries ?? []), ...adjustments.flatMap(item=>item.entries)]) {
    if (row.source !== "depreciation" && !visible.has(origin(row)))
      throw new ForbiddenException("已结期间原件不在当前可核范围");
  }
  const cash = entries.filter(row => Date.parse(row.occurredAt) <= cutoff);
  const complete = costs.some(row => Date.parse(row.serviceFrom) <= cutoff)
    && ![...cumulativeGaps].some(gap => !gap.startsWith("depreciation_"));
  const payback = assetPayback(cash, complete, timeZone);
  const firstGap = firstAccountingGap(facts, cutoff + 1, observedAt);
  if (!complete && Number.isFinite(firstGap)) {
    // 后月缺口使当前累计待核，原起点之前已经可证的首次覆盖日仍保留。
    const earlierGaps = accountingGapCodes(facts, Number.NEGATIVE_INFINITY, firstGap, observedAt);
    paymentEntries(facts.costs.map(row => ({ ...row })), payments, timeZone, earlierGaps, firstGap - 1);
    const earlierComplete = costs.some(row => Date.parse(row.serviceFrom) < firstGap)
      && ![...earlierGaps].some(gap => !gap.startsWith("depreciation_"));
    const earlier = assetPayback(cash.filter(row => Date.parse(row.occurredAt) < firstGap), earlierComplete, timeZone);
    payback.firstCoveredAt = earlier.firstCoveredAt;
  }
  const recorded = entries.filter(row => row.recordedMonth === month);
  const recordedCompensations = periodCompensations(compensations, month, timeZone, observedAt, "recorded");
  const previewToken = requestFingerprint({ scope, month, sourceGapBasis, currency, revision, policy, actions, day, access,
    sources: facts.revisions, entries, gaps: current.gaps, serviceGaps: visibleServiceGaps,
    payback, pendingAdjustment, adjustmentPending, handovers, depreciation, compensations: currentCompensations, recordedCompensations });
  const view: AssetPeriodView = { target, label, itemGroupId, locationId, unit, quantity, currency, month, timeZone, startAt, endAt, observedAt, activatedAt,
    exitedAt: exitedAt && Date.parse(exitedAt) <= cutoff ? exitedAt : null, handovers,
    previewToken, revision, allowedActions: actions, canExport: access.exportable, policy, costs, payments, depreciation, payback,
    closed, adjusted, current, adjustments, recorded, pendingAdjustment,
    ...(recordedCompensations === undefined ? {} : { recordedCompensations }) };
  return { view, adjustmentPending, serviceGaps: visibleServiceGaps };
}

export function recordPeriod(scope: AccountingScope, facts: Sources, events: PeriodEvent[], view: AssetPeriodView,
  input: AssetPeriodCommand, id: string): PeriodEvent {
  const { timeZone: zone, observedAt, currency, month, policy, revision, current } = view;
  if (view.previewToken !== input.previewToken) throw new ConflictException("经营来源、权限或期间已变化，请重新预览");
  if (!view.allowedActions.includes(input.action)) throw new ConflictException("当前期间或经营状态不允许办理此动作");
  const row: PeriodEvent = { id, input, recordedBy: scope.actor, recordedAt: observedAt, revision: revision + 1,
    currency, zone, sourceRevisions: facts.revisions };
  const today = businessDateKey(observedAt, zone), currentMonth = today.slice(0,7);
  const isClosed = (value: string) => events.some(event => event.input.action === "close" && event.input.month === value);
  switch (input.action) {
    case "policy": {
      if (isClosed(month) || events.some(event => event.input.action === "policy" && event.input.month > month))
        throw new ConflictException("关期策略只能对未结期间向前修订");
      break;
    }
    case "depreciation": {
      const { startDate, months, residual, impairment, evidence, method } = input;
      const policies = events.flatMap(event => event.policy ?? []);
      const prior = policies.at(-1);
      if (!isCalendarDateKey(startDate) || !view.activatedAt || startDate < businessDateKey(view.activatedAt,zone) || startDate > today
        || startDate.slice(0,7) !== month || events.some(event => event.input.action === "close" && event.input.month >= month)
        || prior && (prior.startDate >= startDate || startDate < today) || [...facts.gaps].some(gap => /^(acquisition|work_cost|ownership)/.test(gap)))
        throw new ConflictException("折旧需要已核权属和成本，起点应在本月启用后，后续变更只可前向接续");
      const sourceCapital = capitalAt(facts, startDate, zone);
      const quantity = facts.handovers.filter(row => row.date <= startDate).at(-1)?.remainingQuantity ?? facts.quantity;
      const before = prior ? managementDepreciation(policies, startDate, month, facts, true)?.depreciation.remainingBookValue
        : openingCapital(sourceCapital, facts.quantity, quantity);
      if (!quantity || before === undefined) throw new ConflictException("交接数量或前版净值已变化，请核对实物和折旧原件");
      const basis = sumMoney([before,-impairment]);
      if (before <= 0 || basis < residual || prior && current.gaps.includes("depreciation_cost_changed"))
        throw new ConflictException("资本化成本、减值或残值不满足折旧条件，请核对原件");
      row.policy = { revision: row.revision, method, startDate, months, quantity, sourceCapital, before, basis, residual, impairment,
        evidence, timeZone: zone, recordedAt: observedAt };
      if (!managementDepreciation([...policies, row.policy], today, month, facts))
        throw new ConflictException("政策与原交接份额不符，请重新核对");
      break;
    }
    case "close": {
      if (!policy?.closeEnabled || view.endAt > observedAt || isClosed(month)
        || current.gaps.length && (!policy.allowPartial || !input.acknowledgePartial))
        throw new ConflictException("期间未结束、已结或仍有未确认的缺口");
      row.snapshot = { ...current, version: row.revision };
      break;
    }
    case "adjust": {
      const open = activePolicy(events, input.adjustmentMonth);
      if (!periodAdjustmentPending(view) || input.adjustmentMonth <= month || input.adjustmentMonth !== currentMonth
        || isClosed(input.adjustmentMonth) || !open?.closeEnabled || !open.allowPartial && current.gaps.length)
        throw new ConflictException("差异须沿原结账版本登记到当前开放的调整期");
      row.snapshot = { ...current, version: row.revision };
      row.differences = view.pendingAdjustment;
      break;
    }
    default: {
      const source = view.costs.find(cost => costKey(cost) === costKey(input.source));
      const originalTransport = input.action !== "spend" && input.source.kind === "transport"
        && facts.transportCosts?.visibleSourceIds.includes(input.source.id);
      if (!source && !originalTransport || Date.parse(input.occurredAt) > Date.parse(observedAt) || assetMonth(input.occurredAt,zone) !== month)
        throw new ConflictException("请核对原成本和资金发生月，不能登记未来付款");
      if (input.action === "spend") {
        if (!source || source.revision !== input.source.revision || input.amount > source.outstanding
          || !canSpendAt(source, view.payments, input.occurredAt, input.amount))
          throw new ConflictException("成本版本已变化或实付超过剩余额度");
      } else {
        const original = view.payments.find(item => item.id === input.originalId && item.action === "spend");
        if (!original || !isDeepStrictEqual(input.source, original.source) || Date.parse(input.occurredAt) < Date.parse(original.occurredAt))
          throw new ConflictException("退回或冲回须对应同一成本的原支出及其发生时间");
        if (input.action === "reverse" && original.originLotId && original.amount !== original.originAmount)
          throw new ConflictException("本批次只承接了原付款的部分份额，不能据此冲回整笔登记");
        const returned = view.payments.filter(item => item.originalId === original.id);
        const available = sumMoney([original.amount, ...returned.map(item => -item.amount)]);
        if (input.amount > available || input.action === "reverse" && input.amount !== available)
          throw new ConflictException("退回不能超原实付余额，登记冲回须核对全部剩余金额");
      }
    }
  }
  return row;
}
