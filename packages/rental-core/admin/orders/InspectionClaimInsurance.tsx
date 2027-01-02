/** 原订单保险独立入口。冻结报价、真实承保和资金分别核对，父案件面板负责装配。 */
import { useEffect, useMemo, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, App, Button, Checkbox, Form, Input, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, SaveButton, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { insuranceCompareTime, insuranceTime } from "@rental-os/rental-core";
import type { RentalInsuranceView } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { useOrderEditor } from "./useOrderEditor";
import { InsuranceCoverageFacts, InsuranceSourceReviewFacts } from "./InspectionClaimInsuranceFacts";
import { insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { InspectionClaimInsuranceEditor } from "./InspectionClaimInsuranceEditor";
import { useInspectionClaimInsurance, type InsuranceProps, type InsuranceWork } from "./useInspectionClaimInsurance";
import { insuranceActions, insuranceRequests, insuranceStates, useInsuranceText } from "./inspection-claim-insurance-messages";

export function InspectionClaimInsurance(props: InsuranceProps) {
  const context = useRentalOrderContext(), { t } = useInsuranceText();
  if (rentalOrderSessionIdentity(context.session, context.runtime.currentSessionEpoch()) !== props.scope
    || !context.session.hasPermission("rental-core:insurance:view") || !context.session.hasPermission("rental-os:order:view"))
    return <Alert type="warning" title={t("保险办理不可用，请核对当前保险及原单权限。")} />;
  return <InsurancePanel key={JSON.stringify([props.orderId, props.scope])} {...props} />;
}

function InsurancePanel(props: InsuranceProps) {
  const { t } = useInsuranceText(), { compact, toggle } = useCompactList(), work = useInspectionClaimInsurance(props);
  const mayApply = work.context.session.hasPermission("rental-core:insurance:apply");
  return <ListSection title={t("保险原件与办理")} extra={<div>{toggle}<ActionButton label={t("读取本单保险")} disabled={work.busy} onAction={() => work.list()} />
    {mayApply && <ActionButton label={t("准备本单投保")} disabled={work.busy || !work.canWrite} onAction={() => work.openEditor()} />}</div>}>
    <RecordDetailStack>
      <Alert type="info" title={t("保险报价与保单金额分别列示，实收、退费与赔款须核对各自原资金凭据。")} />
      {work.problem && <Alert type="warning" title={work.problem} />}
      {work.saved.blocked && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
      {work.saved.pending && <Alert type="warning" title={t("原保险结果未知，仅读取原操作号。")}
        description={work.saved.pending.insuranceId + " · " + work.saved.pending.operationId}
        action={<ActionButton label={t("核对原保险操作")} disabled={work.busy || work.saved.blocked} onAction={() => work.execute()} />} />}
      {work.saved.pending?.action === "prepare" && <Alert type="info" title={t("原询价查询只读取同一操作，不重新询价。")}
        action={<ActionButton intent="review" label={t("查询原询价结果")} disabled={work.busy || work.saved.blocked}
          onAction={work.queryQuote} />} />}
      {work.receipt && <Alert type={work.receipt.status === "committed" ? "success" : "warning"}
        title={t(work.receipt.status === "committed" ? "原保险办理已记录" : "原保险办理已拒绝")}
        description={work.receipt.insuranceId + " · " + work.receipt.operationId + (work.receipt.status === "rejected" ? " · " + t(work.receipt.message) : "")}
        action={work.receipt.status === "committed" ? <ActionButton label={t("查看保险原件")} disabled={work.busy}
          onAction={() => work.read(work.receipt!.insuranceId)} /> : undefined} />}
      {work.receipt?.referenceCleanupPending && <Alert type="warning" title={t("本机保险原号清理待核")} />}
      {work.page && <>
        {!work.page.records.length && <p>{t("本单当前没有保险记录。")}</p>}
        <Table dataSource={work.page.records} rowKey="insuranceId" pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "id", label: t("原保险记录编号"), value: row.insuranceId, wide: true },
            { key: "state", label: t("状态"), value: t(insuranceStates[row.state]) },
            { key: "revision", label: t("原保险修订"), value: row.revision },
            { key: "policy", label: t("原保单号"), value: row.policy?.policyNo ?? t("待核实") },
            { key: "read", label: t("详情"), value: <ActionButton label={t("查看保险原件")} disabled={work.busy} onAction={() => work.read(row.insuranceId)} /> }
          ]} /> : undefined} columns={[
            { title: t("原保险记录编号"), dataIndex: "insuranceId" }, { title: t("状态"), render: (_, row) => t(insuranceStates[row.state]) },
            { title: t("原保险修订"), dataIndex: "revision" }, { title: t("原保单号"), render: (_, row) => row.policy?.policyNo ?? t("待核实") },
            { title: t("操作"), render: (_, row) => <ActionButton label={t("查看保险原件")} disabled={work.busy} onAction={() => work.read(row.insuranceId)} /> }
          ]} />
        {work.page.nextAfter && <ActionButton label={t("读取下一页")} disabled={work.busy} onAction={() => work.list(true)} />}
      </>}
      {work.view && <InsuranceDetails key={JSON.stringify([work.view.insuranceId, work.view.revision])} value={work.view} work={work} />}
      {work.source && <>
        {work.source.catalog.availability.status === "unavailable" && <Alert type="warning" title={t({ adapter_missing: "保险服务尚未装配",
          configuration_missing: "保险服务尚未配置", not_authorized: "当前范围未获保险服务授权", provider_unavailable: "保险服务当前不可用" }[work.source.catalog.availability.code])} />}
        <InspectionClaimInsuranceEditor key={JSON.stringify([work.source.insuranceId, work.source.original?.revision, work.source.catalog.sourceVersion])}
          source={work.source} work={work} />
      </>}
    </RecordDetailStack>
  </ListSection>;
}

