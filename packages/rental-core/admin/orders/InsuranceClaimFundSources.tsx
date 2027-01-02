/** 同一案件的授权账源按原范围列示，款项、损失引用和结算行分别保留原编号与版本。 */
import type { ReactNode } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { Alert, Button, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { PARTNER_PAY, PARTNER_SETTLE, PARTNER_VIEW, assetProfileId, insuranceHash } from "@rental-os/rental-core";
import type { InspectionClaimFundsView, InsuranceClaimCustomerFunds, InsuranceClaimDetail, InsuranceClaimPartnerSources } from "@rental-os/rental-core/clients/staff";
import { PARTNER_PAGES } from "../partners/PartnerPage";
import { billStates, deductions } from "../partners/partner-messages";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { InsuranceClaimFundBreakdown, type FundLineAction } from "./InsuranceClaimFundBreakdown";
import { insuranceCaseBeneficiaries, insuranceClaimFundReasons, insuranceClaimFundVerification, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import { useRentalOrderContext } from "./page-context";

const instruments = { rental: "租金与费用", deposit: "押金", preauthorization: "预授权" };
const actions = { initiate: "发起", append: "追加", capture: "抵扣", refund: "退款", capture_refund: "退还已抵扣押金", release: "释放", fail: "记录失败" };
const receipts = { online_payment: "原线上收款", online_refund: "原线上退款", offline_registration: "原线下登记", offline_disposition: "原线下处置" };
const pendingKinds = { payment: "原收款请求", refund: "原退款请求", offline_registration: "原线下登记" };
const pendingStates: Record<string, string> = {
  pending: "待处理", processing: "处理中", unknown: "结果未知", accepted: "已受理", funding_pending: "退款资金入账待核",
  verified_pending_funding: "渠道已确认收款，内部待入账", funding_failed: "渠道已确认收款，内部入账失败"
};
const referenceStates = { resolved: "已登记原责任关联", disputed: "原结算行有争议", superseded: "历史关联已被后版替代" };
const sourceKinds = { received: "原实收", refunded: "原实退", voided: "原核销冲销", fixed: "原固定费用", work_order: "原工单费用" };
const responses = { confirmed: "客户已确认", disputed: "客户有异议", pending: "待客户确认或申诉", not_required: "无需客户确认" };
const liabilities = { customer: "客户承担赔偿责任", normal_wear: "正常使用损耗", lessor: "出租方责任", third_party: "第三方责任，非客户承担", undetermined: "责任未明，暂不收费" };

function CustomerFunds({ value }: { value: InsuranceClaimCustomerFunds }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const money = (amount: number | null | undefined) => <InsuranceClaimAmount value={amount} currency={value.currency} />;
  const time = (at?: string | null) => insuranceCaseTime(at) ?? t("待核实");
  const gaps = (codes: string[]) => insuranceClaimFundReasons(t, codes);
  const eventFacts = (row: InsuranceClaimCustomerFunds["events"][number]) => [
    { key: "event", label: t("原资金事件"), value: row.id, wide: true },
    { key: "instrument", label: t("账户"), value: t(instruments[row.instrument]) },
    { key: "action", label: t("动作"), value: t(row.instrument === "deposit" && row.action === "refund" ? "退还押金余额" : actions[row.action]) },
    { key: "amount", label: t("金额"), value: <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
    { key: "accounting", label: t("资金口径"), value: t(row.accounting === "original_recorded_funds" ? "原实际资金记录" : "模拟或未核资金") },
    { key: "original", label: t(row.action === "capture_refund" ? "原抵扣资金事件" : "对应原资金事件"),
      value: row.originalEventId ?? (row.action === "capture_refund" ? t("待核实") : "—"), wide: true },
    { key: "occurred", label: t("实际发生时间（UTC）"), value: time(row.occurredAt) },
    { key: "recorded", label: t("登记时间（UTC）"), value: time(row.recordedAt) },
    { key: "receiptKind", label: t("原凭据类型"), value: row.receipt ? t(receipts[row.receipt.kind]) : t("待核实") },
    { key: "receipt", label: t("原凭据编号"), value: row.receipt?.id ?? t("待核实"), wide: true },
    { key: "originalReceipt", label: t("对应原凭据"), value: row.receipt?.originalId ?? "—", wide: true },
    { key: "receiptRevision", label: t("原凭据修订"), value: row.receipt?.revision ?? "—" },
    { key: "gaps", label: t("待核依据"), value: gaps(row.gaps), wide: true }
  ];
  return <RecordDisclosure title={t("原订单资金来源")}><RecordDetailStack>
    <Alert type="info" title={t("以下金额属于整张原订单。逐损失收退归属沿原引用核对。")} />
    <RecordFacts items={[
      { key: "order", label: t("原订单"), value: value.orderId, wide: true },
      { key: "version", label: t("原资金来源版本"), value: value.sourceVersion, wide: true },
      { key: "currency", label: t("原订单币种"), value: value.currency },
      { key: "rentalCollected", label: t("原单租金与费用实收"), value: money(value.rental?.collected) },
      { key: "rentalRefunded", label: t("原单租金与费用实退"), value: money(value.rental?.refunded) },
      { key: "rentalNet", label: t("原单租金与费用净实收"), value: money(value.rental?.netReceived) },
      { key: "depositCollected", label: t("原单押金实收"), value: money(value.deposit?.collected) },
      { key: "depositCaptured", label: t("原单押金净抵扣"), value: money(value.deposit?.captured) },
      { key: "depositRefunded", label: t("原单押金累计实退"), value: money(value.deposit?.refunded) },
      { key: "depositCaptureRefunded", label: t("其中已抵扣押金实退"), value: money(value.deposit?.captureRefunded) },
      { key: "depositBalance", label: t("原单押金余额"), value: money(value.deposit?.balance) },
      { key: "frozen", label: t("原单预授权冻结"), value: money(value.preauthorization?.frozen) },
      { key: "captured", label: t("原单预授权抵扣"), value: money(value.preauthorization?.captured) },
      { key: "released", label: t("原单预授权释放"), value: money(value.preauthorization?.released) },
      { key: "balance", label: t("原单预授权余额"), value: money(value.preauthorization?.balance) },
      { key: "gaps", label: t("待核依据"), value: gaps(value.gaps), wide: true }
    ]} />
    <p>{t("押金累计实退包含余额退回与抵扣实退，其中抵扣实退已计入累计实退并冲减净抵扣。旧版缺少拆分时保留待核。")}</p>
    {toggle}
    <Table dataSource={value.events} rowKey="id" pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={eventFacts(row)} /> : undefined}
      expandable={compact ? undefined : { expandedRowRender: row => <RecordFacts items={eventFacts(row)} /> }} columns={[
        { title: t("原资金事件"), render: (_, row) => <DataTableText primary={row.id} secondary={t(instruments[row.instrument])} /> },
        { title: t("动作"), render: (_, row) => t(row.instrument === "deposit" && row.action === "refund" ? "退还押金余额" : actions[row.action]) },
        { title: t("金额"), render: (_, row) => <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
        { title: t("资金口径"), render: (_, row) => t(row.accounting === "original_recorded_funds" ? "原实际资金记录" : "模拟或未核资金") },
        { title: t("待核依据"), render: (_, row) => gaps(row.gaps) }
      ]} />
    {!value.events.length && <span>{t("本次未列原资金事件，请结合来源缺口核对。")}</span>}
    <RecordDisclosure title={t("原待处理资金请求")}>
      <Alert type="info" title={t("待处理请求保留原状态，实际收退沿已登记原资金事件核对。")} />
      <Table dataSource={value.pending} rowKey={row => JSON.stringify([row.kind, row.id])} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("原请求编号"), value: row.id, wide: true },
          { key: "kind", label: t("类型"), value: t(pendingKinds[row.kind]) },
          { key: "status", label: t("状态"), value: t(pendingStates[row.status] ?? "待核实") },
          { key: "amount", label: t("请求金额"), value: <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
          { key: "original", label: t("原收款编号"), value: row.originalPaymentId ?? "—", wide: true },
          { key: "at", label: t("登记时间（UTC）"), value: time(row.recordedAt) }
        ]} /> : undefined} columns={[
          { title: t("原请求编号"), render: (_, row) => <DataTableText primary={row.id} secondary={t(pendingKinds[row.kind])} /> },
          { title: t("状态"), render: (_, row) => t(pendingStates[row.status] ?? "待核实") },
          { title: t("请求金额"), render: (_, row) => <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
          { title: t("原收款编号"), render: (_, row) => row.originalPaymentId ?? "—" },
          { title: t("登记时间（UTC）"), render: (_, row) => time(row.recordedAt) }
        ]} />
    </RecordDisclosure>
    <RecordDisclosure title={t("逐项客户费用原依据")}>
      {value.losses.map(loss => <RecordDisclosure key={JSON.stringify(loss.source)} title={loss.source.inspectionId + " / " + loss.source.exceptionIndex}>
        <RecordFacts items={[
          { key: "revision", label: t("原检查修订"), value: loss.inspectionRevision },
          { key: "assessed", label: t("原始核损"), value: money(loss.assessed) },
          { key: "charge", label: t("原客户应收"), value: money(loss.customerCharge) },
          { key: "waiver", label: t("原免赔减免"), value: money(loss.waiverReduction) },
          { key: "response", label: t("原客户回应"), value: t(loss.response ? responses[loss.response] : "待核实") },
          { key: "gaps", label: t("待核依据"), value: gaps(loss.gaps), wide: true }
        ]} />
        {loss.charges.map((charge, index) => <RecordFacts key={JSON.stringify([charge.code, index])} items={[
          { key: "code", label: t("原费用编码"), value: charge.code, wide: true },
          { key: "amount", label: t("原费用金额"), value: money(charge.amount) }
        ]} />)}
        {loss.adjustments.map((adjustment, index) => <RecordFacts key={JSON.stringify([adjustment.adjustedAt, index])} items={[
          { key: "at", label: t("原调整时间（UTC）"), value: time(adjustment.adjustedAt) },
          { key: "from", label: t("调整前原金额"), value: money(adjustment.fromAmount) },
          { key: "to", label: t("调整后原金额"), value: money(adjustment.toAmount) },
          { key: "reason", label: t("原依据"), value: adjustment.reason, wide: true }
        ]} />)}
      </RecordDisclosure>)}
    </RecordDisclosure>
  </RecordDetailStack></RecordDisclosure>;
}

function PartnerFunds({ value, openLine }: { value: InsuranceClaimPartnerSources;
  openLine?: (line: InsuranceClaimPartnerSources["lines"][number]) => ReactNode }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const gaps = (codes: string[]) => insuranceClaimFundReasons(t, codes);
  const time = (at?: string | null) => insuranceCaseTime(at) ?? t("待核实");
  const lineFacts = (line: InsuranceClaimPartnerSources["lines"][number]) => {
    const money = (amount?: number | null) => <InsuranceClaimAmount value={amount} currency={line.currency} />;
    return [
      { key: "agreement", label: t("原合作协议"), value: line.agreementId, wide: true },
      { key: "agreementRevision", label: t("原协议修订"), value: line.agreementRevision },
      { key: "termsRevision", label: t("原条款修订"), value: line.termsRevision },
      { key: "receipt", label: t("原接收编号"), value: line.receiptId, wide: true },
      { key: "settlement", label: t("原结算编号"), value: line.settlementId, wide: true },
      { key: "line", label: t("结算行号"), value: line.lineId, wide: true },
      { key: "target", label: t("原接收实物"), value: t(line.target.kind === "asset" ? "单件" : "经营批次") + " · " + line.target.id, wide: true },
      { key: "targetRevision", label: t("原实物修订"), value: line.target.revision },
      { key: "month", label: t("原结算月份"), value: line.month },
      { key: "state", label: t("状态"), value: t(billStates[line.status]) },
      { key: "confirmed", label: t("原行确认状态"), value: t(line.confirmed ? "原行已确认" : "原行未确认") },
      { key: "at", label: t("原确认时间（UTC）"), value: time(line.confirmedAt) },
      { key: "disputed", label: t("争议"), value: t(line.disputed ? "原结算行有争议" : "原行未列争议") },
      { key: "fee", label: t("原费用模式"), value: t(line.fee.mode === "share" ? "原分成费用" : "原固定租入费用") },
      { key: "deductionMode", label: t("原扣项口径"), value: t(deductions[line.fee.deduction]) },
      { key: "base", label: t("本行费用基数"), value: money(line.base) },
      { key: "deductions", label: t("本行扣项"), value: money(line.deductions) },
      { key: "payable", label: t("本行累计应付"), value: money(line.payable) },
      { key: "previous", label: t("本行此前确认"), value: money(line.previouslyConfirmed) },
      { key: "difference", label: t("本行确认差额"), value: money(line.difference) },
      { key: "paid", label: t("本行实付"), value: money(line.paid) },
      { key: "outstanding", label: t("本行待支付或追回"), value: money(line.outstanding) },
      { key: "gaps", label: t("待核依据"), value: gaps(line.gaps), wide: true },
      ...(openLine ? [{ key: "original", label: t("原结算入口"), value: openLine(line), wide: true }] : [])
    ];
  };
  const lineDetails = (line: InsuranceClaimPartnerSources["lines"][number]) => <RecordDetailStack>
    <RecordFacts items={lineFacts(line)} />
    {line.sources.map(source => <RecordFacts key={JSON.stringify([source.kind, source.sourceId, source.key, source.revision])} items={[
      { key: "kind", label: t("原结算来源"), value: t(sourceKinds[source.kind]) },
      { key: "id", label: t("原来源编号"), value: source.sourceId, wide: true },
      { key: "key", label: t("原分录键"), value: source.key, wide: true },
      { key: "revision", label: t("原来源修订"), value: source.revision, wide: true },
      { key: "amount", label: t("原来源金额"), value: <InsuranceClaimAmount value={source.amount} currency={line.currency} /> },
      ...(source.workIncludedTax !== undefined ? [{ key: "tax", label: t("原工单价内税"),
        value: <InsuranceClaimAmount value={source.workIncludedTax} currency={line.currency} /> }] : []),
      { key: "occurred", label: t("实际发生时间（UTC）"), value: time(source.occurredAt) },
      { key: "recorded", label: t("登记时间（UTC）"), value: time(source.recordedAt) }
    ]} />)}
    {line.payments === null ? <Alert type="info" title={t("原付款明细受限，请核对当前财务读取权限。")} />
      : !line.payments.length ? <span>{t("本次未列本行付款凭据。")}</span> : line.payments.map(payment => <RecordFacts
        key={JSON.stringify([payment.id, payment.revision])} items={[
          { key: "id", label: t("原付款凭据"), value: payment.id, wide: true },
          { key: "revision", label: t("原凭据修订"), value: payment.revision },
          { key: "action", label: t("动作"), value: t(payment.action === "pay" ? "登记已付凭证" : "冲回原付款凭证") },
          { key: "original", label: t("对应原凭据"), value: payment.originalPaymentId ?? "—", wide: true },
          { key: "share", label: t("归本行的原款份额"), value: <InsuranceClaimAmount value={payment.amount} currency={payment.currency} /> },
          { key: "whole", label: t("原整笔付款"), value: <InsuranceClaimAmount value={payment.paymentAmount} currency={payment.currency} /> },
          { key: "occurred", label: t("实际发生时间（UTC）"), value: time(payment.occurredAt) },
          { key: "recorded", label: t("登记时间（UTC）"), value: time(payment.recordedAt) }
        ]} />)}
  </RecordDetailStack>;
  return <RecordDisclosure title={t("原合作责任与结算来源")}><RecordDetailStack>
    <Alert type="info" title={t("每条结算行在本表列示一次。多个损失引用同一行时，共用该行金额与付款凭据。")} />
    <RecordFacts items={[
      { key: "version", label: t("原合作来源版本"), value: value.sourceVersion, wide: true },
      { key: "currency", label: t("原来源币种"), value: value.currency }
    ]} />
    {value.losses.map(loss => <RecordDisclosure key={JSON.stringify(loss.source)} title={loss.source.inspectionId + " / " + loss.source.exceptionIndex}>
      <RecordFacts items={[
        { key: "allocation", label: t("原分配编号"), value: loss.allocationId ?? t("待核实"), wide: true },
        { key: "quantity", label: t("数量"), value: loss.quantity ?? t("待核实") },
        { key: "assessed", label: t("原始核损"), value: <InsuranceClaimAmount value={loss.assessed} currency={value.currency} /> },
        { key: "liability", label: t("原判责"), value: t(loss.liability ? liabilities[loss.liability] : "待核实") },
        { key: "gaps", label: t("待核依据"), value: gaps(loss.gaps), wide: true }
      ]} />
      {!loss.references.length && <span>{t("本项尚无可核的合作责任关联。")}</span>}
      {loss.references.map(ref => <RecordFacts key={JSON.stringify([ref.lineKey, ref.revision, ref.operationId,
        ref.deduction.sourceId, ref.deduction.key, ref.deduction.revision])} items={[
        { key: "line", label: t("原结算行引用"), value: ref.lineKey, wide: true },
        { key: "state", label: t("关联状态"), value: t(referenceStates[ref.state]) },
        { key: "revision", label: t("责任关联修订"), value: ref.revision },
        { key: "operation", label: t("原操作号"), value: ref.operationId, wide: true },
        { key: "recorded", label: t("登记时间（UTC）"), value: time(ref.recordedAt) },
        { key: "case", label: t("案件修订"), value: ref.caseRevision },
        { key: "inspection", label: t("原检查修订"), value: ref.inspectionRevision },
        { key: "terms", label: t("原条款修订"), value: ref.termsRevision },
        { key: "version", label: t("原责任来源版本"), value: ref.sourceVersion, wide: true },
        { key: "incident", label: t("事故时点（UTC）"), value: time(ref.incidentAt) },
        { key: "allocation", label: t("原分配编号"), value: ref.allocationId, wide: true },
        { key: "quantity", label: t("数量"), value: ref.quantity },
        { key: "amount", label: t("本损失关联金额"), value: <InsuranceClaimAmount value={ref.amount} currency={value.currency} /> },
        { key: "deduction", label: t("原扣项来源"), value: ref.deduction.sourceId, wide: true },
        { key: "key", label: t("原分录键"), value: ref.deduction.key, wide: true },
        { key: "deductionRevision", label: t("原扣项修订"), value: ref.deduction.revision, wide: true },
        { key: "gaps", label: t("待核依据"), value: gaps(ref.gaps), wide: true }
      ]} />)}
    </RecordDisclosure>)}
    {toggle}<Table dataSource={value.lines} rowKey="key" pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? lineDetails : undefined} expandable={compact ? undefined : { expandedRowRender: lineDetails }} columns={[
        { title: t("结算行号"), render: (_, row) => <DataTableText primary={row.lineId} secondary={row.agreementId + " · " + row.month} /> },
        { title: t("状态"), render: (_, row) => t(billStates[row.status]) },
        { title: t("本行累计应付"), render: (_, row) => <InsuranceClaimAmount value={row.payable} currency={row.currency} /> },
        { title: t("本行确认差额"), render: (_, row) => <InsuranceClaimAmount value={row.difference} currency={row.currency} /> },
        { title: t("本行实付"), render: (_, row) => <InsuranceClaimAmount value={row.paid} currency={row.currency} /> },
        { title: t("本行待支付或追回"), render: (_, row) => <InsuranceClaimAmount value={row.outstanding} currency={row.currency} /> },
        { title: t("待核依据"), render: (_, row) => gaps(row.gaps) }
      ]} />
    {!value.lines.length && <span>{t("本次未列可核的合作结算行。")}</span>}
  </RecordDetailStack></RecordDisclosure>;
}

