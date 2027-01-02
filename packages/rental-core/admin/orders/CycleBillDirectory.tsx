/** 账单目录只核原账。服务端按应付时间和原账单编号续读，筛选后当前批次可能没有命中。 */
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem,
  ListSection, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { RentalCycleBillItem as Bill, RentalStaffCycleBillQuery as Filter } from "@rental-os/rental-core";
import { createRentalMembershipApi } from "../membership/client";
import { cycleCollections, cycleReviews } from "./cycle-messages";
import { OrderMoney } from "./OrderDetailSummary";
import { rentalRecordRead, useRentalOrderContext } from "./page-context";
import { cycleId, type useCycleOperation } from "./useCycleOperation";

type Patch = Record<string, string | undefined>;
const keys = ["dueFrom", "dueBefore", "billAgreement", "billLocation", "billCustomer", "collection", "overdue", "afterDue", "afterBill"];
const instant = (s: string) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
function filters(params: URLSearchParams): Filter | undefined {
  if (keys.some(k => params.has(k) && (!params.get(k) || params.getAll(k).length !== 1))) return;
  const get = (key: string) => params.get(key) || undefined;
  const dueFrom = get("dueFrom"), dueBefore = get("dueBefore"), agreementId = get("billAgreement");
  const locationId = get("billLocation"), customerId = get("billCustomer"), overdue = get("overdue"), collection = get("collection");
  const dueAt = get("afterDue"), billId = get("afterBill");
  if ([agreementId, locationId, customerId, billId].some(id => id && !cycleId(id))
    || !!dueFrom !== !!dueBefore || dueFrom && dueBefore && (!instant(dueFrom) || !instant(dueBefore) || dueFrom >= dueBefore)
    || !!dueAt !== !!billId || dueAt && (!instant(dueAt) || dueFrom && dueAt < dueFrom || dueBefore && dueAt >= dueBefore)
    || overdue && !["true", "false"].includes(overdue) || collection && !Object.hasOwn(cycleCollections, collection)) return;
  return { agreementId, locationId, customerId, dueFrom, dueBefore, collection: collection as Filter["collection"],
    overdue: overdue ? overdue === "true" : undefined, after: dueAt && billId ? { dueAt, billId } : undefined };
}

