/** 退出申请锁定读取时的权属、地点和数量。交接与资金分开确认，退款和撤回必须选定原款。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Checkbox, DatePicker, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { ASSET_EXIT_COMMAND_SCHEMAS, ASSET_EXIT_TYPES, type AssetExitAction, type AssetExitCommand,
  type AssetExitFields, type AssetExitSource, type AssetExitType, type AssetExitView, type ForecastAssetExitPreparation } from "@rental-os/rental-core";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { useOrderEditor } from "../orders/useOrderEditor";

export const exitTypes = { retire: "退役", scrap: "报损", sell: "出售", return_to_owner: "归还所有权人" };
export const exitActions: Record<AssetExitAction, string> = {
  propose: "申请退出", check: "核对冲突", approve: "批准退出", reject: "驳回申请", cancel: "撤销申请", dispose: "登记实际交接",
  receive: "核验处置收款", refund: "核验原款退款", reverse: "撤回收款登记"
};
export const taxes = { tax_included: "含税", tax_excluded: "未税", exempt: "免税" };

type CashRow = NonNullable<AssetExitView["cash"]>[number];

/** 当前可调余额由原收款投影提供。旧响应缺少余额时仍可查原件。 */
export function receiptLimit(view: AssetExitView, receipt: CashRow) {
  const { funds } = view.record;
  if (!funds || !view.cash?.includes(receipt) || receipt.action !== "receive" || receipt.currency !== funds.currency) return;
  if (!("adjustableAmount" in receipt)) return;
  const limit = receipt.adjustableAmount;
  return typeof limit === "number" && Number.isFinite(limit) && limit >= 0 && limit <= receipt.amount ? limit : undefined;
}
export type ExitEdit = { action: "propose"; source: AssetExitSource; preparation?: ForecastAssetExitPreparation } |
  { action: "refund" | "reverse"; view: AssetExitView; original: CashRow } |
  { action: "receive"; view: AssetExitView; reversal?: CashRow } |
  { action: Exclude<AssetExitAction, "propose" | "receive" | "refund" | "reverse">; view: AssetExitView };

export function exitEditLabel(edit: ExitEdit) {
  return edit.action === "receive" && edit.reversal ? "更正收款登记" : exitActions[edit.action];
}

type Fields = {
  type?: AssetExitType; recipient?: string; targetLocationId?: string; quantity?: number; ownerAuthorization?: string;
  amount?: number; taxBasis?: NonNullable<AssetExitFields["sale"]>["taxBasis"]; reference?: string;
  evidenceReference?: string; reason: string; confirmed: boolean; instant?: string;
};

function commandFor(edit: ExitEdit, values: Fields) {
  const { reason, confirmed, evidenceReference, amount, reference, quantity, instant } = values;
  const base = { reason, confirmed, operationId: edit.action === "propose" && edit.preparation ? edit.preparation.operationId : crypto.randomUUID(),
    expectedRevision: edit.action === "propose" ? 0 : edit.view.record.revision };
  switch (edit.action) {
    case "propose": {
      const { type, taxBasis, targetLocationId } = values, { target, ownerName, currency } = edit.source;
      return { ...base, fields: { target, type, quantity, evidenceReference, targetLocationId: targetLocationId ?? null,
        recipient: type === "return_to_owner" ? ownerName : values.recipient?.trim() || null,
        ownerAuthorization: type === "return_to_owner" ? null : values.ownerAuthorization?.trim() || null,
        sale: type === "sell" ? { amount, currency, taxBasis, receivableReference: reference } : null } };
    }
    case "approve": return { ...base, evidenceReference, validUntil: instant };
    case "dispose": return { ...base, quantity, evidenceReference, handedOverAt: instant, approvalRevision: edit.view.record.approval?.revision };
    case "receive": case "refund": case "reverse":
      return { ...base, evidenceReference, currency: edit.view.record.funds?.currency, amount, receiptReference: reference, occurredAt: instant,
        ...(edit.action === "receive" && edit.reversal && { correctsReversalId: edit.reversal.id }),
        ...("original" in edit && { originalReceiptId: edit.original.id }) };
    default: return base;
  }
}

