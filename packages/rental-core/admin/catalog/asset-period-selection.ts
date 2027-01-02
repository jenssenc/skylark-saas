/** 经营月账页面和导出只筛原读口授权的分录。筛选不能改变全期余额，也不能用全月小计代替局部金额。 */
import type { AssetCompensation, AssetCostReference, AssetPeriodAmounts, AssetPeriodEntry, AssetPeriodView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { accountingMetrics as metrics, lotHandoverGaps } from "./asset-accounting-messages";

type Metric = keyof AssetPeriodAmounts;
type CostIdentity = Pick<AssetCostReference, "kind" | "id" | "classification">;
export type CostFilter = { kind?: string; classification?: string; period?: string; status?: string; keyword?: string };
export const periodCostOrigins: Record<AssetCostReference["kind"], string> = {
  receipt: "取得凭证", work_order: "养护工单", transport: "运输成本"
};
export const PERIOD_LEDGER_FILTER_KEYS = ["ledgerGap", "costKind", "costClass", "costPeriod", "costStatus", "costKeyword"] as const;
export const itemKey = (entry: AssetPeriodEntry) => JSON.stringify([entry.sourceId, entry.key, entry.source, entry.revision, entry.metric, entry.month, entry.recordedAt]);

// 仅定位服务端口径包含的原件，不在页面重算汇总或改变原流水符号。
function relatedEntry(metric: Metric, entry: AssetPeriodEntry) {
  if (metric === "contribution") return entry.metric === "rent" || entry.metric === "expense";
  if (metric === "afterDepreciation") return ["rent", "expense", "depreciation", "impairment"].includes(entry.metric);
  if (metric === "netCash") return ["received", "refunded", "voided", "expensePaid"].includes(entry.metric);
  return entry.metric === metric;
}

export function periodLedgerSelection(view: AssetPeriodView, params: URLSearchParams) {
  const { current, adjusted, closed } = view;
  const tabKey = params.get("tab"), metricKey = params.get("metric");
  const fromOrder = params.get("fromOrder"), fromExit = params.get("fromExit");
  const entryKey = params.get("entry"), serviceMonth = params.get("serviceMonth");
  const isLot = view.target.kind === "lot";
  const handoverGaps = isLot ? current.gaps.filter(code => Object.hasOwn(lotHandoverGaps, code)) : [];
  const unassigned = handoverGaps.includes("lot_payment_unassigned");
  // 汇总中的含调整版沿最后一次调整或原关期版本钻取。未结月份只能进入月结核对。
  const tab = tabKey === "adjusted" && adjusted ? "adjusted"
    : tabKey === "adjusted" || tabKey === "closed" ? closed ? "closed" : "close"
    : tabKey && ["recorded", "payments", "investment", "utilization", "close"].includes(tabKey) ? tabKey : "preview";
  const readFilter = (key: string, options?: string[]) => {
    const values = params.getAll(key), value = values.length === 1 ? values[0] : undefined;
    return value && (!options || options.includes(value)) ? value : undefined;
  };
  const filter = readFilter("ledgerGap");
  const metric = metricKey && Object.hasOwn(metrics, metricKey) ? metricKey as Metric : undefined;
  // URL 只保留筛选。返回时重新读取当前获权的期间及金额。
  const costFilter: CostFilter = {
    kind: readFilter("costKind", Object.keys(periodCostOrigins)), classification: readFilter("costClass", ["capital", "expense"]),
    period: readFilter("costPeriod", ["service", "recorded"]), status: unassigned ? undefined : readFilter("costStatus", ["outstanding", "settled", "unknown"]),
    keyword: readFilter("costKeyword")
  };
  const focused = fromOrder !== null && (tab === "preview" || tab === "recorded");
  const focusExit = fromExit !== null && (tab === "investment" || tab === "recorded");
  // 赔偿不是租金、实收或处置款分录。定向查一笔原分录时，不附带整月其他案件和整单资金。
  const selectLosses = (rows: AssetCompensation[] | undefined, gap?: string) => {
    if (!rows || metric || focusExit || (focused && (entryKey !== null || serviceMonth !== null))) return undefined;
    return rows.filter(row => (!focused || row.orderId === fromOrder) && (!gap || row.gaps.some(code =>
      (code.startsWith("compensation_") ? code : "compensation_" + code) === gap)));
  };
  // 处置款同时核退出单和原流水编号，未匹配时保留空结果。
  const selectExit = (rows: AssetPeriodEntry[]) => focusExit
    ? rows.filter(row => row.source === "disposal" && row.sourceId === fromExit && row.key === entryKey) : rows;
  const selectEntries = (rows: AssetPeriodEntry[]) => {
    // 参数只在当前获权的期间分录里做精确匹配。无匹配时不展示同月其他订单作为替代。
    const scoped = metric ? rows.filter(entry => relatedEntry(metric, entry)) : rows;
    const shown = focused ? scoped.filter(row => row.source === "order" && row.sourceId === fromOrder
      && (entryKey === null || row.key === entryKey) && (serviceMonth === null || row.month === serviceMonth)) : scoped;
    return selectExit(shown);
  };
  const cashEvents = current.entries.filter(row => ["capitalPaid", "expensePaid", "received", "refunded", "voided", "disposal"].includes(row.metric)
    && Date.parse(row.occurredAt) <= Date.parse(view.observedAt) && Date.parse(row.occurredAt) < Date.parse(view.endAt))
    .sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
  const selectedCash = selectExit(cashEvents);
  // 原付款和退回沿同一个事件编号核对。期间、搜索及状态筛选都不能漏减其他月份的退回。
  const byId = new Map(view.payments.map(row => [row.id, row]));
  // 兼容旧读口只在期间分录中提供承接份额的情形。已列入逐笔履历的原件不再另列或加总。
  const carried = new Map<string, AssetPeriodEntry>();
  if (isLot) {
    for (const entry of [...current.entries, ...view.recorded]) {
      if (entry.source === "receipt" && (entry.metric === "capitalPaid" || entry.metric === "expensePaid") && !byId.has(entry.key))
        carried.set(itemKey(entry), entry);
    }
  }
  // 成本确认跨月且可能追加更正，按原来源和分类联查付款，保留各笔对应的原修订。
  const keyword = costFilter.keyword?.trim().toLocaleLowerCase() ?? "";
  const includes = (row: CostIdentity) => (!costFilter.kind || row.kind === costFilter.kind)
    && (!costFilter.classification || row.classification === costFilter.classification);
  const thisMonth = (instant: string) => businessDateKey(instant, view.timeZone).slice(0, 7) === view.month;
  const wanted = (row: CostIdentity) => JSON.stringify([row.kind, row.id, row.classification]);
  const related = new Set(view.payments.filter(row => [row.id, row.reference, row.originalId, row.originLotId].some(value => value?.toLocaleLowerCase().includes(keyword)))
    .map(row => wanted(row.source)));
  const shareCost = (entry: AssetPeriodEntry): CostIdentity => ({ kind: "receipt", id: entry.sourceId,
    classification: entry.metric === "capitalPaid" ? "capital" : "expense" });
  for (const entry of carried.values()) {
    if (keyword && entry.key.toLocaleLowerCase().includes(keyword)) related.add(wanted(shareCost(entry)));
  }
  const matching = (row: CostIdentity) => !keyword || row.id.toLocaleLowerCase().includes(keyword) || related.has(wanted(row));
  const service = new Set(current.entries.filter(entry => entry.metric === "capital" || entry.metric === "expense")
    .map(entry => JSON.stringify([entry.source, entry.sourceId, entry.metric])));
  const scopedCosts = view.costs.filter(row => {
    if (!includes(row) || !matching(row)) return false;
    if (unassigned) return true;
    if (costFilter.status === "outstanding" && row.outstanding <= 0) return false;
    if (costFilter.status === "settled" && (row.outstanding !== 0 || row.paid == null)) return false;
    if (costFilter.status === "unknown" && row.paid != null) return false;
    return true;
  });
  // 本月实付可能来自往月成本，按资金发生或登记时间独立截取。
  const costRows = scopedCosts.filter(row => {
    if (costFilter.period === "recorded") return thisMonth(row.recordedAt);
    return costFilter.period !== "service" || service.has(wanted(row));
  });
  const displayed = new Set(scopedCosts.map(wanted));
  const paymentMatches = (source: CostIdentity, row: { occurredAt: string; recordedAt: string }) =>
    includes(source) && matching(source) && (unassigned || !costFilter.status || displayed.has(wanted(source)))
    && (!costFilter.period || thisMonth(costFilter.period === "recorded" ? row.recordedAt : row.occurredAt));
  const focusPayment = tab === "payments" && entryKey !== null;
  const paymentRows = [...byId.values()].filter(row => focusPayment ? row.id === entryKey : paymentMatches(row.source, row));
  const shares = [...carried.values()].filter(row => focusPayment ? row.key === entryKey : paymentMatches(shareCost(row), row));
  return { tab, tabKey, metric, filter, focused, fromOrder, focusExit, fromExit, entryKey, serviceMonth, isLot, handoverGaps,
    unassigned, costFilter, focusPayment, byId, carried, shares, costRows, paymentRows, selectEntries, selectedCash, selectLosses };
}

/** 只接导出端重核后的同版月账。原版或调整版不携带今天的实付和退出，局部明细不附整月小计。 */
export function periodDownload(view: AssetPeriodView, selection: ReturnType<typeof periodLedgerSelection>) {
  const { target, locationId, month, timeZone, currency, previewToken, observedAt, revision } = view;
  const scope = { target, locationId, month, timeZone, currency, previewToken, observedAt, revision };
  const { tab, tabKey, costRows, paymentRows, costFilter, focusPayment, unassigned, shares, focused, focusExit, fromOrder,
    fromExit, entryKey, serviceMonth, filter, metric, selectedCash, selectEntries, selectLosses } = selection;
  if (tab === "payments") return { ...scope, basis: tab, filters: focusPayment ? { entryKey } : costFilter,
    costs: focusPayment ? [] : costRows.map(row => unassigned ? { ...row, outstanding: null } : row),
    payments: paymentRows, carried: shares, unassigned };
  const origin = { ...(focused && { fromOrder, serviceMonth, entryKey }), ...(focusExit && { fromExit, entryKey }) };
  if (tab === "investment" && focusExit) return { ...scope, basis: tab, filters: origin, entries: selectedCash };
  if (tab === "recorded") return { ...scope, basis: tab, filters: { ...origin, metric }, entries: selectEntries(view.recorded),
    recordedCompensations: selectLosses(view.recordedCompensations) };
  if (tab === "close" && (tabKey === "closed" || tabKey === "adjusted")) return null;
  if (tab === "preview" || tab === "adjusted" || tab === "closed") {
    const snapshot = tab === "preview" ? view.current : view[tab];
    if (!snapshot) return null;
    const gap = filter && snapshot.gaps.includes(filter) ? filter : undefined;
    const partial = !!metric || !!gap || focused;
    if (tab !== "preview" || partial) return { ...scope, basis: tab, requestedBasis: tabKey === "adjusted" ? tabKey : tab,
      version: snapshot.version, observedAt: snapshot.observedAt, filters: { ...origin, metric, gap },
      gaps: gap ? [gap] : snapshot.gaps, entries: selectEntries(snapshot.entries), compensations: selectLosses(snapshot.compensations, gap),
      ...(!partial && { amounts: snapshot.amounts }) };
  }
  return view;
}
