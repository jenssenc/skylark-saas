/** 提交前再核表单和原件。失败待核时保留同一操作号，原收据由页面读取。 */
import { useMemo, useState, type ReactNode } from "react";
import type { FormInstance } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Button, Checkbox, Drawer, Form, Input, SaveButton } from "@rental-os/platform-admin/ui";
import { dispatchCommand } from "@rental-os/rental-core";
import { useOrderEditor } from "../orders/useOrderEditor";
import type { DispatchWork, DispatchWrite, VerifiedDispatch } from "./useDispatch";

export type DispatchEditorProps = {
  work: DispatchWork; locationId: string; zone: string; close(): void; complete(result: VerifiedDispatch): void;
};
export type DispatchFields = Record<string, unknown>;
class DispatchRejection extends Error {}

export function DispatchEditor({ work, locationId, close, complete, title, form, identity, initial, action, revision,
  children, payload, canSave = true, reading = false, onChange, onRejected }: DispatchEditorProps & {
  title: string; form: FormInstance<DispatchFields>; identity: string; initial?: object;
  action: DispatchWrite["action"]; revision: number; children: ReactNode;
  payload(): object; canSave?: boolean; reading?: boolean; onChange?(keys: DispatchFields): void; onRejected?(): void;
}) {
  const { t } = useLocale(), { message, modal } = App.useApp();
  const [rejection, setRejection] = useState<Extract<VerifiedDispatch, { status: "rejected" }>>();
  const locked = !!work.pending || work.blocked || work.busy || !work.allowed(action);
  const editor = useOrderEditor({ form, identity, disabled: locked || reading, onError: error => {
    if (error instanceof DispatchRejection) return;
    void message.error(error instanceof Error ? t(error.message) : t("请核对调度内容与修订"));
  }, onSave: async values => {
    if (locked || reading || !canSave || !values.confirmed || !editor.isCurrent()) throw new Error(t("请确认本次办理"));
    const before = formSnapshotFingerprint(form.getFieldsValue(true));
    const result = dispatchCommand.safeParse({ ...payload(), action, expectedRevision: revision,
      reason: values.reason, confirmed: values.confirmed, operationId: crypto.randomUUID() });
    if (!result.success || result.data.action !== action) throw new Error(t("请核对调度内容与修订"));
    setRejection(undefined);
    const receipt = await work.run({ command: result.data, locationId, assertCurrent: () => {
      if (!editor.isCurrent() || before !== formSnapshotFingerprint(form.getFieldsValue(true)))
        throw new Error(t("调度范围已变化，请重新读取"));
    } });
    if (!editor.isCurrent()) return;
    if (receipt.status === "rejected") {
      form.setFieldValue("confirmed", false);
      onRejected?.();
      setRejection(receipt);
      // 原收据明确拒绝时保留表单，避免保存按钮将这一版标为成功。
      throw new DispatchRejection(receipt.message);
    }
    editor.markClean();
    complete(receipt);
  } });
  const save = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => {
    if (editor.busy || reading || work.busy) return;
    if (!editor.dirty || work.pending) return editor.dismiss(close);
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  };
  return <Drawer open title={t(title)} size={820} onClose={dismiss} footer={<>
    <Button onClick={dismiss} disabled={reading || editor.busy || work.busy}>{t("关闭")}</Button>
    <SaveButton form={save} disabled={locked || reading || !canSave} pending={editor.busy} onSave={editor.submit}
      label={t(title)} onActionError={editor.onActionError} />
  </>}>
    <UnsavedChangesGuard dirty={editor.dirty && !work.pending} busy={reading || editor.busy} />
    {work.pending && !work.busy && <Alert type="warning" title={t("请关闭编辑并按原操作号核对结果")}
      description={work.pending.locationId === locationId && work.allowed(work.pending.action) ? work.pending.operationId : undefined} />}
    <Form form={form} layout="vertical" initialValues={initial} disabled={locked || reading || editor.busy} {...editor.formProps}
      onValuesChange={(changed, all) => {
        editor.formProps.onValuesChange?.(changed, all);
        if (!Object.hasOwn(changed, "confirmed")) form.setFieldValue("confirmed", false);
        onChange?.(changed);
      }}>
      {children}
      {rejection && (!work.pending || work.pending.operationId === rejection.operationId) && <Alert type="warning" title={t("本次调度未通过")}
        description={[t(rejection.message), t("原操作号") + " " + rejection.operationId,
          rejection.referenceCleanupPending && t("原结果已核实，本机提交定位尚未清理。请保留原操作号并继续核对原结果。")]
          .filter(Boolean).join(" · ")} />}
      <Form.Item label={t("办理原因")} name="reason" rules={[{ required: true, whitespace: true }]}><Input maxLength={500} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认本次办理"));
      } }]}><Checkbox disabled={!canSave || locked || reading || editor.busy}>{t("已核对原件、时间和本次办理内容")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
