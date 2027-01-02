/** 合作实物按当前可见的接收记录分页。保管余量、待签退和原预订分别呈现，不能由本页承诺可租。 */
import dayjs from "dayjs";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ACQUISITION_READ_CODES, ASSET_PROFILE_READ_CODES, LOT_READ_CODES, PARTNER_ASSET_STATES, partnerAssetQuery,
  type PartnerAssetPosition } from "@rental-os/rental-core";
import { partnerConflictLabel } from "./PartnerRecords";
import { rentalRecordRead } from "../orders/page-context";
import { choice, partnerTime, type PartnerDirectory } from "./PartnerTerms";
import { isAgreementId, type PartnerWork } from "./usePartnerOperation";

const labels: Record<PartnerAssetPosition["status"], string> = {
  inspection_pending: "到货待验收", held: "店内保管", in_use: "出租中", in_transit: "调拨在途", return_pending: "待合作方签收", exited: "已退出"
};
const keys = ["operatorId", "ownerName", "locationId", "itemGroupId", "status", "expiresBy", "after"] as const;
function timeLeft(ms: number, locale: string) {
  const minutes = Math.floor(ms / 60_000);
  const unit = minutes >= 1440 ? "day" : minutes >= 60 ? "hour" : "minute";
  const size = unit === "day" ? 1440 : unit === "hour" ? 60 : 1;
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(Math.floor(minutes * 10 / size) / 10);
}
export function canReadPositions({ has }: PartnerWork) {
  return ACQUISITION_READ_CODES.some(has) && (LOT_READ_CODES.some(has) || ASSET_PROFILE_READ_CODES.some(has)
    && (has("rental-core:asset:view") || has("rental-core:asset:manage")));
}

