/** 只从当前原接收份额选已交接的实物或已核验的退款。两个修订独立，退款金额始终来自原资金流水。 */
import { useMemo, type ReactNode } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { App, Checkbox, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { PurchaseReturnCommandSchema, type PurchaseRefund, type PurchaseReturnClaim, type PurchaseReturnCommand } from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { useOrderEditor } from "../orders/useOrderEditor";
import { PurchaseReturnRejected, returnActions } from "./PurchaseReturnOperation";

export type PurchaseEdit = { claim: PurchaseReturnClaim } & (
  { action: "handover"; item: PurchaseReturnClaim["handovers"]["options"][number] } |
  { action: "refund"; item: PurchaseRefund }
);
type Values = { quantity?: number; returnId?: string; reason: string; evidenceReference: string; confirmed: boolean };

export function PurchaseReturnEditor({ edit, disabled, recovery, at, onClose, submit }: {
  edit: PurchaseEdit; disabled: boolean; recovery: ReactNode; at(value: string): string;
  onClose(): void; submit(command: PurchaseReturnCommand): Promise<void>;
}) {
  const { t } = useLocale(), { message, modal } = App.useApp();
  const { claim, action, item } = edit;
  const [form] = Form.useForm<Values>();
  const handover = action === "handover" ? item : undefined;
  const refund = action === "refund" ? item : undefined;
  const expectedRevision = action === "handover" ? claim.handovers.revision : claim.refunds?.revision;
  const related = refund ? claim.handovers.entries.filter(row => row.handover.kind === refund.kind && row.handover.targetId === refund.targetId) : [];
  const selectedId = Form.useWatch("returnId", form);
  const selected = related.find(row => row.id === selectedId);
  const previous = handover ? claim.handovers.entries.filter(row => row.handover.exitId === handover.exitId
    && row.handover.exitRevision === handover.exitRevision && row.handover.rootId === handover.rootId) : [];
  const identity = JSON.stringify([claim.claimId, claim.acquisitionRevision, action, expectedRevision,
    handover?.exitId, handover?.rootId, handover?.exitRevision, handover?.physicalId, refund?.refundId, refund?.refundRevision]);
  const editor = useOrderEditor({ form, identity, disabled,
    onError: error => {
      if (!(error instanceof PurchaseReturnRejected)) message.error(error instanceof Error ? t(error.message) : t("请核对办理内容"));
    },
    async onSave(values) {
      const common = { action, operationId: crypto.randomUUID(), expectedRevision, acquisitionId: claim.acquisitionId,
        acquisitionRevision: claim.acquisitionRevision, lineId: claim.lineId, reason: values.reason,
        evidenceReference: values.evidenceReference, confirmed: values.confirmed };
      if (handover && (!values.quantity || values.quantity > handover.availableQuantity)
        || refund && values.returnId !== "only" && !related.some(row => row.id === values.returnId)) throw new Error(t("请核对办理内容"));
      const input = PurchaseReturnCommandSchema.safeParse(handover
        ? { ...common, exitId: handover.exitId, exitRevision: handover.exitRevision, rootId: handover.rootId, quantity: values.quantity }
        : { ...common, originalId: refund?.originalId, refundId: refund?.refundId, refundRevision: refund?.refundRevision,
            returnId: values.returnId === "only" ? null : values.returnId });
      if (!input.success) throw new Error(t("请核对办理内容"));
      await submit(input.data);
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  const label = t(returnActions[action]);
  const required = [{ required: true, whitespace: true }];
  return <Drawer open title={label} onClose={dismiss} footer={
    <SaveButton label={label} form={saveForm} disabled={disabled} pending={editor.busy} onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "supplier", label: t("供应方"), value: claim.supplierName },
      { key: "claim", label: t("原接收份额"), value: claim.claimId },
      { key: "line", label: t("凭证行"), value: claim.lineId },
      { key: "target", label: t(item.kind === "asset" ? "单件资产" : "经营批次"), value: item.targetId },
      { key: "revision", label: t("关联修订"), value: expectedRevision },
      ...(handover ? [
        { key: "exit", label: t("退出单"), value: handover.exitId },
        { key: "exitRevision", label: t("原交接修订"), value: handover.exitRevision },
        ...(handover.rootId ? [{ key: "root", label: t("根份额编号"), value: handover.rootId }] : []),
        { key: "handover", label: t("实际交接时间"), value: at(handover.handedOverAt) },
        { key: "physical", label: t("交接原件"), value: handover.physicalId },
        { key: "disposed", label: t("实际交接数量"), value: handover.disposedQuantity + " " + claim.unit },
        { key: "left", label: t("本次最多可关联"), value: handover.availableQuantity + " " + claim.unit }
      ] : []),
      ...(refund ? [
        { key: "payment", label: t("原付款"), value: refund.originalReference + " · " + refund.originalId },
        { key: "refund", label: t("原退款凭证"), value: refund.reference + " · " + refund.refundId },
        { key: "time", label: t("退款发生时间"), value: at(refund.occurredAt) },
        { key: "amount", label: t("退款金额"), value: <OrderMoney value={refund.amount} currency={refund.currency} /> }
      ] : [])
    ]} />
    {previous.length > 0 && <>
      <p>{t("同一交接与根份额已有以下退回记录，请仅填写本次追加数量。")}</p>
      {previous.map(row => <p key={row.id}>{t("关联修订")} {row.revision} · {row.quantity} {claim.unit} · {at(row.recordedAt)} · {row.id}</p>)}
    </>}
    <p>{t("仅追加原件之间的关联。库存与资金沿原业务记录核对。")}</p>
    {recovery}
    <Form form={form} layout="vertical" {...editor.formProps} disabled={disabled || editor.busy}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      {handover && <Form.Item name="quantity" label={t("本次退回数量") + " · " + claim.unit} rules={[{ required: true, type: "integer", min: 1, max: handover.availableQuantity }]}>
        <InputNumber min={1} max={handover.availableQuantity} precision={0} changeOnBlur={false} />
      </Form.Item>}
      {refund && <Form.Item name="returnId" label={t("对应实物退回")} rules={[{ required: true }]}>
        <Select showSearch={{ optionFilterProp: "label" }} options={[{ value: "only", label: t("仅退款") }, ...related.map(row => ({ value: row.id,
          label: [t("关联修订") + " " + row.revision, row.quantity + " " + claim.unit, at(row.recordedAt), row.id, row.handover.exitId].join(" · ") }))]} />
      </Form.Item>}
      {selected && <RecordFacts items={[
        { key: "id", label: t("关联编号"), value: selected.id, wide: true },
        { key: "exit", label: t("退出单"), value: selected.handover.exitId, wide: true },
        ...(selected.handover.rootId ? [{ key: "root", label: t("根份额编号"), value: selected.handover.rootId, wide: true }] : []),
        { key: "quantity", label: t("退回数量"), value: selected.quantity + " " + claim.unit },
        { key: "time", label: t("实际交接时间"), value: at(selected.handover.handedOverAt) },
        { key: "recorded", label: t("实际登记时间"), value: at(selected.recordedAt), wide: true }
      ]} />}
      <Form.Item name="evidenceReference" label={t("核对依据")} rules={required}><Input.TextArea rows={2} maxLength={1000} /></Form.Item>
      <Form.Item name="reason" label={t("办理原因")} rules={required}><Input.TextArea rows={2} maxLength={500} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认本次办理"));
      } }]}><Checkbox>{t("已核对本次内容与依据")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
