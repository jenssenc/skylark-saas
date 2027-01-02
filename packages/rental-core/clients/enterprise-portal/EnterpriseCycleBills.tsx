/** 周期账单只解释这张企业付款订单。每批重验财务权限和原订单范围，不合计为新债权。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { formatRentalMoney, type RentalEnterpriseOrderFinancialProjection } from "@rental-os/rental-core";
import { Button, Alert, ListFilterBar, ListSection, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { readEnterpriseCycleBills, type RentalEnterpriseCycleBillPage } from "../enterprise";
import { useEnterprise } from "./enterprise-session";

type Bill = RentalEnterpriseCycleBillPage["items"][number];
const status = { unknown: ["待核实", "Unverified"], unpaid: ["未付", "Unpaid"], partial: ["部分结清", "Partially settled"],
  settled: ["已结清", "Settled"], excess: ["超收待处理", "Overpaid"] };
const reviews = {
  original_changed: ["原订单有变更", "Order changed"], original_cancelled: ["原订单已撤销", "Order cancelled"],
  funding_pending: ["收退款待核对", "Payments under review"], allocation_pending: ["原单仍有款项待分配", "Unallocated funds on order"]
} satisfies Record<NonNullable<Bill["review"]>, string[]>;
const validId = (id: unknown) => typeof id === "string" && /^[a-zA-Z0-9_.:-]{1,191}$/.test(id);
const validTime = (at: string) => typeof at === "string" && Number.isFinite(Date.parse(at));
const timestamp = (at: string) => new Date(at).toISOString().replace("T", " ").replace("Z", " UTC");
const amount = (value: number) => Number.isFinite(value) && value >= 0 && value <= 9999999999.99 && Number(value.toFixed(2)) === value;

export function EnterpriseCycleBills({ order, english }: { order: RentalEnterpriseOrderFinancialProjection; english: boolean }) {
  const context = useEnterprise(), { compact, toggle } = useCompactList();
  const [opened, setOpened] = useState(false), [after, setAfter] = useState<RentalEnterpriseCycleBillPage["next"]>();
  const { corporateCustomerId, workspaceId, orderId, currency, permissionRevision } = order;
  const grant = context.entry?.corporates.find(row => row.corporateCustomerId === corporateCustomerId);
  const current = () => !context.signal.aborted && !context.loading && context.selectedCorporateId === corporateCustomerId
    && grant?.permissionRevision === permissionRevision && grant.actions.includes("finance:read") && grant.actions.includes("orders:read");
  const error = english ? "Unable to verify bills for this order. Check the current financial access." : "暂时无法核对本单账期，请核对当前财务授权。";
  const query = useQuery({ queryKey: ["enterprise-cycle-bills", context.identity, workspaceId, corporateCustomerId, orderId, permissionRevision, after],
    enabled: opened && current(), retry: false, gcTime: 0, staleTime: 0,
    queryFn: async ({ signal }) => {
      if (!current() || signal.aborted) throw new Error(error);
      const page = await readEnterpriseCycleBills(context.write, { corporateCustomerId, orderId, after });
      if (!current() || signal.aborted || page.corporateCustomerId !== corporateCustomerId || page.workspaceId !== workspaceId
        || page.permissionRevision !== permissionRevision || !validTime(page.observedAt) || !Array.isArray(page.items)
        || new Set(page.items.map(row => row.billId)).size !== page.items.length
        || page.items.some(row => row.orderId !== orderId || row.currency !== currency || !validId(row.billId)
          || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || !validTime(row.dueAt) || !Object.hasOwn(status, row.collection)
          || !validTime(row.startAt) || !validTime(row.endAt) || Date.parse(row.startAt) >= Date.parse(row.endAt)
          || row.review != null && !Object.hasOwn(reviews, row.review) || row.overdue != null && typeof row.overdue !== "boolean"
          || !amount(row.amount) || [row.issuedAmount, row.collected, row.refunded, row.corporateApplied, row.unpaid, row.excess].some(n => n != null && !amount(n)))
        || page.next && (!validTime(page.next.dueAt) || !validId(page.next.billId) || page.next.billId === after?.billId)) throw new Error(error);
      return page;
    } });
  if (!current()) return null;
  const data = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const money = (n?: number | null) => n == null ? (english ? "Unverified" : "待核实") : formatRentalMoney(n, currency);
  const language = english ? 1 : 0;
  const state = (row: Bill) => [status[row.collection][language], row.overdue && (english ? "Overdue" : "本期逾期"),
    row.review && reviews[row.review][language]].filter(Boolean).join(" · ");
  const fields: { key: string; label: string; value: (row: Bill) => string | number }[] = [
    { key: "period", label: english ? "Period" : "期次", value: row => row.sequence },
    { key: "due", label: english ? "Contract due time" : "约定应付时间", value: row => timestamp(row.dueAt) },
    { key: "status", label: english ? "Status" : "状态", value: state },
    { key: "rent", label: english ? "Period rent" : "本期租金", value: row => money(row.amount) },
    { key: "applied", label: english ? "Net credit applied" : "企业净核销", value: row => money(row.corporateApplied) },
    { key: "unpaid", label: english ? "Unpaid" : "本期未付", value: row => money(row.unpaid) },
    { key: "excess", label: english ? "Overpaid" : "本期超收", value: row => row.collection === "excess" ? money(row.excess) : "—" },
    { key: "original", label: english ? "Originally billed" : "更正前租金", value: row => row.issuedAmount == null ? "—" : money(row.issuedAmount) },
    { key: "collected", label: english ? "Rent collected" : "本期租金实收", value: row => money(row.collected) },
    { key: "refunded", label: english ? "Rent refunded" : "本期租金退款", value: row => money(row.refunded) },
    { key: "term", label: english ? "Rental period" : "计租区间", value: row => timestamp(row.startAt) + " — " + timestamp(row.endAt) },
    { key: "id", label: english ? "Bill ID" : "账单编号", value: row => row.billId }
  ];
  return <ListSection title={english ? "Order billing periods" : "本单租金账期"} extra={opened && toggle}>
    <p>{english ? "Rent by period is part of this order. Check the original credit account for receivables."
      : "各期租金已包含在原单中，企业应收余额以原授信账户为准。"}</p>
    {!opened ? <Button onClick={() => setOpened(true)}>{english ? "View bills" : "查看分期账单"}</Button>
      : query.isError ? <Alert type="warning" title={error} action={<Button onClick={() => void query.refetch()}>{english ? "Retry" : "重新读取"}</Button>} />
      : !data ? <p role="status">{english ? "Reading bills…" : "正在核对账单…"}</p> : <>
        <p>{english ? "Observed" : "核对时点"} · {timestamp(data.observedAt)}</p>
        <Table<Bill> rowKey="billId" dataSource={data.items} pagination={false} sorting={false} scroll={{ x: "max-content" }}
          onRefresh={() => query.refetch()} locale={{ emptyText: english ? "No bills to show for this order." : "本单暂无可展示的分期账单。" }}
          compactRow={compact ? row => <RecordFacts items={fields.map(({ key, label, value }) => ({ key, label, value: value(row) }))} /> : undefined}
          columns={fields.map(({ label, key, value }) => ({ key, title: label, render: (_, row) => value(row) }))} />
        {(after || data.next) && <ListFilterBar>
          {after && <Button onClick={() => setAfter(undefined)}>{english ? "First batch" : "回到首批"}</Button>}
          {data.next && <Button onClick={() => setAfter(data.next)}>{english ? "Next batch" : "读取下一批"}</Button>}
        </ListFilterBar>}
      </>}
  </ListSection>;
}
