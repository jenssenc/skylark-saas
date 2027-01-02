import { translateAdminText, useLocale, type AdminMessages } from "@rental-os/platform-admin/locale";
import type { DispatchCostAction, DispatchCostRecord } from "@rental-os/rental-core";

export const dispatchCostActions: Record<DispatchCostAction, string> = {
  save: "保存运输成本草稿", submit: "提交运输成本核对", return_draft: "退回运输成本补件",
  confirm: "确认运输成本", correct: "追加运输成本更正", reverse: "撤销运输成本归集"
};
export const dispatchCostStates: Record<DispatchCostRecord["status"], string> = {
  draft: "草稿", pending_review: "待核对", confirmed: "已确认", reversed: "已撤销归集"
};
export const dispatchCostSourceKinds: Record<DispatchCostRecord["fields"]["sourceKind"], string> = {
  carrier_bill: "承运账单", driver_voucher: "司机费用凭证"
};
export const dispatchCostGaps: Record<string, string> = {
  allocation_not_confirmed: "运输成本归属尚未确认", transport_goods_missing: "原区间缺少可核运输物品",
  parcel_contents_unverified: "包裹内容尚未核实", asset_unit_unverified: "原单件数量或计量单位待核",
  parcel_contents_partial: "仅核到部分包裹内容，整份费用仍待归集", parcel_receipt_ambiguous: "原包裹交接收据不唯一",
  parcel_contents_conflict: "原包裹交接与分配数量或时序不符", parcel_contents_limit_exceeded: "原包裹内容超过本次完整核对上限",
  lot_untraced: "原运输数量缺少可核批次映射", lot_mapping_changed: "原批次映射或有效期间已变化"
};
const messages: AdminMessages = {
  "仅核到部分包裹内容，整份费用仍待归集": "Only part of the parcel contents is verified. The full cost remains unassigned.",
  "原包裹交接收据不唯一": "The original parcel handover receipt is ambiguous.",
  "原包裹交接与分配数量或时序不符": "The original parcel handover conflicts with its allocated quantities or chronology.",
  "原包裹内容超过本次完整核对上限": "The parcel contents exceed the limit for complete verification in this read.",
  "本次未提供一致的原引用修订，请保留原编号核对历史记录。": "A consistent referenced revision was not provided. Keep the original ID and review the historical record.",
  "当前显示原引用历史修订，办理前须重新读取当前修订。": "The referenced historical revision is shown. Read the current revision again before making changes.",
  "核对当前运输成本修订": "Read the current transport cost revision",
  "核对原运输任务": "Review the original transport task",
  "原费用凭证类型": "Original cost document type", "承运账单": "Carrier bill", "司机费用凭证": "Driver expense voucher",
  "请选择原费用凭证类型": "Select the original cost document type",
  "承运账单号": "Carrier bill number", "司机费用凭证号": "Driver expense voucher number",
  "请核对原运输成本引用修订。": "Check the referenced transport cost revision.", "原引用修订": "Referenced original revision",
  "原运输成本修订已变化，请从当前目录重新核对。": "The original transport cost revision changed. Review it again from the current directory.",
  "请核对原运输成本编号。": "Check the original transport cost ID.",
  "运输成本": "Transport costs", "读取运输成本目录": "Read transport cost records",
  "读取下一页成本": "Read next cost page", "核对本次运输依据": "Review this transport execution",
  "当前地点本页没有运输成本记录。": "No transport cost records were returned on this page for the current location.",
  "请先读取运输成本目录或核对本次运输依据。": "Read the cost directory or review this transport execution first.",
  "保存运输成本草稿": "Save transport cost draft", "提交运输成本核对": "Submit transport costs for review",
  "退回运输成本补件": "Return transport costs for evidence", "确认运输成本": "Confirm transport costs",
  "追加运输成本更正": "Append transport cost correction", "撤销运输成本归集": "Reverse transport cost attribution",
  "已撤销归集": "Attribution reversed", "原运输执行依据": "Original transport execution evidence",
  "原运输成本": "Original transport cost", "原成本编号": "Original cost ID", "原运输类别": "Original transport type",
  "自营路线": "Own-fleet route", "原承运事件": "Original carrier event", "原调拨事件": "Original transfer event",
  "原路线与修订": "Original route and revision", "原调拨编号": "Original transfer ID",
  "原执行事件编号": "Original execution event ID", "运输实际开始": "Actual transport start",
  "运输依据截至": "Transport evidence cutoff", "原依据摘要": "Original evidence digest",
  "原运输数量与计量区间": "Original transport quantities and measurement intervals", "原物品键": "Original goods key",
  "原计量开始": "Original measurement start", "原计量截至": "Original measurement cutoff",
  "计量区间沿本份运输成本依据，实际交接与库存恢复须核对原执行记录。": "Measurement intervals follow this cost record’s evidence. Review the original execution records for actual handover and inventory restoration.",
  "原费用凭证行": "Original cost voucher lines", "签发方": "Issuer", "结算凭证号": "Settlement voucher ID",
  "凭证行号": "Voucher line ID", "原行金额": "Original line amount", "其中税额": "Included tax",
  "资本化成本": "Capitalized cost", "日常费用": "Operating expense", "原成本服务期间": "Original cost service period",
  "原分类依据": "Original classification evidence", "原归集方式": "Original attribution method",
  "按已核实际运输数量归集": "Attribute by verified actual transported quantity", "暂列待归集": "Keep attribution pending",
  "逐对象已核份额": "Verified portions by subject", "原对象类型": "Original subject type",
  "原对象编号": "Original subject ID", "原对象数量": "Original subject quantity", "原份额金额": "Original portion amount",
  "待归集金额": "Amount awaiting attribution", "待归集资本化额": "Capital awaiting attribution",
  "待归集日常费用": "Expense awaiting attribution", "原待核原因": "Original evidence gaps",
  "包裹内容尚未核实": "Parcel contents are unverified", "运输成本归属尚未确认": "Transport cost attribution is unconfirmed",
  "原区间缺少可核运输物品": "No verifiable transported goods are available for the original interval",
  "原单件数量或计量单位待核": "The original serialized quantity or unit needs verification",
  "原运输数量缺少可核批次映射": "The original transported quantity lacks a verifiable lot mapping",
  "原批次映射或有效期间已变化": "The original lot mapping or effective period has changed",
  "运输成本只归集已发生费用，实付、客户收费及实物交接分别沿原件核对。": "Transport costs attribute incurred expenses. Review actual payment, customer charges and goods handover through their original records.",
  "原运输成本已登记": "Original transport cost recorded", "原运输成本已拒绝": "Original transport cost rejected",
  "核对运输成本原操作": "Read original transport cost receipt", "查看原运输成本": "View original transport cost",
  "运输成本结果未知，仅读取原操作号。": "The transport cost result is unknown. Read the original operation reference.",
  "本机运输成本原号清理待核": "Local transport cost reference cleanup needs verification",
  "无法可靠保存运输成本原号，当前仅可查阅。": "The transport cost reference cannot be reliably saved. Read-only access is available.",
  "正在核对运输成本，请稍候。": "Transport costs are being reviewed. Please wait.",
  "运输成本读取或办理待核，请核对原件、权限及原操作号。": "Transport cost reading or processing needs verification. Check the original evidence, access and operation reference.",
  "运输成本原件或修订已变化，请重新读取。": "The original transport cost or its revision has changed. Read it again.",
  "请从当前范围的原运输成本选择记录。": "Choose an original transport cost from the current scope.",
  "请重新读取运输成本目录。": "Read the transport cost directory again.",
  "请先选择原运输执行记录。": "Select an original transport execution record first.",
  "请在原运输费用所属地点核对实际执行依据。": "Review execution evidence at the location owning the original transport cost.",
  "运输成本状态或授权已变化。": "The transport cost state or authorization has changed.",
  "运输成本原操作已变化，请先核对原号。": "The original transport cost operation has changed. Review its reference first.",
  "请回原运输成本地点核对原操作。": "Return to the original transport cost location to review the operation.",
  "运输成本原收据已核实，最新详情待核。": "The original transport cost receipt is verified. The latest details need verification.",
  "本项原号所属地点": "Location of this original operation", "原成本修订历史": "Original cost revision history",
  "本次费用币种": "Cost currency", "添加费用凭证行": "Add cost voucher line", "移除费用凭证行": "Remove cost voucher line",
  "费用凭证与分类金额须逐项核对。空白分类不作为零元登记。": "Review each voucher and classification amount. A blank classification is left unspecified.",
  "请核对运输原件、费用凭证、服务期间、修订及原操作号。": "Review transport evidence, voucher lines, service period, revision and original operation reference.",
  "原费用凭证行或分类金额不一致。": "Original cost voucher lines or classification amounts are inconsistent.",
  "已核对实际运输、原费用凭证、分类和本次办理": "I verified actual transport, original vouchers, classifications and this operation",
  "成本服务期间须位于已核实际运输区间。": "The cost service period must be within the verified actual transport interval.",
  "费用凭证原行重复": "Original cost voucher lines are duplicated",
  "分类金额合计须等于原费用凭证行总额": "Classification amounts must match the original voucher line total",
  "成本分类重复": "Cost classifications are duplicated", "服务期间顺序无效": "Invalid service period order",
  "其中税额不可超过原行金额": "Included tax exceeds the original line amount",
  "原费用总额超出支持的金额范围": "The original expense total exceeds the supported amount range",
  "未读取完整原件，当前仅可查阅。": "The complete original evidence has not been read. Review remains read-only."
};

export function useDispatchCostText() {
  const { locale, t } = useLocale();
  return { locale, t: (text: string) => Object.prototype.hasOwnProperty.call(messages, text)
    ? translateAdminText(text, locale, undefined, messages) : t(text) };
}
