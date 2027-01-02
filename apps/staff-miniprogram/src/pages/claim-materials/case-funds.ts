/** 员工案件资金沿同次获权账源展示，原订单收退与逐损失归属分别核对。 */
import type { InspectionClaimFundsView, InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { formatMoney } from "../../core/money";
import { canEditClaimFund } from "./fund-editor";

const missing = "待核实";
const instruments = { rental: "租金与费用", deposit: "押金", preauthorization: "预授权", insurance: "保险赔款" };
const actions = { initiate: "发起", append: "追加", capture: "抵扣", refund: "退款", capture_refund: "退还已抵扣押金", release: "释放", fail: "记录失败" };
const receiptKinds = { online_payment: "原线上收款", online_refund: "原线上退款", offline_registration: "原线下登记",
  offline_disposition: "原线下处置" };
const pendingKinds = { payment: "原收款请求", refund: "原退款请求", offline_registration: "原线下登记" };
const directions = { payment: "付款", recovery: "追回", receipt: "收款", refund: "退款", capture: "抵扣" };
const purposes = { same_loss: "本项损失赔偿", independent_cost: "独立费用" };
const pendingStates: Record<string, string> = { pending: "待处理", processing: "处理中", unknown: "结果未知", accepted: "已受理",
  funding_pending: "退款资金入账待核", verified_pending_funding: "渠道已确认收款，内部待入账",
  funding_failed: "渠道已确认收款，内部入账失败" };
const fundGaps: Record<string, string> = {
  customer_funds_unverified: "原客户资金依据待核", order_funds_not_allocated_to_loss: "整单资金的逐损失归属待核",
  rental_funds_unverified: "原单租金与费用收退待核", deposit_funds_unverified: "原单押金资金待核",
  preauthorization_unverified: "原单预授权资金待核", funds_unverified: "模拟或未核资金",
  funding_receipt_unverified: "原资金凭据待核", original_receipt_unverified: "对应原收款凭据待核",
  original_receipt_overdrawn: "原款收退份额超限待核", receipt_reused: "同一原凭据被重复引用，需复核",
  payment_funding_missing: "原收款与资金登记关联待核", refund_funding_missing: "原退款与资金登记关联待核",
  fund_links_unverified: "原分款账读取或版本待核", fund_link_source_changed: "原分款依据或损失版本已变化",
  fund_links_require_correction: "同源分款超占，逐损失实得暂不列示",
  original_fund_allocation_unverified: "原退款或追回对应的分款依据待核",
  original_fund_allocation_overdrawn: "退款或追回份额超出原分款，需复核",
  loss_funds_scope_unverified: "本损失资金范围未核全，净额待核", loss_funds_unverified: "本损失存在未核实的原款或退回",
  fund_currency_conflict: "原款币种与案件口径不一致", fund_loss_allocation_unverified: "原款的逐损失分配待核",
  compensation_contract_unverified: "赔偿用途与原合同依据待核",
  customer_refund_pending: "本损失已核客户多收，实际退款待核"
};
const at = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? value : missing;
const reasons = (values?: string[]) => Array.isArray(values)
  ? values.map(value => Object.prototype.hasOwnProperty.call(fundGaps, value) ? fundGaps[value] : "原资金关联待核").join(" · ")
  : "待核依据未提供";
const lossKey = (source: { inspectionId: string; exceptionIndex: number }) => JSON.stringify([source.inspectionId, source.exceptionIndex]);

export function presentClaimFunds(book: InspectionClaimsView, caseId: string, value: InspectionClaimFundsView, canVerify: boolean) {
  const target = book.cases.find(row => row.id === caseId);
  if (!target || value.orderId !== book.orderId || value.caseId !== caseId || value.currency !== book.currency
    || value.caseRevision !== target.revision || value.caseSourceVersion !== book.sourceVersion || !value.sourceVersion)
    throw new Error("案件或原资金依据已变化，请重新读取原案件。");
  const customer = value.customerFunds;
  if (customer && (customer.orderId !== value.orderId || customer.caseId !== caseId || customer.currency !== value.currency
    || customer.amountScope !== "order" || customer.source !== "persisted_original_funding_domain"
    || customer.consistency !== "repeatable_read_snapshot_not_provider_refresh" || customer.coverage !== "complete_within_200_row_caps"
    || !customer.sourceVersion || !Array.isArray(customer.events) || !Array.isArray(customer.pending)
    || new Set(customer.events.map(row => row.id)).size !== customer.events.length
    || customer.events.some(row => row.amountScope !== "order" || row.currency !== value.currency)
    || new Set(customer.pending.map(row => JSON.stringify([row.kind, row.id]))).size !== customer.pending.length
    || customer.pending.some(row => row.currency !== value.currency)))
    throw new Error("原订单资金范围或完整性待核，请重新读取。");
  const allocation = canVerify ? value.allocation : undefined;
  const items = book.items.filter(row => row.caseId === caseId);
  const matchesLoss = (row: { source: { inspectionId: string; exceptionIndex: number }; inspectionRevision: number }) =>
    items.some(item => lossKey(item) === lossKey(row.source) && item.revision === row.inspectionRevision);
  if (allocation && (allocation.orderId !== value.orderId || allocation.caseId !== caseId || allocation.currency !== value.currency
    || allocation.caseRevision !== value.caseRevision || !allocation.sourceVersion
    || !Array.isArray(allocation.losses) || !Array.isArray(allocation.allocations)
    || new Set(allocation.losses.map(row => lossKey(row.source))).size !== allocation.losses.length
    || allocation.losses.some(row => !matchesLoss(row) || row.currency !== value.currency)
    || allocation.allocations.some(row => row.reference.kind !== "customer_funding_event" || row.currency !== value.currency
      || !customer?.events.some(event => row.reference.kind === "customer_funding_event" && event.id === row.reference.eventId)
      || row.allocations.some(part => !matchesLoss(part)))))
    throw new Error("逐损失资金与原案件版本不一致，请重新读取。");
  const money = (amount?: number | null) => formatMoney(amount, value.currency, { missing });
  return {
    facts: ["原案件修订 " + value.caseRevision, "原订单资金更新时间 " + at(value.sourceOrderUpdatedAt),
      "原单租金与费用实收 " + money(customer?.rental?.collected), "原单租金与费用实退 " + money(customer?.rental?.refunded),
      "原单租金与费用净实收 " + money(customer?.rental?.netReceived),
      "原单押金实收 " + money(customer?.deposit?.collected), "原单押金净抵扣 " + money(customer?.deposit?.captured),
      "原单押金累计实退 " + money(customer?.deposit?.refunded),
      "其中已抵扣押金实退 " + money(customer?.deposit?.captureRefunded), "原单押金余额 " + money(customer?.deposit?.balance),
      "押金累计实退包含余额退回与抵扣实退，其中抵扣实退已计入累计实退并冲减净抵扣。旧版缺少拆分时保留待核。",
      "原单预授权冻结 " + money(customer?.preauthorization?.frozen), "原单预授权抵扣 " + money(customer?.preauthorization?.captured),
      "原单预授权释放 " + money(customer?.preauthorization?.released), "原单预授权余额 " + money(customer?.preauthorization?.balance)].join("\n"),
    sourceVersion: value.sourceVersion,
    gaps: reasons(value.gaps),
    customerAvailable: !!customer,
    events: (customer?.events ?? []).map(row => ({ id: row.id,
      title: (instruments[row.instrument] ?? missing) + " · "
        + (row.instrument === "deposit" && row.action === "refund" ? "退还押金余额" : actions[row.action] ?? missing) + " · " + money(row.amount),
      facts: ["原资金事件 " + row.id,
        "资金口径 " + (row.accounting === "original_recorded_funds" ? "原实际资金记录" : "模拟或未核资金"),
        (row.action === "capture_refund" ? "原抵扣资金事件 " : "对应原资金事件 ")
          + (row.originalEventId ?? (row.action === "capture_refund" ? missing : "未提供")),
        "实际发生 " + at(row.occurredAt), "登记于 " + at(row.recordedAt),
        "原凭据 " + (row.receipt ? (receiptKinds[row.receipt.kind] ?? missing) + " · " + row.receipt.id : missing),
        "原凭据修订 " + (row.receipt?.revision ?? missing), "对应原凭据 " + (row.receipt?.originalId ?? "未提供")].join("\n"),
      gaps: reasons(row.gaps) })),
    pending: (customer?.pending ?? []).map(row => ({ id: JSON.stringify([row.kind, row.id]),
      title: (pendingKinds[row.kind] ?? missing) + " · " + money(row.amount),
      facts: ["原请求 " + row.id, "状态 " + (pendingStates[row.status] ?? missing),
        "原收款 " + (row.originalPaymentId ?? "未提供"), "登记于 " + at(row.recordedAt)].join("\n") })),
    allocationAvailable: !!allocation,
    allocationFacts: allocation ? "原分款修订 " + allocation.links.revision + "\n资金关联来源版本 " + allocation.sourceVersion : "",
    allocationGaps: allocation ? reasons(allocation.gaps) : "",
    correctionRequired: allocation?.links.correctionRequired === true,
    allocations: (allocation?.allocations ?? []).map(row => ({
      id: row.reference.kind === "customer_funding_event" ? row.reference.eventId : "",
      canEdit: canVerify && canEditClaimFund(value, row),
      title: (instruments[row.instrument] ?? missing) + " · "
        + (row.instrument === "deposit" && row.direction === "refund" ? "退还已抵扣押金" : directions[row.direction] ?? missing)
        + " · " + money(row.amount),
      facts: ["原资金事件 " + (row.reference.kind === "customer_funding_event" ? row.reference.eventId : missing),
        "原资金版本 " + row.reference.version, "发生时刻 " + at(row.occurredAt),
        "原款核验 " + (row.verified ? "已核实" : missing),
        "对应原资金事件 " + (row.original?.kind === "customer_funding_event" ? row.original.eventId : "未提供"),
        "本原款未分配金额 " + money(row.unassignedAmount), "明确与本案无关金额 " + money(row.unrelatedAmount)].join("\n"),
      gaps: reasons(row.gaps),
      emptyAllocationText: row.verified === true && Number.isFinite(row.amount) && row.amount >= 0
        && row.unrelatedAmount === row.amount && row.unassignedAmount === 0 && row.gaps?.length === 0
        ? "本笔已核与本案损失无关" : "本笔未列逐损失登记份额，请结合待核项核对。",
      portions: row.allocations.map(part => ({ id: JSON.stringify([lossKey(part.source), part.purpose]),
        text: ["原检查 " + part.source.inspectionId + " · 异常项 " + (part.source.exceptionIndex + 1),
          "检查修订 " + part.inspectionRevision + " · 登记份额 " + money(part.amount),
          "用途 " + (part.purpose ? purposes[part.purpose] ?? missing : missing),
          "分款修订 " + (part.linkRevision ?? missing), "合同依据 " + (part.contractReference ?? missing)].join("\n") }))
    })),
    losses: (allocation?.losses ?? []).map(row => ({ id: lossKey(row.source),
      title: "原检查 " + row.source.inspectionId + " · 异常项 " + (row.source.exceptionIndex + 1),
      facts: ["原检查修订 " + row.inspectionRevision, "原始核损 " + money(row.assessed), "原客户应收 " + money(row.customerCharge),
        "原免赔减免 " + money(row.waiverReduction), "本损失客户已核实收 " + money(row.customer?.received),
        "本损失客户已核实退（租金及抵扣实退） " + money(row.customer?.refunded),
        "本损失原押金抵扣 " + money(row.customer?.captured),
        "本损失客户已核净额（含抵扣） " + money(row.customer?.net),
        "逐损失抵扣保留原抵扣额，实退包含该损失租金退款与抵扣实退。净额沿原账显示。",
        "本损失客户多收待核退 " + money(row.customerSameLoss === undefined ? row.customerOverpayment : row.customerSameLoss?.refundPending),
        "多收金额沿本次原账核定，实际退回沿原单余额及原退款收据核对。旧版或缺证保留待核。"].join("\n"),
      liabilityFacts: row.customerLiability ? [
        "首次核定客户应收 " + money(row.customerLiability.initialCharge),
        "当前核定客户应收 " + money(row.customerLiability.currentCharge),
        "历次费用核减 " + money(row.customerLiability.reduced), "历次费用增加 " + money(row.customerLiability.increased),
        "原费用核定时刻 " + at(row.customerLiability.reviewedAt),
        ...row.customerLiability.adjustments.map((adjustment, index) => ["调整 " + (index + 1),
          "调整前原金额 " + money(adjustment.fromAmount), "调整后原金额 " + money(adjustment.toAmount),
          "原调整时刻 " + at(adjustment.adjustedAt), "原因 " + (adjustment.reason || missing)].join("\n")),
        ...(!row.customerLiability.adjustments.length ? ["原件未列费用调整。"] : [])
      ].join("\n") : row.customerLiability === undefined ? "旧版原件未提供客户费用裁定变化，待核实。" : "客户费用裁定依据待核实。",
      sameLossFacts: row.customerSameLoss ? [
        "同损失客户实收 " + money(row.customerSameLoss.received),
        "同损失客户原押金抵扣 " + money(row.customerSameLoss.captured),
        "同损失客户实退（租金及抵扣实退） " + money(row.customerSameLoss.refunded),
        "同损失客户已核净额 " + money(row.customerSameLoss.net)
      ].join("\n") : row.customerSameLoss === undefined ? "旧版原件未提供同损失客户资金，待核实。" : "同损失客户资金依据待核实。",
      gaps: reasons(row.gaps) }))
  };
}
