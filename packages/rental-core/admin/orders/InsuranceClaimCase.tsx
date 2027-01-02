/** 在原案件下选择本单原保单。读取、对外提交、查询与逐笔核款各用原权限和原号。 */
import { useEffect, useState } from "react";
import { Space } from "antd";
import {
  ActionButton, Alert, Button, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList
} from "@rental-os/platform-admin/ui";
import { CLAIM_SUBMIT, CLAIM_VERIFY, CLAIM_VIEW, assetProfileId } from "@rental-os/rental-core";
import type { RentalInsuranceList } from "@rental-os/rental-core/clients/staff";
import { InsuranceClaimCaseEditor, type InsuranceCaseEdit } from "./InsuranceClaimCaseEditor";
import { InsuranceClaimCaseFacts, InsuranceClaimPaymentFacts, insuranceCaseObservationText, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { InsuranceClaimFundSources } from "./InsuranceClaimFundSources";
import { InsuranceFundEditor, InsuranceFundLookup, type FundEdit } from "./InsuranceFundEditor";
import { InsuranceChargeReductions, InsuranceReductionEditor, type ReductionEdit } from "./InsuranceChargeReductions";
import { insuranceCaseActions, insuranceClaimFundReasons, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { useInsuranceClaimCase, type InsuranceClaimCaseProps } from "./useInsuranceClaimCase";

export function InsuranceClaimCase(props: InsuranceClaimCaseProps) {
  const context = useRentalOrderContext();
  const session = context.session;
  const { t } = useInsuranceClaimCaseText();
  if (!session.sessionVerified || !session.authenticated || session.user?.isSaasAdmin
    || rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) !== props.scope
    || ![CLAIM_VIEW, "rental-os:order:view", "rental-core:insurance:view"].every(code => session.hasPermission(code))) return null;
  if (!assetProfileId.safeParse(props.orderId).success || !assetProfileId.safeParse(props.caseId).success
    || !props.scope || !Number.isSafeInteger(props.revision) || props.revision < 1) {
    return <Alert type="warning" title={t("理赔原件或来源修订已变化，请重新读取。")} />;
  }
  return <CasePanel key={JSON.stringify([props.orderId, props.caseId, props.scope, props.revision, props.orderCurrency ?? null])} {...props} />;
}

function CasePanel(props: InsuranceClaimCaseProps) {
  const work = useInsuranceClaimCase(props);
  const { t, view, policies, receipt, saved } = work;
  const { compact, toggle } = useCompactList();
  const [edit, setEdit] = useState<InsuranceCaseEdit>();
  const [fund, setFund] = useState<FundEdit>();
  const [reduction, setReduction] = useState<ReductionEdit>();
  useEffect(() => { if (reduction && reduction.view !== view) setReduction(undefined); }, [reduction, view]);
  useEffect(() => { if (fund && fund.view !== view) setFund(undefined); }, [fund, view]);
  useEffect(() => { if (edit && edit.view !== view) setEdit(undefined); }, [edit, view]);
  const hasPermission = (code: string) => work.context.getSession().hasPermission(code);
  const canQuery = hasPermission(CLAIM_SUBMIT) || hasPermission(CLAIM_VERIFY);
  const observations = view?.history.filter(row => row.action === "observation" || row.action === "unknown")
    .sort((left, right) => right.revision - left.revision) ?? [];
  const queryableRequests = view ? work.queryableRequests(view).map(requestId => ({
    requestId, observation: observations.find(row => row.requestId === requestId)
  })) : [];
  const open = (next: InsuranceCaseEdit) => {
    work.assertView(next.view);
    if (work.busy || edit || fund || reduction || !work.canWrite || !work.allowed(next.action, next.view)
      || next.action === "supplement" && !next.view.decision?.requirementId
      || next.action === "verify_payment" && !work.canVerifyPayment(next.view, next.payment)) return;
    setEdit(next);
  };
  const locked = work.busy || !!edit || !!fund || !!reduction;
  const fundsVisible = work.fundAccess();
  const reductionVisible = work.reductionAccess();
  const canRecover = saved.pending?.action === "reduce_charge" ? reductionVisible : saved.pending?.action !== "link_funds" || fundsVisible;
  const requestQueryAction = (requestId: string) => view && <ActionButton intent="review"
    label={t(requestId === view.latestRequestId ? "查询最新原申请" : "查询历史原申请")} disabled={locked}
    onAction={() => work.query(view, requestId)} />;
  const policyAction = (row: RentalInsuranceList["records"][number]) => {
    const hasPolicy = !!row.policy || row.requests.some(request => !!request.observation?.policy);
    return <ActionButton variant="secondary" label={t("核对原保单与案件")} disabled={locked || !hasPolicy}
      onAction={() => work.read(row.insuranceId)} />;
  };
  return <ListSection title={t("保险报案与赔款核对")} extra={<Space wrap>
    {toggle}<ActionButton variant="secondary" label={t("读取本单真实保险记录")} disabled={locked}
      pending={work.busy} onAction={() => work.list()} />
    {policies?.nextAfter && <ActionButton variant="secondary" label={t("读取下一页保险记录")}
      disabled={locked} onAction={() => work.list(true)} />}
  </Space>}>
    <RecordDetailStack>
      <Alert type="info" title={t("报案与核定、实际赔款、客户退款和押金分别核对原件。")} />
      {work.problem && <Alert type="warning" title={work.problem} />}
      {saved.blocked && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
      {saved.pending && !canRecover && <Alert type="warning" title={t("有未核清的操作，请由原经办人恢复权限后核对。")}/>}
      {saved.pending && canRecover && <Alert type="warning" title={t("理赔结果未知，仅读取原操作号。")}
        description={[t(insuranceCaseActions[saved.pending.action]), saved.pending.insuranceId, saved.pending.operationId].join(" · ")}
        action={<ActionButton intent="review" label={t("核对理赔原操作")} disabled={locked || saved.blocked}
          onAction={() => work.execute()} />} />}
      {receipt?.action === "reduce_charge" && reductionVisible && receipt.status === "rejected" && <Alert type="warning"
        title={t("本次核减已拒绝")} description={[receipt.operationId, t(receipt.message)].join(" · ")} />}
      {receipt && receipt.action !== "reduce_charge" && (receipt.action !== "link_funds" || fundsVisible) && <Alert type={receipt.status === "rejected" ? "warning" : "success"}
        title={t(receipt.status === "rejected" ? "原款关联已拒绝" : receipt.action === "link_funds" ? "原款关联已登记" : "理赔原操作已登记")}
        description={receipt.status === "rejected" ? [receipt.operationId, t(receipt.message)].join(" · ")
          : [t(insuranceCaseActions[receipt.action]), receipt.operationId,
            receipt.action === "link_funds" ? t("原分款修订") + " " + receipt.revision : receipt.requestId,
            insuranceCaseTime(receipt.recordedAt)].join(" · ")}
        action={<ActionButton variant="secondary" label={t("查看原理赔")} disabled={locked}
          onAction={() => work.read(receipt.insuranceId)} />} />}
      {receipt?.referenceCleanupPending && <Alert type="warning" title={t("本机理赔原号清理待核")} />}
      {!policies && !view && <span>{t("请先读取本单真实保险记录，再选择原保单核对本案。")}</span>}
      {policies && <Table dataSource={policies.records} rowKey="insuranceId" pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("原保险记录编号"), value: row.insuranceId, wide: true },
          { key: "policy", label: t("原保单号"), value: row.policy?.policyNo ?? t("请核对历史承保原件"), wide: true },
          { key: "revision", label: t("原保单修订"), value: row.revision },
          { key: "open", label: t("操作"), value: policyAction(row), wide: true }
        ]} /> : undefined} columns={[
          { title: t("原保险记录编号"), dataIndex: "insuranceId" },
          { title: t("原保单号"), render: (_, row) => row.policy?.policyNo ?? t("请核对历史承保原件") },
          { title: t("原保单修订"), dataIndex: "revision" },
          { title: t("操作"), render: (_, row) => policyAction(row) }
        ]} />}
      {policies && !policies.records.some(row => row.policy || row.requests.some(request => request.observation?.policy))
        && <Alert type="info" title={t("本页未提供真实保单，请继续核对其他页或原保险办理。")} />}
      {view && <>
        <InsuranceClaimCaseFacts value={view} orderCurrency={props.orderCurrency} />
        {view.reconciliation && fundsVisible && <InsuranceClaimFundSources value={view} disabled={locked}
          action={view.reconciliation.sources?.linkSourceVersion ? line => <ActionButton variant="secondary"
            label={t("核对并登记原款关联")} disabled={locked || !work.canWrite || !work.canLink(view, line)} onAction={async () => {
              const prior = await work.prepareLink(view, line);
              work.assertView(view);
              if (work.canLink(view, line)) setFund({ view, line, prior });
            }} /> : undefined}
          assertCurrent={() => work.assertView(view)} />}
        {view.reconciliation && fundsVisible && <InsuranceFundLookup key={view.insuranceId} view={view} work={work} disabled={locked} />}
        {reductionVisible && <InsuranceChargeReductions key={view.insuranceId} view={view} work={work} disabled={locked}
          open={next => { if (!locked && work.canWrite) setReduction(next); }} />}
        {view.pending && <Alert type="warning" title={t("原申请已登记，保险人结果待核。")}
          description={t(insuranceCaseActions[view.pending.action]) + " · " + view.pending.requestId} />}
        <Space wrap>
          <ActionButton variant="secondary" label={t("刷新原理赔")} disabled={locked}
            onAction={() => work.read(view.insuranceId)} />
          {view.allowed.filter(action => work.allowed(action, view)).map(action => <Button key={action}
            disabled={locked || !work.canWrite || action === "supplement" && !view.decision?.requirementId}
            onClick={() => open({ view, action })}>{t(insuranceCaseActions[action])}</Button>)}
        </Space>
        {view.allowed.includes("supplement") && !view.decision?.requirementId
          && <Alert type="warning" title={t("当前补件要求缺失，请重新读取原申请。")} />}
        {canQuery && <RecordDisclosure title={t("原申请查询")}>
          <p>{t(view.queryableRequestIds === undefined
            ? "旧版接口仅沿已授权的最新原申请查询，历史原号范围待核。"
            : "各轮原申请分别查询，赔款与追回仍须按原交易逐笔核实。")}</p>
          <p>{t("此处展示已登记的最近原观察，查询失联不代表已取得新的保险人结果。")}</p>
          {queryableRequests.length > 0 ? <Table dataSource={queryableRequests} rowKey="requestId" pagination={false}
            scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
              { key: "request", label: t("原保险申请号"), value: row.requestId, wide: true },
              { key: "scope", label: t("范围"), value: t(row.requestId === view.latestRequestId ? "最新原申请" : "历史原申请") },
              { key: "state", label: t("最近原观察"), value: t(row.observation
                ? insuranceCaseObservationText(row.observation) : "未提供该原申请的观察记录") },
              { key: "at", label: t("原观察登记时间（UTC）"), value: insuranceCaseTime(row.observation?.recordedAt) ?? t("待核实") },
              { key: "query", label: t("操作"), value: requestQueryAction(row.requestId), wide: true }
            ]} /> : undefined} columns={[
              { title: t("原保险申请号"), dataIndex: "requestId" },
              { title: t("范围"), render: (_, row) => t(row.requestId === view.latestRequestId ? "最新原申请" : "历史原申请") },
              { title: t("最近原观察"), render: (_, row) => t(row.observation
                ? insuranceCaseObservationText(row.observation) : "未提供该原申请的观察记录") },
              { title: t("原观察登记时间（UTC）"), render: (_, row) => insuranceCaseTime(row.observation?.recordedAt) ?? t("待核实") },
              { title: t("操作"), render: (_, row) => requestQueryAction(row.requestId) }
            ]} /> : <span>{t("当前未提供可查询的原申请，请刷新并核对权限及原绑定。")}</span>}
        </RecordDisclosure>}
        <RecordDisclosure title={t("原赔款与追回")}>
          {!view.payments.length && <span>{t("当前未提供可核的赔款交易。")}</span>}
          {view.payments.map(payment => <RecordDisclosure key={JSON.stringify([payment.requestId, payment.transactionId])}
            title={payment.transactionId}>
            <InsuranceClaimPaymentFacts row={payment} />
            {payment.conflict && <Alert type="warning" title={insuranceClaimFundReasons(t, ["insurance_transaction_conflict"])}
              description={t("历史核款记录保留，当前可用净额待核。暂停核款和分款，请沿最新原件核对。")} />}
            {!payment.conflict && payment.verifiedAt === null && work.allowed("verify_payment", view) && !work.canVerifyPayment(view, payment)
              && <Alert type="warning" title={t("请先核实对应原到账，再核对该笔追回。")} />}
            {!payment.conflict && payment.verifiedAt === null && work.allowed("verify_payment", view) && <Button
              disabled={locked || !work.canWrite || !work.canVerifyPayment(view, payment)}
              onClick={() => open({ view, action: "verify_payment", payment })}>{t(insuranceCaseActions.verify_payment)}</Button>}
          </RecordDisclosure>)}
        </RecordDisclosure>
      </>}
      {edit && edit.view === view && <InsuranceClaimCaseEditor work={work} edit={edit}
        close={() => setEdit(current => current === edit ? undefined : current)} />}
      {fund && fund.view === view && fundsVisible && <InsuranceFundEditor work={work} edit={fund}
        close={() => setFund(current => current === fund ? undefined : current)} />}
      {reduction && reduction.view === view && reductionVisible && <InsuranceReductionEditor work={work} edit={reduction}
        close={() => setReduction(current => current === reduction ? undefined : current)} />}
    </RecordDetailStack>
  </ListSection>;
}
