/** 同版原款与逐损失净额沿受权投影，原款关联由案件页按核款和财务权限办理。 */
import type { ReactNode } from "react";
import { Alert, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { claimFundReference } from "@rental-os/rental-core";
import type { InsuranceClaimDetail } from "@rental-os/rental-core/clients/staff";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { insuranceCaseBeneficiaries, insuranceClaimFundReasons, insuranceClaimFundVerification, insuranceFundDirectionText,
  insuranceFundInstruments as instruments, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";

type FundSources = NonNullable<NonNullable<InsuranceClaimDetail["reconciliation"]>["sources"]>;
type FundLine = NonNullable<FundSources["allocations"]>[number];
type LossFunds = NonNullable<FundSources["losses"]>[number];
type FundReference = FundLine["reference"];
const bases: Record<FundLine["allocations"][number]["basis"], string> = {
  single_loss_request: "原申请唯一损失", original_transaction: "对应原交易分款", recorded_reference: "已登记原分款依据"
};
const purposes = { same_loss: "同一损失赔偿", independent_cost: "独立费用" };
const beneficiaries = ["tenant", "order_customer", "repairer"] as const;
const lossKey = (source: LossFunds["source"]) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const lossLabel = (source: LossFunds["source"]) => source.inspectionId + " / " + source.exceptionIndex;
const referenceId = (reference: FundReference) => reference.kind === "insurance_transaction" ? reference.transactionId : reference.eventId;
const referenceKey = (reference: FundReference) => JSON.stringify(reference.kind === "insurance_transaction"
  ? [reference.kind, reference.insuranceId, reference.transactionId] : [reference.kind, reference.eventId]);
const allocationKey = (allocation: FundLine["allocations"][number]) => JSON.stringify([
  allocation.recordedIn?.caseId ?? null, allocation.recordedIn?.insuranceId ?? null,
  lossKey(allocation.source), allocation.purpose
]);

/** 同案原款沿受权快照和各原账定位，编辑继续使用本保单的独立原账。 */
function matchingReconciliation(value: InsuranceClaimDetail, sources: FundSources) {
  const rows = sources.reconciliationAllocations, scope = sources.reconciliationScope;
  const currency = sources.customerFunds?.currency ?? value.policy?.currency;
  return scope?.kind === "case_customer_and_insurance" && typeof scope.complete === "boolean"
    && /^[a-f0-9]{64}$/u.test(scope.sourceVersion) && Array.isArray(rows)
    && new Set(rows.map(row => referenceKey(row.reference))).size === rows.length
    && rows.every(row => claimFundReference.safeParse(row.reference).success && (!currency || row.currency === currency)
      && (row.reference.kind === "insurance_transaction" || sources.customerFunds?.events.some(event =>
        row.reference.kind === "customer_funding_event" && event.id === row.reference.eventId))
      && Array.isArray(row.allocations)
      && new Set(row.allocations.map(allocationKey)).size === row.allocations.length
      && row.allocations.every(part => part.recordedIn?.caseId === value.caseId
        && (part.recordedIn.insuranceId === null || typeof part.recordedIn.insuranceId === "string" && !!part.recordedIn.insuranceId.trim())
        && sources.losses?.some(loss => lossKey(loss.source) === lossKey(part.source)
          && loss.inspectionRevision === part.inspectionRevision)));
}

export type FundLineAction = (line: FundLine) => ReactNode;
export function OriginalFundLines({ rows, action, title = "逐笔原款与损失分款", unrelatedText = "本笔已核与本案损失无关" }:
  { rows: FundLine[]; action?: FundLineAction; title?: string; unrelatedText?: string }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const emptyAllocationText = (line: FundLine) => t(line.verified === true
    && Number.isFinite(line.amount) && line.amount >= 0 && line.unrelatedAmount === line.amount
    && line.unassignedAmount === 0 && line.gaps?.length === 0
    ? unrelatedText : "本笔原款尚未提供逐损失分款。");
  const details = (line: FundLine) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "reference", label: t("逐笔原款编号"), value: referenceId(line.reference), wide: true },
      { key: "kind", label: t("原款来源类型"), value: t(line.reference.kind === "insurance_transaction" ? "原保险交易" : "原订单资金事件") },
      { key: "version", label: t("原款来源版本"), value: line.reference.version, wide: true },
      ...(line.reference.kind === "insurance_transaction" ? [{ key: "insurance", label: t("原保险编号"), value: line.reference.insuranceId, wide: true }] : []),
      { key: "instrument", label: t("账户"), value: t(instruments[line.instrument]) },
      { key: "direction", label: t("类型"), value: t(insuranceFundDirectionText(line)) },
      { key: "amount", label: t("原款金额"), value: <InsuranceClaimAmount value={line.amount} currency={line.currency} /> },
      { key: "beneficiary", label: t("原受益方"), value: t(insuranceCaseBeneficiaries[line.beneficiary]) },
      { key: "at", label: t("实际发生时间（UTC）"), value: insuranceCaseTime(line.occurredAt) ?? t("待核实") },
      { key: "original", label: t("对应原款编号"), value: line.original ? referenceId(line.original) : "—", wide: true },
      { key: "originalVersion", label: t("对应原款版本"), value: line.original?.version ?? "—", wide: true },
      { key: "unrelated", label: t("已明确不归本案金额"), value: <InsuranceClaimAmount value={line.unrelatedAmount} currency={line.currency} /> },
      { key: "unassigned", label: t("逐损失未归属金额"), value: <InsuranceClaimAmount value={line.unassignedAmount} currency={line.currency} /> },
      { key: "verified", label: t("原交易核实状态"), value: insuranceClaimFundVerification(t, line) },
      { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, line.gaps), wide: true }
    ]} />
    {line.allocations.map(allocation => <RecordDisclosure
      key={allocationKey(allocation)} title={lossLabel(allocation.source)}>
      <RecordFacts items={[
        ...(allocation.recordedIn ? [
          { key: "ledger", label: t("原分款账类型"), value: t(allocation.recordedIn.insuranceId === null ? "普通案件原分款账" : "保险原分款账") },
          { key: "case", label: t("原分款案件编号"), value: allocation.recordedIn.caseId, wide: true },
          ...(allocation.recordedIn.insuranceId === null ? [] : [
            { key: "insurance", label: t("原保险编号"), value: allocation.recordedIn.insuranceId, wide: true }
          ])
        ] : []),
        { key: "revision", label: t("原检查修订"), value: allocation.inspectionRevision },
        { key: "amount", label: t("本损失关联金额"), value: <InsuranceClaimAmount value={allocation.amount} currency={line.currency} /> },
        { key: "basis", label: t("分款依据"), value: t(bases[allocation.basis]) },
        { key: "purpose", label: t("原合同用途"), value: allocation.purpose ? t(purposes[allocation.purpose]) : t("待核实") },
        { key: "contract", label: t("原合同依据"), value: allocation.contractReference ?? t("待核实"), wide: true },
        { key: "linkRevision", label: t("原分款修订"), value: allocation.linkRevision ?? t("待核实") }
      ]} />
    </RecordDisclosure>)}
    {!line.allocations.length && <span>{emptyAllocationText(line)}</span>}
    {compact && action?.(line)}
  </RecordDetailStack>;
  return <RecordDisclosure title={t(title)}><RecordDetailStack>
    {toggle}<Table dataSource={rows} rowKey={row => referenceKey(row.reference)} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? details : undefined} expandable={compact ? undefined : { expandedRowRender: details }} columns={[
        { title: t("逐笔原款编号"), render: (_, row) => <DataTableText primary={referenceId(row.reference)}
          secondary={t(instruments[row.instrument]) + " · " + t(insuranceFundDirectionText(row))} /> },
        { title: t("原款金额"), render: (_, row) => <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
        { title: t("逐损失未归属金额"), render: (_, row) => <InsuranceClaimAmount value={row.unassignedAmount} currency={row.currency} /> },
        { title: t("原交易核实状态"), render: (_, row) => <DataTableText
          primary={insuranceClaimFundVerification(t, row)}
          secondary={!row.allocations.length ? emptyAllocationText(row) : undefined} /> },
        { title: t("待核依据"), render: (_, row) => insuranceClaimFundReasons(t, row.gaps) },
        ...(action ? [{ title: t("操作"), render: (_: unknown, row: FundLine) => action(row) }] : [])
      ]} />
    {!rows.length && <span>{t("本次未列可核的逐笔款项。")}</span>}
  </RecordDetailStack></RecordDisclosure>;
}

