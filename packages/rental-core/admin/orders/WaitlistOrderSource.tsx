/** 从原订单主动核对来源。没有受权的关联时，保留订单原有操作。 */
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, ListSection, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { createRentalStaffWaitlistApi } from "../../clients/waitlist";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { detailChargeLabels, detailFulfillmentLabels, knownMoney } from "./orderDetailPresentation";
import { OrderMoney } from "./OrderDetailSummary";
import { RENTAL_ORDER_PAGES } from "./pages";

export function useWaitlistClient() {
  const { requestOriginal } = useRentalOrderContext();
  return createRentalStaffWaitlistApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
}
export type WaitlistClient = ReturnType<typeof useWaitlistClient>;
export type WaitlistDetail = Awaited<ReturnType<WaitlistClient["detail"]>>;
export type WaitlistConversion = Awaited<ReturnType<WaitlistClient["conversions"]>>["items"][number];
export const planLabels = { original: "原清单方案", reschedule: "改期方案", location: "其他履约地点", substitute: "替代型号" };

/** 候补只提供原报价的定位。沿订单读权单独核对，缓存只保留本页展示的金额和选行。 */
export function OriginalQuote({ row, scope, allowed, date, timeZone, product, place }: {
  row: WaitlistDetail | WaitlistConversion; scope: string; allowed(): boolean; date(value: string): string; timeZone: string;
  product(id: string): string; place(id: string): string;
}) {
  const { t } = useLocale();
  const { api, getSession } = useRentalOrderContext();
  const { compact, toggle } = useCompactList();
  const quoteId = row.quoteId && /^[A-Za-z0-9_.:-]{1,191}$/u.test(row.quoteId) ? row.quoteId : undefined;
  const fromReport = "quotedAt" in row;
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false },
    queryKey: ["rental-core", "waitlist", scope, "original-quote", row.intentId, row.revision, quoteId, row.orderId,
      fromReport ? row.quotedAt : row.customerId, row.quoteExpiresAt],
    enabled: !!quoteId && allowed(), queryFn: async ({ signal }) => {
      if (!allowed() || !quoteId || !row.quoteExpiresAt || (!fromReport && !row.customerId)) throw new Error(t("候补读取受限"));
      const quote = await api.quoteDetail(quoteId, { signal });
      const { tenant, currentWorkspaceId } = getSession();
      const source = quote.sourceSnapshot, request = quote.request;
      if (signal.aborted || !allowed() || !tenant || !currentWorkspaceId || quote.tenantId !== tenant.tenantId
        || source?.tenantId !== tenant.tenantId || source.workspaceId !== currentWorkspaceId || source.audience !== "client"
        || source.actor?.kind !== "customer" || !source.actor.id || request.customerType !== "personal"
        || source.actor.id !== request.customerId || request.bookingIdentity?.corporateCustomerId || quote.id !== quoteId
        || Date.parse(quote.expiresAt) !== Date.parse(row.quoteExpiresAt)
        || (fromReport ? Date.parse(quote.createdAt) !== Date.parse(row.quotedAt) : request.customerId !== row.customerId)
        // 截至时报价可能在之后才被消费。历史行只展示原报价，不补入后来成交的订单。
        || ((!fromReport || row.orderId) && (quote.consumedOrderId ?? undefined) !== row.orderId)
        || !quote.currency || !Array.isArray(request.lines) || !request.lines.length)
        throw new Error(t("原报价与候补不符，请刷新候补核对"));
      const charges = Array.isArray(quote.chargeLines) ? quote.chargeLines.filter(line => {
        if (line.type !== "deposit" && line.type !== "preauthorization") return true;
        const summary = line.type === "deposit" ? quote.depositAmount : quote.preAuthAmount;
        return line.amount !== summary || quote.chargeLines.filter(row => row.type === line.type).length !== 1;
      }) : undefined;
      return { number: quote.quoteNo || quote.id, expiresAt: quote.expiresAt, currency: quote.currency, payable: quote.payableAmount,
        deposit: quote.depositAmount, preAuth: quote.preAuthAmount, receivable: quote.receivableAmount,
        start: request.startAt, end: request.endAt, pickup: request.fulfillmentLocationId,
        back: request.returnLocationId ?? request.fulfillmentLocationId, mode: request.fulfillmentMode,
        charges: charges?.map((line, index) => ({ ...line, index })),
        lines: request.lines.map((line, index) => ({ index, item: line.itemGroupId, quantity: line.quantity,
          pricing: line.pricingGroupName ?? line.pricingGroupId })) };
    } });
  if (!allowed() || !quoteId) return null;
  const value = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {value && <ListSection title={t("原正式报价") + " · " + value.number}>
      <RecordFacts items={[
        { key: "expiry", label: t("正式报价有效至"), value: date(value.expiresAt) + " · " + timeZone, wide: true },
        { key: "time", label: t("租期"), value: date(value.start) + " — " + date(value.end) + " · " + timeZone },
        { key: "locations", label: t("取还地点"), value: place(value.pickup) + " → " + place(value.back) },
        { key: "method", label: t("履约方式"), value: t(detailFulfillmentLabels[value.mode]) },
        { key: "currency", label: t("币种"), value: value.currency },
        { key: "payable", label: t("应付报价"), value: <OrderMoney value={value.payable} currency={value.currency} /> },
        { key: "deposit", label: t("押金"), value: <OrderMoney value={value.deposit} currency={value.currency} /> },
        { key: "total", label: t("应收含押金"), value: <OrderMoney value={value.receivable} currency={value.currency} /> },
        { key: "hold", label: t("应冻结预授权"), value: <OrderMoney value={value.preAuth} currency={value.currency} /> }
      ]} />
      <strong>{t("正式费用分项")}</strong>
      {value.charges?.length ? <Table rowKey="index" dataSource={value.charges} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? line => <RecordFacts items={[
          { key: "name", label: t("费用项"), value: line.name || t(detailChargeLabels[line.type] ?? line.type) },
          { key: "amount", label: t("金额"), value: knownMoney(line.amount) ? <OrderMoney value={line.amount} currency={value.currency} /> : t("待核实") },
          { key: "detail", label: t("计费依据"), value: line.detail, wide: true }
        ]} /> : undefined} columns={[
          { title: t("费用项"), render: (_, line) => line.name || t(detailChargeLabels[line.type] ?? line.type) },
          { title: t("金额"), render: (_, line) => knownMoney(line.amount) ? <OrderMoney value={line.amount} currency={value.currency} /> : t("待核实") },
          { title: t("计费依据"), dataIndex: "detail" }
        ]} /> : <p>{t(value.charges ? "本次未列其他费用分项。" : "费用分项待核实。")}</p>}
      <Table rowKey="index" dataSource={value.lines} pagination={false} scroll={{ x: "max-content" }} toolbarAction={toggle}
        compactRow={compact ? line => <RecordFacts items={[
          { key: "goods", label: t("商品"), value: line.item ? product(line.item) : "—" },
          { key: "quantity", label: t("数量"), value: line.quantity },
          { key: "pricing", label: t("租赁选项"), value: line.pricing, wide: true }
        ]} /> : undefined} columns={[
        { title: t("商品"), render: (_, line) => line.item ? product(line.item) : "—" },
        { title: t("租赁选项"), render: (_, line) => line.pricing ?? "—" }, { title: t("数量"), dataIndex: "quantity" }
      ]} />
    </ListSection>}
  </QueryState>;
}