type OrderSources = Pick<InspectionClaimFundsView, "customerFunds" | "partner" | "sourceVersion" | "gaps">;

export function matchClaimOrderSources(sources: OrderSources, value: { orderId: string; caseId: string; currency?: string }) {
  const customer = sources.customerFunds, partner = sources.partner;
  const currency = value.currency ?? customer?.currency ?? partner?.currency;
  return insuranceHash.safeParse(sources.sourceVersion).success && Array.isArray(sources.gaps)
    && (customer === null || !!customer && customer.orderId === value.orderId && customer.caseId === value.caseId
      && customer.amountScope === "order" && customer.currency === currency && insuranceHash.safeParse(customer.sourceVersion).success
      && Array.isArray(customer.events) && customer.events.every(row => row.amountScope === "order" && row.currency === currency)
      && new Set(customer.events.map(row => row.id)).size === customer.events.length
      && Array.isArray(customer.pending) && customer.pending.every(row => row.currency === currency))
    && (partner === null || !!partner && partner.orderId === value.orderId && partner.caseId === value.caseId
      && partner.currency === currency && insuranceHash.safeParse(partner.sourceVersion).success && Array.isArray(partner.lines)
      && partner.lines.every(line => line.amountScope === "settlement_line" && line.currency === currency)
      && new Set(partner.lines.map(line => line.key)).size === partner.lines.length);
}