export function IndividualLossFunds({ rows, showInsurance = true }: { rows: LossFunds[]; showInsurance?: boolean }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const details = (loss: LossFunds) => {
    const money = (amount?: number | null) => <InsuranceClaimAmount value={amount} currency={loss.currency} />;
    return <RecordDetailStack>
      <RecordFacts items={[
        { key: "inspection", label: t("原损失"), value: lossLabel(loss.source), wide: true },
        { key: "revision", label: t("原检查修订"), value: loss.inspectionRevision },
        { key: "currency", label: t("原来源币种"), value: loss.currency },
        { key: "assessed", label: t("原始核损"), value: money(loss.assessed) },
        { key: "charge", label: t("原客户应收"), value: money(loss.customerCharge) },
        { key: "waiver", label: t("原免赔减免"), value: money(loss.waiverReduction) },
        { key: "received", label: t("本损失客户实收"), value: money(loss.customer?.received) },
        { key: "refunded", label: t("本损失客户实退（租金及抵扣实退）"), value: money(loss.customer?.refunded) },
        { key: "captured", label: t("本损失客户原押金抵扣"), value: money(loss.customer?.captured) },
        { key: "net", label: t("本损失客户已核净额"), value: money(loss.customer?.net) },
        { key: "overpayment", label: t("本损失客户多收待核退"), value: money(loss.customerSameLoss === undefined
          ? loss.customerOverpayment : loss.customerSameLoss?.refundPending) },
        { key: "partner", label: t("本损失合作责任金额"), value: money(loss.partner?.responsibility) },
        { key: "compensation", label: t("本损失租赁商已核实得"), value: money(loss.tenantCompensation) },
        { key: "excess", label: t("本损失超核损额"), value: money(loss.compensationExcess) },
        { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, loss.gaps), wide: true }
      ]} />
      <RecordDisclosure title={t("客户费用裁定与复核")}>
        {loss.customerLiability ? <RecordDetailStack>
          <RecordFacts items={[
            { key: "initial", label: t("首次核定客户应收"), value: money(loss.customerLiability.initialCharge) },
            { key: "current", label: t("当前核定客户应收"), value: money(loss.customerLiability.currentCharge) },
            { key: "reduced", label: t("历次费用核减"), value: money(loss.customerLiability.reduced) },
            { key: "increased", label: t("历次费用增加"), value: money(loss.customerLiability.increased) },
            { key: "at", label: t("原费用核定时刻（UTC）"),
              value: insuranceCaseTime(loss.customerLiability.reviewedAt) ?? t("待核实"), wide: true }
          ]} />
          {loss.customerLiability.adjustments.map((adjustment, index) => <RecordFacts key={index} items={[
            { key: "before", label: t("调整前原金额"), value: money(adjustment.fromAmount) },
            { key: "after", label: t("调整后原金额"), value: money(adjustment.toAmount) },
            { key: "at", label: t("原调整时间（UTC）"), value: insuranceCaseTime(adjustment.adjustedAt) ?? t("待核实"), wide: true },
            { key: "reason", label: t("原因"), value: adjustment.reason || t("待核实"), wide: true }
          ]} />)}
          {!loss.customerLiability.adjustments.length && <span>{t("原件未列费用调整。")}</span>}
        </RecordDetailStack> : <span>{t(loss.customerLiability === undefined
          ? "旧版原件未提供客户费用裁定变化，待核实。" : "客户费用裁定依据待核实。")}</span>}
      </RecordDisclosure>
      <RecordDisclosure title={t("同损失客户原款")}>
        {loss.customerSameLoss ? <RecordFacts items={[
          { key: "received", label: t("同损失客户实收"), value: money(loss.customerSameLoss.received) },
          { key: "captured", label: t("同损失客户原押金抵扣"), value: money(loss.customerSameLoss.captured) },
          { key: "refunded", label: t("同损失客户实退（租金及抵扣实退）"), value: money(loss.customerSameLoss.refunded) },
          { key: "net", label: t("同损失客户已核净额"), value: money(loss.customerSameLoss.net) }
        ]} /> : <span>{t(loss.customerSameLoss === undefined
          ? "旧版原件未提供同损失客户资金，待核实。" : "同损失客户资金依据待核实。")}</span>}
      </RecordDisclosure>
      {showInsurance && <Table dataSource={beneficiaries.map(beneficiary => ({ beneficiary, value: loss.insurance[beneficiary] }))}
        rowKey="beneficiary" pagination={false} scroll={{ x: "max-content" }} columns={[
          { title: t("原受益方"), render: (_, row) => t(insuranceCaseBeneficiaries[row.beneficiary]) },
          { title: t("本损失保险已核赔付"), render: (_, row) => money(row.value?.paid) },
          { title: t("本损失保险已核追回"), render: (_, row) => money(row.value?.recovered) },
          { title: t("本损失保险已核净额"), render: (_, row) => money(row.value?.net) }
        ]} />}
      {loss.partner?.references.map(reference => <RecordFacts key={JSON.stringify([reference.lineKey, reference.revision])} items={[
        { key: "line", label: t("结算行号"), value: reference.lineKey, wide: true },
        { key: "revision", label: t("原结算修订"), value: reference.revision },
        { key: "amount", label: t("本损失关联金额"), value: money(reference.amount) }
      ]} />)}
    </RecordDetailStack>;
  };
  return <RecordDisclosure title={t("逐损失收退与赔偿核对")}><RecordDetailStack>
    <Alert type="info" title={t("逐损失抵扣保留原抵扣额，实退包含该损失租金退款与抵扣实退。净额沿原账显示。")}
      description={showInsurance ? t("保险金额按原受益方分别核对。") : undefined} />
    <p>{t("多收金额沿本次原账核定，实际退回沿原单余额及原退款收据核对。旧版或缺证保留待核。")}</p>
    <p>{t("费用核减、免赔减免与同损失客户收退分别核对。独立费用沿原合同，实际退款沿原单和原收据核对。")}</p>
    {toggle}<Table dataSource={rows} rowKey={row => lossKey(row.source)} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? details : undefined} expandable={compact ? undefined : { expandedRowRender: details }} columns={[
        { title: t("原损失"), render: (_, row) => <DataTableText primary={lossLabel(row.source)}
          secondary={t("原检查修订") + " " + row.inspectionRevision} /> },
        { title: t("原始核损"), render: (_, row) => <InsuranceClaimAmount value={row.assessed} currency={row.currency} /> },
        { title: t("本损失客户多收待核退"), render: (_, row) => <InsuranceClaimAmount value={row.customerSameLoss === undefined
          ? row.customerOverpayment : row.customerSameLoss?.refundPending} currency={row.currency} /> },
        { title: t("本损失租赁商已核实得"), render: (_, row) => <InsuranceClaimAmount value={row.tenantCompensation} currency={row.currency} /> },
        { title: t("本损失超核损额"), render: (_, row) => <InsuranceClaimAmount value={row.compensationExcess} currency={row.currency} /> },
        { title: t("待核依据"), render: (_, row) => insuranceClaimFundReasons(t, row.gaps) }
      ]} />
    {!rows.length && <span>{t("本次未列可核的逐损失收退。")}</span>}
  </RecordDetailStack></RecordDisclosure>;
}

