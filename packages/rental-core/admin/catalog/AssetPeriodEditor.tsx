/** 命令只绑定打开时的期间预览和原成本修订。实付退回与登记冲回均须选择原付款。 */
import { useMemo, type ReactNode } from "react";
import dayjs from "dayjs";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, DatePicker, Drawer, Form, Input, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { assetPeriodCommand, type AssetPeriodView, type AssetPeriodAction, type AssetPeriodCommand,
  type AssetPeriodCost, type AssetCostReference } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { accountingGap, accountingMetrics } from "./asset-accounting-messages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { useOrderEditor } from "../orders/useOrderEditor";
import { AssetPeriodGapChanges } from "./AssetPeriodGapChanges";

export const periodActions: Record<AssetPeriodAction, string> = {
  policy: "设置关期规则", close: "确认关期", adjust: "登记跨期调整", depreciation: "登记折旧政策",
  spend: "核验实付", refund: "核验支出退回", reverse: "冲回实付登记"
};
type Payment = AssetPeriodView["payments"][number];
export const canReversePayment = (payment: Payment) => !payment.originLotId || payment.amount === payment.originAmount;
export type PeriodEdit = { view: AssetPeriodView } & (
  { action: "spend"; cost: AssetPeriodCost } |
  { action: "refund" | "reverse"; payment: Payment; available: number; corrections: Payment[] } |
  { action: "policy" | "close" | "adjust" | "depreciation" }
);

type Fields = {
  closeEnabled?: boolean; allowPartial?: boolean; acknowledgePartial?: boolean; adjustmentMonth?: string;
  startDate?: string; months?: number; residual?: number; impairment?: number;
  occurredAt?: string; amount?: number; reference?: string; evidence?: string; reason: string; confirmed: boolean;
};

