/** 普通争议可单独核对原单资金。金额仅在当前订单、案件、检查版本和登录范围内短暂显示。 */
import { useLayoutEffect, useState } from "react";
import { ActionButton, Alert, Button, Input, ListSection, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import { claimOperationId, type InsuranceClaimFundLine, type InspectionClaimFundsView } from "@rental-os/rental-core";
import type { useInspectionClaims } from "./useInspectionClaims";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { ClaimOrderFundSources } from "./InsuranceClaimFundSources";
import { IndividualLossFunds, OriginalFundLines } from "./InsuranceClaimFundBreakdown";
import { ClaimFundEditor } from "./InsuranceFundEditor";
import { insuranceClaimFundReasons } from "./insurance-claim-case-messages";
import { useInspectionClaimFundAllocation } from "./useInspectionClaimFundAllocation";

export function InspectionClaimFunds({ operation, caseId }: { operation: ReturnType<typeof useInspectionClaims>; caseId: string }) {
  const work = useInspectionClaimFundAllocation(operation, caseId);
  const { t, funds, receipt, saved, problem } = work;
  const [operationId, setOperationId] = useState("");
  const [edit, setEdit] = useState<{ funds: InspectionClaimFundsView; line: InsuranceClaimFundLine }>();
  useLayoutEffect(() => { if (edit && edit.funds !== funds) setEdit(undefined); }, [edit, funds]);
  if (!work.permitted()) return null;
  const currentEdit = edit?.funds === funds ? edit : undefined;
  const customer = funds?.customerFunds;
  const allocation = work.permitted(true) ? funds?.allocation : undefined;
  const prior = (line: InsuranceClaimFundLine) => allocation?.links.links.find(row => line.reference.kind === "customer_funding_event"
    && row.input.reference.eventId === line.reference.eventId) ?? null;
  return <RecordDetailStack>
    <ActionButton variant="secondary" label={t(funds ? "刷新本案资金" : "核对本案资金")} disabled={work.busy || !!currentEdit} onAction={work.read} />
    {problem && <Alert type="warning" title={problem} />}
    {work.permitted(true) && work.blocked && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
    {work.permitted(true) && saved.pending && <>
      <Alert type="warning" title={t("分款结果待核，请保留原号查询。")} description={saved.pending.operationId} />
      <ActionButton intent="review" label={t("核对分款收据")} disabled={work.busy || work.blocked || !!currentEdit}
        onAction={() => work.execute()} />
    </>}
    {work.permitted(true) && receipt && <ListSection title={t(receipt.status === "committed" ? "原款关联已登记" : "原款关联已拒绝")}>
      <RecordFacts items={[
        { key: "order", label: t("原订单"), value: receipt.orderId, wide: true },
        { key: "case", label: t("案件编号"), value: receipt.caseId, wide: true },
        { key: "operation", label: t("分款原操作号"), value: receipt.operationId, wide: true },
        { key: "revision", label: t("原分款修订"), value: receipt.status === "committed" ? receipt.revision : receipt.expectedRevision },
        ...(receipt.status === "committed" ? [{ key: "recorded", label: t("登记时间（UTC）"), value: insuranceCaseTime(receipt.recordedAt) }]
          : [{ key: "reason", label: t("办理原因"), value: t(receipt.message), wide: true }])
      ]} />
      {receipt.referenceCleanupPending && <Alert type="warning" title={t("原结果已核实，本机引用尚未清理，请继续按原号核对。")} />}
    </ListSection>}
    {work.permitted(true) && <ListSection title={t("核对分款收据")}><RecordDetailStack>
      <Input aria-label={t("分款原操作号")} placeholder={t("分款原操作号")} value={operationId}
        disabled={work.busy || !!currentEdit || !!saved.pending} onChange={event => setOperationId(event.target.value.trim())} />
      <ActionButton variant="secondary" label={t("核对分款收据")}
        disabled={work.busy || !!currentEdit || !!saved.pending || !claimOperationId.safeParse(operationId).success}
        onAction={() => work.lookup(operationId)} />
    </RecordDetailStack></ListSection>}
    {funds && <>
      <Alert type="info" title={t("收退金额按整单列示。请逐项核对客户应收，不能将整单实收或未抵扣的押金计为本案赔偿。")} />
      <RecordFacts items={[
        { key: "net", label: t("原单租金与费用净实收"), value: <InsuranceClaimAmount value={customer?.rental?.netReceived} currency={funds.currency} /> },
        { key: "captured", label: t("原单押金净抵扣"), value: <InsuranceClaimAmount value={customer?.deposit?.captured} currency={funds.currency} /> },
        { key: "refunded", label: t("原单押金累计实退"), value: <InsuranceClaimAmount value={customer?.deposit?.refunded} currency={funds.currency} /> },
        { key: "captureRefunded", label: t("其中已抵扣押金实退"), value: <InsuranceClaimAmount value={customer?.deposit?.captureRefunded} currency={funds.currency} /> },
        { key: "balance", label: t("原单押金余额"), value: <InsuranceClaimAmount value={customer?.deposit?.balance} currency={funds.currency} /> },
        { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, funds.gaps), wide: true },
        { key: "version", label: t("原资金来源版本"), value: funds.sourceVersion, wide: true }
      ]} />
      <ClaimOrderFundSources sources={funds} disabled={work.busy || !!currentEdit} assertCurrent={() => work.assertView(funds)} />
      {allocation && <>
        <Alert type="info" title={t("仅登记合同分款。实际收付、押金、费用和合作结算仍沿各自原单办理。")} />
        <RecordFacts items={[
          { key: "linkRevision", label: t("分款账当前修订"), value: allocation.links.revision },
          { key: "source", label: t("资金关联来源版本"), value: allocation.sourceVersion, wide: true },
          { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, allocation.gaps), wide: true }
        ]} />
        {allocation.links.correctionRequired && <Alert type="warning" title={t("同源分款超占，逐损失实得暂不列示")}
          description={t("只能更正原分款并减少超占。请核原款与对应退款或追回，不能增加其他损失的净占用。")} />}
        <OriginalFundLines rows={allocation.allocations} action={work.permitted(true) ? line => <Button
          disabled={!work.canWrite || !work.canLink(funds, line) || !!allocation.links.correctionRequired && !prior(line)}
          onClick={() => { work.assertView(funds); setEdit({ funds, line }); }}>{t("登记原款关联")}</Button> : undefined} />
        <IndividualLossFunds rows={allocation.losses} showInsurance={false} />
      </>}
      {!allocation && <Alert type="info" title={t(work.permitted(true)
        ? "当前原件未提供逐损失分款与净额，请核对读取权限与接口版本。"
        : "逐损失分款明细及原分款收据需案件核款权限。")} />}
    </>}
    {currentEdit && allocation && <ClaimFundEditor orderId={currentEdit.funds.orderId} caseId={caseId} identity="customer_funding_event"
      line={currentEdit.line} lines={allocation.allocations} prior={prior(currentEdit.line)} sourceVersion={allocation.sourceVersion}
      linkRevision={allocation.links.revision} correctionRequired={allocation.links.correctionRequired} losses={allocation.losses}
      busy={work.busy} disabled={!work.canWrite || !work.canLink(currentEdit.funds, currentEdit.line)}
      assertCurrent={() => work.assertView(currentEdit.funds)} close={() => setEdit(undefined)} save={async value => {
        const result = await work.execute({ original: currentEdit.funds, value });
        if (result.status === "rejected") throw new Error(t(result.message));
      }} />}
  </RecordDetailStack>;
}
