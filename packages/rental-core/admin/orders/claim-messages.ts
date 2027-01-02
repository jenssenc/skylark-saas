/** 归案和订单原裁定沿用不同状态，避免将结案描述为已收款。 */
import type { AdminMessages } from "@rental-os/platform-admin/locale";
import type { ClaimGap, InspectionClaimAction } from "@rental-os/rental-core/clients/staff";

export const claimActions: Record<InspectionClaimAction, string> = {
  register: "登记争议", link: "关联同一事件", verify_time: "核实发生时间", supplement: "补充说明", close: "登记结案", reopen: "重开案件"
};
export const incidents = { damage: "损坏", accident: "事故", loss: "遗失", carrier_loss: "承运损失", other: "其他" };
export const claimLiability = { customer: "客户承担赔偿责任", normal_wear: "正常使用损耗", lessor: "出租方责任",
  third_party: "第三方责任，非客户承担", undetermined: "责任未明，暂不收费" };
export const claimResponses = { confirmed: "已确认", disputed: "已申诉", pending: "待确认/申诉", not_required: "无需确认" };
export const claimReview = { pending: "待审核", approved: "已通过", rejected: "已驳回" };
export const gapNames: Record<ClaimGap, string> = { incident_unverified: "发生时间待核", incident_conflict: "发生时间不符",
  baseline_missing: "交付基线待核", allocation_unknown: "实物分配待核", charge_unverified: "原费用行待核",
  waiver_unverified: "原免赔条款待核", response_unverified: "客户回应记录待核" };
export const claimMessages: AdminMessages = {
  "原单、检查或资金已变化，请重新读取本单争议。": "Order, inspection or payment data changed. Reload the disputes for this order.",
  "原订单保障快照待核": "Original protection terms unverified", "原订单未记录免赔或保险服务": "No waiver or insurance service on the original order",
  "商户损坏免赔": "Merchant damage waiver", "保险预留，未承保": "Insurance placeholder, no coverage", "保险模拟，未承保": "Simulated insurance, no coverage",
  "保险依据待核": "Insurance evidence unverified", "原单保障与累计减免": "Original protection and cumulative waivers",
  "保障类别": "Protection type", "服务与版本": "Service and version", "原服务时段": "Original service period",
  "原保障上限": "Original limit", "整单累计减免": "Waived across this order", "按原上限剩余": "Remaining under original limit",
  "出租方应收净额": "Net receivable for the lessor", "客户合同减免": "Contractual reduction for the customer",
  "应收和减免按原裁定列示。实际付款、押金抵扣和赔款须另核资金凭据。": "Receivables and reductions reflect the original decisions. Verify payments, deposit offsets and payouts separately.",
  "登记争议": "Open case", "关联同一事件": "Link another loss", "核实发生时间": "Verify incident time",
  "补充说明": "Add note", "登记结案": "Close case", "重开案件": "Reopen case", "承运损失": "Carrier loss",
  "损坏": "Damage", "事故": "Accident", "遗失": "Loss", "发生时间待核": "Incident time unverified",
  "发生时间不符": "Conflicting incident times", "交付基线待核": "Handover baseline unverified", "实物分配待核": "Allocation unverified",
  "原费用行待核": "Original charge unverified", "原免赔条款待核": "Waiver terms unverified", "客户回应记录待核": "Customer response unverified",
  "本单争议": "Order disputes", "读取本单争议": "Load disputes", "未归案异常": "Unlinked exceptions",
  "检查与原异常序号": "Inspection and original exception index", "原检查修订": "Inspection revision", "交付检查基线": "Handover inspection",
  "原异常": "Original exception", "归案依据": "Reason for recording", "按原件核实发生时间": "Record verified time now",
  "发生时间依据": "Evidence for incident time", "处理结论": "Resolution", "未清事项与后续责任": "Open items and responsibilities",
  "已核对原检查、损失项目及本次登记内容": "I checked the inspection, linked losses and this entry",
  "登记只追加案件记录。责任、免赔、客户回应和费用仍沿原检查办理。": "Recording adds only a case entry. Handle liability, waivers, responses and charges on the inspection.",
  "请核对原检查订单": "Check the order on the inspection", "请核对原异常和办理依据": "Check the original exception and supporting information",
  "本次发生时间须在相关实物交付后且不晚于各项发现时间。": "The incident must fall between the linked handovers and discovery times.",
  "争议记录暂不可读，请核对试点权益、原单与地点权限。": "Cannot read disputes. Check pilot access and order and location permissions.",
  "登记时间与经办人": "Recorded at and by", "案件修订": "Case revision", "首次发现": "First discovered", "事件类别": "Incident type",
  "发生时间与依据": "Incident time and evidence", "已结案": "Closed", "处理中": "Open", "登记历史": "Case history",
  "核对原归案操作": "Check original case action", "尚未核清的案件操作": "Unverified case operation",
  "已按原操作核实登记": "Original entry verified", "原操作已拒绝": "Original action declined",
  "未发现可归案的检查异常": "No inspection exceptions for this order", "应收净额": "Net charge",
  "原异常费用与回应": "Charge and response history", "原费用行": "Original charge", "原裁定依据": "Original decision and reason",
  "原始核损": "Assessed damage", "原免赔依据": "Waiver terms", "本次核实不改写原责任或免赔结果。": "Verification does not change the original liability or waiver decision.",
  "发生时间（设备时区）": "Incident time (device time zone)", "实际交付时间下限": "Earliest verified handover time",
  "处理中的申诉和未核清项目仍须回原检查复核。": "Review pending appeals and unresolved items on the original inspection.",
  "核对后继续": "Review and continue", "当前原单未启用案件写入": "Case updates unavailable for this order"
};
