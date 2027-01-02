/** 所有动作从当前协议及原票据生成。付款只登记原凭证，整单与分行余额均由原业务裁定。 */
import { useMemo } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Button, Checkbox, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { partnerCommand, type PartnerAccount, type PartnerAgreement, type PartnerHandover, type PartnerPreview,
  type PartnerReceipt, type PartnerSettlement, type PartnerTerms } from "@rental-os/rental-core";
import { useOrderEditor } from "../orders/useOrderEditor";
import { PartnerAmount, PartnerDraft, PartnerInstant, PartnerTermsFacts, type PartnerDirectory } from "./PartnerTerms";
import { partnerActions } from "./partner-messages";
import { PartnerReplacement } from "./PartnerReplacement";
import { PartnerOwnership, ownershipPayload, type OwnershipFields } from "./PartnerOwnership";
import type { PartnerReceiptResult, PartnerWork } from "./usePartnerOperation";

type Payment = PartnerSettlement["payments"][number];
type Line = PartnerSettlement["lines"][number];
export type PartnerEdit = { action: "draft" | "activate" | "extend" | "receive" | "terminate" | "account" }
  | { action: "inspect"; receipt: PartnerReceipt }
  | { action: "return"; handover: PartnerHandover }
  | { action: "reenter"; handover: PartnerHandover; receipt: PartnerReceipt }
  | { action: "recall"; receipt?: PartnerReceipt }
  | { action: "reconcile"; preview: PartnerPreview }
  | { action: "submit" | "confirm"; bill: PartnerSettlement }
  | { action: "dispute" | "resolve"; bill: PartnerSettlement; line: Line }
  | { action: "pay"; bill: PartnerSettlement; account: PartnerAccount }
  | { action: "reverse_payment"; bill: PartnerSettlement; account: PartnerAccount; payment: Payment };
