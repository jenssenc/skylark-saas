/** 原账登记仅给已核交易分配合同用途。失联沿原号恢复，不在客户端生成收付或修改客户责任。 */
import { useMemo, useState } from "react";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, App, Checkbox, Drawer, Form, Input, ListSection, RecordDetailStack,
  RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { claimFundLink, claimOperationId, type ClaimFundLink, type InsuranceClaimDetail, type InsuranceClaimFundLine,
  type InsuranceClaimFundLinks, type InsuranceClaimLossFunds } from "@rental-os/rental-core";
import { sumMoney } from "@rental-os/rental-core/money";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { insuranceCaseBeneficiaries, insuranceFundDirectionText, insuranceFundInstruments, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import type { InsuranceClaimCaseWork } from "./useInsuranceClaimCase";
import { useOrderEditor } from "./useOrderEditor";
import { claimFundReturnAllows, claimFundReturnSource } from "./claim-fund-return";

export type FundEdit = { view: InsuranceClaimDetail; line: InsuranceClaimFundLine; prior: InsuranceClaimFundLinks["links"][number] | null };
type Purpose = ClaimFundLink["allocations"][number]["purpose"];
type Parts = Partial<Record<Purpose, number | null>>;
type Fields = { portions?: Parts[]; unrelatedAmount: number; contractReference: string; reason: string; confirmed: boolean };
const purposes: Purpose[] = ["same_loss", "independent_cost"];
const purposeLabels: Record<Purpose, string> = { same_loss: "同一损失赔偿", independent_cost: "独立费用" };
const money = claimFundLink.shape.unrelatedAmount;
const lossName = (row: ClaimFundLink["allocations"][number]["source"]) => row.inspectionId + " / " + row.exceptionIndex;

export function InsuranceFundLookup({ work, view, disabled }: { work: InsuranceClaimCaseWork; view: InsuranceClaimDetail; disabled: boolean }) {
  const { t } = work;
  const [operation, setOperation] = useState("");
  const [read, setRead] = useState<{ view: InsuranceClaimDetail; operation: string }>();
  const current = read?.view === view && read.operation === operation ? read : undefined;
  return <ListSection title={t("核对分款收据")}>
    <RecordDetailStack>
      <Input aria-label={t("分款原操作号")} placeholder={t("分款原操作号")} value={operation} disabled={disabled}
        onChange={event => { setOperation(event.target.value.trim()); setRead(undefined); }} />
      <ActionButton variant="secondary" label={t("核对分款收据")} disabled={disabled || !claimOperationId.safeParse(operation).success}
        onAction={async () => {
          setRead(undefined);
          const result = await work.lookupLink(view, operation);
          if (!result) { work.assertView(view); setRead({ view, operation }); }
        }} />
      {current && <Alert type="warning" title={t("分款结果待核，请保留原号查询。")} description={current.operation} />}
    </RecordDetailStack>
  </ListSection>;
}

export function InsuranceFundEditor({ work, edit, close }: { work: InsuranceClaimCaseWork; edit: FundEdit; close(): void }) {
  const { view, line, prior } = edit, sources = view.reconciliation!.sources!;
  return <ClaimFundEditor orderId={view.orderId} caseId={view.caseId} line={line} prior={prior} close={close}
    policyReference={view.policy?.policyNo ?? view.insuranceId} identity={view.insuranceId}
    sourceVersion={sources.sourceVersion} linkRevision={sources.linkRevision!} losses={sources.losses!} lines={sources.allocations ?? []}
    correctionRequired={sources.correctionRequired} busy={work.busy}
    disabled={!work.canWrite || !work.canLink(view, line)} assertCurrent={() => work.assertView(view)}
    save={async value => {
      const result = await work.execute({ original: view, command: { action: "link_funds", value } });
      if (result.status === "rejected") throw new Error(work.t(result.message));
    }} />;
}

/** 只共享原款用途表单；保险和普通案件分别校验其真实来源、权限及原收据。 */
export function ClaimFundEditor({ orderId, caseId, policyReference, identity, line, lines, prior, sourceVersion, linkRevision,
  correctionRequired, losses, busy, disabled: restricted, assertCurrent, save, close }: {
  orderId: string; caseId: string; policyReference?: string; identity: string; line: InsuranceClaimFundLine; lines: InsuranceClaimFundLine[];
  prior: InsuranceClaimFundLinks["links"][number] | null; sourceVersion: string; linkRevision: number;
  correctionRequired?: boolean; losses: InsuranceClaimLossFunds[]; busy: boolean; disabled: boolean;
  assertCurrent(): void; save(value: ClaimFundLink): Promise<unknown>; close(): void;
}) {
  const { t } = useInsuranceClaimCaseText();
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const portions = Form.useWatch("portions", form), unrelated = Form.useWatch("unrelatedAmount", form);
  const ref = line.reference, id = ref.kind === "insurance_transaction" ? ref.transactionId : ref.eventId;
  const original = line.original;
  const returning = line.direction === "refund" || line.direction === "recovery";
  const returnSource = claimFundReturnSource(line, lines);
  const allows = (source: InsuranceClaimLossFunds["source"], revision: number, purpose: Purpose) =>
    !returning || !!returnSource && claimFundReturnAllows(returnSource, source, revision, purpose);
  const changed = !!prior && (prior.input.reference.version !== ref.version || prior.input.allocations.some(row =>
    !losses.some(loss => lossName(loss.source) === lossName(row.source) && loss.inspectionRevision === row.inspectionRevision)));
  // 已变更的原检查留作对照，不能把旧份额自动填到新修订。无明确用途的推算也不预填。
  const previous = changed ? null : prior?.input;
  const disabled = busy || restricted || (!!correctionRequired && !prior) || returning && !returnSource;
  const amounts = (rows: Parts[] = []) => rows.flatMap(row => purposes.map(key => row?.[key]).filter((n): n is number => n != null));
  const selected = amounts(portions);
  const remainder = money.safeParse(unrelated).success && selected.every(value => money.safeParse(value).success)
    ? sumMoney([line.amount, -unrelated, ...selected.map(value => -value)]) : null;
  const editor = useOrderEditor({ form, disabled, identity: JSON.stringify([orderId, caseId, identity,
    sourceVersion, linkRevision, ref]), onError: error => message.error(error instanceof Error ? error.message : t("请核对本次办理内容。")),
    onSave: async values => {
      assertCurrent();
      if (disabled || values.confirmed !== true || !money.safeParse(values.unrelatedAmount).success
        || amounts(values.portions).some(value => !money.safeParse(value).success)) throw new Error(t("请核对本次办理内容。"));
      const allocations: ClaimFundLink["allocations"] = [];
      losses.forEach((loss, index) => {
        for (const purpose of purposes) {
          const amount = values.portions?.[index]?.[purpose];
          if (amount != null && amount > 0) {
            if (!allows(loss.source, loss.inspectionRevision, purpose))
              throw new Error(t("本次退款或追回只能关联对应原款已核的同项损失与用途，请重新读取原款。"));
            allocations.push({ source: loss.source, inspectionRevision: loss.inspectionRevision, purpose, amount });
          }
        }
      });
      if (sumMoney([values.unrelatedAmount, ...allocations.map(row => row.amount)]) !== line.amount)
        throw new Error(t("各项分款与不归本案金额之和须等于原款金额。"));
      const command = claimFundLink.safeParse({ reference: ref, currency: line.currency, expectedRevision: linkRevision,
        sourceVersion, operationId: crypto.randomUUID(), unrelatedAmount: values.unrelatedAmount,
        allocations, contractReference: values.contractReference, reason: values.reason, confirmed: true });
      if (!command.success) throw new Error(t("请核对本次办理内容。"));
      await save(command.data);
      close();
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  const amount = (value: number | null) => <InsuranceClaimAmount value={value} currency={line.currency} />;
  return <Drawer open destroyOnHidden title={t("登记原款关联")} onClose={dismiss} size={820}
    footer={<SaveButton label={t("登记原款关联")} form={saveForm} pending={editor.busy} disabled={disabled}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordDetailStack>
      <Alert type="info" title={t("仅登记合同分款。实际收付、押金、费用和合作结算仍沿各自原单办理。")}/>
      {correctionRequired && <Alert type="warning" title={t("只能更正原分款并减少超占。请核原款与对应退款或追回，不能增加其他损失的净占用。")} />}
      {changed && <Alert type="warning" title={t("原分款依据或损失版本已变化")} />}
      {returning && <Alert type={returnSource ? "info" : "warning"} title={t(returnSource
        ? "本次退款或追回沿对应原款的逐损失用途登记，历次实退分别保留，累计限额由原账核验。"
        : "对应原款或逐损失分款依据待核，当前只能查阅原件。")} />}
      {returnSource && <ListSection title={t("对应原款已核分款依据")}>
        {returnSource.allocations.map(part => <RecordFacts key={JSON.stringify([part.source, part.purpose])} items={[
          { key: "source", label: t("原损失"), value: lossName(part.source) },
          { key: "revision", label: t("原检查修订"), value: part.inspectionRevision },
          { key: "purpose", label: t("原合同用途"), value: part.purpose ? t(purposeLabels[part.purpose]) : t("待核实") },
          { key: "amount", label: t("对应原款登记份额"), value: amount(part.amount) },
          { key: "link", label: t("原分款修订"), value: part.linkRevision ?? t("待核实") },
          { key: "contract", label: t("原合同依据"), value: part.contractReference ?? t("待核实"), wide: true }
        ]} />)}
        <RecordFacts items={[{ key: "unrelated", label: t("已明确不归本案金额"), value: amount(returnSource.unrelatedAmount) }]} />
      </ListSection>}
      <RecordFacts items={[
        { key: "case", label: t("案件编号"), value: caseId, wide: true },
        ...(policyReference ? [{ key: "policy", label: t("原保单号"), value: policyReference, wide: true }] : []),
        { key: "ref", label: t("逐笔原款编号"), value: id, wide: true },
        { key: "instrument", label: t("账户"), value: t(insuranceFundInstruments[line.instrument]) },
        { key: "direction", label: t("类型"), value: t(insuranceFundDirectionText(line)) },
        { key: "version", label: t("原款来源版本"), value: ref.version, wide: true },
        { key: "original", label: t("对应原款编号"), value: original ? (original.kind === "insurance_transaction" ? original.transactionId : original.eventId) : "—", wide: true },
        ...(original ? [{ key: "originalVersion", label: t("对应原款版本"), value: original.version, wide: true }] : []),
        { key: "party", label: t("原受益方"), value: t(insuranceCaseBeneficiaries[line.beneficiary]) },
        { key: "time", label: t("实际发生时间（UTC）"), value: insuranceCaseTime(line.occurredAt) },
        { key: "amount", label: t("原款金额"), value: amount(line.amount) },
        { key: "revision", label: t("分款账当前修订"), value: linkRevision },
        ...(prior ? [{ key: "priorRevision", label: t("该笔上次登记修订"), value: prior.revision },
          { key: "priorUnrelated", label: t("上次登记不归本案金额"), value: amount(prior.input.unrelatedAmount) }] : []),
        { key: "contract", label: t("原合同依据"), value: prior?.input.contractReference ?? "—", wide: true },
        { key: "op", label: t("分款原操作号"), value: prior?.input.operationId ?? "—", wide: true }
      ]} />
      {prior?.input.allocations.map(row => <RecordFacts key={JSON.stringify([row.source, row.purpose])} items={[
        { key: "source", label: t("原损失"), value: lossName(row.source) },
        { key: "revision", label: t("原检查修订"), value: row.inspectionRevision },
        { key: "purpose", label: t("原合同用途"), value: t(row.purpose === "same_loss" ? "同一损失赔偿" : "独立费用") },
        { key: "amount", label: t("本损失关联金额"), value: amount(row.amount) }
      ]} />)}
      <Form form={form} layout="vertical" preserve={false} disabled={disabled || editor.busy} {...editor.formProps}
        onValuesChange={(delta, values) => {
          if (values.confirmed && Object.keys(delta).some(key => key !== "confirmed")) form.setFieldValue("confirmed", false);
          editor.formProps.onValuesChange?.(delta, form.getFieldsValue(true));
        }}
        initialValues={{ unrelatedAmount: previous?.unrelatedAmount, portions: losses.map(loss => Object.fromEntries(
          (previous?.allocations ?? []).filter(row => lossName(row.source) === lossName(loss.source)).map(row => [row.purpose, row.amount]))) }}>
        {losses.map((loss, index) => <ListSection key={lossName(loss.source)} title={lossName(loss.source)}>
          <RecordFacts items={[
            { key: "revision", label: t("原检查修订"), value: loss.inspectionRevision },
            { key: "loss", label: t("原核损"), value: amount(loss.assessed) },
            { key: "charge", label: t("客户费用"), value: amount(loss.customerCharge) }
          ]} />
          {purposes.map(key => <Form.Item key={key} name={["portions", index, key]}
            help={!allows(loss.source, loss.inspectionRevision, key) ? t("对应原款未核此项用途，仅可清除旧份额。") : undefined}
            label={t(key === "same_loss" ? "同一损失赔偿" : "独立费用") + " · " + line.currency}>
            <InputNumber step={0.01} min={0} max={allows(loss.source, loss.inspectionRevision, key) ? line.amount : 0} disabled={disabled}
              style={{ width: "100%" }} />
          </Form.Item>)}
        </ListSection>)}
        <Form.Item name="unrelatedAmount" label={t("已明确不归本案金额") + " · " + line.currency} rules={[{ required: true }]}>
          <InputNumber step={0.01} min={0} max={line.amount} style={{ width: "100%" }} />
        </Form.Item>
        <RecordFacts items={[{ key: "remainder", label: t("与原款差额"), value: amount(remainder) }]} />
        <Form.Item name="contractReference" label={t("原合同依据")} rules={[{ required: true, whitespace: true }]}><Input maxLength={1000} /></Form.Item>
        <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请核对本次办理内容。"));
        } }]}><Checkbox>{t("已核实原交易、受益方、各项合同用途与未归本案金额")}</Checkbox></Form.Item>
      </Form>
    </RecordDetailStack>
  </Drawer>;
}
