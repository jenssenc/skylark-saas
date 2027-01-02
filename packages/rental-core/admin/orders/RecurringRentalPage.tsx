/** 周期协议复用原订单宿主。协议、原单、账期和收退投影分别核对，旧身份及旧修订不能继续办理。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CoreList, CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableStatus, DataTableText, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { formatRentalMoney, type RentalCycleAgreement, type RentalCycleListQuery, type RentalCycleReceipt } from "@rental-os/rental-core";
import { cycleBalance, cycleCashLabel } from "@rental-os/rental-core/clients/staff";
import { availableCycleSources, canLogContact, CycleActionEditor, type CycleEdit } from "./CycleActionEditor";
import { CycleDraftForm } from "./CycleDraftForm";
import { CycleRescheduleEditor, CycleRescheduleRecords } from "./CycleReschedule";
import { CycleBillDirectory } from "./CycleBillDirectory";
import { CyclePlan, CycleRenewals, cycleTime, useCycleExpired } from "./CyclePlan";
import { CycleFulfillment } from "./CycleFulfillment";
import { CycleTermination } from "./CycleTermination";
import { detailStatusLabels } from "./orderDetailPresentation";
import { cycleChannels, cycleCollections, cycleOutcomes, cycleReviews, cycleStatuses } from "./cycle-messages";
import { OrderMoney } from "./OrderDetailSummary";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES, rentalOrderLocation } from "./pages";
import { cycleId, useCycleOperation } from "./useCycleOperation";

type CyclePanelEdit = CycleEdit | { action: "reschedule_prepare"; view: RentalCycleAgreement };

export function RecurringRentalPage() {
  const { agreementId } = useParams<{ agreementId: string }>();
  const [params] = useSearchParams();
  const { session, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  return <Agreements key={JSON.stringify([scope, agreementId, params.get("view") === "new"])} scope={scope} agreementId={agreementId} />;
}

function Agreements({ scope, agreementId }: { scope: string; agreementId?: string }) {
  const { t } = useLocale(), host = useCorePageHost();
  const [params, setParams] = useSearchParams();
  const { compact, toggle } = useCompactList();
  const [denied, setDenied] = useState(false), [editing, setEditing] = useState<CyclePanelEdit>();
  const [receipt, setReceipt] = useState<RentalCycleReceipt>(), [refreshFailed, setRefreshFailed] = useState(false);
  const confirmedReceipt = useRef<RentalCycleReceipt | undefined>(undefined);
  // 隐藏前发起的办理回包不能恢复已撤下的收据。
  const visibilityVersion = useRef(0), [receiptVersion, setReceiptVersion] = useState(0);
  const canReceive = () => !document.hidden && receiptVersion === visibilityVersion.current;
  const operation = useCycleOperation(scope, () => {
    setDenied(true); setEditing(undefined); confirmedReceipt.current = undefined; setReceipt(undefined);
  }, canReceive);
  useLayoutEffect(() => {
    const hidden = () => {
      if (!document.hidden) return;
      visibilityVersion.current++;
      setReceiptVersion(visibilityVersion.current);
      confirmedReceipt.current = undefined; setReceipt(undefined); setRefreshFailed(false);
    };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, []);
  const available = () => !denied && operation.allowed() && host.canAccess("rental", RENTAL_ORDER_PAGES.cycles.permissions);
  const creating = !agreementId && params.get("view") === "new";
  const bills = !agreementId && !creating && params.get("tab") === "bills";
  const mayReadBills = () => available() && operation.canViewFinance();
  const page = Number(params.get("page") ?? 1), pageSize = Number(params.get("size") ?? 20);
  const validPage = Number.isSafeInteger(page) && page > 0 && page <= 100000 && Number.isSafeInteger(pageSize) && pageSize > 0 && pageSize <= 100;
  const status = params.get("status"), locationId = params.get("locationId") ?? undefined;
  const filter: RentalCycleListQuery = { page, pageSize, ...(locationId && { locationId }),
    ...(status && Object.hasOwn(cycleStatuses, status) ? { status: status as RentalCycleListQuery["status"] } : {}) };
  const valid = validPage && (!status || Object.hasOwn(cycleStatuses, status)) && (!locationId || cycleId(locationId));
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false },
    queryKey: ["rental-core", "cycles", scope, "list", filter], enabled: available() && !agreementId && !creating && !bills && valid,
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.list(filter);
      if (!available() || result.page !== page || result.pageSize !== pageSize || !Number.isSafeInteger(result.total) || result.total < 0
        || !Array.isArray(result.items) || new Set(result.items.map(row => row.agreementId)).size !== result.items.length
        || result.items.some(row => !cycleId(row.agreementId) || !Object.hasOwn(cycleStatuses, row.status)
          || filter.status && row.status !== filter.status || locationId && row.locationId !== locationId))
        throw new Error(t("当前周期原件不可用，请重新读取。"));
      return { rows: result.items, total: result.total };
    }) });
  const detail = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false },
    queryKey: ["rental-core", "cycles", scope, "detail", agreementId], enabled: available() && !!agreementId && cycleId(agreementId),
    refetchOnWindowFocus: !editing, refetchOnReconnect: !editing,
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.detail(agreementId!);
      if (!available() || result.agreementId !== agreementId || result.planHash !== result.plan?.planHash
        || result.quoteId !== result.plan.terms.quoteId || result.currency !== result.plan.currency
        || !Object.hasOwn(cycleStatuses, result.status) || !Number.isSafeInteger(result.revision) || result.revision < 1
        || !Number.isFinite(Date.parse(result.observedAt)) || !Array.isArray(result.bills)
        || new Set(result.bills.map(row => row.billId)).size !== result.bills.length) throw new Error(t("当前周期原件不可用，请重新读取。"));
      const recorded = confirmedReceipt.current;
      if (recorded?.action === "termination_record" && recorded.agreementId === result.agreementId
        && (result.revision < recorded.revision || result.planHash !== recorded.planHash || result.orderId !== recorded.orderId))
        throw new Error(t("当前周期原件不可用，请重新读取。"));
      return result;
    }) });
  useLayoutEffect(() => {
    const failure = detail.error as { status?: number; response?: { status?: number } } | null;
    if ([401, 403, 404].includes(failure?.response?.status ?? failure?.status ?? 0)) {
      confirmedReceipt.current = undefined; setReceipt(undefined); setRefreshFailed(false); setEditing(undefined);
    }
  }, [detail.error]);
  const value = available() && detail.isSuccess && !detail.isPlaceholderData && detail.fetchStatus === "idle" ? detail.data : undefined;
  const current = useRef(value);
  current.current = value;
  const change = (patch: Record<string, string | undefined>) => {
    operation.check();
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const go = (id?: string, draft = false, billId?: string) => {
    operation.check();
    if (!available()) return;
    const descriptor = id ? RENTAL_ORDER_PAGES.cycleDetail : RENTAL_ORDER_PAGES.cycles;
    if (!host.canAccess("rental", descriptor.permissions)) return;
    const next = new URLSearchParams(params);
    next.delete("view"); next.delete("quoteId");
    next.delete("selectedBill");
    if (id && billId && mayReadBills()) next.set("selectedBill", billId);
    if (draft) next.set("view", "new");
    const path = resolveCorePageLocation(host.pages, { coreId: "rental", pageId: descriptor.id, params: id ? { agreementId: id } : {} });
    host.navigate(path + (next.size ? "?" + next : ""));
  };
  const complete = async (result: RentalCycleReceipt) => {
    operation.check();
    if (!available() || !canReceive()) return;
    setEditing(undefined); confirmedReceipt.current = result; setReceipt(result); setRefreshFailed(false);
    if (agreementId !== result.agreementId) return;
    try { await detail.refetch({ throwOnError: true }); }
    catch { if (available() && canReceive()) setRefreshFailed(true); }
  };
  // 已核收据先卸载草稿的离页保护，避免保存中跳转被同一表单拦截。
  const nextAgreement = receipt && receipt.action !== "termination_record" && receipt.agreementId !== agreementId ? receipt.agreementId : undefined;
  useEffect(() => {
    if (nextAgreement && available()) go(nextAgreement);
  }, [nextAgreement]);
  if (!available()) return <CorePage title={t("周期协议")}><Alert type="warning" title={t("周期协议读取受限")} /></CorePage>;
  const headerActions = [
    ...((agreementId || creating) ? [{ id: "directory", kind: "open" as const, label: { default: t(params.get("tab") === "bills" ? "返回账单" : "协议目录") }, slot: "navigation" as const, open: () => go() }] : []),
    ...(!agreementId && !creating && (bills || mayReadBills()) ? [{ id: "billing", kind: "open" as const,
      label: { default: t(bills ? "协议目录" : "周期账单") }, slot: "navigation" as const, open: () => change({ tab: bills ? undefined : "bills" }) }] : []),
    ...(!agreementId && !creating && !bills && operation.allowed("draft") ? [{ id: "new", kind: "open" as const, label: { default: t("准备周期协议") }, open: () => go(undefined, true) }] : [])
  ];
  const recovery = operation.pending && <Alert type="warning" title={t("周期办理结果待核，只能沿原操作号读取。")}
    description={operation.pending.operationId} action={<ActionButton label={t("核对周期原操作")} variant="secondary" pending={operation.busy}
      onAction={async () => { await complete(await operation.run()); }} />} />;
  return <CorePage title={t(agreementId ? "周期协议详情" : bills ? "周期账单" : "周期协议")} summary={agreementId} actions={headerActions}>
    <RecordDetailStack>
      {recovery}
      {receipt && <Alert type="success" title={t("周期原操作已核实")} description={receipt.operationId + " · " + receipt.agreementId + " · " + receipt.revision} />}
      {receipt?.action === "termination_record" && <ListSection title={t("已核交回复核收据")}>
        <RecordFacts items={[
          { key: "agreement", label: t("收据原协议"), value: receipt.agreementId, wide: true },
          { key: "order", label: t("收据原订单"), value: receipt.orderId, wide: true },
          { key: "revision", label: t("收据登记修订"), value: receipt.revision },
          { key: "notice", label: t("通知修订"), value: receipt.noticeRevision },
          { key: "time", label: t("收据原发生时刻"), value: receipt.occurredAt },
          { key: "source", label: t("收据来源摘要"), value: receipt.sourceHash, wide: true }
        ]} />
        <p>{t("本结果已按原操作核实。最新协议、实际交回与收退请继续沿原件分别核对。")}</p>
        {receipt.agreementId !== agreementId && <Button onClick={() => go(receipt.agreementId)}>{t("读取本次原协议")}</Button>}
      </ListSection>}
      {refreshFailed && <Alert type="warning" title={t("原操作已完成，最新原件读取失败，请重新读取。")} />}
      {creating && !receipt && operation.allowed("draft") && <CycleDraftForm operation={operation} scope={scope}
        quoteId={cycleId(params.get("quoteId")) ? params.get("quoteId")! : undefined} onComplete={complete} />}
      {agreementId && (!cycleId(agreementId) ? <Alert type="warning" title={t("当前周期原件不可用，请重新读取。")} />
        : <QueryState loading={detail.isPending || detail.isFetching} error={detail.error} onRetry={() => detail.refetch({ throwOnError: true })}>
          {value && <AgreementDetails view={value} operation={operation} current={() => available() && current.current === value}
            reload={() => detail.refetch({ throwOnError: true })} onComplete={complete} disabled={!!editing || !!operation.pending || operation.busy} open={action => {
              operation.check(action);
              if (current.current === value && operation.allowed(action)) {
                const bill = value.bills.find(row => row.billId === params.get("selectedBill"));
                const eligible = bill && (action === "contact" && canLogContact(bill)
                  || action === "allocate" && availableCycleSources(value, bill).length > 0);
                if (action === "reschedule_prepare") setEditing({ action, view: value });
                else setEditing({ action, view: value, billId: eligible ? bill.billId : undefined });
              }
            }} />}
        </QueryState>)}
      {bills && (mayReadBills() ? <CycleBillDirectory scope={scope} operation={operation} params={params} change={change}
        open={row => { if (mayReadBills()) go(row.agreementId, false, row.billId); }} /> : <Alert type="warning" title={t("当前范围不能查看周期账单")} />)}
      {!agreementId && !creating && !bills && (!valid ? <Alert type="warning" title={t("请核对周期目录筛选与页码")}
        action={<Button onClick={() => change({ page: undefined, size: undefined, status: undefined, locationId: undefined })}>{t("重置")}</Button>} /> : <>
        <ListFilterBar>
          <ListFilterItem label={t("状态")}><Select allowClear value={status ?? undefined} options={Object.entries(cycleStatuses).map(([value, label]) => ({ value, label: t(label) }))}
            onChange={status => change({ status, page: undefined })} /></ListFilterItem>
          <ListFilterItem label={t("地点编号")} width="search"><Input allowClear value={locationId ?? ""} onChange={event => change({ locationId: event.target.value, page: undefined })} /></ListFilterItem>
        </ListFilterBar>
        <CoreList query={{ ...query, data: query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined }} toolbarAction={toggle}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "agreement", label: t("周期协议编号"), value: <Button type="link" onClick={() => go(row.agreementId)}>{row.agreementId}</Button>, wide: true },
            { key: "status", label: t("状态"), value: t(cycleStatuses[row.status]) },
            { key: "rent", label: t("周期计划租金"), value: <OrderMoney value={row.rent} currency={row.currency} /> },
            { key: "quote", label: t("原报价编号"), value: row.quoteId, wide: true },
            { key: "term", label: t("原协议租期"), value: <DataTableText primary={row.startAt} secondary={row.endAt} />, wide: true },
            { key: "location", label: t("地点编号"), value: row.locationId, wide: true }
          ]} /> : undefined}
          queryKey={["cycles", scope, filter]} rowKey="agreementId" pagination={{ offset: (page - 1) * pageSize, limit: pageSize,
            onChange: (offset, size) => change({ page: String(Math.floor(offset / size) + 1), size: String(size) }) }} columns={[
            { title: t("周期协议编号"), render: (_, row) => <Button type="link" onClick={() => go(row.agreementId)}>{row.agreementId}</Button> },
            { title: t("状态"), render: (_, row) => <DataTableStatus variant="soft" tone={row.status === "active" ? "success" : "neutral"}>{t(cycleStatuses[row.status])}</DataTableStatus> },
            { title: t("原报价编号"), dataIndex: "quoteId" },
            { title: t("原协议租期"), render: (_, row) => <DataTableText primary={row.startAt} secondary={row.endAt} /> },
            { title: t("地点编号"), dataIndex: "locationId" },
            { title: t("周期计划租金"), render: (_, row) => <OrderMoney value={row.rent} currency={row.currency} /> }
          ]} />
      </>)}
      {editing && (current.current !== editing.view ? <Alert type="warning" title={t("当前周期原件不可用，请重新读取。")}
        action={<Button onClick={() => setEditing(undefined)}>{t("放弃本次编辑")}</Button>} />
        : editing.action === "reschedule_prepare" ? <CycleRescheduleEditor view={editing.view} operation={operation}
            current={() => available() && current.current === editing.view} onClose={() => setEditing(undefined)} onComplete={complete} />
        : <CycleActionEditor edit={editing} operation={operation} current={() => available() && current.current === editing.view}
            onClose={() => setEditing(undefined)} onComplete={complete} />)}
    </RecordDetailStack>
  </CorePage>;
}

function AgreementDetails({ view, operation, current, disabled, open, reload, onComplete }: {
  view: RentalCycleAgreement; operation: ReturnType<typeof useCycleOperation>; current(): boolean; disabled: boolean;
  open(action: CyclePanelEdit["action"]): void; reload(): Promise<unknown>;
  onComplete(result: RentalCycleReceipt): Promise<void>;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost(), { compact, toggle } = useCompactList();
  const [params] = useSearchParams();
  const selected = operation.canViewFinance() ? params.get("selectedBill") : null;
  const focus = selected && view.bills.find(row => row.billId === selected);
  const at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? t("待核实");
  const money = (value: number | null | undefined) => value == null ? t("待核实") : <OrderMoney value={value} currency={view.currency} />;
  const order = view.orderId && cycleId(view.orderId) ? rentalOrderLocation(view.orderId) : undefined;
  const mayReadOrder = order && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
  const expired = useCycleExpired(view.status === "draft" ? view.plan : undefined);
  const balance = cycleBalance(view, amount => amount == null ? t("待核实") : formatRentalMoney(amount, view.currency), at, locale === "en-US");
  return <RecordDetailStack>
    <ListSection title={t(cycleStatuses[view.status])} extra={<ActionButton label={t("刷新")} variant="secondary" disabled={disabled} onAction={reload} />}>
      <RecordFacts items={[
        { key: "id", label: t("周期协议编号"), value: view.agreementId, wide: true },
        { key: "revision", label: t("原协议修订"), value: view.revision },
        { key: "observed", label: t("核对时点"), value: at(view.observedAt) },
        { key: "order", label: t("原订单"), value: order ? mayReadOrder ? <Button type="link" onClick={() => {
          if (current() && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions)) host.navigate(resolveCorePageLocation(host.pages, order));
        }}>{view.orderId}</Button> : view.orderId : t("待核实") },
        ...(view.orderStatus ? [{ key: "orderStatus", label: t("原订单当前状态"), value: t(detailStatusLabels[view.orderStatus as keyof typeof detailStatusLabels] ?? "待核实") }] : []),
        ...(view.confirmedAt ? [{ key: "confirmed", label: t("客户确认时间"), value: at(view.confirmedAt) }] : [])
      ]} />
      {view.status === "draft" && (expired ? <Alert type="warning" title={t("已到起租时间或报价已过期，请重新报价。")} />
        : <p>{t("等待客户本人确认条款与原报价。")}</p>)}
      {view.review && <Alert type="warning" title={t(cycleReviews[view.review])} />}
      {focus ? <RecordFacts items={[
        { key: "bill", label: t("所选账单"), value: focus.billId, wide: true },
        { key: "period", label: t("期次"), value: focus.sequence },
        { key: "due", label: t("应付时点"), value: at(focus.dueAt) },
        { key: "collection", label: t("收款状态"), value: t(cycleCollections[focus.collection]) },
        { key: "amount", label: t("本期未付"), value: money(focus.unpaid) },
        ...(focus.collection === "excess" ? [{ key: "excess", label: t("本期超收"), value: money(focus.excess) }] : [])
      ]} /> : selected && <Alert type="warning" title={t("所选账单已不可见，请返回账单重新核对。")} />}
      {view.pendingCorrection && !view.correction && operation.allowed("correct") && <Button
        disabled={disabled || view.funding?.pending !== false || !!view.settlement?.pendingRenewal}
        onClick={() => open("correct")}>{t("追加账期更正")}</Button>}
      {view.status === "draft" && operation.allowed("withdraw") && <Button disabled={disabled} onClick={() => open("withdraw")}>{t("撤回协议草稿")}</Button>}
      {view.status === "active" && view.orderId && (view.orderStatus === "reserved" || view.orderStatus === "ready_for_pickup")
        && operation.allowed("reschedule_prepare") && <Button disabled={disabled} onClick={() => open("reschedule_prepare")}>{t("经办准备改期")}</Button>}
      {view.nextIssue && operation.allowed("issue") && <Button disabled={disabled} onClick={() => open("issue")}>{t("登记本期出账")} · {view.nextIssue}</Button>}
      {operation.allowed("allocate") && availableCycleSources(view).length > 0 && <Button disabled={disabled}
        onClick={() => open("allocate")}>{t("分配原款到本期")}</Button>}
      {operation.allowed("contact") && view.bills.some(canLogContact) && <Button disabled={disabled}
        onClick={() => open("contact")}>{t("登记逾期沟通")}</Button>}
    </ListSection>
    {view.status === "active" && <CycleRescheduleRecords view={view} />}
    {view.status === "active" && <CycleTermination key={JSON.stringify([view.agreementId, view.revision, view.observedAt])}
      view={view} operation={operation} current={current} disabled={disabled || operation.blocked} onComplete={onComplete} />}
    {view.status === "active" && view.progress && <CycleFulfillment view={view} progress={view.progress}
      financial={operation.canViewFinance()} />}
    {view.correction && <ListSection title={t("账期更正记录")}><RecordFacts items={[
      { key: "change", label: t("原变更编号"), value: view.correction.changeId, wide: true },
      { key: "time", label: t("更正登记时间"), value: at(view.correction.recordedAt) },
      { key: "revision", label: t("原协议修订"), value: view.correction.revision },
      { key: "original", label: t("原计划租金"), value: money(view.correction.originalRent) },
      { key: "revised", label: t("更正后租金"), value: money(view.correction.revisedRent) },
      ...view.correction.periods.map(row => ({ key: String(row.sequence), label: t("期次") + " " + row.sequence,
        value: <>{money(row.originalAmount)} → {money(row.amount)} · {t("差额")} {money(row.delta)}</>, wide: true }))
    ]} /></ListSection>}
    {balance && <ListSection title={t("到期租金与收退明细")}>
      <RecordFacts items={balance.facts.map(row => ({ key: row.label, label: row.label, value: row.value }))} />
      <Alert type={view.settlement?.basis === "review" ? "warning" : "info"} title={balance.note} />
      {!!balance.reminders.length && <RecordFacts items={balance.reminders.map((value, i) => ({ key: String(i), label: t("账期提醒"), value }))} />}
      {!!balance.transactions.length && <RecordFacts items={balance.transactions.map((row, i) => ({ key: String(i), label: row.title,
        value: row.entries.length ? row.entries.map(entry => <div key={entry}>{entry}</div>) : t("此笔收退尚无已核分配。"), wide: true }))} />}
    </ListSection>}
    {operation.allowed("contact") && !!view.contacts?.length && <ListSection title={t("逾期沟通记录")}>
      <RecordFacts items={view.contacts.map(row => ({ key: row.reminderId, label: t("期次") + " " + row.sequence + " · " + at(row.recordedAt),
        value: <DataTableText primary={t(cycleChannels[row.channel]) + " · " + t(cycleOutcomes[row.outcome])}
          secondary={<>{t("登记时未付")} · {money(row.unpaidAtContact)} · {row.billId}</>} />, wide: true }))} />
    </ListSection>}
    <CyclePlan plan={view.plan} />
    <CycleRenewals view={view} />
    {view.funding && <ListSection title={t("原单资金")}><RecordFacts items={[
      { key: "collected", label: t("原单累计实收"), value: money(view.funding.collected) },
      { key: "refunded", label: t("原单累计实退"), value: money(view.funding.refunded) },
      { key: "due", label: t("原单未付"), value: money(view.funding.due) },
      { key: "deposit", label: t("原单持有押金"), value: money(view.funding.depositHeld) },
      { key: "preauth", label: t("原单持有预授权"), value: money(view.funding.preauthorizationHeld) },
      { key: "pending", label: t("原单待核资金"), value: t(view.funding.pending ? "有" : "无") },
      { key: "unallocated", label: t("待分配收款"), value: money(view.funding.unallocated) },
      { key: "unallocatedRefund", label: t("待分配退款"), value: money(view.funding.unallocatedRefund) }
    ]} /></ListSection>}
    <ListSection title={t("原周期账单与归属")} extra={toggle}>
      <Table rowKey="billId" dataSource={view.bills} pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("账单编号"), value: row.billId, wide: true },
          { key: "sequence", label: t("期次"), value: row.sequence },
          { key: "state", label: t("收款状态"), value: t(cycleCollections[row.collection]) },
          { key: "issue", label: t("出账时点"), value: at(row.issuedAt) },
          { key: "due", label: t("应付时点"), value: at(row.dueAt) },
          { key: "amount", label: t("本期当前金额"), value: money(row.amount) },
          { key: "issued", label: t("原出账金额"), value: money(row.issuedAmount) },
          ...(row.termination ? [{ key: "termination", label: t("本期履约"), value: t(row.termination === "stopped" ? "本期停开" : "期内结束，沿原单核费") }] : []),
          ...(row.collection === "excess" ? [{ key: "excess", label: t("本期超收"), value: money(row.excess ?? null) }] : []),
          ...(row.corporateApplied == null ? [] : [{ key: "corporate", label: t("本期企业净核销"), value: money(row.corporateApplied) }]),
          { key: "collected", label: t("本期已核收款"), value: money(row.collected) },
          { key: "refunded", label: t("本期已核退款"), value: money(row.refunded) },
          { key: "unpaid", label: t("本期未付"), value: money(row.unpaid) },
          { key: "overdue", label: t("逾期"), value: row.overdue == null ? t("待核实") : t(row.overdue ? "本期逾期" : "截至时点未逾期") },
          ...row.allocations.map(item => ({ key: item.allocationId, label: t("原款编号") + " · " + item.sourceId, value: <DataTableText
            primary={<>{cycleCashLabel(item, at, locale === "en-US")} · {money(item.amount)}</>} secondary={item.allocationId + " · " + at(item.allocatedAt)} />, wide: true }))
        ]} /> : undefined} columns={[
          { title: t("账单编号"), render: (_, row) => <DataTableText primary={row.billId} secondary={t("期次") + " " + row.sequence} /> },
          { title: t("收款状态"), render: (_, row) => t(cycleCollections[row.collection]) },
          { title: t("出账时点"), render: (_, row) => at(row.issuedAt) },
          { title: t("应付时点"), render: (_, row) => at(row.dueAt) },
          { title: t("本期当前金额"), render: (_, row) => <DataTableText primary={money(row.amount)}
            secondary={<>{t("原出账金额")} · {money(row.issuedAmount)}{row.termination && <> · {t(row.termination === "stopped" ? "本期停开" : "期内结束，沿原单核费")}</>}</>} /> },
          { title: t("本期已核收款"), render: (_, row) => <DataTableText primary={money(row.collected)}
            secondary={row.corporateApplied != null ? <>{t("本期企业净核销")} · {money(row.corporateApplied)}</> : undefined} /> },
          { title: t("本期已核退款"), render: (_, row) => money(row.refunded) },
          { title: t("本期未付"), render: (_, row) => <DataTableText primary={money(row.unpaid)}
            secondary={row.collection === "excess" ? <>{t("本期超收")} · {money(row.excess ?? null)}</> : undefined} /> },
          { title: t("逾期"), render: (_, row) => row.overdue == null ? t("待核实") : t(row.overdue ? "本期逾期" : "截至时点未逾期") }
        ]} expandable={compact ? undefined : { expandedRowRender: row => <Table rowKey="allocationId" dataSource={row.allocations} pagination={false}
          columns={[{ title: t("归属编号"), dataIndex: "allocationId" }, { title: t("原款编号"), dataIndex: "sourceId" },
            { title: t("类型"), render: (_, item) => cycleCashLabel(item, at, locale === "en-US") },
            { title: t("已归属金额"), render: (_, item) => money(item.amount) }, { title: t("分配登记时间"), render: (_, item) => at(item.allocatedAt) }]} /> }} />
    </ListSection>
    {view.sources && operation.allowed("allocate") && <ListSection title={t("原款可分配记录")}>
      <Table rowKey="sourceId" dataSource={view.sources} pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }} columns={[
        { title: t("原款编号"), dataIndex: "sourceId" }, { title: t("类型"), render: (_, row) => cycleCashLabel(row, at, locale === "en-US") },
        { title: t("资金发生时间"), render: (_, row) => at(row.occurredAt) },
        { title: t("原款金额"), render: (_, row) => money(row.amount) }, { title: t("原款可分配余额"), render: (_, row) => money(row.remaining) }
      ]} />
    </ListSection>}
  </RecordDetailStack>;
}
