/** 原费用凭证逐行登记，分类和资产份额由正式成本合同及服务端核定。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { Alert, App, Button, Checkbox, DatePicker, Drawer, Form, Input, ListSection, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { RENTAL_CURRENCY_CODES, dispatchCostCommand, type DispatchCostFields } from "@rental-os/rental-core";
import { businessDateBinding } from "../business-date";
import { useOrderEditor } from "../orders/useOrderEditor";
import { DispatchCostBasisFacts, DispatchCostRecordFacts } from "./DispatchCostFacts";
import { dispatchCostActions, dispatchCostSourceKinds } from "./cost-messages";
import type { DispatchCostEditorSource, DispatchCostsWork } from "./useDispatchCosts";

type Fields = {
  sourceKind?: DispatchCostFields["sourceKind"]; currency?: string; lines?: Array<Partial<DispatchCostFields["lines"][number]>>; capital?: number | null; expense?: number | null;
  allocationMethod?: DispatchCostFields["allocationMethod"]; serviceFrom?: string; serviceTo?: string;
  evidence?: string; reason: string; confirmed: boolean;
};

export function DispatchCostEditor({ work, source, zone, close }: {
  work: DispatchCostsWork; source: DispatchCostEditorSource; zone: string; close(): void;
}) {
  const { t } = work;
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const sourceKind = Form.useWatch("sourceKind", form);
  const documentLabel = sourceKind === "carrier_bill" ? "承运账单号" : sourceKind === "driver_voucher" ? "司机费用凭证号" : "结算凭证号";
  const record = source.original?.record;
  const withFields = source.action === "save" || source.action === "correct";
  const disabled = work.busy || !work.canWrite || !work.allowed(source.action, record);
  const editor = useOrderEditor({
    form, identity: JSON.stringify([source.id, source.action, record?.revision ?? 0, source.basis.hash]), disabled,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对运输原件、费用凭证、服务期间、修订及原操作号。")),
    onSave: async values => {
      work.assertSource(source);
      if (values.confirmed !== true || !values.reason?.trim()) throw new Error(t("请确认本次办理"));
      const allocations = (["capital", "expense"] as const).flatMap(classification => {
        const amount = values[classification];
        return amount == null ? [] : [{ classification, amount }];
      });
      const parsed = dispatchCostCommand.safeParse({
        id: source.id, operationId: crypto.randomUUID(), expectedRevision: record?.revision ?? 0,
        action: source.action, task: source.basis.task, basisHash: source.basis.hash,
        reason: values.reason.trim(), confirmed: true,
        ...(withFields ? { fields: {
          sourceKind: values.sourceKind, currency: values.currency, lines: values.lines?.map(row => ({
            ...row, issuer: row.issuer?.trim(), document: row.document?.trim(), line: row.line?.trim(), includedTax: row.includedTax ?? null
          })), allocationMethod: values.allocationMethod,
          classification: { allocations, serviceFrom: values.serviceFrom, serviceTo: values.serviceTo, evidence: values.evidence?.trim() }
        } } : {})
      });
      if (!parsed.success) throw new Error(t(parsed.error.issues[0]?.message ?? "原费用凭证行或分类金额不一致。"));
      if (withFields && (!values.serviceFrom || !values.serviceTo
        || Date.parse(values.serviceFrom) < Date.parse(source.basis.startedAt)
        || Date.parse(values.serviceTo) > Date.parse(source.basis.throughAt)))
        throw new Error(t("成本服务期间须位于已核实际运输区间。"));
      const result = await work.run({ source, command: parsed.data });
      if (result?.status === "rejected") throw new Error(t(result.message));
      close();
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  const classification = record?.fields.classification;
  const initial: Partial<Fields> = {
    sourceKind: record?.fields.sourceKind,
    currency: record?.fields.currency,
    lines: record?.fields.lines ?? [{ includedTax: null }],
    allocationMethod: record?.fields.allocationMethod,
    serviceFrom: classification?.serviceFrom ?? source.basis.startedAt,
    serviceTo: classification?.serviceTo ?? source.basis.throughAt,
    evidence: classification?.evidence,
    ...Object.fromEntries(classification?.allocations.map(row => [row.classification, row.amount]) ?? [])
  };
  return <Drawer open destroyOnHidden title={t(dispatchCostActions[source.action])} onClose={dismiss}
    footer={<SaveButton label={t(dispatchCostActions[source.action])} form={saveForm} pending={editor.busy} disabled={disabled}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Alert type="info" title={t("运输成本只归集已发生费用，实付、客户收费及实物交接分别沿原件核对。")} />
    {record ? <DispatchCostRecordFacts value={record} zone={zone} check={() => work.assertSource(source)} />
      : <DispatchCostBasisFacts value={source.basis} zone={zone} check={() => work.assertSource(source)} />}
    <Form form={form} layout="vertical" {...editor.formProps} initialValues={initial} preserve={false}
      disabled={disabled || editor.busy} onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      {withFields && <>
        <Form.Item name="sourceKind" label={t("原费用凭证类型")} rules={[{ required: true }]}>
          <Select placeholder={t("请选择原费用凭证类型")} options={Object.entries(dispatchCostSourceKinds)
            .map(([value, label]) => ({ value, label: t(label) }))} />
        </Form.Item>
        <Form.Item name="currency" label={t("本次费用币种")} rules={[{ required: true }]}>
          <Select disabled={source.action === "correct"} options={RENTAL_CURRENCY_CODES.map(value => ({ value, label: value }))} />
        </Form.Item>
        <Form.List name="lines" rules={[{ validator: async (_, rows?: Fields["lines"]) => {
          if (!rows?.length || rows.length > 30) throw new Error(t("原费用凭证行或分类金额不一致。"));
        } }]}>{(rows, { add, remove }, { errors }) => <>
          {rows.map(row => <ListSection key={row.key} title={t("原费用凭证行")} extra={<Button onClick={() => remove(row.name)}>{t("移除费用凭证行")}</Button>}>
            {([["issuer", "签发方"], ["document", documentLabel], ["line", "凭证行号"]] as const).map(([field, label]) =>
              <Form.Item key={field} name={[row.name, field]} label={t(label)} rules={[{ required: true, whitespace: true }]}>
                <Input maxLength={191} />
              </Form.Item>)}
            <Form.Item name={[row.name, "amount"]} label={t("原行金额")} rules={[{ required: true }]}>
              <InputNumber min={0} precision={2} />
            </Form.Item>
            <Form.Item name={[row.name, "includedTax"]} label={t("其中税额")}><InputNumber min={0} precision={2} /></Form.Item>
          </ListSection>)}
          <Button disabled={rows.length >= 30} onClick={() => add({ includedTax: null })}>{t("添加费用凭证行")}</Button>
          <Form.ErrorList errors={errors} />
        </>}</Form.List>
        <Form.Item name="allocationMethod" label={t("原归集方式")} rules={[{ required: true }]}><Select options={[
          { value: "actual_quantity_v1", label: t("按已核实际运输数量归集") },
          { value: "unassigned", label: t("暂列待归集") }
        ]} /></Form.Item>
        <Alert type="info" title={t("费用凭证与分类金额须逐项核对。空白分类不作为零元登记。")} />
        {(["capital", "expense"] as const).map(name => <Form.Item key={name} name={name} label={t(name === "capital" ? "资本化成本" : "日常费用")}>
          <InputNumber min={0} precision={2} />
        </Form.Item>)}
        {(["serviceFrom", "serviceTo"] as const).map(name => <Form.Item key={name} name={name}
          label={t(name === "serviceFrom" ? "服务开始" : "服务结束") + " (" + zone + ")"}
          {...businessDateBinding(zone, initial[name])} rules={[{ required: true }]}>
          <DatePicker needConfirm showTime={{ format: "HH:mm:ss" }} format="YYYY-MM-DD HH:mm:ss" showNow={false} />
        </Form.Item>)}
        <Form.Item name="evidence" label={t("原分类依据")} rules={[{ required: true, whitespace: true }]}>
          <Input.TextArea maxLength={1000} autoSize={{ minRows: 2, maxRows: 6 }} />
        </Form.Item>
      </>}
      <Form.Item name="reason" label={t("办理依据")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} autoSize={{ minRows: 2, maxRows: 6 }} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认本次办理"));
      } }]}><Checkbox>{t("已核对实际运输、原费用凭证、分类和本次办理")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