export function AssetPeriodEditor({ edit, disabled, onClose, submit, recovery }: {
  recovery?: ReactNode;
  edit: PeriodEdit; disabled: boolean; onClose(): void; submit(command: AssetPeriodCommand): Promise<void>;
}) {
  const { t, locale } = useLocale(), { modal, message } = App.useApp();
  const { action, view } = edit;
  const [form] = Form.useForm<Fields>();
  const payment = "payment" in edit ? edit.payment : undefined;
  const cost = "cost" in edit ? edit.cost : undefined;
  const corrections = "payment" in edit ? edit.corrections : [];
  const limit = "payment" in edit ? edit.available : cost?.outstanding;
  const observedDay = businessDateKey(view.observedAt, view.timeZone);
  const currentMonth = observedDay.slice(0, 7);
  const priorPolicy = action === "depreciation" ? view.depreciation?.policies.at(-1) : undefined;
  const startDate = Form.useWatch("startDate", form);
  const showOpening = action === "depreciation" && startDate && startDate.slice(0, 7) === view.month
    && startDate <= observedDay && view.activatedAt && startDate >= businessDateKey(view.activatedAt, view.timeZone);
  // 只回显起始营业日已生效的最后一笔交接余额。旧预览缺交接投影时不以当前数量替代。
  const lastHandover = showOpening && view.handovers?.filter(row => businessDateKey(row.handedOverAt, view.timeZone) <= startDate).at(-1);
  const openingQuantity = lastHandover ? lastHandover.remainingQuantity : Array.isArray(view.handovers) ? view.quantity : undefined;
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value: string) => clock.format(new Date(value));
  const ref = cost ?? payment?.source;
  const source: AssetCostReference | undefined = ref && { id: ref.id, kind: ref.kind, revision: ref.revision, classification: ref.classification };
  const editor = useOrderEditor({ form, identity: JSON.stringify([view.target, view.month, view.previewToken, action, source, payment?.id]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      if (action === "reverse" && !canReversePayment(edit.payment)) throw new Error(t("仅完整承接原付款时可冲回登记"));
      const input = assetPeriodCommand.safeParse({ ...values, action, month: view.month, previewToken: view.previewToken,
        operationId: crypto.randomUUID(), ...(source && { source }), ...(payment && { originalId: payment.id }),
        ...(action === "depreciation" && { method: "straight_line" }) });
      if (!input.success) throw new Error(t("请核对办理内容、营业时区及凭证"));
      await submit(input.data);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const required = [{ required: true }];
  const check = [{ validator: async (_: unknown, value: boolean) => { if (value !== true) throw new Error(t("请确认本次办理")); } }];
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  const initialValues = action === "policy" ? { closeEnabled: view.policy?.closeEnabled ?? false, allowPartial: view.policy?.allowPartial ?? false }
    : action === "close" ? { acknowledgePartial: false } : action === "adjust" ? { adjustmentMonth: currentMonth }
    : action === "reverse" ? { amount: edit.available } : {};
  return <Drawer open title={t(periodActions[action])} onClose={dismiss} footer={
    <SaveButton label={t(periodActions[action])} form={saveForm} pending={editor.busy} disabled={disabled}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "label", label: t("经营对象"), value: view.label + " · " + view.target.id },
      { key: "month", label: t(source ? "资金发生月份" : "经营月份"), value: view.month + " · " + view.timeZone },
      { key: "revision", label: t("修订"), value: view.revision },
      ...(source ? [{ key: "source", label: t("成本来源"), value: source.id + " · " + t("修订") + " " + source.revision },
        { key: "kind", label: t("分类"), value: t(source.classification === "capital" ? "资本化成本" : "日常费用") }] : []),
      ...(source ? [{ key: "balanceAt", label: t("余额读取时点"), value: at(view.observedAt) }] : []),
      ...(cost ? [
        { key: "paidNow", label: t("当前已核实付"), value: cost.paid == null ? t("缺实付记录") : <OrderMoney value={cost.paid} currency={view.currency} /> },
        { key: "outstanding", label: t("当前待核验余额"), value: <OrderMoney value={cost.outstanding} currency={view.currency} /> }
      ] : []),
      ...(payment?.originLotId ? [
        { key: "originLot", label: t("原付款批次"), value: payment.originLotId },
        { key: "originAmount", label: t("原行全额"), value: payment.originAmount == null ? t("待核实") : <OrderMoney value={payment.originAmount} currency={view.currency} /> }
      ] : []),
      ...("payment" in edit ? [
        { key: "origin", label: t("原付款"), value: edit.payment.reference + " · " + edit.payment.id },
        { key: "paid", label: t("原付款时间"), value: at(edit.payment.occurredAt) },
        { key: "share", label: t(edit.payment.originLotId ? "本批次份额" : "原付款金额"), value: <OrderMoney value={edit.payment.amount} currency={view.currency} /> },
        { key: "available", label: t("可退余额"), value: <OrderMoney value={edit.available} currency={view.currency} /> }
      ] : [])
    ]} />
    {source && currentMonth > view.month && <p>{t("按所选月核对资金发生时间，当前余额已计入后续月份的实付与退回。")}</p>}
    {cost && view.payments.some(row => row.originLotId && row.source.kind === cost.kind && row.source.id === cost.id
      && row.source.classification === cost.classification) && <p>{t("当前已核实付包含已承接的原批次份额。")}</p>}
    {payment?.originLotId && <p>{t("本次登记归入当前后继批次，沿用原付款编号和成本修订。")}</p>}
    {corrections.length > 0 && <p>{t("可退余额已扣除以下退回与冲回。")}</p>}
    {corrections.map(entry => <p key={entry.id}>{t(periodActions[entry.action])} · {entry.reference} · {entry.originLotId && entry.originLotId + " · "}{at(entry.occurredAt)} · {" "}
      <OrderMoney value={entry.amount} currency={view.currency} /></p>)}
    {recovery || (disabled && !editor.busy && <Alert type="warning" title={t("请先核对原操作或重新读取期间")} />)}
    <Form form={form} {...editor.formProps} disabled={disabled || editor.busy} layout="vertical" initialValues={initialValues}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      {source && <>
        <p>{t(action === "reverse" ? "冲回须填写原付款扣除已退回金额后的全部余额。实际退回请使用支出退回。" : "按已发生的原资金凭证核验，登记不会发起支付。")}</p>
        <Form.Item name="amount" label={t("金额") + " (" + view.currency + ")"} rules={[...required, { validator: async (_, value?: number) => {
          if (value == null) return;
          if (limit == null || value <= 0 || value > limit || (action === "reverse" && value !== limit))
            throw new Error(t(action === "spend" ? "实付金额须在当前待核验余额内" : "退回不能超原实付余额，登记冲回须核对全部剩余金额"));
        } }]}>
          <InputNumber precision={2} min={0.01} max={limit} changeOnBlur={false} readOnly={action === "reverse"} />
        </Form.Item>
        <Form.Item name="occurredAt" label={t("发生时间") + " (" + view.timeZone + ")"} {...businessDateBinding(view.timeZone)}
          rules={[...required, { validator: async (_, value?: string) => {
            if (!value) return;
            if (!businessInstantValid(value) || Date.parse(value) > Date.now()) throw new Error(t("请填写明确时区的已发生时间"));
            if (businessDateKey(value, view.timeZone).slice(0, 7) !== view.month) throw new Error(t("请切换到资金发生月份后核验"));
            if (payment && Date.parse(value) < Date.parse(payment.occurredAt)) throw new Error(t("不能早于原付款时间"));
          } }]}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" showNow={false} />
        </Form.Item>
        <Form.Item name="reference" label={t("资金凭证编号")} rules={[{ required: true, whitespace: true }]}><Input maxLength={200} /></Form.Item>
      </>}
      {action === "policy" && <>
        <Form.Item name="closeEnabled" valuePropName="checked"><Checkbox>{t("允许办理月结")}</Checkbox></Form.Item>
        <Form.Item name="allowPartial" valuePropName="checked"><Checkbox>{t("允许明确接受缺口后关期")}</Checkbox></Form.Item>
      </>}
      {action === "close" && <>
        <p>{t("关期将冻结本月预览，后续差异须登记到开放月份。")}</p>
        {view.current.gaps.length > 0 && <Alert type="warning" title={t("待核缺口")} description={view.current.gaps.map(x => t(accountingGap(x))).join("、")} />}
        <Form.Item name="acknowledgePartial" valuePropName="checked" hidden={!view.current.gaps.length} rules={view.current.gaps.length ? check : []}>
          <Checkbox>{t("已核对并接受列出的缺口")}</Checkbox>
        </Form.Item>
      </>}
      {action === "adjust" && <>
        <p>{t("将本次待调分录及可见缺口变化登记到开放月份，原关期版本继续保留。")}</p>
        <AssetPeriodGapChanges view={view} />
        {view.pendingAdjustment.map(entry => <p key={JSON.stringify([entry.source, entry.sourceId, entry.key, entry.metric, entry.month])}>
          {t(accountingMetrics[entry.metric])} · {entry.sourceId} · {entry.month} · <OrderMoney value={entry.amount} currency={view.currency} />
        </p>)}
        <Form.Item name="adjustmentMonth" label={t("调整月份")} rules={required}
          getValueProps={value => ({ value: dayjs(value) })}><DatePicker picker="month" format="YYYY-MM" disabled /></Form.Item>
      </>}
      {action === "depreciation" && <>
        <p>{t("按直线法和实际日历计提，管理折旧单独列示。")}</p>
        <Alert type="info" title={t("残值与减值请填写折旧起始日仍在册份额的合计金额。")}
          description={t("后续变更从新起始日承接在册净值。已交接份额按交接时的原政策核对。")}/>
        {priorPolicy && <RecordFacts items={[
          { key: "previous", label: t("前版折旧政策"), value: t("修订") + " " + priorPolicy.revision + " · " + priorPolicy.startDate + " · " + priorPolicy.timeZone },
          { key: "capital", label: t("原资本化额"), value: priorPolicy.sourceCapital == null ? t("待核实")
            : <OrderMoney value={priorPolicy.sourceCapital} currency={view.currency} /> }
        ]} />}
        <Form.Item name="startDate" label={t("折旧起始日")} rules={[...required, { validator: async (_, value?: string) => {
          if (!value) return;
          if (value.slice(0, 7) !== view.month || value > observedDay || view.activatedAt && value < businessDateKey(view.activatedAt, view.timeZone))
            throw new Error(t("起始日须在所选经营月内，且介于启用日和本次核对日之间。"));
          if (priorPolicy && (value <= priorPolicy.startDate || value < observedDay))
            throw new Error(t("变更须晚于前版起始日，请按当前营业日核对。"));
        } }]} getValueFromEvent={(_, text) => text} getValueProps={value => ({ value: value ? dayjs(value) : null })}>
          <DatePicker format="YYYY-MM-DD" defaultPickerValue={dayjs(view.month + "-01")} />
        </Form.Item>
        {showOpening && <RecordFacts items={[
          { key: "opening", label: t("起点在册数量"), value: openingQuantity == null ? t("待核实") : openingQuantity + " " + view.unit },
          ...(lastHandover ? [{ key: "exit", label: t("退出单号"), value: lastHandover.exitId + " · " + at(lastHandover.handedOverAt), wide: true }] : [])
        ]} />}
        {showOpening && lastHandover && !priorPolicy && <Alert type="warning" title={t("政策起点前的交接未补算净值")}
          description={t("首次政策前交接净值待核。合计与逐月净值以原政策覆盖范围为准，后续政策只承接在册净值。")} />}
        <Form.Item name="months" label={t("折旧月数")} rules={required}><InputNumber min={1} max={600} precision={0} changeOnBlur={false} /></Form.Item>
        <Form.Item name="residual" label={t("起点在册份额预计残值") + " (" + view.currency + ")"} rules={required}><InputNumber min={0} precision={2} changeOnBlur={false} /></Form.Item>
        <Form.Item name="impairment" label={t("起点在册份额减值") + " (" + view.currency + ")"} rules={required}><InputNumber min={0} precision={2} changeOnBlur={false} /></Form.Item>
      </>}
      {action !== "adjust" && action !== "close" && <Form.Item name="evidence" label={t("核对依据")} rules={[{ required: true, whitespace: true }]}>
        <Input.TextArea maxLength={1000} rows={2} />
      </Form.Item>}
      <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} rows={2} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={check}><Checkbox>{t("已核对本次内容与依据")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