export function PartnerPositions({ work, directory, open }: { work: PartnerWork; directory: PartnerDirectory; open(id: string, receiptId: string): void }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams();
  const parsed = partnerAssetQuery.safeParse(Object.fromEntries(keys.filter(key => params.has(key)).map(key => [key, params.get(key)])));
  const filter = parsed.success ? parsed.data : undefined;
  const query = useQuery({ ...rentalRecordRead, enabled: !!filter, refetchOnReconnect: false, refetchOnWindowFocus: false,
    queryKey: ["rental-core", "partner-positions", work.context.catalog.scopeKey, filter], meta: { liveRefresh: false },
    queryFn: () => work.protect(async () => {
      if (!filter || !canReadPositions(work)) throw new Error(t("请核对筛选条件"));
      const page = await work.api.assets(filter);
      if (!canReadPositions(work) || !Number.isFinite(Date.parse(page.observedAt))
        || new Set(page.rows.map(row => row.receiptId)).size !== page.rows.length
        || page.rows.some(row => !isAgreementId(row.agreementId) || !isAgreementId(row.receiptId) || !PARTNER_ASSET_STATES.includes(row.status)
          || !Number.isFinite(Date.parse(row.expiresAt)) || row.conflicts.some(item => item.receiptId !== row.receiptId))
        || page.nextAfter && (page.nextAfter !== page.rows.at(-1)?.receiptId || filter.after && page.nextAfter <= filter.after))
        throw new Error(t("合作原件读取失败"));
      return page;
    }) });
  const page = filter && query.isSuccess && !query.isFetching && !query.isPlaceholderData ? query.data : undefined;
  const change = (key: typeof keys[number], value?: string) => {
    work.check();
    const next = new URLSearchParams(params);
    next.delete("after");
    if (value) next.set(key, value); else next.delete(key);
    setParams(next);
  };
  const display = (row: PartnerAssetPosition) => {
    const site = directory.sites.find(item => item.id === row.locationId);
    const model = directory.models?.find(item => item.id === row.itemGroupId);
    const remaining = Date.parse(row.expiresAt) - Date.parse(page?.observedAt ?? "");
    const at = (value: string) => partnerTime(value, site?.timezone, locale);
    const risks = [...new Set(row.conflicts.map(item => t(partnerConflictLabel(item))))];
    const window = !row.rentalAuthorized ? t("未授权出租") : remaining <= 0 ? t("授权已截止")
      : !row.authorizedFrom ? t("尚未核定出租起点") : t("授权起点") + " · " + at(row.authorizedFrom);
    // 截止已含召回和终止，倒计时只说明本次查询时的上游窗口，不据此判断可租数量。
    const countdown = row.rentalAuthorized && row.remainingQuantity > 0 && remaining > 0
      ? remaining < 60_000 ? t("授权不足一分钟") : t("距授权截止") + " " + timeLeft(remaining, locale) : null;
    const grant = [countdown, window, row.recalledAt && t("召回生效时点") + " · " + at(row.recalledAt)].filter(Boolean).join(" · ");
    return { title: <Button type="link" onClick={() => open(row.agreementId, row.receiptId)}>{row.agreementNo}</Button>,
      model: model ? model.name + " · " + model.code : row.itemGroupId,
      target: t(row.target.kind === "asset" ? "单件" : "经营批次") + " · " + row.target.id,
      location: site?.name ?? row.locationId ?? t(row.status === "in_transit" ? "调拨在途" : "已离库"),
      status: t(labels[row.status]), balance: [t("接收数") + " " + row.quantity, t("在册余量") + " " + row.remainingQuantity,
        t("待签退") + " " + row.pendingReturnQuantity].join(" · "),
      until: at(row.expiresAt), window: grant, risks: risks.join(" · ") || t("本次未返回未完冲突") };
  };
  const rows = page?.rows.map(row => ({ ...row, view: display(row) })) ?? [];
  const choices = (key: "operatorId" | "locationId" | "itemGroupId", label: string, options: ReturnType<typeof choice>[]) =>
    <ListFilterItem label={t(label)}><Select allowClear showSearch optionFilterProp="label" value={filter?.[key]} options={options}
      onChange={value => change(key, value)} /></ListFilterItem>;
  return <RecordDetailStack>
    <ListFilterBar>
      {choices("operatorId", "合作主体", directory.operators.filter(row => row.type === "partner").map(choice))}
      <ListFilterItem label={t("所有权人")} width="search"><OwnerFilter key={filter?.ownerName ?? ""} initial={filter?.ownerName ?? ""}
        apply={name => change("ownerName", name)} /></ListFilterItem>
      {choices("locationId", "当前保管地点", directory.sites.map(choice))}
      {directory.models && choices("itemGroupId", "型号", directory.models.map(choice))}
      <ListFilterItem label={t("状态")}><Select allowClear value={filter?.status} onChange={value => change("status", value)}
        options={PARTNER_ASSET_STATES.map(value => ({ value, label: t(labels[value]) }))} /></ListFilterItem>
      <ListFilterItem width="date" label={t("授权截止不晚于")}><DatePicker showTime needConfirm showNow={false}
        value={filter?.expiresBy ? dayjs(filter.expiresBy) : null} onChange={date => change("expiresBy", date?.toISOString())} /></ListFilterItem>
      <Button onClick={() => setParams({ view: "assets" })}>{t("重置")}</Button>
      {filter && <ActionButton variant="secondary" label={t("刷新")} pending={query.isFetching} onAction={() => query.refetch({ throwOnError: true })} />}
    </ListFilterBar>
    {!filter ? <Alert type="warning" title={t("请核对筛选条件")} /> : <ListSection title={t("合作实物")} extra={toggle}>
      {page && <p>{t("核对时点")} · {page.observedAt}</p>}
      {query.isError && <Alert type="error" title={t("合作原件读取失败")} />}
      <Table rowKey="receiptId" dataSource={rows} pagination={false} scroll={{ x: "max-content" }} loading={query.isFetching}
        compactRow={compact ? ({ view, partnerName, ownerName }) => <RecordFacts items={[
          { key: "agreement", label: t("合作协议号"), value: view.title, wide: true },
          { key: "partner", label: t("合作主体"), value: partnerName }, { key: "owner", label: t("所有权人"), value: ownerName },
          { key: "target", label: t("经营对象"), value: view.model + " · " + view.target, wide: true },
          { key: "site", label: t("当前保管地点"), value: view.location }, { key: "status", label: t("状态"), value: view.status },
          { key: "balance", label: t("供给与交回"), value: view.balance, wide: true },
          { key: "until", label: t("经营授权截止"), value: view.until + " · " + view.window, wide: true },
          { key: "conflicts", label: t("冲突"), value: view.risks, wide: true }
        ]} /> : undefined} columns={[
          { title: t("合作协议号"), render: (_, row) => <DataTableText primary={row.view.title} secondary={row.partnerName} /> },
          { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.view.model} secondary={row.view.target} /> },
          { title: t("所有权人"), dataIndex: "ownerName" },
          { title: t("当前保管地点"), render: (_, row) => <DataTableText primary={row.view.location} secondary={row.view.status} /> },
          { title: t("供给与交回"), render: (_, row) => <DataTableText primary={row.view.balance} secondary={row.view.risks} /> },
          { title: t("经营授权截止"), render: (_, row) => <DataTableText primary={row.view.until} secondary={row.view.window} /> }
        ]} />
      {filter.after && <Button onClick={() => change("after")}>{t("回到首批")}</Button>}
      {page?.nextAfter && <Button onClick={() => change("after", page.nextAfter!)}>{t("读取下一批")}</Button>}
    </ListSection>}
  </RecordDetailStack>;
}

function OwnerFilter({ initial, apply }: { initial: string; apply(name: string): void }) {
  const { t } = useLocale();
  const [owner, setOwner] = useState(initial);
  return <Input allowClear maxLength={200} value={owner} placeholder={t("输入完整名称后回车")} aria-label={t("所有权人")}
    onChange={event => { setOwner(event.target.value); if (!event.target.value && initial) apply(""); }}
    onPressEnter={() => apply(owner.trim())} />;
}
