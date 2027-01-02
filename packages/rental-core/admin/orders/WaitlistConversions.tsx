/** 转单明细沿统计登记期和截至时点逐页读取。撤单依据来自原收据，部分取消只列已生效的原变更。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { CoreList, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, DataTableStatus, DataTableText, Drawer, ListFilterItem, RecordFacts, Select, useCompactList } from "@rental-os/platform-admin/ui";
import { OriginalQuote, planLabels, type WaitlistClient, type WaitlistConversion as Conversion } from "./WaitlistOrderSource";
import { samePeriod } from "./WaitlistInsightPanel";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES } from "./pages";

type Filter = Parameters<WaitlistClient["conversions"]>[0];
const sources = { intent: "留存候补", instant: "当次找货" };
const stages = { quoted: "仅报价", converted: "已转单未撤单", cancelled: "已撤单" };

export function WaitlistConversions({ client, scope, period, openIntent, product, place }: {
  client: WaitlistClient; scope: string; period: Filter["period"]; openIntent(id: string): void;
  product(id: string): string; place(id: string): string;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const { getSession, runtime, navigation } = useRentalOrderContext();
  const [params, setParams] = useSearchParams();
  const [quote, setQuote] = useState<Conversion>();
  const expanded = params.get("conversions") === "1";
  const intentId = params.get("conversionIntent") ?? undefined;
  const source = (["intent", "instant"] as const).find(key => key === params.get("conversionSource"));
  const stage = (["quoted", "converted", "cancelled"] as const).find(key => key === params.get("conversionStage"));
  const page = Math.max(1, Math.min(100000, parseInt(params.get("conversionPage") ?? "", 10) || 1));
  const pageSize = Math.max(1, Math.min(100, parseInt(params.get("conversionSize") ?? "", 10) || 20));
  const allowed = () => {
    const current = getSession();
    return current.authenticated && current.sessionVerified && !!current.user?.dataScope && current.user.dataScope !== "own"
      && scope === rentalOrderSessionIdentity(current, runtime.currentSessionEpoch())
      && current.hasPermission("rental-os:member:view") && current.hasPermission("rental-os:order:view")
      && current.hasPermission("rental-core:waitlist:view") && current.hasPermission("rental-core:waitlist:analyze")
      && host.canAccess("rental", RENTAL_ORDER_PAGES.waitlist.permissions) && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
  };
  const change = (patch: Record<string, string | undefined>) => {
    if (!allowed()) return;
    setQuote(undefined);
    const next = new URLSearchParams(params);
    next.set("registeredFrom", period.from);
    next.set("registeredBefore", period.before);
    next.set("asOf", period.asOf);
    next.delete("conversionPage");
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const filter: Filter = { period, source, stage, intentId, page, pageSize };
  const key = ["rental-core", "waitlist", scope, "conversions", filter];
  const query = useQuery({ ...rentalRecordRead, queryKey: key, enabled: expanded && allowed(), meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!allowed()) throw new Error(t("候补读取受限"));
      const result = await client.conversions(filter);
      if (!allowed() || signal.aborted || !samePeriod(period, result.period) || result.page !== page || result.pageSize !== pageSize
        || !Number.isSafeInteger(result.total) || result.total < 0 || result.items.length !== Math.min(pageSize, Math.max(0, result.total - (page - 1) * pageSize))
        || new Set(result.items.map(row => row.quoteId)).size !== result.items.length
        || result.items.some(row => source && row.source !== source || stage && row.stage !== stage || intentId && row.intentId !== intentId
          || !row.quoteId || !Object.hasOwn(planLabels, row.kind) || !Object.hasOwn(stages, row.stage) || !Object.hasOwn(sources, row.source)
          || (row.stage !== "quoted") !== !!row.orderId || (row.source === "intent") !== !!row.intentId || !Array.isArray(row.reductions)))
        throw new Error(t("候补范围已变化"));
      return { rows: result.items, total: result.total };
    } });
  if (!allowed()) return null;
  const data = expanded && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const at = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(locale) : t("未提供");
  const origin = (row: Conversion) => row.intentId ? <>
    {compact && <div>{row.intentId}</div>}
    <Button type="link" onClick={() => {
      if (allowed() && row.intentId && data?.rows.includes(row)) openIntent(row.intentId);
    }}>{compact ? t("候补详情") : row.intentId}</Button>
    {!intentId && <Button type="link" onClick={() => change({ conversionIntent: row.intentId, conversionSource: "intent", conversionStage: undefined })}>
      {t("仅看这条候补")}</Button>}
  </> : t(sources[row.source]);
  const quoteLink = (row: Conversion) => <>{compact && <div>{row.quoteId}</div>}<Button type="link" title={t("查看原报价")} onClick={() => {
    if (allowed() && data?.rows.includes(row)) setQuote(row);
  }}>{compact ? t("查看原报价") : row.quoteId}</Button></>;
  const order = (row: Conversion) => row.orderId ? <>{compact && <div>{row.orderId}</div>}<Button type="link" onClick={() => {
    if (allowed() && row.orderId && data?.rows.includes(row)) navigation.openOrder(row.orderId);
  }}>{compact ? t("查看原订单") : row.orderId}</Button></> : "—";
  const state = (row: Conversion) => <DataTableStatus variant="soft" tone={row.stage === "cancelled" ? "warning" : row.stage === "converted" ? "success" : "neutral"}>
    {t(row.cancellation === "payment_timeout" ? "待支付超时自动取消" : row.cancellation === "unknown" ? "已撤单，原因待核" : stages[row.stage])}
  </DataTableStatus>;
  const changes = (row: Conversion) => row.reductions.length ? <details>
    <summary>{t("部分取消记录")} · {row.reductions.length}</summary>
    {row.reductions.map(change => <div key={change.sequence}>
      {t("变更序号")} {change.sequence} · {at(change.appliedAt)}
      {change.items.map(item => <div key={item.lineId}>{t("订单行")} {item.lineId} · {t("取消数量")} {item.quantity}</div>)}
    </div>)}
  </details> : "—";
  return <div>
    <Button aria-expanded={expanded} onClick={() => change({ conversions: expanded ? undefined : "1" })}>
      {t(expanded ? "收起转单明细" : "查看转单明细")}
    </Button>
    {expanded && <CoreList<Conversion> rowKey="quoteId" queryKey={key} query={{ ...query, data }} toolbarAction={toggle}
      pagination={{ offset: (page - 1) * pageSize, limit: pageSize, onChange: (offset, size) => change({
        conversionPage: String(Math.floor(offset / size) + 1), conversionSize: String(Math.min(100, size))
      }) }} controls={<>
        {intentId !== undefined && <ListFilterItem kind="action"><Button onClick={() => change({ conversionIntent: undefined, conversionSource: undefined })}>
          {t("清除候补定位")}</Button></ListFilterItem>}
        <ListFilterItem><Select allowClear aria-label={t("来源")} placeholder={t("来源")} value={source}
          options={Object.entries(sources).map(([value, label]) => ({ value, label: t(label) }))}
          onChange={value => change({ conversionSource: value, conversionIntent: undefined })} /></ListFilterItem>
        <ListFilterItem><Select allowClear aria-label={t("截至时点状态")} placeholder={t("截至时点状态")} value={stage}
          options={Object.entries(stages).map(([value, label]) => ({ value, label: t(label) }))} onChange={value => change({ conversionStage: value })} /></ListFilterItem>
      </>} compactRow={compact ? row => <RecordFacts items={[
        { key: "quote", label: t("报价单"), value: quoteLink(row), wide: true },
        { key: "source", label: t("来源"), value: origin(row), wide: true },
        { key: "stage", label: t("截至时点状态"), value: state(row) }, { key: "kind", label: t("采用方案"), value: t(planLabels[row.kind]) },
        ...(row.revision ? [{ key: "revision", label: t("修订"), value: row.revision }] : []),
        { key: "observation", label: t("观察时间"), value: at(row.observedAt) }, { key: "quoted", label: t("报价时间"), value: at(row.quotedAt) },
        { key: "expiry", label: t("报价有效至"), value: at(row.quoteExpiresAt) },
        ...(row.orderId ? [{ key: "order", label: t("原订单"), value: order(row), wide: true }, { key: "booked", label: t("转单时间"), value: at(row.convertedAt) }] : []),
        ...(row.cancelledAt ? [{ key: "cancel", label: t("撤单时间"), value: at(row.cancelledAt) }] : []),
        ...(row.reductions.length ? [{ key: "changes", label: t("订单变更"), value: changes(row), wide: true }] : [])
      ]} /> : undefined} columns={[
        { title: t("来源"), render: (_, row) => <DataTableText primary={origin(row)} secondary={row.revision ? t("修订") + " " + row.revision : undefined} /> },
        { title: t("采用方案"), render: (_, row) => <DataTableText primary={t(planLabels[row.kind])} secondary={at(row.observedAt)} /> },
        { title: t("报价单"), render: (_, row) => <DataTableText primary={quoteLink(row)} secondary={at(row.quotedAt)} /> },
        { title: t("报价有效至"), render: (_, row) => at(row.quoteExpiresAt) },
        { title: t("截至时点状态"), render: (_, row) => state(row) },
        { title: t("原订单"), render: (_, row) => <DataTableText primary={order(row)} secondary={row.convertedAt ? at(row.convertedAt) : undefined} /> },
        { title: t("撤单时间"), render: (_, row) => row.cancelledAt ? at(row.cancelledAt) : "—" },
        { title: t("订单变更"), render: (_, row) => changes(row) }
      ]} />}
    {quote && data?.rows.includes(quote) && <Drawer open destroyOnHidden title={t("查看原报价")} size="large" onClose={() => setQuote(undefined)}>
      <OriginalQuote row={quote} scope={scope} allowed={allowed} date={at} timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}
        product={product} place={place} />
    </Drawer>}
  </div>;
}