export type BeginPartnerEdit = (edit: PartnerEdit) => void;
type Flag = "yes" | "no";
type Fields = Partial<Omit<PartnerTerms, "rentalAuthorized" | "fee" | "splitDisputed">> & OwnershipFields & {
  confirmed: boolean; reason: string; evidenceReference: string; rateConfirmed?: boolean;
  rentalAuthorized?: Flag; earlyReturnRelief?: Flag; splitDisputed?: Flag; dailyUnitFee?: number; rateBps?: number;
  deduction?: PartnerTerms["fee"]["deduction"]; counterpartyConfirmation?: string; targetKind?: string; targetId?: string;
  revision?: number; receivedAt?: string; inspectedAt?: string; quantity?: number; claimIds?: string[]; condition?: string;
  replacementMode?: "new" | "same" | "other"; priorAgreementId?: string; replacement?: string;
  effectiveAt?: string; notifiedAt?: string; attachmentReferences?: string[];
  assetNo?: string; serialNo?: string;
  beneficiary?: string; accountReference?: string; accountLastFour?: string; verifiedAt?: string; reference?: string; channel?: string;
  occurredAt?: string; amount?: number; portions?: Record<string, number | null>;
};
const flag = (v?: Flag) => v === "yes" ? true : v === "no" ? false : undefined;
function draftValues(terms: PartnerAgreement["terms"]): Fields | undefined {
  const { fee, rentalAuthorized, splitDisputed, ...base } = terms;
  if (!fee) return;
  return { ...base, reason: "", evidenceReference: "", confirmed: false, deduction: fee.deduction,
    splitDisputed: splitDisputed ? "yes" : "no", rentalAuthorized: rentalAuthorized ? "yes" : "no",
    ...(fee.mode === "share" ? { rateBps: fee.rateBps } : { dailyUnitFee: fee.dailyUnitFee, earlyReturnRelief: fee.earlyReturnRelief ? "yes" : "no" }) };
}
function payload(edit: PartnerEdit, fields: Fields) {
  switch (edit.action) {
    case "draft": {
      const { operatorId, ownerName, agreementNo, qualification, qualifiedUntil, itemGroupId, locationId, returnLocationIds,
        source, plannedQuantity, expectedAt, startAt, endAt, modes, outboundMinutes, recoveryMinutes, turnaroundMinutes,
        liability, maintenance, insurance, recallTerms, currency, deduction } = fields;
      return { terms: { operatorId, ownerName, agreementNo, qualification, qualifiedUntil, itemGroupId, locationId, returnLocationIds,
        source, plannedQuantity, expectedAt, startAt, endAt, modes, outboundMinutes, recoveryMinutes, turnaroundMinutes,
        liability, maintenance, insurance, recallTerms, currency, purpose: "rental", exitTypes: fields.exitTypes ?? [],
        rentalAuthorized: flag(fields.rentalAuthorized), splitDisputed: flag(fields.splitDisputed), fee: source === "entrusted"
          ? { mode: "share", rateBps: fields.rateBps, deduction }
          : { mode: "fixed", dayBasis: "started_business_day", dailyUnitFee: fields.dailyUnitFee,
            earlyReturnRelief: flag(fields.earlyReturnRelief), deduction } } };
    }
    case "activate": return { rateConfirmed: fields.rateConfirmed, counterpartyConfirmation: fields.counterpartyConfirmation };
    case "extend": return { endAt: fields.endAt, qualifiedUntil: fields.qualifiedUntil, qualification: fields.qualification,
      counterpartyConfirmation: fields.counterpartyConfirmation };
    case "receive": {
      // 选中的是原件当时的修订。缺少选择时让合同校验拒绝，避免替换静默变成新增。
      const [version, receipt] = fields.replacement?.split(":") ?? [];
      return { target: { kind: fields.targetKind, id: fields.targetId?.trim(), revision: fields.revision },
        receivedAt: fields.receivedAt, quantity: fields.quantity, claimIds: fields.claimIds, condition: fields.condition,
        replacesReceiptId: fields.replacementMode === "new" ? null : receipt,
        ...(fields.replacementMode === "other" && { replacesAgreement: { id: fields.priorAgreementId, revision: Number(version) } }) };
    }
    case "inspect": return { receiptId: edit.receipt.id, inspectedAt: fields.inspectedAt };
    case "reenter": return { receiptId: edit.receipt.id, returnExitId: edit.handover.exitId, exitRevision: edit.handover.exitRevision,
      assetNo: fields.assetNo?.trim(), serialNo: fields.serialNo?.trim() };
    case "recall": return { receiptId: edit.receipt?.id ?? null, effectiveAt: fields.effectiveAt, notifiedAt: fields.notifiedAt };
    case "return": return { receiptId: edit.handover.receiptId, exitId: edit.handover.exitId, exitRevision: edit.handover.exitRevision,
      quantity: edit.handover.quantity, condition: fields.condition, attachmentReferences: fields.attachmentReferences ?? [] };
    case "terminate": return { effectiveAt: fields.effectiveAt };
    case "account": return { beneficiary: fields.beneficiary, accountReference: fields.accountReference?.trim(),
      accountLastFour: fields.accountLastFour?.trim(), verifiedAt: fields.verifiedAt };
    case "reconcile": return { month: edit.preview.month, previewToken: edit.preview.previewToken };
    case "submit": case "confirm": return { settlementId: edit.bill.id };
    case "dispute": case "resolve": return { settlementId: edit.bill.id, lineId: edit.line.id };
    case "pay": case "reverse_payment": {
      const allocations = Object.entries(fields.portions ?? {}).flatMap(([lineId, amount]) => amount == null ? [] : [{ lineId, amount }]);
      return { settlementId: edit.bill.id, amount: fields.amount, currency: edit.bill.currency, occurredAt: fields.occurredAt,
        reference: fields.reference, ...(allocations.length ? { allocations } : {}), ...(edit.action === "pay"
          ? { beneficiary: edit.account.beneficiary, accountRevision: edit.account.revision, channel: fields.channel }
          : { paymentId: edit.payment.id }) };
    }
  }
}
const required = [{ required: true }], text = [{ required: true, whitespace: true }];
function PaymentFields({ edit }: { edit: Extract<PartnerEdit, { account: PartnerAccount }> }) {
  const { t } = useLocale();
  const { bill, account } = edit;
  const rows = bill.lines.filter(line => edit.action === "pay" ? line.confirmed && !line.disputed && line.difference !== null && line.difference > 0
    : edit.payment.allocations.some(item => item.lineId === line.id));
  return <>
    <Alert type="warning" title={t("仅登记已在线下办理的真实凭证。")} description={t("多行部分办理须按真实凭证分行填写金额。")} />
    <RecordFacts items={[
      { key: "beneficiary", label: t("收款主体"), value: account.beneficiary },
      { key: "account", label: t("原核验版本"), value: [account.revision, account.accountReference, "•••• " + account.accountLastFour].join(" · ") },
      { key: "outstanding", label: t("待支付或追回"), value: <PartnerAmount value={bill.outstanding} currency={bill.currency} /> },
      ...(edit.action === "reverse_payment" ? [{ key: "original", label: t("原付款凭证"), value: <>{edit.payment.reference} · {edit.payment.occurredAt} · <PartnerAmount value={edit.payment.amount} currency={bill.currency} /></>, wide: true }] : [])
    ]} />
    <PartnerInstant name="occurredAt" label="付款或冲回时点" zone={bill.zone} />
    <Form.Item name="reference" label={t("交易流水号")} rules={text}><Input maxLength={200} /></Form.Item>
    {edit.action === "pay" && <Form.Item name="channel" label={t("实际付款渠道")} rules={text}><Input maxLength={100} /></Form.Item>}
    <Form.Item name="amount" label={t("本次凭证金额") + " · " + bill.currency} rules={required}><InputNumber min={0.01} max={1000000000} precision={2} /></Form.Item>
    {rows.map(row => <Form.Item key={row.id} name={["portions", row.id]} label={t("凭证分行金额") + " · " + row.target.id + " · " + row.id}>
      <InputNumber min={0.01} max={1000000000} precision={2} />
    </Form.Item>)}
  </>;
}
function ActionFields({ edit, view, zone, work }: { edit: PartnerEdit; view: PartnerAgreement; zone?: string; work: PartnerWork }) {
  const { t } = useLocale();
  const { action } = edit;
  const site = "bill" in edit ? edit.bill.zone : zone;
  const accepted = [{ validator: async (_: unknown, value: boolean) => { if (value !== true) throw new Error(t("请确认本次办理")); } }];
  return <>
    {action === "activate" && <PartnerTermsFacts terms={view.terms} />}
    {(action === "activate" || action === "extend") && <Form.Item name="counterpartyConfirmation" label={t("双方确认依据")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>}
    {action === "activate" && <Form.Item name="rateConfirmed" valuePropName="checked" rules={accepted}><Checkbox>{t("已逐项核对双方确认依据及原费用条款")}</Checkbox></Form.Item>}
    {action === "extend" && <>
      <PartnerInstant name="endAt" label="新截止时点" zone={site} /><PartnerInstant name="qualifiedUntil" label="资质截止" zone={site} />
      <Form.Item name="qualification" label={t("有效资质依据")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
    </>}
    {action === "receive" && <>
      <Form.Item name="targetKind" label={t("经营对象")} rules={required}><Select options={[{ value: "asset", label: t("单件") }, { value: "lot", label: t("经营批次") }]} /></Form.Item>
      <Form.Item name="targetId" label={t("对象编号")} rules={text}><Input maxLength={191} /></Form.Item>
      <Form.Item name="revision" label={t("原档案修订")} rules={required}><InputNumber min={1} precision={0} /></Form.Item>
      <Form.Item name="quantity" label={t("本次接收")} rules={required}><InputNumber min={1} precision={0} max={10000000} /></Form.Item>
      <Form.Item name="claimIds" label={t("原接收份额编号")} rules={required}><Select mode="tags" maxCount={30} placeholder={t("逐项输入后按回车确认")} /></Form.Item>
      <PartnerInstant name="receivedAt" label="实际到货时点" zone={site} />
      <Form.Item name="condition" label={t("到货状态")} rules={required}><Select options={[
        { value: "accepted", label: t("到货已验收") }, { value: "damaged", label: t("损坏到货，待验收") }
      ]} /></Form.Item>
      <PartnerReplacement view={view} work={work} />
    </>}
    {action === "inspect" && <PartnerInstant name="inspectedAt" label="验收发生时点" zone={site} />}
    {action === "reenter" && <>
      <Alert type="info" title={t("仅限合作方已签收后重新到店的同一件设备。新档案先停用，核定新取得凭证和权属后再启用。")}
        description={[edit.handover.handedOverAt, edit.handover.exitId].join(" · ")} />
      <Form.Item name="serialNo" label={t("核对原件序列号")} rules={text}><Input maxLength={191} /></Form.Item>
      <Form.Item name="assetNo" label={t("新资产编号")} rules={text}><Input maxLength={191} /></Form.Item>
    </>}
    {action === "recall" && <><p>{edit.receipt?.id ?? t("整份协议")}</p>
      <PartnerInstant name="notifiedAt" label="召回通知时点" zone={site} /><PartnerInstant name="effectiveAt" label="召回生效时点" zone={site} /></>}
    {action === "return" && <>
      <Alert type="info" title={t("合作方实际签收后，沿本笔退出记录核定。")}
        description={[edit.handover.receiptId, edit.handover.exitId, t("修订"), edit.handover.exitRevision,
          t("实际交接数量"), edit.handover.quantity, edit.handover.locationId, edit.handover.handedOverAt].join(" · ")} />
      <Form.Item name="condition" label={t("实物状态与差异")} rules={text}><Input.TextArea maxLength={500} /></Form.Item>
      <Form.Item name="attachmentReferences" label={t("签收附件引用")}><Select mode="tags" maxCount={30} placeholder={t("逐项输入后按回车确认")} /></Form.Item>
    </>}
    {action === "terminate" && <PartnerInstant name="effectiveAt" label="终止生效时间" zone={site} />}
    {(action === "return" || action === "terminate") && <PartnerOwnership view={view} work={work} zone={site}
      signing={action === "return" ? edit.handover : undefined} />}
    {action === "account" && <>
      <Form.Item name="beneficiary" label={t("收款主体")} rules={text}><Input maxLength={200} /></Form.Item>
      <Form.Item name="accountReference" label={t("账户引用")} rules={text}><Input maxLength={191} /></Form.Item>
      <Form.Item name="accountLastFour" label={t("账户尾四位")} rules={[{ required: true, pattern: /^[0-9]{4}$/ }]}><Input maxLength={4} /></Form.Item>
      <PartnerInstant name="verifiedAt" label="账户核验时点" zone={site} />
    </>}
    {action === "reconcile" && <Alert type="info" title={t("本次对账将替代同月未确认版，已确认版保留原件。")}
      description={<>{edit.preview.month} · <PartnerAmount value={edit.preview.difference} currency={edit.preview.currency} /></>} />}
    {"bill" in edit && <RecordFacts items={[
      { key: "bill", label: t("原对账单"), value: [edit.bill.month, edit.bill.id].join(" · "), wide: true },
      ...("line" in edit ? [{ key: "line", label: t("原接收编号"), value: edit.line.receiptId + " · " + edit.line.target.id, wide: true }] : []),
      { key: "amount", label: t("本次应付差额"), value: <PartnerAmount currency={edit.bill.currency} value={"line" in edit ? edit.line.difference : edit.bill.difference} /> }
    ]} />}
    {action === "confirm" && <Alert type="warning" title={t("争议行按原协议处理，缺少依据的行需先核实。")} />}
    {(action === "pay" || action === "reverse_payment") && <PaymentFields edit={edit} />}
  </>;
}
export function PartnerEditor({ work, directory, edit, view, onClose, complete }: {
  work: PartnerWork; directory: PartnerDirectory; edit: PartnerEdit; view?: PartnerAgreement;
  onClose(): void; complete(receipt: PartnerReceiptResult): Promise<void>;
}) {
  const { t } = useLocale(), { modal, message } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const { action } = edit;
  const locked = work.disabled || !work.allowed(action) || !view && action !== "draft";
  const editor = useOrderEditor({ form, identity: JSON.stringify([work.context.catalog.scopeKey, view?.id, view?.revision, action]), disabled: locked,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async values => {
      if (locked || !editor.isCurrent() || !values.confirmed) throw new Error(t("请确认本次办理"));
      const result = partnerCommand.safeParse({ action, operationId: crypto.randomUUID(), expectedRevision: view?.revision ?? 0,
        reason: values.reason, confirmed: values.confirmed, evidenceReference: values.evidenceReference, ...payload(edit, values),
        ...(view && (action === "return" || action === "terminate") && ownershipPayload(view, values)) });
      if (!result.success) throw new Error(t(action === "draft" && result.error.issues.some(item => item.path.length === 1)
        ? "请核对资质、授权期限和预计到货时间" : "请核对合作协议、原件修订和本次办理内容"));
      const receipt = await work.run({ id: view?.id ?? crypto.randomUUID(), input: result.data });
      editor.markClean();
      await complete(receipt);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => {
    if (editor.busy || work.busy) return;
    if (!editor.dirty || work.pending) return editor.dismiss(onClose);
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(onClose) });
  };
  const zone = directory.sites.find(item => item.id === view?.locationId)?.timezone;
  return <Drawer open title={t(partnerActions[action])} size={620} onClose={dismiss} footer={<>
    <Button onClick={dismiss} disabled={editor.busy || work.busy}>{t("关闭")}</Button>
    <SaveButton form={saveForm} pending={editor.busy} disabled={locked} label={t(partnerActions[action])} onSave={editor.submit} onActionError={editor.onActionError} />
  </>}>
    <UnsavedChangesGuard dirty={editor.dirty && !work.pending} busy={editor.busy} />
    {work.pending && !work.busy && <Alert type="warning" title={t("原操作待核，先核对原收据。")}
      description={[work.pending.id, work.pending.operationId].join(" · ")} />}
    {view && <RecordFacts items={[
      { key: "agreement", label: t("合作协议号"), value: view.agreementNo + " · " + t("修订") + " " + view.revision },
      { key: "owner", label: t("所有权人"), value: view.ownerName },
      { key: "party", label: t("合作主体"), value: view.partnerName },
      { key: "location", label: t("接收地点"), value: view.locationId },
      ...("receipt" in edit && edit.receipt ? [{ key: "receipt", label: t("原接收编号"), value: edit.receipt.id + " · " + edit.receipt.target.id }] : [])
    ]} />}
    <Form form={form} layout="vertical" disabled={locked || editor.busy} {...editor.formProps}
      initialValues={action === "draft" && view ? draftValues(view.terms) : undefined}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!Object.hasOwn(changed, "confirmed")) form.setFieldValue("confirmed", false);
        if (action === "receive") {
          if (Object.hasOwn(changed, "replacementMode")) form.setFieldValue("priorAgreementId", undefined);
          if (["replacementMode", "priorAgreementId", "targetKind", "quantity", "receivedAt"].some(name => Object.hasOwn(changed, name)))
            form.setFieldValue("replacement", undefined);
        }
        if (Object.hasOwn(changed, "source")) form.setFieldsValue({ rateBps: undefined, dailyUnitFee: undefined, earlyReturnRelief: undefined, deduction: undefined });
        if (Object.hasOwn(changed, "locationId")) form.setFieldsValue({ startAt: undefined, endAt: undefined, qualifiedUntil: undefined, expectedAt: undefined });
      }}>
      {action === "draft" ? <PartnerDraft directory={directory} original={view?.terms} /> : view && <ActionFields edit={edit} view={view} zone={zone} work={work} />}
      <Form.Item name="evidenceReference" label={t("本次操作凭证")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="reason" label={t("办理原因")} rules={text}><Input.TextArea maxLength={500} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对原协议、业务凭证及本次登记内容")}</Checkbox>
      </Form.Item>
    </Form>
  </Drawer>;
}
