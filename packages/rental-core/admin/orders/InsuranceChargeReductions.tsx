/** 商户实赔按原损失逐笔核减。订单费用与已收资金独立，只有原资金入口可退回款项。 */
import { useMemo, useState } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, App, Button, Checkbox, Drawer, Form, Input, ListSection, RecordDetailStack,
  RecordDisclosure, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { claimChargeReduction, claimOperationId, type InsuranceClaimDetail } from "@rental-os/rental-core";
import { sumMoney } from "@rental-os/rental-core/money";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import type { ReductionOption } from "./insurance-charge-reduction";
import type { InsuranceClaimCaseWork } from "./useInsuranceClaimCase";
import { useOrderEditor } from "./useOrderEditor";

export type ReductionEdit = { view: InsuranceClaimDetail; option: ReductionOption };
const lossLabel = ({ inspectionId, exceptionIndex }: ReductionOption["source"]) => inspectionId + " / " + exceptionIndex;
const amount = (value: number | null, currency: string) => <InsuranceClaimAmount value={value} currency={currency} />;

export function InsuranceChargeReductions({ view, work, disabled, open }: {
  view: InsuranceClaimDetail; work: InsuranceClaimCaseWork; disabled: boolean; open(edit: ReductionEdit): void;
}) {
  const { t } = work, review = work.reductionView(view);
  const [operation, setOperation] = useState("");
  const [unknown, setUnknown] = useState<{ view: InsuranceClaimDetail; operation: string }>();
  return <ListSection title={t("实赔与客户应付")}>
    <RecordDetailStack>
      {!review && <Alert type="warning" title={t("原实赔核减依据不完整，请核对原检查和费用收据")} />}
      {review?.blocked && <Alert type="info" title={t(review.blocked)} />}
      {review && review.options.length > 0 && <>
        <Alert type="info" title={t("仅核减本项应付，退款须另按原收款办理。")}/>
        {review.options.map(option => <RecordFacts key={JSON.stringify([option.source, option.transactionId])} items={[
          { key: "loss", label: t("检查与原异常序号"), value: lossLabel(option.source), wide: true },
          { key: "payment", label: t("原交易编号"), value: option.transactionId, wide: true },
          { key: "contract", label: t("原合同依据"), value: option.contractReference, wide: true },
          { key: "current", label: t("当前核定客户应收"), value: amount(option.currentCharge, option.currency) },
          { key: "limit", label: t("本次可核减上限"), value: amount(option.maximum, option.currency) },
          { key: "open", label: t("操作"), value: <Button disabled={disabled || !work.canWrite || !work.canReduce(view, option)}
            onClick={() => { work.assertView(view); if (work.canReduce(view, option)) open({ view, option }); }}>{t("按实赔核减应付")}</Button> }
        ]} />)}
      </>}
      {!!review?.history.length && <RecordDisclosure title={t("实赔核减记录")}>
        {review.history.map(row => <RecordFacts key={JSON.stringify([row.source, row.sequence])} items={[
          { key: "loss", label: t("检查与原异常序号"), value: lossLabel(row.source), wide: true },
          { key: "transaction", label: t("原交易编号"), value: row.transactionId, wide: true },
          { key: "from", label: t("核减前应付"), value: amount(row.fromAmount, row.currency) },
          { key: "change", label: t("核减金额"), value: amount(row.amount, row.currency) },
          { key: "to", label: t("核减后应付"), value: amount(row.toAmount, row.currency) },
          { key: "basis", label: t("原合同依据"), value: row.contractReference, wide: true },
          { key: "reason", label: t("办理原因"), value: row.reason, wide: true },
          { key: "when", label: t("核减时间（UTC）"), value: insuranceCaseTime(row.recordedAt) }
        ]} />)}
      </RecordDisclosure>}
      <Input aria-label={t("核减原操作号")} placeholder={t("核减原操作号")} disabled={disabled || !!work.saved.pending}
        value={operation} onChange={event => { setOperation(event.target.value.trim()); setUnknown(undefined); }} />
      <ActionButton variant="secondary" label={t("核对核减收据")} disabled={disabled || !!work.saved.pending || !claimOperationId.safeParse(operation).success}
        onAction={async () => {
          setUnknown(undefined);
          const result = await work.lookupReduction(view, operation);
          if (!result) { work.assertView(view); setUnknown({ view, operation }); }
        }} />
      {unknown?.view === view && unknown.operation === operation && <Alert type="warning"
        title={t("核减结果待核，请保留原号查询。")} description={operation} />}
    </RecordDetailStack>
  </ListSection>;
}

