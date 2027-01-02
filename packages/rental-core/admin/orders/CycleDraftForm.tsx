/** 经营者只准备有限周期方案。提交只携原报价、条款和试算版本，金额与客户身份不由表单传入。 */
import { useMemo, useRef, useState } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Form, Input, ListSection, RecordDetailStack, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { RentalCyclePlan, RentalCycleReceipt, RentalCycleTerms } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { cycleDeadline, CyclePlan, useCycleExpired } from "./CyclePlan";
import { cycleCadences, cyclePricing } from "./cycle-messages";
import { useOrderEditor } from "./useOrderEditor";
import { cycleId, type useCycleOperation } from "./useCycleOperation";

type Operation = ReturnType<typeof useCycleOperation>;
type Fields = Omit<RentalCycleTerms, "cadence" | "renewal"> & { cadence: RentalCycleTerms["cadence"]["unit"]; days?: number };
function termsFor(values: Fields): RentalCycleTerms {
  const { cadence, days, ...terms } = values;
  return { ...terms, quoteId: values.quoteId.trim(), liability: values.liability.trim(), termination: values.termination.trim(),
    cadence: cadence === "fixed_days" ? { unit: cadence, days: days! } : { unit: cadence }, renewal: "manual" };
}

export function CycleDraftForm({ operation, scope, quoteId, onComplete }: {
  operation: Operation; scope: string; quoteId?: string; onComplete(receipt: RentalCycleReceipt): void;
}) {
  const { t } = useLocale(), { message } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const cadence = Form.useWatch("cadence", form);
  const [preview, setPreview] = useState<RentalCyclePlan>(), [reading, setReading] = useState(false);
  const generation = useRef(0), live = useRef<RentalCyclePlan | undefined>(undefined);
  const locked = operation.busy || !!operation.pending;
  const expired = useCycleExpired(preview);
  const editor = useOrderEditor({ form, identity: scope, disabled: locked || operation.blocked || !operation.allowed("draft"),
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")),
    onSave: async values => {
      const plan = live.current;
      if (!plan || formSnapshotFingerprint(termsFor(values)) !== formSnapshotFingerprint(plan.terms) || !(cycleDeadline(plan) > Date.now()))
        throw new Error(t("条款或原报价已变化，请重新试算周期。"));
      const operationId = crypto.randomUUID();
      const result = await operation.run({ reference: { action: "draft", operationId, planHash: plan.planHash },
        check: () => {
          if (live.current !== plan || !(cycleDeadline(plan) > Date.now())) throw new Error(t("条款或原报价已变化，请重新试算周期。"));
        }, send: () => operation.api.draft({ operationId, terms: plan.terms, planHash: plan.planHash }) });
      editor.markClean();
      onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const required = [{ required: true }];
  const readPreview = async () => {
    const values = await editor.validate(), terms = termsFor(values), request = ++generation.current;
    live.current = undefined; setPreview(undefined); setReading(true);
    try {
      const result = await operation.protect(() => operation.api.preview(terms));
      if (!editor.isCurrent() || request !== generation.current) return;
      if (formSnapshotFingerprint(result.terms) !== formSnapshotFingerprint(terms) || !/^[a-f0-9]{64}$/u.test(result.planHash)
        || !isValidTimeZone(result.timeZone) || !(cycleDeadline(result) > Date.now())
        || !(Date.parse(result.startAt) < Date.parse(result.endAt)) || !Array.isArray(result.periods) || !result.periods.length)
        throw new Error(t("条款或原报价已变化，请重新试算周期。"));
      live.current = result; setPreview(result);
    } finally { if (editor.isCurrent() && request === generation.current) setReading(false); }
  };
  return <RecordDetailStack>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy || reading} />
    <Alert type="info" title={t("试算与草稿不占库存、不登记收款，客户确认时再次核对原报价与资源。")} />
    <ListSection title={t("准备周期协议")}>
      <Form form={form} layout="vertical" disabled={locked || reading} initialValues={{ quoteId, pricing: "installments", cadence: "calendar_month",
        proration: "actual_days", issueLeadDays: 0, dueLeadDays: 0 }} {...editor.formProps} onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        generation.current++; live.current = undefined; setPreview(undefined); setReading(false);
      }}>
        <Form.Item name="quoteId" label={t("原报价编号")} rules={[...required, { validator: async (_, value?: string) => {
          if (value && !cycleId(value.trim())) throw new Error(t("请填写有效的原报价编号"));
        } }]}><Input maxLength={191} /></Form.Item>
        <Form.Item name="pricing" label={t("周期计价")} rules={required}><Select
          options={Object.entries(cyclePricing).map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
        <Form.Item name="cadence" label={t("周期规则")} rules={required}><Select
          options={Object.entries(cycleCadences).map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
        {cadence === "fixed_days" && <Form.Item name="days" label={t("固定周期天数")} rules={required}><InputNumber min={1} max={366} precision={0} /></Form.Item>}
        <Form.Item name="proration" label={t("首尾不足期")} rules={required}><Select options={[
          { value: "actual_days", label: t("按原周期实际天数折算") }, { value: "whole_period", label: t("按整期收费") }
        ]} /></Form.Item>
        <Form.Item name="issueLeadDays" label={t("提前出账天数")} rules={required}><InputNumber min={0} max={366} precision={0} /></Form.Item>
        <Form.Item name="dueLeadDays" label={t("提前应付天数")} dependencies={["issueLeadDays"]} rules={[...required, { validator: async (_, value?: number) => {
          if (value != null && value > form.getFieldValue("issueLeadDays")) throw new Error(t("出账不能晚于约定应付时点"));
        } }]}><InputNumber min={0} max={366} precision={0} /></Form.Item>
        <Form.Item name="liability" label={t("责任约定")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={2000} autoSize={{ minRows: 2 }} /></Form.Item>
        <Form.Item name="termination" label={t("终止约定")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={2000} autoSize={{ minRows: 2 }} /></Form.Item>
        <ActionButton label={t("试算周期")} variant="secondary" pending={reading} disabled={locked} onAction={readPreview} />
        <SaveButton label={t("保存协议草稿")} form={saveForm} onSave={editor.submit} onActionError={editor.onActionError}
          pending={editor.busy} disabled={!preview || expired || reading || locked || operation.blocked} />
      </Form>
    </ListSection>
    {expired && <Alert type="warning" title={t("已到起租时间或报价已过期，请重新报价。")}/>}
    {preview && <CyclePlan plan={preview} />}
  </RecordDetailStack>;
}