export function ClaimOrderFundSources({ sources, disabled, assertCurrent }: {
  sources: OrderSources; disabled: boolean; assertCurrent(): void;
}) {
  const { t } = useInsuranceClaimCaseText();
  const host = useCorePageHost(), context = useRentalOrderContext();
  const customer = sources.customerFunds, partner = sources.partner;
  const canOpenPartner = () => {
    const session = context.getSession();
    return [PARTNER_VIEW, "rental-os:station:view"].every(code => session.hasPermission(code))
      && ["rental-os:finance:view", "rental-os:finance:reconcile"].some(code => session.hasPermission(code))
      && [PARTNER_SETTLE, PARTNER_PAY].some(code => session.hasPermission(code))
      && host.pages.has(corePageKey("rental", PARTNER_PAGES.detail.id))
      && host.canAccess("rental", PARTNER_PAGES.detail.permissions);
  };
  const openLine = canOpenPartner() ? (line: InsuranceClaimPartnerSources["lines"][number]) => <Button type="link"
    disabled={disabled || !assetProfileId.safeParse(line.agreementId).success} onClick={() => {
      assertCurrent();
      if (!canOpenPartner() || !partner?.lines.includes(line) || !assetProfileId.safeParse(line.agreementId).success) return;
      host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: PARTNER_PAGES.detail.id,
        params: { agreementId: line.agreementId } }) + "?" + new URLSearchParams({ tab: "bills", month: line.month }));
    }}>{t("打开原合作结算")}</Button> : undefined;
  return <>
    {customer ? <CustomerFunds value={customer} /> : <Alert type="warning"
      title={t(sources.gaps.includes("customer_funds_unverified") ? "原客户资金依据待核，本次未提供可核读数。" : "当前受权投影未提供原订单资金来源。")} />}
    {partner ? <PartnerFunds value={partner} openLine={openLine} /> : <Alert type="info"
      title={t(sources.gaps.includes("partner_sources_unavailable") ? "原合作结算读取暂不可用，请沿原件核对。" : "当前受权投影未提供合作结算来源。")} />}
  </>;
}

