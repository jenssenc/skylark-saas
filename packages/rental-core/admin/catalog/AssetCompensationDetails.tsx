/** 订单和各版月账共用原损失明细。费用、订单收退、保险交易、损失分款与合作责任沿获权原件列示。 */
import type { ReactNode } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { AssetCompensation, AssetCompensationFund, AssetCompensationInsuranceFund, AssetPeriodTarget } from "@rental-os/rental-core";
import { claimLiability, claimResponses, claimReview } from "../orders/claim-messages";
import { insuranceCaseBeneficiaries, insuranceClaimFundReasons, insuranceFundDirections, insuranceFundInstruments,
  useInsuranceClaimCaseText } from "../orders/insurance-claim-case-messages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { insuranceCaseTime } from "../orders/InsuranceClaimCaseFacts";
import { gapLabels } from "./asset-accounting-messages";

interface Props {
  rows: AssetCompensation[] | undefined;
  timeZone: string;
  periodBasis?: "service" | "recorded";
  period?: { month: string; observedAt?: string };
  order?(id: string): ReactNode;
  subject?(target: AssetPeriodTarget): ReactNode;
  funding?(id: string): ReactNode;
  agreement?(id: string): ReactNode;
}
const lossKey = (row: AssetCompensation) => JSON.stringify([row.orderId, row.source.inspectionId, row.source.exceptionIndex]);
const gapText: Record<string, string> = {
  fund_source_overlap: "原款与损失分配重叠", fund_link_history_unverified: "分款历史版本待核",
  partner_history_unverified: "合作扣项历史版本待核",
  responsibility_superseded: "原责任已被后续修订替代"
};