export function InsuranceClaimFundBreakdown({ value, action }: { value: InsuranceClaimDetail; action?: FundLineAction }) {
  const { t } = useInsuranceClaimCaseText();
  const sources = value.reconciliation?.sources;
  if (!sources) return null;
  const lines = sources.allocations, losses = sources.losses;
  const caseLines = sources.reconciliationAllocations, caseScope = sources.reconciliationScope;
  const hasReconciliation = caseLines !== undefined || caseScope !== undefined;
  const reconciliationValid = !hasReconciliation || matchingReconciliation(value, sources);
  if (!lines && !losses && !hasReconciliation)
    return <Alert type="info" title={t("当前原件未提供逐损失分款与净额，请核对读取权限与接口版本。")} />;
  const valid = (!lines || new Set(lines.map(line => referenceKey(line.reference))).size === lines.length
    && lines.every(line => {
      const reference = line.reference;
      return claimFundReference.safeParse(reference).success
        && (reference.kind === "insurance_transaction"
          ? reference.insuranceId === value.insuranceId && value.payments.some(payment =>
            payment.transactionId === reference.transactionId && payment.transactionVersion === reference.version)
          : sources.customerFunds?.events.some(event => event.id === reference.eventId))
        && new Set(line.allocations.map(allocation => JSON.stringify([lossKey(allocation.source), allocation.purpose]))).size === line.allocations.length
        && (!losses || line.allocations.every(allocation => losses.some(loss => lossKey(loss.source) === lossKey(allocation.source)
          && loss.inspectionRevision === allocation.inspectionRevision)));
    }))
    && (!losses || new Set(losses.map(loss => lossKey(loss.source))).size === losses.length);
  if (!valid) return <Alert type="warning" title={t("逐损失账源与原案件版本不一致，请重新读取原理赔。")} />;
  return <RecordDetailStack>
    <Alert type="info" title={t("逐损失金额沿本次受权来源版本读取。客户收退、保险赔付与追回分别列示，合作付款沿原结算凭据核对。")} />
    <RecordFacts items={[{ key: "revision", label: t("原分款修订"), value: sources.linkRevision ?? t("待核实") }]} />
    {sources.correctionRequired && <Alert type="warning" title={t("同源分款超占，逐损失实得暂不列示")}
      description={t("只能更正原分款并减少超占。请核原款与对应退款或追回，不能增加其他损失的净占用。")} />}
    {lines ? <OriginalFundLines rows={lines} action={action} title={hasReconciliation ? "本保单逐笔原款与分款" : undefined}
      unrelatedText={hasReconciliation ? "本笔在本保单账已核无损失分款，同案归属沿各账核对。" : undefined} />
      : <Alert type="info" title={t("当前原件未提供逐笔分款，请核对读取权限与接口版本。")} />}
    {hasReconciliation && (reconciliationValid && caseScope && caseLines ? <RecordDetailStack>
      <Alert type={caseScope.complete ? "info" : "warning"}
        title={t(caseScope.complete ? "本次已完整读取受权原账" : "同案原账读取范围待核")}
        description={t("逐笔原款按原交易列一次，各账份额分别保留。读取范围完整后，各笔核实状态与待核项仍须逐项核对。")} />
      <RecordFacts items={[
        { key: "version", label: t("同案原账来源版本"), value: caseScope.sourceVersion, wide: true }
      ]} />
      <OriginalFundLines rows={caseLines} title="同案逐笔原款与各账份额"
        unrelatedText={caseScope.complete ? undefined : "同案原账读取范围待核"} />
    </RecordDetailStack> : <Alert type="warning" title={t("同案原款与原账身份待核，请重新读取原理赔。")} />)}
    {reconciliationValid && (losses ? <IndividualLossFunds rows={losses} />
      : <Alert type="info" title={t("当前原件未提供逐损失净额，请核对读取权限与接口版本。")} />)}
  </RecordDetailStack>;
}
