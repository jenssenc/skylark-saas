/** 从已授权的候补追至原单。期间统计保留原截止，履约区单独读取当前交接凭据。 */
import { useQuery } from "@tanstack/react-query";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, ListSection, RecordDetailStack, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { detailFulfillmentLabels, detailResourceLabels, detailStatusLabels } from "./orderDetailPresentation";
import { plannedReturnAt } from "./orderListPresentation";
import { rentalRecordRead, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES } from "./pages";
import { planLabels, type WaitlistClient, type WaitlistDetail } from "./WaitlistOrderSource";

type Props = {
  scope: string; client: WaitlistClient; intentId: string; orderId: string; quoteId?: string; detail?: WaitlistDetail;
  compact: boolean; allowed(): boolean; product(id: string): string; place(id: string): string;
};

export function WaitlistFulfillment({ scope, client, intentId, orderId, quoteId, detail, allowed, product, place, compact }: Props) {
  const { api, getSession, navigation } = useRentalOrderContext();
  const { t, locale } = useLocale(), host = useCorePageHost();
  const canRead = () => allowed() && detail?.orderState !== "unknown" && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false },
    queryKey: ["rental-core", "waitlist", scope, "fulfillment", intentId, orderId, quoteId, detail?.revision, detail?.orderState],
    enabled: canRead(),
    queryFn: async ({ signal }) => {
      const changed = t("原订单与候补的关联已变化，请重新核对");
      if (!canRead()) throw new Error(changed);
      const request = detail ?? await client.detail(intentId, { page: 1, pageSize: 1 });
      if (signal.aborted || !canRead() || request.orderState === "unknown" || request.intentId !== intentId || !request.customerId || request.orderId !== orderId
        || !isValidTimeZone(request.fields.demand.timeZone)) throw new Error(changed);
      const [order, source] = await Promise.all([api.order(orderId, { signal }), client.orderSource(orderId)]);
      const { tenant, currentWorkspaceId } = getSession();
      if (signal.aborted || !canRead() || !tenant || !currentWorkspaceId || order.tenantId !== tenant.tenantId
        || order.id !== orderId || order.customerType !== "personal" || order.customerId !== request.customerId
        || (quoteId && order.quoteId !== quoteId) || (request.quoteId && order.quoteId !== request.quoteId)
        || source.source !== "intent" || source.orderId !== orderId || source.intentId !== intentId
        || !Object.hasOwn(planLabels, source.kind) || source.revision !== (request.associationPending ? request.revision : request.revision - 1))
        throw new Error(changed);
      // 分批归还会拆分同一领取分配，不将整批数量按每一行再相加。无实物回执的旧记录不填约定时间。
      const handovers = order.allocations.filter(row => row.status === "picked_up" || row.status === "returned" || row.status === "consumed").map(row => {
        const pickup = row.metadata?.pickupReceipt, back = row.metadata?.returnReceipt;
        const line = order.lines.find(item => item.id === row.orderLineId);
        if (!line || row.orderId !== orderId || pickup && pickup.orderLineId !== line.id || back && back.orderLineId !== line.id)
          throw new Error(changed);
        return { id: row.id, name: row.metadata?.itemGroupName || row.itemGroupId || line.itemGroupName, quantity: row.quantity,
          status: row.status, pickup: pickup?.pickedUpAt, returned: back?.returnedAt, batch: back?.batchId };
      });
      return { demand: request.fields.demand, kind: source.kind, revision: source.revision, observedAt: source.observedAt,
        number: order.orderNo, status: order.status, start: order.startAt, end: order.endAt, due: plannedReturnAt(order),
        received: order.actualRentalStartAt, cancelledAt: order.cancelledAt, reason: order.cancellationReason,
        method: order.fulfillmentMode, pickup: order.fulfillmentLocationName, back: order.returnLocationName ?? order.fulfillmentLocationName,
        lines: order.lines.map(line => ({ id: line.id, name: line.itemGroupName, quantity: line.quantity, cancelled: line.cancelledQuantity })), handovers };
    } });
  if (!canRead()) return null;
  const value = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const demand = value?.demand;
  const at = (time?: string) => time && Number.isFinite(Date.parse(time))
    ? new Date(time).toLocaleString(locale, { timeZone: demand?.timeZone }) : t("未提供");
  return <ListSection title={t("候补与当前履约")}>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {value && demand && <RecordDetailStack>
        <RecordFacts items={[
          { key: "order", label: t("原订单"), value: <Button type="link" onClick={() => { if (canRead()) navigation.openOrder(orderId); }}>{value.number || orderId}</Button> },
          { key: "status", label: t("当前订单状态"), value: <DataTableStatus variant="soft" tone={value.status === "cancelled" ? "warning" : "neutral"}>{t(detailStatusLabels[value.status])}</DataTableStatus> },
          { key: "source", label: t("采用方案"), value: t(planLabels[value.kind]) + " · " + t("修订") + " " + value.revision },
          { key: "time", label: t("观察时间"), value: at(value.observedAt) + " · " + demand.timeZone },
          { key: "requested", label: t("原候补租期"), value: at(demand.startAt) + " — " + at(demand.endAt) },
          { key: "ordered", label: t("下单约定租期"), value: at(value.start) + " — " + at(value.end) },
          { key: "before", label: t("候补取还"), value: t(detailFulfillmentLabels[demand.fulfillmentMode]) + " · " + place(demand.fulfillmentLocationId) + " → " + place(demand.returnLocationId ?? demand.fulfillmentLocationId) },
          { key: "after", label: t("订单取还"), value: t(detailFulfillmentLabels[value.method]) + " · " + value.pickup + " → " + value.back },
          { key: "requestedLines", label: t("候补原清单"), value: demand.lines.map(line => product(line.itemGroupId) + " × " + line.quantity).join("、") },
          { key: "orderedLines", label: t("订单清单"), value: value.lines.map(line => <div key={line.id}>{line.name} × {line.quantity}{!!line.cancelled && " · " + t("已取消") + " " + line.cancelled}</div>) },
          ...(value.received ? [{ key: "received", label: t("实际签收"), value: at(value.received) }] : []),
          ...(value.due !== value.end ? [{ key: "due", label: t("约定归还"), value: at(value.due) }] : [])
        ]} />
        {value.status === "cancelled" && <Alert type="warning" title={value.reason ? t(value.reason) : t("已撤单")}
          description={at(value.cancelledAt) + " · " + t("撤单后原候补保留转单记录。再次找货需另行确认。")}/>}
        {value.handovers.length > 0 && <Table rowKey="id" dataSource={value.handovers} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? line => <RecordFacts items={[
            { key: "name", label: t("商品"), value: line.name, wide: true },
            { key: "quantity", label: t("数量"), value: line.quantity },
            { key: "status", label: t("状态"), value: t(detailResourceLabels[line.status]) },
            { key: "pickup", label: t("实际领取时间"), value: at(line.pickup) },
            { key: "return", label: t("实际归还时间"), value: at(line.returned) },
            { key: "batch", label: t("归还批次"), value: line.batch ?? t("未提供"), wide: true }
          ]} /> : undefined} columns={[
          { title: t("商品"), dataIndex: "name" }, { title: t("数量"), dataIndex: "quantity" },
          { title: t("状态"), render: (_, line) => t(detailResourceLabels[line.status]) },
          { title: t("实际领取时间"), render: (_, line) => at(line.pickup) },
          { title: t("实际归还时间"), render: (_, line) => at(line.returned) },
          { title: t("归还批次"), render: (_, line) => line.batch ?? t("未提供") }
        ]} />}
      </RecordDetailStack>}
    </QueryState>
  </ListSection>;
}
