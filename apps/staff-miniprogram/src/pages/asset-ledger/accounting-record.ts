/** 员工只读经营投影。数量时长只作展示换算，财务金额、回本和各口径汇总一律读取原结果。 */
import type { AssetPeriodView, AssetTimeReportRow } from "@rental-os/rental-core/clients/staff";
import { formatMoney } from "../../core/money";
import { formatBusinessDateTime } from "../../core/time";
import { can, currentSession } from "../../core/session";
import { canReadExitCash, canReadRefunds, canViewExits } from "./exit-operation";
import { taxTypes } from "./exit-editor";

export const timeStatuses = { complete: "完整", partial: "部分覆盖", missing: "缺失", conflict: "有冲突", not_applicable: "不适用" };
export const timeKinds: Record<string, string> = { registered: "在册", rented: "实际出租", reserved: "预占", buffer: "缓冲",
  maintenance: "养护", control: "人工管控", transit: "调拨在途", disabled: "停用", idle: "可证闲置" };
export const timeIssues: Record<string, string> = {
  activation_missing: "启用时间缺失", status_missing: "状态历史缺失", location_missing: "地点历史缺失", ledger_missing: "库存流水缺失",
  pickup_missing: "取货依据缺失", return_missing: "归还依据缺失", lot_untraced: "无法追溯批次", reservation_missing: "预约依据缺失",
  history_missing: "历史记录缺失", scope_limited: "范围受限", ledger_conflict: "库存流水冲突", source_conflict: "来源冲突",
  over_capacity: "超出在册数量", overlapping_rent: "出租区间重叠"
};
const periodIssues: Record<string, string> = {
  original_missing: "原报价依据缺失", original_conflict: "原报价与费用不一致", line_unconfirmed: "租金行尚未确认",
  period_unverified: "原计租区间待核", cash_unverified: "原资金凭证待核对", cash_unassigned: "存在待归属资金",
  cash_conflict: "现金归属与原流水不一致", allocation_reversed: "原核销已冲销", fee_unlinked: "费用尚未关联原单行",
  cash_timing_unknown: "资金发生时间待核",
  not_closed: "未关期", adjustment_pending: "关期有待调整", order_changed_after_cutoff: "订单在截至时点后有变更",
  later_attribution: "归属登记晚于截至时点", ownership_missing: "缺少权属依据", activation_missing: "启用时间缺失",
  acquisition_pending: "取得成本待确认", acquisition_registration_missing: "缺少取得登记", acquisition_registration_conflict: "取得登记存在冲突",
  acquisition_unlinked: "取得登记尚未关联接收单", work_cost_pending: "养护成本待确认", lot_order_unlinked: "批次尚未关联原订单",
  partial_exit: "部分数量已退出", payment_conflict: "实付与成本不符", payment_incomplete: "实付核验未完成", payment_source_changed: "原付款成本来源已变化",
  depreciation_missing: "折旧政策待登记", depreciation_cost_changed: "折旧成本依据已变化", depreciation_unvalued_exit: "政策起点前的交接未补算净值",
  lot_work_unlinked: "养护成本未归属到本批次", depreciation_handover_changed: "交接与已确认期初净值不符，需复核",
  lot_restructured: "原批次已拆并，仅供追溯", lot_payment_unassigned: "原实付逐批归属待核", lot_history_pending: "原折旧或已结期间待核"
};
export const metricLabels = { rent: "服务月租金", expense: "经营费用", capital: "资本化额", depreciation: "管理折旧", impairment: "减值",
  received: "已核实收", refunded: "已核实退", voided: "核销冲销", expensePaid: "费用实付", capitalPaid: "资本实付", disposal: "处置净收",
  contribution: "经营贡献", afterDepreciation: "折旧后贡献", netCash: "净现金" };