function InsuranceDetails({ value, work }: { value: RentalInsuranceView; work: InsuranceWork }) {
  const { t } = useInsuranceText(), { locale } = useLocale();
  const [clock, setClock] = useState(Date.now());
  const expiresAt = value.draft?.offer.expiresAt;
  const expiry = insuranceTime.safeParse(expiresAt);
  const expiryComparison = expiry.success ? insuranceCompareTime(new Date().toISOString(), expiry.data) : NaN;
  const draftSourceChanged = value.draftSourceChanged ?? value.sourceChanged;
  useEffect(() => {
    const deadline = insuranceTime.safeParse(expiresAt), now = new Date();
    if (!deadline.success || !(insuranceCompareTime(now.toISOString(), deadline.data) < 0)) return;
    // 毫秒差仅用于唤醒界面，能否办理始终沿正式比较保留原时刻精度。
    const delay = Math.min(2147483647, Math.max(1, new Date(deadline.data).getTime() - now.getTime() + 1));
    const timer = window.setTimeout(() => setClock(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [expiresAt, clock]);
  const pending = value.requests.some(row => row.status === "dispatching" || row.status === "unknown" || row.observation?.outcome === "pending");
  const canPrepare = !pending && (!value.requests.length && !value.policy && work.context.session.hasPermission("rental-core:insurance:apply")
    || value.state === "insured" && !!value.policy && work.context.session.hasPermission("rental-core:insurance:change"));
  return <RecordDetailStack><RecordFacts items={[
    { key: "id", label: t("原保险记录编号"), value: value.insuranceId, wide: true },
    { key: "revision", label: t("原保险修订"), value: value.revision }, { key: "state", label: t("状态"), value: t(insuranceStates[value.state]) }
  ]} />
    {value.policy && <RecordDisclosure title={t("原签发保单")}><InsuranceCoverageFacts value={value.policy} /></RecordDisclosure>}
    <InsuranceSourceReviewFacts value={value} />
    {value.draft && <>
      <ListSection title={t("原冻结报价")}><InsuranceCoverageFacts value={value.draft.offer} /></ListSection>
      <RecordFacts items={[
        { key: "action", label: t("本次动作"), value: t(insuranceActions[value.draft.plan.action]) },
        { key: "version", label: t("原请求摘要"), value: value.draft.version, wide: true },
        { key: "coordination", label: t("原协调次序与依据"), value: value.draft.plan.coordination.priority.toLocaleString(locale) + " · " + value.draft.plan.coordination.basis, wide: true },
        { key: "prior", label: t("在先保障原记录"), value: value.draft.plan.coordination.precedingInsuranceIds.join(" · ") || "—", wide: true },
        { key: "consent", label: t("本人同意及保险告知依据"), value: value.draft.plan.consentReference, wide: true }
      ]} />
      {draftSourceChanged && <Alert type="warning" title={t("本次草稿尚未通过订单来源核对，请重新准备。原申请未知时继续查原号。")} />}
      {value.draftSourceChanged === undefined && <Alert type="info" title={t("旧版未单列草稿依据核对，提交前沿原订单和冻结报价重新核验。")} />}
      {!Number.isFinite(expiryComparison) ? <Alert type="warning" title={t("原报价有效期依据待核，请重新读取。原申请未知时继续查原号。")} />
        : expiryComparison >= 0 ? <Alert type="warning" title={t("原报价已过期，请重新准备；原申请未知时继续查原号。")} />
        : !draftSourceChanged && !pending && <InsuranceSubmission value={value} work={work} />}
    </>}
    {canPrepare && <ActionButton label={t("重新准备原申请")} disabled={work.busy || !work.canWrite}
      onAction={async () => { work.assertView(value); await work.openEditor(value); }} />}
    {value.requests.map(row => <RecordDisclosure key={row.id} title={t(insuranceActions[row.action]) + " · " + row.id}>
      <RecordDetailStack><RecordFacts items={[
        { key: "id", label: t("原保险申请号"), value: row.id, wide: true }, { key: "op", label: t("原操作号"), value: row.operationId, wide: true },
        { key: "status", label: t("状态"), value: t(insuranceRequests[row.status]) }, { key: "hash", label: t("原请求摘要"), value: row.requestHash, wide: true },
        ...(row.observation ? [
          { key: "application", label: t("保险人原申请号"), value: row.observation.externalApplicationId, wide: true },
          { key: "event", label: t("原回执编号"), value: row.observation.eventId }, { key: "sequence", label: t("保险人原序号"), value: row.observation.sequence },
          { key: "occurred", label: t("原回执发生时间（UTC）"), value: insuranceCaseTime(row.observation.occurredAt) ?? t("待核实") },
          { key: "observed", label: t("原回执观察时间（UTC）"), value: insuranceCaseTime(row.observation.observedAt) ?? t("待核实") },
          { key: "outcome", label: t("保险人原结果"), value: t(row.observation.outcome === "pending" ? "保险人仍在处理" : row.observation.outcome === "accepted" ? "保险人已接受原申请" : "保险人已拒绝") },
          { key: "reason", label: t("原依据"), value: row.observation.reason + " · " + row.observation.evidenceReference, wide: true }
        ] : [])
      ]} />
        {(!value.draft || row.offerVersion !== value.draft.version) && <RecordDisclosure title={t("原申请冻结报价")}>
          <InsuranceCoverageFacts value={row.offer} />
        </RecordDisclosure>}
        {row.observation?.policy && (!value.policy || row.observation.policy.policyNo !== value.policy.policyNo
          || row.observation.policy.policyVersion !== value.policy.policyVersion) && <RecordDisclosure title={t("原回执保单版本")}>
          <InsuranceCoverageFacts value={row.observation.policy} />
        </RecordDisclosure>}
        <p>{t("仅核对原申请，结果未知期间不得另建重复申请。")}</p>
        <ActionButton label={t("查询保险人原申请")} disabled={work.busy} onAction={() => work.query(value, row.id)} />
      </RecordDetailStack>
    </RecordDisclosure>)}
  </RecordDetailStack>;
}

function InsuranceSubmission({ value, work }: { value: RentalInsuranceView; work: InsuranceWork }) {
  const { t } = useInsuranceText(), { message } = App.useApp(), [form] = Form.useForm<{ confirmed: boolean; reason: string }>();
  const can = work.context.session.hasPermission(value.draft?.plan.action === "apply" ? "rental-core:insurance:apply" : "rental-core:insurance:change");
  const editor = useOrderEditor({ form, identity: JSON.stringify([value.insuranceId, value.revision, value.draft?.version]), disabled: !can || !work.canWrite || work.busy,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")), onSave: async fields => {
      work.assertView(value);
      if (!value.sourceVersion || !value.draft || (value.draftSourceChanged ?? value.sourceChanged) || fields.confirmed !== true
        || !insuranceTime.safeParse(value.draft.offer.expiresAt).success
        || !(insuranceCompareTime(new Date().toISOString(), value.draft.offer.expiresAt) < 0))
        throw new Error(t("保险办理权限或原修订已变化。"));
      await work.execute({ action: "submit", insuranceId: value.insuranceId, view: value, data: {
        operationId: crypto.randomUUID(), expectedRevision: value.revision, sourceVersion: value.sourceVersion,
        offerVersion: value.draft.version, confirmed: true, reason: fields.reason.trim()
      } });
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  if (!can) return null;
  return <>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Alert type="info" title={t("本次仅准备原报价，尚未确认向保险人提交。")} />
    <Form form={form} layout="vertical" {...editor.formProps} disabled={!work.canWrite || work.busy || editor.busy}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, confirmed) => { if (confirmed !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对原冻结报价、保费、保障范围及本次申请")}</Checkbox>
      </Form.Item>
      <SaveButton label={t("确认提交保险人原申请")} form={saveForm} onSave={editor.submit} pending={editor.busy} onActionError={editor.onActionError}
        disabled={!work.canWrite || work.busy} />
    </Form>
  </>;
}
