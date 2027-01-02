/** 只有候补分析和经营收益均获授权才按需读取。分组、成交与缺件各用原身份，不在页面分摊或累计整单金额。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { WaitlistPeriod, WaitlistModelKey, WaitlistModelImpact } from "@rental-os/rental-core";
import { downloadAccounting } from "../catalog/accounting-export";
import { SelectedPlanChanges, SelectedWaitlistPlan, WaitlistOperatingComparison, modelKey } from "./WaitlistOperatingComparison";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { RentAssetLink } from "./RentAssetShares";
import { accountingGap } from "../catalog/asset-accounting-messages";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { planLabels, type WaitlistClient } from "./WaitlistOrderSource";
import { WaitlistFulfillment } from "./WaitlistFulfillment";
import { RequestedQuantities, WaitlistInventoryImpact } from "./WaitlistInventoryImpact";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES } from "./pages";
import { OrderMoney } from "./OrderDetailSummary";
import { knownMoney } from "./orderDetailPresentation";

type Insight = Awaited<ReturnType<WaitlistClient["insight"]>>;
type Demand = Insight["demands"][number];
type Trade = Insight["trades"][number];
type Group = Insight["groups"][number];
type Substitution = Insight["substitutions"][number];
type GroupSelection = { snapshot: Insight; group: Group; basis: "retained" | "cash" };
type Options = { value: string; label: string }[];
const sources = { instant: "当次找货", intent: "留存候补" };
export const waitlistStatuses = { active: "等待中", paused: "已暂停", expired: "已过期", cancelled: "已取消", converted: "已转单" };

export function samePeriod(a: WaitlistPeriod, b: WaitlistPeriod) {
  return Date.parse(a.from) === Date.parse(b.from) && Date.parse(a.before) === Date.parse(b.before)
    && Date.parse(a.asOf) === Date.parse(b.asOf) && a.locationId === b.locationId && a.itemGroupId === b.itemGroupId;
}

export function WaitlistInsightPanel({ client, period, scope, items, places, open, tradeIntent, setOpen, openIntent, monthToDate }: {
  client: WaitlistClient; period: WaitlistPeriod; scope: string; items: Options; places: Options;
  monthToDate(from: string): void;
  open: boolean; tradeIntent: string | null; setOpen(value: boolean, tradeIntent?: string): void; openIntent(id: string): void;
}) {
  const { getSession, runtime, navigation } = useRentalOrderContext();
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const tradeTitle = useRef<HTMLSpanElement>(null);
  const demandTitle = useRef<HTMLSpanElement>(null);
  const [compare, setCompare] = useState<WaitlistModelKey[]>([]);
  const [impactSelection, setImpactSelection] = useState<{ snapshot: Insight; row: WaitlistModelImpact; kind: "all" | "waiting" | "quotes" }>();
  const [substitutionSelection, setSubstitutionSelection] = useState<{ snapshot: Insight; row: Substitution }>();
  const activeSnapshot = useRef<Insight | undefined>(undefined);
  const exportScope = useRef<string | undefined>(undefined);
  const [groupSelection, setGroupSelection] = useState<GroupSelection>();
  const [affectedOnly, setAffectedOnly] = useState<Insight>();
  const amountTitle = useRef<HTMLSpanElement>(null);
  const canRead = () => {
    const session = getSession();
    return session.authenticated && session.sessionVerified && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && session.hasPermission("rental-os:member:view") && session.hasPermission("rental-os:order:view")
      && session.hasPermission("rental-core:waitlist:view") && session.hasPermission("rental-core:waitlist:analyze")
      && session.hasPermission("rental-core:asset:profit:view")
      && host.canAccess("rental", RENTAL_ORDER_PAGES.waitlist.permissions)
      && host.canAccess("rental", RENTAL_CATALOG_PAGES.period.permissions);
  };
  const check = () => { if (!canRead()) throw new DOMException(t("经营范围已变化"), "AbortError"); };
  const request = { ...period, ...(compare.length ? { compare } : {}) };
  const query = useQuery({ queryKey: ["rental-core", "waitlist", scope, "insight", request], enabled: open && canRead(),
    retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      const data = await client.insight(request);
      check();
      const intents = new Set(data.demands.map(row => row.intentId));
      const orders = data.trades.flatMap(row => row.orderId ? [row.orderId] : []);
      if (signal.aborted || !samePeriod(period, data.period) || !data.timeZone || intents.size !== data.demands.length
        || (data.operating?.length ?? 0) !== compare.length || data.operating?.some((item,i) => modelKey(item) !== modelKey(compare[i]))
        || new Set(orders).size !== orders.length || new Set(data.trades.map(row => row.quoteId)).size !== data.trades.length
        || data.trades.some(row => !row.quoteId || !Object.hasOwn(planLabels, row.kind) || !Object.hasOwn(sources, row.source)
          || (row.source === "intent" ? !row.intentId || !intents.has(row.intentId) : !!row.intentId))) throw new Error(t("候补范围已变化"));
      new Intl.DateTimeFormat(locale, { timeZone: data.timeZone });
      return data;
    } });
  const data = canRead() && open && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  // 同一快照可以切换缺件池或订单组。导出等待期间换筛选、关页或离开原范围均停止下载。
  const selectionKey = JSON.stringify([tradeIntent, affectedOnly === data, impactSelection?.kind,
    impactSelection && modelKey(impactSelection.row), substitutionSelection?.row.original, substitutionSelection?.row.selected,
    groupSelection?.basis, groupSelection?.group]);
  useLayoutEffect(() => {
    activeSnapshot.current = data;
    exportScope.current = selectionKey;
    return () => { activeSnapshot.current = undefined; exportScope.current = undefined; };
  }, [data, selectionKey]);
  if (!canRead()) return null;
  if (!open) return <div><Button onClick={() => setOpen(true)}>{t("联合核对")}</Button></div>;
  // 只收窄同一份受权快照的报价表。缺件池和期间小计不参与整单成交的关联或计数。
  const selected = tradeIntent === null ? undefined : data?.demands.find(row => row.intentId === tradeIntent);
  const selectedGroup = tradeIntent === null && groupSelection?.snapshot === data ? groupSelection : undefined;
  const selectedImpact = tradeIntent === null && impactSelection?.snapshot === data ? impactSelection : undefined;
  const pool = selectedImpact?.kind === "quotes" ? selectedImpact.row : undefined;
  const substitution = tradeIntent === null && substitutionSelection?.snapshot === data ? substitutionSelection?.row : undefined;
  const union = !pool && !substitution && tradeIntent === null && !!data && affectedOnly === data;
  const groups = substitution?.tradeGroups ?? pool?.tradeGroups ?? (union ? data?.affectedGroups : data?.groups);
  const quoteFilter = substitution ? new Set(substitution.quoteIds) : pool ? new Set(pool.affectedQuoteIds)
    : union ? new Set(data!.models.flatMap(row => row.affectedQuoteIds)) : null;
  const demandFilter = selectedImpact && !pool ? new Set(selectedImpact.kind === "waiting"
    ? selectedImpact.row.waitingIntentIds : selectedImpact.row.intentIds) : null;
  const demandRows = demandFilter ? data?.demands.filter(row => demandFilter.has(row.intentId)) : data?.demands;
  const selectImpact = (row: WaitlistModelImpact, kind: "all" | "waiting" | "quotes") => {
    if (!data || !canRead() || activeSnapshot.current !== data || !data.models.includes(row)) return;
    setGroupSelection(undefined);
    setAffectedOnly(undefined);
    setSubstitutionSelection(undefined);
    setImpactSelection({ snapshot: data, row, kind });
    setOpen(true);
    (kind === "quotes" ? amountTitle : demandTitle).current?.focus();
  };
  const selectSubstitution = (row: Substitution) => {
    if (!data || !canRead() || activeSnapshot.current !== data || !data.substitutions?.includes(row)) return;
    setImpactSelection(undefined);
    setGroupSelection(undefined);
    setAffectedOnly(undefined);
    setSubstitutionSelection({ snapshot: data, row });
    setOpen(true);
    amountTitle.current?.focus();
  };
  const intentTrades = tradeIntent === null ? data?.trades : data?.trades.filter(row => selected && row.source === "intent" && row.intentId === selected.intentId);
  const relatedTrades = quoteFilter ? intentTrades?.filter(row => quoteFilter.has(row.quoteId)) : intentTrades;
  const trades = selectedGroup ? relatedTrades?.filter(row => row.source === selectedGroup.group.source
    && row.currency === selectedGroup.group.currency && row.taxRate === selectedGroup.group.taxRate && row.orderId && row.ordered !== null
    && (selectedGroup.basis === "retained" ? !row.cancelled : knownMoney(row.attributedCash))) : relatedTrades;
  const expectedOrders = selectedGroup?.basis === "retained" ? selectedGroup.group.retainedOrders : selectedGroup?.group.cashOrders;
  const completeGroup = (!selectedGroup || trades?.length === expectedOrders) && (!quoteFilter || relatedTrades?.length === quoteFilter.size);
  const ordered = selected && trades?.find(row => row.orderId);
  const showTrades = (id?: string, affected = false) => {
    if (!canRead() || !data || activeSnapshot.current !== data || id && !data.demands.some(row => row.intentId === id)) return;
    setGroupSelection(undefined);
    setImpactSelection(undefined);
    setSubstitutionSelection(undefined);
    setAffectedOnly(affected ? data : undefined);
    setOpen(true, id);
    (affected ? amountTitle : tradeTitle).current?.focus();
  };
  const groupActions = (group: Group) => {
    const inspect = (basis: GroupSelection["basis"]) => {
      if (!canRead() || !data || activeSnapshot.current !== data || !groups?.includes(group)) return;
      setGroupSelection({ snapshot: data, group, basis });
      if (!pool) setImpactSelection(undefined);
      setOpen(true);
      tradeTitle.current?.focus();
    };
    return <>
      <Button type="link" disabled={!Number.isSafeInteger(group.retainedOrders) || !(group.retainedOrders > 0)}
        onClick={() => inspect("retained")}>{t("核对未撤单")}</Button>
      <Button type="link" disabled={!Number.isSafeInteger(group.cashOrders) || !(group.cashOrders > 0)}
        onClick={() => inspect("cash")}>{t("核对已核现金")}</Button>
    </>;
  };
  const missing = t("未提供");
  // 旧版联合核对没有逐池观察时点和已核小计。缺项保留未知，零笔、零元按原值显示。
  const at = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString(locale, { timeZone: data?.timeZone }) : missing;
  const recovery = (recoveredAt: string | null, shortageAt: string | null) => {
    if (!shortageAt || !(Date.parse(shortageAt) <= Date.parse(period.asOf))) return missing;
    if (recoveredAt === null) return t("尚未观察到原样恢复");
    return Date.parse(recoveredAt) > Date.parse(shortageAt) && Date.parse(recoveredAt) <= Date.parse(period.asOf)
      ? at(recoveredAt) : t("待核实");
  };
  const count = (value: number | null | undefined) => value != null && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(locale) : missing;
  const product = (id: string) => items.find(row => row.value === id)?.label ?? id;
  const place = (id: string) => places.find(row => row.value === id)?.label ?? id;
  const selectedName = selectedImpact && product(selectedImpact.row.itemGroupId) + " · " + place(selectedImpact.row.locationId);
  const routeName = substitution && [substitution.original, substitution.selected]
    .map(key => product(key.itemGroupId) + " · " + place(key.locationId)).join(" → ");
  const canExport = () => canRead() && getSession().hasPermission("rental-core:asset:profit:export");
  const filtered = !!(quoteFilter || selectedGroup || tradeIntent !== null || demandFilter);
  const exportReady = completeGroup && (tradeIntent === null || !!selected) && (!demandFilter || demandRows?.length === demandFilter.size);
  const exportAnalysis = async () => {
    if (!exportReady || !canExport() || !data?.canExport || !data.previewToken || activeSnapshot.current !== data
      || exportScope.current !== selectionKey) throw new Error(t("经营范围已变化"));
    const original = await client.insight({ ...request, exportVersion: data.previewToken });
    if (!canExport() || data !== activeSnapshot.current || !original.canExport || !samePeriod(period, original.period)
      || exportScope.current !== selectionKey || original.previewToken !== data.previewToken) throw new Error(t("经营范围已变化"));
    if (!filtered) return downloadAccounting(original);
    const { period: range, timeZone, previewToken } = original;
    const context = { period: range, timeZone, previewToken };
    const model = ({ locationId, itemGroupId }: WaitlistModelKey) => ({ locationId, itemGroupId });
    if (demandFilter && selectedImpact && selectedImpact.kind !== "quotes") {
      const demands = original.demands.filter(row => demandFilter.has(row.intentId));
      if (demands.length !== demandFilter.size) throw new Error(t("经营范围已变化"));
      return downloadAccounting({ ...context, selection: { kind: selectedImpact.kind, model: model(selectedImpact.row) }, demands });
    }
    const ids = new Set(trades?.map(row => row.quoteId));
    const rows = original.trades.filter(row => ids.has(row.quoteId));
    if (rows.length !== ids.size || rows.length !== trades?.length) throw new Error(t("经营范围已变化"));
    const group = selectedGroup?.group;
    downloadAccounting({ ...context, trades: rows, selection: { kind: "quotes",
      pool: pool ? model(pool) : union ? "union" : undefined, intentId: selected?.intentId,
      substitution: substitution && { original: model(substitution.original), selected: model(substitution.selected) },
      group: selectedGroup && group ? { source: group.source, currency: group.currency, taxRate: group.taxRate,
        basis: selectedGroup.basis, orders: rows.length,
        amount: selectedGroup.basis === "retained" ? group.retainedAmount : group.attributedCash } : undefined } });
  };
  const tax = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 6 });
  const amount = (value: number | null | undefined, currency: string) => knownMoney(value) ? <OrderMoney value={value} currency={currency} /> : missing;
  const intent = (id: string) => <>{compact && <div>{id}</div>}<Button type="link" onClick={() => {
    if (canRead() && data && activeSnapshot.current === data && data.demands.some(row => row.intentId === id)) openIntent(id);
  }}>{compact ? t("候补详情") : id}</Button></>;
  const orderLink = ({ orderId }: Trade) => orderId ? <>{compact && <div>{orderId}</div>}<Button type="link" onClick={() => {
    if (canRead() && data && activeSnapshot.current === data && data.trades.some(row => row.orderId === orderId)
      && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions)) navigation.openOrder(orderId);
  }}>{compact ? t("查看原订单") : orderId}</Button></> : missing;
  const gaps = (trade: Trade) => trade.gaps.map(reason => t(accountingGap(reason))).join(" · ") || "—";
  const cancelled = (trade: Trade) => trade.cancelled ? <DataTableStatus tone="warning" variant="soft">{t("已撤单")}</DataTableStatus> : "—";
  const reductions = (trade: Trade) => {
    if (!trade.orderId) return "—";
    if (!trade.reductions) return t("部分取消依据待核");
    if (!trade.reductions.length) return "—";
    return <details>
      <summary>{t("部分取消记录")} · {count(trade.reductions.length)}</summary>
      {trade.reductions.map(change => <div key={change.sequence}>
        {t("变更序号")} {change.sequence} · {at(change.appliedAt)}
        {change.items.map(item => <div key={item.lineId}>
          {item.itemGroupId ? product(item.itemGroupId) : t("待核实")} · {t("订单行")} {item.lineId} · {t("取消数量")} {count(item.quantity)}
          {item.originalQuantity != null && <> / {count(item.originalQuantity)}</>}
        </div>)}
      </div>)}
    </details>;
  };
  const demandFacts = (row: Demand) => [
    { key: "intent", label: t("候补编号"), value: intent(row.intentId), wide: true },
    { key: "status", label: t("候补状态"), value: t(waitlistStatuses[row.status]) },
    { key: "revision", label: t("修订"), value: count(row.revision) },
    { key: "lines", label: t("整单行数"), value: count(row.lines) },
    { key: "pools", label: t("历史缺件池数"), value: count(row.shortages.length) },
    { key: "quantity", label: t("整单需求数量"), value: <RequestedQuantities demand={row} product={product} />, wide: true },
    { key: "registered", label: t("登记时间"), value: at(row.requestedAt) },
    { key: "checked", label: t("最近核对"), value: at(row.lastCheckedAt) },
    { key: "missing", label: t("首次观察缺件"), value: at(row.missingAt) },
    { key: "expected", label: t("预计恢复"), value: at(row.expectedAt) },
    { key: "recovered", label: t("首次观察到恢复"), value: recovery(row.recoveredAt, row.missingAt) }
  ];
  const related = (row: Demand) => <Button type="link" title={t("核对本条报价与订单")} onClick={() => showTrades(row.intentId)}>
    {t("核对缺件与成交")}</Button>;
  const history = (row: Demand) => <Table rowKey="itemGroupId" dataSource={row.shortages} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
    compactRow={compact ? line => <RecordFacts items={[
      { key: "item", label: t("缺件商品"), value: product(line.itemGroupId), wide: true },
      { key: "source", label: t("原缺件记录行"), value: line.lineId, wide: true },
      { key: "first", label: t("首次观察缺件"), value: at(line.firstMissingAt) }, { key: "qty", label: t("首次缺量"), value: count(line.missingQuantity) },
      { key: "last", label: t("最近观察缺件"), value: at(line.lastMissingAt) }, { key: "latest", label: t("最近缺量"), value: count(line.lastMissingQuantity) },
      { key: "recovery", label: t("原清单恢复观察时间"), value: recovery(line.recoveredAt, line.lastMissingAt) }, { key: "reason", label: t("原因"), value: t(line.reason) }
    ]} /> : undefined} columns={[
      { title: t("缺件商品"), render: (_, line) => <DataTableText primary={product(line.itemGroupId)} secondary={line.itemGroupId} /> },
      { title: t("原缺件记录行"), dataIndex: "lineId" },
      { title: t("首次观察缺件"), render: (_, line) => at(line.firstMissingAt) },
      { title: t("首次缺量"), render: (_, line) => count(line.missingQuantity) },
      { title: t("最近观察缺件"), render: (_, line) => at(line.lastMissingAt) },
      { title: t("最近缺量"), render: (_, line) => count(line.lastMissingQuantity) },
      { title: t("原清单恢复观察时间"), render: (_, line) => recovery(line.recoveredAt, line.lastMissingAt) },
      { title: t("原因"), render: (_, line) => t(line.reason) }
    ]} />;
  const impact = (row: Demand) => <RecordDetailStack key={row.intentId}>
    <WaitlistInventoryImpact demand={row} product={product} at={at} asOf={period.asOf} recovery={recovery} compact={compact} />
    {row.shortages.length > 0 && <ListSection title={t("历史缺件池")}>{history(row)}</ListSection>}
  </RecordDetailStack>;
  const assets = (trade: Trade) => {
    const { orderId, assetCash, currency } = trade;
    if (!canRead()) return null;
    const plan = trade.plan && <SelectedWaitlistPlan plan={trade.plan} product={product} place={place} at={at} currency={currency} />;
    if (!orderId) return plan;
    // 本单现金没有服务月维度。旧版缺字段或出现同一对象多行时，不能按租金份额推算，也不能重复列款。
    const cash = Array.isArray(assetCash) && assetCash.length && assetCash.every(row => typeof row?.assetId === "string" && row.assetId)
      && new Set(assetCash.map(row => row.assetId)).size === assetCash.length ? assetCash : undefined;
    const cashAmount = (value: number) => knownMoney(value) ? <OrderMoney value={value} currency={currency} /> : t("待核实");
    const periodLink = (row: Trade["assets"][number]) => <AssetPeriodLink subject={row} month={row.month} metric="rent" check={check} origin={{ orderId }} />;
    return <RecordDetailStack>
      {plan}
      <p className="muted">{t("每个资产或批次在本单只列一次现金，跨月租金按服务月分列。")}</p>
      <ListSection title={t("按资产或批次核对现金") + " · " + currency}>
        {cash ? <Table rowKey="assetId" dataSource={cash} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={row} compact />, wide: true },
            { key: "collected", label: t("实收含本单核销"), value: cashAmount(row.collected) },
            { key: "refunded", label: t("客户实退"), value: cashAmount(row.refunded) },
            { key: "voided", label: t("企业核销冲销"), value: cashAmount(row.voided) },
            { key: "net", label: t("净实收归属"), value: cashAmount(row.net) }
          ]} /> : undefined} columns={[
            { title: t("资产或批次"), render: (_, row) => <RentAssetLink asset={row} /> },
            { title: t("实收含本单核销"), render: (_, row) => cashAmount(row.collected) },
            { title: t("客户实退"), render: (_, row) => cashAmount(row.refunded) },
            { title: t("企业核销冲销"), render: (_, row) => cashAmount(row.voided) },
            { title: t("净实收归属"), render: (_, row) => cashAmount(row.net) }
          ]} /> : <p>{t("逐件现金归属待核实")}</p>}
      </ListSection>
      <ListSection title={t("按服务月核对租金") + " · " + currency}>
        {trade.assets?.length ? <Table rowKey={row => JSON.stringify([row.assetId, row.month])}
          dataSource={trade.assets} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={row} compact />, wide: true },
            { key: "month", label: t("服务月份"), value: row.month }, { key: "rent", label: t("已归属租金"), value: amount(row.rent, currency) },
            { key: "open", label: t("操作"), value: periodLink(row) }
          ]} /> : undefined} columns={[
            { title: t("资产或批次"), render: (_, row) => <RentAssetLink asset={row} /> }, { title: t("服务月份"), dataIndex: "month" },
            { title: t("已归属租金"), render: (_, row) => amount(row.rent, currency) }, { title: t("操作"), render: (_, row) => periodLink(row) }
          ]} /> : <p>{t("服务月租金归属待核实")}</p>}
      </ListSection>
    </RecordDetailStack>;
  };
  return <ListSection title={t("联合核对")} extra={<>{toggle}
    {data?.canExport && canExport() && <ActionButton variant="secondary" disabled={!exportReady}
      label={t(demandFilter ? "导出筛选需求" : filtered ? "导出筛选报价与订单" : "导出联合经营明细")} onAction={exportAnalysis} />}
    {!!compare.length && <Button onClick={() => setCompare([])}>{t("清除经营对比")}</Button>}
    <Button onClick={() => setOpen(false)}>{t("收起")}</Button></>}>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {data && <RecordDetailStack>
        <RecordFacts items={[
          { key: "range", label: t("登记区间"), value: at(period.from) + " — " + at(period.before) },
          { key: "asOf", label: t("截至时点"), value: at(period.asOf) }, { key: "zone", label: t("时区"), value: data.timeZone },
          { key: "location", label: t("地点"), value: places.find(row => row.value === period.locationId)?.label ?? period.locationId ?? t("全部地点") },
          { key: "group", label: t("商品"), value: items.find(row => row.value === period.itemGroupId)?.label ?? period.itemGroupId ?? t("全部商品") }
        ]} />
        {data.models && data.operating && <WaitlistOperatingComparison data={data} compact={compact} check={check} product={product} place={place} at={at}
          change={key => {
            if (!canRead() || activeSnapshot.current !== data) return;
            setCompare(previous => previous.some(item => modelKey(item) === modelKey(key))
              ? previous.filter(item => modelKey(item) !== modelKey(key)) : [...previous, key]);
          }} monthToDate={() => { if (canRead() && activeSnapshot.current === data) monthToDate(data.businessMonthStart); }}
          showSubstitution={selectSubstitution} showQuotes={row => selectImpact(row, "quotes")}
          showIntents={(row, waiting) => selectImpact(row, waiting ? "waiting" : "all")} />}
        <ListSection title={<span ref={amountTitle} tabIndex={-1}>{t("按来源、币种与税率核对")}</span>}
          extra={<>{data.affectedGroups && !union && <Button onClick={() => showTrades(undefined, true)}>{t("只看缺件关联整单")}</Button>}
            {quoteFilter && <Button onClick={() => showTrades()}>{t("显示全部报价")}</Button>}</>}>
          {union && <p>{t("已合并全部缺件池。同一报价和订单各计一次。")}</p>}
          {pool && <p>{selectedName} · {t("受影响报价")} · {t("同单金额可能关联多个缺件池，请勿跨池相加。")}</p>}
          {substitution && <p>{routeName} · {t("金额按整单列示，不代表替代件收入。")}</p>}
          <p>{t("未撤单成交额按原订单计。净现金仅汇总已核实归属的订单，含撤单后的实退。")}</p>
          <p>{t("部分取消按生效时间列出。原成交金额保留建单时的金额。")}</p>
          <Table<Group> key={substitution ? JSON.stringify([substitution.original, substitution.selected]) : pool ? modelKey(pool) : union ? "affected" : "all"}
            rowKey={row => JSON.stringify([row.source, row.currency, row.taxRate])}
            dataSource={groups ?? []} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
            compactRow={compact ? row => <RecordFacts items={[
              { key: "source", label: t("来源"), value: t(sources[row.source]) }, { key: "currency", label: t("币种"), value: row.currency },
              { key: "tax", label: t("税率"), value: tax.format(row.taxRate), wide: true },
              { key: "quotes", label: t("报价数"), value: count(row.quotes) }, { key: "quoted", label: t("应付报价"), value: amount(row.quoted, row.currency) },
              { key: "orders", label: t("成交订单"), value: count(row.orders) }, { key: "ordered", label: t("原成交金额"), value: amount(row.ordered, row.currency) },
              { key: "cancelled", label: t("成交后撤单"), value: count(row.cancelled) }, { key: "refund", label: t("撤单金额"), value: amount(row.cancelledAmount, row.currency) },
              { key: "retained", label: t("未撤单订单数"), value: count(row.retainedOrders) }, { key: "total", label: t("未撤单原成交额"), value: amount(row.retainedAmount, row.currency) },
              { key: "cashOrders", label: t("已核净现金订单数"), value: count(row.cashOrders) },
              { key: "cash", label: t("已核归属净现金小计"), value: amount(row.attributedCash, row.currency) },
              { key: "actions", label: t("操作"), value: groupActions(row), wide: true }
            ]} /> : undefined} columns={[
            { title: t("来源"), render: (_, row) => t(sources[row.source]) }, { title: t("币种"), dataIndex: "currency" },
            { title: t("税率"), render: (_, row) => tax.format(row.taxRate) },
            { title: t("报价数"), dataIndex: "quotes" }, { title: t("应付报价"), render: (_, row) => amount(row.quoted, row.currency) },
            { title: t("成交订单"), dataIndex: "orders" }, { title: t("原成交金额"), render: (_, row) => amount(row.ordered, row.currency) },
            { title: t("成交后撤单"), dataIndex: "cancelled" }, { title: t("撤单金额"), render: (_, row) => amount(row.cancelledAmount, row.currency) },
            { title: t("未撤单订单数"), render: (_, row) => count(row.retainedOrders) },
            { title: t("未撤单原成交额"), render: (_, row) => amount(row.retainedAmount, row.currency) },
            { title: t("已核净现金订单数"), render: (_, row) => count(row.cashOrders) },
            { title: t("已核归属净现金小计"), render: (_, row) => amount(row.attributedCash, row.currency) },
            { title: t("操作"), render: (_, row) => groupActions(row) }
          ]} />
        </ListSection>
        <ListSection title={<span ref={demandTitle} tabIndex={-1}>{t("整单需求与缺件恢复")}</span>}
          extra={demandFilter && <Button onClick={() => setImpactSelection(undefined)}>{t("显示全部需求")}</Button>}>
          {demandFilter && <p>{selectedName} · {t(selectedImpact?.kind === "waiting" ? "只看仍缺件" : "查看相关需求")}</p>}
          <p>{t("同一库存池的缺量只列一次。最近缺量取该池上次缺件记录，恢复时间取此后首次观察到原清单可满足的时点。")}</p>
          <Table key={JSON.stringify([selectedName,selectedImpact?.kind])} rowKey="intentId" dataSource={demandRows ?? []} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
            compactRow={compact ? row => <RecordFacts items={[...demandFacts(row),
              { key: "trades", label: t("成交关联"), value: related(row), wide: true }]} /> : undefined} columns={[
            { title: t("候补编号"), render: (_, row) => intent(row.intentId) },
            { title: t("成交关联"), render: (_, row) => related(row) },
            { title: t("候补状态"), render: (_, row) => t(waitlistStatuses[row.status]) }, { title: t("修订"), dataIndex: "revision" },
            { title: t("整单行数"), render: (_, row) => count(row.lines) },
            { title: t("整单需求数量"), render: (_, row) => <RequestedQuantities demand={row} product={product} /> },
            { title: t("历史缺件池数"), render: (_, row) => row.shortages.length },
            { title: t("登记时间"), render: (_, row) => at(row.requestedAt) }, { title: t("首次观察缺件"), render: (_, row) => at(row.missingAt) },
            { title: t("预计恢复"), render: (_, row) => at(row.expectedAt) },
            { title: t("首次观察到恢复"), render: (_, row) => recovery(row.recoveredAt, row.missingAt) },
            { title: t("最近核对"), render: (_, row) => at(row.lastCheckedAt) }
          ]} expandable={compact ? undefined : { expandedRowRender: impact }} />
        </ListSection>
        <ListSection title={<span ref={tradeTitle} tabIndex={-1}>{t("原报价、订单与经营归属")}</span>}
          titlePlacement="above" extra={(tradeIntent !== null || selectedGroup || quoteFilter) && <Button onClick={() => showTrades()}>{t("显示全部报价")}</Button>}>
          {quoteFilter && <p>{routeName ?? (pool ? selectedName : t("全部缺件池"))} · {t(substitution ? "换型成交订单" : "受影响报价")}</p>}
          {tradeIntent !== null && !selected && <Alert type="warning" title={t("当前核对范围内未找到这条候补，请重新选择。")} />}
          {selectedGroup && <RecordFacts items={[
            { key: "source", label: t("来源"), value: t(sources[selectedGroup.group.source]) },
            { key: "currency", label: t("币种"), value: selectedGroup.group.currency },
            { key: "tax", label: t("税率"), value: tax.format(selectedGroup.group.taxRate) },
            { key: "orders", label: t(selectedGroup.basis === "retained" ? "未撤单订单数" : "已核净现金订单数"), value: count(expectedOrders) },
            { key: "amount", label: t(selectedGroup.basis === "retained" ? "未撤单原成交额" : "已核归属净现金小计"),
              value: amount(selectedGroup.basis === "retained" ? selectedGroup.group.retainedAmount : selectedGroup.group.attributedCash, selectedGroup.group.currency) }
          ]} />}
          {!completeGroup && <Alert type="warning" title={t("分组订单与原明细未能核齐，请重新读取联合核对。")}
            action={<ActionButton variant="secondary" label={t("重新读取")} onAction={() => query.refetch({ throwOnError: true })} />} />}
          {selected && trades && <RecordDetailStack>
            <RecordFacts items={[...demandFacts(selected),
              { key: "quotes", label: t("报价数"), value: count(trades.length) },
              { key: "orders", label: t("成交订单"), value: count(trades.filter(row => row.orderId).length) },
              { key: "cancelled", label: t("成交后撤单"), value: count(trades.filter(row => row.cancelled).length) }
            ]} />
            {impact(selected)}
          </RecordDetailStack>}
          <Table<Trade> key={JSON.stringify([tradeIntent, period, pool && modelKey(pool), union, selectedGroup && [selectedGroup.group.source, selectedGroup.group.currency, selectedGroup.group.taxRate, selectedGroup.basis]])}
            rowKey="quoteId" dataSource={completeGroup ? trades : []} pagination={{ pageSize: 10 }}
            locale={{ emptyText: tradeIntent === null ? t("暂无数据") : t("当前核对范围内没有这条候补的报价记录。") }}
            compactRow={compact ? row => <RecordDetailStack>
              <RecordFacts items={[
                { key: "quote", label: t("报价单"), value: row.quoteId, wide: true },
                { key: "source", label: t("来源"), value: row.intentId ? intent(row.intentId) : t(sources[row.source]), wide: true },
                { key: "kind", label: t("采用方案"), value: <SelectedPlanChanges plan={row.plan} fallback={planLabels[row.kind]} /> }, { key: "currency", label: t("币种"), value: row.currency },
                { key: "tax", label: t("税率"), value: tax.format(row.taxRate) }, { key: "quoted", label: t("应付报价"), value: amount(row.quoted, row.currency) },
                { key: "order", label: t("原订单"), value: orderLink(row), wide: true },
                { key: "ordered", label: t("原成交金额"), value: amount(row.ordered, row.currency) },
                { key: "cancelled", label: t("成交后撤单"), value: cancelled(row) },
                { key: "reductions", label: t("订单变更"), value: reductions(row), wide: true },
                { key: "net", label: t("原单归属净现金"), value: amount(row.attributedCash, row.currency) },
                { key: "issues", label: t("待核缺口"), value: gaps(row) }
              ]} />
              {assets(row)}
            </RecordDetailStack> : undefined}
            scroll={{ x: "max-content" }} columns={[
            { title: t("来源"), render: (_, row) => row.intentId ? intent(row.intentId) : t(sources[row.source]) },
            { title: t("采用方案"), render: (_, row) => <SelectedPlanChanges plan={row.plan} fallback={planLabels[row.kind]} /> }, { title: t("报价单"), dataIndex: "quoteId" },
            { title: t("币种"), dataIndex: "currency" }, { title: t("税率"), render: (_, row) => tax.format(row.taxRate) },
            { title: t("应付报价"), render: (_, row) => amount(row.quoted, row.currency) },
            { title: t("原订单"), render: (_, row) => orderLink(row) },
            { title: t("原成交金额"), render: (_, row) => amount(row.ordered, row.currency) },
            { title: t("成交后撤单"), render: (_, row) => cancelled(row) },
            { title: t("订单变更"), render: (_, row) => reductions(row) },
            { title: t("原单归属净现金"), render: (_, row) => amount(row.attributedCash, row.currency) },
            { title: t("待核缺口"), render: (_, row) => gaps(row) }
          ]} expandable={compact ? undefined : { rowExpandable: row => !!row.orderId || !!row.plan,
            defaultExpandedRowKeys: ordered ? [ordered.quoteId] : [], expandedRowRender: assets }} />
          {selected && ordered?.orderId && <WaitlistFulfillment client={client} intentId={selected.intentId} orderId={ordered.orderId}
            scope={scope} quoteId={ordered.quoteId} allowed={canRead} product={product} compact={compact}
            place={id => places.find(item => item.value === id)?.label ?? id} />}
        </ListSection>
      </RecordDetailStack>}
    </QueryState>
  </ListSection>;
}
