import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { AcquisitionCostBasis, AssetAcquisition } from "@rental-os/rental-core";
import type { RentalCatalogApi } from "./client";

interface Props {
  record: AssetAcquisition;
  claimId?: string;
  scopeKey: string;
  api: RentalCatalogApi;
  assertCurrent(): void;
  formatTime(value: string): string;
  openCost(claimId: string, amount: number | null): void;
}

export function AcquisitionCostBasisPanel({ record, claimId, scopeKey, api, assertCurrent, formatTime, openCost }: Props) {
  const { t, locale } = useLocale();
  const { compact, toggle } = useCompactList();
  const query = useQuery({
    queryKey: ["rental-core", "acquisition-cost-basis", scopeKey, record.id, record.revision],
    refetchInterval: false,
    gcTime: 0,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      assertCurrent();
      const result = await api.acquisitionCostBasis(record.id, record.revision, { signal });
      assertCurrent();
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (result.acquisitionId !== record.id || result.revision !== record.revision || result.currency !== record.fields.currency)
        throw new Error(t("取得成本依据与当前修订不一致"));
      return result;
    }
  });
  const format = new Intl.NumberFormat(locale, { style: "currency", currency: record.fields.currency,
    minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const amount = (value: number | null) => value === null ? t("待核实") : format.format(value);
  const basis = query.isFetching || query.isError ? undefined : query.data;

  const snapshot = useRef(basis); snapshot.current = basis;
  const requested = claimId && basis?.lines.flatMap(line => line.shares).find(share => share.claimId === claimId);
  const lineName = (line: AcquisitionCostBasis["lines"][number]) =>
    record.linesContext.find(item => item.lineId === line.lineId)?.itemGroupName ?? line.itemGroupId;
  const costButton = (line: AcquisitionCostBasis["lines"][number], share: AcquisitionCostBasis["lines"][number]["shares"][number]) =>
    <Button onClick={() => {
      assertCurrent();
      if (snapshot.current === basis && line.shares.includes(share)) openCost(share.claimId, share.amount);
    }}>{t("实收取得成本")}</Button>;
  const shares = (line: AcquisitionCostBasis["lines"][number]) => <Table rowKey="claimId" dataSource={line.shares}
    pagination={{ pageSize: 10 }} scroll={{ x: 580 }}
    compactRow={compact ? share => <RecordFacts items={[
      { key: "receipt", label: t("原来源标识"), value: share.receiptId, wide: true },
      { key: "claim", label: t("接收关联标识"), value: share.claimId, wide: true },
      { key: "received", label: t("原接收时间"), value: formatTime(share.receivedAt), wide: true },
      { key: "quantity", label: t("关联数量"), value: share.quantity + " " + (line.unit ?? t("历史单位待核")) },
      { key: "amount", label: t("实收份额金额"), value: amount(share.amount) },
      { key: "open", label: t("操作"), value: costButton(line, share), wide: true }
    ]} /> : undefined} columns={[
      { title: t("原来源标识"), dataIndex: "receiptId" },
      { title: t("接收关联标识"), dataIndex: "claimId" },
      { title: t("原接收时间"), render: (_v, share) => formatTime(share.receivedAt) },
      { title: t("关联数量"), dataIndex: "quantity" },
      { title: t("实收份额金额"), render: (_v, share) => amount(share.amount) },
      { title: t("操作"), render: (_v, share) => costButton(line, share) }
    ]} />;
  return <QueryState loading={query.isFetching || query.isLoading} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {requested && <Button onClick={() => {
      assertCurrent();
      if (snapshot.current === basis) openCost(requested.claimId, requested.amount);
    }}>{t("核对接收份额")} · {requested.claimId} · {amount(requested.amount)}</Button>}
    {basis && <Table rowKey="lineId" dataSource={basis.lines} pagination={false} scroll={{ x: 700 }} toolbarAction={toggle}
      compactRow={compact ? line => <RecordDetailStack>
        <RecordFacts items={[
          { key: "line", label: t("凭证行"), value: lineName(line), wide: true },
          { key: "unit", label: t("计量单位"), value: line.unit ?? t("历史单位待核") },
          { key: "received", label: t("已关联数量"), value: line.receivedQuantity },
          { key: "outstanding", label: t("待收数量"), value: line.outstandingQuantity },
          { key: "receivedAmount", label: t("实收份额金额"), value: amount(line.receivedAmount) },
          { key: "outstandingAmount", label: t("待收份额金额"), value: amount(line.outstandingAmount) }
        ]} />
        {line.shares.length > 0 && <RecordDisclosure title={t("核对接收份额")}>{shares(line)}</RecordDisclosure>}
      </RecordDetailStack> : undefined} columns={[
      { title: t("凭证行"), render: (_v, line) => lineName(line) },
      { title: t("计量单位"), render: (_v, line) => line.unit ?? t("历史单位待核") },
      { title: t("已关联数量"), dataIndex: "receivedQuantity" },
      { title: t("待收数量"), dataIndex: "outstandingQuantity" },
      { title: t("实收份额金额"), render: (_v, line) => amount(line.receivedAmount) },
      { title: t("待收份额金额"), render: (_v, line) => amount(line.outstandingAmount) }
    ]} expandable={compact ? undefined : { rowExpandable: line => line.shares.length > 0, expandedRowRender: shares }} />}
  </QueryState>;
}
