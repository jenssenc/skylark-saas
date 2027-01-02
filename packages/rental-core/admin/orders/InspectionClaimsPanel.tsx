/** 原单检查旁按事件核对多项损失。只按用户操作读取，未开通试点时仍可独立办原检查。 */
import { useEffect, useRef, useState } from "react";
import { Space } from "antd";
import dayjs from "dayjs";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, ListSection, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { RentalFundingEvent } from "@rental-os/rental-core";
import type { InspectionClaimItem, InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { useInspectionClaims } from "./useInspectionClaims";
import { InspectionClaimEditor, type ClaimEdit } from "./InspectionClaimEditor";
import { InspectionClaimMaterials } from "./InspectionClaimMaterials";
import { InspectionClaimFunds } from "./InspectionClaimFunds";
import { InsuranceClaimCase } from "./InsuranceClaimCase";
import { claimActions, claimLiability as liability, claimResponses as responses, claimReview, gapNames, incidents } from "./claim-messages";
import { useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import { OrderMoney } from "./OrderDetailSummary";

function at(value: string) { return dayjs(value).format("YYYY-MM-DD HH:mm:ss Z"); }
function Protections({ view }: { view: InspectionClaimsView }) {
  const { t } = useLocale();
  if (view.protections == null) return <Alert type="warning" title={t("原订单保障快照待核")} />;
  if (!view.protections.length) return <span>{t("原订单未记录免赔或保险服务")}</span>;
  const missing = t("待核实");
  const money = (value: number | null) => value == null ? missing : <OrderMoney value={value} currency={view.currency} />;
  const kinds = { damage_waiver: "商户损坏免赔", reserved: "保险预留，未承保", simulated: "保险模拟，未承保", unverified: "保险依据待核" };
  return <RecordDisclosure title={t("原单保障与累计减免")}>
    {view.protections.map((row, index) => <RecordFacts key={index} items={[
      { key: "kind", label: t("保障类别"), value: t(kinds[row.kind]) },
      { key: "occurrence", label: t("原服务发生项"), value: row.occurrenceId ?? missing, wide: true },
      { key: "version", label: t("服务与版本"), value: [row.serviceId ?? missing, row.serviceVersion ?? missing].join(" · ") },
      { key: "terms", label: t("条款版本"), value: row.termsVersion ?? missing },
      { key: "period", label: t("原服务时段"), value: [row.startAt, row.endAt].map(value => value ? at(value) : missing).join(" — "), wide: true },
      ...(row.kind === "damage_waiver" ? [
        { key: "limit", label: t("原保障上限"), value: money(row.limit) },
        { key: "deductible", label: t("免赔额"), value: money(row.deductible) },
        { key: "used", label: t("整单累计减免"), value: money(row.used) },
        { key: "remaining", label: t("按原上限剩余"), value: money(row.remaining) },
        ...row.sources.map(source => ({ key: source.inspectionId + "/" + source.exceptionIndex,
          label: t("检查与原异常序号"), value: source.inspectionId + " / " + source.exceptionIndex }))
      ] : [])
    ]} />)}
  </RecordDisclosure>;
}

function Loss({ item, view }: { item: InspectionClaimItem; view: InspectionClaimsView }) {
  const { t } = useLocale();
  const missing = t("待核实");
  const money = (value: number | null) => value == null ? missing : <OrderMoney value={value} currency={view.currency} />;
  return <RecordDisclosure title={item.code + " · " + item.description}>
    <RecordFacts items={[
      { key: "ref", label: t("检查与原异常序号"), value: item.inspectionId + " / " + item.exceptionIndex },
      { key: "revision", label: t("原检查修订"), value: item.revision },
      { key: "location", label: t("地点"), value: item.locationId },
      { key: "stage", label: t("阶段"), value: t(item.stage === "pickup" ? "领取" : "归还") },
      { key: "time", label: t("首次发现"), value: at(item.discoveredAt) },
      { key: "baseline", label: t("交付检查基线"), value: item.baselineInspectionId ?? missing },
      { key: "from", label: t("实际交付时间下限"), value: item.incidentNotBefore ? at(item.incidentNotBefore) : missing },
      { key: "allocation", label: t("关联分配"), value: item.allocationId ?? missing },
      { key: "group", label: t("型号"), value: item.itemGroupId ?? missing },
      { key: "asset", label: t("实物"), value: item.assetId ?? missing },
      { key: "quantity", label: t("数量"), value: item.quantity ?? missing },
      { key: "incident", label: t("发生时间与依据"), value: [item.incidentAt && at(item.incidentAt), item.incidentBasis].filter(Boolean).join(" · ") || missing },
      { key: "assessment", label: t("审核"), value: t(claimReview[item.review]) },
      { key: "decision", label: t("赔偿责任认定"), value: item.liability ? t(liability[item.liability]) : missing },
      { key: "review", label: t("原裁定依据"), value: [item.reviewedAt && at(item.reviewedAt), item.reviewReason].filter(Boolean).join(" · ") || missing },
      { key: "suggested", label: t("建议费用"), value: money(item.proposed) },
      { key: "assessed", label: t("原始核损"), value: money(item.assessed) },
      { key: "approved", label: t("最终费用"), value: money(item.approved) },
      { key: "net", label: t(item.interests?.some(row => row.kind === "order_receivable") ? "出租方应收净额" : "应收净额"), value: money(item.chargeNet) },
      ...(item.interests ?? []).flatMap(row => row.kind === "liability_reduction" ? [
        { key: "benefit", label: t("客户合同减免"), value: money(row.amount) }] : []),
      { key: "response", label: t("客户响应"), value: item.response ? t(responses[item.response]) : missing },
      ...(item.waiver ? [{ key: "waiver", label: t("原免赔依据"), value: [t(item.waiver.decision === "covered" ? "适用免赔" : "不适用免赔"),
        item.waiver.occurrenceId ?? missing, item.waiver.termsVersion ?? missing].join(" · ") },
        { key: "ceiling", label: t("客户承担上限"), value: money(item.waiver.customerCeiling) }] : []),
      ...item.charges.map(row => ({ key: row.code, label: t("原费用行"), value: <>{row.code} · {money(row.amount)}</>, wide: true })),
      ...item.responses.map((row, i) => ({ key: "response" + i, label: t(responses[row.decision]), value: at(row.respondedAt) + " · " + row.reason, wide: true })),
      ...item.adjustments.map((row, i) => ({ key: "change" + i, label: t("复核金额"), wide: true,
        value: <>{at(row.adjustedAt)} · {money(row.fromAmount)} → {money(row.toAmount)} · {row.reason}</> }))
    ]} />
    {!!item.gaps.length && <Alert type="warning" title={item.gaps.map(gap => t(gapNames[gap])).join(" · ")} />}
  </RecordDisclosure>;
}

export function InspectionClaimsPanel({ orderId, scope, inspectionsUpdatedAt, fundsVersion, orderUpdatedAt, events, refreshOrder }: {
  orderId: string; scope: string; inspectionsUpdatedAt: number; fundsVersion: string;
  orderUpdatedAt?: string; events?: RentalFundingEvent[]; refreshOrder(): Promise<void>;
}) {
  const { t } = useInsuranceClaimCaseText();
  const operation = useInspectionClaims(orderId, scope, { refreshOrder, matches: value => {
    if (!value.customerFunds) return true;
    // 押金抵扣、退款不一定改动订单行。除原单时间，还要逐笔核对原资金事件。
    if (!orderUpdatedAt || !value.sourceOrderUpdatedAt || Date.parse(orderUpdatedAt) !== Date.parse(value.sourceOrderUpdatedAt)
      || !events || events.length !== value.customerFunds.events.length) return false;
    const current = new Map(events.map(row => [row.id, row]));
    return current.size === events.length && value.customerFunds.events.every(row => {
      const event = current.get(row.id);
      return event?.orderId === orderId && event.action === row.action && event.amount === row.amount
        && event.instrument === row.instrument && Date.parse(event.at) === Date.parse(row.occurredAt);
    });
  } });
  const { view, pending, busy, problem, receipt, applied } = operation;
  const [edit, setEdit] = useState<ClaimEdit>();
  // 原检查刷新或其他标签处理同一案件后，旧草稿不能占用新版本的办理入口。
  useEffect(() => { if (edit && view !== edit.view) setEdit(undefined); }, [edit, view]);
  const previous = useRef(inspectionsUpdatedAt);
  useEffect(() => {
    if (previous.current === inspectionsUpdatedAt) return;
    previous.current = inspectionsUpdatedAt;
    operation.invalidateView();
  }, [inspectionsUpdatedAt]);
  if (!operation.visible) return null;
  const loss = (item: InspectionClaimItem) => <Loss key={item.inspectionId + "/" + item.exceptionIndex} item={item} view={view!} />;
  const unbound = view?.items.filter(row => !row.caseId) ?? [];
  return <ListSection title={t("本单争议")} extra={<ActionButton variant="secondary" disabled={busy || !!edit}
    label={t(view ? "刷新记录" : "读取本单争议")} onAction={operation.refresh} />}>
    <Space orientation="vertical" style={{ width: "100%" }}>
      {problem && <Alert type="warning" title={problem} />}
      {applied && <Alert type="success" title={t("已核实原核减收据，请重新读取争议和资金明细。")}
        description={<RecordFacts items={[
          { key: "id", label: t("核减原操作号"), value: applied.operationId, wide: true },
          { key: "loss", label: t("检查与原异常序号"), value: applied.source.inspectionId + " / " + applied.source.exceptionIndex, wide: true },
          { key: "from", label: t("核减前应付"), value: <OrderMoney value={applied.fromAmount} currency={applied.currency} /> },
          { key: "change", label: t("核减金额"), value: <OrderMoney value={applied.amount} currency={applied.currency} /> },
          { key: "to", label: t("核减后应付"), value: <OrderMoney value={applied.toAmount} currency={applied.currency} /> },
          { key: "time", label: t("登记时间"), value: at(applied.recordedAt) },
          { key: "funds", label: t("退款"), value: t("仅核减本项应付，退款须另按原收款办理。"), wide: true }
        ]} />} />}
      {applied?.referenceCleanupPending && <Alert type="warning" title={t("本机理赔原号清理待核")} />}
      {operation.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {pending && <><Alert type="warning" title={t("尚未核清的案件操作") + " · " + t(claimActions[pending.action]) + " · " + pending.operationId} />
        <ActionButton intent="review" label={t("核对原归案操作")} disabled={busy || operation.blocked} onAction={() => operation.run()} /></>}
      {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"} title={receipt.status === "committed"
        ? [t("已按原操作核实登记"), t(claimActions[receipt.action]), receipt.caseId, t("案件修订") + " " + receipt.revision, at(receipt.recordedAt)].join(" · ")
        : t("原操作已拒绝") + " · " + t(receipt.message)} />}
      {view && !view.items.length && t("未发现可归案的检查异常")}
      {view && !!view.items.length && <>
        <Protections view={view} />
        <span>{t("应收和减免按原裁定列示。实际付款、押金抵扣和赔款须另核资金凭据。")}</span>
      </>}
      {view && !!unbound.length && <>
        <Space><strong>{t("未归案异常")} · {unbound.length}</strong>
          {view.canRegister && <Button disabled={!operation.canWrite} onClick={() => setEdit({ action: "register", view })}>{t(claimActions.register)}</Button>}
        </Space>{unbound.map(loss)}
      </>}
      {view?.cases.map(target => <RecordDisclosure key={target.id} title={[t(incidents[target.incident]),
        t(target.state === "closed" ? "已结案" : "处理中"), target.id].join(" · ")}>
        <RecordFacts items={[
          { key: "revision", label: t("案件修订"), value: target.revision },
          { key: "found", label: t("首次发现"), value: at(target.discoveredAt) },
          { key: "when", label: t("发生时间与依据"), value: target.timing ? at(target.timing.occurredAt) + " · " + target.timing.basis : t("发生时间待核"), wide: true }
        ]} />
        {!!target.gaps.length && <Alert type="warning" title={target.gaps.map(gap => t(gapNames[gap])).join(" · ")} />}
        {target.state === "open" && !target.actions.includes("close") && <Alert type="info" title={t("处理中的申诉和未核清项目仍须回原检查复核。")} />}
        <Space wrap>{target.actions.map(action => <Button key={action} disabled={!operation.canWrite}
          onClick={() => setEdit({ view, target, action })}>{t(claimActions[action])}</Button>)}</Space>
        {view.items.filter(item => item.caseId === target.id).map(loss)}
        <InspectionClaimMaterials orderId={orderId} caseId={target.id} scope={scope} revision={target.revision} />
        {!operation.canReadFunds() && <Alert type="info" title={t("原款明细需财务读取权限。")} />}
        {operation.canReadFunds() && !busy && <InspectionClaimFunds
          key={JSON.stringify([scope, view.sourceVersion, target.id, target.revision, fundsVersion])}
          operation={operation} caseId={target.id} />}
        <InsuranceClaimCase orderId={orderId} caseId={target.id} scope={scope} revision={target.revision} orderCurrency={view.currency}
          onReduced={operation.onReduced} />
        <RecordDisclosure title={t("登记历史")}>
          {target.history.map(step => <RecordFacts key={step.revision} items={[
            { key: "action", label: t(claimActions[step.action]) + " · " + step.revision, value: step.reason, wide: true },
            { key: "by", label: t("登记时间与经办人"), value: at(step.recordedAt) + " · " + step.recordedBy, wide: true },
            ...(step.source ? [{ key: "source", label: t("检查与原异常序号"), value: step.source.inspectionId + " / " + step.source.exceptionIndex }] : []),
            ...(step.timing ? [{ key: "timing", label: t("发生时间与依据"), value: at(step.timing.occurredAt) + " · " + step.timing.basis }] : []),
            ...(step.resolution ? [{ key: "resolution", label: t("处理结论"), value: step.resolution },
              { key: "outstanding", label: t("未清事项与后续责任"), value: step.outstanding }] : [])
          ]} />)}
        </RecordDisclosure>
      </RecordDisclosure>)}
    </Space>
    {edit && view === edit.view && <InspectionClaimEditor operation={operation} edit={edit} onClose={() => setEdit(undefined)} />}
  </ListSection>;
}
