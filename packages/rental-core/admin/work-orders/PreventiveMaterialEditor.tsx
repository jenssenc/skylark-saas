/** 从原工单选择实际发生的凭证和项目。撤销只解除引用，不能退库存或重记费用。 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, Checkbox, Form, FormSection, Input, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { ACQUISITION_LIMITS, ACQUISITION_READ_CODES, preventiveMaterialCommand, type PreventiveMaterialCommand,
  type PreventiveMaterialEntry, type PreventiveMaterialsView, type PreventiveWorkView, type RentalWorkOrder } from "@rental-os/rental-core";
import { rentalRecordRead } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { usePreventiveTime } from "./PreventiveFacts";
import { materialOptions } from "@rental-os/rental-core/clients/staff";
import type { PreventiveOperation } from "./usePreventiveOperation";

export const materialKinds = { consume: "领用耗材", purchase: "采购配件", outsource: "委托外协", evidence: "补充凭证", void: "撤销关联" };
type Fields = { kind: PreventiveMaterialEntry["kind"]; source: string; cycleId: string; quantity: number; providerId: string;
  providerName: string; task: string; authorizationReference: string; purpose: string; fileIds?: string[];
  targetRevision: number; reason: string; confirmed: boolean };
export type MaterialContext = { operation: PreventiveOperation; original: RentalWorkOrder; projects: PreventiveWorkView["projects"]; zone: string };
export function PreventiveMaterialEditor({ operation, original, projects, zone, view, save, disabled }: MaterialContext & {
  view: PreventiveMaterialsView; save(input: PreventiveMaterialCommand): Promise<void>; disabled: boolean;
}) {
  const { t } = useLocale(), { message } = App.useApp(), at = usePreventiveTime(zone);
  const { catalog, orders } = operation.context;
  const [form] = Form.useForm<Fields>();
  const [offset, setOffset] = useState(0), [document, setDocument] = useState("");
  const kind = Form.useWatch("kind", form), source = Form.useWatch("source", form);
  const arrange = operation.allowed("arrange"), purchase = ACQUISITION_READ_CODES.some(code => orders.session.hasPermission(code));
  const cancellable = view.rows.filter(row => row.voidedByRevision === null && row.entry?.kind !== "void"
    && row.state !== "scope_limited" && (arrange || row.entry?.kind !== "outsource"));
  const available = Object.entries(materialKinds).filter(([key]) => key === "void" ? cancellable.length
    : !["cancelled", "rejected"].includes(original.status) && (key !== "outsource" || arrange) && (key !== "purchase" || purchase)
    && (key !== "evidence" || original.attachments.length));
  const isPart = kind === "consume" || kind === "purchase";
  const options = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryKey: ["rental-core", "material-options", catalog.scopeKey, original.locationId, kind, offset, document],
    enabled: isPart && available.some(([key]) => key === kind),
    queryFn: () => operation.protect(() => materialOptions(catalog.api, original.locationId, kind === "purchase" ? kind : "consume", offset, document, at)) });
  const list = options.isSuccess && options.fetchStatus === "idle" && !options.isPlaceholderData ? options.data : undefined;
  const chosen = list?.rows.find(row => row.value === source);
  const invalid = () => new Error(t("请核对养护项目、材料来源和本次实际用量"));
  const editor = useOrderEditor({ form, identity: JSON.stringify([original.id, original.updatedAt, view.revision]), disabled,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")), onSave: async values => {
      if (!editor.isCurrent() || disabled || !values.confirmed || values.kind !== kind || !available.some(([key]) => key === kind)) throw invalid();
      const detail = { cycleId: projects.length ? values.cycleId : null, fileIds: values.fileIds ?? [] };
      if (kind !== "void" && (projects.length > 0 && !projects.some(item => item.cycleId === detail.cycleId)
          || detail.fileIds.some(id => !original.attachments.includes(id)))) throw invalid();
      let entry: PreventiveMaterialEntry;
      if (kind === "void") {
        if (!cancellable.some(row => row.revision === values.targetRevision)) throw invalid();
        entry = { kind, targetRevision: values.targetRevision };
      } else if (kind === "outsource") {
        const { providerId, providerName, authorizationReference, task } = values;
        entry = { kind, providerId, providerName, authorizationReference, task, ...detail };
      } else if (kind === "evidence") entry = { kind, purpose: values.purpose, ...detail };
      else {
        if (!chosen || chosen.value !== values.source || chosen.part.kind !== kind || values.quantity > chosen.maximum) throw invalid();
        entry = { ...chosen.part, ...detail, quantity: values.quantity };
      }
      const input = preventiveMaterialCommand.safeParse({ entry, workOrderId: original.id, workOrderUpdatedAt: original.updatedAt,
        expectedRevision: view.revision, operationId: crypto.randomUUID(), reason: values.reason, confirmed: true });
      if (!input.success) throw invalid();
      await save(input.data);
      if (editor.isCurrent()) editor.markClean();
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const resetSource = () => { form.setFieldValue("source", undefined); form.setFieldValue("quantity", undefined); form.setFieldValue("confirmed", false); };
  const required = [{ required: true }];
  if (!available.length) return null;
  return <FormSection title={t("登记实际用料与委托")} description={t("只关联已有凭证。费用按原工单确认，撤销关联不退库存。") }>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Form form={form} layout="vertical" disabled={disabled || editor.busy} initialValues={{ cycleId: projects.length === 1 ? projects[0].cycleId : undefined }}
      {...editor.formProps} onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!Object.hasOwn(changed, "confirmed")) form.setFieldValue("confirmed", false);
        if (Object.hasOwn(changed, "kind")) { resetSource(); setOffset(0); setDocument(""); }
        if (Object.hasOwn(changed, "source")) form.setFieldValue("quantity", undefined);
      }}>
      <Form.Item name="kind" label={t("关联内容")} rules={required}>
        <Select options={available.map(([value, label]) => ({ value, label: t(label) }))} />
      </Form.Item>
      {kind && kind !== "void" && projects.length > 0 && <Form.Item name="cycleId" label={t("养护项目")} rules={required}>
        <Select options={projects.map(item => ({ value: item.cycleId, label: item.project.name + " · " + item.planId + " · " + item.project.id }))} />
      </Form.Item>}
      {isPart && <>
        {kind === "consume" ? <Form.Item label={t("按来源单号查最近 200 条流水")}>
          <Input.Search allowClear maxLength={191} onSearch={value => { resetSource(); setDocument(value.trim()); }} />
        </Form.Item> : <div>
          <Button disabled={!offset || options.isFetching} onClick={() => { resetSource(); setOffset(Math.max(0, offset - ACQUISITION_LIMITS.page)); }}>{t("上一页")}</Button>
          <Button disabled={!list?.nextOffset || list.nextOffset > 100000} onClick={() => { if (list?.nextOffset) { resetSource(); setOffset(list.nextOffset); } }}>{t("下一页")}</Button>
        </div>}
        {options.isError && <Alert type="warning" title={t("无法核对本地点的原凭证")} action={<ActionButton label={t("重新读取")}
          variant="secondary" onAction={() => options.refetch({ throwOnError: true })} />} />}
        <Form.Item name="source" label={t(kind === "consume" ? "原领用流水" : "原采购行")} rules={required} preserve={false}>
          <Select showSearch optionFilterProp="label" loading={options.isFetching} options={list?.rows.map(({ value, label }) => ({ value, label })) ?? []} />
        </Form.Item>
        <Form.Item name="quantity" label={[t("本次实际用量"), chosen?.part.unit].filter(Boolean).join(" · ")}
          rules={[{ required: true, type: "integer", min: 1, max: chosen?.maximum }]} preserve={false}>
          <InputNumber min={1} max={chosen?.maximum} disabled={!chosen || disabled || editor.busy} changeOnBlur={false} />
        </Form.Item>
      </>}
      {kind === "outsource" && <>
        {([ ["providerId", "受托服务商编号", 191], ["providerName", "受托服务商名称", 200], ["authorizationReference", "授权委托单号", 191] ] as const)
          .map(([name, label, maxLength]) => <Form.Item key={name} name={name} label={t(label)} rules={required} preserve={false}><Input maxLength={maxLength} /></Form.Item>)}
        <Form.Item name="task" label={t("交给服务商的任务说明")} rules={required} preserve={false}>
          <Input.TextArea maxLength={500} rows={3} />
        </Form.Item>
      </>}
      {kind === "evidence" && <Form.Item name="purpose" label={t("凭证用途")} rules={required} preserve={false}><Input maxLength={120} /></Form.Item>}
      {kind && kind !== "void" && !!original.attachments.length && <Form.Item name="fileIds" label={t("原工单附件")} preserve={false}
        rules={kind === "evidence" ? [{ required: true, type: "array", min: 1 }] : []}>
        <Select mode="multiple" options={original.attachments.map(id => ({ value: id, label: id }))} />
      </Form.Item>}
      {kind === "void" && <Form.Item name="targetRevision" label={t("撤销的原修订")} rules={required} preserve={false}>
        <Select options={cancellable.map(row => ({ value: row.revision, label: row.revision + " · " + (row.entry ? t(materialKinds[row.entry.kind]) : t("待核实")) + " · " + at(row.recordedAt) }))} />
      </Form.Item>}
      <Form.Item name="reason" label={t("办理原因")} rules={required}><Input.TextArea maxLength={500} rows={2} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对原工单、材料来源和本次关联内容")}</Checkbox>
      </Form.Item>
      <SaveButton label={t(kind === "void" ? "撤销关联" : "登记关联")} pending={editor.busy} form={saveForm} onSave={editor.submit}
        onActionError={editor.onActionError} disabled={disabled || isPart && !chosen} />
    </Form>
  </FormSection>;
}
