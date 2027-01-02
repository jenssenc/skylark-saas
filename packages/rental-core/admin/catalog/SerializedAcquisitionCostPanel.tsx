/** 单件成本沿已确认原修订复读。凭证及接收编号只用于已注册的获权入口。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, Drawer, ListSection, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import type { SerializedAcquisitionCost } from "@rental-os/rental-core";
import type { RentalCatalogApi } from "./client";
import { RENTAL_CATALOG_PAGES } from "./pages";

type Confirmed = Extract<SerializedAcquisitionCost, { status: "confirmed" }>;

const notices = {
  registration_missing: "未找到原单件登记事件，历史来源待核。",
  registration_conflict: "原单件登记来源冲突，请先核对历史记录。",
  unlinked: "原登记尚未关联取得凭证。",
  pending: "接收已关联，取得成本尚未确认。"
};
export function SerializedAcquisitionCostPanel({ api, scopeKey, assetId, registrationId, assertCurrent, formatTime }: {
  api: RentalCatalogApi; scopeKey: string; assetId: string; registrationId: string; assertCurrent(): void; formatTime(value: string): string;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const [selected, setSelected] = useState<Confirmed>();
  const query = useQuery({ queryKey: ["rental-core","asset-detail",scopeKey,assetId,"acquisition-cost",registrationId], retry:false,
    refetchInterval: false, gcTime: 0,
    staleTime:0, refetchOnMount:"always", queryFn: async ({signal}) => {
      assertCurrent(); const value = await api.serializedAcquisitionCost(assetId, {signal}); assertCurrent();
      if (signal.aborted || value.assetId !== assetId) throw new DOMException("Aborted","AbortError");
      if ("registrationId" in value && value.registrationId !== registrationId) throw new Error(t("单件已确认成本与原登记不一致"));
      return value;
    } });
  const value = query.isFetching || query.isError ? undefined : query.data;
  const inspecting = selected && value === selected ? selected : undefined;
  const original = useQuery({
    queryKey: ["rental-core", "serialized-cost-original", scopeKey, assetId, registrationId, inspecting?.claimId,
      inspecting?.costRevision, inspecting?.recordedAt],
    enabled: !!inspecting, retry: false, staleTime: 0, refetchOnMount: "always", refetchInterval: false, gcTime: 0,
    meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      assertCurrent();
      if (!inspecting || !Number.isFinite(Date.parse(inspecting.recordedAt))) throw new Error(t("历史成本结果与所选时点不符"));
      const result = await api.receiptCostAt(inspecting.claimId, inspecting.recordedAt, { signal });
      assertCurrent();
      const cost = result.record;
      if (signal.aborted || result.knownAt !== new Date(inspecting.recordedAt).toISOString() || !cost
        || cost.id !== inspecting.claimId || cost.source.claimId !== inspecting.claimId || cost.status !== "confirmed"
        || cost.source.acquisitionId !== inspecting.acquisitionId || cost.source.acquisitionRevision !== inspecting.acquisitionRevision
        || cost.source.receiptType !== "asset_onboarding" || cost.source.receiptId !== registrationId
        || cost.source.assetId !== assetId || cost.source.quantity !== 1
        || cost.revision !== inspecting.costRevision || Date.parse(cost.recordedAt) !== Date.parse(inspecting.recordedAt)
        || cost.source.currency !== inspecting.currency || cost.source.amount !== inspecting.amount)
        throw new Error(t("单件已确认成本与原登记不一致"));
      return cost;
    }
  });
  const cost = inspecting && original.isSuccess && !original.isPlaceholderData && original.fetchStatus === "idle" ? original.data : undefined;
  const sourceAvailable = value?.status === "confirmed" || value?.status === "pending";
  const target = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id };
  const canOpen = () => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    return !!page && host.canAccess(target.coreId, page.definition.permissions);
  };
  const openSource = () => {
    assertCurrent();
    if (!value || value.status !== "confirmed" && value.status !== "pending" || !canOpen()) return;
    host.navigate(resolveCorePageLocation(host.pages, { ...target, params: { acquisitionId: value.acquisitionId } })
      + "?" + new URLSearchParams({ claimId: value.claimId }));
  };
  const money = (amount: number, currency: string) => new Intl.NumberFormat(locale, {style:"currency",currency,minimumFractionDigits:2,maximumFractionDigits:2}).format(amount);
  return <ListSection title={t("单件取得成本")} extra={<>{value?.status === "confirmed" && <Button onClick={() => { assertCurrent(); setSelected(value); }}>
    {t("查看原已确认成本")}</Button>}{sourceAvailable && canOpen() && <Button onClick={openSource}>{t("核对接收份额")}</Button>}</>}>
    <QueryState loading={query.isLoading || query.isFetching} error={query.error} onRetry={() => query.refetch({throwOnError:true})}>
    {value && (value.status === "confirmed" ? <RecordFacts items={[
      {key:"total",label:t("实收份额金额"),value:money(value.amount,value.currency)},
      {key:"capital",label:t("资本化成本"),value:money(value.capital,value.currency)},
      {key:"expense",label:t("日常费用"),value:money(value.expense,value.currency)},
      {key:"source",label:t("原凭证与修订"),value:value.acquisitionId + " / " + value.acquisitionRevision},
      {key:"claim",label:t("接收关联标识"),value:value.claimId},
      {key:"revision",label:t("已确认成本修订"),value:value.costRevision},
      {key:"time",label:t("实际登记时间"),value:formatTime(value.recordedAt)}
    ]}/> : <p>{t(notices[value.status])}</p>)}
    </QueryState>
    <Drawer open={!!inspecting} destroyOnHidden title={t("原已确认取得成本")} onClose={() => setSelected(undefined)}>
      <QueryState loading={original.isPending || original.isFetching} error={original.error} onRetry={() => original.refetch({ throwOnError: true })}>
        {cost && <RecordDetailStack>
          <RecordFacts items={[
            { key: "acquisition", label: t("原凭证与修订"), value: cost.source.acquisitionId + " / " + cost.source.acquisitionRevision, wide: true },
            { key: "claim", label: t("接收关联标识"), value: cost.source.claimId, wide: true },
            { key: "revision", label: t("已确认成本修订"), value: cost.revision },
            { key: "amount", label: t("实收份额金额"), value: money(cost.source.amount, cost.source.currency) },
            ...cost.fields.allocations.map(row => ({ key: row.classification,
              label: t(row.classification === "capital" ? "资本化成本" : "日常费用"), value: money(row.amount, cost.source.currency) })),
            { key: "period", label: t("成本服务期间"), value: formatTime(cost.fields.serviceFrom) + " — " + formatTime(cost.fields.serviceTo), wide: true },
            { key: "evidence", label: t("核对依据"), value: cost.fields.evidence, wide: true },
            { key: "by", label: t("办理人"), value: cost.recordedBy },
            { key: "at", label: t("实际登记时间"), value: formatTime(cost.recordedAt) }
          ]} />
          {canOpen() && <Button onClick={openSource}>{t("核对接收份额")}</Button>}
        </RecordDetailStack>}
      </QueryState>
    </Drawer>
  </ListSection>;
}
