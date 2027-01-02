/** 报案、补件和重开逐件核对原图及对外授权，由服务端向原保险人发送所选原件。
 * 核款独立核验保险人原交易身份。
 */
import { useMemo } from "react";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import {
  Alert, App, Checkbox, Drawer, Form, Input, ListSection, RecordDetailStack, RecordFacts, SaveButton, Select, Table, useCompactList
} from "@rental-os/platform-admin/ui";
import type { ClaimSubmission, InsuranceClaimDetail } from "@rental-os/rental-core/clients/staff";
import { InsuranceClaimPaymentFacts, type InsuranceCasePayment } from "./InsuranceClaimCaseFacts";
import { insuranceCaseActions } from "./insurance-claim-case-messages";
import { useOrderEditor } from "./useOrderEditor";
import type { InsuranceClaimCaseWork } from "./useInsuranceClaimCase";

export type InsuranceCaseEdit = { view: InsuranceClaimDetail } & (
  { action: ClaimSubmission["action"] } | { action: "verify_payment"; payment: InsuranceCasePayment }
);
type Fields = { materials?: string[]; permissionReference?: string; reason: string; confirmed: boolean };

function resolveMaterials(ids: string[], available: InsuranceClaimDetail["materials"]) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) return null;
  const selected: InsuranceClaimDetail["materials"] = [];
  for (const id of ids) {
    const matches = available.filter(row => row.materialId === id);
    if (matches.length !== 1) return null;
    selected.push(matches[0]);
  }
  return selected;
}

