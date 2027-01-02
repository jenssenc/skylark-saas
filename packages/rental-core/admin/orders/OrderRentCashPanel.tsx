/** 只读复核订单经营与原现金。原件定位绑定当前订单、本人权限和已读快照。 */
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RENTAL_REVENUE_VIEW, RENT_CASH_FINANCE_READ, type ConfirmedRentCash, type RentCashReconciliation, type RentalOrder } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Button, ListSection, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { OrderMoney } from "./OrderDetailSummary";
import { OrderRentCashReconciliation } from "./OrderRentCashReconciliation";
import { OrderAssetAccounting } from "./OrderAssetAccounting";
import { RentAssetLink } from "./RentAssetShares";
import { OriginalFundingEvent } from "./OriginalFundingEvent";

const pending = {
  cash_unverified: "原资金凭证待核对",
  original_line_unconfirmed: "尚未核齐原租金行的确认分摊",
  mixed_or_unlinked: "订单资金尚缺明确的租金费用行归属",
  cash_exceeds_original: "原实收或实退超出可核对的原租金范围",
  cash_allocation_conflict: "逐件实收和实退无法勾稽"
};
const allocationMessages: Record<NonNullable<RentCashReconciliation["allocationStatus"]>, string> = {
  no_movements: "当前没有待分配的有效收退流水。",
  unassigned: "有效收退流水尚未分配到租金行。",
  partial: "部分收退流水已归属。请逐笔核对剩余金额。",
  complete: "有效收退流水已全部归属。订单是否结清请查看收付款。",
  reversed: "原核销已冲销，相关归属需要复核。",
  unverified: "当前范围无法核齐原资金归属。"
};

function cashNotice(cash: Extract<ConfirmedRentCash, { status: "pending" }>) {
  if (cash.reason !== "mixed_or_unlinked" || !cash.reconciliation) return pending[cash.reason];
  const state = cash.reconciliation.allocationStatus;
  // 旧宿主只报告能否自动归到一个原租金行，不据此否定已经办理的人工归属。
  return state ? allocationMessages[state] : "请按原流水和归属记录逐笔核对。";
}
type CashAsset = Extract<ConfirmedRentCash, { status: "attributed" }>["assets"][number];