export function AssetCompensationDetails({ rows, timeZone, periodBasis, period, order, subject, funding, agreement }: Props) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const { t: fundText } = useInsuranceClaimCaseText();
  if (!rows) return <Alert type="info" title={t("该版本缺少可读的逐项损失依据。")} />;
  if (!rows.length) return <span>{t("未查到当前范围内的损失记录")}</span>;
  const pending = t("待核实");
  const time = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? time.format(new Date(value)) : pending;
  const insuranceAt = (value?: string | null) => insuranceCaseTime(value) ?? pending;
  const money = (row: { currency: string }, value: number | null) => value == null || !Number.isFinite(value)
    ? pending : <OrderMoney value={value} currency={row.currency} />;
  // 后续月份可能只有押金或分款登记。按服务端所选月份列各次变动，不把整项责任再记一次。
  const changeLabel = t(periodBasis === "recorded" ? "本月登记的应收变动" : "本月发生的应收变动");
  const changes = (row: AssetCompensation) => row.changes.length
    ? row.changes.map(change => <div key={change.key}>{money(row, change.amount)}</div>)
    : row.gaps.includes("compensation_history_unverified") || row.chargeNet == null
      || periodBasis === "service" && !row.incidentAt ? pending : t("本月未见费用变动");
  const reasons = (gaps: string[]) => gaps.length > 0 && <Alert type="warning" title={Array.from(new Set(gaps.map(code => {
    if (Object.hasOwn(gapText, code)) return t(gapText[code]);
    if (Object.hasOwn(gapLabels, code)) return t(gapLabels[code]);
    return insuranceClaimFundReasons(fundText, [code]);
  }))).join(" · ")} />;
  const origin = (row: AssetCompensation) => row.source.inspectionId + " / " + row.source.exceptionIndex;
  const target = ({ target }: AssetCompensation) => target ? subject?.(target) ?? target.id : pending;
  const decision = (row: AssetCompensation) => row.review ? t(claimReview[row.review]) : pending;
  const liable = (row: AssetCompensation) => row.liability ? t(claimLiability[row.liability]) : pending;
  const receipt = (id: string) => funding?.(id) ?? id;
  const fundKind = (fund: AssetCompensationFund) => [fundText(insuranceFundInstruments[fund.instrument]),
    fundText(insuranceFundDirections[fund.action])].join(" · ");
  const transaction = (fund: AssetCompensationFund) => <RecordDetailStack>
    {fund.accounting !== "original_recorded_funds" && <Alert type="warning" title={t("模拟或待核资金，未计实收")} />}
    {reasons(fund.gaps)}
    <RecordFacts items={[
      { key: "id", label: t("原资金流水号"), value: receipt(fund.eventId), wide: true },
      ...(fund.originalEventId ? [{ key: "original", label: t("原款对应流水"), value: receipt(fund.originalEventId), wide: true }] : []),
      { key: "proof", label: t("原赔偿资金凭据"), value: fund.receipt?.id ?? pending },
      { key: "actual", label: t("发生时间"), value: at(fund.occurredAt) },
      { key: "posted", label: t("登记时间"), value: at(fund.recordedAt) },
      { key: "linkRevision", label: t("分款修订"), value: fund.linkRevision ?? pending },
      { key: "link", label: t("分款登记时间"), value: at(fund.linkRecordedAt) },
      { key: "linkVersion", label: t("原分款版本"), value: fund.linkVersion ?? pending, wide: true }
    ]} />
    {fund.allocations.map(part => <RecordFacts key={JSON.stringify([part.revision, part.recordedAt, part.purpose])} items={[
      { key: "revision", label: t("修订"), value: part.revision },
      { key: "purpose", label: t("用途"), value: t(part.purpose === "same_loss" ? "同项损失" : "独立成本") },
      { key: "contract", label: t("分款合同依据"), value: part.contractReference, wide: true },
      { key: "at", label: t("分款登记时间"), value: at(part.recordedAt) },
      { key: "amount", label: t("分款登记份额"), value: money(fund, part.amount) }
    ]} />)}
  </RecordDetailStack>;
  const insuranceFacts = (fund: AssetCompensationInsuranceFund) => <RecordFacts items={[
    { key: "transaction", label: fundText("原交易编号"), value: fund.transactionId, wide: true },
    { key: "direction", label: t("交易方向"), value: fundText(insuranceFundDirections[fund.direction]) },
    { key: "beneficiary", label: fundText("原受益方"), value: fundText(insuranceCaseBeneficiaries[fund.beneficiary]) },
    { key: "currency", label: t("币种"), value: fund.currency },
    { key: "total", label: t("保险整笔金额"), value: money(fund, fund.transactionAmount) },
    { key: "share", label: t("本损失保险份额"), value: money(fund, fund.allocatedAmount) },
    { key: "occurred", label: t("发生时间"), value: at(fund.occurredAt) },
    { key: "verified", label: t("原交易核款时间"), value: at(fund.verifiedAt) }
  ]} />;
  const insuranceTransaction = (fund: AssetCompensationInsuranceFund) => <RecordDetailStack>
    {reasons(fund.gaps)}
    <p>{t("保险原件时间统一换算为 UTC 并保留原小数精度，月账仍按营业时区列示。")}</p>
    <RecordFacts items={[
      { key: "case", label: t("原案件编号"), value: fund.caseId, wide: true },
      { key: "insurance", label: fundText("原保险编号"), value: fund.insuranceId, wide: true },
      { key: "policy", label: t("保单版本"), value: fund.policyVersion, wide: true },
      { key: "insuranceRevision", label: t("保险记录修订"), value: fund.insuranceRevision ?? pending },
      { key: "claimRevision", label: t("理赔记录修订"), value: fund.claimRevision ?? pending },
      { key: "request", label: t("原保险申请编号"), value: fund.requestId, wide: true },
      { key: "version", label: fundText("原交易版本"), value: fund.transactionVersion, wide: true },
      { key: "original", label: fundText("对应原款编号"), value: fund.originalTransactionId
        ?? (fund.direction === "payment" ? t("不适用") : pending), wide: true },
      { key: "occurred", label: fundText("实际交易时间（UTC）"), value: insuranceAt(fund.occurredAt) },
      { key: "recorded", label: t("原交易登记时间（UTC）"), value: insuranceAt(fund.recordedAt) },
      { key: "verified", label: t("原交易核款时间（UTC）"), value: insuranceAt(fund.verifiedAt) },
      { key: "basis", label: t("状态依据登记时间（UTC）"), value: insuranceAt(fund.basisRecordedAt) },
      { key: "linkRecorded", label: t("分款登记时间（UTC）"), value: insuranceAt(fund.linkRecordedAt) },
      { key: "linkVersion", label: t("原分款版本"), value: fund.linkVersion ?? pending, wide: true }
    ]} />
    {fund.allocations.length ? <RecordDisclosure title={t("保险分款登记原件")}>
      {fund.allocations.map((part, index) => <RecordFacts
        key={JSON.stringify([part.revision, part.inspectionRevision, part.recordedAt, part.purpose, index])} items={[
          { key: "revision", label: t("分款修订"), value: part.revision },
          { key: "inspection", label: t("原检查修订"), value: part.inspectionRevision },
          { key: "purpose", label: t("用途"), value: t(part.purpose === "same_loss" ? "同项损失" : "独立成本") },
          { key: "amount", label: t("分款登记份额"), value: money(fund, part.amount) },
          { key: "contract", label: t("分款合同依据"), value: part.contractReference, wide: true },
          { key: "recorded", label: t("分款登记时间（UTC）"), value: insuranceAt(part.recordedAt) }
        ]} />)}
    </RecordDisclosure> : <span>{t(fund.allocatedAmount === 0 && fund.verifiedAt && !fund.gaps.length
      ? "本笔保险交易已核实，本损失份额为零。" : "本损失的逐项保险分款依据待核实。")}</span>}
  </RecordDetailStack>;
  const insurance = (row: AssetCompensation) => {
    if (row.insuranceFunds === undefined) return <Alert type="info" title={t("旧版本未提供保险赔付与追回原件。")} />;
    if (row.gaps.includes("compensation_insurance_funds_restricted"))
      return <Alert type="warning" title={t("保险赔付与追回原件读取受限。")} />;
    // 历史原件被裁去后也可能得到空数组，仍须沿原缺口保留待核状态。
    if (row.insuranceFunds === null || !row.insuranceFunds.length && row.gaps.includes("compensation_insurance_funds_unverified"))
      return <Alert type="warning" title={t("保险赔付与追回原件待核实。")} />;
    if (!row.insuranceFunds.length) return <span>{t("已核可见范围内未查到保险赔付或追回交易。")}</span>;
    return <RecordDisclosure title={t("保险赔付与追回原件")}>
      <Alert type="info" title={t("同一原交易可关联多项损失。按本损失明确份额核对，整笔金额仅供原件查阅。")}
        description={t("保险核定、损失责任、原交易核款与分款分别保留。实际收付沿原受益方和交易方向核对。")} />
      {periodBasis && <span>{t(periodBasis === "recorded"
        ? "本页保险原件按原交易、核款、分款及状态依据的登记月列示。"
        : "本页保险原件按原资金发生月列示，核款和分款时点沿各自原登记核对。")}</span>}
      <Table dataSource={row.insuranceFunds} rowKey={fund => JSON.stringify([fund.caseId, fund.insuranceId, fund.transactionId])}
        pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? fund => <RecordDetailStack>
          {insuranceFacts(fund)}
          <RecordDisclosure title={t("原保险交易与分款")}>{insuranceTransaction(fund)}</RecordDisclosure>
        </RecordDetailStack> : undefined} columns={[
          { title: fundText("原交易编号"), render: (_, fund) => <DataTableText primary={fund.transactionId} secondary={at(fund.occurredAt)} /> },
          { title: t("交易方向"), render: (_, fund) => fundText(insuranceFundDirections[fund.direction]) },
          { title: fundText("原受益方"), render: (_, fund) => fundText(insuranceCaseBeneficiaries[fund.beneficiary]) },
          { title: t("保险整笔金额"), render: (_, fund) => <DataTableText primary={money(fund, fund.transactionAmount)} secondary={fund.currency} /> },
          { title: t("本损失保险份额"), render: (_, fund) => money(fund, fund.allocatedAmount) },
          { title: t("原交易核款时间"), render: (_, fund) => at(fund.verifiedAt) }
        ]} expandable={compact ? undefined : { expandedRowRender: insuranceTransaction }} />
    </RecordDisclosure>;
  };
  const details = (row: AssetCompensation) => <RecordDetailStack>
    {reasons(row.gaps)}
    <RecordFacts items={[
      { key: "inspection", label: t("原检查修订"), value: row.inspectionRevision },
      { key: "case", label: t("原案件修订"), value: row.caseId ? row.caseId + " · " + (row.caseRevision ?? pending) : pending, wide: true },
      { key: "location", label: t("地点"), value: row.locationId },
      { key: "allocation", label: t("原分配编号"), value: row.allocationId ?? pending },
      { key: "quantity", label: t("数量"), value: row.quantity ?? pending },
      { key: "time", label: t("发生时间"), value: at(row.incidentAt) },
      { key: "record", label: t("事故登记时间"), value: at(row.incidentRecordedAt) },
      { key: "discovered", label: t("首次发现"), value: at(row.discoveredAt) },
      { key: "review", label: t("审核时间"), value: at(row.reviewedAt) },
      { key: "updated", label: t("损失记录更新于"), value: at(row.recordedAt) },
      { key: "response", label: t("客户响应"), value: row.response ? t(claimResponses[row.response]) : pending },
      ...(row.waiver ? [{ key: "waiver", label: t("原免赔依据"), value: [row.gaps.includes("waiver_unverified")
        ? pending : t(row.waiver.decision === "covered" ? "适用免赔" : "不适用免赔"), row.waiver.occurrenceId ?? pending,
        row.waiver.termsVersion ?? pending].join(" · "), wide: true },
        { key: "ceiling", label: t("客户承担上限"), value: money(row, row.waiver.customerCeiling) }] : []),
      { key: "assessed", label: t("原始核损"), value: money(row, row.assessed) },
      { key: "approved", label: t("最终费用"), value: money(row, row.approved) }
    ]} />
    {(row.charges.length > 0 || row.changes.length > 0) && <RecordDisclosure title={t("原费用与变更")}>
      {row.charges.map(charge => <RecordFacts key={charge.code} items={[
        { key: "code", label: t("原费用行编码"), value: charge.code, wide: true },
        { key: "amount", label: t("本项原费用"), value: money(row, charge.amount) }
      ]} />)}
      {row.changes.map(change => <RecordFacts key={change.key} items={[
        { key: "change", label: t("费用变动"), value: money(row, change.amount) },
        { key: "happened", label: t("发生时间"), value: at(change.occurredAt) },
        { key: "at", label: t("变更登记时间"), value: at(change.recordedAt) }
      ]} />)}
    </RecordDisclosure>}
    {row.funds.length ? <RecordDisclosure title={t("资金与分款原件")}>
      <Alert type="info" title={t("原款金额属于整笔订单流水。同一笔可关联多项损失，只按核实的分款查看各项份额。")} />
      <Table dataSource={row.funds} rowKey="eventId" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? fund => <RecordDetailStack>
          <RecordFacts items={[
            { key: "kind", label: t("资金来源"), value: fundKind(fund) },
            { key: "at", label: t("发生时间"), value: at(fund.occurredAt) },
            { key: "order", label: t("订单整笔金额"), value: money(fund, fund.orderAmount) },
            { key: "share", label: t("本项分款"), value: money(fund, fund.allocatedAmount) }
          ]} />
          <RecordDisclosure title={t("资金与分款原件")}>{transaction(fund)}</RecordDisclosure>
        </RecordDetailStack> : undefined} columns={[
          { title: t("资金来源"), render: (_, fund) => <DataTableText primary={fundKind(fund)} secondary={at(fund.occurredAt)} /> },
          { title: t("订单整笔金额"), render: (_, fund) => money(fund, fund.orderAmount) },
          { title: t("本项分款"), render: (_, fund) => money(fund, fund.allocatedAmount) }
        ]} expandable={compact ? undefined : { expandedRowRender: transaction }} />
    </RecordDisclosure> : <span>{t("未查到逐项收付依据")}</span>}
    {insurance(row)}
    {row.partner == null ? <span>{t("当前版本无可读的合作责任依据")}</span> : row.partner.length ?
      <RecordDisclosure title={t("合作扣项与责任")}>{row.partner.map(part => <RecordDetailStack
        key={JSON.stringify([part.agreementId, part.settlementId, part.lineId, part.revision, part.deduction.key])}>
        <RecordFacts items={[
          { key: "agreement", label: t("合作协议"), value: agreement?.(part.agreementId) ?? part.agreementId },
          { key: "line", label: t("合作结算"), value: [part.settlementId, part.lineId, part.revision].join(" · "), wide: true },
          { key: "item", label: t("原扣项及修订"), value: [part.deduction.sourceId, part.deduction.key, part.deduction.revision].join(" · "), wide: true },
          { key: "recorded", label: t("登记时间"), value: at(part.recordedAt) },
          { key: "amount", label: t("本项关联责任"), value: money(row, part.amount) },
          { key: "state", label: t("状态"), value: part.confirmed ? t("已核责任，实付另核") : pending }
        ]} />{reasons(part.gaps)}
      </RecordDetailStack>)}</RecordDisclosure> : <span>{t("本项没有已关联的合作扣项")}</span>}
  </RecordDetailStack>;
  return <RecordDetailStack>
    <Alert type="info" title={t("原损失分款、合作扣项仅供核对，不再加计租金或现金。")}
      description={periodBasis && t("同一损失可能因后续收退或分款跨月列示。请按本月变动核对，整项应收净额不跨月累加。")} />
    {period && <RecordFacts items={[
      { key: "month", label: t(periodBasis === "recorded" ? "登记月份" : "归属月份"), value: period.month },
      { key: "cutoff", label: t("截至时点"), value: at(period.observedAt) },
      { key: "zone", label: t("营业时区"), value: timeZone }
    ]} />}
    <Table dataSource={rows} rowKey={lossKey} toolbarAction={toggle} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordDetailStack>
        <RecordFacts items={[
          ...(order ? [{ key: "order", label: t("订单"), value: order(row.orderId) }] : []),
          { key: "origin", label: t("检查与原异常序号"), value: origin(row), wide: true },
          { key: "target", label: t("资产或批次"), value: target(row) },
          { key: "decision", label: t("审核"), value: decision(row) },
          { key: "liability", label: t("赔偿责任认定"), value: liable(row) },
          ...(periodBasis ? [{ key: "changes", label: changeLabel, value: changes(row) }] : []),
          { key: "charge", label: t("整项应收净额"), value: money(row, row.chargeNet) }
        ]} />
        <RecordDisclosure title={t("原损失与分款明细")}>{details(row)}</RecordDisclosure>
      </RecordDetailStack> : undefined} columns={[
        { title: t(order ? "原单及损失" : "检查与原异常序号"), render: (_, row) => order
          ? <DataTableText primary={order(row.orderId)} secondary={origin(row)} /> : origin(row) },
        { title: t("资产或批次"), render: (_, row) => target(row) },
        { title: t("费用与责任"), render: (_, row) => <DataTableText primary={decision(row)} secondary={liable(row)} /> },
        ...(periodBasis ? [{ title: changeLabel, render: (_: unknown, row: AssetCompensation) => changes(row) }] : []),
        { title: t("整项应收净额"), render: (_, row) => money(row, row.chargeNet) }
      ]} expandable={compact ? undefined : { expandedRowRender: details }} />
  </RecordDetailStack>;
}
