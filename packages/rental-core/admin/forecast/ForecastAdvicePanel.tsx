/** 同地点建议目录和固定运行的显式建议入口。筛选变化不沿用旧版本，恢复只读原号。 */
import { useEffect, useState } from "react";
import { Col, Row, Space } from "antd";
import { ActionButton, Alert, Form, Input, ListSection, RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { FORECAST_ADVISE, FORECAST_ADVICE_KINDS, assetPeriodTarget, assetProfileId, type ForecastAdvice,
  type ForecastAdviceGenerateInput, type ForecastRun } from "@rental-os/rental-core";
import type { RentalOrderPageContext } from "../orders/page-context";
import { adviceActions, adviceKinds, adviceStates, adviceReadiness, useAdviceText } from "./advice-messages";
import { ForecastAdviceDetails } from "./ForecastAdviceDetails";
import { ForecastAdviceHistory } from "./ForecastAdviceHistory";
import { useForecastAdvice } from "./useForecastAdvice";

export function ForecastAdvicePanel({ context, scope, locationId, run, initialAdviceId, onShowAdvice, openRun, assertRun }: {
  context: RentalOrderPageContext; scope: string; locationId: string; run?: ForecastRun; initialAdviceId?: string;
  onShowAdvice(id: string): void; openRun(id: string): Promise<void>; assertRun(value: ForecastRun): void;
}) {
  const { t } = useAdviceText(), state = useForecastAdvice(context, scope, locationId, onShowAdvice), { compact, toggle } = useCompactList();
  const [kind, setKind] = useState<ForecastAdvice["kind"]>(), [clock, setClock] = useState(Date.now());
  const value = state.view;
  useEffect(() => {
    if (!value) return;
    const next = [value.expiresAt, value.preparation?.expiresAt].filter((at): at is string => !!at)
      .map(Date.parse).filter(at => at > Date.now()).sort((a, b) => a - b)[0];
    if (next === undefined) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(2147483647, Math.max(1, next - Date.now() + 1)));
    return () => window.clearTimeout(timer);
  }, [value, clock]);
  const open = (id: string) => state.read(id);
  return <ListSection title={t("经营建议与采用历史")} extra={<Space wrap>{toggle}
    <ActionButton label={t("读取本地点建议")} disabled={state.busy || !assetProfileId.safeParse(locationId).success}
      onAction={() => state.list(kind)} /></Space>}><RecordDetailStack>
    <Alert type="info" title={t("准备与原业务结果分别核对。建议及准备均有原有效期，原办理仍需用户确认。")} />
    <Select aria-label={t("建议类型")} allowClear placeholder={t("全部建议类型")} value={kind} disabled={state.busy}
      options={FORECAST_ADVICE_KINDS.map(value => ({ value, label: t(adviceKinds[value]) }))}
      onChange={value => { state.clear(); setKind(value as typeof kind); }} />
    {context.session.hasPermission(FORECAST_ADVISE) && (run ? <AdviceGenerator key={run.runId} run={run}
      busy={state.busy} disabled={!state.canWrite} generate={async input => { assertRun(run); await state.execute("generate", input); }} />
      : <p>{t("请先读取固定原输入，再选择本次建议的型号与类型。")}</p>)}
    {state.problem && <Alert type="warning" title={state.problem} />}
    {state.saved.blocked && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
    {state.saved.pending && <Alert type="warning" title={t("建议结果待核，仅读取原操作号。")}
      description={[t(adviceActions[state.saved.pending.action]), state.saved.pending.locationId, state.saved.pending.operationId].join(" · ")}
      action={<ActionButton label={t("核对原建议操作")} disabled={state.busy || state.saved.blocked || state.saved.pending.locationId !== locationId}
        onAction={() => state.execute("original")} />} />}
    {state.receipt && <Alert type="success" title={t("建议原收据已核实")}
      description={state.receipt.adviceId + " · " + state.receipt.operationId + " · " + state.receipt.revision}
      action={<ActionButton label={t("查看原建议")} disabled={state.busy} onAction={() => open(state.receipt!.adviceId)} />} />}
    {state.receipt?.referenceCleanupPending && <Alert type="warning" title={t("本机原号清理待核")} />}
    {initialAdviceId && initialAdviceId !== value?.adviceId && <Alert type="info" title={t("建议原号定位已保留，请按当前权限重读。")}
      description={initialAdviceId} action={<ActionButton label={t("查看原建议")} disabled={state.busy} onAction={() => open(initialAdviceId)} />} />}
    {state.page && <>
      {!state.page.rows.length && <p>{t("当前没有已保存建议。")}</p>}
      <Table rowKey="adviceId" dataSource={state.page.rows} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("原建议编号"), value: row.adviceId, wide: true },
          { key: "kind", label: t("建议类型"), value: t(adviceKinds[row.kind]) },
          { key: "model", label: t("型号"), value: row.itemGroupId },
          { key: "state", label: t("状态"), value: t(adviceStates[row.state]) },
          { key: "ready", label: t("建议依据"), value: t(adviceReadiness[row.readiness]) },
          { key: "reason", label: t("建议理由"), value: t(row.reason), wide: true },
          { key: "expires", label: t("建议有效至（UTC）"), value: row.expiresAt },
          { key: "open", label: t("详情"), value: <ActionButton label={t("查看原建议")} disabled={state.busy} onAction={() => open(row.adviceId)} /> }
        ]} /> : undefined} columns={[
          { title: t("原建议编号"), dataIndex: "adviceId" }, { title: t("建议类型"), render: (_, row) => t(adviceKinds[row.kind]) },
          { title: t("型号"), dataIndex: "itemGroupId" }, { title: t("状态"), render: (_, row) => t(adviceStates[row.state]) },
          { title: t("建议依据"), render: (_, row) => t(adviceReadiness[row.readiness]) }, { title: t("建议理由"), render: (_, row) => t(row.reason) },
          { title: t("建议有效至（UTC）"), dataIndex: "expiresAt" },
          { title: t("操作"), render: (_, row) => <ActionButton label={t("查看原建议")} disabled={state.busy} onAction={() => open(row.adviceId)} /> }
        ]} />
      {state.page.next && <ActionButton label={t("读取下一页")} disabled={state.busy} onAction={() => state.list(kind, true)} />}
    </>}
    {value && <ForecastAdviceDetails value={value} context={context} scope={scope} busy={state.busy} canWrite={state.canWrite}
      expired={Date.parse(value.expiresAt) <= Date.now() || value.state === "expired"}
      assertCurrent={() => state.assertView(value)} command={action => state.execute(action)}
      openRun={async id => { state.assertView(value); await openRun(id); }} />}
    {value && <ForecastAdviceHistory key={JSON.stringify([value.adviceId, value.revision, value.adviceHash])}
      context={context} scope={scope} work={state} openRun={openRun} />}
  </RecordDetailStack></ListSection>;
}