export function CycleBillDirectory({ scope, operation, params, change, open }: {
  scope: string; operation: ReturnType<typeof useCycleOperation>; params: URLSearchParams; change(patch: Patch): void; open(row: Bill): void;
}) {
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const { session, api, requestOriginal } = useRentalOrderContext();
  const filter = filters(params), key = ["rental-core", "cycles", scope, "bills"];
  const mayRead = operation.canViewFinance;
  const places = useQuery({ ...rentalRecordRead, queryKey: [...key, "locations"],
    enabled: mayRead() && session.hasPermission("rental-os:station:view"), queryFn: ({ signal }) => api.locations({ signal }) });
  const memberAccess = session.hasTenantMembershipPermission?.("rental-os:member:view") || session.hasTenantMembershipPermission?.("rental-os:member:manage");
  const members = useQuery({ ...rentalRecordRead, queryKey: [...key, "customers"], enabled: mayRead() && !!memberAccess,
    queryFn: () => createRentalMembershipApi(requestOriginal).personalOptions() });
  const locations = places.isSuccess && !places.isPlaceholderData && places.fetchStatus === "idle" && session.hasPermission("rental-os:station:view")
    ? places.data.map(row => ({ value: row.id, label: row.name + " · " + row.id })) : [];
  const customers = members.isSuccess && !members.isPlaceholderData && members.fetchStatus === "idle" && memberAccess
    ? members.data.map(row => ({ value: row.customerId, label: row.name + " · " + row.phoneMasked })) : [];
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false }, queryKey: [...key, filter], enabled: !!filter && mayRead(),
    queryFn: () => operation.protect(async () => {
      if (!filter || !mayRead()) throw new Error(t("当前范围不能查看周期账单"));
      const page = await operation.api.bills(filter), { next, items } = page;
      if (!mayRead() || !instant(page.observedAt) || !Array.isArray(items) || new Set(items.map(row => row.billId)).size !== items.length
        || next && (!instant(next.dueAt) || !cycleId(next.billId) || filter.after && (next.dueAt < filter.after.dueAt || next.billId === filter.after.billId))
        || items.some(row => !cycleId(row.agreementId) || !cycleId(row.orderId) || !cycleId(row.billId) || !instant(row.dueAt)
          || !Object.hasOwn(cycleCollections, row.collection) || filter.collection && row.collection !== filter.collection
          || filter.overdue !== undefined && row.overdue !== filter.overdue || filter.agreementId && filter.agreementId !== row.agreementId
          || filter.locationId && filter.locationId !== row.locationId || filter.dueFrom && row.dueAt < filter.dueFrom
          || filter.dueBefore && row.dueAt >= filter.dueBefore || filter.after && row.dueAt < filter.after.dueAt))
        throw new Error(t("当前周期原件不可用，请重新读取。"));
      return page;
    }) });
  const reset = <Button onClick={() => change(Object.fromEntries(keys.map(k => [k, undefined])))}>{t("重置")}</Button>;
  if (!filter) return <Alert type="warning" title={t("请核对账单筛选和应付区间")} action={reset} />;
  const set = (patch: Patch) => change({ ...patch, afterDue: undefined, afterBill: undefined });
  const data = mayRead() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const time = (s: string) => dayjs(s).format("YYYY-MM-DD HH:mm:ss Z");
  const money = (row: Bill, amount?: number | null) => amount == null ? t("待核实") : <OrderMoney value={amount} currency={row.currency} />;
  const find = (row: Bill) => <Button type="link" onClick={() => { if (mayRead() && data?.items.includes(row)) open(row); }}>
    {t("期次")} {row.sequence} · {row.billId}</Button>;
  const state = (row: Bill) => <DataTableText primary={t(cycleCollections[row.collection])}
    secondary={row.review ? t(cycleReviews[row.review] ?? "待核实") : row.overdue == null ? t("待核实") : t(row.overdue ? "本期逾期" : "截至时点未逾期")} />;
  const balance = (row: Bill) => <DataTableText primary={money(row, row.unpaid)}
    secondary={row.collection === "excess" ? <>{t("本期超收")} · {money(row, row.excess)}</> : undefined} />;
  const place = (row: Bill) => locations.find(item => item.value === row.locationId)?.label ?? row.locationId;
  return <>
    <ListFilterBar>
      <ListFilterItem label={t("应付区间")} width="dateRange" active={!!filter.dueFrom}>
        <DatePicker.RangePicker showTime value={filter.dueFrom ? [dayjs(filter.dueFrom), dayjs(filter.dueBefore)] : null}
          onChange={range => set({ dueFrom: range?.[0]?.toISOString(), dueBefore: range?.[1]?.toISOString() })} />
      </ListFilterItem>
      <ListFilterItem label={t("收款状态")} active={!!filter.collection}><Select allowClear value={filter.collection}
        options={Object.entries(cycleCollections).map(([value, label]) => ({ value, label: t(label) }))}
        onChange={collection => set({ collection })} /></ListFilterItem>
      <ListFilterItem label={t("逾期")} active={filter.overdue !== undefined}><Select allowClear value={params.get("overdue") || undefined}
        options={[{ value: "true", label: t("本期逾期") }, { value: "false", label: t("截至时点未逾期") }]}
        onChange={overdue => set({ overdue })} /></ListFilterItem>
      <ListFilterItem label={t("地点编号")} active={!!filter.locationId}>{locations.length ? <Select allowClear showSearch={{ optionFilterProp: "label" }}
        value={filter.locationId} options={locations} onChange={billLocation => set({ billLocation })} /> : <Input allowClear value={filter.locationId ?? ""}
          onChange={event => set({ billLocation: event.target.value.trim() })} />}</ListFilterItem>
      <ListFilterItem label={t("客户")} active={!!filter.customerId}>{customers.length ? <Select allowClear showSearch={{ optionFilterProp: "label" }}
        value={filter.customerId} options={customers} onChange={billCustomer => set({ billCustomer })} /> : <Input allowClear placeholder={t("客户编号")}
          value={filter.customerId ?? ""} onChange={event => set({ billCustomer: event.target.value.trim() })} />}</ListFilterItem>
      <ListFilterItem label={t("周期协议编号")} width="search" active={!!filter.agreementId}><Input allowClear value={filter.agreementId ?? ""}
        onChange={event => set({ billAgreement: event.target.value.trim() })} /></ListFilterItem>
      {reset}
    </ListFilterBar>
    <ListSection title={t("按应付时间核对")} extra={<ActionButton label={t("刷新")} variant="secondary" pending={query.isFetching}
      onAction={() => query.refetch({ throwOnError: true })} />}>
      <p className="muted">{t("按设备时区筛选，包含起点，不含终点。")}{data && " · " + t("核对时点") + " " + time(data.observedAt)}</p>
      <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
        {data && <Table<Bill> rowKey="billId" dataSource={data.items} pagination={false} toolbarAction={toggle} scroll={{ x: "max-content" }}
          locale={{ emptyText: t(data.next ? "这批没有匹配的账单，请继续读取下一批。" : "这批没有匹配的账单。") }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "bill", label: t("账单编号"), value: find(row), wide: true },
            { key: "due", label: t("应付时点"), value: time(row.dueAt), wide: true },
            { key: "state", label: t("收款状态"), value: state(row) },
            { key: "rent", label: t("本期当前金额"), value: money(row, row.amount) },
            { key: "issued", label: t("原出账金额"), value: money(row, row.issuedAmount) },
            { key: "issuedRevision", label: t("原出账修订"), value: row.issuedRevision ?? t("待核实") },
            ...(row.termination ? [{ key: "termination", label: t("本期履约"),
              value: t(row.termination === "stopped" ? "本期停开" : "期内结束，沿原单核费") }] : []),
            { key: "dueAmount", label: t("本期未付"), value: balance(row) },
            ...(row.corporateApplied == null ? [] : [{ key: "company", label: t("本期企业净核销"), value: money(row, row.corporateApplied) }]),
            { key: "order", label: t("原订单"), value: row.orderId },
            { key: "site", label: t("地点编号"), value: place(row) }
          ]} /> : undefined}
          columns={[
            { title: t("账单编号"), render: (_, row) => <DataTableText primary={find(row)} secondary={row.orderId} /> },
            { title: t("应付时点"), render: (_, row) => time(row.dueAt) },
            { title: t("收款状态"), render: (_, row) => state(row) },
            { title: t("本期当前金额"), render: (_, row) => <DataTableText primary={money(row, row.amount)}
              secondary={<>{t("原出账金额")} · {money(row, row.issuedAmount)} · {t("原出账修订")} {row.issuedRevision ?? t("待核实")}
                {row.termination && <> · {t(row.termination === "stopped" ? "本期停开" : "期内结束，沿原单核费")}</>}</>} /> },
            { title: t("本期未付"), render: (_, row) => balance(row) },
            { title: t("本期企业净核销"), render: (_, row) => row.corporateApplied == null ? "—" : money(row, row.corporateApplied) },
            { title: t("地点编号"), render: (_, row) => place(row) }
          ]} />}
      </QueryState>
      {(filter.after || data?.next) && <ListFilterBar>
        {filter.after && <Button onClick={() => set({})}>{t("回到首批")}</Button>}
        {data?.next && <Button onClick={() => change({ afterDue: data.next?.dueAt, afterBill: data.next?.billId })}>{t("读取下一批")}</Button>}
      </ListFilterBar>}
    </ListSection>
  </>;
}