export function WaitlistOrderSource({ orderId }: { orderId: string }) {
  const { session, getSession, runtime } = useRentalOrderContext();
  const host = useCorePageHost(), { t, locale } = useLocale(), client = useWaitlistClient();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const page = RENTAL_ORDER_PAGES.waitlistDetail;
  const available = () => {
    const user = getSession();
    return user.sessionVerified && user.authenticated && scope === rentalOrderSessionIdentity(user, runtime.currentSessionEpoch())
      && host.canAccess("rental", page.permissions) && user.hasPermission("rental-core:waitlist:view")
      && user.hasPermission("rental-os:member:view") && user.hasPermission("rental-os:order:view");
  };
  const query = useQuery({ queryKey: ["rental-core", "waitlist-source", scope, orderId], gcTime: 0, enabled: false,
    retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      if (!available()) throw new Error(t("候补读取受限"));
      const value = await client.orderSource(orderId);
      if (signal.aborted || !available() || value.orderId !== orderId || !Number.isFinite(Date.parse(value.observedAt)) || !Object.hasOwn(planLabels, value.kind)
        || !(value.source === "instant" || value.source === "intent" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(value.intentId) && value.revision > 0))
        throw new Error(t("候补范围已变化"));
      return value;
    } });
  if (!available()) return null;
  const source = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <div>
    <ActionButton label={t("核对找货来源")} variant="secondary" pending={query.isFetching} onAction={() => query.refetch({ throwOnError: true })} />
    {query.isError && <Alert type="warning" title={t("暂未查到可核对的找货来源")} />}
    {source && <Alert type="info" title={t(source.source === "instant" ? "当次找货成交" : "候补成交")}
      description={t(planLabels[source.kind]) + " · " + new Date(source.observedAt).toLocaleString(locale)}
      action={source.source === "intent" && <Button onClick={() => {
        if (available()) host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id, params: { intentId: source.intentId } }));
      }}>{t("候补详情")} · {t("修订")} {source.revision}</Button>} />}
  </div>;
}