function AdviceGenerator({ run, busy, disabled, generate }: { run: ForecastRun; busy: boolean; disabled: boolean;
  generate(input: Omit<ForecastAdviceGenerateInput, "operationId">): Promise<void> }) {
  const { t } = useAdviceText(), [form] = Form.useForm<{ kind: ForecastAdvice["kind"]; itemGroupId: string; targetKind?: "asset" | "lot";
    targetId?: string; comparisonRunId?: string; preventivePlanId?: string; preventiveProjectId?: string; preventiveControlTypeCode?: string;
    pricingPlanId?: string; partnerAgreementId?: string; marketingPlanId?: string; transportCostId?: string }>();
  const kind = Form.useWatch("kind", form);
  const sourceRunId = run.algorithm === "source-snapshot-1" ? run.runId : run.evaluation.sourceRunId;
  const models = run.algorithm === "source-snapshot-1" ? run.input.itemGroupIds
    : [...new Set(run.evaluation.series.map(row => row.metric.itemGroupId).filter((id): id is string => !!id))];
  const submit = async () => {
    const value = await form.validateFields();
    if (value.kind === "pricing" && value.pricingPlanId?.trim() && value.marketingPlanId?.trim())
      throw new Error(t("原定价方案与原营销草稿请分别生成建议。"));
    const input: Omit<ForecastAdviceGenerateInput, "operationId"> = { sourceRunId, kind: value.kind, itemGroupId: value.itemGroupId,
      ...(run.algorithm === "rental-forecast-baseline-1" ? { evaluationRunId: run.runId } : {}) };
    if (!FORECAST_ADVICE_KINDS.includes(value.kind) || !models.includes(value.itemGroupId)) throw new Error(t("请核对建议参数与原固定输入。"));
    if (value.targetId?.trim() || value.kind === "asset_exit") {
      const target = assetPeriodTarget.safeParse({ kind: value.targetKind, id: value.targetId?.trim() });
      if (!target.success) throw new Error(t("退出建议须指定原资产或经营批次"));
      input.target = target.data;
    }
    if (value.kind === "transfer" && value.comparisonRunId?.trim()) input.comparisonRunId = value.comparisonRunId.trim();
    if (value.kind === "transfer" && value.transportCostId?.trim()) input.transportCostId = value.transportCostId.trim();
    if (value.kind === "maintenance" && value.preventivePlanId?.trim()) input.preventivePlanId = value.preventivePlanId.trim();
    if (value.kind === "maintenance" && value.preventiveProjectId?.trim()) input.preventiveProjectId = value.preventiveProjectId.trim();
    if (value.kind === "maintenance" && value.preventiveControlTypeCode?.trim()) input.preventiveControlTypeCode = value.preventiveControlTypeCode.trim();
    if (value.kind === "pricing" && value.pricingPlanId?.trim()) input.pricingPlanId = value.pricingPlanId.trim();
    if (value.kind === "replenish" && value.partnerAgreementId?.trim()) input.partnerAgreementId = value.partnerAgreementId.trim();
    if (value.kind === "pricing" && value.marketingPlanId?.trim()) input.marketingPlanId = value.marketingPlanId.trim();
    await generate(input);
  };
  return <Form form={form} layout="vertical" disabled={busy || disabled} preserve={false}
    onSubmitCapture={event => { event.preventDefault(); event.stopPropagation(); }}>
    <RecordFacts items={[{ key: "source", label: t("原固定输入"), value: sourceRunId, wide: true }]} />
    <Row gutter={[16, 0]}>
      <Col xs={24} md={12}><Form.Item name="kind" label={t("建议类型")} rules={[{ required: true }]}>
        <Select options={FORECAST_ADVICE_KINDS.map(value => ({ value, label: t(adviceKinds[value]) }))} />
      </Form.Item></Col>
      <Col xs={24} md={12}><Form.Item name="itemGroupId" label={t("型号")} rules={[{ required: true }]}>
        <Select placeholder={t("请选择原输入内的型号")} options={models.map(value => ({ value, label: value }))} />
      </Form.Item></Col>
      {["asset_exit", "transfer", "maintenance"].includes(kind) && <>
        <Col xs={24} md={12}><Form.Item name="targetKind" label={t("原对象类型")} rules={kind === "asset_exit" ? [{ required: true }] : []}>
          <Select options={[{ value: "asset", label: t("单件资产") }, { value: "lot", label: t("经营批次") }]} />
        </Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="targetId" label={t("原对象编号")} rules={kind === "asset_exit" ? [{ required: true, whitespace: true }] : []}>
          <Input maxLength={191} />
        </Form.Item></Col>
      </>}
      {kind === "transfer" && <>
        <Col xs={24} md={12}><Form.Item name="comparisonRunId" label={t("原比较运行编号")}><Input maxLength={36} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="transportCostId" label={t("指定历史运输成本编号")}><Input maxLength={36} /></Form.Item></Col>
        <Col span={24}><p>{t("引用已确认、已完成的同向同型号调拨运输成本。金额和耗时沿原件核对，本次费用与实付另行办理。")}</p></Col>
      </>}
      {kind === "maintenance" && <>
        <Col xs={24} md={12}><Form.Item name="preventivePlanId" label={t("原养护计划编号")}><Input maxLength={36} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="preventiveProjectId" label={t("原养护项目编号")}><Input maxLength={191} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="preventiveControlTypeCode" label={t("原养护管控类型代码（可选）")}><Input maxLength={191} /></Form.Item></Col>
      </>}
      {kind === "pricing" && <>
        <Col xs={24} md={12}><Form.Item name="pricingPlanId" label={t("原定价方案编号")}><Input maxLength={191} /></Form.Item></Col>
        <Col xs={24} md={12}><Form.Item name="marketingPlanId" label={t("原营销方案编号")}><Input maxLength={191} /></Form.Item></Col>
      </>}
      {kind === "replenish" && <Col span={24}><Form.Item name="partnerAgreementId" label={t("原合作协议编号")}><Input maxLength={36} /></Form.Item></Col>}
      <Col span={24}><ActionButton type="button" label={t("生成经营建议")} pending={busy} disabled={disabled} onAction={submit} /></Col>
    </Row>
  </Form>;
}