export function InsuranceClaimCaseEditor({ edit, work, close }: {
  edit: InsuranceCaseEdit;
  work: InsuranceClaimCaseWork;
  close(): void;
}) {
  const { view, action } = edit;
  const { t } = work;
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const { compact, toggle } = useCompactList();
  const selectedIds: string[] = Form.useWatch("materials", form) ?? [];
  const resolvedMaterials = resolveMaterials(selectedIds, view.materials);
  const selectedMaterials = resolvedMaterials ?? [];
  const selectionConflict = resolvedMaterials === null;
  const missingRequirement = action === "supplement" && !view.decision?.requirementId;
  const unavailable = !work.canWrite || !work.allowed(action, view) || missingRequirement
    || edit.action !== "verify_payment" && (!view.recipient || !view.materials.length || selectionConflict)
    || edit.action === "verify_payment" && !work.canVerifyPayment(view, edit.payment);
  const editor = useOrderEditor({
    form,
    identity: JSON.stringify([view.orderId, view.caseId, view.insuranceId, view.revision, view.sourceVersion,
      action, edit.action === "verify_payment" ? edit.payment.transactionId : null]),
    disabled: work.busy || unavailable,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对本次办理内容。")),
    onSave: async values => {
      work.assertView(view);
      if (unavailable || values.confirmed !== true || form.getFieldValue("confirmed") !== true || !values.reason?.trim()) {
        throw new Error(t("请核对本次办理内容。"));
      }
      const common = {
        operationId: crypto.randomUUID(), expectedRevision: view.revision,
        sourceVersion: view.sourceVersion, confirmed: true as const, reason: values.reason.trim()
      };
      if (edit.action === "verify_payment") {
        const row = edit.payment;
        if (!view.payments.includes(row) || row.verifiedAt !== null) {
          throw new Error(t("原交易已变化，请重新读取后逐笔核对。"));
        }
        await work.execute({ original: view, command: { action: "verify", value: {
          ...common, requestId: row.requestId, transactionId: row.transactionId, transactionVersion: row.transactionVersion
        } } });
      } else {
        if (!view.recipient || !values.permissionReference?.trim() || !values.materials?.length
          || values.materials.length > 50) {
          throw new Error(t("请核对原可用材料、接收方及对外授权。"));
        }
        const originals = resolveMaterials(values.materials, view.materials);
        if (!originals) throw new Error(t("所选材料与当前原件不一致，请重新读取后选择。"));
        const materials = originals.map(original => ({ materialId: original.materialId, contentHash: original.contentHash }));
        await work.execute({ original: view, command: { action: "submit", value: {
          ...common, action: edit.action, recipient: view.recipient.id, materials,
          permissionReference: values.permissionReference.trim(), requirementId: edit.action === "supplement" ? view.decision?.requirementId ?? null : null
        } } });
      }
      close();
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({
      title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"),
      onOk: () => editor.dismiss(close)
    });
  });
  return <Drawer open destroyOnHidden title={t(insuranceCaseActions[action])} onClose={dismiss}
    footer={<SaveButton label={t(insuranceCaseActions[action])} form={saveForm} pending={editor.busy}
      disabled={unavailable || work.busy} onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "case", label: t("案件编号"), value: view.caseId, wide: true },
        { key: "insurance", label: t("原保险记录编号"), value: view.insuranceId, wide: true },
        { key: "policy", label: t("原保单号"), value: view.policy?.policyNo ?? t("待核实"), wide: true },
        { key: "policyVersion", label: t("原保单版本"), value: view.policy?.policyVersion ?? t("待核实"), wide: true },
        { key: "revision", label: t("理赔修订"), value: view.revision },
        { key: "caseRevision", label: t("案件来源修订"), value: view.caseRevision },
        { key: "insuranceRevision", label: t("原保单修订"), value: view.insuranceRevision },
        { key: "sourceVersion", label: t("本次来源摘要"), value: view.sourceVersion, wide: true }
      ]} />
      {edit.action === "verify_payment" ? <InsuranceClaimPaymentFacts row={edit.payment} /> : <>
        <Alert type="warning" title={t("本次将向下列保险人发送所选材料原件（含原图），请核对用途及独立对外授权。")} />
        <RecordFacts items={[
          { key: "recipient", label: t("原接收方"), value: view.recipient
            ? view.recipient.name + " · " + view.recipient.id : t("待核实"), wide: true },
          { key: "purpose", label: t("本次发送用途"), value: t(insuranceCaseActions[action]), wide: true },
          { key: "requirement", label: t("原要求编号"), value: view.decision?.requirementId ?? "—", wide: true }
        ]} />
        {missingRequirement && <Alert type="warning" title={t("当前补件要求缺失，请重新读取原申请。")} />}
        {!view.materials.length && <Alert type="warning" title={t("当前未提供可用材料，请先沿原案件补件。")} />}
      </>}
      <Form form={form} layout="vertical" {...editor.formProps} preserve={false}
        disabled={editor.busy || work.busy || unavailable} onValuesChange={(changed, values) => {
          editor.formProps.onValuesChange?.(changed, values);
          if ("materials" in changed || "permissionReference" in changed || "reason" in changed)
            form.setFieldValue("confirmed", false);
        }}>
        {edit.action !== "verify_payment" && <>
          <Form.Item name="materials" label={t("选择本次对外材料")} rules={[{ required: true, type: "array", min: 1, max: 50 }]}>
            <Select mode="multiple" showSearch optionFilterProp="label" options={view.materials.map(row => ({
              value: row.materialId,
              label: row.source.inspectionId + " / " + row.source.exceptionIndex + " · " + row.materialId + " · " + row.contentHash
            }))} />
          </Form.Item>
          <Form.Item name="permissionReference" label={t("对外授权依据")} rules={[{ required: true, whitespace: true }]}>
            <Input.TextArea maxLength={1000} autoSize={{ minRows: 2, maxRows: 6 }} />
          </Form.Item>
          <ListSection title={t("本次发送材料清单")} extra={selectedMaterials.length > 0 ? toggle : undefined}>
            <p>{t("确认报案、补件或重开后，系统将按本次授权向上述保险人发送所选材料原件（含原图），用于本次理赔办理。请逐件核对清单及发送用途，结果未知只查原号。")}</p>
            {selectionConflict ? <Alert type="warning" title={t("所选材料与当前原件不一致，请重新读取后选择。")} />
              : selectedMaterials.length === 0 ? <p>{t("请至少选择一份原可用材料。")}</p>
                : <Table dataSource={selectedMaterials} rowKey="materialId" pagination={false} scroll={{ x: "max-content" }}
                  compactRow={compact ? row => <RecordFacts items={[
                    { key: "id", label: t("材料编号"), value: row.materialId, wide: true },
                    { key: "origin", label: t("原检查与异常序号"), value: row.source.inspectionId + " / " + row.source.exceptionIndex, wide: true },
                    { key: "hash", label: t("材料内容摘要"), value: row.contentHash, wide: true }
                  ]} /> : undefined} columns={[
                    { title: t("材料编号"), dataIndex: "materialId" },
                    { title: t("原检查与异常序号"), render: (_, row) => row.source.inspectionId + " / " + row.source.exceptionIndex },
                    { title: t("材料内容摘要"), dataIndex: "contentHash" }
                  ]} />}
          </ListSection>
        </>}
        <Form.Item name="reason" label={t("办理依据")} rules={[{ required: true, whitespace: true }]}>
          <Input.TextArea maxLength={1000} autoSize={{ minRows: 2, maxRows: 6 }} />
        </Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请确认本次办理"));
        } }]}><Checkbox>{t(edit.action === "verify_payment"
            ? "已核实该笔原交易的到账或追回，客户退款与押金另行核对"
            : "已核对原保单、逐件材料原件、接收方、用途及独立对外授权，确认本次发送所选原件（含原图）")}</Checkbox></Form.Item>
      </Form>
    </RecordDetailStack>
  </Drawer>;
}