export const paybackLabels = { incomplete: "回本依据不足", not_applicable: "不适用", uncovered: "尚未回本", covered: "已回本", uncovered_again: "回本后再次出现缺口" };
export const basisLabels = { current: "实时核对", closed: "原已结版", adjusted: "最后调整版" };
export type PeriodBasis = keyof typeof basisLabels;
export function periodSnapshot(view: AssetPeriodView, basis: PeriodBasis) {
  return basis === "adjusted" ? view.adjusted ?? view.closed : view[basis];
}
export function canReadPeriod(kind: "asset" | "lot") {
  // 期间与采购退款核对当前采用相同的原交易、成本、资金和对象组合权限，写权仍只在营运端。
  return canReadRefunds(kind);
}
export function canReadTime(kind?: "asset" | "lot" | "stock") {
  const session = currentSession();
  if (!session || session.user.mustChangePassword) return false;
  const basic = can("rental-core:asset:profit:view") && can("rental-os:order:view") && can("rental-core:asset:view", "rental-core:asset:manage");
  const asset = can("rental-core:asset:profile:view", "rental-core:asset:profile:manage"), lot = can("rental-core:asset:batch:view", "rental-core:asset:batch:manage");
  const stock = !!session.user.dataScope && session.user.dataScope !== "own";
  return basic && (kind === "asset" ? asset : kind === "lot" ? lot : kind === "stock" ? stock : asset || lot || stock);
}
export function accountingTime(value: string, zone: string) {
  return Number.isFinite(Date.parse(value)) ? formatBusinessDateTime(value, zone) : "待核实";
}
export function accountingMoney(value: number | null | undefined, currency: string) {
  return typeof value === "number" && Number.isFinite(value) && currency ? formatMoney(value, currency) + " " + currency : "待核实";
}
export function presentPeriod(view: AssetPeriodView, basis: PeriodBasis,
  pages = { entries: 1, costs: 1, payments: 1, handovers: 1, policies: 1, schedule: 1 }) {
  const snapshot = periodSnapshot(view, basis), money = (value: number | null | undefined) => accountingMoney(value, view.currency);
  const at = (value: string) => accountingTime(value, view.timeZone);
  const ended = Date.parse(view.endAt) <= Date.parse(view.observedAt);
  const firstCoverageFallback = view.payback?.status === "uncovered" || view.payback?.status === "not_applicable"
    ? paybackLabels[view.payback.status] : "待核实";
  const readDepreciation = can("rental-core:asset:depreciation:view");
  const depreciation = readDepreciation ? view.depreciation : null;
  const unknownBookValue = depreciation && (depreciation.disposedBookValue === null || depreciation.bookValue === null
    || depreciation.schedule.some(row => row.bookValue === null));
  const quantity = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? value + " " + view.unit : "待核实";
  const handoverTypes = { retire: "退役", scrap: "报损", sell: "出售", return_to_owner: "退回所有权人" };
  const previous = view.adjusted ?? view.closed;
  const added = previous ? view.current.gaps.filter(code => !previous.gaps.includes(code)) : [];
  const removed = previous ? previous.gaps.filter(code => !view.current.gaps.includes(code)) : [];
  const gapList = (codes: string[]) => codes.map(code => periodIssues[code] ?? code).join("、") || "未列示待核缺口";
  return {
    title: view.label + " · " + view.month + " · " + basisLabels[basis],
    facts: ["经营对象 " + view.target.id, "型号 " + view.itemGroupId, "地点 " + view.locationId, "时区 " + view.timeZone,
      "核对时点 " + at(view.observedAt), "服务月份 " + at(view.startAt) + " 至 " + at(view.endAt) + "（含起不含止）",
      snapshot ? "口径版本 " + snapshot.version + " · " + at(snapshot.observedAt) : "本月暂无所选口径，原已结与调整版不能由实时金额补出。",
      basis === "adjusted" && !view.adjusted && view.closed && "尚无调整，沿关期原版核对。"].filter(Boolean).join("\n"),
    amounts: snapshot ? Object.entries(metricLabels).map(([key, label]) => ({ label, value: money(snapshot.amounts[key as keyof typeof snapshot.amounts]) })) : [],
    gaps: snapshot?.gaps.map((code, index) => ({ id: code + ":" + index, label: periodIssues[code] ?? code })) ?? [],
    gapChanges: previous ? ["比较基准 · " + (view.adjusted ? "上次含调整版" : "关期原版") + " · 版本 " + previous.version,
      "比较版本截至 " + at(previous.observedAt), "当前核对截至 " + at(view.current.observedAt),
      "比较版本缺口 · " + gapList(previous.gaps), "当前可见缺口 · " + gapList(view.current.gaps),
      added.length > 0 && "本次新增缺口 · " + gapList(added), removed.length > 0 && "本次不再列示的缺口 · " + gapList(removed),
      !added.length && !removed.length && "与比较版本的可见缺口一致。",
      !view.pendingAdjustment.length && (added.length > 0 || removed.length > 0) && "本次无金额调整分录，仅核对缺口变化。",
      "本页只读原期间，调整由获权人员沿后台原入口办理。"].filter(Boolean).join("\n") : "",
    entryPage: pages.entries, entryPages: Math.ceil((snapshot?.entries.length ?? 0) / 20),
    paymentPage: pages.payments, paymentPages: Math.ceil((view.payments?.length ?? 0) / 20),
    costPage: pages.costs, costPages: Math.ceil((view.costs?.length ?? 0) / 20), balanceAt: at(view.observedAt),
    handoverPage: pages.handovers, handoverPages: Math.ceil((view.handovers?.length ?? 0) / 20),
    readDepreciation,
    depreciation: depreciation ? {
      facts: ["管理折旧 " + money(depreciation.expense), "减值 " + money(depreciation.impairment),
        "累计折旧 " + money(depreciation.accumulated), "合计净值 " + money(depreciation.bookValue),
        "在册数量 " + quantity(depreciation.remainingQuantity), "在册净值 " + money(depreciation.remainingBookValue),
        "在册残值 " + money(depreciation.remainingResidual), "已退出净值 " + money(depreciation.disposedBookValue)].join("\n"),
      note: unknownBookValue ? "政策起点前的交接未补算净值。合计与逐月净值以原政策覆盖范围为准，后续政策只承接在册净值。"
        : depreciation.disposedBookValue === undefined ? "本次核对未提供分项净值，请按原政策和交接记录核对。"
          : "合计净值包含已退出份额在交接时的净值。后续政策只承接在册净值。",
      policyPage: pages.policies, policyPages: Math.ceil(depreciation.policies.length / 20),
      schedulePage: pages.schedule, schedulePages: Math.ceil(depreciation.schedule.length / 20),
      policies: depreciation.policies.slice((pages.policies - 1) * 20, pages.policies * 20).map(row => ({ id: String(row.revision),
        text: ["原政策修订 " + row.revision, "折旧起点 " + row.startDate + " · " + row.timeZone,
          "折旧月数 " + row.months, "起点在册数量 " + (row.quantity === undefined ? "登记原量 " + quantity(view.quantity) : quantity(row.quantity)),
          "原资本化额 " + money(row.sourceCapital), "减值前价值 " + money(row.before), "计提基础 " + money(row.basis),
          "预计残值 " + money(row.residual), "减值 " + money(row.impairment), "登记于 " + at(row.recordedAt), row.evidence].join("\n") })),
      schedule: depreciation.schedule.slice((pages.schedule - 1) * 20, pages.schedule * 20).map(row => ({ id: row.month + ":" + row.revision,
        text: [row.month + " · 政策修订 " + row.revision, "计提天数 / 日历天数 " + row.days + " / " + row.calendarDays,
          "数量日 " + (row.quantityDays == null ? "待核实" : row.quantityDays + " " + view.unit + "·天"),
          "管理折旧 " + money(row.expense), "减值 " + money(row.impairment), "合计净值 " + money(row.bookValue)].join("\n") }))
    } : null,
    entries: snapshot?.entries.slice((pages.entries - 1) * 20, pages.entries * 20).map((row, index) => ({
      key: row.key + ":" + ((pages.entries - 1) * 20 + index), index: (pages.entries - 1) * 20 + index, sourceId: row.sourceId, source: row.source,
      title: (metricLabels[row.metric] ?? row.metric) + " · " + money(row.amount),
      text: ["原分录 " + row.key, "原件 " + row.sourceId + " · 修订 " + row.revision,
        "归属月份 " + row.month + " · 登记月份 " + row.recordedMonth, "发生于 " + at(row.occurredAt), "登记于 " + at(row.recordedAt)].join("\n"),
      canOrder: row.source === "order" && can("rental-os:order:view"),
      canExit: row.source === "disposal" && canViewExits(view.target.kind) && canReadExitCash() })) ?? [],
    payback: view.payback ? [paybackLabels[view.payback.status], (ended ? "回本截止（不含） " : "回本截至 ") + at(ended ? view.endAt : view.observedAt) + " · " + view.timeZone,
      "已核投入 " + money(view.payback.investment),
      "已核净回收 " + money(view.payback.netReturned), "投入减净回款 " + (view.payback.status === "not_applicable" && view.payback.remaining === null
        ? "不适用" : money(view.payback.remaining)),
      "首次回本 " + (view.payback.firstCoveredAt || firstCoverageFallback)].join("\n") : "回本依据待核实",
    firstCoverageMonth: view.payback?.firstCoveredAt?.slice(0, 7) ?? "",
    costs: (view.costs ?? []).slice((pages.costs - 1) * 20, pages.costs * 20).map((row, index) => ({
      id: row.kind + ":" + row.id + ":" + row.revision + ":" + row.classification + ":" + index,
      text: ["原成本 " + row.id + " · 修订 " + row.revision, row.classification === "capital" ? "资本化" : "经营费用",
        "原成本金额 " + money(row.amount), row.taxBasis === "tax_included" ? "原价含税" : row.taxBasis === "unspecified" ? "原税口径未指定" : "原税口径待核实",
        "当前已核实付 " + money(row.paid), "当前待核验余额 " + money(row.paid == null || view.current.gaps.includes("lot_payment_unassigned") ? null : row.outstanding),
        "服务期间 " + at(row.serviceFrom) + " 至 " + at(row.serviceTo), "登记于 " + at(row.recordedAt)].join("\n") })),
    payments: (view.payments ?? []).slice((pages.payments - 1) * 20, pages.payments * 20).map(row => ({ id: row.id, text: [row.action === "spend" ? "支出" : row.action === "refund" ? "实际退回" : "冲回",
      (row.originLotId ? "本批次份额 " : "金额 ") + money(row.amount), row.originAmount != null && "原行全额 " + money(row.originAmount), "原事件 " + row.id, "原凭证 " + row.reference,
      row.originalId && "原支出 " + row.originalId, row.originLotId && "承接自原批次 " + row.originLotId,
      "发生于 " + at(row.occurredAt), "登记于 " + at(row.recordedAt), row.evidence].filter(Boolean).join("\n") })),
    handovers: (view.handovers ?? []).slice((pages.handovers - 1) * 20, pages.handovers * 20).map((row, index) => ({
      id: row.exitId + ":" + row.revision, index: (pages.handovers - 1) * 20 + index, exitId: row.exitId,
      text: ["原退出单 " + row.exitId + " · 修订 " + row.revision, handoverTypes[row.type],
        "交接 " + row.quantity + " " + view.unit + " · 剩余 " + quantity(row.remainingQuantity),
        "实际交接于 " + at(row.handedOverAt), "登记于 " + at(row.recordedAt),
        readDepreciation && "处置净值 " + money(row.bookValue), readDepreciation && "处置残值 " + money(row.residual),
        row.type === "sell" && "原售价 " + money(row.saleAmount), row.type === "sell" && "售价税口径 " + (row.saleTaxBasis && taxTypes[row.saleTaxBasis] || "待核实"),
        readDepreciation && row.type === "sell" && "原价差额（未调税） " + money(row.saleDifference),
        row.type === "sell" && "处置净实收 " + money(row.netReceived),
        row.type === "sell" && "待收 " + money(row.outstanding)].filter(Boolean).join("\n") }))
  };
}

