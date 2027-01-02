/** 所有跟进均锁定打开时的原件版本。补录时间只服务于案情核实。 */
import { useMemo } from "react";
import type { Dayjs } from "dayjs";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, DatePicker, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { InspectionClaimAction, InspectionClaimCase, InspectionClaimCommand, InspectionClaimItem,
  InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { claimActions, incidents } from "./claim-messages";
import type { useInspectionClaims } from "./useInspectionClaims";
import { useOrderEditor } from "./useOrderEditor";

export type ClaimEdit = { action: InspectionClaimAction; view: InspectionClaimsView; target?: InspectionClaimCase };
type Fields = { source?: string; incident?: InspectionClaimCase["incident"]; reason: string; verified?: boolean;
  at?: Dayjs; basis?: string; resolution?: string; outstanding?: string; confirmed: boolean };
const ref = (item: InspectionClaimItem) => JSON.stringify([item.inspectionId, item.exceptionIndex]);

export function InspectionClaimEditor({ operation, edit, onClose }: { operation: ReturnType<typeof useInspectionClaims>;
  edit: ClaimEdit; onClose(): void }) {
  const { t } = useLocale(), { message, modal } = App.useApp();
  const { action, view, target } = edit;
  const [form] = Form.useForm<Fields>();
  const verify = Form.useWatch("verified", form);
  const chosen = Form.useWatch("source", form);
  const available = view.items.filter(row => !row.caseId);
  const selected = available.find(row => ref(row) === chosen);
  const linked = target ? view.items.filter(row => row.caseId === target.id) : [];
  const disabled = !operation.canWrite || operation.view !== view;
  const editor = useOrderEditor({ form, disabled, identity: JSON.stringify([view.orderId, view.sourceVersion, target?.id, target?.revision, action]),
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对原异常和办理依据")),
    onSave: async values => {
      const reason = values.reason?.trim();
      if (!reason || !values.confirmed || operation.view !== view) throw new Error(t("请核对原异常和办理依据"));
      const common = { reason, operationId: crypto.randomUUID(), expectedRevision: target?.revision ?? 0,
        confirmed: true as const, sourceVersion: view.sourceVersion };
      const item = available.find(row => ref(row) === values.source);
      const source = () => {
        if (!item) throw new Error(t("请核对原异常和办理依据"));
        return { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex };
      };
      const timing = () => {
        const basis = values.basis?.trim();
        if (!basis || !values.at?.isValid()) throw new Error(t("请核对原异常和办理依据"));
        const at = values.at.valueOf();
        if ([...linked, ...(item ? [item] : [])].some(row => at > Date.parse(row.discoveredAt)
          || row.incidentNotBefore && at < Date.parse(row.incidentNotBefore)))
          throw new Error(t("本次发生时间须在相关实物交付后且不晚于各项发现时间。"));
        return { occurredAt: values.at.toISOString(), basis };
      };
      let command: InspectionClaimCommand;
      switch (action) {
        case "register":
          if (!values.incident) throw new Error(t("请核对原异常和办理依据"));
          command = { ...common, action, expectedRevision: 0, source: source(), incident: values.incident, timing: values.verified ? timing() : null };
          break;
        case "link": command = { ...common, action, source: source() }; break;
        case "verify_time": command = { ...common, action, timing: timing() }; break;
        case "close":
          if (!values.resolution?.trim() || !values.outstanding?.trim()) throw new Error(t("请核对原异常和办理依据"));
          command = { ...common, action, resolution: values.resolution.trim(), outstanding: values.outstanding.trim() };
          break;
        default: command = { ...common, action };
      }
      const result = await operation.run({ caseId: target?.id ?? null, command });
      onClose();
      return result;
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return onClose();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  });
  const required = [{ required: true, whitespace: true, max: 1000 }];
  return <Drawer open destroyOnHidden title={t(claimActions[action])} onClose={dismiss} footer={
    <SaveButton label={t(claimActions[action])} form={saveForm} onSave={editor.submit} pending={editor.busy} disabled={disabled} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "order", label: t("原订单"), value: view.orderNo },
      ...(target ? [{ key: "case", label: t("案件修订"), value: target.id + " · " + target.revision }] : []),
      ...[...linked, ...(selected ? [selected] : [])].map(row => ({ key: ref(row), label: t("原异常"), wide: true,
        value: row.code + " · " + row.description + " · " + row.inspectionId + " / " + row.exceptionIndex }))
    ]} />
    <Alert type="info" title={t("登记只追加案件记录。责任、免赔、客户回应和费用仍沿原检查办理。")} />
    <Form name="rental-claim" form={form} layout="vertical" disabled={disabled} {...editor.formProps}>
      {(action === "register" || action === "link") && <Form.Item name="source" label={t("未归案异常")} rules={[{ required: true }]}>
        <Select options={available.map(row => ({ value: ref(row), label: row.description + " · " + row.inspectionId + " / " + row.exceptionIndex }))} />
      </Form.Item>}
      {action === "register" && <>
        <Form.Item name="incident" label={t("事件类别")} rules={[{ required: true }]}>
          <Select options={Object.entries(incidents).map(([value, label]) => ({ value, label: t(label) }))} />
        </Form.Item>
        <Form.Item name="verified" valuePropName="checked"><Checkbox>{t("按原件核实发生时间")}</Checkbox></Form.Item>
      </>}
      {(action === "verify_time" || action === "register" && verify) && <>
        <Alert type="info" title={t("本次核实不改写原责任或免赔结果。")} />
        <Form.Item name="at" label={t("发生时间（设备时区）")} rules={[{ required: true }]}><DatePicker showTime format="YYYY-MM-DD HH:mm:ss" /></Form.Item>
        <Form.Item name="basis" label={t("发生时间依据")} rules={required}><Input.TextArea maxLength={1000} /></Form.Item>
      </>}
      {action === "close" && <>
        <Form.Item name="resolution" label={t("处理结论")} rules={required}><Input.TextArea maxLength={1000} /></Form.Item>
        <Form.Item name="outstanding" label={t("未清事项与后续责任")} rules={required}><Input.TextArea maxLength={1000} /></Form.Item>
      </>}
      <Form.Item name="reason" label={t("归案依据")} rules={required}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认本次办理"));
      } }]}><Checkbox>{t("已核对原检查、损失项目及本次登记内容")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