export function AssetExitEditor({ edit, places, disabled, submit, onClose, recover }: {
  edit: ExitEdit; places: Array<{ value: string; label: string }>; disabled: boolean;
  submit(command: AssetExitCommand): Promise<void>; onClose(): void; recover?(): Promise<void>;
}) {
  const { t, locale } = useLocale(), { message, modal } = App.useApp();
  const [form] = Form.useForm<Fields>(), type = Form.useWatch("type", form);
  const { action } = edit;
  const record = edit.action === "propose" ? undefined : edit.view.record;
  const source = edit.action === "propose" ? edit.source : edit.view.record.source;
  const zone = edit.action === "propose" ? source.timeZone : edit.view.timeZone;
  const at = (value: string) => new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(value));
  const cash = action === "receive" || action === "refund" || action === "reverse";
  const timeLabel = { approve: "批准有效至", dispose: "实际交接时间", receive: "实际到账时间", refund: "实际退款时间", reverse: "撤回时间" };
  const original = "original" in edit ? edit.original : undefined;
  const reversal = edit.action === "receive" ? edit.reversal : undefined;
  const previous = edit.action === "receive" && reversal ? edit.view.cash?.find(row => row.id === reversal.originalReceiptId) : undefined;
  const corrections = "original" in edit ? edit.view.cash?.filter(row => row.originalReceiptId === edit.original.id) : undefined;
  const limit = "original" in edit ? receiptLimit(edit.view, edit.original) : record?.funds?.outstanding;
  const approval = record?.approval;
  const editor = useOrderEditor({ form, identity: JSON.stringify([action, source.target, record?.id, record?.revision, original?.id, reversal?.id]), disabled,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async values => {
      const input = ASSET_EXIT_COMMAND_SCHEMAS[action].safeParse(commandFor(edit, values));
      if (!input.success) throw new Error(t("请核对办理内容、营业时区及凭证"));
      await submit(input.data);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  const required = [{ required: true }], text = [{ required: true, whitespace: true }];
  const format = (value: number) => <OrderMoney value={value} currency={record?.funds?.currency ?? record?.fields.sale?.currency ?? source.currency ?? undefined} />;
  return <Drawer open title={t(exitEditLabel(edit))} onClose={dismiss} footer={
    <SaveButton label={t(exitEditLabel(edit))} form={saveForm} pending={editor.busy} disabled={disabled}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "label", label: t("经营对象"), value: source.label + " · " + source.target.id },
      { key: "place", label: t("地点"), value: source.target.locationId },
      { key: "owner", label: t("登记所有权人"), value: source.ownerName ?? t(source.ownerKind === "tenant" ? "本租户" : "权属待核") },
      { key: "revision", label: t("原档案修订"), value: source.target.revision },
      ...(record ? [{ key: "id", label: t("退出单号"), value: record.id + " · " + t("修订") + " " + record.revision },
        { key: "quantity", label: t(exitTypes[record.fields.type]), value: record.fields.quantity + " " + source.unit },
        { key: "recipient", label: t("接收方"), value: record.fields.recipient ?? record.fields.targetLocationId },
        { key: "reason", label: t("申请原因"), value: record.reason }]
        : [{ key: "remaining", label: t("可退出数量"), value: source.remainingQuantity == null ? t("待核实") : source.remainingQuantity + " " + source.unit }]),
      ...(edit.action === "propose" ? [] : [{ key: "observed", label: t("截至时点"), value: at(edit.view.observedAt) + " · " + zone }]),
      ...(record?.fields.sale ? [{ key: "price", label: t("出售总价"), value: <>{format(record.fields.sale.amount)} · {t(taxes[record.fields.sale.taxBasis])}</> }] : []),
      ...(approval ? [{ key: "valid", label: t("批准有效期"), value: at(approval.approvedAt) + " — " + at(approval.validUntil) }] : []),
      ...(original ? [{ key: "original", label: t("原收款"), value: <>{original.receiptReference} · {format(original.amount)} · {at(original.occurredAt)}</> }] : []),
      ...(reversal && previous ? [
        { key: "previous", label: t("原收款"), value: <>{previous.receiptReference} · {format(previous.amount)} · {at(previous.occurredAt)}</> },
        { key: "reversal", label: t("撤回收款登记"), value: <>{reversal.receiptReference} · {format(reversal.amount)} · {at(reversal.occurredAt)}</> }
      ] : []),
      ...(original && limit !== undefined ? [{ key: "limit", label: t("本笔未调整余额"), value: format(limit) }] : []),
      ...(record?.funds ? [{ key: "outstanding", label: t("待收金额"), value: format(record.funds.outstanding) }] : [])
    ]} />
    {corrections?.map(entry => <p key={entry.id}>{t(exitActions[entry.action])} · {entry.receiptReference} · {format(entry.amount)} · {at(entry.occurredAt)}</p>)}
    {disabled && !editor.busy && <Alert type="warning" title={t("办理结果待核，请查询原操作")}
      action={recover && <ActionButton label={t("核对原操作")} onAction={recover} />} />}
    {action === "dispose" && <Alert type="warning" title={t("确认后按实际交接核减在册数量，收款另行核验。")} />}
    {cash && <Alert type="info" title={t(action === "reverse" ? "仅更正错误登记，实际退款请核验原款退款。" : "按已发生的原资金凭证核验，登记不会发起支付。")}
      description={action === "reverse" || reversal ? t("撤回冲减原到账月。更正收款按实际到账时间归属，退款按实际退款时间归属。") : undefined} />}
    <Form form={form} {...editor.formProps} layout="vertical" disabled={disabled || editor.busy} preserve={false}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}
      initialValues={edit.action === "propose" && edit.preparation ? { quantity: edit.preparation.prefill.quantity }
        : action === "propose" && source.target.kind === "asset" ? { quantity: 1 } : {}}>
      {action === "propose" && <>
        <Form.Item name="type" label={t("退出方式")} rules={required}>
          <Select options={ASSET_EXIT_TYPES.map(value => ({ value, label: t(exitTypes[value]),
            disabled: value === "sell" && !source.currency || value === "return_to_owner" && (source.ownerKind !== "external" || !source.ownerName) }))} />
        </Form.Item>
        <Form.Item name="quantity" label={t("退出数量") + " · " + source.unit} rules={[...required,
          { validator: async (_, value?: number) => {
            if (value != null && (!Number.isSafeInteger(value) || value <= 0 || value > source.remainingQuantity))
              throw new Error(t("请核对可退出数量"));
          } }]}>
          <InputNumber disabled={source.target.kind === "asset" || edit.action === "propose" && !!edit.preparation || disabled || editor.busy}
            min={1} max={source.remainingQuantity} precision={0} changeOnBlur={false} />
        </Form.Item>
        {type !== "return_to_owner" && <Form.Item name="recipient" label={t("接收方")} rules={type === "sell" || !places.length ? text : []}>
          <Input maxLength={200} /></Form.Item>}
        {places.length > 0 && <Form.Item name="targetLocationId" label={t("处置地点")} dependencies={["recipient"]} rules={[
          { validator: async (_, value) => {
            if (!value && (type === "retire" || type === "scrap") && !form.getFieldValue("recipient")?.trim())
              throw new Error(t("请填写接收方或选择处置地点"));
          } }]}><Select allowClear showSearch options={places} /></Form.Item>}
        {type !== "return_to_owner" && <Form.Item name="ownerAuthorization" label={t("所有权人授权依据")} rules={source.requiresOwnerAuthorization ? text : []}>
          <Input.TextArea rows={2} maxLength={1000} /></Form.Item>}
        {type === "sell" && <Form.Item name="taxBasis" label={t("税口径")} rules={required}>
          <Select options={Object.entries(taxes).map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>}
      </>}
      {action === "dispose" && <Form.Item name="quantity" label={t("实际交接数量")} rules={[...required,
        { validator: async (_, value) => { if (value !== record?.fields.quantity) throw new Error(t("交接数量须与本次批准一致")); } }]}>
        <InputNumber precision={0} min={1} changeOnBlur={false} /></Form.Item>}
      {(action === "approve" || action === "dispose" || cash) && <Form.Item name="instant" rules={[...required,
        { validator: async (_, value?: string) => {
          if (!value) return;
          if (!businessInstantValid(value)) throw new Error(t("请核对办理内容、营业时区及凭证"));
          const when = Date.parse(value);
          if (action === "approve" && when <= Date.now()) throw new Error(t("审批有效期必须晚于当前时间"));
          if (action !== "approve" && when > Date.now()) throw new Error(t("请填写明确时区的已发生时间"));
          const earliest = action === "dispose" ? approval?.approvedAt : original?.occurredAt ?? record?.disposition?.handedOverAt;
          if (earliest && when < Date.parse(earliest)) throw new Error(t("发生时间不得早于原办理时间") + " · " + at(earliest));
        } }]}
        label={t(timeLabel[action]) + " · " + zone} {...businessDateBinding(zone)}>
        <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" showNow={false} /></Form.Item>}
      {(type === "sell" || cash) && <>
        <Form.Item name="amount" label={t(cash ? "金额" : "出售总价") + " · " + (record?.funds?.currency ?? source.currency)}
          rules={[...required, { validator: async (_, amount?: number) => {
            if (amount != null && (!Number.isFinite(amount) || amount <= 0 || cash && (limit == null || amount > limit)))
              throw new Error(t("请核对原凭证余额和本次金额"));
          } }]}>
          <InputNumber min={0.01} precision={2} max={limit} changeOnBlur={false} /></Form.Item>
        <Form.Item name="reference" label={t(cash ? "资金凭证编号" : "原应收凭据")} rules={[...text,
          { validator: async (_, value?: string) => {
            if (edit.action !== "propose" && edit.view.cash?.some(row => row.receiptReference === value?.trim()))
              throw new Error(t("该资金凭证行已登记，请核对原支出或处置款"));
          } }]}><Input maxLength={200} /></Form.Item>
      </>}
      {(action === "propose" || action === "approve" || action === "dispose" || cash) && <Form.Item name="evidenceReference" label={t("核对依据")} rules={text}>
        <Input.TextArea rows={2} maxLength={1000} /></Form.Item>}
      <Form.Item name="reason" label={t("办理原因")} rules={text}><Input.TextArea maxLength={500} rows={2} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认本次办理"));
      } }]}><Checkbox>{t("已核对本次内容与依据")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