/** 大数只用于展示近似小时，原十进制毫秒始终另列以供精确核对。 */
export function timeDuration(value: string | number | null) {
  if (value == null || !/^\d+$/.test(String(value))) return "待核实";
  const ms = Number(value);
  if (!Number.isFinite(ms)) return "数量时长超出可显示范围，请核对原毫秒值";
  if (ms < 3600000) {
    const minutes = Math.floor(ms / 60000), seconds = Number(((ms % 60000) / 1000).toFixed(3));
    return [minutes && minutes + " 分钟", (seconds || !ms) && seconds + " 秒"].filter(value => value !== false && value !== 0).join(" ");
  }
  const minutes = Math.round(ms / 60000), hours = Math.floor(minutes / 60), remainder = minutes % 60;
  return (ms % 60000 || !Number.isSafeInteger(ms) ? "≈ " : "") + hours.toLocaleString() + " 小时" + (remainder ? " " + remainder + " 分钟" : "");
}
export function presentTime(row: Pick<AssetTimeReportRow, "status" | "overlap" | "utilizationPercent" | "quantityMillis" | "unit"> & { coveredMillis?: number }) {
  const validRate = row.status === "complete" && !row.overlap && typeof row.utilizationPercent === "number"
    && Number.isFinite(row.utilizationPercent) && row.utilizationPercent >= 0 && row.utilizationPercent <= 100;
  return { status: timeStatuses[row.status], rate: validRate ? row.utilizationPercent + "%" : "待核实",
    rented: timeDuration(row.quantityMillis.rented) + " × " + row.unit,
    registered: timeDuration(row.quantityMillis.registered) + " × " + row.unit,
    idle: timeDuration(row.quantityMillis.idle) + " × " + row.unit,
    covered: row.coveredMillis == null ? "待核实" : timeDuration(row.coveredMillis),
    exact: "出租数量毫秒 " + row.quantityMillis.rented + " · 在册数量毫秒 " + row.quantityMillis.registered
      + " · 可证闲置数量毫秒 " + (row.quantityMillis.idle ?? "待核实") + (row.coveredMillis == null ? "" : " · 历史覆盖毫秒 " + row.coveredMillis) };
}
