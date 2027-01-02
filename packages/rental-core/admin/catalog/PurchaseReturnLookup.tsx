/** 从退出单、实际退款凭证反查对应接收份额。待关联的候选与已登记原件分开呈现。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, DataTableStatus, DataTableText, Drawer, RecordDetailStack, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { PurchaseReturnClaim } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { RENTAL_CATALOG_PAGES } from "./pages";
import type { RentalCatalogPageContext } from "./page-context";
import { usePurchaseAccess } from "./PurchaseReturnOperation";

type Origin = { exitId: string } | { refundId: string; claimId: string };

function match(row: PurchaseReturnClaim, source: Origin) {
  if ("exitId" in source) {
    const entries = row.handovers.entries.filter(entry => entry.handover.exitId === source.exitId);
    if (entries.length || row.handovers.options.some(item => item.exitId === source.exitId)) return entries;
  } else if (row.refunds && row.claimId === source.claimId) {
    const entries = row.refunds.entries.filter(entry => entry.refund.refundId === source.refundId);
    if (entries.length || row.refunds.options.some(item => item.refundId === source.refundId)) return entries;
  }
}

export function PurchaseReturnLookup({ context, source }: { context: RentalCatalogPageContext; source: Origin }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const [open, setOpen] = useState(false);
  const { compact, toggle } = useCompactList();
  const access = usePurchaseAccess(context);
  const physical = "exitId" in source;
  const canRead = physical ? access.read : access.readRefunds;
  const read = useQuery({ queryKey: ["rental-core", "purchase-returns", context.scopeKey, "lookup", source],
    enabled: open && canRead(), gcTime: 0, retry: false, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!canRead()) throw new Error(t("采购退回读取受限"));
      const result = await context.api.purchaseReturns(physical ? { exitId: source.exitId } : { refundId: source.refundId }, { signal });
      if (signal.aborted || !canRead()) throw new Error(t("采购退回读取受限"));
      return result.claims.map(claim => {
        const entries = match(claim, source);
        if (!entries || entries.some(entry => entry.claimId !== claim.claimId || entry.acquisitionId !== claim.acquisitionId
          || entry.lineId !== claim.lineId || entry.receiptId !== claim.receiptId)) throw new Error(t("采购退回原件已变化，请重新核对"));
        return { claim, entries, timeZone: isValidTimeZone(result.timeZone) ? result.timeZone : undefined };
      });
    }
  });
  if (!canRead()) return null;
  const rows = open && read.isSuccess && !read.isPlaceholderData && read.fetchStatus === "idle" ? read.data : undefined;
  const go = (claim: PurchaseReturnClaim, entryId?: string) => {
    const current = rows?.find(row => row.claim === claim);
    if (!canRead() || !current || entryId && !current.entries.some(entry => entry.id === entryId
      && entry.claimId === claim.claimId)) return;
    const target = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id, params: { acquisitionId: claim.acquisitionId } };
    const params = new URLSearchParams({ returnClaimId: claim.claimId });
    if (entryId) params.set(physical ? "returnEntryId" : "refundEntryId", entryId);
    host.navigate(resolveCorePageLocation(host.pages, target) + "?" + params);
  };
  const at = (value: string, timeZone?: string) => {
    if (!Number.isFinite(Date.parse(value))) return t("待核实");
    return timeZone ? new Date(value).toLocaleString(locale, { timeZone }) : value;
  };
  const references = ({ claim, entries, timeZone }: NonNullable<typeof rows>[number]) => entries.length
    ? entries.map(entry => <RecordDetailStack key={entry.id}>
      <DataTableText primary={t("关联修订") + " " + entry.revision} secondary={entry.id} />
      <RecordFacts items={[
        "quantity" in entry
          ? { key: "quantity", label: t("已关联退回数量"), value: entry.quantity + " " + claim.unit }
          : { key: "amount", label: t("已关联退款金额"), value: <OrderMoney value={entry.refund.amount} currency={entry.refund.currency} /> },
        { key: "occurred", label: t("发生时间"), value: at("quantity" in entry ? entry.handover.handedOverAt : entry.refund.occurredAt, timeZone), wide: true },
        { key: "recorded", label: t("关联登记时间"), value: at(entry.recordedAt, timeZone), wide: true }
      ]} />
      <Button type="link" onClick={() => go(claim, entry.id)}>{t("查看详情")}</Button>
    </RecordDetailStack>) : <DataTableStatus variant="soft" tone="neutral">{t("未关联")}</DataTableStatus>;
  return <>
    <Button onClick={() => setOpen(true)}>{t("核对采购退回")}</Button>
    <Drawer open={open} onClose={() => setOpen(false)} title={t("采购退回")}>
      <QueryState loading={read.isFetching || read.isPending} error={read.error} onRetry={() => read.refetch({ throwOnError: true })}>
        {rows && <RecordDetailStack>
          <p>{t(physical ? "退出单" : "原退款凭证")} · {physical ? source.exitId : source.refundId}</p>
          {rows[0]?.timeZone && <p>{t("时区")} · <bdi dir="ltr" translate="no">{rows[0].timeZone}</bdi></p>}
          {!rows.length ? <p>{t("暂未查到匹配的原接收份额")}</p> : <Table rowKey={row => row.claim.claimId} dataSource={rows}
            scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} toolbarAction={toggle}
            compactRow={compact ? row => <RecordFacts items={[
              { key: "source", label: t("原接收份额"), value: row.claim.supplierName + " · " + row.claim.claimId, wide: true },
              { key: "quantity", label: t("原接收份额数量"), value: row.claim.claimQuantity + " " + row.claim.unit },
              { key: "entries", label: t("关联编号"), value: references(row), wide: true },
              { key: "action", label: t("操作"), value: <Button onClick={() => go(row.claim)}>{t("核对接收份额")}</Button>, wide: true }
            ]} /> : undefined} columns={[
              { title: t("原接收份额"), render: (_, { claim }) => <DataTableText primary={claim.supplierName} secondary={claim.claimId} /> },
              { title: t("原接收份额数量"), render: (_, { claim }) => claim.claimQuantity + " " + claim.unit },
              { title: t("关联编号"), render: (_, row) => references(row) },
              { title: t("操作"), render: (_, { claim }) => <Button onClick={() => go(claim)}>{t("核对接收份额")}</Button> }
            ]} />}
        </RecordDetailStack>}
      </QueryState>
    </Drawer>
  </>;
}
