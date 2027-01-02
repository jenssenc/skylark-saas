/** 投保与批改核当前原标的，退保冻结原保单全部份额。保费、退费及资格仍取保险人原报价。 */
import { useMemo } from "react";
import { Col, InputNumber, Row } from "antd";
import dayjs, { type Dayjs } from "dayjs";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { Alert, App, Button, Checkbox, DatePicker, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { InsurancePlan, InsurancePrepare } from "@rental-os/rental-core/clients/staff";
import type { InsuranceEditorSource, InsuranceWork } from "./useInspectionClaimInsurance";
import { InsuranceCoverageFacts, InsuranceProductFacts } from "./InspectionClaimInsuranceFacts";
import { useOrderEditor } from "./useOrderEditor";
import { insuranceActions, useInsuranceText } from "./inspection-claim-insurance-messages";

type Fields = { action: InsurancePlan["action"]; product: string; subjects: Array<{ source: string; quantity: number }>;
  effectiveAt: Dayjs; coverageFrom: Dayjs; coverageTo: Dayjs; policyholder: InsurancePlan["policyholder"];
  insured: InsurancePlan["insured"]; beneficiary: InsurancePlan["beneficiary"]; priority: number; basis: string;
  precedingInsuranceIds?: string[]; consentReference: string; reason: string; confirmed: boolean };

export function InspectionClaimInsuranceEditor({ source, work }: { source: InsuranceEditorSource; work: InsuranceWork }) {
  const { t } = useInsuranceText(), { message, modal } = App.useApp(), [form] = Form.useForm<Fields>();
  const selectedProduct = Form.useWatch("product", form), action = Form.useWatch("action", form);
  const products = source.catalog.products;
  const productKey = (product: typeof products[number]) => JSON.stringify([product.productId, product.productVersion]);
  const product = products.find(row => productKey(row) === selectedProduct);
  const cancellationPolicy = action === "cancel" ? source.original?.policy : undefined;
  const subjects = [
    ...source.order.lines.map((line, index) => ({ value: "order_line:" + line.id, kind: "order_line" as const, id: line.id, orderLineId: line.id,
      quantity: line.quantity, label: t("原订单行") + " " + (index + 1) + " · " + line.itemGroupName + " · " + line.itemGroupCode + " · " + line.id })),
    ...source.order.allocations.flatMap(row => row.itemGroupId ? [{ value: "allocation:" + row.id, kind: "allocation" as const, id: row.id,
      orderLineId: row.orderLineId, quantity: row.quantity, label: t("原分配") + " · " + (row.assetNo ?? row.assetId ?? row.itemGroupId) + " · " + row.id }] : [])
  ];
  const available = source.catalog.availability.status === "available";
  const hasProduct = action === "cancel" ? !!cancellationPolicy?.product.cancellationSupported : products.length > 0;
  const can = (mode: InsurancePlan["action"]) => work.context.getSession().hasPermission(mode === "apply" ? "rental-core:insurance:apply" : "rental-core:insurance:change");
  const editor = useOrderEditor({ form, identity: JSON.stringify([source.insuranceId, source.original?.revision, source.catalog.sourceVersion]),
    disabled: work.busy || !work.canWrite || !available,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async fields => {
      const cancellation = fields.action === "cancel" ? source.original?.policy : undefined;
      const chosen = fields.action === "cancel" ? cancellation?.product : products.find(row => productKey(row) === fields.product);
      if (!chosen || !can(fields.action) || fields.confirmed !== true || !fields.effectiveAt || !dayjs(fields.effectiveAt).isValid())
        throw new Error(t("请核对原标的、数量及保障期间。"));
      if (fields.action === "cancel" && (!cancellation || source.original?.state !== "insured" || !chosen.cancellationSupported))
        throw new Error(t("退保须核对原保单全部标的及份额。"));
      if (fields.action === "amend" && (source.original?.state !== "insured" || !source.original.policy?.product.changeSupported || !chosen.changeSupported))
        throw new Error(t("原保单产品与本次产品须均允许批改，请核对原条款。"));
      let selected: InsurancePlan["subjects"];
      if (cancellation) {
        if (!cancellation.subjects.length) throw new Error(t("退保须核对原保单全部标的及份额。"));
        selected = cancellation.subjects.map(row => {
          const id = row.kind === "allocation" ? row.allocationId : row.orderLineId;
          if (!id) throw new Error(t("退保须核对原保单全部标的及份额。"));
          return { kind: row.kind, id, quantity: row.quantity };
        });
      } else {
        if (!fields.subjects?.length || ![fields.coverageFrom, fields.coverageTo].every(value => value && dayjs(value).isValid())
          || !fields.coverageTo.isAfter(fields.coverageFrom)) throw new Error(t("请核对原标的、数量及保障期间。"));
        const choices = fields.subjects.map(row => {
          const original = subjects.find(value => value.value === row.source);
          if (!original || !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || row.quantity > original.quantity)
            throw new Error(t("请核对原标的、数量及保障期间。"));
          return { original, quantity: row.quantity };
        });
        const lines = new Map<string, Set<string>>();
        for (const row of choices) {
          const kinds = lines.get(row.original.orderLineId) ?? new Set<string>(); kinds.add(row.original.kind); lines.set(row.original.orderLineId, kinds);
        }
        if (new Set(choices.map(row => row.original.value)).size !== choices.length || [...lines.values()].some(kinds => kinds.size > 1))
          throw new Error(t("同一订单行及其分配不能重复选择，原数量不能猜填。"));
        selected = choices.map(row => ({ kind: row.original.kind, id: row.original.id, quantity: row.quantity }));
      }
      const data: InsurancePrepare = { operationId: crypto.randomUUID(), expectedRevision: source.original?.revision ?? 0,
        sourceVersion: source.catalog.sourceVersion, confirmed: true, reason: fields.reason.trim(),
        plan: { action: fields.action, productId: chosen.productId, productVersion: chosen.productVersion,
          subjects: selected, effectiveAt: fields.effectiveAt.toISOString(),
          coverageFrom: cancellation?.coverageFrom ?? fields.coverageFrom.toISOString(),
          coverageTo: cancellation?.coverageTo ?? fields.coverageTo.toISOString(),
          policyholder: cancellation?.policyholder.kind ?? fields.policyholder, insured: cancellation?.insured.kind ?? fields.insured,
          beneficiary: cancellation?.beneficiary.kind ?? fields.beneficiary, consentReference: fields.consentReference.trim(),
          coordination: { priority: fields.priority, basis: fields.basis.trim(), precedingInsuranceIds: fields.precedingInsuranceIds ?? [] } } };
      await work.execute({ insuranceId: source.insuranceId, action: "prepare", data, source });
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return work.closeEditor();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(work.closeEditor) });
  });
  const required = [{ required: true }], text = [{ required: true, whitespace: true }];
  const partyOptions = [{ value: "tenant", label: t("本租户") }, { value: "order_customer", label: t("原订单客户") + " · " + source.order.customerName + " · " + (source.order.customerId ?? t("待核实")) }];
  const productOptions = products.map(row => ({ value: productKey(row), label: row.name + " · " + row.productId + " · " + row.productVersion,
    disabled: action === "amend" && !row.changeSupported }));
  const originalPlan = source.original?.draft?.plan;
  const initial = originalPlan ? { ...originalPlan, product: JSON.stringify([originalPlan.productId, originalPlan.productVersion]),
    subjects: originalPlan.subjects.map(row => ({ source: row.kind + ":" + row.id, quantity: row.quantity })),
    effectiveAt: dayjs(originalPlan.effectiveAt), coverageFrom: dayjs(originalPlan.coverageFrom), coverageTo: dayjs(originalPlan.coverageTo),
    priority: originalPlan.coordination.priority, basis: originalPlan.coordination.basis, precedingInsuranceIds: originalPlan.coordination.precedingInsuranceIds }
    : { subjects: [{ source: undefined, quantity: undefined }] };
  return <Drawer open destroyOnHidden title={t("准备保险人原报价")} onClose={dismiss} footer={<SaveButton label={t("准备保险人原报价")}
    form={saveForm} pending={editor.busy} onSave={editor.submit} onActionError={editor.onActionError} disabled={!work.canWrite || !available || !hasProduct} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Alert type="info" title={t("准备只冻结保险人报价，确认提交后按原申请回查承保结果。")} />
    {!available && <Alert type="warning" title={t("本次未核到可用产品，保留原保单及原申请查阅。")} />}
    {available && !products.length && <Alert type="warning" title={t("当前目录未列产品。退保可按原保单许可准备，投保与批改须核可用产品。")} />}
    <RecordFacts items={[{ key: "order", label: t("原订单"), value: source.order.orderNo + " · " + source.order.id },
      { key: "insurance", label: t("原保险记录编号"), value: source.insuranceId }]} />
    <p>{t("输入时刻使用设备时区，原报价与保单保留 UTC 时标。")}</p>
    <Form form={form} layout="vertical" {...editor.formProps} initialValues={initial} preserve={false} disabled={work.busy || editor.busy || !work.canWrite || !available}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      <Form.Item name="action" label={t("本次动作")} rules={required}><Select options={[
        { value: "apply", label: t(insuranceActions.apply), disabled: !products.length || !!source.original?.requests.length || !!source.original?.policy || !can("apply") },
        { value: "amend", label: t(insuranceActions.amend), disabled: !products.length || source.original?.state !== "insured" || !source.original.policy?.product.changeSupported || !can("amend") },
        { value: "cancel", label: t(insuranceActions.cancel), disabled: source.original?.state !== "insured" || !source.original.policy?.product.cancellationSupported || !can("cancel") }
      ]} /></Form.Item>
      {action === "cancel" ? <>
        <Alert type="info" title={t("退保沿原保单产品、全部标的份额、主体及保障期间，当前目录或拆分后的分配不覆盖原版。")} />
        {cancellationPolicy && <InsuranceCoverageFacts value={cancellationPolicy} />}
      </> : <>
      <Form.Item name="product" label={t("保险产品")} rules={required}><Select showSearch optionFilterProp="label" options={productOptions} /></Form.Item>
      {product && <InsuranceProductFacts product={product} />}
      <Form.List name="subjects" rules={[{ validator: async (_, rows?: Fields["subjects"]) => {
        if (!rows?.length || rows.length > 100) throw new Error(t("请核对原标的、数量及保障期间。"));
      } }]}>{(rows, { add, remove }, { errors }) => <>
        {rows.map(row => <div key={row.key}>
          <Form.Item name={[row.name, "source"]} label={t("原标的与数量")} rules={required}>
            <Select placeholder={t("选择原订单行或分配")} options={subjects.map(item => ({ value: item.value, label: item.label }))} showSearch optionFilterProp="label" />
          </Form.Item>
          <Form.Item name={[row.name, "quantity"]} label={t("数量")} rules={required}><InputNumber min={1} max={2147483647} precision={0} /></Form.Item>
          <Button onClick={() => remove(row.name)}>{t("移除此标的")}</Button>
        </div>)}
        <Button onClick={() => add({})} disabled={rows.length >= 100}>{t("添加投保标的")}</Button>
        <Form.ErrorList errors={errors} />
      </>}</Form.List>
      </>}
      <Row gutter={[16, 0]}>
        <Col xs={24} md={12}><Form.Item name="effectiveAt" label={t("本次生效时间")} rules={required}><DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        {action !== "cancel" && <>
        <Col xs={24} md={12}><Form.Item name="coverageFrom" label={t("本次保障开始")} rules={required}><DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="coverageTo" label={t("本次保障结束")} rules={required}><DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="policyholder" label={t("投保人")} rules={required}><Select options={partyOptions} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="insured" label={t("被保险人")} rules={required}><Select options={partyOptions} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="beneficiary" label={t("受益人")} rules={required}><Select options={partyOptions} /></Form.Item></Col>
        </>}
      </Row>
      <Form.Item name="consentReference" label={t("本人同意及保险告知依据")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="priority" label={t("多保障适用次序")} rules={required}><InputNumber min={1} max={100} precision={0} /></Form.Item>
      <Form.Item name="precedingInsuranceIds" label={t("在先保障原记录")} rules={[{ validator: async (_, ids?: string[]) => {
        if (ids && (ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(id)
          || id === source.insuranceId))) throw new Error(t("请核对原标的、数量及保障期间。"));
      } }]}><Select mode="tags" placeholder={t("选择或输入本单在先保障编号")} options={work.page?.records.filter(row => row.insuranceId !== source.insuranceId)
        .map(row => ({ value: row.insuranceId, label: (row.policy?.policyNo ?? row.insuranceId) + " · " + row.insuranceId }))} /></Form.Item>
      <Form.Item name="basis" label={t("多保障协调依据")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="reason" label={t("办理原因")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, checked) => { if (checked !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对保险产品、原标的、主体、时段和告知依据")}</Checkbox>
      </Form.Item>
    </Form>
  </Drawer>;
}
