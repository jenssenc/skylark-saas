/** 按用户选择复读一笔原资金，绑定当前订单、身份及经营归属快照。 */
import { useQuery } from "@tanstack/react-query";
import type { ConfirmedRentCash } from "@rental-os/rental-core";
import { RENT_CASH_FINANCE_READ } from "@rental-os/rental-core";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Drawer, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { OrderMoney } from "./OrderDetailSummary";
import { fundingPaymentMethodLabels, fundingProviderLabels } from "./OrderFundingPanel";

export function OriginalFundingEvent({ orderId, scopeKey, source, currency, timeZone, check, close }: {
  orderId: string;
  scopeKey: string;
  source?: ConfirmedRentCash["sources"][number];
  currency?: string;
  timeZone?: string;
  check(): void;
  close(): void;
}) {
  const { api, getSession, runtime } = useRentalOrderContext();
  const { t, locale } = useLocale();
  const allowed = () => {
    const session = getSession();
    return !!currency && session.authenticated && session.sessionVerified && !session.user?.isSaasAdmin && !!session.tenant?.tenantId
      && !!session.currentWorkspaceId && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scopeKey
      && session.hasPermission("rental-os:order:view") && RENT_CASH_FINANCE_READ.some(code => session.hasPermission(code));
  };
  const query = useQuery({
    queryKey: ["rental-core", "order", orderId, "funding", "original-event", scopeKey,
      source?.id, source?.action, source?.amount, source?.at],
    enabled: !!source && !source.origin && allowed(),
    retry: false, gcTime: 0, staleTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
    meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      if (!source || source.origin || !allowed()) throw new Error(t("订单范围已变化"));
      const balance = await api.fundingEvents(orderId, { signal });
      check();
      const session = getSession();
      const rows = balance.events.filter(row => row.id === source.id);
      const event = rows.length === 1 ? rows[0] : undefined;
      if (signal.aborted || !allowed() || balance.orderId !== orderId || balance.balanceBasis !== "real"
        || !event || event.orderId !== orderId || event.tenantId !== session.tenant?.tenantId || event.workspaceId !== session.currentWorkspaceId
        || event.instrument !== "rental" || event.provider === "mock" || event.action !== source.action || event.amount !== source.amount
        || !Number.isFinite(Date.parse(source.at)) || Date.parse(event.at) !== Date.parse(source.at))
        throw new Error(t("原资金流水与经营归属不符，请重新核对"));
      return event;
    }
  });
  const event = source && !source.origin && allowed() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle"
    ? query.data : undefined;
  const at = (value: string) => {
    if (!Number.isFinite(Date.parse(value))) return t("待核实");
    return timeZone ? new Date(value).toLocaleString(locale, { timeZone }) : value;
  };
  return <Drawer open={!!source && !source.origin && allowed()} destroyOnHidden title={t("查看原资金流水")} onClose={close}>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {event && <RecordDetailStack>
        <p className="muted">{t("此处为整笔原资金，逐件归属另按经营明细核对。")}</p>
        <RecordFacts items={[
          { key: "id", label: t("原资金流水号"), value: event.id, wide: true },
          { key: "order", label: t("原订单"), value: event.orderId, wide: true },
          { key: "account", label: t("账户"), value: t("租金与费用") },
          { key: "action", label: t("资金来源"), value: t(event.action === "refund" ? "客户实退" : "订单实收") },
          { key: "amount", label: t("金额"), value: <OrderMoney value={event.amount} currency={currency} /> },
          { key: "balance", label: t("事件后余额"), value: <OrderMoney value={event.balanceAfter} currency={currency} /> },
          { key: "provider", label: t("来源"), value: t(fundingProviderLabels[event.provider] ?? "待核实") },
          { key: "method", label: t("方式"), value: event.paymentMethod ? t(fundingPaymentMethodLabels[event.paymentMethod] ?? "待核实") : "—" },
          { key: "occurred", label: t("发生时间"), value: at(event.at), wide: true },
          { key: "recorded", label: t("登记时间"), value: at(event.createdAt), wide: true },
          ...(timeZone ? [{ key: "zone", label: t("时区"), value: <bdi translate="no" dir="ltr">{timeZone}</bdi> }] : []),
          { key: "operator", label: t("经办人"), value: event.operator ?? "—" },
          { key: "reason", label: t("原因"), value: event.reason, wide: true },
          { key: "operation", label: t("原操作号"), value: event.idempotencyKey, wide: true }
        ]} />
      </RecordDetailStack>}
    </QueryState>
  </Drawer>;
}