type Fields = { amount: number | null; reason: string; confirmed: boolean };
export function InsuranceReductionEditor({ edit, work, close }: { edit: ReductionEdit; work: InsuranceClaimCaseWork; close(): void }) {
  const { t } = work, { view, option } = edit;
  const { modal, message } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const entered = Form.useWatch("amount", form), review = work.reductionView(view);
  const allowed = work.canWrite && work.canReduce(view, option);
  const valid = (value: unknown): value is number => claimChargeReduction.shape.amount.safeParse(value).success
    && typeof value === "number" && value <= option.maximum;
  const editor = useOrderEditor({ form, disabled: !allowed || work.busy,
    identity: JSON.stringify([view.orderId, view.caseId, view.insuranceId, review?.sourceVersion, option.source, option.transactionVersion]),
    onError: error => message.error(error instanceof Error ? error.message : t("请核对本次办理内容。")),
    onSave: async values => {
      work.assertView(view);
      if (!review || !allowed || !valid(values.amount) || !values.confirmed || !values.reason?.trim())
        throw new Error(t("请核对本次办理内容。"));
      const { source, transactionId, transactionVersion, inspectionRevision, contractReference, currency } = option;
      const result = await work.execute({ original: view, command: { action: "reduce_charge", value: {
        source, transactionId, transactionVersion, inspectionRevision, contractReference, currency,
        sourceVersion: review.sourceVersion, expectedRevision: view.revision, caseRevision: view.caseRevision,
        amount: values.amount, reason: values.reason.trim(), operationId: crypto.randomUUID(), confirmed: true
      } } });
      if (result.status === "rejected") throw new Error(t(result.message));
      close();
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  return <Drawer open destroyOnHidden title={t("按实赔核减应付")} onClose={dismiss}
    footer={<SaveButton label={t("确认核减")} form={saveForm} pending={editor.busy} disabled={!allowed || work.busy}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordDetailStack>
      <Alert type="warning" title={t("仅核减本项应付，退款须另按原收款办理。")}
        description={t("核减后请重新核对分款与客户回应。押金、已收款和合作结算保持原记录。")} />
      <RecordFacts items={[
        { key: "case", label: t("案件编号"), value: view.caseId, wide: true },
        { key: "policy", label: t("原保单号"), value: view.policy?.policyNo ?? view.insuranceId },
        { key: "loss", label: t("检查与原异常序号"), value: lossLabel(option.source), wide: true },
        { key: "payment", label: t("原交易编号"), value: option.transactionId, wide: true },
        { key: "basis", label: t("原合同依据"), value: option.contractReference, wide: true },
        { key: "from", label: t("核减前应付"), value: amount(option.currentCharge, option.currency) },
        { key: "limit", label: t("本次可核减上限"), value: amount(option.maximum, option.currency) },
        { key: "to", label: t("核减后应付"), value: amount(valid(entered) ? sumMoney([option.currentCharge, -entered]) : null, option.currency) }
      ]} />
      <Form form={form} layout="vertical" preserve={false} disabled={!allowed || work.busy || editor.busy} {...editor.formProps}
        onValuesChange={(changed, current) => {
          editor.formProps.onValuesChange?.(changed, current);
          if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
        }}>
        <Form.Item name="amount" label={t("核减金额") + " · " + option.currency} rules={[{ validator: async (_, value) => {
          if (!valid(value)) throw new Error(t("请填写不超过上限的正数金额，最多两位小数。"));
        } }]}><InputNumber min={0.01} step={0.01} max={option.maximum} changeOnBlur={false} style={{ width: "100%" }} /></Form.Item>
        <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请核对本次办理内容。"));
        } }]}><Checkbox>{t("已核实商户到账、追回、同一损失的合同依据和客户应付变化")}</Checkbox></Form.Item>
      </Form>
    </RecordDetailStack>
  </Drawer>;
}
