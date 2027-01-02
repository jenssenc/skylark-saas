/** 周期出账和原款分配绑定打开时的协议版本。这里只登记原单已有款项的归属。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, Drawer, Form, Input, RecordDisclosure, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleContactInput, RentalCycleReceipt } from "@rental-os/rental-core";
import { roundMoney, sumMoney } from "@rental-os/rental-core/money";
import { cycleCashLabel } from "@rental-os/rental-core/clients/staff";
import { cycleRescheduleTerm } from "../../clients/cycle-reschedule";
import { useOrderEditor } from "./useOrderEditor";
import { type CycleAction, type CycleReference, type useCycleOperation } from "./useCycleOperation";
import { cycleActions, cycleChannels, cycleOutcomes } from "./cycle-messages";
import { cycleTime } from "./CyclePlan";
import { OrderMoney } from "./OrderDetailSummary";

export type CycleEdit = { action: Exclude<CycleAction, "draft" | "reschedule_prepare" | "termination_record">; view: RentalCycleAgreement; billId?: string };
type Fields = { reason?: string; billId?: string; sourceId?: string; amount?: number; confirmed: boolean }
  & Partial<Pick<RentalCycleContactInput, "channel" | "outcome">>;
type Bill = RentalCycleAgreement["bills"][number];
export function canLogContact(row: Bill) {
  return !!row.contactReminderId && row.overdue === true && row.unpaid != null && row.unpaid > 0;
}
type Cash = NonNullable<RentalCycleAgreement["sources"]>[number];

// 待分配时未付会隐藏。可分配额仍按已核分录限制，退款只能冲抵同一笔原款在本期的余额。
function allocationLimit(bill: Bill, source: Cash, payments: ReadonlyMap<string, string | undefined>) {
  if (bill.collected == null || bill.refunded == null || bill.allocations.some(a => a.sourceId === source.sourceId)) return 0;
  if (source.kind === "payment" || source.kind === "corporate_allocation") {
    if (bill.corporateApplied == null && (source.kind === "corporate_allocation" || bill.allocations.some(a => a.kind === "corporate_allocation"))) return 0;
    return Math.min(source.remaining, sumMoney([bill.amount, -bill.collected, -(bill.corporateApplied ?? 0), bill.refunded]));
  }
  if (!source.paymentSourceId) return 0;
  const amounts: number[] = [];
  for (const entry of bill.allocations) {
    if (entry.reversedAt || entry.kind === "corporate_allocation") continue;
    if (entry.kind === "refund" && !payments.get(entry.sourceId)) return 0;
    if (payments.get(entry.sourceId) === source.paymentSourceId) amounts.push(entry.kind === "payment" ? entry.amount : -entry.amount);
  }
  return Math.min(source.remaining, sumMoney(amounts));
}

export function availableCycleSources(view: RentalCycleAgreement, bill?: Bill) {
  if (view.funding?.pending !== false || view.status !== "active") return [];
  const refundOnly = view.review === "original_cancelled" || view.review === "original_changed";
  const sources = view.sources ?? [];
  const payments = new Map(sources.map(s => [s.sourceId, s.kind === "payment" ? s.sourceId : s.paymentSourceId]));
  return sources.flatMap(source => {
    if (source.reversedAt || !(source.remaining > 0) || (refundOnly && source.kind !== "refund")
      || !(Date.parse(source.occurredAt) <= Date.parse(view.observedAt))) return [];
    const limit = bill ? allocationLimit(bill, source, payments)
      : Math.max(0, ...view.bills.map(row => allocationLimit(row, source, payments)));
    return limit > 0 ? [{ ...source, limit }] : [];
  });
}

export function CycleActionEditor({ edit, operation, current, onClose, onComplete }: {
  edit: CycleEdit; operation: ReturnType<typeof useCycleOperation>; current(): boolean; onClose(): void; onComplete(receipt: RentalCycleReceipt): Promise<void>;
}) {
  const { t, locale } = useLocale(), { message, modal } = App.useApp();
  const { action, view } = edit;
  const change = action === "correct" ? view.pendingCorrection : undefined;
  const [form] = Form.useForm<Fields>();
  const billId = Form.useWatch("billId", form), sourceId = Form.useWatch("sourceId", form);
  const selectedBill = view.bills.find(row => row.billId === billId);
  const channel = Form.useWatch("channel", form);
  const choices = selectedBill ? availableCycleSources(view, selectedBill) : [];
  const source = choices.find(row => row.sourceId === sourceId);
  const sequence = action === "issue" ? view.nextIssue : selectedBill?.sequence;
  // 原签约快照保留不动，出账确认沿已核生效改期的当前账期。
  const reschedules = view.reschedules;
  const scheduleVerified = !reschedules?.length || !!cycleRescheduleTerm(view);
  const periods = reschedules?.length ? reschedules[reschedules.length - 1].periods : view.plan.periods;
  const period = scheduleVerified ? periods.find(row => row.sequence === sequence)
    ?? view.renewals?.filter(row => row.status === "effective").flatMap(row => row.periods).find(row => row.sequence === sequence) : undefined;
  const money = (amount: number | null) => amount == null ? t("待核实") : <OrderMoney value={amount} currency={view.currency} />;
  const at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? t("待核实");
  const disabled = !current() || operation.blocked || operation.busy || !!operation.pending || !operation.allowed(action)
    || action === "issue" && (!view.nextIssue || !period)
    || action === "correct" && (!change || !!view.correction || view.funding?.pending !== false || !!view.settlement?.pendingRenewal);
  const editor = useOrderEditor({ form, identity: JSON.stringify([view.agreementId, view.revision, view.planHash, action]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      if (!current() || values.confirmed !== true) throw new Error(t("请确认本次办理"));
      const bill = view.bills.find(row => row.billId === values.billId);
      const original = bill && availableCycleSources(view, bill).find(row => row.sourceId === values.sourceId);
      if (action === "allocate" && (!original || !bill || !values.amount || values.amount <= 0 || values.amount > original.limit
        || roundMoney(values.amount) !== values.amount))
        throw new Error(t("原款或账单已变化，请重新核对。"));
      if (action === "issue" && (!view.nextIssue || !period)) throw new Error(t("未到出账时点或期次已变化"));
      if (action === "contact" && (!bill || !canLogContact(bill) || !values.channel || !values.outcome
        || values.channel === "in_person" && values.outcome === "unanswered"))
        throw new Error(t("逾期账单或沟通条件已变化，请重新核对。"));
      const version = { agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, operationId: crypto.randomUUID() };
      const reference: CycleReference = { ...version, action };
      if (action === "issue") reference.sequence = view.nextIssue;
      if (action === "correct") {
        if (!change || !/^[a-f0-9]{64}$/u.test(change.sourceHash) || !change.periods.length || disabled)
          throw new Error(t("当前周期原件不可用，请重新读取。"));
        reference.changeId = change.changeId;
      }
      if (action === "allocate" || action === "contact") reference.billId = values.billId;
      const result = await operation.run({ reference, check: () => {
        if (!current()) throw new Error(t("周期协议范围已变化"));
      }, send: () => {
        if (action === "withdraw") return operation.api.withdraw({ ...version, reason: values.reason!.trim() });
        if (action === "issue" && view.nextIssue) return operation.api.issue({ ...version, sequence: view.nextIssue });
        if (action === "correct" && change) return operation.api.correct({ ...version, changeId: change.changeId,
          sourceHash: change.sourceHash, confirmed: true });
        if (action === "contact" && bill?.contactReminderId && values.channel && values.outcome)
          return operation.api.contact({ ...version, billId: bill.billId, reminderId: bill.contactReminderId,
            channel: values.channel, outcome: values.outcome });
        if (action !== "allocate" || !original || !bill || !values.amount || values.amount > original.limit)
          throw new Error(t("原款或账单已变化，请重新核对。"));
        return operation.api.allocate({ ...version, billId: bill.billId, sourceId: original.sourceId, sourceHash: original.sourceHash, amount: values.amount });
      } });
      editor.markClean();
      await onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  return <Drawer open destroyOnHidden title={t(cycleActions[action])} onClose={dismiss} footer={
    <SaveButton label={t(cycleActions[action])} form={saveForm} onSave={editor.submit} pending={editor.busy} disabled={disabled} onActionError={editor.onActionError} />} >
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "id", label: t("周期协议编号"), value: view.agreementId },
      { key: "revision", label: t("原协议修订"), value: view.revision },
      { key: "order", label: t("原订单"), value: view.orderId ?? t("待核实") },
      ...(action === "issue" ? [{ key: "sequence", label: t("待出账期次"), value: view.nextIssue }] : [])
    ]} />
    {action === "issue" && !period && <Alert type="warning" title={t("当前周期原件不可用，请重新读取。")} />}
    {period && <RecordFacts items={[
      { key: "interval", label: t("服务区间"), value: at(period.startAt) + " — " + at(period.endAt), wide: true },
      { key: "amount", label: t("本期租金"), value: money(selectedBill?.amount ?? view.correction?.periods.find(p => p.sequence === period.sequence)?.amount ?? period.amount) },
      { key: "due", label: t("应付时点"), value: at(period.dueAt) }
    ]} />}
    {change && <RecordFacts items={[
      { key: "change", label: t("原变更编号"), value: change.changeId, wide: true },
      { key: "applied", label: t("原变更生效时间"), value: at(change.appliedAt) },
      { key: "before", label: t("原计划租金"), value: money(change.originalRent) },
      { key: "after", label: t("更正后租金"), value: money(change.revisedRent) },
      ...change.periods.map(row => ({ key: String(row.sequence), label: t("期次") + " " + row.sequence,
        value: <>{money(row.originalAmount)} → {money(row.amount)} · {t("差额")} {money(row.delta)}</>, wide: true }))
    ]} />}
    <Alert type="info" title={change ? t("按原单已生效的变更追加更正，保留原出账金额。不会再次扣款或退款。")
      : action === "contact" ? t("仅登记已经发生的沟通，不会发送消息或扣款。")
      : t("出账引用原债权，分配只关联已核原款。付款与退款仍沿原订单办理。")} />
    <Form form={form} layout="vertical" disabled={disabled} initialValues={{ billId: edit.billId }} {...editor.formProps} onValuesChange={(changed, values) => {
      editor.formProps.onValuesChange?.(changed, values);
      if ("billId" in changed) form.setFieldValue("sourceId", undefined);
      if ("billId" in changed || "sourceId" in changed) form.setFieldValue("amount", undefined);
      if (action === "contact" && ("billId" in changed || "channel" in changed)) form.setFieldValue("outcome", undefined);
      if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
    }}>
      {action === "withdraw" && <Form.Item name="reason" label={t("撤回原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>}
      {action === "contact" && <>
        <Form.Item name="billId" label={t("原周期账单")} rules={[{ required: true }]}><Select options={view.bills.filter(canLogContact).map(row => ({
          value: row.billId, label: t("期次") + " " + row.sequence + " · " + at(row.dueAt) }))} /></Form.Item>
        {selectedBill && <RecordFacts items={[
          { key: "bill", label: t("账单编号"), value: selectedBill.billId, wide: true },
          { key: "unpaid", label: t("本期未付"), value: money(selectedBill.unpaid) }
        ]} />}
        <Form.Item name="channel" label={t("沟通方式")} rules={[{ required: true }]}><Select options={Object.entries(cycleChannels)
          .map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
        <Form.Item name="outcome" label={t("沟通结果")} rules={[{ required: true }]}><Select disabled={disabled || !channel}
          options={Object.entries(cycleOutcomes).filter(([value]) => value !== "unanswered" || channel === "phone")
            .map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
      </>}
      {action === "allocate" && <>
        {(view.review === "original_cancelled" || view.review === "original_changed") && <Alert type="warning" title={t("原单已撤或变化，仅可核对已登记的退款。")} />}
        <Form.Item name="billId" label={t("原周期账单")} rules={[{ required: true }]}><Select options={view.bills.map(row => ({
          value: row.billId, disabled: !availableCycleSources(view, row).length, label: t("期次") + " " + row.sequence + " · " + row.billId }))} /></Form.Item>
        {selectedBill && <RecordDisclosure title={t("查看原账期")}><RecordFacts items={[
          { key: "collected", label: t("本期已核收款"), value: money(selectedBill.collected) },
          ...(selectedBill.corporateApplied != null ? [{ key: "corporate", label: t("本期企业净核销"), value: money(selectedBill.corporateApplied) }] : []),
          { key: "refunded", label: t("本期已核退款"), value: money(selectedBill.refunded) },
          { key: "unpaid", label: t("本期未付"), value: money(selectedBill.unpaid) },
          ...selectedBill.allocations.map(row => ({ key: row.allocationId, label: cycleCashLabel(row, at, locale === "en-US") + " · " + row.sourceId, value: money(row.amount) }))
        ]} /></RecordDisclosure>}
        <Form.Item name="sourceId" label={t("原收退或企业核销记录")} rules={[{ required: true }]}><Select disabled={!selectedBill || disabled} options={choices.map(row => ({
          value: row.sourceId, label: cycleCashLabel(row, at, locale === "en-US") + " · " + at(row.occurredAt) + " · " + row.sourceId
        }))} /></Form.Item>
        {source && <RecordFacts items={[
          { key: "amount", label: t("原款金额"), value: money(source.amount) },
          { key: "remaining", label: t("原款可分配余额"), value: money(source.remaining) },
          { key: "limit", label: t("本期可分配上限"), value: money(source.limit) },
          ...(source.paymentSourceId ? [{ key: "origin", label: t("退款对应的原收款"), value: source.paymentSourceId }] : [])
        ]} />}
        <Form.Item name="amount" label={t("本次分配金额") + " · " + view.currency} rules={[{ required: true }, { validator: async (_, value?: number) => {
          if (value != null && (!source || !Number.isFinite(value) || value <= 0 || value > source.limit || roundMoney(value) !== value))
            throw new Error(t("请填写精确到分且不超过本期可分配上限的金额"));
        } }]}><InputNumber disabled={disabled || !source} precision={2} min={0.01} max={source?.limit} changeOnBlur={false} /></Form.Item>
      </>}
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}><Checkbox>{t("已核对原协议、原账期及本次办理内容")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