export function OrderRentCashPanel({ order, scopeKey, refreshOrder, pendingReason }: {
  order: RentalOrder; scopeKey: string; refreshOrder(): Promise<RentalOrder | undefined>;
  pendingReason(quoteLine: number, reason: string): string;
}) {
  const { api, session, getSession, runtime } = useRentalOrderContext(), { t, locale } = useLocale();
  const { compact, toggle } = useCompactList();
  const [fundingSource, setFundingSource] = useState<{ cash: ConfirmedRentCash; source: ConfirmedRentCash["sources"][number] }>();
  const liveCash = useRef<ConfirmedRentCash | undefined>(undefined);
  const allowed = session.authenticated && session.sessionVerified && session.hasPermission(RENTAL_REVENUE_VIEW) && session.hasPermission("rental-os:order:view")
    && (session.hasPermission("rental-core:asset:view") || session.hasPermission("rental-core:asset:manage"))
    && RENT_CASH_FINANCE_READ.some(code => session.hasPermission(code));
  const check = <T extends { orderId: string; orderUpdatedAt: string; currency: string }>(result: T, signal: AbortSignal) => {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const current = getSession();
    if (!current.authenticated || !current.sessionVerified || rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) !== scopeKey
      || result.orderId !== order.id || result.orderUpdatedAt !== order.updatedAt || result.currency !== order.currency)
      throw new Error(t("订单范围已变化"));
    return result;
  };
  const queryKey = ["rental-core", "order", order.id, "funding", "confirmed-rent-cash", scopeKey, order.updatedAt];
  const accounting = useQuery({
    ...rentalRecordRead, queryKey: [...queryKey, "accounting"], enabled: allowed,
    queryFn: async ({ signal }) => {
      const value = check(await api.orderAssetAccounting(order.id, { signal }), signal);
      if (!isValidTimeZone(value.timeZone) || !Number.isFinite(Date.parse(value.observedAt))) throw new Error(t("经营范围已变化"));
      if (value.cashDetail !== undefined) check(value.cashDetail, signal);
      return value;
    }
  });
  const snapshot = accounting.isSuccess && accounting.fetchStatus === "idle" && !accounting.isPlaceholderData ? accounting.data : undefined;
  // 旧宿主或经营核对缺少依据时，原现金读口仍可单独核权。只使用本次读取后的结果。
  const separate = allowed && accounting.fetchStatus === "idle" && (accounting.isError || !!snapshot && snapshot.cashDetail === undefined);
  const query = useQuery({
    ...rentalRecordRead, queryKey: [...queryKey, "cash-only", accounting.dataUpdatedAt, accounting.errorUpdatedAt], enabled: separate,
    queryFn: async ({ signal }) => check(await api.confirmedOriginalRentCash(order.id, { signal }), signal)
  });
  const cash = allowed ? snapshot?.cashDetail ?? (separate && query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData ? query.data : undefined) : undefined;
  liveCash.current = cash;
  if (!allowed) return null;
  const currentCash = (value: ConfirmedRentCash) => liveCash.current === value
    && rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch()) === scopeKey;
  const originalFunding = (eventId: string) => {
    const matches = cash?.sources.filter(row => row.id === eventId);
    const source = matches?.length === 1 ? matches[0] : undefined;
    if (!cash || !source || source.origin) return eventId;
    return <Button type="link" aria-label={t("查看原资金流水") + " · " + eventId} onClick={() => {
      if (currentCash(cash) && cash.sources.includes(source)) setFundingSource({ cash, source });
    }}>{eventId}</Button>;
  };
  const selectedFunding = fundingSource && fundingSource.cash === cash ? fundingSource : undefined;
  const money = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value)
    ? <OrderMoney value={value} currency={cash?.currency} /> : t("待核实");
  const at = (value: string) => {
    if (!Number.isFinite(Date.parse(value))) return t("待核实");
    return snapshot?.timeZone ? new Date(value).toLocaleString(locale, { timeZone: snapshot.timeZone }) : value;
  };
  const showVoided = cash?.totals?.voided !== undefined || cash?.status === "attributed" && cash.assets.some(row => row.voided !== undefined);
  const refresh = async () => {
    const fresh = await refreshOrder();
    if (fresh?.id === order.id && fresh.updatedAt === order.updatedAt) {
      await accounting.refetch({ throwOnError: true });
    }
  };
  return <>
    <ListSection title={t("订单经营核对")} extra={<ActionButton variant="secondary" label={t("刷新记录")}
      pending={query.isFetching || accounting.isFetching} onAction={refresh} />}>
      <QueryState loading={accounting.isPending || accounting.isFetching} error={accounting.error} onRetry={refresh}>
        {snapshot && <OrderAssetAccounting key={scopeKey + order.id} snapshot={snapshot} pendingReason={pendingReason} renderFundingSource={originalFunding} />}
      </QueryState>
    </ListSection>
    <ListSection title={t("原租金实收与实退归属")} extra={cash ? toggle : undefined}>
    <QueryState loading={accounting.isPending || accounting.isFetching || (separate && (query.isPending || query.isFetching))}
      error={separate ? query.error : null} onRetry={refresh}>
      {cash && <>
        {cash.status === "pending" && <p role="status">{t(cashNotice(cash))}</p>}
        {cash.totals?.voided !== undefined && <p>{t("企业回款只计本单原核销；核销冲销单列，不作为客户退款。")}</p>}
        {cash.totals && <RecordFacts items={[
          { key: "receipt", label: t("订单租金与费用实收"), value: money(cash.totals.collected) },
          { key: "refund", label: t("订单租金与费用实退"), value: money(cash.totals.refunded) },
          ...(cash.totals.voided === undefined ? [] : [{ key: "voided", label: t("企业核销冲销"), value: money(cash.totals.voided) }]),
          { key: "net", label: t("订单净实收"), value: money(cash.totals.net) }
        ]} />}
        {cash.status === "attributed" && <Table<CashAsset> rowKey="assetId" dataSource={cash.assets} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={row} />, wide: true },
            { key: "received", label: t("实收归属"), value: money(row.collected) },
            { key: "refunded", label: t("实退归属"), value: money(row.refunded) },
            ...(showVoided ? [{ key: "voided", label: t("核销冲销归属"), value: money(row.voided) }] : []),
            { key: "net", label: t("净实收归属"), value: money(row.net) }
          ]} /> : undefined} columns={[
          { title: t("资产或批次"), render: (_, row) => <RentAssetLink asset={row} /> },
          { title: t("实收归属"), render: (_, row) => money(row.collected) },
          { title: t("实退归属"), render: (_, row) => money(row.refunded) },
          ...(showVoided ? [{ title: t("核销冲销归属"), render: (_: unknown, row: CashAsset) => money(row.voided) }] : []),
          { title: t("净实收归属"), render: (_, row) => money(row.net) }
        ]} />}
        {cash.sources.length > 0 && <details><summary>{t("核对原实收实退流水")}</summary>
          <Table rowKey="id" dataSource={cash.sources} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
            compactRow={compact ? row => <RecordFacts items={[
              { key: "event", label: t("原资金流水号"), value: row.origin?.allocationId ?? originalFunding(row.id), wide: true },
              { key: "source", label: t("资金来源"), value: t(row.origin ? "企业本单核销" : "订单原资金") },
              { key: "action", label: t("实收 / 实退"), value: t(row.action === "refund" ? "实退" : "实收") },
              { key: "amount", label: t("金额"), value: money(row.amount) },
              { key: "at", label: t("时间"), value: at(row.at), wide: true },
              ...(row.origin ? [
                { key: "payment", label: t("原企业回款号"), value: row.origin.paymentId, wide: true },
                { key: "paidAt", label: t("原回款时间"), value: at(row.origin.paymentAt), wide: true },
                { key: "status", label: t("核销状态"), value: t(row.reversal ? "已冲销" : "有效") },
                ...(row.reversal ? [{ key: "reversal", label: t("原核销冲销流水号"), value: row.reversal.id, wide: true },
                  { key: "reversedAt", label: t("核销冲销时间"), value: at(row.reversal.at), wide: true }] : [])
              ] : []),
              ...(cash.reconciliation ? [{ key: "remaining", label: t("未归属金额"),
                value: money(cash.reconciliation.events.find(event => event.id === row.id)?.remaining) }] : [])
            ]} /> : undefined} columns={[
            { title: t("原资金流水号"), render: (_, row) => row.origin?.allocationId ?? originalFunding(row.id) },
            { title: t("资金来源"), render: (_, row) => t(row.origin ? "企业本单核销" : "订单原资金") },
            { title: t("原企业回款号"), render: (_, row) => row.origin?.paymentId ?? "—" },
            { title: t("原回款时间"), render: (_, row) => row.origin ? at(row.origin.paymentAt) : "—" },
            { title: t("核销状态"), render: (_, row) => row.origin ? row.reversal
              ? <>{t("已冲销")} · {row.reversal.id} · {at(row.reversal.at)}</> : t("有效") : "—" },
            { title: t("实收 / 实退"), render: (_, row) => t(row.action === "refund" ? "实退" : "实收") },
            { title: t("金额"), render: (_, row) => money(row.amount) },
            ...(cash.reconciliation ? [{ title: t("未归属金额"), render: (_: unknown, row: typeof cash.sources[number]) => {
              const source = cash.reconciliation?.events.find(event => event.id === row.id);
              return money(source?.remaining);
            } }] : []),
            { title: t("时间"), render: (_, row) => at(row.at) }
          ]} />
        </details>}
      </>}
    </QueryState>
    <OrderRentCashReconciliation key={`${scopeKey}:${order.id}`} orderId={order.id} scopeKey={scopeKey} cash={cash} refresh={refresh} />
    </ListSection>
    <OriginalFundingEvent orderId={order.id} scopeKey={scopeKey} source={selectedFunding?.source} currency={selectedFunding?.cash.currency}
      timeZone={snapshot?.timeZone} close={() => setFundingSource(undefined)} check={() => {
        if (!selectedFunding || !currentCash(selectedFunding.cash)) throw new DOMException(t("订单范围已变化"), "AbortError");
      }} />
  </>;
}
