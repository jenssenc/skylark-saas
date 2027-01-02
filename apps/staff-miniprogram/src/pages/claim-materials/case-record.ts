/** 员工案件只投影正式读口已经授予的原事实。费用裁定、客户回应和实际资金分别展示。 */
import type { ClaimGap, InspectionClaimAction, InspectionClaimCase, InspectionClaimItem,
  InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { formatMoney } from "../../core/money";

const incidents = { damage: "损坏", accident: "事故", loss: "遗失", carrier_loss: "承运损失", other: "其他" };
const actions: Record<InspectionClaimAction, string> = { register: "登记争议", link: "关联同一事件",
  supplement: "补充说明", verify_time: "核实发生时间", close: "登记结案", reopen: "重开案件" };
const gaps: Record<ClaimGap, string> = { incident_unverified: "发生时间待核", incident_conflict: "发生时间不符",
  baseline_missing: "交付基线待核", allocation_unknown: "实物分配待核", charge_unverified: "原费用行待核",
  waiver_unverified: "原免赔条款待核", response_unverified: "客户回应记录待核" };
const liability = { customer: "客户承担赔偿责任", normal_wear: "正常使用损耗", lessor: "出租方责任",
  third_party: "第三方责任，非客户承担", undetermined: "责任未明，暂不收费" };
const reviews = { pending: "待审核", approved: "已通过", rejected: "已驳回" };
const responses = { confirmed: "已确认", disputed: "已申诉", pending: "待确认或申诉", not_required: "无需确认" };
const missing = "待核实";
const at = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? value : missing;
const gapText = (values: ClaimGap[] | undefined) => Array.isArray(values)
  ? values.map(value => gaps[value] ?? missing).join(" · ") : "待核项目未提供";

function loss(item: InspectionClaimItem, currency: string) {
  const money = (value: number | null | undefined) => formatMoney(value, currency, { missing });
  const facts = [
    "原检查 " + item.inspectionId + " · 异常序号 " + (item.exceptionIndex + 1) + " · 检查修订 " + item.revision,
    "阶段 " + (item.stage === "pickup" ? "领取" : "归还") + " · 地点 " + (item.locationId || missing),
    "首次发现 " + at(item.discoveredAt),
    "交付检查基线 " + (item.baselineInspectionId ?? missing),
    "实际交付时间下限 " + at(item.incidentNotBefore),
    "原分配 " + (item.allocationId ?? missing),
    "型号 " + (item.itemGroupId ?? missing) + " · 实物 " + (item.assetId ?? missing),
    "数量 " + (item.quantity ?? missing),
    "事故发生 " + at(item.incidentAt) + " · 依据 " + (item.incidentBasis ?? missing),
    "原责任审核 " + (reviews[item.review] ?? missing),
    "责任结论 " + (item.liability ? liability[item.liability] ?? missing : missing),
    "原裁定 " + at(item.reviewedAt) + " · " + (item.reviewReason ?? missing),
    "建议费用 " + money(item.proposed) + " · 原始核损 " + money(item.assessed),
    "最终费用 " + money(item.approved) + " · 应收净额 " + money(item.chargeNet),
    "客户回应 " + (item.response ? responses[item.response] ?? missing : missing)
  ];
  if (item.waiver) facts.push("原免赔 " + (item.waiver.decision === "covered" ? "适用免赔" : "不适用免赔"),
    "原服务发生项 " + (item.waiver.occurrenceId ?? missing) + " · 条款 " + (item.waiver.termsVersion ?? missing),
    "客户承担上限 " + money(item.waiver.customerCeiling));
  for (const row of item.charges ?? []) facts.push("原费用行 " + row.code + " · " + money(row.amount));
  for (const row of item.interests ?? []) {
    if (row.kind === "liability_reduction") facts.push("客户合同减免 " + money(row.amount) + " · 原发生项 " + row.occurrenceId);
  }
  const history = [
    ...(item.responses ?? []).map((row, index) => ({ id: "response:" + index,
      text: "客户" + responses[row.decision] + " · " + at(row.respondedAt) + "\n" + row.reason })),
    ...(item.adjustments ?? []).map((row, index) => ({ id: "adjustment:" + index,
      text: "费用复核 " + at(row.adjustedAt) + " · " + money(row.fromAmount) + " → " + money(row.toAmount) + "\n" + row.reason }))
  ];
  return { id: JSON.stringify([item.inspectionId, item.exceptionIndex]),
    title: item.code + " · " + item.description, facts: facts.join("\n"), gaps: gapText(item.gaps), history };
}

export function presentClaimCase(book: InspectionClaimsView, target: InspectionClaimCase) {
  return {
    id: target.id, revision: target.revision,
    title: (incidents[target.incident] ?? missing) + " · " + (target.state === "closed" ? "已结案" : "处理中"),
    facts: ["原案件 " + target.id, "案件修订 " + target.revision, "首次发现 " + at(target.discoveredAt),
      "发生时间 " + at(target.timing?.occurredAt), "发生依据 " + (target.timing?.basis ?? missing)].join("\n"),
    gaps: gapText(target.gaps),
    items: book.items.filter(item => item.caseId === target.id).map(item => loss(item, book.currency)),
    history: target.history.map(step => ({ id: String(step.revision),
      text: ["修订 " + step.revision + " · " + (actions[step.action] ?? missing), "登记于 " + at(step.recordedAt),
        "经办人 " + step.recordedBy, step.reason,
        step.source && "原检查 " + step.source.inspectionId + " · 异常序号 " + (step.source.exceptionIndex + 1),
        step.timing && "发生时间 " + at(step.timing.occurredAt) + " · " + step.timing.basis,
        step.resolution && "处理结论 " + step.resolution,
        step.outstanding && "未清事项与后续责任 " + step.outstanding].filter(Boolean).join("\n") }))
  };
}