export function InsuranceClaimFundSources({ value, disabled, assertCurrent, action }: { value: InsuranceClaimDetail;
  disabled: boolean; assertCurrent(): void; action?: FundLineAction }) {
  const { t } = useInsuranceClaimCaseText();
  const sources = value.reconciliation?.sources;
  if (!sources) return <Alert type="info" title={t("当前原件未提供资金关联来源，请核对读取权限与接口版本。")} />;
  const valid = matchClaimOrderSources(sources, value) && sources.transactions.length === value.payments.length
    && new Set(sources.transactions.map(row => JSON.stringify([row.requestId, row.transactionId]))).size === sources.transactions.length
    && sources.transactions.every(row => row.amountScope === "insurance_case" && value.payments.some(payment =>
      row.requestId === payment.requestId && row.transactionId === payment.transactionId
      && row.originalTransactionId === payment.originalTransactionId && row.beneficiary === payment.beneficiary
      && row.verified === (payment.verifiedAt !== null && !payment.conflict)));
  if (!valid) return <Alert type="warning" title={t("资金关联与原案件不一致，请重新读取原理赔。")} />;
  return <RecordDisclosure title={t("客户资金、合作责任与赔款原关联")}><RecordDetailStack>
    <RecordFacts items={[
      { key: "version", label: t("资金关联来源版本"), value: sources.sourceVersion, wide: true },
      { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, sources.gaps), wide: true }
    ]} />
    <InsuranceClaimFundBreakdown value={value} action={action} />
    <ClaimOrderFundSources sources={sources} disabled={disabled} assertCurrent={assertCurrent} />
    <RecordDisclosure title={t("原保险交易关联状态")}>
      <Alert type="info" title={t("赔款核实与受益方原账关联分别核对。客户退款和合作付款沿各自原凭据办理。")} />
      {sources.transactions.map(row => <RecordFacts key={JSON.stringify([row.requestId, row.transactionId])} items={[
        { key: "request", label: t("原保险申请号"), value: row.requestId, wide: true },
        { key: "transaction", label: t("原交易编号"), value: row.transactionId, wide: true },
        { key: "original", label: t("对应原交易"), value: row.originalTransactionId ?? "—", wide: true },
        { key: "beneficiary", label: t("原受益方"), value: t(insuranceCaseBeneficiaries[row.beneficiary]) },
        { key: "verified", label: t("原交易核实状态"), value: insuranceClaimFundVerification(t, row) },
        { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, row.gaps), wide: true }
      ]} />)}
      {!sources.transactions.length && <span>{t("当前未提供可核的赔款交易。")}</span>}
    </RecordDisclosure>
  </RecordDetailStack></RecordDisclosure>;
}
